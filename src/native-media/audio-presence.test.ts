import { expect, test } from "bun:test";
import { AudioPresence, type PresenceChange } from "./audio-presence.ts";
import type { AudioStreamIdInfo, SignalFrame } from "./signaling.ts";

const streams = (...entries: AudioStreamIdInfo[]) =>
  ({
    type: "AUDIO_STREAM_ID_INFO",
    audio_stream_id_info: { streams: entries },
  }) as SignalFrame;

const external = (userId: string) => `slack-R0HUDDLE-${userId}`;

function presence(resyncMs = 10_000) {
  const changes: PresenceChange[] = [];
  const tracker = new AudioPresence(
    "bot",
    (change) => changes.push(change),
    resyncMs,
  );
  return { tracker, changes };
}

test("logs people joining and leaving, but not the bot or screen shares", () => {
  const { tracker, changes } = presence();
  tracker.handle(
    streams(
      { audio_stream_id: 1, attendee_id: "bot" },
      {
        audio_stream_id: 2,
        attendee_id: "a1",
        external_user_id: external("UANDREW"),
      },
      { audio_stream_id: 3, attendee_id: "a1#content" },
      { audio_stream_id: 4, attendee_id: "bot#content" },
    ),
  );
  // A mute change is not a departure.
  tracker.handle(streams({ audio_stream_id: 2, muted: true }));
  tracker.handle(streams({ audio_stream_id: 3 }));
  tracker.handle(streams({ audio_stream_id: 2, dropped: true }));
  expect(changes).toEqual([
    { change: "joined", attendeeId: "a1", userId: "UANDREW", userAttendees: 1 },
    {
      change: "left",
      attendeeId: "a1",
      userId: "UANDREW",
      userAttendees: 0,
      dropped: true,
    },
  ]);
});

test("counts each device of a user", () => {
  const { tracker, changes } = presence();
  tracker.handle(
    streams(
      {
        audio_stream_id: 1,
        attendee_id: "a1",
        external_user_id: external("USAM"),
      },
      {
        audio_stream_id: 2,
        attendee_id: "a2",
        external_user_id: external("USAM"),
      },
    ),
  );
  tracker.handle(streams({ audio_stream_id: 1 }));
  expect(changes.map((c) => [c.change, c.attendeeId, c.userAttendees])).toEqual(
    [
      ["joined", "a1", 1],
      ["joined", "a2", 2],
      ["left", "a1", 1],
    ],
  );
});

test("a rebuilt connection logs only who changed", async () => {
  const { tracker, changes } = presence(5);
  tracker.handle(
    streams(
      {
        audio_stream_id: 1,
        attendee_id: "a1",
        external_user_id: external("UA"),
      },
      {
        audio_stream_id: 2,
        attendee_id: "b1",
        external_user_id: external("UB"),
      },
    ),
  );
  changes.length = 0;
  tracker.reset();
  // However long the connection takes to come back, nobody has left yet.
  await Bun.sleep(20);
  expect(changes).toEqual([]);
  // Chime lists everyone again, under new stream ids.
  tracker.handle(
    streams(
      {
        audio_stream_id: 7,
        attendee_id: "a1",
        external_user_id: external("UA"),
      },
      {
        audio_stream_id: 8,
        attendee_id: "c1",
        external_user_id: external("UC"),
      },
    ),
  );
  await Bun.sleep(20);
  expect(changes).toEqual([
    { change: "joined", attendeeId: "c1", userId: "UC", userAttendees: 1 },
    {
      change: "left",
      attendeeId: "b1",
      userId: "UB",
      userAttendees: 0,
      afterReconnect: true,
    },
  ]);
  // The new stream ids still map to their attendees.
  tracker.handle(streams({ audio_stream_id: 7 }));
  expect(changes.at(-1)).toMatchObject({ change: "left", attendeeId: "a1" });
  tracker.stop();
});

test("devices gone over a reconnect all count as gone", async () => {
  const { tracker, changes } = presence(5);
  tracker.handle(
    streams(
      {
        audio_stream_id: 1,
        attendee_id: "a1",
        external_user_id: external("USAM"),
      },
      {
        audio_stream_id: 2,
        attendee_id: "a2",
        external_user_id: external("USAM"),
      },
    ),
  );
  changes.length = 0;
  tracker.reset();
  tracker.handle(
    streams({
      audio_stream_id: 9,
      attendee_id: "b1",
      external_user_id: external("UB"),
    }),
  );
  await Bun.sleep(20);
  expect(
    changes
      .filter((c) => c.userId === "USAM")
      .map((c) => [c.change, c.attendeeId, c.userAttendees]),
  ).toEqual([
    ["left", "a1", 0],
    ["left", "a2", 0],
  ]);
  tracker.stop();
});
