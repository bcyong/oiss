import assert from "node:assert/strict";
import { test } from "node:test";
import { backoffMs, MAX_WAITS, retryWhenLimited } from "../eval/backoff.ts";

test("the evals wait 15 s, doubling to 2 minutes, with up to a quarter more at random", () => {
  assert.deepEqual([0, 1, 2, 3, 4, 7].map((w) => backoffMs(w, () => 0)), [15_000, 30_000, 60_000, 120_000, 120_000, 120_000]);
  assert.equal(backoffMs(0, () => 0.999_999), 18_750);
  assert.equal(backoffMs(5, () => 0.999_999), 150_000);
  for (let i = 0; i < 200; i++) {
    const ms = backoffMs(2);
    assert.ok(ms >= 60_000 && ms <= 75_000, String(ms));
  }
  // Eight waits at most: about 12 minutes before jitter.
  const total = Array.from({ length: MAX_WAITS }, (_, w) => backoffMs(w, () => 0)).reduce((a, b) => a + b, 0);
  assert.equal(total, 705_000);
});

/** A fake that answers 429 a set number of times, then the real thing; records the waits instead of sleeping. */
function setup(limitedTimes: number, how: "status" | "throw") {
  let calls = 0;
  const waits: number[] = [];
  const attempt = async () => {
    calls++;
    if (calls <= limitedTimes) {
      if (how === "throw") throw Object.assign(new Error("The model provider answered 429."), { code: "rate_limited" });
      return { status: 429 };
    }
    return { status: 200 };
  };
  const options = {
    limited: (r: { status: number }) => r.status === 429,
    limitedError: (e: unknown) => (e as { code?: string }).code === "rate_limited",
    sleep: async (ms: number) => void waits.push(ms),
    random: () => 0,
  };
  return { attempt, options, waits, calls: () => calls };
}

test("a 429 is waited out and asked again, whether it comes back as a status or is thrown", async () => {
  for (const how of ["status", "throw"] as const) {
    const s = setup(3, how);
    assert.deepEqual(await retryWhenLimited(s.attempt, s.options), { status: 200 }, how);
    assert.equal(s.calls(), 4, how);
    assert.deepEqual(s.waits, [15_000, 30_000, 60_000], how);
  }
});

test("after the last wait, the 429 is reported as before", async () => {
  const s = setup(100, "status");
  assert.deepEqual(await retryWhenLimited(s.attempt, s.options), { status: 429 });
  assert.equal(s.calls(), MAX_WAITS + 1);
  const t = setup(100, "throw");
  await assert.rejects(retryWhenLimited(t.attempt, t.options), /answered 429/);
  assert.equal(t.calls(), MAX_WAITS + 1);
});

test("anything other than a 429 is never retried", async () => {
  const waits: number[] = [];
  let calls = 0;
  const sleep = async (ms: number) => void waits.push(ms);
  const result = await retryWhenLimited(async () => (calls++, { status: 500 }), { limited: (r) => r.status === 429, sleep });
  assert.deepEqual(result, { status: 500 });
  await assert.rejects(
    retryWhenLimited(async () => {
      calls++;
      throw Object.assign(new Error("The model provider turned the site's API key down."), { code: "not_configured" });
    }, { limitedError: (e) => (e as { code?: string }).code === "rate_limited", sleep }),
    /turned the site's API key down/,
  );
  assert.equal(calls, 2);
  assert.deepEqual(waits, []);
});

test("each wait is told to the log before it starts", async () => {
  const s = setup(2, "status");
  const told: [number, number][] = [];
  await retryWhenLimited(s.attempt, { ...s.options, onWait: (ms, wait) => told.push([ms, wait]) });
  assert.deepEqual(told, [[15_000, 1], [30_000, 2]]);
});
