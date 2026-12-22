import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { testTmpDir } from './support/tmp.ts';

const cli = fileURLToPath(new URL('../dist/cli/continuity.js', import.meta.url));
const exec = promisify(execFile);
function machine() {
  const home = testTmpDir('kontinuity-context-');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(CORTEX_|KEON_MCP_|CONTINUITY_|KONTINUITY_)/i.test(key)));
  Object.assign(env, { HOME: home, USERPROFILE: home, XDG_STATE_HOME: home });
  const dir = join(home, '.config', 'continuity');
  const config = join(dir, 'config.json');
  function settings(input) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(config, JSON.stringify(input));
  }
  async function run(args, expected = 0, extra = {}) {
    try {
      const result = await exec(process.execPath, [cli, ...args], { cwd: home, env: { ...env, ...extra }, timeout: 15000 });
      assert.equal(expected, 0, result.stdout);
      return result.stdout.trim();
    } catch (error) {
      assert.equal(error.code, expected, error.stderr || error.stdout || error.message);
      return (error.stderr || error.stdout).trim();
    }
  }
  return { dir, config, home, run, settings };
}

async function fixture(t) {
  const requests = [];
  let badScope = false;
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://fixture.invalid');
    const profile = req.headers['x-keon-profile-id'];
    requests.push({ path: url.pathname, tenant: req.headers['x-tenant-id'], profile, secret: req.headers['x-keon-cortex-secret'], scope: url.searchParams.get('scope'), cursor: url.searchParams.get('cursor') });
    const send = result => res.setHeader('content-type', 'application/json').end(JSON.stringify(result));
    if (url.pathname === '/health') return send({ ok: true, features: ['tasks_board'] });
    if (url.pathname === '/echo/health') return res.writeHead(307, { Location: '/redirected' }).end();
    if (url.pathname === '/v1/shards/search') return send({ shards: [], total: 0, truncated: false });
    if (url.pathname === '/v1/tasks') {
      const n = url.searchParams.has('cursor') ? 2 : 1;
      return send({ items: [{ task_number: n, shard_id: `fixture-${n}`, content: `[open-loop] TASK-0${n} AVAILABLE: Example ${n}`,
        status: 'active', scope: badScope ? 'role_private' : 'profile_shared', profile_id: profile, created_at: '2026-01-01T00:00:00Z' }], next_cursor: n === 1 ? 'page-two' : null });
    }
    res.writeHead(404).end();
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => new Promise(done => server.close(done)));
  return { endpoint: `http://127.0.0.1:${server.address().port}`, requests, corruptScope: () => { badScope = true; } };
}

test('named contexts switch tenant and profile without altering default config; board uses scoped pagination', async t => {
  const host = await fixture(t);
  const { run, dir, config, settings } = machine();
  settings({ cortexUrl: host.endpoint, tenantId: 'tnt_default' });
  const original = readFileSync(config, 'utf8');
  const credentials = { CORTEX_GATEWAY_SERVICE_SECRET: 'synthetic-test-default' };
  await run(['context', 'add', 'work', '--tenant', 'tnt_work', '--project', 'proj_work', '--repo', 'checkout with spaces']);
  assert.equal(readFileSync(config, 'utf8'), original);
  assert.equal(host.requests.length, 0);
  assert.ok(existsSync(join(dir, 'contexts', 'context-work.json')));
  assert.deepEqual(JSON.parse(await run(['context', 'current', '--json'])), { context: null });
  assert.equal(JSON.parse(await run(['context', 'current', '--json'], 0, { CONTINUITY_CONTEXT: 'work' })).tenantId, 'tnt_work');
  const doc = JSON.parse(await run(['--as', 'pi', '--context', 'work', 'doctor', '--json'], 0, { ...credentials, CONTINUITY_CONTEXT: 'missing' }));
  assert.deepEqual([doc.ready, doc.context, doc.tenant, doc.profile], [true, 'work', 'tnt_work', 'proj_work']);
  host.requests.length = 0;
  const board = JSON.parse(await run(['--as', 'pi', '--project', 'proj_override', 'task', 'board', '--json'], 0, { ...credentials, CONTINUITY_CONTEXT: 'work' }));
  assert.equal(board.tenant, 'tnt_work');
  assert.equal(board.profile, 'proj_override');
  assert.deepEqual(board.tasks.map(task => task.n), [1, 2]);
  assert.deepEqual(host.requests.map(({ path, scope, cursor }) => [path, scope, cursor]), [
    ['/health', null, null], ['/v1/tasks', 'profile:proj_override:shared', null], ['/v1/tasks', 'profile:proj_override:shared', 'page-two'],
  ]);
  host.corruptScope();
  assert.match(await run(['--as', 'pi', '--context', 'work', 'task', 'board', '--json'], 1, credentials), /differently scoped.*no partial board/);
  assert.match(await run(['task', 'spawn', '1'], 2), /Use the full Kontinuity CLI/);
});

test('context errors fail closed instead of reusing an endpoint, credential, or local default', async t => {
  const host = await fixture(t);
  const { run, home, dir, settings } = machine();
  assert.match(await run(['--context', 'missing', '--as', 'pi', 'doctor'], 5), /Unknown context/);
  assert.match(await run(['--as', 'pi', 'doctor'], 5), /Local is stopped/);
  assert.equal(existsSync(join(dir, 'cli-local')), false);
  const args = ['context', 'add', 'external', '--endpoint', host.endpoint, '--tenant', 'tnt_other', '--project', 'proj_other'];
  assert.match(await run(args, 2), /requires --secret-file/);
  const credential = join(home, 'fixture-secret');
  writeFileSync(credential, 'synthetic-pinned-context-credential', { mode: 0o600 });
  await run([...args, '--secret-file', credential]);
  await run(['--context', 'external', '--as', 'pi', 'doctor'], 0, { CORTEX_GATEWAY_SERVICE_SECRET: 'must-not-use-this-ambient-credential' });
  assert.equal(host.requests.at(-1).secret, 'synthetic-pinned-context-credential');
  assert.match(await run(['context', 'add', 'collision', '--tenant', 'tnt_other', '--project', 'proj_other'], 2), /distinct tenant IDs/);
  await run(['context', 'add', 'redirect', '--endpoint', host.endpoint + '/echo', '--secret-file', credential, '--tenant', 'tnt_redirect', '--project', 'proj_other']);
  assert.match(await run(['--context', 'redirect', '--as', 'pi', 'task', 'board'], 4), /Cortex unreachable/);
  assert.ok(!host.requests.some(request => request.path === '/redirected'));
  settings({ gatewayUrl: host.endpoint });
  const before = host.requests.length;
  assert.match(await run(['--context', 'external', '--as', 'pi', 'doctor'], 5, { KEON_MCP_BEARER_TOKEN: 'synthetic-test-enrollment' }), /cannot override Gateway enrollment/);
  assert.equal(host.requests.length, before);
});
