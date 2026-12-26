// Songs encoded once, ahead of time, so the media process can send stored
// Opus packets while nothing about the sound is changing, instead of
// decoding, compressing and encoding every 20 ms. It renders exactly what the
// audio engine would for one deck playing on its own at a fixed gain: the
// same compressor and the same encoder settings, from the top of the track.
//
// The file is a short header and then each 20 ms packet as a 16-bit length
// and its bytes. Run as a script, it renders one file:
//
//   bun src/native-media/prerender.ts <input> <output> <gain>
import { createEncoder, Application, Signal } from "libopus-wasm";
import { rename, rm } from "node:fs/promises";
import { Compressor } from "./compressor.ts";
import { sampleRate } from "./decoder.ts";

/** Samples per channel in one 20 ms packet. */
export const packetFrames = sampleRate / 50;
const magic = Buffer.from("HFMPKT1\n");

/** The live encoder's settings, which a stored packet has to match. */
export const opusSettings = {
  application: Application.Audio,
  signal: Signal.Music,
  channels: 2,
  sampleRate,
  bitrate: 128_000,
  complexity: 10,
  vbr: true,
  fec: true,
  packetLossPercent: 5,
} as const;

/** Reads a packet file back into its packets, or undefined when it isn't one. */
export function parsePackets(data: Uint8Array) {
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (!bytes.subarray(0, magic.length).equals(magic)) return undefined;
  const packets: Buffer[] = [];
  let offset = magic.length;
  while (offset + 2 <= bytes.length) {
    const length = bytes.readUInt16LE(offset);
    offset += 2;
    if (offset + length > bytes.length) return undefined;
    packets.push(bytes.subarray(offset, offset + length));
    offset += length;
  }
  return offset === bytes.length ? packets : undefined;
}

/**
 * Renders `input` at `gain` into a packet file at `output`. Written to a
 * temporary name first, so a file that exists is always whole.
 */
export async function prerender(input: string, output: string, gain: number) {
  const opus = await createEncoder({ ...opusSettings });
  const compressor = new Compressor(sampleRate);
  const temporary = `${output}.${process.pid}.tmp`;
  const writer = Bun.file(temporary).writer();
  writer.write(magic);
  const decoder = Bun.spawn(
    [
      "ffmpeg",
      "-nostdin",
      "-hide_banner",
      "-loglevel",
      "error",
      "-i",
      input,
      "-vn",
      "-f",
      "f32le",
      "-ac",
      "2",
      "-ar",
      String(sampleRate),
      "pipe:1",
    ],
    { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  );
  const frame = new Float32Array(packetFrames * 2);
  const frameBytes = frame.byteLength;
  let filled = 0;
  let packets = 0;
  const flush = () => {
    for (let index = 0; index < frame.length; index++)
      frame[index] = frame[index]! * gain;
    compressor.process(frame);
    for (let index = 0; index < frame.length; index++)
      frame[index] = Math.max(-1, Math.min(1, frame[index]!));
    // Copied out of the encoder's memory, which the next packet reuses.
    const packet = Buffer.from(opus.encodeFloat(frame));
    const length = Buffer.alloc(2);
    length.writeUInt16LE(packet.length);
    writer.write(length);
    writer.write(packet);
    packets++;
    filled = 0;
  };
  const view = new Uint8Array(frame.buffer);
  try {
    for await (const chunk of decoder.stdout) {
      let offset = 0;
      while (offset < chunk.length) {
        const take = Math.min(frameBytes - filled, chunk.length - offset);
        view.set(chunk.subarray(offset, offset + take), filled);
        filled += take;
        offset += take;
        if (filled === frameBytes) flush();
      }
    }
    const code = await decoder.exited;
    if (code !== 0) {
      const stderr = await new Response(decoder.stderr).text();
      throw new Error(
        stderr.trim().split("\n").at(-1) || `ffmpeg exited ${code}`,
      );
    }
    // The last part-filled packet, padded with silence, then silence until
    // the end has come out of the compressor's look-ahead too, as it does
    // live. Past that the compressor only gives silence, so it stops there.
    let trailing = 0;
    if (filled > 0) {
      trailing = packetFrames - filled / 8;
      frame.fill(0, filled / 4);
      flush();
    }
    while (trailing < compressor.latencyFrames) {
      frame.fill(0);
      flush();
      trailing += packetFrames;
    }
    await writer.end();
    if (!packets) throw new Error("No audio to render");
    await rename(temporary, output);
    return packets;
  } catch (error) {
    decoder.kill("SIGKILL");
    await Promise.resolve(writer.end()).catch(() => {});
    await rm(temporary, { force: true });
    throw error;
  } finally {
    opus.free();
  }
}

if (import.meta.main) {
  const [input, output, gain] = process.argv.slice(2);
  const value = Number(gain);
  if (!input || !output || !Number.isFinite(value) || value < 0) {
    console.error("usage: prerender.ts <input> <output> <gain>");
    process.exit(2);
  }
  prerender(input, output, value).then(
    (packets) => {
      console.log(JSON.stringify({ packets }));
      process.exit(0);
    },
    (error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    },
  );
}
