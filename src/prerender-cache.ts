import { mkdir, readdir, rm, stat, utimes } from "node:fs/promises";
import { logger } from "./logger.ts";

const log = logger.child({ component: "prerender-cache" });

/** The longest a song may take to encode before it is given up on. */
const timeoutMs = 120_000;
/** Songs longer than this aren't worth holding as packets. */
const maxSeconds = 20 * 60;

/**
 * Songs encoded once ahead of time at a session's volume, so their media
 * processes can send stored packets instead of encoding every 20 ms (see
 * native-media/prerender.ts). Files are keyed by the prepared file itself,
 * which the media cache hardlinks into every session that plays it, and by
 * the gain, so a song played again at the same volume is encoded once, by
 * whichever session played it first. One song is encoded at a time, at low
 * priority, and the oldest go once the directory outgrows its limit.
 */
export class PrerenderCache {
  private running = new Map<string, Promise<string | undefined>>();
  private work: Promise<unknown> = Promise.resolve();
  /** Files that came out bigger than the whole limit, not to be made again. */
  private oversized = new Set<string>();
  /** Startup's clean-up, which requests wait for. */
  private ready: Promise<void>;

  constructor(
    private directory: string,
    private maxBytes: number,
    /** The command that renders one file: input, output and gain follow. */
    private command = [
      ...(Bun.which("nice") ? ["nice", "-n", "10"] : []),
      process.execPath,
      new URL("./native-media/prerender.ts", import.meta.url).pathname,
    ],
  ) {
    this.ready = this.enabled ? this.cleanUp() : Promise.resolve();
  }

  get enabled() {
    return this.maxBytes > 0;
  }

  /**
   * The packet file for `filePath` at `gain`, encoding it first if need be;
   * undefined when it can't be made.
   */
  async request(filePath: string, gain: number, durationSeconds?: number) {
    if (!this.enabled || !(gain >= 0)) return undefined;
    await this.ready;
    if (durationSeconds && durationSeconds > maxSeconds) return undefined;
    const info = await stat(filePath).catch(() => undefined);
    if (!info?.isFile()) return undefined;
    const key = `${info.dev}-${info.ino}-${info.size}-${Math.round(info.mtimeMs)}-${gain.toFixed(5)}`;
    const output = `${this.directory}/${key}.pkt`;
    if (this.oversized.has(output)) return undefined;
    const existing = this.running.get(key);
    if (existing) return existing;
    const done = this.make(filePath, output).finally(() =>
      this.running.delete(key),
    );
    this.running.set(key, done);
    return done;
  }

  private async make(filePath: string, output: string) {
    if (await Bun.file(output).exists()) {
      const now = new Date();
      await utimes(output, now, now).catch(() => {});
      return output;
    }
    const run = this.work.then(() => this.render(filePath, output));
    this.work = run.catch(() => {});
    return run;
  }

  private async render(filePath: string, output: string) {
    // Another request may have made it while this one waited its turn.
    if (await Bun.file(output).exists()) return output;
    await mkdir(this.directory, { recursive: true });
    const startedAt = Date.now();
    const child = Bun.spawn(
      [...this.command, filePath, output, String(this.gainOf(output))],
      {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "pipe",
        timeout: timeoutMs,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      },
    );
    const [code, stderr] = await Promise.all([
      child.exited,
      new Response(child.stderr).text().catch(() => ""),
    ]);
    // A renderer stopped part way, as by the timeout, leaves its temporary
    // file behind (see native-media/prerender.ts).
    await rm(`${output}.${child.pid}.tmp`, { force: true }).catch(() => {});
    const rendered =
      code === 0 ? await stat(output).catch(() => undefined) : undefined;
    if (!rendered?.isFile()) {
      log.warn(
        { event: "prerender_failed", code, error: stderr.trim().slice(-300) },
        "Song could not be encoded ahead of time; it plays as before",
      );
      return undefined;
    }
    // Only an actual size above the whole limit is permanent for this key.
    // Discard it before pruning so it cannot evict useful packet files.
    if (rendered.size > this.maxBytes) {
      this.oversized.add(output);
      await rm(output, { force: true }).catch(() => {});
      return undefined;
    }
    log.debug(
      { event: "prerendered", durationMs: Date.now() - startedAt },
      "Song encoded ahead of time",
    );
    await this.prune();
    return (await Bun.file(output).exists()) ? output : undefined;
  }

  /**
   * Removes what renderers that never finished left behind, and brings the
   * directory under its limit, which may have been lowered since it filled.
   */
  private async cleanUp() {
    const names = await readdir(this.directory).catch(() => [] as string[]);
    await Promise.all(
      names
        .filter((name) => name.endsWith(".tmp"))
        .map((name) =>
          rm(`${this.directory}/${name}`, { force: true }).catch(() => {}),
        ),
    );
    await this.prune();
  }

  private gainOf(output: string) {
    return Number(output.slice(0, -".pkt".length).split("-").at(-1));
  }

  /** Removes the least recently used files once there are too many bytes. */
  private async prune() {
    const names = await readdir(this.directory).catch(() => [] as string[]);
    const files = (
      await Promise.all(
        names
          .filter((name) => name.endsWith(".pkt"))
          .map(async (name) => {
            const path = `${this.directory}/${name}`;
            const info = await stat(path).catch(() => undefined);
            return info ? { path, bytes: info.size, at: info.mtimeMs } : [];
          }),
      )
    ).flat();
    let total = files.reduce((sum, file) => sum + file.bytes, 0);
    for (const file of files.sort((a, b) => a.at - b.at)) {
      if (total <= this.maxBytes) break;
      await rm(file.path, { force: true }).catch(() => {});
      total -= file.bytes;
    }
  }
}
