/**
 * Cortex Local HTTP server (source-available, FSL-1.1-Apache-2.0).
 *
 * SPDX-License-Identifier: FSL-1.1-Apache-2.0
 *
 * Exposes ONLY the local memory surface required by Kontinuity CLI & MCP:
 *   - GET  /health
 *   - POST /v1/shards
 *   - GET  /v1/shards
 *   - POST /v1/shards/search
 *   - GET  /v1/shards/{id}
 *   - GET  /v1/shards/{id}/lineage
 *   - POST /v1/recall
 *   - POST /v1/memory-events
 *   - POST /v1/curation/proposals
 *   - GET  /v1/curation/proposals
 *   - POST /v1/curation/dispositions
 *
 * Compiled OUT (no route, no handler, no crypto signing or receipt code):
 *   - Governed signing & key registries
 *   - Decision receipts & Runtime enforcement
 *   - /v1/shards/{id}/evidence
 *   - /v1/evidence/verify
 *   - Epoch roots & inclusion proofs
 *   - Tenant-isolation proof bundles
 *   - /v1/replay
 *
 * Loopback-only by default (127.0.0.1). Requires a shared service secret on
 * every /v1 route (X-Keon-Cortex-Secret). Never logs the secret.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { buildLocalHealth } from "./edition.ts";
import { ScopeError, isValidHeaderToken, parseCallerScope, secretMatches } from "./scope.ts";
import { LocalCortexStore, type RememberRequest } from "./store.ts";

export interface LocalCortexOptions {
  /** SQLite file path (or `:memory:` for ephemeral tests). */
  dbPath: string;
  /** Required service secret checked via X-Keon-Cortex-Secret on all /v1 routes. */
  secret: string;
  /** Bind address; loopback only by default. */
  host?: string;
  /** Port (0 = OS ephemeral port). */
  port?: number;
  /** Max UTF-8 bytes per shard content. */
  maxContentBytes?: number;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB safety cap

function headerValue(headers: IncomingMessage["headers"], name: string): string | undefined {
  const v = headers[name.toLowerCase()];
  return Array.isArray(v) ? v[0] : v;
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) throw new ScopeError(413, "request body too large");
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new ScopeError(400, "invalid JSON request body");
  }
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(Buffer.byteLength(body, "utf8")),
    Date: new Date().toUTCString(),
  });
  res.end(body);
}

function sendOk(res: ServerResponse, data: unknown): void {
  sendJson(res, 200, { success: true, data });
}

function sendError(res: ServerResponse, status: number, detail: unknown): void {
  sendJson(res, status, { detail });
}

export class LocalCortexServer {
  readonly store: LocalCortexStore;
  readonly server: Server;
  readonly host: string;
  private readonly requestedPort: number;
  private readonly secret: string;
  private boundPort = 0;

  constructor(opts: LocalCortexOptions) {
    if (!opts.secret || opts.secret.trim().length === 0) {
      throw new Error("Cortex Local requires a non-empty service secret (CORTEX_GATEWAY_SERVICE_SECRET).");
    }
    this.host = opts.host ?? "127.0.0.1";
    if (!LOOPBACK_HOSTS.has(this.host)) {
      throw new Error(`Cortex Local refuses to bind non-loopback host ${JSON.stringify(this.host)}; bind 127.0.0.1 or localhost.`);
    }
    this.requestedPort = opts.port ?? 8000;
    this.secret = opts.secret.trim();
    const cursorSecret = createHash("sha256").update(`cortex-local-cursor:${this.secret}`).digest("hex");
    this.store = new LocalCortexStore(opts.dbPath, {
      cursorSecret,
      ...(opts.maxContentBytes !== undefined ? { maxContentBytes: opts.maxContentBytes } : {}),
    });
    this.server = createServer((req, res) => {
      void this.handle(req, res);
    });
  }

  get port(): number {
    return this.boundPort;
  }

  get url(): string {
    const hostPart = this.host === "::1" ? "[::1]" : this.host;
    return `http://${hostPart}:${this.boundPort}`;
  }

  async start(): Promise<this> {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        this.server.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        this.server.off("error", onError);
        this.boundPort = (this.server.address() as AddressInfo).port;
        resolve();
      };
      this.server.once("error", onError);
      this.server.once("listening", onListening);
      this.server.listen(this.requestedPort, this.host);
    });
    return this;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    this.store.close();
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase();
    const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = parsedUrl.pathname;

    // Unauthenticated health probe (GET and HEAD for doctor clock-skew check).
    if (pathname === "/health" && (method === "GET" || method === "HEAD")) {
      const payload = buildLocalHealth(this.store.ping());
      const body = JSON.stringify(payload);
      res.writeHead(payload.ok ? 200 : 503, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": String(Buffer.byteLength(body, "utf8")),
        Date: new Date().toUTCString(),
      });
      if (method === "HEAD") res.end();
      else res.end(body);
      return;
    }

    if (!pathname.startsWith("/v1/")) {
      return sendError(res, 404, `route not found: ${pathname}`);
    }

    // Authenticate every /v1 route with constant-time secret comparison.
    if (!secretMatches(this.secret, headerValue(req.headers, "x-keon-cortex-secret"))) {
      return sendError(res, 401, "invalid or missing X-Keon-Cortex-Secret");
    }

    try {
      const caller = parseCallerScope(req.headers);

      if (pathname === "/v1/shards" && method === "POST") {
        // Local edition does NOT require or store decision receipts: any caller-supplied
        // X-Decision-Receipt-Id header from existing clients is ignored (no receipts in local edition).
        const idemHeader = headerValue(req.headers, "x-idempotency-key");
        if (idemHeader !== undefined && !isValidHeaderToken(idemHeader)) {
          throw new ScopeError(400, "X-Idempotency-Key is malformed");
        }
        const body = (await readJsonBody(req)) as RememberRequest;
        const result = this.store.ingestShard(caller, body, idemHeader);
        return sendOk(res, result);
      }

      if (pathname === "/v1/shards" && method === "GET") {
        const sp = parsedUrl.searchParams;
        const limitRaw = sp.get("limit");
        const result = this.store.listShards(caller, {
          profile_id: sp.get("profile_id") ?? undefined,
          scope: sp.get("scope") ?? undefined,
          memory_type: sp.get("memory_type") ?? undefined,
          status: sp.get("status") ?? undefined,
          time_field: sp.get("time_field") ?? undefined,
          since: sp.get("since") ?? undefined,
          until: sp.get("until") ?? undefined,
          subject_key_prefix: sp.get("subject_key_prefix") ?? undefined,
          limit: limitRaw !== null ? Number(limitRaw) : undefined,
          cursor: sp.get("cursor") ?? undefined,
        });
        return sendOk(res, result);
      }

      if (pathname === "/v1/shards/search" && method === "POST") {
        const body = (await readJsonBody(req)) as { query?: unknown; limit?: unknown; include_superseded?: unknown };
        const query = typeof body.query === "string" ? body.query : "";
        const limit = typeof body.limit === "number" ? body.limit : 10;
        const includeSuperseded = body.include_superseded === true;
        const result = this.store.searchShards(caller, query, limit, includeSuperseded);
        return sendOk(res, result);
      }

      if (pathname === "/v1/recall" && method === "POST") {
        const opId = headerValue(req.headers, "x-keon-operation-id") ?? "";
        const body = (await readJsonBody(req)) as { query?: unknown; limit?: unknown; kind?: unknown };
        const result = this.store.recall(caller, opId, {
          query: typeof body.query === "string" ? body.query : "",
          limit: typeof body.limit === "number" ? body.limit : 10,
          kind: typeof body.kind === "string" ? body.kind : "recall",
        });
        return sendOk(res, result);
      }

      if (pathname === "/v1/memory-events" && method === "POST") {
        const opId = headerValue(req.headers, "x-keon-operation-id") ?? "";
        const body = await readJsonBody(req);
        const result = this.store.recordMemoryEvent(caller, opId, body);
        return sendOk(res, result);
      }

      if (pathname === "/v1/curation/proposals" && method === "POST") {
        const opId = headerValue(req.headers, "x-keon-operation-id") ?? "";
        const body = (await readJsonBody(req)) as {
          kind?: string;
          source_record_ids?: string[];
          content?: string;
          reason?: string;
          to_role_id?: string;
          epistemic_status?: string;
        };
        const result = this.store.proposeCuration(caller, opId, body);
        return sendOk(res, result);
      }

      if (pathname === "/v1/curation/proposals" && method === "GET") {
        const sp = parsedUrl.searchParams;
        const result = this.store.listProposals(caller, {
          status: sp.get("status") ?? undefined,
          includeContent: sp.get("include_content") === "true",
        });
        return sendOk(res, result);
      }

      if (pathname === "/v1/curation/dispositions" && method === "POST") {
        const opId = headerValue(req.headers, "x-keon-operation-id") ?? "";
        const body = (await readJsonBody(req)) as {
          proposal_id?: string;
          action?: string;
          supersedes_record_id?: string;
          unique_keys?: string[];
          reason?: string;
        };
        const result = this.store.disposeCuration(caller, opId, body);
        return sendOk(res, result);
      }

      if (pathname.startsWith("/v1/shards/") && method === "GET") {
        const rest = pathname.slice("/v1/shards/".length);
        // Compiled-out routes (/v1/shards/{id}/evidence, etc.) are intentionally NOT matched and return 404.
        if (rest.endsWith("/lineage") && !rest.slice(0, -"/lineage".length).includes("/")) {
          const shardId = decodeURIComponent(rest.slice(0, -"/lineage".length));
          return sendOk(res, this.store.getLineage(caller, shardId));
        }
        if (!rest.includes("/")) {
          const shardId = decodeURIComponent(rest);
          return sendOk(res, this.store.getShard(caller, shardId));
        }
      }

      return sendError(res, 404, `route not found: ${pathname}`);
    } catch (e) {
      if (e instanceof ScopeError) {
        let detail: unknown = e.message;
        try {
          const parsed = JSON.parse(e.message);
          if (Array.isArray(parsed)) detail = parsed;
        } catch {
          /* plain string detail */
        }
        return sendError(res, e.status, detail);
      }
      return sendError(res, 500, "internal local cortex error");
    }
  }
}
