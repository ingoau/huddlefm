import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DoomButtonId } from "../doom.ts";
import { DoomCard } from "./doom-card.ts";
import {
  DoomEngine,
  doomHeight,
  DoomKeys,
  DoomOpening,
  doomWidth,
} from "./doom-engine.ts";
import { DoomFrames } from "./doom-frames.ts";
import { DoomGame, doomPath } from "./doom-game.ts";
import { cardSize } from "./video-format.ts";

describe("Doom's keys", () => {
  function setup() {
    const down = new Set<string>();
    const keys = new DoomKeys((key, pressed) => {
      // Each change is reported once.
      expect(down.has(key)).toBe(!pressed);
      if (pressed) down.add(key);
      else down.delete(key);
    });
    return {
      keys,
      down,
      /** How many tics the key is still held for. */
      ticsUntilUp(key: string) {
        let tics = 0;
        for (;;) {
          keys.tick();
          if (!down.has(key)) return tics;
          tics++;
        }
      },
    };
  }

  test("a press holds its key for a while, and then lets go", () => {
    const { keys, down, ticsUntilUp } = setup();
    keys.press("fire");
    expect([...down]).toEqual(["KEY_FIRE"]);
    expect(ticsUntilUp("KEY_FIRE")).toBe(10);
    expect([...down]).toEqual([]);
  });

  test("mashing holds it for longer, up to two seconds", () => {
    const { keys, ticsUntilUp } = setup();
    keys.press("strafe_left");
    keys.press("strafe_left");
    expect(ticsUntilUp("KEY_STRAFE_L")).toBe(28);
    for (let press = 0; press < 50; press++) keys.press("strafe_left");
    expect(ticsUntilUp("KEY_STRAFE_L")).toBe(70);
  });

  test("open is a tap, however often it is pressed", () => {
    const { keys, ticsUntilUp } = setup();
    for (let press = 0; press < 5; press++) keys.press("open");
    expect(ticsUntilUp("KEY_USE")).toBe(3);
  });

  test("different buttons combine", () => {
    const { keys, down } = setup();
    keys.press("fire");
    keys.press("strafe_right");
    keys.tick();
    expect([...down].sort()).toEqual(["KEY_FIRE", "KEY_STRAFE_R"]);
  });

  test("forward runs, but not while turning", () => {
    const { keys, down } = setup();
    keys.press("forward");
    keys.tick();
    expect(down.has("KEY_SHIFT")).toBeTrue();
    keys.press("turn_left");
    keys.tick();
    expect(down.has("KEY_SHIFT")).toBeFalse();
    expect(down.has("KEY_UPARROW")).toBeTrue();
    // The turn is over before the run is.
    for (let tic = 0; tic < 16; tic++) keys.tick();
    expect(down.has("KEY_LEFTARROW")).toBeFalse();
    expect(down.has("KEY_SHIFT")).toBeTrue();
  });
});

const red = 0xff0000ff;
const blue = 0xffff0000;
const frame = (colour: number) =>
  new Uint32Array(doomWidth * doomHeight).fill(colour);

test("the newest frame is read from the same memory it was written to", () => {
  const written = new DoomFrames();
  const read = new DoomFrames(written.buffer);
  const pixels = new Uint32Array(doomWidth * doomHeight);
  expect(read.latest).toBe(0);
  for (const colour of [red, blue, red, red, blue])
    written.write(frame(colour));
  expect(read.read(pixels)).toBe(5);
  expect(pixels[0]).toBe(blue);
  expect(pixels.at(-1)).toBe(blue);
});

describe("the tile", () => {
  const pixel = (tile: Buffer, x: number, y: number) =>
    tile.readUInt32LE((y * cardSize + x) * 4);
  const middle = cardSize / 2;

  test("shows the game across the middle, and black above it", () => {
    const frames = new DoomFrames();
    const card = new DoomCard(frames);
    frames.write(frame(red));
    const tile = card.rgba();
    expect(tile.length).toBe(cardSize * cardSize * 4);
    expect(pixel(tile, middle, middle)).toBe(red);
    expect(pixel(tile, 2, middle)).toBe(red);
    expect(pixel(tile, cardSize - 3, middle)).toBe(red);
    expect(pixel(tile, middle, 10)).toBe(0xff000000);
  });

  test("is drawn again only for a new frame or press", () => {
    const frames = new DoomFrames();
    const card = new DoomCard(frames);
    frames.write(frame(red));
    const first = card.rgba();
    // The encoder skips a tile that is the same buffer as the last.
    expect(card.rgba()).toBe(first);
    card.press("Ada", "fire");
    const pressed = card.rgba();
    expect(pressed).not.toBe(first);
    expect(pressed.equals(first)).toBeFalse();
    expect(card.rgba()).toBe(pressed);
    frames.write(frame(blue));
    expect(pixel(card.rgba(), middle, middle)).toBe(blue);
  });

  test("keeps any name out of the game and off the edges", () => {
    const frames = new DoomFrames();
    const card = new DoomCard(frames);
    frames.write(frame(red));
    const long = "W".repeat(200);
    for (const button of ["fire", "open", "back"] satisfies DoomButtonId[])
      card.press(long, button);
    const tile = card.rgba();
    const bar = cardSize - 10;
    for (let y = 0; y < cardSize; y++)
      for (const x of [0, cardSize - 1])
        expect(pixel(tile, x, y)).toBeOneOf([red, 0xff000000]);
    expect(pixel(tile, middle, middle + cardSize * 0.37)).toBe(red);
    expect(pixel(tile, middle, bar)).toBe(0xff000000);
  });
});

test("an engine that isn't there fails cleanly", async () => {
  const failed = Promise.withResolvers<string>();
  const game = new DoomGame(
    { onStarted() {}, onFailed: failed.resolve },
    "/nonexistent/doom.wasm",
  );
  expect(await failed.promise).toContain("/nonexistent/doom.wasm");
  game.press("fire");
  game.stop();
});

test("a game that draws nothing is given up on", async () => {
  // A module whose initGame and tickGame do nothing.
  const idle = [
    [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
    [0x01, 0x04, 0x01, 0x60, 0x00, 0x00],
    [0x03, 0x02, 0x01, 0x00],
    [0x07, 0x17, 0x02],
    [0x08, ...Buffer.from("initGame"), 0x00, 0x00],
    [0x08, ...Buffer.from("tickGame"), 0x00, 0x00],
    [0x0a, 0x04, 0x01, 0x02, 0x00, 0x0b],
  ].flat();
  const directory = mkdtempSync(join(tmpdir(), "huddlefm-doom-"));
  const path = join(directory, "idle.wasm");
  await Bun.write(path, new Uint8Array(idle));
  try {
    const failed = Promise.withResolvers<string>();
    new DoomGame({ onStarted() {}, onFailed: failed.resolve }, path, 300);
    expect(await failed.promise).toBe("Doom stopped responding");
  } finally {
    rmSync(directory, { recursive: true });
  }
});

// These need the engine, which only the Docker image has. DOOM_WASM is where
// a copy is; the Dockerfile says which it should be.
describe.skipIf(!existsSync(doomPath()))("the engine", () => {
  async function load() {
    let now = 0;
    const frames = new DoomFrames();
    const engine = await DoomEngine.load(
      await Bun.file(doomPath()).arrayBuffer(),
      {
        onFrame: (pixels) => frames.write(pixels),
        now: () => now,
        wait: () => now++,
      },
    );
    const opening = new DoomOpening(engine);
    let tics = 0;
    do now += 1_000 / 35;
    while (!opening.tick() && ++tics < 500);
    const picture = () => {
      const pixels = new Uint32Array(doomWidth * doomHeight);
      frames.read(pixels);
      return pixels;
    };
    const run = (count: number) => {
      for (let tic = 0; tic < count; tic++) {
        now += 1_000 / 35;
        engine.tick();
      }
    };
    return { engine, tics, picture, run };
  }

  /** The share of the view, above the status bar, that differs. */
  function changed(before: Uint32Array, after: Uint32Array) {
    const view = doomWidth * 160;
    let count = 0;
    for (let at = 0; at < view; at++) if (before[at] !== after[at]) count++;
    return count / view;
  }

  test("goes through the menus to a level that stands still", async () => {
    const { tics, picture, run } = await load();
    expect(tics).toBeLessThan(200);
    run(35);
    const before = picture();
    run(35);
    // The demo Doom plays by itself behind the title would be moving.
    expect(changed(before, picture())).toBeLessThan(0.05);
  });

  test.each(["turn_left", "turn_right", "forward", "strafe_left"] as const)(
    "%s moves the marine",
    async (button) => {
      const { engine, picture, run } = await load();
      run(35);
      const before = picture();
      engine.keys.press(button);
      run(40);
      expect(changed(before, picture())).toBeGreaterThan(0.3);
    },
  );

  test("runs in its worker until it is stopped", async () => {
    const started = Promise.withResolvers<void>();
    const game = new DoomGame({
      onStarted: started.resolve,
      onFailed: (error) => started.reject(new Error(error)),
    });
    await started.promise;
    const { latest } = game.frames;
    await Bun.sleep(500);
    expect(game.frames.latest - latest).toBeGreaterThan(8);
    game.stop();
    await Bun.sleep(100);
    const stopped = game.frames.latest;
    await Bun.sleep(300);
    expect(game.frames.latest).toBe(stopped);
  }, 20_000);
});
