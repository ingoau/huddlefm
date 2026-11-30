import { expect, test } from "bun:test";
import { deliberateMediaEnd, mediaClose, RejoinBudget } from "./auto-rejoin.ts";

test("names the media's close code and keeps its reason short and safe", () => {
  expect(
    mediaClose("ended", { code: 5, reason: "Chime audio status 410" }),
  ).toEqual({
    mediaEvent: "ended",
    mediaCode: 5,
    mediaCodeName: "meetingEnded",
    mediaMessage: "Chime audio status 410",
  });
  expect(mediaClose("ended", { code: 99 }).mediaCodeName).toBe("unknown");
  const fatal = mediaClose("fatal", {
    message: `token=xoxc-123 ${"x".repeat(500)}`,
  });
  expect(fatal.mediaCode).toBeUndefined();
  expect(fatal.mediaMessage).toStartWith("token=[redacted]");
  expect(fatal.mediaMessage!.length).toBe(200);
});

test("only a leave, a removal or another device is a deliberate end", () => {
  for (const code of [1, 2, 22])
    expect(deliberateMediaEnd(mediaClose("ended", { code }))).toBeTrue();
  for (const code of [3, 5, 14, 18, 25])
    expect(deliberateMediaEnd(mediaClose("ended", { code }))).toBeFalse();
  expect(deliberateMediaEnd(mediaClose("fatal", { message: "x" }))).toBeFalse();
});

test("allows a session a few rejoins an hour", () => {
  const budget = new RejoinBudget(3, 60_000);
  expect([0, 1, 2, 3].map((at) => budget.take("a", at))).toEqual([
    true,
    true,
    true,
    false,
  ]);
  expect(budget.take("b", 3)).toBeTrue();
  // Each one frees up an hour after it was spent.
  expect(budget.take("a", 60_000)).toBeTrue();
  expect(budget.take("a", 60_000)).toBeFalse();
  expect(budget.take("a", 60_001)).toBeTrue();
});
