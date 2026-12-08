/**
 * Auto-reconnecting wrappers for async iterable streams.
 *
 * {@link withReconnect} is the basic version that re-invokes the stream
 * factory after a disconnect with exponential backoff.
 *
 * {@link withResumableReconnect} extends this with cursor-based catch-up:
 * whenever a resume cursor is available (including the initial connect when
 * a caller passes `cursor`), it primes the live stream first, paginates
 * missed events through `fetchMissed`, deduplicates overlapping cursors, and
 * retries transient catch-up failures through the same backoff loop instead
 * of silently skipping gaps.
 */

import type { ReconnectOptions } from "../types/common.ts";

// ---------------------------------------------------------------------------
// Public internal types
// ---------------------------------------------------------------------------

export interface ResumableCatchUpPage<T> {
  readonly events: readonly T[];
  /** `true` when the server returned a full page and another page may follow. */
  readonly hasMore: boolean;
  /**
   * Cursor of the last raw frame in the page (including frames dropped by
   * mapping), or `undefined` if the page carried no cursor.
   */
  readonly nextCursor?: string;
  /**
   * Cursors of all raw frames in the page so live-vs-catchup dedup also guards
   * against unmapped overlap frames regressing the resume cursor.
   */
  readonly rawCursors?: readonly string[];
}

export type FetchMissedPage<T> = readonly T[] | ResumableCatchUpPage<T>;

export interface ResumableAttemptContext {
  /**
   * Commit a cursor observed on an unmapped/filtered live frame (such as a
   * cursor-only frame that `mapEvent` discarded) safely within this attempt's
   * lifetime and catch-up overlap boundary.
   */
  readonly observeRawCursor: (cursor: string) => void;
}

export interface ResumableReconnectHooks<T> {
  /** Commit a resume cursor after a catch-up or live event is delivered. */
  readonly advanceCursor?: (cursor: string) => void;
  /**
   * Optional per-page timeout (in ms) for `fetchMissed` calls during catch-up.
   * Prevents a hung unary RPC without a client-level deadline from blocking
   * reconnection indefinitely even if the primed live stream stalls.
   */
  readonly catchUpPageTimeoutMs?: number;
  /** Extract the non-empty cursor from a yielded event for dedup and advancement. */
  readonly getEventCursor?: (event: T) => string | undefined;
}

// ---------------------------------------------------------------------------
// Internal types
// ---------------------------------------------------------------------------

interface BackoffState {
  consecutiveFailures: number;
  delay: number;
}

interface ResolvedOptions {
  readonly initialDelay: number;
  readonly maxAttempts: number;
  readonly maxDelay: number;
  readonly multiplier: number;
  readonly onReconnect?: (attempt: number, cause?: unknown) => void;
  readonly signal?: AbortSignal;
}

type SettledNext<T> =
  | { readonly ok: true; readonly result: IteratorResult<T> }
  | { readonly ok: false; readonly error: unknown };

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/** Marks a wait that ended in an abort rather than a value. */
const ABORTED = Symbol("aborted");

/**
 * Await `promise`, but give up the moment `signal` aborts.
 *
 * The loop must never park on a call whose result it can no longer use. A
 * unary gap-fill on a half-open connection can stay pending long past the
 * `close()` that ended the loop, and there is no yield point inside that
 * await for a queued `return()` to land on — the same trap as an
 * uninterruptible `sleep()`.
 *
 * A rejection that arrives after the abort is still consumed here, so
 * abandoning the call cannot surface as an unhandled rejection.
 */
function raceAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal
): Promise<T | typeof ABORTED> {
  if (!signal) {
    return promise;
  }
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.resolve(ABORTED);
  }
  return new Promise<T | typeof ABORTED>((resolve, reject) => {
    const onAbort = (): void => resolve(ABORTED);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      }
    );
  });
}

function settleNext<T>(
  promise: Promise<IteratorResult<T>>
): Promise<SettledNext<T>> {
  return promise.then(
    (result) => ({ ok: true as const, result }),
    (error: unknown) => ({ ok: false as const, error })
  );
}

function closeIteratorQuietly<T>(iterator: AsyncIterator<T>): void {
  try {
    Promise.resolve(iterator.return?.(undefined)).catch(() => undefined);
  } catch {
    // Ignore synchronous teardown throws from misbehaving sources.
  }
}

function normalizePage<T>(page: FetchMissedPage<T>): ResumableCatchUpPage<T> {
  if (Array.isArray(page)) {
    return { events: page, hasMore: false };
  }
  return page as ResumableCatchUpPage<T>;
}

function resolveOptions(options?: ReconnectOptions): ResolvedOptions {
  return {
    initialDelay: options?.initialDelay ?? 1000,
    maxDelay: options?.maxDelay ?? 30_000,
    multiplier: options?.multiplier ?? 2,
    maxAttempts: options?.maxAttempts ?? Number.POSITIVE_INFINITY,
    onReconnect: options?.onReconnect,
    signal: options?.signal,
  };
}

async function* consumeStream<T>(
  stream: AsyncIterable<T>,
  state: BackoffState,
  opts: ResolvedOptions
): AsyncGenerator<T> {
  let receivedAtLeastOne = false;

  for await (const event of stream) {
    if (!receivedAtLeastOne) {
      receivedAtLeastOne = true;
      state.consecutiveFailures = 0;
      state.delay = opts.initialDelay;
    }
    yield event;
  }
}

async function backoff(
  state: BackoffState,
  opts: ResolvedOptions,
  cause?: unknown
): Promise<boolean> {
  state.consecutiveFailures++;

  if (state.consecutiveFailures > opts.maxAttempts) {
    return false;
  }

  // Checked before the callback so a stream closed mid-backoff goes quiet
  // immediately rather than emitting one last reconnect notification.
  if (opts.signal?.aborted) {
    return false;
  }

  opts.onReconnect?.(state.consecutiveFailures, cause);

  // A failing stream spends nearly all of its life parked here, so this is the
  // wait that has to be interruptible — a queued `return()` on the generator
  // cannot land while it sleeps.
  await sleep(state.delay, opts.signal);
  state.delay = Math.min(state.delay * opts.multiplier, opts.maxDelay);
  return !opts.signal?.aborted;
}

// ---------------------------------------------------------------------------
// Basic reconnect
// ---------------------------------------------------------------------------

export function withReconnect<T>(
  createStream: () => AsyncIterable<T>,
  options?: ReconnectOptions
): AsyncIterable<T> {
  const opts = resolveOptions(options);

  async function* reconnecting(): AsyncGenerator<T> {
    const state: BackoffState = {
      consecutiveFailures: 0,
      delay: opts.initialDelay,
    };

    for (;;) {
      if (opts.signal?.aborted) {
        return;
      }

      let cause: unknown;
      try {
        yield* consumeStream(createStream(), state, opts);
      } catch (error) {
        // Stream errored — reconnect, but keep the reason: it is the only
        // explanation a caller's onReconnect can surface.
        cause = error;
      }

      if (!(await backoff(state, opts, cause))) {
        return;
      }
    }
  }

  return reconnecting();
}

// ---------------------------------------------------------------------------
// Resumable reconnect (paginated cursor catch-up + live-first dedup)
// ---------------------------------------------------------------------------

function recordRawCursors(
  seenCursors: Set<string>,
  rawCursors?: readonly string[]
): void {
  if (!rawCursors) {
    return;
  }
  for (const rawCursor of rawCursors) {
    if (rawCursor) {
      seenCursors.add(rawCursor);
    }
  }
}

function nextPageCursor<T>(
  page: ResumableCatchUpPage<T>,
  currentCursor: string
): string | undefined {
  if (!page.hasMore) {
    return undefined;
  }
  if (!page.nextCursor || page.nextCursor === currentCursor) {
    throw new Error(
      `Catch-up page reported hasMore=true without advancing cursor (stuck at "${currentCursor}")`
    );
  }
  return page.nextCursor;
}

function fetchCatchUpPage<T>(
  fetchMissed: (
    cursor: string,
    signal?: AbortSignal
  ) => Promise<FetchMissedPage<T>>,
  pageCursor: string,
  attemptSignal: AbortSignal,
  timeoutMs?: number
): Promise<FetchMissedPage<T> | typeof ABORTED> {
  if (!(timeoutMs && timeoutMs > 0)) {
    return raceAbort(fetchMissed(pageCursor, attemptSignal), attemptSignal);
  }
  const pageController = new AbortController();
  const onAttemptAbort = (): void => pageController.abort(attemptSignal.reason);
  if (attemptSignal.aborted) {
    onAttemptAbort();
    return Promise.resolve(ABORTED);
  }
  attemptSignal.addEventListener("abort", onAttemptAbort, { once: true });

  return new Promise<FetchMissedPage<T> | typeof ABORTED>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      clearTimeout(timer);
      attemptSignal.removeEventListener("abort", onAttemptAbort);
      attemptSignal.removeEventListener("abort", onOuterAbort);
    };
    const onOuterAbort = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(ABORTED);
    };
    attemptSignal.addEventListener("abort", onOuterAbort, { once: true });
    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      const timeoutError = new Error(
        `Catch-up fetchMissed timed out after ${timeoutMs}ms`
      );
      timeoutError.name = "TimeoutError";
      pageController.abort(timeoutError);
      reject(timeoutError);
    }, timeoutMs);

    let promise: Promise<FetchMissedPage<T>>;
    try {
      promise = fetchMissed(pageCursor, pageController.signal);
    } catch (error) {
      settled = true;
      cleanup();
      reject(error);
      return;
    }

    promise.then(
      (value) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve(value);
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
}

function resetBackoff(state: BackoffState, opts: ResolvedOptions): void {
  state.consecutiveFailures = 0;
  state.delay = opts.initialDelay;
}

function hasCatchUpProgress<T>(
  page: ResumableCatchUpPage<T>,
  currentCursor: string
): boolean {
  return (
    page.events.length > 0 ||
    (page.nextCursor !== undefined &&
      page.nextCursor !== "" &&
      page.nextCursor !== currentCursor)
  );
}

function extractCursor<T>(
  event: T,
  hooks?: ResumableReconnectHooks<T>
): string | undefined {
  return hooks?.getEventCursor?.(event) || undefined;
}

function advanceCursorIfPresent<T>(
  cursor: string | undefined,
  hooks?: ResumableReconnectHooks<T>
): void {
  if (cursor) {
    hooks?.advanceCursor?.(cursor);
  }
}

async function* yieldCatchUpPage<T>(
  page: ResumableCatchUpPage<T>,
  seenCursors: Set<string>,
  signal: AbortSignal,
  hooks?: ResumableReconnectHooks<T>
): AsyncGenerator<T, boolean> {
  recordRawCursors(seenCursors, page.rawCursors);

  for (const event of page.events) {
    if (signal.aborted) {
      return false;
    }
    const eventCursor = extractCursor(event, hooks);
    if (eventCursor) {
      seenCursors.add(eventCursor);
    }
    yield event;
    advanceCursorIfPresent(eventCursor, hooks);
  }

  // Advance past trailing raw frames that were filtered out by mapping so a
  // retry after a partial catch-up does not re-fetch the same tail.
  if (page.nextCursor) {
    seenCursors.add(page.nextCursor);
    hooks?.advanceCursor?.(page.nextCursor);
  }
  return true;
}

async function* drainCatchUpPages<T>(
  initialCursor: string,
  fetchMissed: (
    cursor: string,
    signal?: AbortSignal
  ) => Promise<FetchMissedPage<T>>,
  seenCursors: Set<string>,
  state: BackoffState,
  signal: AbortSignal,
  opts: ResolvedOptions,
  hooks?: ResumableReconnectHooks<T>
): AsyncGenerator<T, boolean> {
  let pageCursor: string | undefined = initialCursor;

  while (pageCursor !== undefined) {
    if (signal.aborted) {
      return false;
    }

    const rawPage: FetchMissedPage<T> | typeof ABORTED = await fetchCatchUpPage(
      fetchMissed,
      pageCursor,
      signal,
      hooks?.catchUpPageTimeoutMs
    );
    if (rawPage === ABORTED || signal.aborted) {
      return false;
    }

    const page: ResumableCatchUpPage<T> = normalizePage(rawPage);
    // Validate pagination progress BEFORE delivering events or resetting
    // backoff so a buggy `hasMore: true` page with a missing/unchanged cursor
    // fails the attempt instead of silently advancing past unread events.
    const nextCursor: string | undefined = nextPageCursor(page, pageCursor);
    if (hasCatchUpProgress(page, pageCursor)) {
      resetBackoff(state, opts);
    }

    const pageDone = yield* yieldCatchUpPage(page, seenCursors, signal, hooks);
    if (!pageDone) {
      return false;
    }

    pageCursor = nextCursor;
  }

  return !signal.aborted;
}

function handleLiveDedup(
  eventCursor: string | undefined,
  seenCursors: Set<string>
): boolean {
  if (eventCursor && seenCursors.has(eventCursor)) {
    seenCursors.delete(eventCursor);
    return true;
  }
  // Live has moved past the catch-up overlap horizon once we see a cursor
  // outside `seenCursors`; release dedup memory. Keep the set intact across
  // cursorless frames so a subsequent overlapping frame is still deduped.
  if (eventCursor && seenCursors.size > 0) {
    seenCursors.clear();
  }
  return false;
}

async function* consumeLiveWithDedup<T>(
  liveIterator: AsyncIterator<T>,
  firstLive: Promise<SettledNext<T>> | undefined,
  seenCursors: Set<string>,
  state: BackoffState,
  signal: AbortSignal,
  opts: ResolvedOptions,
  hooks?: ResumableReconnectHooks<T>
): AsyncGenerator<T> {
  let pendingLive = firstLive;
  let receivedAtLeastOne = false;

  for (;;) {
    if (signal.aborted) {
      return;
    }

    const nextPromise = pendingLive ?? settleNext(liveIterator.next());
    pendingLive = undefined;

    const settled = await raceAbort(nextPromise, signal);
    if (settled === ABORTED || signal.aborted) {
      return;
    }
    if (!settled.ok) {
      throw settled.error;
    }
    if (settled.result.done) {
      return;
    }

    const event = settled.result.value;
    const eventCursor = extractCursor(event, hooks);
    if (handleLiveDedup(eventCursor, seenCursors)) {
      continue;
    }

    if (!receivedAtLeastOne) {
      receivedAtLeastOne = true;
      resetBackoff(state, opts);
    }

    yield event;
    advanceCursorIfPresent(eventCursor, hooks);
  }
}

function linkAttemptSignal(parent?: AbortSignal): {
  controller: AbortController;
  unlink: () => void;
} {
  const controller = new AbortController();
  if (!parent) {
    return { controller, unlink: () => undefined };
  }
  const onParentAbort = (): void => controller.abort(parent.reason);
  if (parent.aborted) {
    onParentAbort();
    return { controller, unlink: () => undefined };
  }
  parent.addEventListener("abort", onParentAbort, { once: true });
  return {
    controller,
    unlink: () => parent.removeEventListener("abort", onParentAbort),
  };
}

async function* runResumableAttempt<T>(
  createStream: (
    signal: AbortSignal,
    context: ResumableAttemptContext
  ) => AsyncIterable<T>,
  fetchMissed: (
    cursor: string,
    signal?: AbortSignal
  ) => Promise<FetchMissedPage<T>>,
  getCursor: () => string | undefined,
  state: BackoffState,
  opts: ResolvedOptions,
  hooks?: ResumableReconnectHooks<T>
): AsyncGenerator<T> {
  const { controller: attemptController, unlink } = linkAttemptSignal(
    opts.signal
  );
  if (attemptController.signal.aborted) {
    unlink();
    return;
  }

  const resumeCursor = getCursor() || undefined;
  const seenCursors = new Set<string>();
  let inCatchUp = resumeCursor !== undefined;
  let pendingUnmappedCursor: string | undefined;

  const attemptContext: ResumableAttemptContext = {
    observeRawCursor: (cursor) => {
      if (!cursor || attemptController.signal.aborted) {
        return;
      }
      if (inCatchUp) {
        pendingUnmappedCursor = cursor;
        return;
      }
      if (seenCursors.has(cursor)) {
        return;
      }
      hooks?.advanceCursor?.(cursor);
    },
  };

  let liveIterator: AsyncIterator<T> | undefined;
  try {
    liveIterator = createStream(attemptController.signal, attemptContext)[
      Symbol.asyncIterator
    ]();
    let firstLive: Promise<SettledNext<T>> | undefined;

    if (resumeCursor) {
      // Guard against a replayed frame carrying the resume cursor itself
      // (the gateway's `fetchMissedEvents` is strictly `gt(id, cursor)`).
      seenCursors.add(resumeCursor);
      // Prime the live subscription BEFORE fetching missed pages so the gRPC
      // stream starts subscribing ahead of the DB catch-up query, narrowing
      // the window between catch-up and live streaming. Any rejection on this
      // primed next() is captured inside SettledNext so it cannot surface as
      // an unhandled rejection while catch-up pages are in flight.
      firstLive = settleNext(liveIterator.next());

      const completed = yield* drainCatchUpPages(
        resumeCursor,
        fetchMissed,
        seenCursors,
        state,
        attemptController.signal,
        opts,
        hooks
      );
      if (!completed) {
        return;
      }
      inCatchUp = false;
      if (pendingUnmappedCursor && !seenCursors.has(pendingUnmappedCursor)) {
        hooks?.advanceCursor?.(pendingUnmappedCursor);
      }
      pendingUnmappedCursor = undefined;
    }

    yield* consumeLiveWithDedup(
      liveIterator,
      firstLive,
      seenCursors,
      state,
      attemptController.signal,
      opts,
      hooks
    );
  } finally {
    // Abort this attempt BEFORE closing the iterator so an async-generator
    // stream parked on an inner await wakes immediately and tears down its
    // underlying gRPC subscription instead of queuing `.return()` behind a
    // half-open read or mutating shared cursor state during backoff.
    attemptController.abort();
    unlink();
    if (liveIterator) {
      closeIteratorQuietly(liveIterator);
    }
  }
}

export function withResumableReconnect<T>(
  createStream: (
    signal: AbortSignal,
    context: ResumableAttemptContext
  ) => AsyncIterable<T>,
  fetchMissed: (
    cursor: string,
    signal?: AbortSignal
  ) => Promise<FetchMissedPage<T>>,
  getCursor: () => string | undefined,
  options?: ReconnectOptions,
  hooks?: ResumableReconnectHooks<T>
): AsyncIterable<T> {
  const opts = resolveOptions(options);

  async function* reconnecting(): AsyncGenerator<T> {
    const state: BackoffState = {
      consecutiveFailures: 0,
      delay: opts.initialDelay,
    };

    for (;;) {
      // Covers an abort that lands while the factory or catch-up is in flight,
      // where there is still no yield point for a queued `return()` to reach.
      if (opts.signal?.aborted) {
        return;
      }

      let cause: unknown;
      try {
        yield* runResumableAttempt(
          createStream,
          fetchMissed,
          getCursor,
          state,
          opts,
          hooks
        );
      } catch (error) {
        // Stream or catch-up errored — reconnect with backoff and keep the
        // reason so onReconnect can surface why recovery is running.
        cause = error;
      }

      if (!(await backoff(state, opts, cause))) {
        return;
      }
    }
  }

  return reconnecting();
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
