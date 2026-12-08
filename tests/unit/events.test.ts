import { describe, expect, it } from "bun:test";
import {
  createChannel,
  createClient,
  createServer,
  ServerError,
  Status,
} from "nice-grpc";
import {
  MessageServiceDefinition,
  type SubscribeEventsResponse,
} from "../../src/generated/photon/whatsapp/v1/message_service.ts";
import { EventsResource } from "../../src/resources/events.ts";
import type { MessageServiceClient } from "../../src/transport/grpc-client.ts";
import { timeoutMiddleware } from "../../src/transport/middleware.ts";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const heartbeatFrame = { cursor: undefined, heartbeat: {} };

const messageFrame = (id: string, cursor: string) => ({
  cursor: { value: cursor },
  message: {
    id,
    from: "+15550001111",
    timestamp: new Date(0),
    type: "text",
    text: { body: "hi" },
    errors: [],
  },
});

/** Single scripted live stream; fetchMissedEvents always returns nothing. */
function fakeClient(frames: unknown[]): MessageServiceClient {
  return {
    subscribeEvents: () =>
      (async function* () {
        for (const frame of frames) {
          yield frame as SubscribeEventsResponse;
        }
      })(),
    fetchMissedEvents: async () => ({ events: [] }),
  } as unknown as MessageServiceClient;
}

/**
 * Scripted reconnecting client: each subscribeEvents call consumes the next
 * stream factory (an infinite supply of empty streams once scripts run out,
 * so reconnect loops terminate via maxAttempts instead of throwing).
 * Records every fetchMissedEvents cursor.
 */
function fakeReconnectingClient(
  streams: (() => AsyncIterable<unknown>)[],
  onFetchMissed: (cursor: string) => unknown[]
): { client: MessageServiceClient; fetchMissedCursors: string[] } {
  const fetchMissedCursors: string[] = [];
  const client = {
    subscribeEvents: () => {
      const next = streams.shift();
      if (next) {
        return next();
      }
      return (async function* () {
        // ends immediately
      })();
    },
    fetchMissedEvents: async (request: { cursor: { value: string } }) => {
      fetchMissedCursors.push(request.cursor.value);
      return { events: onFetchMissed(request.cursor.value) };
    },
  } as unknown as MessageServiceClient;
  return { client, fetchMissedCursors };
}

const hangForever = () => new Promise<never>(() => undefined);

// Drain the scripted stream once, then stop instead of reconnecting forever.
const noReconnect = { maxAttempts: 0 } as const;

// ---------------------------------------------------------------------------
// onActivity
// ---------------------------------------------------------------------------

describe("EventsResource.subscribe onActivity", () => {
  it("fires for every frame, including heartbeats that never surface", async () => {
    const events = new EventsResource(
      fakeClient([heartbeatFrame, messageFrame("msg1", "c1"), heartbeatFrame])
    );

    let activity = 0;
    const surfaced: string[] = [];
    const stream = events.subscribe({
      onActivity: () => {
        activity += 1;
      },
      reconnect: noReconnect,
    });
    for await (const event of stream) {
      surfaced.push(event.type);
    }

    expect(activity).toBe(3);
    expect(surfaced).toEqual(["message"]);
  });

  it("reports activity on a heartbeat-only stream that yields no events", async () => {
    const events = new EventsResource(
      fakeClient([heartbeatFrame, heartbeatFrame])
    );

    let activity = 0;
    const stream = events.subscribe({
      onActivity: () => {
        activity += 1;
      },
      reconnect: noReconnect,
    });
    for await (const _event of stream) {
      // heartbeats never surface as events
    }

    expect(activity).toBe(2);
  });

  it("consumes normally when onActivity is not provided", async () => {
    const events = new EventsResource(
      fakeClient([heartbeatFrame, messageFrame("msg1", "c1")])
    );

    const surfaced: string[] = [];
    for await (const event of events.subscribe({ reconnect: noReconnect })) {
      surfaced.push(event.type);
    }

    expect(surfaced).toEqual(["message"]);
  });
});

// ---------------------------------------------------------------------------
// Stall detection
// ---------------------------------------------------------------------------

const surfacedIds = async (
  stream: AsyncIterable<import("../../src/types/events.ts").WhatsAppEvent>
): Promise<string[]> => {
  const ids: string[] = [];
  for await (const event of stream) {
    if (event.type === "message") {
      ids.push(event.message.id);
    }
  }
  return ids;
};

describe("EventsResource.subscribe stall detection", () => {
  it("tears down a silent half-open stream and resumes via cursor gap-fill", async () => {
    const { client, fetchMissedCursors } = fakeReconnectingClient(
      [
        // One message, then silence forever — the half-open socket case.
        async function* () {
          yield messageFrame("msg1", "c1");
          await hangForever();
        },
        // Reconnected stream delivers one more message, then ends cleanly.
        async function* () {
          yield messageFrame("msg3", "c3");
        },
      ],
      (cursor) => (cursor === "c1" ? [messageFrame("msg2", "c2")] : [])
    );
    const events = new EventsResource(client);

    const ids = await surfacedIds(
      events.subscribe({
        reconnect: { initialDelay: 1, maxAttempts: 1 },
        stallTimeoutMs: 25,
      })
    );

    // msg1 live, msg2 replayed by gap-fill, msg3 on the new live stream —
    // the stall cost latency, not data.
    expect(ids).toEqual(["msg1", "msg2", "msg3"]);
    expect(fetchMissedCursors[0]).toBe("c1");
  });

  it("does not trip on a healthy stream that is merely slow", async () => {
    const { client, fetchMissedCursors } = fakeReconnectingClient(
      [
        async function* () {
          for (const frame of [
            heartbeatFrame,
            messageFrame("msg1", "c1"),
            heartbeatFrame,
          ]) {
            await new Promise((r) => setTimeout(r, 10));
            yield frame;
          }
        },
      ],
      () => []
    );
    const events = new EventsResource(client);

    const ids = await surfacedIds(
      events.subscribe({ reconnect: noReconnect, stallTimeoutMs: 1000 })
    );

    expect(ids).toEqual(["msg1"]);
    expect(fetchMissedCursors).toEqual([]);
  });

  it("stallTimeoutMs: 0 disables the stall timer", async () => {
    // Control: the same 30ms inter-frame gap DOES trip a 5ms stall timeout,
    // so a passing run below proves 0 disabled the timer rather than the
    // timer never firing.
    const tripped = fakeReconnectingClient(
      [
        async function* () {
          yield messageFrame("msg1", "c1");
          await new Promise((r) => setTimeout(r, 30));
          yield messageFrame("msg2", "c2");
        },
      ],
      () => []
    );
    const trippedIds = await surfacedIds(
      new EventsResource(tripped.client).subscribe({
        reconnect: { initialDelay: 1, maxAttempts: 0 },
        stallTimeoutMs: 5,
      })
    );
    expect(trippedIds).toEqual(["msg1"]);

    const disabled = fakeReconnectingClient(
      [
        async function* () {
          yield messageFrame("msg1", "c1");
          await new Promise((r) => setTimeout(r, 30));
          yield messageFrame("msg2", "c2");
        },
      ],
      () => []
    );
    const ids = await surfacedIds(
      new EventsResource(disabled.client).subscribe({
        reconnect: noReconnect,
        stallTimeoutMs: 0,
      })
    );
    expect(ids).toEqual(["msg1", "msg2"]);
  });

  it("advances the resume cursor past gap-filled events (no duplicate replay)", async () => {
    const { client, fetchMissedCursors } = fakeReconnectingClient(
      [
        // Live msg1, then stall.
        async function* () {
          yield messageFrame("msg1", "c1");
          await hangForever();
        },
        // First reconnect attempt dies before producing a single frame.
        // biome-ignore lint/correctness/useYield: scripted connect failure
        async function* (): AsyncGenerator<unknown> {
          throw new Error("connect failed");
        },
        // Second reconnect succeeds.
        async function* () {
          yield messageFrame("msg3", "c3");
        },
      ],
      (cursor) => (cursor === "c1" ? [messageFrame("msg2", "c2")] : [])
    );
    const events = new EventsResource(client);

    const ids = await surfacedIds(
      events.subscribe({
        reconnect: { initialDelay: 1, maxAttempts: 2 },
        stallTimeoutMs: 25,
      })
    );

    // Without cursor advancement the second gap-fill re-fetches from c1 and
    // msg2 is delivered twice.
    expect(ids).toEqual(["msg1", "msg2", "msg3"]);
    // First gap-fill from the live cursor, second from the gap-filled one.
    expect(fetchMissedCursors[0]).toBe("c1");
    expect(fetchMissedCursors[1]).toBe("c2");
  });

  it("advances the resume cursor from raw replay frames, not only surfaced events", async () => {
    // A replay batch may END with frames mapMissedEvent drops (e.g. an event
    // type this SDK version doesn't know). The cursor must still advance past
    // them — mirroring the live path, which advances from the raw frame
    // before mapping — or every later reconnect re-fetches the same tail.
    const unknownFrame = (cursor: string) => ({ cursor: { value: cursor } });
    const { client, fetchMissedCursors } = fakeReconnectingClient(
      [
        async function* () {
          yield messageFrame("msg1", "c1");
          await hangForever();
        },
        // biome-ignore lint/correctness/useYield: scripted connect failure
        async function* (): AsyncGenerator<unknown> {
          throw new Error("connect failed");
        },
        async function* () {
          yield messageFrame("msg4", "c4");
        },
      ],
      (cursor) =>
        cursor === "c1" ? [messageFrame("msg2", "c2"), unknownFrame("c3")] : []
    );
    const events = new EventsResource(client);

    const ids = await surfacedIds(
      events.subscribe({
        reconnect: { initialDelay: 1, maxAttempts: 2 },
        stallTimeoutMs: 25,
      })
    );

    expect(ids).toEqual(["msg1", "msg2", "msg4"]);
    expect(fetchMissedCursors[0]).toBe("c1");
    // The second gap-fill resumes from the raw trailing frame's cursor (c3),
    // not the last surfaced event's (c2).
    expect(fetchMissedCursors[1]).toBe("c3");
  });
});

// ---------------------------------------------------------------------------
// Teardown robustness
//
// Characterization tests: a source whose iterator.return() throws
// SYNCHRONOUSLY (impossible for real nice-grpc async generators, whose
// return() always yields a promise) must not break the public contract.
// The teardown throw replaces the in-flight stall error inside _mapStream's
// finally, but withResumableReconnect's catch treats any error identically,
// so recovery — and early consumer exit — behave the same either way.
// ---------------------------------------------------------------------------

/** Source whose iterator.return() throws SYNCHRONOUSLY. */
function syncThrowingReturnStream(frames: unknown[]): {
  [Symbol.asyncIterator](): AsyncIterator<unknown>;
} {
  return {
    [Symbol.asyncIterator]() {
      let i = 0;
      return {
        next: () =>
          i < frames.length
            ? Promise.resolve({ done: false, value: frames[i++] })
            : new Promise(() => undefined), // hang after frames — half-open
        return: () => {
          throw new Error("sync teardown boom");
        },
      } as AsyncIterator<unknown>;
    },
  };
}

describe("EventsResource.subscribe teardown robustness", () => {
  it("breaking out of for-await does not surface a sync-throwing teardown", async () => {
    const client = {
      subscribeEvents: () =>
        syncThrowingReturnStream([messageFrame("msg1", "c1")]),
      fetchMissedEvents: async () => ({ events: [] }),
    } as unknown as MessageServiceClient;
    const stream = new EventsResource(client).subscribe({
      reconnect: { initialDelay: 1, maxAttempts: 0 },
      stallTimeoutMs: 0,
    });

    const ids: string[] = [];
    for await (const event of stream) {
      if (event.type === "message") {
        ids.push(event.message.id);
      }
      break;
    }

    expect(ids).toEqual(["msg1"]);
  });

  it("a stall on a sync-throwing-teardown source still recovers via reconnect", async () => {
    let calls = 0;
    const client = {
      subscribeEvents: () => {
        calls += 1;
        if (calls === 1) {
          return syncThrowingReturnStream([messageFrame("msg1", "c1")]);
        }
        if (calls === 2) {
          return (async function* () {
            yield messageFrame("msg2", "c2");
          })();
        }
        // Later attempts: empty ended streams so maxAttempts terminates.
        return (async function* () {
          // ends immediately
        })();
      },
      fetchMissedEvents: async () => ({ events: [] }),
    } as unknown as MessageServiceClient;

    const ids = await surfacedIds(
      new EventsResource(client).subscribe({
        reconnect: { initialDelay: 1, maxAttempts: 1 },
        stallTimeoutMs: 25,
      })
    );

    expect(ids).toEqual(["msg1", "msg2"]);
  });
});

// Timings for the cancellation tests: long enough for the loop to take
// several backoff ticks inside an observation window, short enough to keep
// the suite fast. Both tests hang to timeout if abort is not honoured.

/** Backoff delay, pinned flat (initial === max) so ticks stay countable. */
const RETRY_DELAY_MS = 5;
/** Time given to a refusing loop to spin before the close under test. */
const SETTLE_WINDOW_MS = 40;
/** Time watched after the close to prove nothing keeps ticking. */
const POST_CLOSE_WINDOW_MS = 60;

const delay = (ms: number): Promise<void> =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

/** A backend that refuses every connect, counting the attempts. */
function refusingClient(): {
  client: MessageServiceClient;
  calls: () => number;
} {
  let subscribeCalls = 0;
  const client = {
    subscribeEvents: () => {
      subscribeCalls++;
      return (async function* () {
        throw new Error("connect refused");
        // biome-ignore lint/correctness/noUnreachable: generator must be async-iterable
        yield undefined as unknown as SubscribeEventsResponse;
      })();
    },
    fetchMissedEvents: async () => ({ events: [] }),
  } as unknown as MessageServiceClient;
  return { client, calls: () => subscribeCalls };
}

describe("EventsResource.subscribe cancels the reconnect loop", () => {
  // The production leak, end to end: a line whose backend rejects every
  // connect never reaches a yield point, so closing the stream could only
  // queue a `return()` that never landed. The loop then reconnected on its
  // own timer for the life of the process — one immortal WARN emitter per
  // subscribe, accumulating on every token refresh.
  it("stops reconnecting after close() on a stream that never yielded", async () => {
    let reconnects = 0;
    const { client, calls } = refusingClient();

    const events = new EventsResource(client);
    const stream = events.subscribe({
      reconnect: {
        initialDelay: RETRY_DELAY_MS,
        maxDelay: RETRY_DELAY_MS,
        onReconnect: () => {
          reconnects++;
        },
      },
      stallTimeoutMs: 0,
    });

    const iterator = stream[Symbol.asyncIterator]();
    const pending = iterator.next();

    await delay(SETTLE_WINDOW_MS);
    expect(reconnects).toBeGreaterThan(0);

    await stream.close();
    const result = await pending;
    expect(result.done).toBe(true);

    // Frozen: no further backoff ticks, no further transport calls.
    const reconnectsAtClose = reconnects;
    const callsAtClose = calls();
    await delay(POST_CLOSE_WINDOW_MS);
    expect(reconnects).toBe(reconnectsAtClose);
    expect(calls()).toBe(callsAtClose);
  });

  // subscribe() hands the loop its OWN signal, so a caller-supplied one has
  // to be forwarded into it — otherwise `reconnect.signal` typechecks and
  // then does nothing, which is worse than not offering it.
  it("stops reconnecting when a caller-supplied signal aborts", async () => {
    let reconnects = 0;
    const controller = new AbortController();
    const { client, calls } = refusingClient();

    const events = new EventsResource(client);
    const stream = events.subscribe({
      reconnect: {
        initialDelay: RETRY_DELAY_MS,
        maxDelay: RETRY_DELAY_MS,
        onReconnect: () => {
          reconnects++;
        },
        signal: controller.signal,
      },
      stallTimeoutMs: 0,
    });

    const iterator = stream[Symbol.asyncIterator]();
    const pending = iterator.next();

    await delay(SETTLE_WINDOW_MS);
    expect(reconnects).toBeGreaterThan(0);

    controller.abort();
    const result = await pending;
    expect(result.done).toBe(true);

    const reconnectsAtAbort = reconnects;
    const callsAtAbort = calls();
    await delay(POST_CLOSE_WINDOW_MS);
    expect(reconnects).toBe(reconnectsAtAbort);
    expect(calls()).toBe(callsAtAbort);
  });
});

// Timings for the server tests: a silent call trips the stall timer quickly,
// and each wait gives up well inside bun's 5s test timeout.

/** Stall timeout for a call the server never answers. */
const SILENT_STALL_TIMEOUT_MS = 100;
/** Longest a test waits for the server to see a call open or cancel. */
const SERVER_WAIT_MS = 2000;
/** Poll interval while waiting on the server. */
const POLL_MS = 5;

/** Poll `condition` until it holds; false once `SERVER_WAIT_MS` has passed. */
const waitFor = async (condition: () => boolean): Promise<boolean> => {
  const deadline = Date.now() + SERVER_WAIT_MS;
  while (!condition()) {
    if (Date.now() > deadline) {
      return false;
    }
    await delay(POLL_MS);
  }
  return true;
};

/**
 * A real nice-grpc server whose subscribeEvents never sends a frame, reached
 * through a real nice-grpc client. The server keeps each call's signal, which
 * aborts only when the cancellation reaches the server — what the fake
 * clients above cannot show.
 */
async function silentServer(): Promise<{
  calls: AbortSignal[];
  client: MessageServiceClient;
  stop: () => void;
}> {
  const calls: AbortSignal[] = [];
  const unimplemented = (): never => {
    throw new ServerError(Status.UNIMPLEMENTED, "not used by these tests");
  };
  const server = createServer();
  server.add(MessageServiceDefinition, {
    sendMessage: unimplemented,
    markRead: unimplemented,
    fetchMissedEvents: unimplemented,
    async *subscribeEvents(_request, context) {
      calls.push(context.signal);
      await new Promise<void>((resolve) => {
        context.signal.addEventListener("abort", () => resolve(), {
          once: true,
        });
      });
    },
  });
  const port = await server.listen("127.0.0.1:0");
  const channel = createChannel(`127.0.0.1:${port}`);
  return {
    calls,
    client: createClient(MessageServiceDefinition, channel),
    stop: () => {
      channel.close();
      server.forceShutdown();
    },
  };
}

describe("EventsResource.subscribe cancels the calls it drops", () => {
  // The server kept every stream the SDK dropped until the client process
  // exited: return() on the call's iterator only queues behind the pending
  // next(), and a silent call never settles it, so the call was never
  // cancelled. Both tests fail without the call's own signal.
  it("cancels a stalled call on the server when it reconnects", async () => {
    const backend = await silentServer();
    const stream = new EventsResource(backend.client).subscribe({
      reconnect: { initialDelay: RETRY_DELAY_MS, maxDelay: RETRY_DELAY_MS },
      stallTimeoutMs: SILENT_STALL_TIMEOUT_MS,
    });
    const pending = stream[Symbol.asyncIterator]().next();

    try {
      expect(await waitFor(() => backend.calls.length >= 2)).toBe(true);
      expect(await waitFor(() => backend.calls[0]?.aborted === true)).toBe(
        true
      );
    } finally {
      try {
        await stream.close();
        await pending;
      } finally {
        backend.stop();
      }
    }
  });

  it("cancels the live call on the server when the stream is closed", async () => {
    const backend = await silentServer();
    const stream = new EventsResource(backend.client).subscribe({
      stallTimeoutMs: 0,
    });
    let pendingSettled = false;
    const pending = stream[Symbol.asyncIterator]()
      .next()
      .finally(() => {
        pendingSettled = true;
      });

    try {
      expect(await waitFor(() => backend.calls.length === 1)).toBe(true);
      await stream.close();
      expect(await waitFor(() => backend.calls[0]?.aborted === true)).toBe(
        true
      );
      expect(await waitFor(() => pendingSettled)).toBe(true);
      expect((await pending).done).toBe(true);
    } finally {
      try {
        await stream.close();
      } finally {
        backend.stop();
        await pending.catch(() => undefined);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Paginated catch-up, initial cursor resume, live-first dedup, transient retry
// ---------------------------------------------------------------------------

describe("EventsResource.subscribe resumable cursor catch-up", () => {
  it("paginates >100 missed events on initial connect with cursor and transitions to live", async () => {
    const allMissed = Array.from({ length: 250 }, (_, idx) =>
      messageFrame(`missed-${idx + 1}`, `evt:${idx + 1}`)
    );
    const seenRequests: Array<{ cursor: string; limit?: number }> = [];

    const client = {
      subscribeEvents: () =>
        (async function* () {
          // Overlapping event from the end of catch-up + one brand-new live event.
          yield messageFrame("missed-250", "evt:250");
          yield messageFrame("live-251", "evt:251");
        })(),
      fetchMissedEvents: async (request: {
        cursor: { value: string };
        limit?: number;
      }) => {
        seenRequests.push({
          cursor: request.cursor.value,
          limit: request.limit,
        });
        const after = Number.parseInt(request.cursor.value.slice(4), 10);
        const limit = request.limit ?? 100;
        return {
          events: allMissed.slice(after, after + limit),
        };
      },
    } as unknown as MessageServiceClient;

    const ids = await surfacedIds(
      new EventsResource(client).subscribe({
        cursor: "evt:0",
        reconnect: noReconnect,
        stallTimeoutMs: 0,
      })
    );

    expect(seenRequests).toEqual([
      { cursor: "evt:0", limit: 100 },
      { cursor: "evt:100", limit: 100 },
      { cursor: "evt:200", limit: 100 },
    ]);
    expect(ids).toHaveLength(251);
    expect(ids[0]).toBe("missed-1");
    expect(ids[249]).toBe("missed-250");
    expect(ids[250]).toBe("live-251");
  });

  it("handles exact multiples of the page size (100 then 0) without losing live events", async () => {
    const allMissed = Array.from({ length: 100 }, (_, idx) =>
      messageFrame(`missed-${idx + 1}`, `evt:${idx + 1}`)
    );
    const seenCursors: string[] = [];

    const client = {
      subscribeEvents: () =>
        (async function* () {
          yield messageFrame("live-101", "evt:101");
        })(),
      fetchMissedEvents: async (request: {
        cursor: { value: string };
        limit?: number;
      }) => {
        seenCursors.push(request.cursor.value);
        const after = Number.parseInt(request.cursor.value.slice(4), 10);
        const limit = request.limit ?? 100;
        return { events: allMissed.slice(after, after + limit) };
      },
    } as unknown as MessageServiceClient;

    const ids = await surfacedIds(
      new EventsResource(client).subscribe({
        cursor: "evt:0",
        reconnect: noReconnect,
        stallTimeoutMs: 0,
      })
    );

    expect(seenCursors).toEqual(["evt:0", "evt:100"]);
    expect(ids).toHaveLength(101);
    expect(ids[99]).toBe("missed-100");
    expect(ids[100]).toBe("live-101");
  });

  it("retries transient fetchMissed failure mid-pagination without skipping missed events or advancing cursor from primed live frames", async () => {
    const allMissed = Array.from({ length: 150 }, (_, idx) =>
      messageFrame(`missed-${idx + 1}`, `evt:${idx + 1}`)
    );
    let page2Attempts = 0;
    const reconnectCauses: unknown[] = [];
    const seenCursors: string[] = [];

    const client = {
      subscribeEvents: () =>
        (async function* () {
          // Arrives immediately while catch-up is still running — its cursor
          // must NOT overwrite lastCursor when page 2 fails transiently!
          yield messageFrame("live-200", "evt:200");
        })(),
      fetchMissedEvents: async (request: {
        cursor: { value: string };
        limit?: number;
      }) => {
        seenCursors.push(request.cursor.value);
        const after = Number.parseInt(request.cursor.value.slice(4), 10);
        if (after === 100 && page2Attempts === 0) {
          page2Attempts += 1;
          throw new Error("503 unavailable");
        }
        const limit = request.limit ?? 100;
        return { events: allMissed.slice(after, after + limit) };
      },
    } as unknown as MessageServiceClient;

    const ids: string[] = [];
    const stream = new EventsResource(client).subscribe({
      cursor: "evt:0",
      reconnect: {
        initialDelay: RETRY_DELAY_MS,
        maxDelay: RETRY_DELAY_MS,
        maxAttempts: 2,
        onReconnect: (_attempt, cause) => {
          reconnectCauses.push(cause);
        },
      },
      stallTimeoutMs: 0,
    });
    for await (const event of stream) {
      if (event.type === "message") {
        ids.push(event.message.id);
      }
      if (ids.length === 151) {
        break;
      }
    }

    // Page 1 succeeded (evt:1..100), page 2 failed transiently -> retry resumed
    // cleanly from evt:100 (NOT evt:0 and NOT evt:200 from primed live frame).
    expect(seenCursors).toEqual(["evt:0", "evt:100", "evt:100"]);
    expect(reconnectCauses).toHaveLength(1);
    expect(ids).toHaveLength(151);
    expect(ids[0]).toBe("missed-1");
    expect(ids[99]).toBe("missed-100");
    expect(ids[100]).toBe("missed-101");
    expect(ids[149]).toBe("missed-150");
    expect(ids[150]).toBe("live-200");
  });

  it("does not regress lastCursor when an overlapping live frame arrives after catch-up", async () => {
    const seenCursors: string[] = [];
    let subscribeAttempt = 0;

    const client = {
      subscribeEvents: () => {
        subscribeAttempt += 1;
        if (subscribeAttempt === 1) {
          return (async function* () {
            // Live replays evt:2 (already in catch-up evt:1..3), then drops.
            yield messageFrame("msg-2", "evt:2");
            throw new Error("disconnect after overlap");
          })();
        }
        if (subscribeAttempt === 2) {
          return (async function* () {
            yield messageFrame("msg-4", "evt:4");
          })();
        }
        return (async function* () {
          // ends immediately so maxAttempts terminates
        })();
      },
      fetchMissedEvents: async (request: { cursor: { value: string } }) => {
        seenCursors.push(request.cursor.value);
        if (request.cursor.value === "evt:0") {
          return {
            events: [
              messageFrame("msg-1", "evt:1"),
              messageFrame("msg-2", "evt:2"),
              messageFrame("msg-3", "evt:3"),
            ],
          };
        }
        return { events: [] };
      },
    } as unknown as MessageServiceClient;

    const ids: string[] = [];
    for await (const event of new EventsResource(client).subscribe({
      cursor: "evt:0",
      reconnect: {
        initialDelay: RETRY_DELAY_MS,
        maxDelay: RETRY_DELAY_MS,
        maxAttempts: 1,
      },
      stallTimeoutMs: 0,
    })) {
      if (event.type === "message") {
        ids.push(event.message.id);
      }
    }

    // Second fetchMissed MUST resume from evt:3 (not regressed evt:2), and
    // once live delivers new evt:4 the next reconnect resumes from evt:4.
    expect(seenCursors).toEqual(["evt:0", "evt:3", "evt:4"]);
    expect(ids).toEqual(["msg-1", "msg-2", "msg-3", "msg-4"]);
  });

  it("aborts a stale subscribeEvents stream on catch-up failure so late frames cannot overwrite lastCursor", async () => {
    const seenCursors: string[] = [];
    const attemptSignals: (AbortSignal | undefined)[] = [];
    let attempt1ReturnCalled = false;
    let emitLateFrameOnAttempt1: ((frame: unknown) => void) | undefined;
    let subscribeAttempt = 0;
    let fetchCalls = 0;

    const client = {
      subscribeEvents: (
        _request: unknown,
        callOpts?: { signal?: AbortSignal }
      ) => {
        subscribeAttempt += 1;
        attemptSignals.push(callOpts?.signal);
        if (subscribeAttempt === 1) {
          // Deliberately ignores callOpts.signal on `next()` to prove `_mapStream`
          // itself aborts the wait, calls `return()`, and rejects late frames.
          return {
            [Symbol.asyncIterator]: () => ({
              next: () =>
                new Promise<IteratorResult<unknown>>((resolve) => {
                  emitLateFrameOnAttempt1 = (frame) =>
                    resolve({ value: frame, done: false });
                }),
              return: () => {
                attempt1ReturnCalled = true;
                return Promise.resolve({ value: undefined, done: true });
              },
            }),
          };
        }
        return (async function* () {
          yield messageFrame("live-51", "evt:51");
        })();
      },
      fetchMissedEvents: async (request: { cursor: { value: string } }) => {
        fetchCalls += 1;
        seenCursors.push(request.cursor.value);
        if (fetchCalls === 1) {
          throw new Error("503 transient fetchMissed error");
        }
        return {
          events: [
            messageFrame("missed-1", "evt:1"),
            messageFrame("missed-50", "evt:50"),
          ],
        };
      },
    } as unknown as MessageServiceClient;

    const ids: string[] = [];
    const stream = new EventsResource(client).subscribe({
      cursor: "evt:0",
      reconnect: {
        initialDelay: 25,
        maxDelay: 25,
        maxAttempts: 2,
        onReconnect: () => {
          // Simulate a late frame arriving on the stale attempt-1 gRPC stream
          // during backoff. It must NOT overwrite `lastCursor` to "evt:50".
          emitLateFrameOnAttempt1?.(messageFrame("stale-50", "evt:50"));
        },
      },
      stallTimeoutMs: 0,
    });

    for await (const event of stream) {
      if (event.type === "message") {
        ids.push(event.message.id);
      }
      if (ids.length === 3) {
        break;
      }
    }

    expect(attemptSignals[0]?.aborted).toBe(true);
    expect(attempt1ReturnCalled).toBe(true);
    expect(seenCursors).toEqual(["evt:0", "evt:0"]);
    expect(ids).toEqual(["missed-1", "missed-50", "live-51"]);
  });

  it("closes the underlying subscribeEvents iterator immediately on close() even when stallTimeoutMs is 0", async () => {
    let returnCalled = false;
    let passedSignal: AbortSignal | undefined;

    const client = {
      subscribeEvents: (
        _request: unknown,
        callOpts?: { signal?: AbortSignal }
      ) => {
        passedSignal = callOpts?.signal;
        return {
          [Symbol.asyncIterator]: () => ({
            next: () => hangForever(),
            return: () => {
              returnCalled = true;
              return Promise.resolve({ value: undefined, done: true });
            },
          }),
        };
      },
      fetchMissedEvents: async () => ({ events: [] }),
    } as unknown as MessageServiceClient;

    const stream = new EventsResource(client).subscribe({
      reconnect: { maxAttempts: 0 },
      stallTimeoutMs: 0,
    });
    const iter = stream[Symbol.asyncIterator]();
    const pending = iter.next();
    await new Promise((resolve) => setTimeout(resolve, 10));

    await stream.close();
    const result = await pending;

    expect(result.done).toBe(true);
    expect(passedSignal?.aborted).toBe(true);
    expect(returnCalled).toBe(true);
  });

  it("ignores empty cursor strings on options and incoming frames without clearing lastCursor", async () => {
    const seenCursors: string[] = [];
    let subscribeAttempt = 0;

    const client = {
      subscribeEvents: () => {
        subscribeAttempt += 1;
        if (subscribeAttempt === 1) {
          return (async function* () {
            yield messageFrame("msg-1", "evt:1");
            // Empty cursor values on both mapped and unmapped frames must NOT wipe evt:1.
            yield { cursor: { value: "" }, heartbeat: {} };
            yield messageFrame("msg-empty-cursor", "");
            throw new Error("disconnect after empty cursor frames");
          })();
        }
        return (async function* () {
          // ends immediately
        })();
      },
      fetchMissedEvents: async (request: { cursor: { value: string } }) => {
        seenCursors.push(request.cursor.value);
        if (request.cursor.value === "evt:1") {
          return { events: [messageFrame("missed-2", "evt:2")] };
        }
        return { events: [] };
      },
    } as unknown as MessageServiceClient;

    const ids: string[] = [];
    for await (const event of new EventsResource(client).subscribe({
      cursor: "",
      reconnect: {
        initialDelay: RETRY_DELAY_MS,
        maxDelay: RETRY_DELAY_MS,
        maxAttempts: 1,
      },
      stallTimeoutMs: 0,
    })) {
      if (event.type === "message") {
        ids.push(event.message.id);
      }
    }

    // Initial `cursor: ""` must NOT trigger fetchMissed(""); after disconnect,
    // fetchMissed must resume from "evt:1" (then advance to "evt:2").
    expect(seenCursors[0]).toBe("evt:1");
    expect(ids).toEqual(["msg-1", "msg-empty-cursor", "missed-2"]);
  });

  it("composes caller AbortSignal and timeoutMiddleware deadline without AbortSignal.any", async () => {
    const mw = timeoutMiddleware(30);
    const caller = new AbortController();
    let observedSignal: AbortSignal | undefined;

    const call = {
      method: { requestStream: false, responseStream: false },
      request: {},
      async *next(_req: unknown, opts: { signal?: AbortSignal }) {
        observedSignal = opts.signal;
        await new Promise((resolve) => setTimeout(resolve, 100));
        return "done";
      },
    };

    const gen = mw(call as never, { signal: caller.signal });
    const pending = gen.next();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(observedSignal?.aborted).toBe(false);
    caller.abort(new Error("caller-cancelled"));
    expect(observedSignal?.aborted).toBe(true);
    await pending;

    // Also verify deadline abort when caller does not abort.
    const caller2 = new AbortController();
    let observedSignal2: AbortSignal | undefined;
    const call2 = {
      method: { requestStream: false, responseStream: false },
      request: {},
      async *next(_req: unknown, opts: { signal?: AbortSignal }) {
        observedSignal2 = opts.signal;
        await new Promise((resolve) => setTimeout(resolve, 60));
        return "done";
      },
    };
    await mw(call2 as never, { signal: caller2.signal }).next();
    expect(observedSignal2?.aborted).toBe(true);
    expect((observedSignal2?.reason as Error | undefined)?.name).toBe(
      "TimeoutError"
    );
  });
});
