/**
 * nice-grpc client middleware for authentication, retry, timeout, and
 * trailing metadata capture.
 *
 * Each middleware is an async generator that wraps the call chain, injecting
 * metadata headers before forwarding to the next handler.
 */

import {
  type CallOptions,
  type ClientMiddleware,
  Metadata,
} from "nice-grpc-common";
import type { WhatsAppCredentials } from "../types/client.ts";
import type { RetryOptions } from "../types/common.ts";
import { readMetadataValue } from "../utils/grpc-metadata.ts";
import { sleep } from "../utils/sleep.ts";

// ---------------------------------------------------------------------------
// Default retry options
// ---------------------------------------------------------------------------

export const DEFAULT_RETRY_OPTIONS = {
  maxAttempts: 4,
  initialDelay: 200,
  maxDelay: 5000,
} as const;

// ---------------------------------------------------------------------------
// Auth middleware
// ---------------------------------------------------------------------------

/**
 * Creates a nice-grpc client middleware that injects WhatsApp Business
 * credential metadata on every call.
 *
 * Sets three metadata keys (`access_token`, `phone_number_id`, `app_secret`)
 * matching the server's expected format.
 */
export function authMiddleware(
  credentials: WhatsAppCredentials
): ClientMiddleware {
  return async function* authMw(call, options) {
    const metadata = Metadata(options.metadata);
    metadata.set("access_token", credentials.accessToken);
    metadata.set("phone_number_id", credentials.phoneNumberId);
    metadata.set("app_secret", credentials.appSecret);

    const nextOptions: CallOptions = {
      ...options,
      metadata,
    };

    return yield* call.next(call.request, nextOptions);
  };
}

// ---------------------------------------------------------------------------
// Retry middleware
// ---------------------------------------------------------------------------

/**
 * Creates a nice-grpc client middleware that automatically retries failed
 * unary calls when the server indicates the error is retryable (via the
 * `x-retryable` trailing metadata header).
 *
 * Uses exponential backoff with full jitter. Streaming calls are passed
 * through without retry.
 */
export function retryMiddleware(opts: RetryOptions = {}): ClientMiddleware {
  const maxAttempts = Math.max(
    1,
    opts.maxAttempts ?? DEFAULT_RETRY_OPTIONS.maxAttempts
  );
  const initialDelay = opts.initialDelay ?? DEFAULT_RETRY_OPTIONS.initialDelay;
  const maxDelay = opts.maxDelay ?? DEFAULT_RETRY_OPTIONS.maxDelay;

  return async function* retryMw(call, options) {
    // Skip streaming calls — retrying mid-stream would duplicate data.
    if (call.method.responseStream || call.method.requestStream) {
      return yield* call.next(call.request, options);
    }

    let lastError: unknown;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        return yield* call.next(call.request, options);
      } catch (error: unknown) {
        lastError = error;

        const retryable = readMetadataValue(error, "x-retryable") === "true";

        if (!retryable || attempt >= maxAttempts - 1) {
          throw error;
        }

        // Exponential backoff with full jitter.
        const exponentialDelay = initialDelay * 2 ** attempt;
        const cappedDelay = Math.min(exponentialDelay, maxDelay);
        await sleep(Math.random() * cappedDelay, options.signal);

        // Stop retrying if the caller has cancelled.
        if (options.signal?.aborted) {
          throw error;
        }
      }
    }

    throw lastError;
  };
}

// ---------------------------------------------------------------------------
// Timeout middleware
// ---------------------------------------------------------------------------

/**
 * Compose a caller `AbortSignal` with a deadline timer using APIs available
 * across all supported Node >=18 versions (avoiding `AbortSignal.any`, which
 * was added in Node 18.17).
 */
function composeTimeoutSignal(
  callerSignal: AbortSignal,
  timeoutMs: number
): { readonly cleanup: () => void; readonly signal: AbortSignal } {
  const controller = new AbortController();
  const onCallerAbort = (): void => {
    controller.abort(callerSignal.reason);
  };
  if (callerSignal.aborted) {
    onCallerAbort();
    return { cleanup: () => undefined, signal: controller.signal };
  }
  callerSignal.addEventListener("abort", onCallerAbort, { once: true });
  const timer = setTimeout(() => {
    const err = new Error(
      `The operation was aborted due to timeout (${timeoutMs}ms)`
    );
    err.name = "TimeoutError";
    controller.abort(err);
  }, timeoutMs);
  return {
    cleanup: () => {
      clearTimeout(timer);
      callerSignal.removeEventListener("abort", onCallerAbort);
    },
    signal: controller.signal,
  };
}

/**
 * Creates a nice-grpc client middleware that sets a default timeout on
 * unary calls. Streaming calls are passed through without a timeout to avoid
 * killing long-lived subscriptions.
 *
 * If the caller already supplied an `AbortSignal`, the timeout is composed
 * with it so that either can cancel the call (compatible with all Node >=18).
 */
export function timeoutMiddleware(timeoutMs: number): ClientMiddleware {
  return async function* timeoutMw(call, options) {
    // Skip streaming calls — a fixed timeout would kill long-lived streams.
    if (call.method.responseStream || call.method.requestStream) {
      return yield* call.next(call.request, options);
    }

    if (options.signal) {
      // Preserve the caller's signal while adding the timeout.
      const { signal, cleanup } = composeTimeoutSignal(
        options.signal,
        timeoutMs
      );
      try {
        return yield* call.next(call.request, {
          ...options,
          signal,
        });
      } finally {
        cleanup();
      }
    }

    return yield* call.next(call.request, {
      ...options,
      signal: AbortSignal.timeout(timeoutMs),
    });
  };
}

// ---------------------------------------------------------------------------
// Trailing metadata capture middleware
// ---------------------------------------------------------------------------

/**
 * nice-grpc wraps `@grpc/grpc-js` errors into `ClientError`, **dropping
 * trailing metadata** in the process. This middleware intercepts the
 * `onTrailer` callback to capture trailing metadata and re-attaches it to
 * errors in a format compatible with `readMetadataValue`.
 *
 * It should always be the **innermost** middleware so that outer middleware
 * (retry, error handlers) can read server-sent headers like `error-code`
 * and `x-retryable`.
 */
export function trailingMetadataCaptureMiddleware(): ClientMiddleware {
  return async function* trailingMetadataCaptureMw(call, options) {
    let trailer: ReturnType<typeof Metadata> | undefined;

    try {
      return yield* call.next(call.request, {
        ...options,
        onTrailer(t) {
          trailer = t;
          options.onTrailer?.(t);
        },
      });
    } catch (error) {
      // Yield one microtask so that the onTrailer handler has a chance
      // to fire in case @grpc/grpc-js delivers it via nextTick.
      await Promise.resolve();

      if (trailer && error instanceof Error) {
        // Attach an adapter matching the shape readMetadataValue expects:
        // { get(key): unknown[] }
        const captured = trailer;
        Object.defineProperty(error, "metadata", {
          value: {
            get(key: string): unknown[] {
              const val = captured.get(key);
              return val === undefined ? [] : [val];
            },
          },
          writable: true,
          configurable: true,
        });
      }
      throw error;
    }
  };
}
