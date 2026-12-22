/**
 * Cortex Local edition metadata and compiled-out boundary declaration.
 *
 * SPDX-License-Identifier: FSL-1.1-Apache-2.0
 *
 * Cortex Local is a source-available local edition of the Cortex memory
 * surface: durable shard storage, scope enforcement, curation, recall,
 * briefing delivery accounting, and text search with recent matches first.
 *
 * Closed hosted capabilities — governed signing, decision receipts, evidence
 * packs, epoch roots/inclusion proofs, tenant-isolation proofs, and
 * deterministic replay — are compiled OUT of this build rather than disabled
 * behind a runtime licence check. No route or code path for them exists here.
 */

export const LOCAL_EDITION = "local" as const;
export const LOCAL_EDITION_LICENSE = "FSL-1.1-Apache-2.0" as const;
export const LOCAL_SCHEMA_VERSION = "1.1" as const;
export const LOCAL_PROTOCOL = "shards/1.1" as const;
export const LOCAL_STORAGE = "sqlite" as const;

export const LOCAL_INCLUDED_FEATURES = [
  "shard_storage",
  "scope_enforcement",
  "curation",
  "recall",
  "briefing_accounting",
  "text_match_recency",
] as const;

/**
 * Hosted/full-Cortex features intentionally compiled out of Cortex Local.
 * Advertised honestly on `/health` so `kontinuity doctor` and `status` can
 * report which edition is running and which features are absent.
 */
export const LOCAL_ABSENT_FEATURES = [
  "governance",
  "receipts",
  "evidence_packs",
  "epoch_proofs",
  "tenant_isolation_proofs",
  "replay",
] as const;

export type LocalAbsentFeature = (typeof LOCAL_ABSENT_FEATURES)[number];

export interface LocalHealthPayload {
  ok: boolean;
  edition: typeof LOCAL_EDITION;
  license: typeof LOCAL_EDITION_LICENSE;
  storage: typeof LOCAL_STORAGE;
  schema_version: typeof LOCAL_SCHEMA_VERSION;
  protocol: typeof LOCAL_PROTOCOL;
  features: readonly string[];
  absent_features: readonly LocalAbsentFeature[];
}

export function buildLocalHealth(ok: boolean): LocalHealthPayload {
  return {
    ok,
    edition: LOCAL_EDITION,
    license: LOCAL_EDITION_LICENSE,
    storage: LOCAL_STORAGE,
    schema_version: LOCAL_SCHEMA_VERSION,
    protocol: LOCAL_PROTOCOL,
    features: [...LOCAL_INCLUDED_FEATURES],
    absent_features: [...LOCAL_ABSENT_FEATURES],
  };
}
