import { describe, expect, it } from "bun:test";
import {
  type FetchMissedPage,
  withReconnect,
  withResumableReconnect,
} from "../../src/streaming/reconnect.ts";

// Timings for the cancellation tests: long enough that a loop takes several
// backoff ticks inside an observation window, short enough to keep the suite
// fast. Every one of these tests hangs to timeout if abort is not honoured,
// so these bound the happy path only.

/** Backoff delay, pinned flat (initial === max) so ticks stay countable. */
const RETRY_DELAY_MS = 5;
/** Time given to a failing loop to spin before the abort under test. */
const SETTLE_WINDOW_MS = 40;
/** Time watched after an abort to prove nothing keeps ticking. */
const POST_ABORT_WINDOW_MS = 40;
/** Time given to a failing loop to record at least one onReconnect cause. */
const CAUSE_OBSERVATION_WINDOW_MS = 30;

const delay = (ms: number): Promise<void> =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

describe("withReconnect", () => {
  it("yields items from the stream", async () => {
    const stream = withReconnect(
      () => ({
        async *[Symbol.asyncIterator]() {
          yield 1;
          yield 2;
          yield 3;
        },
      }),
      { maxAttempts: 0 }
    );

    const items: number[] = [];
    for await (const item of stream) {
      items.push(item);
      if (items.length === 3) {
        break;
      }
    }
    expect(items).toEqual([1, 2, 3]);
  });

  it("reconnects after stream ends", async () => {
    let callCount = 0;
    const stream = withReconnect(
      () => {
        callCount++;
        return {
          async *[Symbol.asyncIterator]() {
            yield callCount * 10;
          },
        };
      },
      { initialDelay: 10, maxAttempts: 3 }
    );

    const items: number[] = [];
    for await (const item of stream) {
      items.push(item);
      if (items.length >= 3) {
        break;
      }
    }
    expect(items).toEqual([10, 20, 30]);
  });
});

describe("withResumableReconnect", () => {
  it("fetches missed events on reconnect", async () => {
    let callCount = 0;
    let lastCursor = "initial";

    const stream = withResumableReconnect<{ value: number; cursor: string }>(
      () => {
        callCount++;
        return {
          async *[Symbol.asyncIterator]() {
            if (callCount === 1) {
              yield { value: 1, cursor: "c1" };
              lastCursor = "c1";
              // Stream ends (simulating disconnect)
              return;
            }
            // Second connection
            yield { value: 10, cursor: "c10" };
            lastCursor = "c10";
          },
        };
      },
      async (cursor) => {
        // Gap-fill: return events between cursor and now
        if (cursor === "c1") {
          return [
            { value: 2, cursor: "c2" },
            { value: 3, cursor: "c3" },
          ];
        }
        return [];
      },
      () => lastCursor,
      { initialDelay: 10, maxAttempts: 2 }
    );

    const items: { value: number; cursor: string }[] = [];
    for await (const item of stream) {
      items.push(item);
      if (items.length >= 4) {
        break;
      }
    }

    expect(items.map((i) => i.value)).toEqual([1, 2, 3, 10]);
  });

  it("runs catch-up on initial connect when a cursor is already set", async () => {
    const order: string[] = [];
    let lastCursor: string | undefined = "c0";

    const stream = withResumableReconnect<{ value: number; cursor: string }>(
      () => ({
        async *[Symbol.asyncIterator]() {
          order.push("live-start");
          yield { value: 2, cursor: "c2" }; // overlaps catch-up
          yield { value: 3, cursor: "c3" }; // new live event
        },
      }),
      async (cursor) => {
        order.push(`fetch:${cursor}`);
        return {
          events: [
            { value: 1, cursor: "c1" },
            { value: 2, cursor: "c2" },
          ],
          hasMore: false,
          nextCursor: "c2",
        };
      },
      () => lastCursor,
      { maxAttempts: 0 },
      {
        advanceCursor: (cursor) => {
          lastCursor = cursor;
        },
        getEventCursor: (item) => item.cursor,
      }
    );

    const items: { value: number; cursor: string }[] = [];
    for await (const item of stream) {
      items.push(item);
    }

    // Live subscription is primed before fetchMissed runs, overlapping c2
    // is emitted once, and live c3 advances the cursor to "c3".
    expect(order).toEqual(["live-start", "fetch:c0"]);
    expect(items.map((i) => i.value)).toEqual([1, 2, 3]);
    expect(lastCursor).toBe("c3");
  });

  it("retries transient fetchMissed errors through backoff without dropping the gap", async () => {
    const causes: unknown[] = [];
    const fetchCursors: string[] = [];
    let lastCursor: string | undefined = "c0";
    let fetchCalls = 0;

    const stream = withResumableReconnect<{ value: number; cursor: string }>(
      () => ({
        async *[Symbol.asyncIterator]() {
          yield { value: 3, cursor: "c3" };
        },
      }),
      async (cursor) => {
        fetchCalls += 1;
        fetchCursors.push(cursor);
        if (fetchCalls === 1) {
          throw new Error("transient unavailable");
        }
        return {
          events: [
            { value: 1, cursor: "c1" },
            { value: 2, cursor: "c2" },
          ],
          hasMore: false,
          nextCursor: "c2",
        };
      },
      () => lastCursor,
      {
        initialDelay: RETRY_DELAY_MS,
        maxDelay: RETRY_DELAY_MS,
        maxAttempts: 2,
        onReconnect: (_attempt, cause) => {
          causes.push(cause);
        },
      },
      {
        advanceCursor: (cursor) => {
          lastCursor = cursor;
        },
        getEventCursor: (item) => item.cursor,
      }
    );

    const items: { value: number; cursor: string }[] = [];
    for await (const item of stream) {
      items.push(item);
      if (items.length === 3) {
        break;
      }
    }

    expect(items.map((i) => i.value)).toEqual([1, 2, 3]);
    expect(fetchCursors).toEqual(["c0", "c0"]);
    expect(causes.length).toBe(1);
    expect((causes[0] as Error).message).toBe("transient unavailable");
  });

  it("rejects a full page with a non-advancing cursor instead of advancing past unread events", async () => {
    let fetchCalls = 0;
    const causes: unknown[] = [];
    const stream = withResumableReconnect<{ value: number; cursor: string }>(
      () => ({
        async *[Symbol.asyncIterator]() {
          yield { value: 99, cursor: "c99" };
        },
      }),
      async (cursor) => {
        fetchCalls += 1;
        return {
          events: [{ value: 1, cursor }],
          hasMore: true,
          nextCursor: cursor,
        };
      },
      () => "c0",
      {
        initialDelay: RETRY_DELAY_MS,
        maxDelay: RETRY_DELAY_MS,
        maxAttempts: 1,
        onReconnect: (_attempt, cause) => {
          causes.push(cause);
        },
      },
      { getEventCursor: (item) => item.cursor }
    );

    const items: { value: number; cursor: string }[] = [];
    for await (const item of stream) {
      items.push(item);
    }

    // Attempt 1 + 1 retry = 2 calls; neither delivered the corrupt page nor
    // advanced onto live `c99`.
    expect(fetchCalls).toBe(2);
    expect(items).toEqual([]);
    expect(causes).toHaveLength(1);
    expect((causes[0] as Error).message).toContain("without advancing cursor");
  });

  it("does not reset retry budget when live stream only replays deduplicated resume cursor", async () => {
    let attempts = 0;
    const stream = withResumableReconnect<{ value: number; cursor: string }>(
      () => {
        attempts += 1;
        return {
          async *[Symbol.asyncIterator]() {
            yield { value: 0, cursor: "c0" };
            throw new Error("disconnect after duplicate replay");
          },
        };
      },
      async () => ({ events: [], hasMore: false }),
      () => "c0",
      {
        initialDelay: RETRY_DELAY_MS,
        maxDelay: RETRY_DELAY_MS,
        maxAttempts: 1,
      },
      { getEventCursor: (item) => item.cursor }
    );

    const items: { value: number; cursor: string }[] = [];
    for await (const item of stream) {
      items.push(item);
    }

    // Initial attempt + 1 retry = 2 attempts; duplicate c0 did NOT reset maxAttempts.
    expect(attempts).toBe(2);
    expect(items).toEqual([]);
  });

  it("bounds a hanging catch-up page with catchUpPageTimeoutMs and triggers reconnect", async () => {
    let fetchCalls = 0;
    const causes: unknown[] = [];

    const stream = withResumableReconnect<{ value: number; cursor: string }>(
      () => ({
        async *[Symbol.asyncIterator]() {
          yield { value: 2, cursor: "c2" };
        },
      }),
      (_cursor, signal) => {
        fetchCalls += 1;
        if (fetchCalls === 1) {
          // First catch-up call hangs forever until page timeout aborts it.
          return new Promise<
            FetchMissedPage<{ value: number; cursor: string }>
          >((_resolve, reject) => {
            signal?.addEventListener(
              "abort",
              () => reject(signal.reason ?? new Error("aborted")),
              { once: true }
            );
          });
        }
        return Promise.resolve({
          events: [{ value: 1, cursor: "c1" }],
          hasMore: false,
          nextCursor: "c1",
        });
      },
      () => "c0",
      {
        initialDelay: RETRY_DELAY_MS,
        maxDelay: RETRY_DELAY_MS,
        maxAttempts: 1,
        onReconnect: (_attempt, cause) => {
          causes.push(cause);
        },
      },
      {
        catchUpPageTimeoutMs: 25,
        getEventCursor: (item) => item.cursor,
      }
    );

    const items: { value: number; cursor: string }[] = [];
    for await (const item of stream) {
      items.push(item);
      if (items.length === 2) {
        break;
      }
    }

    expect(fetchCalls).toBe(2);
    expect(causes).toHaveLength(1);
    expect((causes[0] as Error).name).toBe("TimeoutError");
    expect(items.map((i) => i.value)).toEqual([1, 2]);
  });

  it("resets consecutive failure budget when catch-up pages make forward progress", async () => {
    let lastCursor = "c0";
    const fetchLog: string[] = [];
    const failedOnce = new Set<string>();

    const stream = withResumableReconnect<{ value: number; cursor: string }>(
      () => ({
        async *[Symbol.asyncIterator]() {
          yield { value: 4, cursor: "c4" };
        },
      }),
      async (cursor) => {
        fetchLog.push(cursor);
        // Fail transiently ONCE on both c1 and c2: with maxAttempts: 1, this
        // only completes if page progress resets consecutiveFailures.
        if ((cursor === "c1" || cursor === "c2") && !failedOnce.has(cursor)) {
          failedOnce.add(cursor);
          throw new Error(`transient error at ${cursor}`);
        }
        if (cursor === "c0") {
          return {
            events: [{ value: 1, cursor: "c1" }],
            hasMore: true,
            nextCursor: "c1",
          };
        }
        if (cursor === "c1") {
          return {
            events: [{ value: 2, cursor: "c2" }],
            hasMore: true,
            nextCursor: "c2",
          };
        }
        if (cursor === "c2") {
          return {
            events: [{ value: 3, cursor: "c3" }],
            hasMore: false,
            nextCursor: "c3",
          };
        }
        return { events: [], hasMore: false };
      },
      () => lastCursor,
      {
        initialDelay: RETRY_DELAY_MS,
        maxDelay: RETRY_DELAY_MS,
        maxAttempts: 1,
      },
      {
        advanceCursor: (cursor) => {
          lastCursor = cursor;
        },
        getEventCursor: (item) => item.cursor,
      }
    );

    const items: { value: number; cursor: string }[] = [];
    for await (const item of stream) {
      items.push(item);
      if (items.length === 4) {
        break;
      }
    }

    expect(items.map((i) => i.value)).toEqual([1, 2, 3, 4]);
    expect(fetchLog).toEqual(["c0", "c1", "c1", "c2", "c2"]);
  });

  it("keeps seenCursors intact across cursorless live frames and dedupes resumeCursor itself", async () => {
    const stream = withResumableReconnect<{ value: number; cursor?: string }>(
      () => ({
        async *[Symbol.asyncIterator]() {
          // Cursorless live frame before overlapping frames must not wipe dedup set.
          yield { value: 100 };
          // Replayed resumeCursor itself must also be deduplicated.
          yield { value: 0, cursor: "c0" };
          // Overlapping catch-up frame must still be deduplicated.
          yield { value: 1, cursor: "c1" };
          // Genuine new live frame past overlap horizon.
          yield { value: 2, cursor: "c2" };
        },
      }),
      async () => ({
        events: [{ value: 1, cursor: "c1" }],
        hasMore: false,
        nextCursor: "c1",
      }),
      () => "c0",
      { maxAttempts: 0 },
      { getEventCursor: (item) => item.cursor }
    );

    const items: { value: number; cursor?: string }[] = [];
    for await (const item of stream) {
      items.push(item);
    }

    expect(items.map((i) => i.value)).toEqual([1, 100, 2]);
  });
});

describe("reconnect cancellation", () => {
  // Reproduces the production leak: a line whose client is closed fails on
  // every connect attempt, so the generator never reaches a yield point and a
  // queued `return()` can never land. Before the signal existed this loop
  // outlived close() forever, emitting one onReconnect per backoff until the
  // process died.
  it("terminates a loop that never yielded, and stops reconnecting", async () => {
    const controller = new AbortController();
    let attempts = 0;
    let created = 0;

    const stream = withResumableReconnect<number>(
      () => {
        created++;
        return {
          // biome-ignore lint/correctness/useYield: models a stream that always fails before its first event
          async *[Symbol.asyncIterator]() {
            throw new Error("connect failed");
          },
        };
      },
      () => Promise.resolve([]),
      () => undefined,
      {
        initialDelay: RETRY_DELAY_MS,
        maxDelay: RETRY_DELAY_MS,
        onReconnect: () => {
          attempts++;
        },
        signal: controller.signal,
      }
    );

    const iterator = stream[Symbol.asyncIterator]();
    const next = iterator.next();

    // Let it spin through a few failed connects, then abort mid-backoff.
    await delay(SETTLE_WINDOW_MS);
    const attemptsAtAbort = attempts;
    expect(attemptsAtAbort).toBeGreaterThan(0);

    controller.abort();

    // The pending next() resolves as done rather than hanging: the loop
    // returned instead of sleeping out its backoff.
    const result = await next;
    expect(result.done).toBe(true);

    // And nothing keeps ticking afterwards.
    const createdAtAbort = created;
    await delay(POST_ABORT_WINDOW_MS);
    expect(attempts).toBe(attemptsAtAbort);
    expect(created).toBe(createdAtAbort);
  });

  // The backoff sleep is not the only wait without a yield point beneath it:
  // gap-fill awaits a unary RPC, and on a half-open connection that call can
  // stay pending long past the close that should have ended the loop.
  it("terminates while a gap-fill is still in flight", async () => {
    const controller = new AbortController();
    let created = 0;
    let cursor: string | undefined;
    let fetchMissedSignal: AbortSignal | undefined;

    const stream = withResumableReconnect<number>(
      () => {
        created++;
        return {
          async *[Symbol.asyncIterator]() {
            // One event, then a disconnect — so the next iteration is a
            // reconnect, which is the path that gap-fills.
            cursor = "cursor-1";
            yield 1;
          },
        };
      },
      (_cursor, signal) => {
        fetchMissedSignal = signal;
        // Never settles: the call the loop cannot see the end of.
        return new Promise<number[]>(() => undefined);
      },
      () => cursor,
      {
        initialDelay: RETRY_DELAY_MS,
        maxDelay: RETRY_DELAY_MS,
        signal: controller.signal,
      }
    );

    const iterator = stream[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toBe(1);

    // Second next() drives the reconnect and parks in gap-fill.
    const pending = iterator.next();
    await delay(SETTLE_WINDOW_MS);
    const createdAtAbort = created;

    controller.abort();

    // Resolves instead of hanging on the never-settling fetch, and the RPC
    // itself is cancelled rather than left running.
    expect((await pending).done).toBe(true);
    expect(fetchMissedSignal?.aborted).toBe(true);

    // No live stream is opened after the abort, either.
    await delay(POST_ABORT_WINDOW_MS);
    expect(created).toBe(createdAtAbort);
  });

  it("terminates while an initial-connect cursor catch-up is still in flight", async () => {
    const controller = new AbortController();
    let fetchMissedSignal: AbortSignal | undefined;
    let liveClosed = false;

    const stream = withResumableReconnect<number>(
      () => ({
        [Symbol.asyncIterator]() {
          return {
            next: () => new Promise<IteratorResult<number>>(() => undefined),
            return: () => {
              liveClosed = true;
              return Promise.resolve({ done: true as const, value: undefined });
            },
          };
        },
      }),
      (_cursor, signal) => {
        fetchMissedSignal = signal;
        return new Promise<number[]>(() => undefined);
      },
      () => "cursor-0",
      {
        initialDelay: RETRY_DELAY_MS,
        maxDelay: RETRY_DELAY_MS,
        signal: controller.signal,
      }
    );

    const iterator = stream[Symbol.asyncIterator]();
    const pending = iterator.next();
    await delay(SETTLE_WINDOW_MS);

    controller.abort();
    expect((await pending).done).toBe(true);
    expect(fetchMissedSignal?.aborted).toBe(true);
    expect(liveClosed).toBe(true);
  });

  it("does not fire onReconnect when aborted before the callback", async () => {
    const controller = new AbortController();
    controller.abort();
    let attempts = 0;

    const stream = withReconnect<number>(
      () => ({
        // biome-ignore lint/correctness/useYield: models a stream that always fails before its first event
        async *[Symbol.asyncIterator]() {
          throw new Error("connect failed");
        },
      }),
      {
        initialDelay: RETRY_DELAY_MS,
        onReconnect: () => {
          attempts++;
        },
        signal: controller.signal,
      }
    );

    const items: number[] = [];
    for await (const item of stream) {
      items.push(item);
    }
    expect(items).toEqual([]);
    expect(attempts).toBe(0);
  });
});

describe("onReconnect cause", () => {
  it("forwards the error that ended the previous attempt", async () => {
    const causes: unknown[] = [];
    const controller = new AbortController();

    const stream = withReconnect<number>(
      () => ({
        // biome-ignore lint/correctness/useYield: models a stream that always fails before its first event
        async *[Symbol.asyncIterator]() {
          throw new Error("boom");
        },
      }),
      {
        initialDelay: RETRY_DELAY_MS,
        maxDelay: RETRY_DELAY_MS,
        onReconnect: (_attempt, cause) => {
          causes.push(cause);
        },
        signal: controller.signal,
      }
    );

    const iterator = stream[Symbol.asyncIterator]();
    const pending = iterator.next();
    await delay(CAUSE_OBSERVATION_WINDOW_MS);
    controller.abort();
    await pending;

    expect(causes.length).toBeGreaterThan(0);
    expect((causes[0] as Error).message).toBe("boom");
  });
});
