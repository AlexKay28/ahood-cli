import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { validateEvent } from "../../src/tracker/agent-activity/schema.js";

// A stand-in for the web repo's activity ingest (POST /api/v1/activity/batches, lib/agent-activity in
// AlexKay28/ahood) and the device flow routes the tracker uses, speaking the contract the CLI depends on:
//
//   - per-connection seq: the cursor is the highest N with 1..N all committed. Stored events commit a seq, and
//     so does a tombstone (web #2152): a record refused for a reason a resend can never fix (invalid_event,
//     scope_mismatch, expired, timestamp_in_future, session_event_cap) leaves one, reason only, so a refused
//     record no longer holds the cursor back. A later valid event at a tombstoned seq is
//     seq_already_committed. A seq that was never sent still holds the cursor back;
//   - a batch id is unique per connection; the same id with other content is 409 batch_conflict;
//   - one connection is one project and one harness (scope_mismatch otherwise);
//   - 512 KB body, 500 events, per-record reason codes, 401 without a token, 403 for a revoked one,
//     404 where the route does not exist, 503 agent_activity_ingest_disabled with Retry-After, 429.
//
// Knobs let a test make it misbehave; everything it saw is in `requests` and `stored`.

export type StoredEvent = { event: Record<string, unknown>; batch_id: string; received_at: number };
export type SeenRequest = { at: number; token: string | null; batch_id: string; connection_id: string; count: number; status: number; events: Record<string, unknown>[]; /** The body without its events. */ envelope: Record<string, unknown> };

export class FakeServer {
  url = "";
  server!: Server;
  /** Everything the batches route was asked, in order. */
  requests: SeenRequest[] = [];
  /** token -> account. A token is minted per approved device flow. */
  tokens = new Map<string, string>();
  revokedTokens = new Set<string>();
  /** The account the NEXT approved device flow mints a token for. */
  nextAccount = "alice";
  deviceStarts: unknown[] = [];
  profileCalls = 0;
  /** Unauthenticated hits on the batches route: the route-exists probe `track connect` makes. */
  probes = 0;
  conflicts = 0;

  // connection key -> state
  connections = new Map<string, { project_id: string; harness: string; seqs: Map<number, StoredEvent>; ids: Set<string>; tombstones: Map<number, string> }>();
  batches = new Map<string, { hash: string; result: Record<string, unknown> }>();

  // knobs
  /** Pretend the whole activity API does not exist (a server from before the tracker). */
  noRoute = false;
  /** Drop the TCP connection without answering (offline). */
  offline = false;
  ingestDisabled = false;
  /** Statuses (with optional headers) returned, once each, before real handling. */
  failQueue: { status: number; headers?: Record<string, string>; body?: Record<string, unknown> }[] = [];
  /** Refuse the record at this index of the next batch with this code, once each (the way a server clock or a cap would). */
  forceReject: { index: number; code: string }[] = [];
  /** Store the batch but never answer (the response is lost on the way back), this many times. */
  loseResponses = 0;

  async start(): Promise<void> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections?.();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  /** Every stored event of every connection. */
  allStored(): StoredEvent[] {
    return [...this.connections.values()].flatMap((c) => [...c.seqs.values()]);
  }

  cursorOf(connectionId: string): number {
    const c = this.connections.get(connectionId);
    if (!c) return 0;
    let n = 0;
    while (c.seqs.has(n + 1) || c.tombstones.has(n + 1)) n++;
    return n;
  }

  private json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  }

  private async body(req: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString("utf-8");
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (this.offline) return void req.socket.destroy();
    const url = new URL(req.url ?? "/", this.url);
    const text = await this.body(req);
    const path = url.pathname;

    if (path === "/api/v1/auth/cli/device" && req.method === "POST") {
      let parsed: unknown = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        // none
      }
      this.deviceStarts.push(parsed);
      return this.json(res, 200, { code: "ABCD-1234", verification_url: `${this.url}/cli-auth`, expires_in: 60, device_code: "dc_test" });
    }
    if (path.startsWith("/api/v1/auth/cli/device/") && req.method === "GET") {
      const token = `ahd_trk${this.tokens.size}${Math.random().toString(36).slice(2, 10)}`;
      this.tokens.set(token, this.nextAccount);
      return this.json(res, 200, { status: "approved", token });
    }
    if (path === "/api/v1/profile") {
      this.profileCalls++;
      const account = this.tokens.get((req.headers.authorization ?? "").replace(/^Bearer /, ""));
      return account ? this.json(res, 200, { username: account }) : this.json(res, 401, { error: "Unauthorized" });
    }
    if (path === "/api/v1/activity/batches" && req.method === "POST") return this.batch(req, res, text);
    return this.json(res, 404, { error: "Not found" });
  }

  private batch(req: IncomingMessage, res: ServerResponse, text: string): void {
    if (this.noRoute) return this.json(res, 404, { error: "Not found" });
    const token = (req.headers.authorization ?? "").replace(/^Bearer /, "") || null;
    const seen = (status: number, parsed?: { batch_id?: string; connection_id?: string; events?: Record<string, unknown>[] }) => {
      const { events: _events, ...envelope } = (parsed ?? {}) as Record<string, unknown>;
      this.requests.push({ at: Date.now(), token, batch_id: parsed?.batch_id ?? "", connection_id: parsed?.connection_id ?? "", count: parsed?.events?.length ?? 0, status, events: parsed?.events ?? [], envelope });
    };
    if (!token || !this.tokens.has(token)) {
      this.probes++;
      return this.json(res, 401, { error: "Unauthorized" });
    }
    if (this.revokedTokens.has(token)) {
      seen(403);
      return this.json(res, 403, { error: "This connection was revoked", code: "connection_revoked" });
    }
    if (this.ingestDisabled) {
      seen(503);
      return this.json(res, 503, { error: "Agent activity upload is switched off right now", code: "agent_activity_ingest_disabled" }, { "retry-after": "300" });
    }
    const queued = this.failQueue.shift();
    if (queued) {
      seen(queued.status);
      return this.json(res, queued.status, queued.body ?? { error: "failure" }, queued.headers ?? {});
    }
    if (Buffer.byteLength(text) > 512 * 1024) {
      seen(413);
      return this.json(res, 413, { error: "An upload is at most 512 KB", code: "payload_too_large" });
    }
    let payload: { batch_id?: string; connection_id?: string; events?: unknown[] };
    try {
      payload = JSON.parse(text);
    } catch {
      seen(400);
      return this.json(res, 400, { error: "Request body must be valid JSON", code: "invalid_json" });
    }
    const events = Array.isArray(payload.events) ? (payload.events as Record<string, unknown>[]) : [];
    if (typeof payload.batch_id !== "string" || typeof payload.connection_id !== "string" || events.length === 0 || events.length > 500) {
      seen(400, payload as never);
      return this.json(res, 400, { error: "invalid batch", code: events.length > 500 ? "too_many_events" : "invalid_batch" });
    }
    const hash = createHash("sha256").update(JSON.stringify(events)).digest("hex");
    const ledgerKey = `${payload.connection_id}/${payload.batch_id}`;
    const ledger = this.batches.get(ledgerKey);
    if (ledger && ledger.hash !== hash) {
      this.conflicts++;
      seen(409, payload as never);
      return this.json(res, 409, { error: "This batch id was already used for different content", code: "batch_conflict" });
    }
    let result: Record<string, unknown>;
    let connection = this.connections.get(payload.connection_id);
    if (ledger) {
      result = { ...ledger.result, cursor: this.cursorOf(payload.connection_id), replayed: true };
    } else {
      const rejected: { index: number; event_id: string | null; code: string }[] = [];
      let accepted = 0;
      let duplicates = 0;
      const forced = this.forceReject.splice(0);
      const PERMANENT = new Set(["invalid_event", "scope_mismatch", "expired", "timestamp_in_future", "session_event_cap"]);
      const refuse = (index: number, raw: Record<string, unknown>, code: string) => {
        rejected.push({ index, event_id: typeof raw.event_id === "string" ? raw.event_id : null, code });
        // A permanent refusal commits its seq as a tombstone, but only once the connection exists (the first
        // valid event creates it) and only for this connection's own seq.
        if (PERMANENT.has(code) && connection && raw.connection_id === payload.connection_id && Number.isSafeInteger(raw.seq)) {
          if (!connection.seqs.has(raw.seq as number)) connection.tombstones.set(raw.seq as number, code);
        }
      };
      events.forEach((raw, index) => {
        const checked = validateEvent(raw);
        if (!checked.ok) return void refuse(index, raw, "invalid_event");
        const e = checked.event;
        if (e.connection_id !== payload.connection_id) return void refuse(index, raw, "connection_mismatch");
        if (!connection) {
          connection = { project_id: e.project_id, harness: e.harness, seqs: new Map(), ids: new Set(), tombstones: new Map() };
          this.connections.set(payload.connection_id!, connection);
        }
        const force = forced.find((f) => f.index === index);
        if (force) return void refuse(index, raw, force.code);
        if (e.project_id !== connection.project_id || e.harness !== connection.harness) return void refuse(index, raw, "scope_mismatch");
        if (connection.tombstones.has(e.seq)) return void refuse(index, raw, "seq_already_committed");
        if (connection.ids.has(e.event_id)) return void (duplicates++);
        connection.ids.add(e.event_id);
        connection.seqs.set(e.seq, { event: raw, batch_id: payload.batch_id!, received_at: Date.now() });
        accepted++;
      });
      result = { batch_id: payload.batch_id, accepted, duplicates, rejected, cursor: this.cursorOf(payload.connection_id), replayed: false };
      this.batches.set(ledgerKey, { hash, result });
    }
    seen(200, payload as never);
    if (this.loseResponses > 0) {
      this.loseResponses--;
      return void req.socket.destroy();
    }
    return this.json(res, 200, result);
  }
}

export async function startFakeServer(): Promise<FakeServer> {
  const s = new FakeServer();
  await s.start();
  return s;
}
