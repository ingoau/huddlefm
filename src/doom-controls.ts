import {
  actions,
  button,
  confirm,
  context,
  icon,
  section,
} from "./coordinator-ui.ts";
import { doomButtons, isDoomButton, type DoomButtonId } from "./doom.ts";

// The Slack side of Doom on HuddleFM's tile: starting and ending the game,
// and the message with its buttons. Anyone in the huddle plays the same game.
// The coordinator decides who may do what, and the media process runs it.

const actionPrefix = "doom_";
const quitAction = `${actionPrefix}quit`;

/** The game ends once nobody has pressed anything for this long. */
const idleMs = 120_000;
const notStarted = "Doom didn’t start. Try again in a moment.";
/** How long the media process gets to load the game and start the level. */
const startMs = 20_000;

export type DoomHost = {
  sessionId: string;
  sendMedia(message: unknown): void;
  /** Posts beside the player, and says which message it was. */
  post(text: string, blocks: unknown[]): Promise<string>;
  remove(messageTs: string): Promise<void>;
  /** The name to show on the tile for someone who pressed a button. */
  name(userId: string): Promise<string>;
  /** A game started or ended, which the session's leave timers go by. */
  changed(): void;
  audit(
    event: string,
    userId: string | undefined,
    fields: Record<string, unknown>,
  ): void;
};

type Game = {
  startedBy: string;
  startedAt: number;
  /** Why it didn't start, or nothing once it has. */
  start: PromiseWithResolvers<string | undefined>;
  playing: boolean;
  presses: number;
  controlsTs?: string;
  timer?: ReturnType<typeof setTimeout>;
};

export type DoomAction = { type: "press"; button: DoomButtonId } | "quit";

/** What a click on one of the game's buttons does, if it is one. */
export function doomAction(actionId: string): DoomAction | undefined {
  if (actionId === quitAction) return "quit";
  if (!actionId.startsWith(actionPrefix)) return;
  const id = actionId.slice(actionPrefix.length);
  return isDoomButton(id) ? { type: "press", button: id } : undefined;
}

export function doomControlBlocks(sessionId: string) {
  const press = (id: DoomButtonId, extra: Record<string, unknown> = {}) =>
    button(`${actionPrefix}${id}`, icon(doomButtons[id].icon), {
      value: sessionId,
      accessibility_label: doomButtons[id].label,
      ...extra,
    });
  return [
    section("*DOOM*"),
    actions(`doom_move_${sessionId}`, [
      press("turn_left"),
      press("forward"),
      press("turn_right"),
    ]),
    actions(`doom_step_${sessionId}`, [
      press("strafe_left"),
      press("back"),
      press("strafe_right"),
    ]),
    actions(`doom_use_${sessionId}`, [
      press("fire", { style: "danger" }),
      press("open"),
      button(quitAction, icon("❌"), {
        value: sessionId,
        accessibility_label: "Quit Doom",
        // It sits beside the buttons people mash.
        confirm: confirm("Quit Doom?", "The game ends for everyone.", "Quit"),
      }),
    ]),
    context(
      `doom_hint_${sessionId}`,
      "Everyone in the huddle controls the same marine.",
    ),
  ];
}

export class DoomControls {
  private game: Game | undefined;

  constructor(
    private host: DoomHost,
    private timeouts = { idleMs, startMs },
  ) {}

  /** Whether a game is on, or starting. */
  get active() {
    return Boolean(this.game);
  }

  get startedBy() {
    return this.game?.startedBy;
  }

  /**
   * Starts a game and posts its buttons once it can be played, or posts them
   * again below what came since if one is on already. Returns why it could
   * not, if it could not.
   */
  async start(userId: string, players: string[]) {
    let game = this.game;
    if (!game) {
      game = this.game = {
        startedBy: userId,
        startedAt: Date.now(),
        start: Promise.withResolvers(),
        playing: false,
        presses: 0,
      };
      this.expire(game, this.timeouts.startMs, "start timeout");
      this.host.changed();
      this.host.sendMedia({ type: "doom", on: true });
      // Looked up now, so the first presses don't wait on them.
      for (const player of players) void this.name(player);
    }
    const failed = await game.start.promise;
    if (failed) return failed;
    try {
      await this.postControls(game);
    } catch (error) {
      if (!game.controlsTs) this.end("controls failed", undefined, game);
      throw error;
    }
    if (this.game !== game) return notStarted;
  }

  /** Presses a button in the game. False if there is no game to play. */
  async press(userId: string, id: DoomButtonId) {
    const game = this.game;
    if (!game?.playing) return false;
    game.presses++;
    this.expire(game, this.timeouts.idleMs, "idle");
    const name = await this.name(userId);
    if (this.game === game)
      this.host.sendMedia({ type: "doom_press", button: id, name });
    return true;
  }

  mediaEvent(type: string) {
    const game = this.game;
    if (!game) return;
    if (type === "doom_failed") this.end("failed");
    if (type !== "doom_started" || game.playing) return;
    game.playing = true;
    this.expire(game, this.timeouts.idleMs, "idle");
    this.host.audit("doom.started", game.startedBy, {});
    game.start.resolve(undefined);
  }

  /** Ends the game, if one is on, and takes its buttons away. */
  end(reason: string, userId?: string, only = this.game) {
    const game = this.game;
    if (!game || game !== only) return;
    this.game = undefined;
    clearTimeout(game.timer);
    this.host.sendMedia({ type: "doom", on: false });
    game.start.resolve(notStarted);
    if (game.controlsTs) void this.host.remove(game.controlsTs);
    if (game.playing)
      this.host.audit("doom.ended", userId, {
        reason,
        presses: game.presses,
        seconds: Math.round((Date.now() - game.startedAt) / 1_000),
      });
    this.host.changed();
  }

  private expire(game: Game, ms: number, reason: string) {
    clearTimeout(game.timer);
    game.timer = setTimeout(() => this.end(reason, undefined, game), ms);
  }

  private async postControls(game: Game) {
    const messageTs = await this.host.post(
      "Doom controls",
      doomControlBlocks(this.host.sessionId),
    );
    // Whatever it stands in for goes: the last ones, or all of them if the
    // game ended while they were on their way.
    const old = this.game === game ? game.controlsTs : messageTs;
    if (this.game === game) game.controlsTs = messageTs;
    if (old) await this.host.remove(old);
  }

  /** A press doesn't wait long for a name Slack is slow to give. */
  private name(userId: string) {
    return Promise.race([
      this.host.name(userId).catch(() => "Someone"),
      Bun.sleep(1_000).then(() => "Someone"),
    ]);
  }
}
