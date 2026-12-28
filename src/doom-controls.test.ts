import { expect, test } from "bun:test";
import {
  doomAction,
  doomControlBlocks,
  DoomControls,
} from "./doom-controls.ts";
import { doomButtons, type DoomButtonId } from "./doom.ts";

function setup(timeouts?: { idleMs: number; startMs: number }) {
  const media: unknown[] = [];
  const posted: string[] = [];
  const removed: string[] = [];
  const audit: unknown[][] = [];
  let changes = 0;
  const host = {
    sessionId: "session",
    sendMedia: (message: unknown) => void media.push(message),
    post: async (_text: string, _blocks: unknown[]) => {
      posted.push(`message-${posted.length + 1}`);
      return posted.at(-1)!;
    },
    remove: async (messageTs: string) => void removed.push(messageTs),
    name: async (userId: string) => `Name ${userId}`,
    changed: () => void changes++,
    audit: (...args: unknown[]) => void audit.push(args),
  };
  const doom = new DoomControls(host, timeouts);
  return {
    doom,
    host,
    media,
    posted,
    removed,
    audit,
    changes: () => changes,
    async play(userId = "starter") {
      const started = doom.start(userId, []);
      doom.mediaEvent("doom_started");
      expect(await started).toBeUndefined();
    },
  };
}

const off = { type: "doom", on: false };

test("the buttons are icons in rows of three, with quit beside open", () => {
  const rows = doomControlBlocks("session").flatMap((block) =>
    "elements" in block && block.type === "actions"
      ? [block.elements as Record<string, any>[]]
      : [],
  );
  expect(rows.map((row) => row.map((button) => button.text.text))).toEqual([
    ["↩️", "⬆️", "↪️"],
    ["⬅️", "⬇️", "➡️"],
    ["🔫", "🚪", "❌"],
  ]);
  for (const button of rows.flat()) {
    expect(button.accessibility_label).toBeString();
    expect(button.value).toBe("session");
    expect(Boolean(button.confirm)).toBe(button.action_id === "doom_quit");
  }
  // Every button does something, and each of the game's has one.
  expect(
    rows
      .flat()
      .map((button) => doomAction(button.action_id))
      .map((action) => (typeof action === "object" ? action.button : action))
      .sort(),
  ).toEqual([...Object.keys(doomButtons), "quit"].sort() as DoomButtonId[]);
});

test("other actions are not Doom's", () => {
  expect(doomAction("skip")).toBeUndefined();
  expect(doomAction("doom_")).toBeUndefined();
  expect(doomAction("doom_toString")).toBeUndefined();
});

test("the buttons come once the game can be played, and presses go to it", async () => {
  const { doom, media, posted, audit } = setup();
  const started = doom.start("starter", ["starter", "friend"]);
  await Bun.sleep(5);
  expect(doom.active).toBeTrue();
  expect(media).toEqual([{ type: "doom", on: true }]);
  expect(posted).toEqual([]);
  expect(await doom.press("friend", "fire")).toBeFalse();

  doom.mediaEvent("doom_started");
  expect(await started).toBeUndefined();
  expect(posted).toEqual(["message-1"]);
  expect(await doom.press("friend", "fire")).toBeTrue();
  expect(media.at(-1)).toEqual({
    type: "doom_press",
    button: "fire",
    name: "Name friend",
  });
  expect(audit).toEqual([["doom.started", "starter", {}]]);
  doom.end("quit");
});

test("starting it again moves the buttons down and keeps the game", async () => {
  const { doom, media, posted, removed, play } = setup();
  await play();
  expect(await doom.start("friend", [])).toBeUndefined();
  expect(media).toEqual([{ type: "doom", on: true }]);
  expect(posted).toEqual(["message-1", "message-2"]);
  expect(removed).toEqual(["message-1"]);
  expect(doom.startedBy).toBe("starter");
  doom.end("quit");
  expect(removed).toEqual(["message-1", "message-2"]);
});

test("ending it stops the game, removes the buttons and is recorded once", async () => {
  const { doom, media, removed, audit, play, changes } = setup();
  await play();
  await doom.press("friend", "forward");
  const before = changes();
  doom.end("quit", "starter");
  doom.end("quit", "starter");
  expect(doom.active).toBeFalse();
  expect(changes()).toBe(before + 1);
  expect(media.filter((message) => Bun.deepEquals(message, off))).toHaveLength(
    1,
  );
  expect(removed).toEqual(["message-1"]);
  expect(audit.slice(1)).toEqual([
    ["doom.ended", "starter", { reason: "quit", presses: 1, seconds: 0 }],
  ]);
  expect(await doom.press("friend", "forward")).toBeFalse();
});

test("it ends when nobody presses anything, which each press puts off", async () => {
  const { doom, audit, play } = setup({ idleMs: 60, startMs: 1_000 });
  await play();
  for (let press = 0; press < 4; press++) {
    await Bun.sleep(30);
    expect(await doom.press("friend", "fire")).toBeTrue();
  }
  await Bun.sleep(120);
  expect(doom.active).toBeFalse();
  expect(audit.at(-1)).toMatchObject([
    "doom.ended",
    undefined,
    { reason: "idle" },
  ]);
});

test("a game that never starts, or fails to, says so and posts no buttons", async () => {
  const slow = setup({ idleMs: 1_000, startMs: 20 });
  expect(await slow.doom.start("starter", [])).toContain("didn’t start");
  expect(slow.media.at(-1)).toEqual(off);

  const broken = setup();
  const started = broken.doom.start("starter", []);
  broken.doom.mediaEvent("doom_failed");
  expect(await started).toContain("didn’t start");

  for (const { doom, posted, audit } of [slow, broken]) {
    expect(doom.active).toBeFalse();
    expect(posted).toEqual([]);
    expect(audit).toEqual([]);
  }
});

test("a game that crashes takes its buttons with it", async () => {
  const { doom, removed, audit, play } = setup();
  await play();
  doom.mediaEvent("doom_failed");
  expect(doom.active).toBeFalse();
  expect(removed).toEqual(["message-1"]);
  expect(audit.at(-1)).toMatchObject([
    "doom.ended",
    undefined,
    { reason: "failed" },
  ]);
});

test("buttons that arrive after the game ended are removed", async () => {
  const { doom, host, removed } = setup();
  const late = Promise.withResolvers<string>();
  host.post = () => late.promise;
  const started = doom.start("starter", []);
  doom.mediaEvent("doom_started");
  await Bun.sleep(5);
  doom.end("quit");
  late.resolve("late");
  expect(await started).toContain("didn’t start");
  expect(removed).toEqual(["late"]);
});

test("a game whose buttons can't be posted ends", async () => {
  const { doom, host, media } = setup();
  host.post = async () => {
    throw new Error("post failed");
  };
  const started = doom.start("starter", []);
  doom.mediaEvent("doom_started");
  await expect(started).rejects.toThrow("post failed");
  expect(doom.active).toBeFalse();
  expect(media.at(-1)).toEqual(off);
});

test("a press goes through when Slack can't say whose it is", async () => {
  const { doom, host, media, play } = setup();
  host.name = async () => {
    throw new Error("no profile");
  };
  await play();
  await doom.press("friend", "open");
  expect(media.at(-1)).toMatchObject({ button: "open", name: "Someone" });
  doom.end("quit");
});
