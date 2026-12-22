/**
 * Cortex Local — scope algebra, carriage validation, and deterministic record identities.
 *
 * SPDX-License-Identifier: FSL-1.1-Apache-2.0
 *
 * Enforces the same fail-closed tenant, profile, role, and grant-scope
 * boundaries as Cortex (OPMEM-P1b / P4a), without governance signing or
 * decision-receipt requirements.
 */

import { createHash, timingSafeEqual } from "node:crypto";

export const SCOPE_ROLE_PRIVATE = "role_private" as const;
export const SCOPE_PROFILE_SHARED = "profile_shared" as const;
export const SCOPE_HANDOFF = "handoff" as const;
export const CAP_CURATION_APPROVE = "cap:curation.approve" as const;

export type ScopeClass = typeof SCOPE_ROLE_PRIVATE | typeof SCOPE_PROFILE_SHARED | typeof SCOPE_HANDOFF;

const IDENTIFIER_RE = /^[A-Za-z0-9_.-]{1,128}$/;
const HEADER_TOKEN_RE = /^[^\s\x00-\x1f\x7f-\x9f]{1,256}$/;
const UNIQUE_KEY_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const GRANT_SCOPE_RE =
  /^(?:role:[A-Za-z0-9_.-]{1,128}:[A-Za-z0-9_.-]{1,128}|profile:[A-Za-z0-9_.-]{1,128}:shared|handoff:[A-Za-z0-9_.-]{1,128}:[A-Za-z0-9_.-]{1,128}|cap:curation\.approve|op:legacy)$/;

export function isValidIdentifier(value: unknown): value is string {
  return typeof value === "string" && IDENTIFIER_RE.test(value);
}

export function isValidHeaderToken(value: unknown): value is string {
  return typeof value === "string" && HEADER_TOKEN_RE.test(value);
}

export function isValidGrantScope(value: unknown): value is string {
  return typeof value === "string" && GRANT_SCOPE_RE.test(value);
}

export function isValidUniqueKey(value: unknown): value is string {
  return typeof value === "string" && UNIQUE_KEY_RE.test(value);
}

export function secretMatches(expected: string, provided: string | undefined): boolean {
  if (typeof provided !== "string" || expected.length === 0) return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(provided, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export interface CallerScope {
  tenantId: string;
  actorId: string;
  roleId: string;
  profileId: string;
  grants: ReadonlySet<string>;
  sessionId?: string;
  roleGeneration?: string;
  taskId?: string;
}

export class ScopeError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "ScopeError";
    this.status = status;
  }
}

export function parseCallerScope(headers: Record<string, string | string[] | undefined>): CallerScope {
  const header = (name: string): string | undefined => {
    const v = headers[name.toLowerCase()];
    return Array.isArray(v) ? v[0] : v;
  };
  const tenantId = header("x-tenant-id");
  const actorId = header("x-actor-id");
  const roleId = header("x-keon-role-id");
  const profileId = header("x-keon-profile-id");
  const rawGrants = header("x-keon-grant-scopes");
  const sessionId = header("x-keon-session-id");
  const roleGeneration = header("x-keon-role-generation");
  const taskId = header("x-keon-task-id");

  if (!isValidIdentifier(tenantId)) throw new ScopeError(403, "X-Tenant-Id is required and must be a valid identifier");
  if (!isValidHeaderToken(actorId)) throw new ScopeError(403, "X-Actor-Id is required and must be a valid token");
  if (!isValidIdentifier(roleId)) throw new ScopeError(403, "X-Keon-Role-Id is required and must be a valid identifier");
  if (!isValidIdentifier(profileId)) throw new ScopeError(403, "X-Keon-Profile-Id is required and must be a valid identifier");
  if (sessionId !== undefined && !isValidIdentifier(sessionId)) throw new ScopeError(403, "X-Keon-Session-Id is malformed");
  if (roleGeneration !== undefined && !isValidIdentifier(roleGeneration)) throw new ScopeError(403, "X-Keon-Role-Generation is malformed");
  if (taskId !== undefined && !isValidIdentifier(taskId)) throw new ScopeError(403, "X-Keon-Task-Id is malformed");

  const grants = new Set<string>();
  if (rawGrants !== undefined && rawGrants.length > 0) {
    for (const token of rawGrants.split(",")) {
      if (!isValidGrantScope(token)) throw new ScopeError(403, `Malformed grant scope: ${token}`);
      // Prevent callers from claiming grants for another profile/role.
      if (token.startsWith("role:") && token !== `role:${profileId}:${roleId}`) {
        throw new ScopeError(403, "Grant scope does not match caller role/profile");
      }
      if (token.startsWith("profile:") && token !== `profile:${profileId}:shared`) {
        throw new ScopeError(403, "Profile grant does not match caller profile");
      }
      if (token.startsWith("handoff:") && token !== `handoff:${profileId}:${roleId}`) {
        throw new ScopeError(403, "Handoff grant does not match caller role/profile");
      }
      grants.add(token);
    }
  }
  // Implicit own role scope, matching Cortex scope algebra.
  grants.add(`role:${profileId}:${roleId}`);

  return {
    tenantId,
    actorId,
    roleId,
    profileId,
    grants,
    ...(sessionId ? { sessionId } : {}),
    ...(roleGeneration ? { roleGeneration } : {}),
    ...(taskId ? { taskId } : {}),
  };
}

export interface ScopedRecordMeta {
  tenantId: string;
  profileId: string;
  roleId: string;
  scopeClass: ScopeClass;
  handoffToRoleId?: string | null;
}

/**
 * Exact visibility predicate (tenant isolation + role_private / profile_shared / handoff).
 */
export function isRecordVisible(caller: CallerScope, rec: ScopedRecordMeta): boolean {
  if (rec.tenantId !== caller.tenantId) return false;
  if (rec.profileId !== caller.profileId) return false;
  if (rec.scopeClass === SCOPE_ROLE_PRIVATE) {
    return caller.grants.has(`role:${rec.profileId}:${rec.roleId}`);
  }
  if (rec.scopeClass === SCOPE_PROFILE_SHARED) {
    return caller.grants.has(`profile:${rec.profileId}:shared`);
  }
  if (rec.scopeClass === SCOPE_HANDOFF) {
    // Visible only to author role or the named target role in the same profile.
    return caller.roleId === rec.roleId || (typeof rec.handoffToRoleId === "string" && caller.roleId === rec.handoffToRoleId);
  }
  return false;
}

/** Canonical JSON (sorted keys, no whitespace) matching Cortex canonical_json. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec)
    .filter((k) => rec[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`).join(",")}}`;
}

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

/**
 * Deterministic scoped shard identity for existing SQLite stores.
 */
export function computeScopedShardId(input: {
  tenantId: string;
  roleId: string;
  profileId: string;
  scopeClass: ScopeClass;
  content: string;
  source: string;
  extractorVersion: string;
  handoffToRoleId?: string | null;
}): string {
  const payload: Record<string, string> = {
    content: input.content,
    extractor_version: input.extractorVersion,
    profile_id: input.profileId,
    role_id: input.roleId,
    scope_class: input.scopeClass,
    source: input.source,
    tenant_id: input.tenantId,
  };
  if (input.scopeClass === SCOPE_HANDOFF) {
    if (!input.handoffToRoleId) throw new Error("handoff scoped identity requires handoffToRoleId");
    payload.handoff_to_role_id = input.handoffToRoleId;
  }
  return sha256Hex(canonicalJson(payload));
}
