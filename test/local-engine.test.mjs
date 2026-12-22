import assert from 'node:assert/strict';
import test from 'node:test';
import { LocalCortexStore } from '../dist/cortex-local/store.js';
import { CAP_CURATION_APPROVE } from '../dist/cortex-local/scope.js';
import { termOverlapScore, compareMatches } from '../dist/cortex-local/text-match.js';

test('local search orders distinct query matches, breaking ties by recency', () => {
  assert.equal(termOverlapScore('ONE one two', 'one one'), 0.5);
  const matches = [
    { relevance: 0.5, row: { created_at: '2026-01-03', shard_id: 'a' } },
    { relevance: 1, row: { created_at: '2026-01-01', shard_id: 'b' } },
    { relevance: 1, row: { created_at: '2026-01-02', shard_id: 'c' } },
  ];
  assert.deepEqual(matches.sort(compareMatches).map(m => m.row.shard_id), ['c', 'b', 'a']);
});

for (const [kind, expected] of [['agent_inferred', 'agent_inferred'], ['private_label', undefined]]) {
  test('local curation isolates tenants and profiles and limits published origin for ' + kind, () => {
    const store = new LocalCortexStore(':memory:', { cursorSecret: 'test' });
    const author = { tenantId: 'tenant_a', profileId: 'project', roleId: 'writer', actorId: 'author', grants: new Set(['role:project:writer']) };
    const owner = { ...author, roleId: 'owner', actorId: 'owner', grants: new Set([CAP_CURATION_APPROVE, 'profile:project:shared']) };
    try {
      const { shard_id } = store.ingestShard(author, { content: 'local note', provenance: { sourceKind: kind } });
      assert.throws(() => store.getShard(owner, shard_id), { status: 404 });
      const { proposal_id } = store.proposeCuration(author, 'propose', {
        kind: 'lesson', source_record_ids: [shard_id], content: 'summary', reason: 'share',
      });
      const body = { action: 'approve', proposal_id };
      assert.throws(() => store.disposeCuration({ ...author, grants: owner.grants }, 'self', body), { status: 403 });
      const { derived_shard_id: shared } = store.disposeCuration(owner, 'approve', body);
      assert.equal(store.getShard(owner, shared).provenance.source_kind, expected);
      assert.throws(() => store.getShard({ ...owner, tenantId: 'tenant_b' }, shared), { status: 404 });
      assert.throws(() => store.getShard({ ...owner, profileId: 'other' }, shared), { status: 404 });
    } finally {
      store.close();
    }
  });
}
