import { expect, test } from "bun:test";
import {
  isTransientNetworkError,
  retryTransient,
  TransientNetworkError,
} from "./network-retry.ts";

function coded(message: string, code: string) {
  return Object.assign(new TypeError(message), { code });
}

test("treats errors from a network that is not up yet as transient", () => {
  // As Bun's fetch raised them while a router was still booting.
  for (const error of [
    coded("getaddrinfo EAI_AGAIN example.slack.com", "EAI_AGAIN"),
    coded("ECONNREFUSED: Unable to connect", "ECONNREFUSED"),
    coded("EPROTO: The TLS handshake failed", "EPROTO"),
    coded("socket hang up", "ECONNRESET"),
    new DOMException("The operation timed out.", "TimeoutError"),
    new TransientNetworkError("Socket Mode connection failed"),
    new Error("wrapped", { cause: coded("refused", "ECONNREFUSED") }),
  ])
    expect(isTransientNetworkError(error)).toBe(true);
});

test("treats answers from a service and other failures as final", () => {
  for (const error of [
    new Error("auth.test failed: invalid_auth"),
    new TypeError("Cannot read properties of undefined"),
    new DOMException("The operation was aborted.", "AbortError"),
    "EAI_AGAIN",
    undefined,
  ])
    expect(isTransientNetworkError(error)).toBe(false);
});

test("retries transient failures with growing waits until one succeeds", async () => {
  const waits: number[] = [];
  let attempts = 0;
  const result = await retryTransient(
    "test",
    async () => {
      if (++attempts < 6) throw coded("getaddrinfo EAI_AGAIN", "EAI_AGAIN");
      return "connected";
    },
    {
      initialDelayMs: 1_000,
      maxDelayMs: 10_000,
      sleep: async (ms) => waits.push(ms),
    },
  );
  expect(result).toBe("connected");
  expect(attempts).toBe(6);
  expect(waits).toEqual([1_000, 2_000, 4_000, 8_000, 10_000]);
});

test("fails at once on a failure the network did not cause", async () => {
  let attempts = 0;
  const waits: number[] = [];
  await expect(
    retryTransient(
      "test",
      async () => {
        attempts++;
        throw new Error("auth.test failed: invalid_auth");
      },
      { sleep: async (ms) => waits.push(ms) },
    ),
  ).rejects.toThrow("invalid_auth");
  expect(attempts).toBe(1);
  expect(waits).toEqual([]);
});
