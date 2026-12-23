import type { HotClient } from "../client.js";
import { isHotApiError } from "../errors.js";
import { MAX_SSE_BUFFER_BYTES, SseParser, type SseBlock } from "../streaming/sse.js";
import { isRunTerminalEvent, toStreamEvent } from "../streaming/types.js";
import type { SubscribeWithEventRequest } from "../types.js";

export interface ProxyRequestBody {
  event_type?: string;
  eventType?: string;
  event_data?: unknown;
  eventData?: unknown;
  stream_id?: string;
  streamId?: string;
  event_id?: string;
  eventId?: string;
}

/** A browser request after normalization, as `authorize` sees it. */
export interface ProxyEvent {
  event_type: string;
  event_data: unknown;
  /** Present only when `allowStreamId` accepted the browser's stream ID. */
  stream_id?: string;
  /**
   * Present only when `allowEventId` accepted the browser's event ID.
   * `authorize` may set one itself, with or without `allowEventId`.
   */
  event_id?: string;
}

/**
 * Which event types browsers may publish through the proxy. An array lists
 * exact types or prefix patterns ending in `*` (`"chat:*"`). A predicate
 * decides for each type. Either way, a `hot:`-prefixed type such as
 * `hot:call` (which runs any function) is allowed only when an array lists
 * it exactly.
 */
export type ProxyEventTypePolicy =
  | readonly string[]
  | ((eventType: string, request: Request) => boolean);

/**
 * Authorize one proxied request. Return `true` to send it as is, a
 * `ProxyEvent` to send that instead (for example with the signed-in user's
 * ID put into `event_data`), or a `Response` to answer the browser yourself.
 * Anything else (including `false` or `undefined`) answers 403.
 */
export type ProxyAuthorize = (
  request: Request,
  event: ProxyEvent,
) => boolean | ProxyEvent | Response | undefined | Promise<boolean | ProxyEvent | Response | undefined>;

export interface CreateHotProxyOptions {
  /** Required. Event types browsers may publish; see `ProxyEventTypePolicy`. */
  allowEventTypes: ProxyEventTypePolicy;
  /** Check the caller (session, CSRF, rate limit) and optionally rewrite the event. */
  authorize?: ProxyAuthorize;
  /**
   * Accept a browser-supplied `stream_id` to continue an existing stream.
   * Default `false`: the ID is ignored and every request starts a new stream.
   * Enable it only when `authorize` (or the predicate) checks that the caller
   * owns the stream. Events on a continued stream are filtered to the runs of
   * the event this request published.
   */
  allowStreamId?: boolean | ((streamId: string, request: Request) => boolean | Promise<boolean>);
  /**
   * Accept a browser-supplied `event_id`, so a browser can send a request
   * again without publishing twice. Default `false`: the ID is ignored and
   * every request publishes a new event.
   *
   * A request that repeats an earlier event (same ID, type and data) is
   * connected to that event's stream, whoever published it. Have `authorize`
   * put the signed-in user's ID into `event_data`, so one user's request never
   * matches another's event. Events are filtered to the runs of that event.
   * Hot 3.0.27 and older ignore the ID and publish again.
   */
  allowEventId?: boolean | ((eventId: string, request: Request) => boolean | Promise<boolean>);
  /** Called when HOT_API_KEY (or equivalent) is missing. */
  onMissingToken?: () => Response;
  /** Maximum uncommitted SSE event buffer size in bytes for continued-stream filtering. Defaults to 16 MiB. */
  maxSseBufferBytes?: number;
}

/** The client a request is proxied with, or a function choosing it per request. */
export type HotProxyClient = HotClient | ((request: Request) => HotClient | Promise<HotClient>);

/**
 * Create a fetch-compatible handler that proxies `{ eventType, eventData }`
 * bodies to Hot's `/v1/streams/subscribe-with-event` and pipes SSE back.
 *
 * Intended for Next.js App Router route handlers and similar BFF layers. The
 * handler publishes with the server-side credential of the client you pass,
 * so it only publishes the event types `allowEventTypes` allows. Prefer a
 * per-user credential: a session or service key scoped to the events and
 * streams that user may use, returned by a client function.
 */
export function createHotProxyHandler(
  hot: HotProxyClient,
  options: CreateHotProxyOptions,
): (request: Request) => Promise<Response> {
  if (!options || !options.allowEventTypes) {
    throw new TypeError(
      "createHotProxyHandler requires options.allowEventTypes: list the event types browsers may publish",
    );
  }
  const allowed = eventTypeMatcher(options.allowEventTypes);

  return async (request: Request): Promise<Response> => {
    let body: ProxyRequestBody;
    try {
      body = await request.json() as ProxyRequestBody;
    } catch {
      return jsonError(400, "Invalid JSON body");
    }
    if (typeof body !== "object" || body === null) return jsonError(400, "Invalid JSON body");

    const eventType = body.event_type ?? body.eventType;
    if (!eventType || typeof eventType !== "string") {
      return jsonError(400, "event_type is required");
    }
    if (!allowed(eventType, request)) {
      return jsonError(403, "event_type is not allowed");
    }

    let event: ProxyEvent = {
      event_type: eventType,
      event_data: body.event_data ?? body.eventData ?? {},
    };
    const streamId = body.stream_id ?? body.streamId;
    if (streamId !== undefined) {
      if (typeof streamId !== "string" || !await idAllowed(options.allowStreamId, streamId, request)) {
        if (options.allowStreamId) return jsonError(403, "stream_id is not allowed");
      } else {
        event.stream_id = streamId;
      }
    }
    const eventId = body.event_id ?? body.eventId;
    if (eventId !== undefined) {
      if (typeof eventId !== "string" || !await idAllowed(options.allowEventId, eventId, request)) {
        if (options.allowEventId) return jsonError(403, "event_id is not allowed");
      } else {
        event.event_id = eventId;
      }
    }

    if (options.authorize) {
      const decision = await options.authorize(request, event);
      if (decision instanceof Response) return decision;
      if (decision === true) {
        // send as is
      } else if (isProxyEvent(decision)) {
        if (!allowed(decision.event_type, request)) return jsonError(403, "event_type is not allowed");
        event = decision;
      } else {
        return jsonError(403, "Forbidden");
      }
    }

    const client = typeof hot === "function" ? await hot(request) : hot;
    if (!client.token) {
      if (options.onMissingToken) return options.onMissingToken();
      return jsonError(500, "Hot API token is not configured");
    }

    let upstream: Response;
    try {
      upstream = await client.http.requestRaw("POST", "/streams/subscribe-with-event", {
        headers: {
          Accept: "text/event-stream",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          event_type: event.event_type,
          event_data: event.event_data,
          ...(event.stream_id ? { stream_id: event.stream_id } : {}),
          ...(event.event_id ? { event_id: event.event_id } : {}),
        }),
        signal: request.signal,
      });
    } catch (error) {
      if (isHotApiError(error)) {
        const status = Number.isInteger(error.status) && error.status >= 400 && error.status <= 599
          ? error.status
          : 502;
        const message = status >= 500 ? "Upstream Hot API error" : error.message;
        return jsonError(status, message);
      }
      return jsonError(502, "Failed to reach Hot runtime");
    }

    if (!upstream.body) {
      return jsonError(502, "Upstream returned no body");
    }

    // A new stream holds only what this request started. A continued stream,
    // or the stream of an event published before with this event_id, may carry
    // other requests' runs, so it is filtered to this event's runs.
    const responseBody = event.stream_id || event.event_id
      ? upstream.body.pipeThrough(publishedEventFilter(options.maxSseBufferBytes))
      : upstream.body;

    return new Response(responseBody, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
      },
    });
  };
}

/**
 * Normalize a proxy request body to Hot's subscribe-with-event shape. A
 * browser's `event_id` is left out: add it yourself once you have checked it
 * (see `CreateHotProxyOptions.allowEventId`).
 */
export function normalizeProxyBody(body: ProxyRequestBody): SubscribeWithEventRequest {
  const eventType = body.event_type ?? body.eventType;
  if (!eventType) {
    throw new Error("event_type is required");
  }

  return {
    event_type: eventType,
    event_data: body.event_data ?? body.eventData ?? {},
    stream_id: body.stream_id ?? body.streamId,
  };
}

export { createHotProxyHandler as createHotProxyRoute };

const RESERVED_PREFIX = "hot:";
const MAX_HELD_BLOCKS = 1_000;
const MAX_ORPHAN_RUNS = 1_000;

function eventTypeMatcher(policy: ProxyEventTypePolicy): (eventType: string, request: Request) => boolean {
  if (typeof policy === "function") {
    return (eventType, request) => !eventType.startsWith(RESERVED_PREFIX) && policy(eventType, request) === true;
  }
  if (!Array.isArray(policy)) {
    throw new TypeError("allowEventTypes must be an array of event types or a predicate");
  }
  const exact = new Set<string>();
  const prefixes: string[] = [];
  for (const entry of policy) {
    if (entry.endsWith("*")) prefixes.push(entry.slice(0, -1));
    else exact.add(entry);
  }
  return (eventType) => exact.has(eventType)
    || (!eventType.startsWith(RESERVED_PREFIX) && prefixes.some((prefix) => eventType.startsWith(prefix)));
}

async function idAllowed(
  policy: CreateHotProxyOptions["allowStreamId"] | CreateHotProxyOptions["allowEventId"],
  id: string,
  request: Request,
): Promise<boolean> {
  if (typeof policy === "function") return await policy(id, request) === true;
  return policy === true;
}

function isProxyEvent(value: unknown): value is ProxyEvent {
  return typeof value === "object"
    && value !== null
    && typeof (value as { event_type?: unknown }).event_type === "string";
}

function jsonError(status: number, error: string): Response {
  return new Response(JSON.stringify({ error }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

interface OrphanRunRef {
  runId: string;
  runType: string | undefined;
  retryRunId: string | undefined;
}

/**
 * Pass through only the SSE blocks that belong to the event this request
 * published: `event:published`, the lifecycle events of ALL its handler runs
 * (supporting multi-handler fan-out and retries via `origin_run_id` /
 * `retry_run_id`), their `stream:data`, their tasks' `task:update`,
 * `stream:complete`, and keepalive comments. Blocks of runs not yet identified
 * (early chunks, early `task:update`, or retries preceding their origin) are
 * held up to `MAX_HELD_BLOCKS` until their run correlates.
 */
function publishedEventFilter(maxBufferBytes = MAX_SSE_BUFFER_BYTES): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const parser = new SseParser(maxBufferBytes);

  let eventId: string | undefined;
  // All correlated run IDs mapped to their run_type (never stops after first run finishes).
  const correlatedRuns = new Map<string, string | undefined>();
  // Untied candidate retry runs keyed by origin_run_id.
  const orphanRuns = new Map<string, OrphanRunRef[]>();
  let orphanCount = 0;

  // Held blocks keyed by the run_id they are waiting on (stream:data, task:update, orphan run:*).
  const held = new Map<string, string[]>();
  let heldCount = 0;

  const hold = (runId: string, block: string) => {
    const queue = held.get(runId) ?? [];
    queue.push(block);
    held.set(runId, queue);
    if (++heldCount > MAX_HELD_BLOCKS) {
      const [oldest, blocks] = held.entries().next().value as [string, string[]];
      blocks.shift();
      heldCount -= 1;
      if (blocks.length === 0) held.delete(oldest);
    }
  };

  const addOrphanRun = (originRunId: string, ref: OrphanRunRef) => {
    const queue = orphanRuns.get(originRunId) ?? [];
    queue.push(ref);
    orphanRuns.set(originRunId, queue);
    if (++orphanCount > MAX_ORPHAN_RUNS) {
      const [oldest, refs] = orphanRuns.entries().next().value as [string, OrphanRunRef[]];
      refs.shift();
      orphanCount -= 1;
      if (refs.length === 0) orphanRuns.delete(oldest);
    }
  };

  const correlate = (runId: string, runType: string | undefined, retryRunId?: string) => {
    const pending: Array<{ runId: string; runType: string | undefined; retryRunId?: string }> = [
      { runId, runType, retryRunId },
    ];
    while (pending.length > 0) {
      const current = pending.shift()!;
      const existing = correlatedRuns.has(current.runId);
      if (!existing) {
        correlatedRuns.set(current.runId, current.runType);
      } else if (correlatedRuns.get(current.runId) === undefined && current.runType !== undefined) {
        correlatedRuns.set(current.runId, current.runType);
      }
      if (current.retryRunId && !correlatedRuns.has(current.retryRunId)) {
        pending.push({ runId: current.retryRunId, runType: current.runType });
      }
      const waiting = orphanRuns.get(current.runId);
      if (waiting) {
        orphanRuns.delete(current.runId);
        orphanCount -= waiting.length;
        for (const child of waiting) {
          if (child.runType === current.runType) {
            pending.push(child);
          }
        }
      }
    }
  };

  const release = (): string[] => {
    const out: string[] = [];
    for (const [runId, blocks] of [...held]) {
      if (!correlatedRuns.has(runId)) continue;
      held.delete(runId);
      heldCount -= blocks.length;
      out.push(...blocks);
    }
    return out;
  };

  const decide = (block: SseBlock): string[] => {
    const blockText = block.lines.join("\n");
    if (block.data === null) {
      // Pass through SSE keepalive comment blocks (`: ...`), ignore non-data blocks.
      return block.lines.length > 0 && block.lines.every((line) => line.startsWith(":"))
        ? [blockText]
        : [];
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(block.data);
    } catch {
      return [];
    }
    const event = toStreamEvent(parsed);
    if (!event) return [];
    switch (event.type) {
      case "event:published":
        if (eventId === undefined && event.event_id) eventId = event.event_id;
        return [blockText];
      case "stream:complete":
      case "keepalive":
        return [blockText];
      case "stream:data": {
        const runId = event.run_id;
        if (!runId) return [];
        if (correlatedRuns.has(runId)) return [blockText];
        hold(runId, blockText);
        return [];
      }
      case "task:update": {
        const origin = event.task.origin_run_id ?? event.task.run_id ?? undefined;
        if (!origin) return [];
        if (correlatedRuns.has(origin)) return [blockText];
        hold(origin, blockText);
        return [];
      }
      default: {
        if (event.type !== "run:start" && !isRunTerminalEvent(event)) return [];
        const run = event.run;
        const runId = run?.run_id;
        if (!run || !runId) return [];

        const retryRunId = event.type === "run:fail" && typeof event.retry_run_id === "string" && event.retry_run_id
          ? event.retry_run_id
          : undefined;
        const originType = run.origin_run_id ? correlatedRuns.get(run.origin_run_id) : undefined;
        const tied = correlatedRuns.has(runId)
          || (eventId !== undefined && run.event_id === eventId)
          || (run.origin_run_id !== null
            && run.origin_run_id !== undefined
            && correlatedRuns.has(run.origin_run_id)
            && originType === run.run_type);

        if (!tied) {
          if (run.origin_run_id) {
            addOrphanRun(run.origin_run_id, { runId, runType: run.run_type, retryRunId });
            hold(runId, blockText);
          }
          return [];
        }

        correlate(runId, run.run_type, retryRunId);
        return [...release(), blockText];
      }
    }
  };

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      const text = decoder.decode(chunk, { stream: true });
      for (const block of parser.push(text)) {
        for (const out of decide(block)) controller.enqueue(encoder.encode(`${out}\n\n`));
      }
    },
    flush(controller) {
      const extra = decoder.decode();
      if (extra) {
        for (const block of parser.push(extra)) {
          for (const out of decide(block)) controller.enqueue(encoder.encode(`${out}\n\n`));
        }
      }
      const tail = parser.flush();
      // Do not emit truncated non-`data:` blocks (e.g. a partial `event:` line) on EOF.
      if (tail && tail.data !== null) {
        for (const out of decide(tail)) controller.enqueue(encoder.encode(`${out}\n\n`));
      }
    },
  });
}
