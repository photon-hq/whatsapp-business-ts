import { fromGrpcError } from "../errors/error-handler.ts";
import { ConnectionError, WhatsAppError } from "../errors/whatsapp-error.ts";
import type { SubscribeEventsResponse } from "../generated/photon/whatsapp/v1/message_service.ts";
import { TypedEventStream } from "../streaming/event-stream.ts";
import { withResumableReconnect } from "../streaming/reconnect.ts";
import type { MessageServiceClient } from "../transport/grpc-client.ts";
import { mapEvent, mapMissedEvent } from "../transport/mapper.ts";
import type {
  FetchMissedOptions,
  FetchMissedResult,
  SubscribeOptions,
} from "../types/common.ts";
import { ErrorCode } from "../types/errors.ts";
import type { WhatsAppEvent } from "../types/events.ts";

/**
 * Default for {@link SubscribeOptions.stallTimeoutMs}: four missed server
 * heartbeats (30s cadence). Generous enough to ride out GC pauses and slow
 * links, short enough that a half-open stream recovers in ~2 minutes
 * instead of never.
 */
export const DEFAULT_STALL_TIMEOUT_MS = 120_000;

/**
 * Page size used during resumable cursor catch-up. Matches the gateway's
 * default `fetchMissedEvents` page cap (100) so full pages trigger follow-up
 * pages until the backlog is drained.
 */
const CATCH_UP_PAGE_SIZE = 100;

/** Mirrors gRPC DEADLINE_EXCEEDED — the closest status to a stalled stream. */
const GRPC_DEADLINE_EXCEEDED = 4;

const stallError = (timeoutMs: number): ConnectionError =>
  new ConnectionError(
    `Live event stream received no frames (not even heartbeats) for ${timeoutMs}ms — connection presumed half-open; reconnecting`,
    {
      code: ErrorCode.timeout,
      context: { stallTimeoutMs: String(timeoutMs) },
      grpcCode: GRPC_DEADLINE_EXCEEDED,
      retryable: true,
    }
  );

const ABORTED = Symbol("aborted");

/**
 * Await the iterator's next frame, giving up immediately when `signal` aborts
 * or after `timeoutMs` (when > 0) without any frame.
 *
 * On timeout or abort the pending `next()` is abandoned and any late rejection
 * is absorbed so it cannot surface as an unhandled rejection. On timeout, that
 * is safe ONLY because the caller tears the stream down and reconnects through
 * the cursor gap-fill path, which replays anything missed — do not reuse this
 * helper anywhere without that guarantee (same class of race as the
 * server-side event-loss fix in spectrum-whatsapp-business commit 44cf851).
 */
const nextOrStallOrAbort = <T>(
  iterator: AsyncIterator<T>,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<IteratorResult<T> | typeof ABORTED> => {
  if (signal?.aborted) {
    return Promise.resolve(ABORTED);
  }
  return new Promise<IteratorResult<T> | typeof ABORTED>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      signal?.removeEventListener("abort", onAbort);
    };

    const onAbort = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(ABORTED);
    };

    signal?.addEventListener("abort", onAbort, { once: true });

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(stallError(timeoutMs));
      }, timeoutMs);
    }

    let nextPromise: Promise<IteratorResult<T>>;
    try {
      nextPromise = iterator.next();
    } catch (error) {
      settled = true;
      cleanup();
      reject(error);
      return;
    }

    nextPromise.then(
      (result) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve(result);
      },
      (error: unknown) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(error);
      }
    );
  });
};

export class EventsResource {
  private readonly _client: MessageServiceClient;

  constructor(client: MessageServiceClient) {
    this._client = client;
  }

  subscribe(options?: SubscribeOptions): TypedEventStream<WhatsAppEvent> {
    let lastCursor = options?.cursor || undefined;

    const stallTimeoutMs = options?.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
    // Closing the returned stream has to kill the reconnect loop underneath it.
    // Closing alone only queues `return()` on the generator, which lands at a
    // yield point — and a stream that fails before its first event never
    // reaches one, so the loop would otherwise outlive every close.
    const controller = new AbortController();

    // The loop is handed OUR signal below, so a caller-supplied one has to be
    // forwarded rather than overwritten — otherwise `reconnect.signal` would
    // typecheck and then silently do nothing. The listener is dropped on
    // cleanup so a long-lived caller signal does not pin this subscription.
    const callerSignal = options?.reconnect?.signal;
    const forwardAbort = (): void => controller.abort(callerSignal?.reason);
    if (callerSignal?.aborted) {
      forwardAbort();
    } else {
      callerSignal?.addEventListener("abort", forwardAbort, { once: true });
    }

    const stream = withResumableReconnect<WhatsAppEvent>(
      (attemptSignal, attemptContext) =>
        this._mapStream(
          this._client.subscribeEvents({}, { signal: attemptSignal }),
          attemptSignal,
          attemptContext.observeRawCursor,
          options?.onActivity,
          stallTimeoutMs
        ),
      async (cursor, signal) => {
        try {
          const response = await this._client.fetchMissedEvents(
            { cursor: { value: cursor }, limit: CATCH_UP_PAGE_SIZE },
            { signal }
          );
          const rawCursors: string[] = [];
          for (const frame of response.events) {
            const value = frame.cursor?.value;
            if (value) {
              rawCursors.push(value);
            }
          }
          const nextCursor = rawCursors.at(-1);
          const events = response.events
            .map(mapMissedEvent)
            .filter((e): e is WhatsAppEvent => e !== null);
          return {
            events,
            hasMore: response.events.length >= CATCH_UP_PAGE_SIZE,
            nextCursor,
            rawCursors,
          };
        } catch (err) {
          throw fromGrpcError(err);
        }
      },
      () => lastCursor,
      { ...options?.reconnect, signal: controller.signal },
      {
        advanceCursor: (cursor) => {
          if (cursor) {
            lastCursor = cursor;
          }
        },
        catchUpPageTimeoutMs: stallTimeoutMs > 0 ? stallTimeoutMs : undefined,
        getEventCursor: (event) => event.cursor || undefined,
      }
    );

    return new TypedEventStream(stream, () => {
      callerSignal?.removeEventListener("abort", forwardAbort);
      controller.abort();
      return Promise.resolve();
    });
  }

  async fetchMissed(options: FetchMissedOptions): Promise<FetchMissedResult> {
    try {
      const response = await this._client.fetchMissedEvents({
        cursor: { value: options.cursor },
        limit: options.limit,
      });

      return {
        events: response.events
          .map(mapMissedEvent)
          .filter((e): e is WhatsAppEvent => e !== null),
      };
    } catch (err) {
      throw fromGrpcError(err);
    }
  }

  private async *_mapStream(
    rpcStream: AsyncIterable<SubscribeEventsResponse>,
    signal: AbortSignal,
    onUnmappedCursor: (cursor: string) => void,
    onActivity?: () => void,
    stallTimeoutMs = 0
  ): AsyncGenerator<WhatsAppEvent> {
    const iterator = rpcStream[Symbol.asyncIterator]();
    try {
      for (;;) {
        // The stall timer spans only the wait for the SERVER's next frame —
        // it is never armed while a slow consumer holds the yield below, so
        // backpressure cannot false-trigger a reconnect. Racing `signal` also
        // wakes immediately when an attempt ends (even with stallTimeoutMs=0)
        // so `finally` tears down the underlying gRPC subscription right away.
        const result = await nextOrStallOrAbort(
          iterator,
          stallTimeoutMs,
          signal
        );
        if (result === ABORTED || signal.aborted || result.done) {
          return;
        }
        const proto = result.value;
        // Fire for EVERY frame, before mapping: the frames mapEvent discards
        // (heartbeats, cursor-only) are exactly the liveness signal an idle
        // stream has, and a mapper gap must not hide server activity.
        onActivity?.();
        const event = mapEvent(proto);
        if (event) {
          yield event;
        } else if (proto.cursor?.value) {
          onUnmappedCursor(proto.cursor.value);
        }
      }
    } catch (err) {
      if (signal.aborted) {
        return;
      }
      throw err instanceof WhatsAppError ? err : fromGrpcError(err);
    } finally {
      // Cancel the underlying gRPC call. Fire-and-forget: on a half-open
      // connection return() may only settle at transport timeout, and
      // reconnection must not wait for a dead socket's teardown.
      try {
        Promise.resolve(iterator.return?.(undefined)).catch(() => undefined);
      } catch {
        // Ignore synchronous teardown throws from misbehaving sources.
      }
    }
  }
}
