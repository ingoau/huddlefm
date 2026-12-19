import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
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
