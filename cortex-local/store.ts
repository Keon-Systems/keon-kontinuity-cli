/**
 * Cortex Local — durable SQLite storage engine (`node:sqlite`, zero external DB setup).
 *
 * SPDX-License-Identifier: FSL-1.1-Apache-2.0
 *
 * Persists shards, idempotency records, unique keys, recall deliveries,
 * memory events (access/application/outcome/consideration/correction/...),
 * and curation proposals/dispositions in a single local SQLite database
 * (WAL mode, synchronous=FULL) — works out of the box on Linux, macOS, and Windows.
 *
 * No governance signing, decision-receipt storage, evidence packs, epoch trees,
 * inclusion proofs, or replay tables exist here.
 */

import { DatabaseSync } from "node:sqlite";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
  CAP_CURATION_APPROVE,
  SCOPE_HANDOFF,
  SCOPE_PROFILE_SHARED,
  SCOPE_ROLE_PRIVATE,
  ScopeError,
  canonicalJson,
  computeScopedShardId,
  isRecordVisible,
  isValidIdentifier,
  isValidUniqueKey,
  sha256Hex,
  type CallerScope,
  type ScopeClass,
} from "./scope.ts";
import { compareMatches, LOCAL_SEARCH_VERSION, splitTerms, termOverlapScore } from "./text-match.ts";

export interface StoredProvenance {
  source: string;
  tenant_id: string;
  agent_id?: string;
  source_kind?: string;
  source_uri?: string;
  checkpoint_at?: string;
  timestamp: string;
  extra: Record<string, unknown>;
}

export interface StoredShard {
  shard_id: string;
  tenant_id: string;
  profile_id: string;
  role_id: string;
  scope_class: ScopeClass;
  handoff_to_role_id: string | null;
  content: string;
  memory_type: string;
  source: string;
  extractor_version: string;
  status: string;
  created_at: string;
  updated_at: string;
  checkpoint_at: string;
  subject_keys: string[];
  lineage_refs: string[];
  provenance: StoredProvenance;
}

export interface RememberRequest {
  content: string;
  memoryType?: string;
  source?: string;
  subjectKeys?: string[];
  uniqueKeys?: string[];
  extractorVersion?: string;
  provenance?: {
    source?: string;
    agentId?: string;
    sourceKind?: string;
    sourceUri?: string;
    checkpointAt?: string;
    extra?: Record<string, unknown>;
  };
}

export interface SearchShardWire {
  shard_id: string;
  content: string;
  memory_type: string;
  status: string;
  created_at: string;
  updated_at: string;
  source: string;
  subject_keys: string[];
  lineage_refs: string[];
  provenance: StoredProvenance;
}

export interface RecallItemWire {
  shard_id: string;
  content: string;
  memory_type: string;
  rank: number;
  relevance_score: number;
  gravity_score: number;
  verified: boolean;
  status: string;
  created_at: string;
  scope_class: string | null;
  source_kind: string | null;
  checkpoint_at: string | null;
  branch: string | null;
  captured_by: string | null;
  baton: {
    curation_kind: string | null;
    agent_id: string | null;
    role_id: string | null;
    handoff_to_role_id: string | null;
  };
}

export interface ListQuery {
  profile_id?: string;
  scope?: string;
  memory_type?: string;
  status?: string;
  time_field?: string;
  since?: string;
  until?: string;
  subject_key_prefix?: string;
  limit?: number;
  cursor?: string;
}

const VALID_MEMORY_TYPES = new Set([
  "claim",
  "belief",
  "lesson",
  "fact",
  "story",
  "observation",
  "decision",
  "artifact_link",
  "note",
]);

const ID_RE = /^[A-Za-z0-9_][A-Za-z0-9_.:-]*$/;
const REF_RE = /^[^\s\x00-\x1f\x7f-\x9f]{1,256}$/u;
const TZ_RE = /(Z|[+-]\d\d:?\d\d)$/;

function nowIso(): string {
  return new Date().toISOString();
}

function epochSeconds(iso: string): number {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : Math.floor(Date.now() / 1000);
}

function mintLocalId(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString("hex")}`;
}

function asStr(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

function recordWire(row: StoredShard): SearchShardWire {
  return {
    shard_id: row.shard_id,
    content: row.content,
    memory_type: row.memory_type,
    status: row.status,
    created_at: row.created_at,
    updated_at: row.updated_at,
    source: row.source,
    subject_keys: row.subject_keys,
    lineage_refs: row.lineage_refs,
    provenance: row.provenance,
  };
}

function verifyShardIntegrity(row: StoredShard): boolean {
  try {
    const expected = computeScopedShardId({
      tenantId: row.tenant_id,
      roleId: row.role_id,
      profileId: row.profile_id,
      scopeClass: row.scope_class,
      content: row.content,
      source: row.source,
      extractorVersion: row.extractor_version,
      handoffToRoleId: row.handoff_to_role_id,
    });
    return expected === row.shard_id;
  } catch {
    return false;
  }
}

interface RawShardRow {
  shard_id: string;
  tenant_id: string;
  profile_id: string;
  role_id: string;
  scope_class: string;
  handoff_to_role_id: string | null;
  content: string;
  memory_type: string;
  source: string;
  extractor_version: string;
  status: string;
  created_at: string;
  updated_at: string;
  checkpoint_at: string;
  subject_keys_json: string;
  lineage_refs_json: string;
  provenance_json: string;
}

function hydrateRow(r: RawShardRow): StoredShard {
  return {
    shard_id: r.shard_id,
    tenant_id: r.tenant_id,
    profile_id: r.profile_id,
    role_id: r.role_id,
    scope_class: r.scope_class as ScopeClass,
    handoff_to_role_id: r.handoff_to_role_id,
    content: r.content,
    memory_type: r.memory_type,
    source: r.source,
    extractor_version: r.extractor_version,
    status: r.status,
    created_at: r.created_at,
    updated_at: r.updated_at,
    checkpoint_at: r.checkpoint_at,
    subject_keys: JSON.parse(r.subject_keys_json) as string[],
    lineage_refs: JSON.parse(r.lineage_refs_json) as string[],
    provenance: JSON.parse(r.provenance_json) as StoredProvenance,
  };
}

interface EventSchemaError {
  loc: string[];
  msg: string;
  type: string;
}

type Rule = "id" | "ref" | "time" | "reason" | "ids" | "str1024";
interface EventKindSpec {
  required: Record<string, Rule | readonly string[]>;
  optional: Record<string, Rule | readonly string[]>;
}

const EVENT_KINDS: Record<string, EventKindSpec> = {
  access: { required: { recall_event_id: "id", record_ids: "ids", occurred_at: "time" }, optional: {} },
  access_omitted: { required: { recall_event_id: "id", record_ids: "ids", reason: "reason", occurred_at: "time" }, optional: {} },
  consideration: {
    required: {
      access_ref: "id",
      memory_id: "id",
      disposition: ["not_applicable", "considered_rejected"],
      context_ref: "ref",
      occurred_at: "time",
    },
    optional: {},
  },
  application: {
    required: { access_ref: "id", memory_id: "id", target_ref: "ref", occurred_at: "time" },
    optional: { attribution: ["self_reported", "supported"], evidence_ref: "ref" },
  },
  outcome: {
    required: {
      memory_id: "id",
      target_ref: "ref",
      status: ["success", "failure", "unknown", "not_executed"],
      observed_at: "time",
    },
    optional: { access_ref: "id", evidence_ref: "ref" },
  },
  non_applicability: {
    required: { access_ref: "id", memory_id: "id", context_ref: "ref", reason: "reason", occurred_at: "time" },
    optional: {},
  },
  correction: {
    required: { corrects_ref: "id", new_content_ref: "id", reason: "reason", occurred_at: "time" },
    optional: { approved_by: "ref" },
  },
  feedback: { required: { memory_id: "id", occurred_at: "time" }, optional: { access_ref: "id", detail: "str1024" } },
};

function checkEventField(rule: Rule | readonly string[], v: unknown): string | undefined {
  if (Array.isArray(rule)) {
    return typeof v === "string" && rule.includes(v) ? undefined : `must be one of ${rule.join("|")}`;
  }
  switch (rule as Rule) {
    case "id":
      return typeof v === "string" && v.length >= 1 && v.length <= 128 && ID_RE.test(v)
        ? undefined
        : "must be an identifier (1-128 chars)";
    case "ref":
      return typeof v === "string" && REF_RE.test(v)
        ? undefined
        : "must be an opaque reference (1-256 chars, no whitespace/control)";
    case "time":
      return typeof v === "string" && v.length <= 64 && !Number.isNaN(Date.parse(v)) && TZ_RE.test(v)
        ? undefined
        : "must be an ISO-8601 instant with an explicit timezone";
    case "reason":
      return typeof v === "string" && v.length >= 1 && v.length <= 1024 ? undefined : "must be 1-1024 characters";
    case "str1024":
      return typeof v === "string" && v.length <= 1024 ? undefined : "must be at most 1024 characters";
    case "ids":
      return Array.isArray(v) &&
        v.length >= 1 &&
        v.length <= 100 &&
        v.every((x) => checkEventField("id", x) === undefined) &&
        new Set(v).size === v.length
        ? undefined
        : "must be 1-100 distinct identifiers";
  }
}

export function validateMemoryEventBody(body: unknown): EventSchemaError[] {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return [{ loc: ["body"], msg: "body must be an object", type: "model_attributes_type" }];
  }
  const b = body as Record<string, unknown>;
  const kind = typeof b.kind === "string" ? b.kind : "";
  const spec = EVENT_KINDS[kind];
  if (!spec) {
    return [{ loc: ["body", "kind"], msg: `unknown kind; expected one of ${Object.keys(EVENT_KINDS).join("|")}`, type: "union_tag_invalid" }];
  }
  const errs: EventSchemaError[] = [];
  const at = (f: string) => ["body", kind, f];
  for (const [f, rule] of Object.entries(spec.required)) {
    if (!(f in b)) errs.push({ loc: at(f), msg: "Field required", type: "missing" });
    else {
      const m = checkEventField(rule, b[f]);
      if (m) errs.push({ loc: at(f), msg: m, type: "value_error" });
    }
  }
  for (const [f, rule] of Object.entries(spec.optional)) {
    if (f in b && b[f] !== null) {
      const m = checkEventField(rule, b[f]);
      if (m) errs.push({ loc: at(f), msg: m, type: "value_error" });
    }
  }
  for (const f of Object.keys(b)) {
    if (f !== "kind" && !(f in spec.required) && !(f in spec.optional)) {
      errs.push({ loc: at(f), msg: "Extra inputs are not permitted", type: "extra_forbidden" });
    }
  }
  if (kind === "outcome" && errs.length === 0) {
    const ev = b.evidence_ref != null;
    if ((b.status === "success" || b.status === "failure") && !ev) {
      errs.push({ loc: at("evidence_ref"), msg: `outcome status '${b.status}' requires evidence_ref`, type: "value_error" });
    }
    if ((b.status === "unknown" || b.status === "not_executed") && ev) {
      errs.push({ loc: at("evidence_ref"), msg: `outcome status '${b.status}' must not carry evidence_ref`, type: "value_error" });
    }
  }
  if (kind === "application" && b.attribution === "supported") {
    errs.push({ loc: at("attribution"), msg: "supported_attribution_unavailable", type: "value_error" });
  }
  return errs;
}

// Only these public categories can cross a scope boundary. Arbitrary source
// labels may themselves contain private identifiers.
const SHARED_ORIGINS = new Set(["agent_inferred", "user_said", "user_confirmed", "imported", "system_generated"]);

export class LocalCortexStore {
  private readonly db: DatabaseSync;
  private readonly cursorSecret: string;
  readonly maxContentBytes: number;

  constructor(
    dbPath: string,
    opts: { cursorSecret: string; maxContentBytes?: number },
  ) {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    }
    this.db = new DatabaseSync(dbPath);
    this.cursorSecret = opts.cursorSecret;
    this.maxContentBytes = opts.maxContentBytes ?? 32_768;
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS shards (
        shard_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        profile_id TEXT NOT NULL,
        role_id TEXT NOT NULL,
        scope_class TEXT NOT NULL,
        handoff_to_role_id TEXT,
        content TEXT NOT NULL,
        memory_type TEXT NOT NULL,
        source TEXT NOT NULL,
        extractor_version TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        checkpoint_at TEXT NOT NULL,
        subject_keys_json TEXT NOT NULL,
        lineage_refs_json TEXT NOT NULL,
        provenance_json TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_shards_scope
        ON shards(tenant_id, profile_id, status, checkpoint_at, shard_id);

      CREATE TABLE IF NOT EXISTS shard_tokens (
        tenant_id TEXT NOT NULL,
        token TEXT NOT NULL,
        shard_id TEXT NOT NULL,
        PRIMARY KEY (tenant_id, token, shard_id)
      );

      CREATE INDEX IF NOT EXISTS idx_shard_tokens_lookup
        ON shard_tokens(tenant_id, token);

      CREATE TABLE IF NOT EXISTS idempotency (
        tenant_id TEXT NOT NULL,
        role_id TEXT NOT NULL,
        profile_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        shard_id TEXT NOT NULL,
        store_ack_id TEXT NOT NULL,
        value_hash TEXT NOT NULL,
        PRIMARY KEY (tenant_id, role_id, profile_id, idempotency_key)
      );

      CREATE TABLE IF NOT EXISTS unique_keys (
        tenant_id TEXT NOT NULL,
        profile_id TEXT NOT NULL,
        unique_key TEXT NOT NULL,
        shard_id TEXT NOT NULL,
        PRIMARY KEY (tenant_id, profile_id, unique_key)
      );

      CREATE TABLE IF NOT EXISTS recall_operations (
        tenant_id TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        role_id TEXT NOT NULL,
        profile_id TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        recall_event_id TEXT NOT NULL,
        delivery_key TEXT NOT NULL,
        first_delivered_at TEXT NOT NULL,
        first_excluded INTEGER NOT NULL,
        selected_ids_json TEXT NOT NULL,
        response_json TEXT NOT NULL,
        PRIMARY KEY (tenant_id, actor_id, role_id, profile_id, operation_id)
      );

      CREATE TABLE IF NOT EXISTS recall_events (
        recall_event_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        profile_id TEXT NOT NULL,
        role_id TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        delivered_ids_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS memory_access_delivered (
        tenant_id TEXT NOT NULL,
        recall_event_id TEXT NOT NULL,
        shard_id TEXT NOT NULL,
        role_id TEXT NOT NULL,
        profile_id TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        PRIMARY KEY (tenant_id, recall_event_id, shard_id)
      );

      CREATE TABLE IF NOT EXISTS memory_events (
        event_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        profile_id TEXT NOT NULL,
        role_id TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        memory_id TEXT,
        access_ref TEXT,
        status TEXT,
        occurred_at TEXT NOT NULL,
        body_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS operation_bindings (
        tenant_id TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        role_id TEXT NOT NULL,
        profile_id TEXT NOT NULL,
        route TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        response_json TEXT NOT NULL,
        PRIMARY KEY (tenant_id, actor_id, role_id, profile_id, route, operation_id)
      );

      CREATE TABLE IF NOT EXISTS curation_proposals (
        proposal_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        profile_id TEXT NOT NULL,
        proposer_role_id TEXT NOT NULL,
        proposer_actor_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        to_role_id TEXT,
        content TEXT NOT NULL,
        reason TEXT NOT NULL,
        epistemic_status TEXT NOT NULL,
        source_record_ids_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT NOT NULL
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  ping(): boolean {
    try {
      const row = this.db.prepare("SELECT 1 AS ok").get() as { ok?: number } | undefined;
      return row?.ok === 1;
    } catch {
      return false;
    }
  }

  private runTransaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (e) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        /* ignore rollback failure */
      }
      throw e;
    }
  }

  private indexTokens(tenantId: string, shardId: string, content: string): void {
    const terms = new Set(splitTerms(content));
    const stmt = this.db.prepare(
      "INSERT OR IGNORE INTO shard_tokens (tenant_id, token, shard_id) VALUES (?, ?, ?)",
    );
    for (const term of terms) stmt.run(tenantId, term, shardId);
  }

  // ----- POST /v1/shards -----

  ingestShard(
    caller: CallerScope,
    body: RememberRequest,
    idempotencyHeader?: string,
  ): { idempotency_key: string; shard_id: string; store_ack_id: string; value_hash: string } {
    if (typeof body?.content !== "string" || body.content.length === 0) {
      throw new ScopeError(422, "content is required");
    }
    if (Buffer.byteLength(body.content, "utf8") > this.maxContentBytes) {
      throw new ScopeError(400, `content exceeds ${this.maxContentBytes} bytes`);
    }
    const memoryType = typeof body.memoryType === "string" && body.memoryType ? body.memoryType : "note";
    if (!VALID_MEMORY_TYPES.has(memoryType)) {
      throw new ScopeError(422, `invalid memoryType: ${memoryType}`);
    }
    const source = typeof body.source === "string" && body.source ? body.source : body.provenance?.source || "continuity";
    const extractorVersion = typeof body.extractorVersion === "string" && body.extractorVersion ? body.extractorVersion : "v1";
    const subjectKeys = Array.isArray(body.subjectKeys) ? body.subjectKeys.map(String) : [];
    const uniqueKeys = Array.isArray(body.uniqueKeys) ? body.uniqueKeys.map(String) : [];
    if (uniqueKeys.length > 8) throw new ScopeError(422, "at most 8 uniqueKeys allowed");
    for (const k of uniqueKeys) {
      if (!isValidUniqueKey(k)) throw new ScopeError(422, `invalid uniqueKey: ${k}`);
    }

    const shardId = computeScopedShardId({
      tenantId: caller.tenantId,
      roleId: caller.roleId,
      profileId: caller.profileId,
      scopeClass: SCOPE_ROLE_PRIVATE,
      content: body.content,
      source,
      extractorVersion,
    });
    const idempotencyKey = idempotencyHeader || shardId;
    const requestHash = sha256Hex(
      canonicalJson({
        tenant_id: caller.tenantId,
        actor_id: caller.actorId,
        role_id: caller.roleId,
        profile_id: caller.profileId,
        content: body.content,
        memory_type: memoryType,
        source,
        extractor_version: extractorVersion,
        subject_keys: subjectKeys,
        unique_keys: uniqueKeys,
      }),
    );

    return this.runTransaction(() => {
      const existingIdem = this.db
        .prepare(
          "SELECT request_hash, shard_id, store_ack_id, value_hash FROM idempotency WHERE tenant_id = ? AND role_id = ? AND profile_id = ? AND idempotency_key = ?",
        )
        .get(caller.tenantId, caller.roleId, caller.profileId, idempotencyKey) as
        | { request_hash: string; shard_id: string; store_ack_id: string; value_hash: string }
        | undefined;
      if (existingIdem) {
        if (existingIdem.request_hash !== requestHash) {
          throw new ScopeError(409, "idempotency key reused with a different request");
        }
        return {
          idempotency_key: idempotencyKey,
          shard_id: existingIdem.shard_id,
          store_ack_id: existingIdem.store_ack_id,
          value_hash: existingIdem.value_hash,
        };
      }

      for (const uk of uniqueKeys) {
        const claimed = this.db
          .prepare("SELECT shard_id FROM unique_keys WHERE tenant_id = ? AND profile_id = ? AND unique_key = ?")
          .get(caller.tenantId, caller.profileId, uk) as { shard_id: string } | undefined;
        if (claimed && claimed.shard_id !== shardId) {
          throw new ScopeError(409, `unique key is already claimed: ${uk}`);
        }
      }

      const now = nowIso();
      const checkpointAt =
        typeof body.provenance?.checkpointAt === "string" && !Number.isNaN(Date.parse(body.provenance.checkpointAt))
          ? body.provenance.checkpointAt
          : now;
      const incomingExtra =
        body.provenance?.extra && typeof body.provenance.extra === "object" && !Array.isArray(body.provenance.extra)
          ? body.provenance.extra
          : {};
      const extra: Record<string, unknown> = {
        ...incomingExtra,
        scope_class: SCOPE_ROLE_PRIVATE,
        role_id: caller.roleId,
        profile_id: caller.profileId,
      };
      const provenance: StoredProvenance = {
        source: body.provenance?.source || source,
        tenant_id: caller.tenantId,
        ...(body.provenance?.agentId ? { agent_id: body.provenance.agentId } : { agent_id: caller.actorId }),
        ...(body.provenance?.sourceKind ? { source_kind: body.provenance.sourceKind } : {}),
        ...(body.provenance?.sourceUri ? { source_uri: body.provenance.sourceUri } : {}),
        checkpoint_at: checkpointAt,
        timestamp: now,
        extra,
      };

      const existingShard = this.db
        .prepare("SELECT shard_id FROM shards WHERE shard_id = ?")
        .get(shardId) as { shard_id: string } | undefined;

      if (!existingShard) {
        this.db
          .prepare(
            `INSERT INTO shards (
              shard_id, tenant_id, profile_id, role_id, scope_class, handoff_to_role_id,
              content, memory_type, source, extractor_version, status,
              created_at, updated_at, checkpoint_at,
              subject_keys_json, lineage_refs_json, provenance_json
            ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, 'active', ?, ?, ?, ?, '[]', ?)`,
          )
          .run(
            shardId,
            caller.tenantId,
            caller.profileId,
            caller.roleId,
            SCOPE_ROLE_PRIVATE,
            body.content,
            memoryType,
            source,
            extractorVersion,
            now,
            now,
            checkpointAt,
            JSON.stringify(subjectKeys),
            JSON.stringify(provenance),
          );
        this.indexTokens(caller.tenantId, shardId, body.content);
      }

      for (const uk of uniqueKeys) {
        this.db
          .prepare("INSERT OR IGNORE INTO unique_keys (tenant_id, profile_id, unique_key, shard_id) VALUES (?, ?, ?, ?)")
          .run(caller.tenantId, caller.profileId, uk, shardId);
      }

      const storeAckId = mintLocalId("ack");
      const valueHash = sha256Hex(body.content);
      this.db
        .prepare(
          `INSERT INTO idempotency (
            tenant_id, role_id, profile_id, idempotency_key, request_hash, shard_id, store_ack_id, value_hash
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(caller.tenantId, caller.roleId, caller.profileId, idempotencyKey, requestHash, shardId, storeAckId, valueHash);

      return { idempotency_key: idempotencyKey, shard_id: shardId, store_ack_id: storeAckId, value_hash: valueHash };
    });
  }

  // ----- GET /v1/shards/{id} -----

  getShard(caller: CallerScope, shardId: string): SearchShardWire {
    const raw = this.db
      .prepare("SELECT * FROM shards WHERE shard_id = ? AND tenant_id = ?")
      .get(shardId, caller.tenantId) as RawShardRow | undefined;
    if (!raw) throw new ScopeError(404, "shard not found");
    const row = hydrateRow(raw);
    if (!isRecordVisible(caller, {
      tenantId: row.tenant_id,
      profileId: row.profile_id,
      roleId: row.role_id,
      scopeClass: row.scope_class,
      handoffToRoleId: row.handoff_to_role_id,
    })) {
      throw new ScopeError(404, "shard not found");
    }
    return recordWire(row);
  }

  // ----- GET /v1/shards/{id}/lineage (read-only ancestry without receipt_ref) -----

  getLineage(caller: CallerScope, shardId: string): { shard_id: string; lineage_hash: string; ancestor_ids: string[]; receipt_ref: null } {
    const shard = this.getShard(caller, shardId);
    return {
      shard_id: shard.shard_id,
      lineage_hash: sha256Hex(canonicalJson({ shard_id: shard.shard_id, ancestor_ids: shard.lineage_refs })),
      ancestor_ids: shard.lineage_refs,
      receipt_ref: null,
    };
  }

  // ----- GET /v1/shards -----

  listShards(caller: CallerScope, query: ListQuery): { shards: SearchShardWire[]; next_cursor: string | null } {
    const statusFilter = query.status || "active";
    if (statusFilter !== "active" && statusFilter !== "all") {
      throw new ScopeError(422, "status must be 'active' or 'all'");
    }
    const timeField = query.time_field || "checkpoint_at";
    if (timeField !== "checkpoint_at" && timeField !== "created_at") {
      throw new ScopeError(422, "time_field must be 'checkpoint_at' or 'created_at'");
    }
    const limit = Math.min(500, Math.max(1, Number(query.limit ?? 100) || 100));

    const filterSignature = {
      profile_id: query.profile_id ?? null,
      scope: query.scope ?? null,
      memory_type: query.memory_type ?? null,
      status: statusFilter,
      time_field: timeField,
      since: query.since ?? null,
      until: query.until ?? null,
      subject_key_prefix: query.subject_key_prefix ?? null,
    };
    const binding = sha256Hex(
      canonicalJson({
        tenant: caller.tenantId,
        actor: caller.actorId,
        role: caller.roleId,
        profile: caller.profileId,
        grants: [...caller.grants].sort(),
        filters: filterSignature,
      }),
    );

    let after: [string, string] | undefined;
    if (query.cursor !== undefined) {
      try {
        const decoded = JSON.parse(Buffer.from(query.cursor, "base64url").toString("utf8")) as [string, string];
        if (!Array.isArray(decoded) || decoded.length !== 2) throw new Error("cursor shape");
        const [payload, sig] = decoded;
        const expectedSig = createHmac("sha256", this.cursorSecret).update(payload).digest("hex");
        if (sig !== expectedSig) throw new Error("cursor signature");
        const [key, bound] = JSON.parse(payload) as [[string, string], string];
        if (bound !== binding || !Array.isArray(key) || key.length !== 2) throw new Error("cursor binding");
        after = key;
      } catch {
        throw new ScopeError(422, "cursor is invalid or does not match the current filters/carriage");
      }
    }

    const rawRows = this.db
      .prepare("SELECT * FROM shards WHERE tenant_id = ? AND profile_id = ?")
      .all(caller.tenantId, caller.profileId) as unknown as RawShardRow[];

    const compareKey = (a: [string, string], b: [string, string]) =>
      a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0;

    const filtered = rawRows
      .map(hydrateRow)
      .filter((r) =>
        isRecordVisible(caller, {
          tenantId: r.tenant_id,
          profileId: r.profile_id,
          roleId: r.role_id,
          scopeClass: r.scope_class,
          handoffToRoleId: r.handoff_to_role_id,
        }),
      )
      .filter((r) => !query.profile_id || r.profile_id === query.profile_id)
      .filter((r) => !query.scope || r.scope_class === query.scope)
      .filter((r) => !query.memory_type || r.memory_type === query.memory_type)
      .filter((r) => statusFilter === "all" || r.status === "active")
      .filter((r) => !query.subject_key_prefix || r.subject_keys.some((k) => k.startsWith(query.subject_key_prefix!)))
      .filter((r) => {
        const at = timeField === "created_at" ? r.created_at : r.checkpoint_at;
        return (!query.since || at >= query.since) && (!query.until || at <= query.until);
      })
      .sort((a, b) => compareKey([a.checkpoint_at, a.shard_id], [b.checkpoint_at, b.shard_id]));

    const remaining = after ? filtered.filter((r) => compareKey([r.checkpoint_at, r.shard_id], after!) > 0) : filtered;
    const page = remaining.slice(0, limit);
    const last = page.at(-1);
    let nextCursor: string | null = null;
    if (remaining.length > limit && last) {
      const payload = JSON.stringify([[last.checkpoint_at, last.shard_id], binding]);
      const sig = createHmac("sha256", this.cursorSecret).update(payload).digest("hex");
      nextCursor = Buffer.from(JSON.stringify([payload, sig]), "utf8").toString("base64url");
    }
    return { shards: page.map(recordWire), next_cursor: nextCursor };
  }

  // ----- POST /v1/shards/search -----

  searchShards(
    caller: CallerScope,
    query: string,
    limit = 10,
    includeSuperseded = false,
  ): { shards: SearchShardWire[]; total: number; truncated: boolean } {
    const safeLimit = Math.min(100, Math.max(1, Number(limit) || 10));
    const terms = [...new Set(splitTerms(query))];
    let candidateRows: RawShardRow[];

    if (terms.length > 0) {
      const placeholders = terms.map(() => "?").join(", ");
      candidateRows = this.db
        .prepare(
          `SELECT DISTINCT s.* FROM shards s
           JOIN shard_tokens t ON t.tenant_id = s.tenant_id AND t.shard_id = s.shard_id
           WHERE s.tenant_id = ? AND s.profile_id = ? AND t.token IN (${placeholders})`,
        )
        .all(caller.tenantId, caller.profileId, ...terms) as unknown as RawShardRow[];
    } else {
      candidateRows = this.db
        .prepare("SELECT * FROM shards WHERE tenant_id = ? AND profile_id = ?")
        .all(caller.tenantId, caller.profileId) as unknown as RawShardRow[];
    }

    const scored = candidateRows
      .map(hydrateRow)
      .filter((r) => (includeSuperseded ? true : r.status === "active"))
      .filter((r) =>
        isRecordVisible(caller, {
          tenantId: r.tenant_id,
          profileId: r.profile_id,
          roleId: r.role_id,
          scopeClass: r.scope_class,
          handoffToRoleId: r.handoff_to_role_id,
        }),
      )
      .map((r) => ({ row: r, relevance: terms.length > 0 ? termOverlapScore(query, r.content) : 1 }))
      .filter((x) => x.relevance > 0)
      .sort(compareMatches);

    return {
      shards: scored.slice(0, safeLimit).map((x) => recordWire(x.row)),
      total: scored.length,
      truncated: false,
    };
  }

  // ----- POST /v1/recall -----

  recall(
    caller: CallerScope,
    operationId: string,
    input: { query: string; limit?: number; kind?: string; asOfIso?: string },
  ): Record<string, unknown> {
    if (!caller.sessionId) throw new ScopeError(400, "X-Keon-Session-Id is required");
    const sessionId = caller.sessionId;
    if (!isValidIdentifier(operationId)) throw new ScopeError(400, "X-Keon-Operation-Id is required and must be valid");
    const query = typeof input.query === "string" ? input.query : "";
    const limit = Math.min(100, Math.max(1, Number(input.limit ?? 10) || 10));
    const kind = typeof input.kind === "string" && input.kind ? input.kind : "recall";
    const now = input.asOfIso ?? nowIso();
    const asOfSeconds = epochSeconds(now);

    const requestHash = sha256Hex(
      canonicalJson({
        tenant_id: caller.tenantId,
        actor_id: caller.actorId,
        role_id: caller.roleId,
        profile_id: caller.profileId,
        session_id: caller.sessionId,
        query,
        limit,
        kind,
      }),
    );

    return this.runTransaction(() => {
      const existingOp = this.db
        .prepare(
          "SELECT request_hash, selected_ids_json, response_json FROM recall_operations WHERE tenant_id = ? AND actor_id = ? AND role_id = ? AND profile_id = ? AND operation_id = ?",
        )
        .get(caller.tenantId, caller.actorId, caller.roleId, caller.profileId, operationId) as
        | { request_hash: string; selected_ids_json: string; response_json: string }
        | undefined;

      if (existingOp) {
        if (existingOp.request_hash !== requestHash) {
          throw new ScopeError(409, "operation_id was reused with a conflicting request");
        }
        const selectedIds = JSON.parse(existingOp.selected_ids_json) as string[];
        for (const sid of selectedIds) {
          const r = this.db
            .prepare("SELECT * FROM shards WHERE shard_id = ? AND tenant_id = ?")
            .get(sid, caller.tenantId) as RawShardRow | undefined;
          if (!r) throw new ScopeError(409, "selection_no_longer_authorized");
          const hydrated = hydrateRow(r);
          if (hydrated.status !== "active") throw new ScopeError(409, "selection_superseded");
          if (
            !isRecordVisible(caller, {
              tenantId: hydrated.tenant_id,
              profileId: hydrated.profile_id,
              roleId: hydrated.role_id,
              scopeClass: hydrated.scope_class,
              handoffToRoleId: hydrated.handoff_to_role_id,
            })
          ) {
            throw new ScopeError(409, "selection_no_longer_authorized");
          }
        }
        const cached = JSON.parse(existingOp.response_json) as Record<string, unknown>;
        const delivery = (cached.delivery ?? {}) as Record<string, unknown>;
        return { ...cached, delivery: { ...delivery, replayed: true } };
      }

      const rawRows = this.db
        .prepare("SELECT * FROM shards WHERE tenant_id = ? AND profile_id = ?")
        .all(caller.tenantId, caller.profileId) as unknown as RawShardRow[];

      let excluded = 0;
      let lifecycleExcluded = 0;
      const terms = splitTerms(query);
      const candidates: Array<{ row: StoredShard; relevance: number }> = [];

      for (const raw of rawRows) {
        const row = hydrateRow(raw);
        if (
          !isRecordVisible(caller, {
            tenantId: row.tenant_id,
            profileId: row.profile_id,
            roleId: row.role_id,
            scopeClass: row.scope_class,
            handoffToRoleId: row.handoff_to_role_id,
          })
        ) {
          continue;
        }
        if (row.status !== "active") {
          lifecycleExcluded++;
          continue;
        }
        if (!verifyShardIntegrity(row)) {
          excluded++;
          continue;
        }
        const relevance = terms.length > 0 ? termOverlapScore(query, row.content) : 1;
        // For briefing queries, include visible active shards even when overlap is 0 (ordered behind matching terms),
        // matching how Kontinuity's briefing expects to discover decisions/lessons in a profile.
        if (terms.length > 0 && relevance === 0 && kind !== "briefing") continue;
        candidates.push({ row, relevance });
      }

      candidates.sort(compareMatches);
      const selected = candidates.slice(0, limit);
      const recallEventId = mintLocalId("rev");
      const deliveryKey = sha256Hex(canonicalJson({ recallEventId, operationId, sessionId: caller.sessionId }));
      const selectedIds = selected.map((c) => c.row.shard_id);

      const results: RecallItemWire[] = selected.map((c, index) => {
        const extra = c.row.provenance.extra ?? {};
        return {
          shard_id: c.row.shard_id,
          content: c.row.content,
          memory_type: c.row.memory_type,
          rank: index,
          relevance_score: Number(c.relevance.toFixed(6)),
          gravity_score: 0, // Reserved for wire compatibility.
          verified: true,
          status: c.row.status,
          created_at: c.row.created_at,
          scope_class: asStr(extra.scope_class) ?? c.row.scope_class,
          source_kind: asStr(c.row.provenance.source_kind),
          checkpoint_at: asStr(c.row.provenance.checkpoint_at) ?? c.row.checkpoint_at,
          branch: asStr(extra.branch),
          captured_by: asStr(extra.captured_by),
          baton: {
            curation_kind: asStr(extra.curation_kind),
            agent_id: asStr(extra.agent_id),
            role_id: asStr(extra.role_id),
            handoff_to_role_id: asStr(extra.handoff_to_role_id) ?? c.row.handoff_to_role_id,
          },
        };
      });

      const responseData: Record<string, unknown> = {
        recall_event_id: recallEventId,
        operation_id: operationId,
        delivery: {
          key: deliveryKey,
          first_delivered_at: now,
          replayed: false,
          first_excluded: excluded,
        },
        results,
        verification_meta: {
          excluded,
          method: "scoped_shard_identity_recompute",
          truncated: false,
          lifecycle_excluded: lifecycleExcluded,
        },
        gravity_version: LOCAL_SEARCH_VERSION,
        gravity_function_hash: sha256Hex(LOCAL_SEARCH_VERSION),
        gravity_as_of: asOfSeconds,
      };

      this.db
        .prepare(
          `INSERT INTO recall_events (
            recall_event_id, tenant_id, profile_id, role_id, actor_id, session_id, created_at, delivered_ids_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          recallEventId,
          caller.tenantId,
          caller.profileId,
          caller.roleId,
          caller.actorId,
          sessionId,
          now,
          JSON.stringify(selectedIds),
        );

      this.db
        .prepare(
          `INSERT INTO recall_operations (
            tenant_id, actor_id, role_id, profile_id, operation_id,
            request_hash, recall_event_id, delivery_key, first_delivered_at,
            first_excluded, selected_ids_json, response_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          caller.tenantId,
          caller.actorId,
          caller.roleId,
          caller.profileId,
          operationId,
          requestHash,
          recallEventId,
          deliveryKey,
          now,
          excluded,
          JSON.stringify(selectedIds),
          JSON.stringify(responseData),
        );

      return responseData;
    });
  }

  // ----- POST /v1/memory-events -----

  recordMemoryEvent(
    caller: CallerScope,
    operationId: string,
    body: unknown,
  ): {
    attribution: "self_reported";
    event_ids: string[];
    operation_id: string;
    replay_equivalent_record_ids: string[];
    replayed: boolean;
  } {
    if (!caller.sessionId) throw new ScopeError(400, "X-Keon-Session-Id is required");
    if (!isValidIdentifier(operationId)) throw new ScopeError(400, "X-Keon-Operation-Id is required and must be valid");
    const schemaErrors = validateMemoryEventBody(body);
    if (schemaErrors.length > 0) {
      throw new ScopeError(422, JSON.stringify(schemaErrors));
    }

    const ev = body as Record<string, unknown>;
    const kind = String(ev.kind);
    const requestHash = sha256Hex(canonicalJson({ session_id: caller.sessionId, body: ev }));

    return this.runTransaction(() => {
      const existing = this.db
        .prepare(
          "SELECT request_hash, response_json FROM operation_bindings WHERE tenant_id = ? AND actor_id = ? AND role_id = ? AND profile_id = ? AND route = 'memory_events' AND operation_id = ?",
        )
        .get(caller.tenantId, caller.actorId, caller.roleId, caller.profileId, operationId) as
        | { request_hash: string; response_json: string }
        | undefined;
      if (existing) {
        if (existing.request_hash !== requestHash) {
          throw new ScopeError(409, "operation_id was reused with a conflicting request");
        }
        const cached = JSON.parse(existing.response_json) as {
          attribution: "self_reported";
          event_ids: string[];
          operation_id: string;
          replay_equivalent_record_ids: string[];
        };
        return { ...cached, replayed: true };
      }

      const verifyVisibleShard = (id: string) => {
        const raw = this.db
          .prepare("SELECT * FROM shards WHERE shard_id = ? AND tenant_id = ?")
          .get(id, caller.tenantId) as RawShardRow | undefined;
        if (!raw) throw new ScopeError(404, "reference not found");
        const row = hydrateRow(raw);
        if (
          !isRecordVisible(caller, {
            tenantId: row.tenant_id,
            profileId: row.profile_id,
            roleId: row.role_id,
            scopeClass: row.scope_class,
            handoffToRoleId: row.handoff_to_role_id,
          })
        ) {
          throw new ScopeError(404, "reference not found");
        }
        return row;
      };

      const verifyRecallEvent = (recallEventId: string): string[] => {
        const rev = this.db
          .prepare(
            "SELECT delivered_ids_json FROM recall_events WHERE recall_event_id = ? AND tenant_id = ? AND profile_id = ? AND role_id = ?",
          )
          .get(recallEventId, caller.tenantId, caller.profileId, caller.roleId) as { delivered_ids_json: string } | undefined;
        if (!rev) throw new ScopeError(404, "reference not found");
        return JSON.parse(rev.delivered_ids_json) as string[];
      };

      const verifyAccessDelivered = (accessRef: string, memoryId: string) => {
        verifyRecallEvent(accessRef);
        const delivered = this.db
          .prepare(
            "SELECT 1 AS ok FROM memory_access_delivered WHERE tenant_id = ? AND recall_event_id = ? AND shard_id = ? AND role_id = ? AND profile_id = ?",
          )
          .get(caller.tenantId, accessRef, memoryId, caller.roleId, caller.profileId) as { ok?: number } | undefined;
        if (!delivered) throw new ScopeError(409, "access_not_delivered");
      };

      const occurredAt = String(ev.occurred_at ?? ev.observed_at ?? nowIso());
      const eventIds: string[] = [];
      const recordIds: string[] = [];

      if (kind === "access" || kind === "access_omitted") {
        const recallEventId = String(ev.recall_event_id);
        const deliveredSet = new Set(verifyRecallEvent(recallEventId));
        const ids = ev.record_ids as string[];
        for (const id of ids) {
          verifyVisibleShard(id);
          if (!deliveredSet.has(id)) throw new ScopeError(404, "reference not found");
          const eventId = mintLocalId("ev");
          eventIds.push(eventId);
          recordIds.push(id);
          this.db
            .prepare(
              `INSERT INTO memory_events (
                event_id, tenant_id, profile_id, role_id, actor_id, session_id, operation_id,
                kind, memory_id, access_ref, status, occurred_at, body_json
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
            )
            .run(
              eventId,
              caller.tenantId,
              caller.profileId,
              caller.roleId,
              caller.actorId,
              caller.sessionId!,
              operationId,
              kind,
              id,
              recallEventId,
              occurredAt,
              JSON.stringify(ev),
            );
          if (kind === "access") {
            this.db
              .prepare(
                `INSERT OR IGNORE INTO memory_access_delivered (
                  tenant_id, recall_event_id, shard_id, role_id, profile_id, occurred_at
                ) VALUES (?, ?, ?, ?, ?, ?)`,
              )
              .run(caller.tenantId, recallEventId, id, caller.roleId, caller.profileId, occurredAt);
          }
        }
      } else if (kind === "application" || kind === "consideration" || kind === "non_applicability") {
        const memoryId = String(ev.memory_id);
        const accessRef = String(ev.access_ref);
        verifyVisibleShard(memoryId);
        verifyAccessDelivered(accessRef, memoryId);
        const eventId = mintLocalId("ev");
        eventIds.push(eventId);
        recordIds.push(memoryId);
        this.db
          .prepare(
            `INSERT INTO memory_events (
              event_id, tenant_id, profile_id, role_id, actor_id, session_id, operation_id,
              kind, memory_id, access_ref, status, occurred_at, body_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
          )
          .run(
            eventId,
            caller.tenantId,
            caller.profileId,
            caller.roleId,
            caller.actorId,
            caller.sessionId!,
            operationId,
            kind,
            memoryId,
            accessRef,
            occurredAt,
            JSON.stringify(ev),
          );
      } else if (kind === "outcome") {
        const memoryId = String(ev.memory_id);
        verifyVisibleShard(memoryId);
        const accessRef = typeof ev.access_ref === "string" ? ev.access_ref : null;
        if (accessRef) verifyAccessDelivered(accessRef, memoryId);
        const eventId = mintLocalId("ev");
        eventIds.push(eventId);
        recordIds.push(memoryId);
        this.db
          .prepare(
            `INSERT INTO memory_events (
              event_id, tenant_id, profile_id, role_id, actor_id, session_id, operation_id,
              kind, memory_id, access_ref, status, occurred_at, body_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            eventId,
            caller.tenantId,
            caller.profileId,
            caller.roleId,
            caller.actorId,
            caller.sessionId!,
            operationId,
            kind,
            memoryId,
            accessRef,
            String(ev.status),
            occurredAt,
            JSON.stringify(ev),
          );
      } else if (kind === "correction") {
        const correctsRef = String(ev.corrects_ref);
        const newContentRef = String(ev.new_content_ref);
        verifyVisibleShard(correctsRef);
        verifyVisibleShard(newContentRef);
        const eventId = mintLocalId("ev");
        eventIds.push(eventId);
        recordIds.push(correctsRef, newContentRef);
        this.db
          .prepare(
            `INSERT INTO memory_events (
              event_id, tenant_id, profile_id, role_id, actor_id, session_id, operation_id,
              kind, memory_id, access_ref, status, occurred_at, body_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
          )
          .run(
            eventId,
            caller.tenantId,
            caller.profileId,
            caller.roleId,
            caller.actorId,
            caller.sessionId!,
            operationId,
            kind,
            correctsRef,
            occurredAt,
            JSON.stringify(ev),
          );
      } else if (kind === "feedback") {
        const memoryId = String(ev.memory_id);
        verifyVisibleShard(memoryId);
        const accessRef = typeof ev.access_ref === "string" ? ev.access_ref : null;
        if (accessRef) verifyAccessDelivered(accessRef, memoryId);
        const eventId = mintLocalId("ev");
        eventIds.push(eventId);
        recordIds.push(memoryId);
        this.db
          .prepare(
            `INSERT INTO memory_events (
              event_id, tenant_id, profile_id, role_id, actor_id, session_id, operation_id,
              kind, memory_id, access_ref, status, occurred_at, body_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
          )
          .run(
            eventId,
            caller.tenantId,
            caller.profileId,
            caller.roleId,
            caller.actorId,
            caller.sessionId!,
            operationId,
            kind,
            memoryId,
            accessRef,
            occurredAt,
            JSON.stringify(ev),
          );
      }

      const response = {
        attribution: "self_reported" as const,
        event_ids: eventIds,
        operation_id: operationId,
        replay_equivalent_record_ids: recordIds,
        replayed: false,
      };

      this.db
        .prepare(
          `INSERT INTO operation_bindings (
            tenant_id, actor_id, role_id, profile_id, route, operation_id, request_hash, response_json
          ) VALUES (?, ?, ?, ?, 'memory_events', ?, ?, ?)`,
        )
        .run(
          caller.tenantId,
          caller.actorId,
          caller.roleId,
          caller.profileId,
          operationId,
          requestHash,
          JSON.stringify(response),
        );

      return response;
    });
  }

  // ----- POST /v1/curation/proposals -----

  proposeCuration(
    caller: CallerScope,
    operationId: string,
    body: {
      kind?: string;
      source_record_ids?: string[];
      content?: string;
      reason?: string;
      to_role_id?: string;
      epistemic_status?: string;
    },
  ): { operation_id: string; proposal_id: string; replayed: boolean; status: string } {
    if (!isValidIdentifier(operationId)) throw new ScopeError(400, "X-Keon-Operation-Id is required and must be valid");
    const kind = body?.kind;
    if (kind !== "lesson" && kind !== "preference" && kind !== "handoff") {
      throw new ScopeError(422, "kind must be 'lesson', 'preference', or 'handoff'");
    }
    if (typeof body.content !== "string" || body.content.length === 0) {
      throw new ScopeError(422, "content is required");
    }
    const content = body.content;
    if (Buffer.byteLength(content, "utf8") > this.maxContentBytes) {
      throw new ScopeError(400, `content exceeds ${this.maxContentBytes} bytes`);
    }
    if (typeof body.reason !== "string" || body.reason.length === 0) {
      throw new ScopeError(422, "reason is required");
    }
    const reason = body.reason;
    const sourceIds = Array.isArray(body.source_record_ids) ? body.source_record_ids.map(String) : [];
    if (sourceIds.length === 0) throw new ScopeError(422, "source_record_ids must be non-empty");
    if (kind === "handoff" && !isValidIdentifier(body.to_role_id)) {
      throw new ScopeError(422, "to_role_id is required for kind 'handoff'");
    }
    if (kind !== "handoff" && body.to_role_id !== undefined) {
      throw new ScopeError(422, "to_role_id is only allowed for kind 'handoff'");
    }
    const epistemicStatus =
      typeof body.epistemic_status === "string" && isValidIdentifier(body.epistemic_status)
        ? body.epistemic_status
        : "unverified";

    const requestHash = sha256Hex(
      canonicalJson({
        kind,
        source_record_ids: sourceIds,
        content: body.content,
        reason: body.reason,
        to_role_id: body.to_role_id ?? null,
        epistemic_status: epistemicStatus,
      }),
    );

    return this.runTransaction(() => {
      for (const sid of sourceIds) {
        const raw = this.db
          .prepare("SELECT * FROM shards WHERE shard_id = ? AND tenant_id = ?")
          .get(sid, caller.tenantId) as RawShardRow | undefined;
        if (!raw) throw new ScopeError(404, "reference not found");
        const row = hydrateRow(raw);
        if (
          !isRecordVisible(caller, {
            tenantId: row.tenant_id,
            profileId: row.profile_id,
            roleId: row.role_id,
            scopeClass: row.scope_class,
            handoffToRoleId: row.handoff_to_role_id,
          })
        ) {
          throw new ScopeError(404, "reference not found");
        }
      }

      const existing = this.db
        .prepare(
          "SELECT request_hash, response_json FROM operation_bindings WHERE tenant_id = ? AND actor_id = ? AND role_id = ? AND profile_id = ? AND route = 'curation_proposals' AND operation_id = ?",
        )
        .get(caller.tenantId, caller.actorId, caller.roleId, caller.profileId, operationId) as
        | { request_hash: string; response_json: string }
        | undefined;
      if (existing) {
        if (existing.request_hash !== requestHash) {
          throw new ScopeError(409, "operation_id was reused with a conflicting request");
        }
        const cached = JSON.parse(existing.response_json) as {
          operation_id: string;
          proposal_id: string;
          status: string;
        };
        return { ...cached, replayed: true };
      }

      const proposalId = mintLocalId("prp");
      const now = nowIso();
      this.db
        .prepare(
          `INSERT INTO curation_proposals (
            proposal_id, tenant_id, profile_id, proposer_role_id, proposer_actor_id,
            kind, to_role_id, content, reason, epistemic_status,
            source_record_ids_json, status, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
        )
        .run(
          proposalId,
          caller.tenantId,
          caller.profileId,
          caller.roleId,
          caller.actorId,
          kind,
          body.to_role_id ?? null,
          content,
          reason,
          epistemicStatus,
          JSON.stringify(sourceIds),
          now,
        );

      const response = {
        operation_id: operationId,
        proposal_id: proposalId,
        replayed: false,
        status: "pending",
      };
      this.db
        .prepare(
          `INSERT INTO operation_bindings (
            tenant_id, actor_id, role_id, profile_id, route, operation_id, request_hash, response_json
          ) VALUES (?, ?, ?, ?, 'curation_proposals', ?, ?, ?)`,
        )
        .run(
          caller.tenantId,
          caller.actorId,
          caller.roleId,
          caller.profileId,
          operationId,
          requestHash,
          JSON.stringify(response),
        );
      return response;
    });
  }

  // ----- GET /v1/curation/proposals -----

  listProposals(
    caller: CallerScope,
    opts: { status?: string; includeContent?: boolean } = {},
  ): { proposals: Record<string, unknown>[] } {
    const rows = this.db
      .prepare("SELECT * FROM curation_proposals WHERE tenant_id = ? AND profile_id = ? ORDER BY created_at DESC, proposal_id ASC")
      .all(caller.tenantId, caller.profileId) as unknown as Array<{
      proposal_id: string;
      proposer_role_id: string;
      proposer_actor_id: string;
      kind: string;
      to_role_id: string | null;
      content: string;
      reason: string;
      epistemic_status: string;
      source_record_ids_json: string;
      status: string;
      created_at: string;
    }>;

    const filtered = opts.status ? rows.filter((r) => r.status === opts.status) : rows;
    return {
      proposals: filtered.map((r) => ({
        proposal_id: r.proposal_id,
        kind: r.kind,
        status: r.status,
        proposer_role_id: r.proposer_role_id,
        proposer_actor_id: r.proposer_actor_id,
        to_role_id: r.to_role_id,
        reason: r.reason,
        epistemic_status: r.epistemic_status,
        source_record_ids: JSON.parse(r.source_record_ids_json) as string[],
        created_at: r.created_at,
        ...(opts.includeContent ? { content: r.content } : {}),
      })),
    };
  }

  // ----- POST /v1/curation/dispositions -----

  disposeCuration(
    caller: CallerScope,
    operationId: string,
    body: {
      proposal_id?: string;
      action?: string;
      supersedes_record_id?: string;
      unique_keys?: string[];
      reason?: string;
    },
  ): Record<string, unknown> {
    if (!isValidIdentifier(operationId)) throw new ScopeError(400, "X-Keon-Operation-Id is required and must be valid");
    const proposalId = body?.proposal_id;
    const action = body?.action;
    if (typeof proposalId !== "string" || !proposalId) throw new ScopeError(422, "proposal_id is required");
    if (action !== "approve" && action !== "reject" && action !== "supersede") {
      throw new ScopeError(422, "action must be 'approve', 'reject', or 'supersede'");
    }
    if (action === "supersede" && (typeof body.supersedes_record_id !== "string" || !body.supersedes_record_id)) {
      throw new ScopeError(422, "supersedes_record_id is required for supersede");
    }
    if (action === "reject" && body.unique_keys !== undefined) {
      throw new ScopeError(422, "reject must not carry unique_keys");
    }
    const uniqueKeys = Array.isArray(body.unique_keys) ? body.unique_keys.map(String) : [];
    if (uniqueKeys.length > 8) throw new ScopeError(422, "at most 8 unique_keys allowed");
    for (const k of uniqueKeys) {
      if (!isValidUniqueKey(k)) throw new ScopeError(422, `invalid unique_key: ${k}`);
    }

    const requestHash = sha256Hex(
      canonicalJson({
        proposal_id: proposalId,
        action,
        supersedes_record_id: body.supersedes_record_id ?? null,
        unique_keys: uniqueKeys,
        reason: body.reason ?? null,
      }),
    );

    return this.runTransaction(() => {
      const proposal = this.db
        .prepare("SELECT * FROM curation_proposals WHERE proposal_id = ? AND tenant_id = ? AND profile_id = ?")
        .get(proposalId, caller.tenantId, caller.profileId) as
        | {
            proposal_id: string;
            proposer_role_id: string;
            proposer_actor_id: string;
            kind: string;
            to_role_id: string | null;
            content: string;
            reason: string;
            epistemic_status: string;
            source_record_ids_json: string;
            status: string;
            created_at: string;
          }
        | undefined;
      if (!proposal) throw new ScopeError(404, "reference not found");

      if (action === "approve" || action === "supersede") {
        if (!caller.grants.has(CAP_CURATION_APPROVE)) {
          throw new ScopeError(403, "cap:curation.approve grant required");
        }
        if (caller.roleId === proposal.proposer_role_id && caller.actorId === proposal.proposer_actor_id) {
          throw new ScopeError(403, "the proposer may not approve their own proposal");
        }
      }

      const existing = this.db
        .prepare(
          "SELECT request_hash, response_json FROM operation_bindings WHERE tenant_id = ? AND actor_id = ? AND role_id = ? AND profile_id = ? AND route = 'curation_dispositions' AND operation_id = ?",
        )
        .get(caller.tenantId, caller.actorId, caller.roleId, caller.profileId, operationId) as
        | { request_hash: string; response_json: string }
        | undefined;
      if (existing) {
        if (existing.request_hash !== requestHash) {
          throw new ScopeError(409, "operation_id was reused with a conflicting request");
        }
        return JSON.parse(existing.response_json) as Record<string, unknown>;
      }

      if (proposal.status !== "pending") {
        throw new ScopeError(409, `proposal is already ${proposal.status}`);
      }

      if (action === "reject") {
        this.db.prepare("UPDATE curation_proposals SET status = 'rejected' WHERE proposal_id = ?").run(proposalId);
        const response = { action: "reject", status: "rejected" };
        this.db
          .prepare(
            `INSERT INTO operation_bindings (
              tenant_id, actor_id, role_id, profile_id, route, operation_id, request_hash, response_json
            ) VALUES (?, ?, ?, ?, 'curation_dispositions', ?, ?, ?)`,
          )
          .run(caller.tenantId, caller.actorId, caller.roleId, caller.profileId, operationId, requestHash, JSON.stringify(response));
        return response;
      }

      const oldId = action === "supersede" ? body.supersedes_record_id! : undefined;
      let oldRow: StoredShard | undefined;
      if (oldId) {
        const rawOld = this.db
          .prepare("SELECT * FROM shards WHERE shard_id = ? AND tenant_id = ? AND profile_id = ?")
          .get(oldId, caller.tenantId, caller.profileId) as RawShardRow | undefined;
        if (!rawOld) throw new ScopeError(404, "reference not found");
        oldRow = hydrateRow(rawOld);
        if (oldRow.status === "superseded") {
          throw new ScopeError(409, "supersede target is already superseded");
        }
      }

      for (const uk of uniqueKeys) {
        const claimed = this.db
          .prepare("SELECT shard_id FROM unique_keys WHERE tenant_id = ? AND profile_id = ? AND unique_key = ?")
          .get(caller.tenantId, caller.profileId, uk) as { shard_id: string } | undefined;
        if (claimed && (!oldId || claimed.shard_id !== oldId)) {
          throw new ScopeError(409, `unique key is already claimed: ${uk}`);
        }
      }

      const scopeClass: ScopeClass = proposal.kind === "handoff" ? SCOPE_HANDOFF : SCOPE_PROFILE_SHARED;
      const derivedSource = "curation";
      const derivedMemoryType = proposal.kind === "preference" ? "belief" : "lesson";
      const derivedId = computeScopedShardId({
        tenantId: caller.tenantId,
        roleId: proposal.proposer_role_id,
        profileId: caller.profileId,
        scopeClass,
        content: proposal.content,
        source: derivedSource,
        extractorVersion: "v1",
        handoffToRoleId: scopeClass === SCOPE_HANDOFF ? proposal.to_role_id : null,
      });

      const now = nowIso();
      const sourceRecordIds = JSON.parse(proposal.source_record_ids_json) as string[];
      // Approval changes visibility, never authorship. Omit ambiguous or missing origin.
      const origins = new Set(sourceRecordIds.map(id => {
        const row = this.db.prepare("SELECT provenance_json FROM shards WHERE tenant_id = ? AND profile_id = ? AND shard_id = ?")
          .get(caller.tenantId, caller.profileId, id) as { provenance_json: string } | undefined;
        return row && (JSON.parse(row.provenance_json) as StoredProvenance).source_kind;
      }));
      const origin = origins.size === 1 ? [...origins][0] : undefined;
      const extra: Record<string, unknown> =
        scopeClass === SCOPE_HANDOFF
          ? {
              scope_class: SCOPE_HANDOFF,
              curation_kind: "handoff",
              handoff_to_role_id: proposal.to_role_id,
              role_id: proposal.proposer_role_id,
              agent_id: proposal.proposer_actor_id,
              profile_id: caller.profileId,
              support_level: "provisional",
              epistemic_status: proposal.epistemic_status,
            }
          : {
              scope_class: SCOPE_PROFILE_SHARED,
              curation_kind: proposal.kind,
              role_id: proposal.proposer_role_id,
              profile_id: caller.profileId,
              support_level: "provisional",
              epistemic_status: proposal.epistemic_status,
            };

      const provenance: StoredProvenance = {
        source: derivedSource,
        tenant_id: caller.tenantId,
        agent_id: proposal.proposer_actor_id,
        ...(origin && SHARED_ORIGINS.has(origin) ? { source_kind: origin } : {}),
        checkpoint_at: now,
        timestamp: now,
        extra,
      };

      const existingDerived = this.db
        .prepare("SELECT shard_id, status FROM shards WHERE shard_id = ?")
        .get(derivedId) as { shard_id: string; status: string } | undefined;
      if (existingDerived) {
        this.db.prepare("UPDATE shards SET status = 'active', updated_at = ? WHERE shard_id = ?").run(now, derivedId);
      } else {
        this.db
          .prepare(
            `INSERT INTO shards (
              shard_id, tenant_id, profile_id, role_id, scope_class, handoff_to_role_id,
              content, memory_type, source, extractor_version, status,
              created_at, updated_at, checkpoint_at,
              subject_keys_json, lineage_refs_json, provenance_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'v1', 'active', ?, ?, ?, '[]', ?, ?)`,
          )
          .run(
            derivedId,
            caller.tenantId,
            caller.profileId,
            proposal.proposer_role_id,
            scopeClass,
            scopeClass === SCOPE_HANDOFF ? proposal.to_role_id : null,
            proposal.content,
            derivedMemoryType,
            derivedSource,
            now,
            now,
            now,
            JSON.stringify(sourceRecordIds),
            JSON.stringify(provenance),
          );
        this.indexTokens(caller.tenantId, derivedId, proposal.content);
      }

      if (oldId) {
        this.db.prepare("UPDATE shards SET status = 'superseded', updated_at = ? WHERE shard_id = ?").run(now, oldId);
        // Move old record's unique keys to the replacement in the same transaction.
        this.db
          .prepare("UPDATE unique_keys SET shard_id = ? WHERE tenant_id = ? AND profile_id = ? AND shard_id = ?")
          .run(derivedId, caller.tenantId, caller.profileId, oldId);
      }
      for (const uk of uniqueKeys) {
        this.db
          .prepare("INSERT OR REPLACE INTO unique_keys (tenant_id, profile_id, unique_key, shard_id) VALUES (?, ?, ?, ?)")
          .run(caller.tenantId, caller.profileId, uk, derivedId);
      }

      const finalStatus = action === "approve" ? "approved" : "superseded";
      this.db.prepare("UPDATE curation_proposals SET status = ? WHERE proposal_id = ?").run(finalStatus, proposalId);

      const inheritanceEventId = mintLocalId("inh");
      const response = {
        action,
        status: finalStatus,
        derived_shard_id: derivedId,
        inheritance_event_id: inheritanceEventId,
      };
      this.db
        .prepare(
          `INSERT INTO operation_bindings (
            tenant_id, actor_id, role_id, profile_id, route, operation_id, request_hash, response_json
          ) VALUES (?, ?, ?, ?, 'curation_dispositions', ?, ?, ?)`,
        )
        .run(caller.tenantId, caller.actorId, caller.roleId, caller.profileId, operationId, requestHash, JSON.stringify(response));
      return response;
    });
  }
}
