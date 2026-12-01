/**
 * Waiting out NVIDIA's rate limit in the evals. NVIDIA doesn't publish its limits (they differ by model; trial keys
 * are often reported at 40 requests a minute), and runs started close together pass them. Then a model answers
 * 429 (too many requests), which says nothing about the answer, so the evals wait and ask again rather than
 * count it against the question.
 */

/** How many times to wait before giving up: 15 + 30 + 60 + 120 × 5 seconds, about 12 minutes, with jitter. */
export const MAX_WAITS = 8;
const FIRST_WAIT_MS = 15_000;
const LONGEST_WAIT_MS = 120_000;

/**
 * How long to wait before try `waits + 1`: 15 s, then double each time up to 2 minutes, plus up to a quarter more
 * at random, so jobs that hit the limit together don't all try again at the same moment.
 */
export function backoffMs(waits: number, random: () => number = Math.random): number {
  const base = Math.min(FIRST_WAIT_MS * 2 ** waits, LONGEST_WAIT_MS);
  return Math.round(base * (1 + random() * 0.25));
}

export interface BackoffOptions<T> {
  /** Whether a result is a 429, such as a Response with that status. */
  limited?: (result: T) => boolean;
  /** Whether an error thrown is a 429, such as the assistant's "rate_limited". Any other error is thrown at once. */
  limitedError?: (err: unknown) => boolean;
  /** Told of each wait, so the log shows it. */
  onWait?: (ms: number, wait: number) => void;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  maxWaits?: number;
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Runs `attempt`, and while it comes back rate limited, waits and runs it again, up to `maxWaits` times. The last
 * rate-limited result is returned, or its error thrown, so the caller reports it as before.
 */
export async function retryWhenLimited<T>(attempt: () => Promise<T>, o: BackoffOptions<T> = {}): Promise<T> {
  const max = o.maxWaits ?? MAX_WAITS;
  for (let waits = 0; ; waits++) {
    let result: T;
    try {
      result = await attempt();
    } catch (err) {
      if (!o.limitedError?.(err) || waits >= max) throw err;
      await wait(waits);
      continue;
    }
    if (!o.limited?.(result) || waits >= max) return result;
    await wait(waits);
  }

  async function wait(waits: number) {
    const ms = backoffMs(waits, o.random);
    o.onWait?.(ms, waits + 1);
    await (o.sleep ?? pause)(ms);
  }
}

/** The log line for a wait. */
export const waitNote = (what: string, ms: number, wait: number, max = MAX_WAITS) => `        ${what} answered 429 (too many requests); waiting ${Math.round(ms / 1000)} s and asking again (wait ${wait} of ${max})`;
