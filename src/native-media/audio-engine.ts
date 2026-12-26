import {
  DuckingController,
  parseDuckingMode,
  type DuckDecision,
} from "../ducking.ts";
import { errorMessage } from "../error-message.ts";
import { volumeGain } from "../volume.ts";
import { Compressor } from "./compressor.ts";
import {
  sampleRate,
  type Decoder,
  type DecoderFactory,
  type StreamInput,
} from "./decoder.ts";

export type MediaEmit = (type: string, details?: unknown) => void;
export type TransitionMode = "none" | "gapless" | "adaptive";

/** Decoded audio a deck must hold before a transition may start on it. */
const readyFrames = sampleRate;
/** Decoded audio that counts as "can play through", for `preloaded`. */
const preloadedFrames = sampleRate * 3;
/** Continuous underrun that counts as a stalled track. */
const stallFrames = sampleRate * 10;
/** A loudness gain measured after its track started glides in this slowly. */
const trimGlideFrames = sampleRate * 3;
/** Samples per channel in one stored packet: 20 ms. */
const packetFrames = sampleRate / 50;
/** How long the sound must hold still before stored packets take over. */
const steadyFrames = sampleRate / 2;
/**
 * How far ahead of playback stored packets hand over to a decoder. The decoder
 * opens where playback is, and the audio up to the handover primes the
 * compressor, so it carries on as if it had heard it.
 */
const resumeLeadSeconds = 0.4;
/** How long stored packets wait past the handover for a slow decoder. */
const resumeWaitSeconds = 2;
/** Times a decoder that failed before the handover is opened again. */
const resumeRetries = 1;
/** The primed audio the live encoder is warmed with: three packets. */
const primerFrames = packetFrames * 3;
/** Stored packets give way this long before a transition is due. */
const transitionMarginSeconds = 2;

/** A track encoded ahead of time at one gain, 20 ms a packet. */
export type StoredPackets = { gain: number; list: Uint8Array[] };
export type PacketLoader = (url: string) => Promise<Uint8Array[] | undefined>;

/** A gain in decibels as a factor, with none as no change. */
function decibels(value: unknown) {
  const db = Number(value);
  return value === undefined || !Number.isFinite(db) ? 1 : 10 ** (db / 20);
}

type Fade = { start: number; length: number; direction: "in" | "out" };

/** One track's decoder and playback state; the page's <audio> element. */
class Deck {
  decoder: Decoder;
  position: number;
  playing = false;
  level = 1;
  fade: Fade | undefined;
  pastRestartThreshold = false;
  lastReportedSecond = -1;
  underrunFrames = 0;
  preloadedSent = false;
  endedSent = false;
  errorSent = false;
  stalledSent = false;
  /** The file's own length, once decoded. */
  duration: number | undefined;
  /** The track encoded ahead of time, when it has been. */
  packets: StoredPackets | undefined;
  /**
   * Where the decoder's next frame is, while stored packets play and the
   * decoder is left behind; undefined while it keeps up with `position`.
   */
  decoderPosition: number | undefined;
  /** Where a decoder opened to take over from stored packets takes over. */
  resumeAt: number | undefined;
  /** Decoders opened again for this handover after one failed. */
  resumeTries = 0;
  /** What its loudness is turned by, apart from fades. */
  private trim: Ramp = { from: 1, to: 1, start: 0, length: 0 };

  constructor(
    readonly entryId: string,
    readonly url: string,
    private factory: DecoderFactory,
    startSeconds = 0,
    readonly input?: StreamInput,
  ) {
    this.position = startSeconds;
    this.decoder = factory(url, startSeconds, input);
  }

  /** Moves playback to `seconds`, skipping decoded audio when it can. */
  seek(seconds: number) {
    // Behind stored packets, the decoder is where it was left, not here.
    const from = this.decoderPosition ?? this.position;
    this.decoderPosition = undefined;
    this.resumeAt = undefined;
    this.resumeTries = 0;
    // In whole samples, so rounding in the positions doesn't read as a step
    // backwards and reopen the decoder.
    const ahead = Math.round((seconds - from) * sampleRate);
    if (
      ahead >= 0 &&
      ahead <= this.decoder.bufferedFrames &&
      !this.decoder.error
    ) {
      let skip = ahead;
      const scratch = new Float32Array(Math.min(skip, sampleRate) * 2);
      while (skip > 0) {
        const read = this.decoder.read(scratch, Math.min(skip, sampleRate));
        if (!read) break;
        skip -= read;
      }
    } else {
      this.reopen(seconds);
    }
    this.position = seconds;
    this.underrunFrames = 0;
    this.endedSent = false;
    this.errorSent = false;
    this.stalledSent = false;
  }

  gainAt(sample: number) {
    const fade = this.fade;
    if (!fade) return this.level;
    const progress = Math.min(
      1,
      Math.max(0, (sample - fade.start) / fade.length),
    );
    const angle = progress * (Math.PI / 2);
    return fade.direction === "in" ? Math.sin(angle) : Math.cos(angle);
  }

  /** At unity the first deck can decode straight into the cleared mix. */
  unscaled(at: number) {
    return (
      !this.fade &&
      this.level === 1 &&
      this.trim.to === 1 &&
      at >= this.trim.start + this.trim.length
    );
  }

  setLevel(level: number) {
    this.fade = undefined;
    this.level = level;
  }

  trimAt(sample: number) {
    const { from, to, start, length } = this.trim;
    if (length <= 0 || sample >= start + length) return to;
    return from + ((to - from) * Math.max(0, sample - start)) / length;
  }

  /** Turns its loudness to `gain`, gliding over `length` samples from `at`. */
  setTrim(gain: number, at: number, length = 0) {
    if (gain === this.trim.to) return;
    this.trim = { from: this.trimAt(at), to: gain, start: at, length };
  }

  /** Leaves the decoder where it is while stored packets play. */
  holdDecoder() {
    this.decoderPosition ??= this.position;
  }

  /**
   * Opens a decoder where playback is, to take over from stored packets once
   * playback reaches `seconds`, ahead of it.
   */
  prepareResume(seconds: number) {
    this.reopen(this.position);
    this.decoderPosition = this.position;
    this.resumeAt = seconds;
  }

  /** Frames the decoder must read to come up to `position`. */
  get decoderBehind() {
    return this.decoderPosition === undefined
      ? 0
      : Math.max(
          0,
          Math.round((this.position - this.decoderPosition) * sampleRate),
        );
  }

  /**
   * The decoder holds what it takes to come up to `position` and render the
   * next packet, or has nothing more to give.
   */
  get decoderReady() {
    const decoder = this.decoder;
    if (decoder.error) return false;
    return (
      decoder.drained ||
      decoder.bufferedFrames >= this.decoderBehind + packetFrames
    );
  }

  /** Brings a decoder left behind by stored packets up to `position`. */
  syncDecoder() {
    if (this.decoderPosition === undefined) return;
    const position = this.position;
    // seek() works from the decoder's place, and lands back on `position`.
    this.position = this.decoderPosition;
    this.seek(position);
  }

  close() {
    this.decoder.close();
  }

  /**
   * Swaps in a decoder at `seconds`. Opening one can throw, and this runs from
   * the pacer, so that becomes a failed decoder, reported like any other.
   */
  private reopen(seconds: number) {
    this.decoder.close();
    try {
      this.decoder = this.factory(this.url, seconds, this.input);
    } catch (error) {
      this.decoder = failedDecoder(String(error));
    }
  }
}

function failedDecoder(error: string): Decoder {
  return {
    error,
    drained: false,
    bufferedFrames: 0,
    read: () => 0,
    close: () => {},
  };
}

type NextEntry = {
  entryId: string;
  url: string;
  introSeconds: number;
  fadeInSeconds: number;
  stream?: StreamInput;
  gainDb?: number;
};

type Ramp = { from: number; to: number; start: number; length: number };

/**
 * The music side of the native backend: the media page's decks, crossfades,
 * volume and ducking stages and limiter, driven by the coordinator's media
 * messages and rendered 20 ms at a time. Timing runs on the sample clock, so
 * transitions land on exact samples instead of animation frames.
 */
export class AudioEngine {
  readonly ducking = new DuckingController();
  private decks = new Map<string, Deck>();
  private currentId: string | undefined;
  private nextEntry: NextEntry | undefined;
  private currentOutro: number | undefined;
  private currentFadeOut = 0;
  /** The length the coordinator listed, until the decoder opens the file. */
  private listedDuration: number | undefined;
  private transitionMode: TransitionMode = "none";
  private transitioning = false;
  private handoff:
    { at: number; previousId: string; nextId: string } | undefined;
  private fadeEnd: { at: number; previousId: string } | undefined;
  private master = 1;
  private duck: Ramp = { from: 1, to: 1, start: 0, length: 0 };
  private duckTimer: ReturnType<typeof setTimeout> | undefined;
  private tone: { frequency: number; phase: number } | undefined;
  private clock = 0;
  private compressor = new Compressor(sampleRate);
  private scratch = new Float32Array(0);
  private rested = false;
  /** The decks the last preload listed. */
  private kept = new Set<string>();
  /** Stored packets that came before their deck. */
  private pendingPackets = new Map<string, StoredPackets>();
  /** Times each entry's deck was dropped, so late packets can be too. */
  private replacedSources = new Map<string, number>();
  /** The deck stored packets are playing, if any. */
  private storedDeck: Deck | undefined;
  /** Since when the sound has held still enough for stored packets. */
  private steadySince: number | undefined;
  /** See takePrimer(). */
  private primer: Float32Array | undefined;

  constructor(
    private decoderFactory: DecoderFactory,
    private emit: MediaEmit,
    private loadPackets?: PacketLoader,
  ) {}

  /** Handles one coordinator media message. Returns false when unhandled. */
  handle(message: Record<string, any>) {
    try {
      return this.dispatch(message);
    } catch (error) {
      this.emit(
        message.type === "play" || message.type === "resume"
          ? "track_error"
          : "fatal",
        { entryId: this.currentId, message: errorMessage(error) },
      );
      return true;
    }
  }

  setVolume(value: number) {
    this.master = volumeGain(value);
  }

  setDuckingMode(mode: unknown) {
    this.applyDuck(this.ducking.setMode(parseDuckingMode(mode), Date.now()));
  }

  /** Lands the duck stage on a decision, holding wherever a ramp got to. */
  applyDuck = (decision: DuckDecision | undefined) => {
    if (!decision) return;
    clearTimeout(this.duckTimer);
    this.duckTimer = undefined;
    this.duck = {
      from: this.duckAt(this.clock),
      to: decision.gain,
      start: this.clock,
      length: Math.round(decision.rampSeconds * sampleRate),
    };
    if (decision.recheckMs !== undefined)
      this.duckTimer = setTimeout(
        () => this.applyDuck(this.ducking.tick(Date.now())),
        decision.recheckMs,
      );
  };

  get duckGain() {
    return this.duckAt(this.clock);
  }

  /** Where the current track is, for the video card. */
  progress() {
    const deck = this.currentId ? this.decks.get(this.currentId) : undefined;
    if (!deck) return undefined;
    return {
      position: deck.position,
      duration: this.durationOf(deck),
      ...(deck.input?.live ? { streamStart: deck.decoder.streamStart } : {}),
    };
  }

  /** Like the page's `audio.duration`: the file's, once it is known. */
  private durationOf(deck: Deck) {
    // ffmpeg reports the file length when opening it. Keep it across seeks.
    // A stream can describe just one segment, so keep its listed duration.
    if (!deck.input) deck.duration ??= deck.decoder.duration;
    return deck.duration ?? this.listedDuration;
  }

  get current() {
    return this.currentId;
  }

  /** Clears every deck and the playing track, like the page's stop(). */
  stop() {
    this.clearTransition();
    this.currentId = undefined;
    this.nextEntry = undefined;
    this.currentOutro = undefined;
    this.currentFadeOut = 0;
    this.listedDuration = undefined;
    for (const deck of this.decks.values()) this.discard(deck);
    this.storedDeck = undefined;
    this.steadySince = undefined;
  }

  stopTone() {
    this.tone = undefined;
  }

  dispose() {
    this.stop();
    this.stopTone();
    clearTimeout(this.duckTimer);
    this.applyDuck(this.ducking.reset());
    clearTimeout(this.duckTimer);
  }

  private dispatch(message: Record<string, any>) {
    switch (message.type) {
      case "tone":
        this.tone = { frequency: Number(message.frequency) || 440, phase: 0 };
        this.emit("playing", { frequency: this.tone.frequency });
        return true;
      case "preload":
        this.nextEntry = (message.entries as NextEntry[]).find(
          (entry) => entry.entryId === message.nextEntryId,
        );
        this.preload(message.entries);
        return true;
      case "play":
        this.play(message);
        return true;
      case "replay":
        if (this.currentId === message.entryId) this.replay(message);
        return true;
      case "pause":
        this.cancelTransition();
        for (const deck of this.decks.values()) deck.playing = false;
        this.emit("paused");
        return true;
      case "resume": {
        const deck = this.currentId
          ? this.decks.get(this.currentId)
          : undefined;
        if (deck) deck.playing = true;
        this.emit("playing", { entryId: this.currentId });
        return true;
      }
      case "seek":
        if (this.currentId) this.seek(message);
        return true;
      case "status": {
        // Where playback is, for an app that attached again after a restart.
        const deck = this.currentId
          ? this.decks.get(this.currentId)
          : undefined;
        this.emit("status", {
          entryId: deck ? this.currentId : undefined,
          seconds: deck?.position,
          playing: deck?.playing ?? false,
        });
        return true;
      }
      case "stop":
        this.stop();
        return true;
      case "gain": {
        // A playing track's loudness, measured once it had started, glides
        // in rather than jumps.
        const deck = this.decks.get(message.entryId);
        deck?.setTrim(
          decibels(message.gainDb),
          this.clock,
          deck.playing ? trimGlideFrames : 0,
        );
        return true;
      }
      case "volume":
        this.setVolume(Number(message.value));
        return true;
      case "ducking_mode":
        this.setDuckingMode(message.mode);
        return true;
      case "transition_mode":
        this.transitionMode = message.mode;
        if (this.transitioning) this.cancelTransition();
        return true;
      case "packets":
        this.receivePackets(message);
        return true;
      default:
        return false;
    }
  }

  private deck(
    entryId: string,
    url: string,
    startSeconds = 0,
    input?: StreamInput,
  ) {
    const existing = this.decks.get(entryId);
    if (existing?.url === url) return existing;
    if (existing) this.discard(existing);
    const deck = new Deck(
      entryId,
      url,
      this.decoderFactory,
      startSeconds,
      input,
    );
    if (!input) deck.packets = this.pendingPackets.get(entryId);
    this.pendingPackets.delete(entryId);
    this.decks.set(entryId, deck);
    return deck;
  }

  private preload(entries: NextEntry[]) {
    const keep = new Set([this.currentId, ...entries.map((e) => e.entryId)]);
    for (const entry of entries) {
      // The next track starts at its intro when a transition will play it, so
      // decode from there; otherwise `play` starts it from the top.
      const start =
        entry.entryId === this.nextEntry?.entryId &&
        this.transitionMode !== "none"
          ? Number(entry.introSeconds) || 0
          : 0;
      this.deck(entry.entryId, entry.url, start, entry.stream).setTrim(
        decibels(entry.gainDb),
        this.clock,
      );
    }
    for (const [entryId, deck] of this.decks)
      if (!keep.has(entryId)) this.discard(deck);
    this.kept = new Set(entries.map((entry) => entry.entryId));
    this.rewindKept();
  }

  /**
   * Takes a kept deck that is done playing, like the track before this one,
   * back to the top ahead of time, so going back to it starts at once
   * instead of decoding from the beginning again first.
   */
  private rewindKept() {
    for (const [entryId, deck] of this.decks) {
      if (
        !this.kept.has(entryId) ||
        entryId === this.currentId ||
        entryId === this.nextEntry?.entryId ||
        deck.playing ||
        // One that failed would only fail again; play() retries it if
        // someone goes back to it.
        deck.decoder.error ||
        (deck.position === 0 && !deck.stalledSent)
      )
        continue;
      try {
        deck.seek(0);
        deck.pastRestartThreshold = false;
        deck.lastReportedSecond = -1;
      } catch {
        // This runs from the pacer: a decoder that can't be started is
        // dropped, and going back to the track opens it afresh.
        this.discard(deck);
      }
    }
  }

  /**
   * Closes `deck` and forgets it. Packets still loading for it are dropped,
   * since a later deck for the same entry may play another file.
   */
  private discard(deck: Deck) {
    const { entryId } = deck;
    deck.close();
    this.decks.delete(entryId);
    this.pendingPackets.delete(entryId);
    this.replacedSources.set(
      entryId,
      (this.replacedSources.get(entryId) ?? 0) + 1,
    );
  }

  private play(message: Record<string, any>) {
    this.tone = undefined;
    // The same entry from another file, as when video mode prepares it
    // again, starts over rather than carrying on, as does one whose stream
    // failed or stalled and is being picked up again.
    const existing = this.decks.get(message.entryId);
    const alreadyPlaying =
      this.currentId === message.entryId &&
      existing !== undefined &&
      existing.url === message.url &&
      !existing.decoder.error &&
      !existing.stalledSent;
    if (!alreadyPlaying) {
      this.cancelTransition(message.entryId);
      const previous = this.currentId
        ? this.decks.get(this.currentId)
        : undefined;
      if (previous) previous.playing = false;
    }
    this.currentId = message.entryId;
    this.currentOutro = message.outroSeconds;
    this.currentFadeOut = message.fadeOutSeconds ?? 0;
    this.listedDuration =
      Number(message.duration) > 0 ? Number(message.duration) : undefined;
    const deck = this.deck(
      message.entryId,
      message.url,
      0,
      message.stream as StreamInput | undefined,
    );
    deck.setTrim(decibels(message.gainDb), this.clock);
    if (!alreadyPlaying) {
      if (deck.position !== 0 || deck.decoder.error || deck.stalledSent)
        deck.seek(0);
      else {
        deck.endedSent = false;
        deck.errorSent = false;
      }
      deck.setLevel(1);
      deck.playing = true;
    }
    this.emit("playing", { entryId: message.entryId });
  }

  private replay(message: Record<string, any>) {
    this.cancelTransition();
    const deck = this.decks.get(message.entryId);
    if (!deck) return;
    deck.seek(Number(message.introSeconds) || 0);
    // Rewinding puts the clock behind the last reported second, which would
    // otherwise mute position reports until playback passed the old end.
    deck.pastRestartThreshold = deck.position > 5;
    deck.lastReportedSecond = -1;
    deck.setLevel(1);
    deck.playing = true;
    this.emit("playing", { entryId: message.entryId });
  }

  private seek(message: Record<string, any>) {
    this.cancelTransition();
    const deck = this.decks.get(this.currentId!);
    if (!deck) return;
    const seconds =
      message.seconds ?? deck.position + Number(message.offset ?? 0);
    const clamped = Math.max(
      0,
      Math.min(this.durationOf(deck) ?? Infinity, Number(seconds)),
    );
    deck.seek(clamped);
    deck.pastRestartThreshold = deck.position > 5;
    // reports count on from here, even back before the last one
    deck.lastReportedSecond = Math.floor(deck.position);
    this.emit("playback_position", {
      entryId: this.currentId,
      seconds: deck.position,
    });
  }

  private clearTransition() {
    this.transitioning = false;
    this.handoff = undefined;
    this.fadeEnd = undefined;
  }

  private cancelTransition(keepId = this.currentId) {
    this.clearTransition();
    for (const [entryId, deck] of this.decks) {
      deck.setLevel(entryId === keepId ? 1 : 0);
      if (entryId !== keepId) deck.playing = false;
    }
  }

  private crossfadeSeconds() {
    if (this.transitionMode !== "adaptive" || !this.nextEntry) return 0;
    const seconds = Math.min(
      8,
      this.currentFadeOut,
      this.nextEntry.fadeInSeconds,
    );
    return Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  }

  private transitionDue(current: Deck) {
    const next = this.nextEntry;
    if (
      !next ||
      next.entryId === this.currentId ||
      this.currentOutro === undefined ||
      this.transitionMode === "none" ||
      this.transitioning ||
      !current.playing
    )
      return false;
    const deck = this.decks.get(next.entryId);
    if (
      !deck ||
      deck.decoder.error ||
      (deck.decoder.bufferedFrames < readyFrames && !deck.decoder.drained)
    )
      return false;
    return current.position >= this.currentOutro - this.crossfadeSeconds();
  }

  private beginTransition() {
    const next = this.nextEntry!;
    const previousId = this.currentId!;
    const previous = this.decks.get(previousId)!;
    const deck = this.deck(next.entryId, next.url, 0, next.stream);
    deck.setTrim(decibels(next.gainDb), this.clock);
    const seconds = this.crossfadeSeconds();
    this.transitioning = true;
    const intro = Number(next.introSeconds) || 0;
    if (deck.position !== intro) deck.seek(intro);
    deck.pastRestartThreshold = deck.position > 5;
    deck.playing = true;
    if (!seconds) {
      deck.setLevel(1);
      previous.playing = false;
      this.currentId = next.entryId;
      this.transitioning = false;
      this.emit("transition", { entryId: previousId });
      return;
    }
    const length = Math.round(seconds * sampleRate);
    previous.fade = { start: this.clock, length, direction: "out" };
    deck.fade = { start: this.clock, length, direction: "in" };
    this.handoff = {
      at: this.clock + Math.round(length / 2),
      previousId,
      nextId: next.entryId,
    };
    this.fadeEnd = {
      at: this.clock + length + Math.round(0.05 * sampleRate),
      previousId,
    };
  }

  private runSchedule() {
    const handoff = this.handoff;
    if (handoff && this.clock >= handoff.at) {
      this.handoff = undefined;
      if (this.transitioning && this.currentId === handoff.previousId) {
        this.currentId = handoff.nextId;
        this.emit("transition", { entryId: handoff.previousId });
      }
    }
    const fadeEnd = this.fadeEnd;
    if (fadeEnd && this.clock >= fadeEnd.at) {
      this.fadeEnd = undefined;
      const previous = this.decks.get(fadeEnd.previousId);
      if (previous) {
        previous.playing = false;
        previous.setLevel(1);
      }
      // The incoming deck finished its fade-in at gain 1.
      for (const deck of this.decks.values())
        if (deck.fade?.direction === "in") deck.setLevel(1);
      this.transitioning = false;
      this.rewindKept();
    }
    const current = this.currentId ? this.decks.get(this.currentId) : undefined;
    if (current && this.transitionDue(current)) this.beginTransition();
  }

  private duckAt(sample: number) {
    const { from, to, start, length } = this.duck;
    if (length <= 0 || sample >= start + length) return to;
    return from + ((to - from) * (sample - start)) / length;
  }

  /**
   * The last render was silence with nothing still to come out of the
   * limiter, so a ready-made packet of silence can be sent in its place.
   */
  get resting() {
    return this.rested;
  }

  /** Renders stereo frames, optionally into the pacer's reusable buffer. */
  render(frames: number, buffer?: Float32Array) {
    this.runSchedule();
    const out =
      buffer?.length === frames * 2
        ? buffer.fill(0)
        : new Float32Array(frames * 2);
    // Paused or idle, once the limiter has let go: what follows would only
    // work out zeros, which `out` already is.
    this.rested = !this.tone && this.compressor.resting && !this.anyPlaying();
    if (this.rested) {
      for (const deck of this.decks.values()) this.reportLoad(deck);
      this.clock += frames;
      return out;
    }
    let first = true;
    for (const deck of this.decks.values()) {
      if (!deck.playing) continue;
      this.renderDeck(deck, out, frames, first);
      first = false;
    }
    for (const deck of this.decks.values()) this.reportLoad(deck);
    if (this.tone) {
      const step = (2 * Math.PI * this.tone.frequency) / sampleRate;
      for (let index = 0; index < frames; index++) {
        const value = Math.sin(this.tone.phase);
        this.tone.phase = (this.tone.phase + step) % (2 * Math.PI);
        out[index * 2] = out[index * 2]! + value;
        out[index * 2 + 1] = out[index * 2 + 1]! + value;
      }
    }
    if (this.clock >= this.duck.start + this.duck.length) {
      const gain = this.master * this.duck.to;
      if (gain !== 1)
        for (let i = 0; i < out.length; i++) out[i] = out[i]! * gain;
    } else {
      for (let index = 0; index < frames; index++) {
        const gain = this.master * this.duckAt(this.clock + index);
        out[index * 2] = out[index * 2]! * gain;
        out[index * 2 + 1] = out[index * 2 + 1]! * gain;
      }
    }
    this.compressor.process(out);
    this.clock += frames;
    return out;
  }

  private anyPlaying() {
    for (const deck of this.decks.values()) if (deck.playing) return true;
    return false;
  }

  private renderDeck(
    deck: Deck,
    out: Float32Array,
    frames: number,
    first: boolean,
  ) {
    deck.syncDecoder();
    const isCurrent = deck.entryId === this.currentId;
    const decoder = deck.decoder;
    if (decoder.error) {
      deck.playing = false;
      if (isCurrent && !deck.errorSent) {
        deck.errorSent = true;
        this.emit("track_error", {
          entryId: deck.entryId,
          message: decoder.error,
        });
      }
      return;
    }
    const direct = first && deck.unscaled(this.clock);
    if (!direct && this.scratch.length < frames * 2)
      this.scratch = new Float32Array(frames * 2);
    const read = decoder.read(direct ? out : this.scratch, frames);
    if (!direct)
      for (let index = 0; index < read; index++) {
        const sample = this.clock + index;
        const gain = deck.gainAt(sample) * deck.trimAt(sample);
        out[index * 2] = out[index * 2]! + this.scratch[index * 2]! * gain;
        out[index * 2 + 1] =
          out[index * 2 + 1]! + this.scratch[index * 2 + 1]! * gain;
      }
    if (read) {
      deck.position += read / sampleRate;
      this.reportPosition(deck);
    }
    if (read < frames) {
      if (decoder.drained) {
        deck.playing = false;
        const handoff = this.handoff;
        if (isCurrent && handoff?.previousId === deck.entryId) {
          // A crossfade that began in the track's last seconds: it ran out
          // before the handoff, with the next track already heard. That
          // one takes over now; `track_ended` would have the coordinator
          // play it from the top again.
          this.handoff = undefined;
          this.currentId = handoff.nextId;
          this.emit("transition", { entryId: deck.entryId });
        } else if (isCurrent && !deck.endedSent) {
          deck.endedSent = true;
          this.emit("track_ended", { entryId: deck.entryId });
        }
        return;
      }
      deck.underrunFrames += frames - read;
      if (
        isCurrent &&
        !deck.stalledSent &&
        deck.underrunFrames >= stallFrames
      ) {
        deck.stalledSent = true;
        this.emit("stalled", { entryId: deck.entryId });
      }
    } else deck.underrunFrames = 0;
  }

  /** Takes in a track encoded ahead of time, for its deck now or later. */
  private receivePackets(message: Record<string, any>) {
    const entryId = String(message.entryId ?? "");
    const gain = Number(message.gain);
    if (!entryId || !this.loadPackets || !(gain >= 0)) return;
    // Already here at this gain, as when the song preloaded now plays.
    const known =
      this.decks.get(entryId)?.packets ?? this.pendingPackets.get(entryId);
    if (known?.gain === gain) return;
    const source = this.replacedSources.get(entryId);
    void this.loadPackets(String(message.url ?? ""))
      .then((list) => {
        if (!list?.length) return;
        // Made from a file this entry no longer plays.
        if (this.replacedSources.get(entryId) !== source) return;
        const stored = { gain, list };
        const deck = this.decks.get(entryId);
        if (deck) {
          if (!deck.input) deck.packets = stored;
          return;
        }
        // Only a few, for decks about to be made.
        this.pendingPackets.set(entryId, stored);
        for (const key of this.pendingPackets.keys()) {
          if (this.pendingPackets.size <= 3) break;
          this.pendingPackets.delete(key);
        }
      })
      // The loader logs; the track plays as it would without them.
      .catch(() => {});
  }

  /**
   * Whether `deck` sounds exactly as its stored packets do now: playing on
   * its own, at full level, with no fade, duck, tone or transition, at the
   * gain they were made at.
   */
  private soundsStored(deck: Deck | undefined) {
    if (!deck?.packets || !deck.playing || deck.input) return false;
    if (deck.entryId !== this.currentId || deck.fade || deck.level !== 1)
      return false;
    if (this.tone || this.transitioning || this.handoff || this.fadeEnd)
      return false;
    for (const other of this.decks.values())
      if (other !== deck && other.playing) return false;
    const clock = this.clock;
    const duck = this.duck;
    if (duck.length > 0 && clock < duck.start + duck.length) return false;
    if (Math.abs(duck.to - 1) > 1e-6) return false;
    const trim = deck.trimAt(clock);
    if (Math.abs(trim - deck.trimAt(clock + steadyFrames)) > 1e-9) return false;
    const gain = this.master * trim;
    if (Math.abs(gain - deck.packets.gain) > 1e-4 * Math.max(1, gain))
      return false;
    if (
      this.transitionMode !== "none" &&
      this.nextEntry &&
      this.currentOutro !== undefined &&
      deck.position >=
        this.currentOutro - this.crossfadeSeconds() - transitionMarginSeconds
    )
      return false;
    return true;
  }

  /**
   * The current track's next 20 ms as a stored packet, while nothing about
   * the sound is changing, advancing the clock as render() would; or
   * undefined, to render and encode it instead. Stored packets take over
   * once the sound has held still for half a second. When something
   * changes, they play on until a decoder opened ahead takes over, so the
   * switch back is seamless.
   */
  storedPacket(frames: number) {
    if (frames !== packetFrames) return undefined;
    this.runSchedule();
    const deck = this.currentId ? this.decks.get(this.currentId) : undefined;
    // Another track now: the compressor last heard this one long ago.
    if (this.storedDeck && this.storedDeck !== deck) this.leaveStored();
    const steady = this.soundsStored(deck);
    if (!steady) this.steadySince = undefined;
    if (!this.storedDeck) {
      if (!steady) return undefined;
      this.steadySince ??= this.clock;
      if (this.clock - this.steadySince < steadyFrames) return undefined;
      this.storedDeck = deck!;
    } else if (!steady) {
      // Something changed: play on while a decoder opened ahead gets ready,
      // as long as the stored sound is still the deck's own.
      const alone = ![...this.decks.values()].some(
        (other) => other !== deck && other.playing,
      );
      if (
        !deck?.packets ||
        !deck.playing ||
        deck.fade ||
        this.tone ||
        this.transitioning ||
        !alone
      ) {
        this.leaveStored(deck);
        return undefined;
      }
      if (deck.resumeAt === undefined) {
        const at = deck.position + resumeLeadSeconds;
        if (at >= (this.durationOf(deck) ?? Infinity)) {
          this.leaveStored(deck);
          return undefined;
        }
        deck.prepareResume(at);
      }
      // Speech can't wait out the lead: take over as soon as the decoder can.
      if (this.duck.to < 1 - 1e-6 && deck.decoderReady) {
        this.leaveStored(deck);
        return undefined;
      }
      if (deck.position + packetFrames / sampleRate / 2 >= deck.resumeAt!) {
        if (deck.decoder.error && deck.resumeTries < resumeRetries) {
          // The decoder opened ahead failed: try once more, playing on.
          deck.resumeTries++;
          deck.prepareResume(deck.position + resumeLeadSeconds);
        } else if (
          deck.decoderReady ||
          deck.decoder.error ||
          deck.position - deck.resumeAt! >= resumeWaitSeconds
        ) {
          // A terminal error must reach renderDeck rather than letting
          // syncDecoder seek on the failed decoder and open a third one.
          if (deck.decoder.error) deck.decoderPosition = undefined;
          this.leaveStored(deck);
          return undefined;
        }
        // Not ready yet: play on from the stored packets.
      }
    }
    const stored = this.storedDeck!;
    // Steady again past a handover that wasn't needed after all: the next
    // change opens a decoder afresh.
    if (
      steady &&
      stored.resumeAt !== undefined &&
      stored.position >= stored.resumeAt
    ) {
      stored.resumeAt = undefined;
      stored.resumeTries = 0;
    }
    return this.playStored(stored);
  }

  /**
   * Ends stored playback. When `deck` plays on and its decoder holds the
   * audio stored packets played since it opened, that audio goes through the
   * compressor first, so it carries on from where the stored sound is;
   * otherwise the compressor starts afresh, as what it holds is from before
   * stored packets took over.
   */
  private leaveStored(deck?: Deck) {
    this.storedDeck = undefined;
    if (
      deck?.playing &&
      deck.decoderPosition !== undefined &&
      deck.decoderReady &&
      !deck.decoder.drained
    ) {
      this.prime(deck);
      return;
    }
    this.compressor = new Compressor(sampleRate);
    this.primer = undefined;
  }

  /** Feeds the compressor what `deck` played up to now from its decoder. */
  private prime(deck: Deck) {
    let left = deck.decoderBehind;
    const start = this.clock - left;
    const chunk = new Float32Array(Math.min(left, sampleRate) * 2);
    const tail = new Float32Array(primerFrames * 2);
    let done = 0;
    while (left > 0) {
      const read = deck.decoder.read(chunk, Math.min(left, sampleRate));
      if (!read) break;
      for (let index = 0; index < read; index++) {
        const sample = start + done + index;
        const gain =
          deck.gainAt(sample) *
          deck.trimAt(sample) *
          this.master *
          this.duckAt(sample);
        chunk[index * 2] = chunk[index * 2]! * gain;
        chunk[index * 2 + 1] = chunk[index * 2 + 1]! * gain;
      }
      const out = chunk.subarray(0, read * 2);
      this.compressor.process(out);
      // Keep the last few packets' worth, for the live encoder.
      const keep = Math.min(read, primerFrames);
      tail.copyWithin(0, keep * 2);
      tail.set(out.subarray((read - keep) * 2), (primerFrames - keep) * 2);
      done += read;
      left -= read;
    }
    deck.decoderPosition = undefined;
    deck.resumeAt = undefined;
    deck.resumeTries = 0;
    const whole = Math.floor(Math.min(done, primerFrames) / packetFrames);
    this.primer = whole
      ? tail.slice((primerFrames - whole * packetFrames) * 2)
      : undefined;
  }

  /**
   * The audio just before rendering took over from stored packets, after the
   * compressor, in whole packets: the live encoder encodes and drops it, so
   * it carries on from that sound rather than from whatever it encoded last.
   */
  takePrimer() {
    const primer = this.primer;
    this.primer = undefined;
    return primer;
  }

  private playStored(deck: Deck) {
    const packet = deck.packets!.list[Math.round(deck.position * 50)];
    if (!packet) {
      // Past the last packet: the track has ended, as a drained decoder says.
      this.leaveStored();
      deck.playing = false;
      if (!deck.endedSent) {
        deck.endedSent = true;
        this.emit("track_ended", { entryId: deck.entryId });
      }
      return undefined;
    }
    deck.holdDecoder();
    this.rested = false;
    this.clock += packetFrames;
    deck.position += packetFrames / sampleRate;
    deck.underrunFrames = 0;
    this.reportPosition(deck);
    for (const other of this.decks.values()) this.reportLoad(other);
    return packet;
  }

  // The page reported through <audio> timeupdate: every two seconds, and as
  // soon as playback crosses the five-second restart threshold.
  private reportPosition(deck: Deck) {
    const pastRestartThreshold = deck.position > 5;
    const second = Math.floor(deck.position);
    if (
      pastRestartThreshold === deck.pastRestartThreshold &&
      second - deck.lastReportedSecond < 2
    )
      return;
    deck.pastRestartThreshold = pastRestartThreshold;
    deck.lastReportedSecond = second;
    this.emit("playback_position", {
      entryId: deck.entryId,
      seconds: deck.position,
    });
  }

  private reportLoad(deck: Deck) {
    if (deck.preloadedSent) return;
    if (
      deck.decoder.bufferedFrames >= preloadedFrames ||
      deck.decoder.drained
    ) {
      deck.preloadedSent = true;
      this.emit("preloaded", { entryId: deck.entryId });
    }
  }
}
