import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parsePackets } from "./native-media/prerender.ts";
import { PrerenderCache } from "./prerender-cache.ts";

const hasFfmpeg = Boolean(Bun.which("ffmpeg"));

test.skipIf(!hasFfmpeg)(
  "a song is encoded once per gain, and kept for whoever plays it next",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "prerender-"));
    try {
      const song = join(dir, "song.opus");
      const made = Bun.spawnSync([
        "ffmpeg",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "sine=f=440:d=2",
        "-ac",
        "2",
        "-c:a",
        "libopus",
        song,
      ]);
      expect(made.exitCode).toBe(0);
      const cache = new PrerenderCache(join(dir, "cache"), 10_000_000);
      const [first, again] = await Promise.all([
        cache.request(song, 0.5),
        cache.request(song, 0.5),
      ]);
      expect(first).toBeDefined();
      expect(again).toBe(first);
      const packets = parsePackets(
        new Uint8Array(await Bun.file(first!).arrayBuffer()),
      );
      // Two seconds, 20 ms a packet, the last one padded.
      expect(packets!.length).toBeGreaterThanOrEqual(100);
      expect(packets!.length).toBeLessThanOrEqual(102);
      const other = await cache.request(song, 0.25);
      expect(other).not.toBe(first);
      expect(readdirSync(join(dir, "cache")).sort()).toHaveLength(2);
      // Off, it encodes nothing.
      expect(
        await new PrerenderCache(dir, 0).request(song, 0.5),
      ).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  30_000,
);

test("a packet file that isn't one is turned away", () => {
  expect(parsePackets(new Uint8Array([1, 2, 3]))).toBeUndefined();
  const truncated = Buffer.concat([
    Buffer.from("HFMPKT1\n"),
    Buffer.from([5, 0, 1, 2]),
  ]);
  expect(parsePackets(truncated)).toBeUndefined();
});

test("on startup, leftovers go and the directory is brought under its limit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "prerender-"));
  try {
    const cache = join(dir, "cache");
    mkdirSync(cache);
    writeFileSync(join(cache, "old.pkt"), Buffer.alloc(600));
    utimesSync(join(cache, "old.pkt"), new Date(1_000), new Date(1_000));
    writeFileSync(join(cache, "new.pkt"), Buffer.alloc(600));
    writeFileSync(join(cache, "new.pkt.123.tmp"), Buffer.alloc(600));
    const prerender = new PrerenderCache(cache, 1_000);
    expect(await prerender.request(join(dir, "missing"), 1)).toBeUndefined();
    expect(readdirSync(cache)).toEqual(["new.pkt"]);
    // Off, it leaves the directory alone.
    writeFileSync(join(cache, "other.pkt"), Buffer.alloc(600));
    new PrerenderCache(cache, 0);
    await Bun.sleep(10);
    expect(readdirSync(cache).sort()).toEqual(["new.pkt", "other.pkt"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("eviction does not mark an in-limit render as oversized", async () => {
  const dir = mkdtempSync(join(tmpdir(), "prerender-"));
  try {
    const cache = join(dir, "cache");
    const song = join(dir, "song");
    const script = join(dir, "renderer.ts");
    mkdirSync(cache);
    const recent = join(cache, "recent.pkt");
    writeFileSync(recent, Buffer.alloc(60));
    writeFileSync(song, Buffer.alloc(60));
    writeFileSync(
      script,
      `import { copyFileSync, utimesSync } from "node:fs";
      const [input, output] = process.argv.slice(2);
      copyFileSync(input, output);
      utimesSync(output, new Date(1000), new Date(1000));`,
    );
    const prerender = new PrerenderCache(cache, 100, [
      process.execPath,
      script,
    ]);
    expect(await prerender.request(song, 0.5)).toBeUndefined();
    expect(readdirSync(cache)).toEqual(["recent.pkt"]);
    rmSync(recent);
    expect(await prerender.request(song, 0.5)).toBeDefined();

    // A genuinely oversized packet file is discarded without removing
    // other cached songs, even when that new file would sort last in LRU.
    const huge = join(dir, "huge");
    writeFileSync(huge, Buffer.alloc(120));
    writeFileSync(
      script,
      `import { copyFileSync } from "node:fs";
      copyFileSync(...process.argv.slice(2, 4));`,
    );
    const saved = readdirSync(cache);
    expect(await prerender.request(huge, 0.5)).toBeUndefined();
    expect(readdirSync(cache)).toEqual(saved);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.skipIf(!hasFfmpeg)(
  "a song bigger than the whole limit is not made again and again",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "prerender-"));
    try {
      const song = join(dir, "song.opus");
      Bun.spawnSync([
        "ffmpeg",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "sine=f=440:d=2",
        "-ac",
        "2",
        "-c:a",
        "libopus",
        song,
      ]);
      const prerender = new PrerenderCache(join(dir, "cache"), 100);
      expect(await prerender.request(song, 0.5)).toBeUndefined();
      const startedAt = performance.now();
      expect(await prerender.request(song, 0.5)).toBeUndefined();
      // Turned away up front, with no renderer run for it.
      expect(performance.now() - startedAt).toBeLessThan(50);
      expect(readdirSync(join(dir, "cache"))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  30_000,
);
