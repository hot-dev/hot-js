import type { HttpClient } from "../http.js";
import { enc } from "../path.js";
import { STREAM_IDLE_TIMEOUT_MS, waitForSnapshot } from "../streaming/durable.js";
import { consumeSseResponse } from "../streaming/sse.js";
import type { RunUpdateEvent } from "../streaming/types.js";
import { HotRunError } from "../streaming/wait.js";
import type {
  CallPurgeResponse,
  CancelRunRequest,
  RunListQuery,
  RunRecord,
  RunStats,
} from "../types.js";

export { HotRunError };

export interface WaitForRunOptions {
  /** Total wait timeout in milliseconds (`0` disables it). Default `60000`. */
  timeoutMs?: number;
  /** Consecutive failed connections tolerated. Default 5. */
  maxReconnectAttempts?: number;
  signal?: AbortSignal;
}

export class RunsResource {
  constructor(private readonly http: HttpClient) {}

  async list(query?: RunListQuery, options?: { signal?: AbortSignal }) {
    return this.http.requestList<RunRecord>("GET", "/runs", {
      query,
      signal: options?.signal,
    });
  }

  async stats(options?: { signal?: AbortSignal }) {
    const envelope = await this.http.requestJson<RunStats>("GET", "/runs/stats", {
      signal: options?.signal,
    });
    return envelope.data;
  }

  async get(runId: string, options?: { signal?: AbortSignal }) {
    const envelope = await this.http.requestJson<RunRecord>("GET", `/runs/${enc(runId)}`, {
      signal: options?.signal,
    });
    return envelope.data;
  }

  /**
   * Ask for a run to stop, and return the run as it is now. A running one stops
   * shortly after, so its `status` is usually still `running`; `wait` throws
   * `HotRunError` once it is `cancelled`. One that waits for its next retry is
   * cancelled at once. A run that has already ended throws `HotApiError` with
   * status 409 and code `run_not_active`. Needs Hot 3.0.30 or newer.
   */
  async cancel(runId: string, body?: CancelRunRequest, options?: { signal?: AbortSignal }) {
    const envelope = await this.http.requestJson<RunRecord>(
      "POST",
      `/runs/${enc(runId)}/cancel`,
      { body: JSON.stringify(body ?? {}), signal: options?.signal },
    );
    return envelope.data;
  }

  subscribe(
    runId: string,
    options?: { signal?: AbortSignal },
  ): AsyncGenerator<RunUpdateEvent, void, undefined> {
    const events = this.subscribeOnce(runId, options?.signal);

    return (async function* () {
      for await (const event of events) {
        if (event.type === "run:update") yield event;
      }
    })();
  }

  /**
   * Delete a run's call traces. The run itself remains. A task is its own
   * run: pass its task ID. Repeat while `complete` is false.
   */
  async purgeCalls(runId: string, options?: { signal?: AbortSignal }): Promise<CallPurgeResponse> {
    const envelope = await this.http.requestJson<CallPurgeResponse>(
      "DELETE",
      `/runs/${enc(runId)}/calls`,
      { signal: options?.signal },
    );
    return envelope.data;
  }

  private subscribeOnce(runId: string, signal?: AbortSignal, idleTimeoutMs?: number) {
    const path = `/runs/${enc(runId)}/subscribe`;
    return consumeSseResponse(async () => {
      return this.http.requestRaw("GET", path, {
        headers: { Accept: "text/event-stream" },
        signal,
      });
    }, { signal, idleTimeoutMs });
  }

  /**
   * Wait for a run's terminal snapshot. Resolves with a `succeeded` run and
   * throws `HotRunError` for `failed`, `cancelled` and `pending_retry` (the run
   * failed; its retry is a new run whose `origin_run_id` is this run's ID).
   * Reconnects with backoff on transient errors; stops on permanent ones.
   */
  async wait(runId: string, options?: WaitForRunOptions): Promise<RunRecord> {
    enc(runId);
    return waitForSnapshot<RunRecord>({
      open: (signal) => this.subscribeOnce(runId, signal, STREAM_IDLE_TIMEOUT_MS),
      snapshot: (event) => (event.type === "run:update" ? event.run : undefined),
      settle: (run) => {
        if (run.status === "succeeded") return { done: run };
        if (["failed", "cancelled", "pending_retry"].includes(run.status)) {
          return { failed: new HotRunError(run) };
        }
        return undefined;
      },
      timeoutMs: options?.timeoutMs ?? 60_000,
      maxReconnectAttempts: options?.maxReconnectAttempts,
      signal: options?.signal,
      timeoutMessage: "Timeout waiting for run",
      exhaustedMessage: "Run subscription ended before the run completed",
    });
  }
}
