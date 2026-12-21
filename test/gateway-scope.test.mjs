import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';

let requests = 0;
const server = createServer((_req, res) => { requests++; res.writeHead(500).end(); });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
after(() => server.close());
const endpoint = `http://127.0.0.1:${server.address().port}/mcp`;
const runtimeUrl = new URL('../core/runtime.ts', import.meta.url).href;
const cliPath = fileURLToPath(new URL('../dist/cli/continuity.js', import.meta.url));

async function run({ requested, configured = 'proj_alpha', auth = 'api-key', cwdName = 'beta', gatewayUrl = endpoint, stateKey = false, tenant = "tnt_test", cli } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'gateway-scope-'));
  try {
    const cwd = join(root, cwdName);
    const config = join(root, '.config', 'continuity');
    const stateDir = join(root, 'state', 'continuity', 'tnt_test');
    mkdirSync(cwd, { recursive: true });
    mkdirSync(config, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    const sentinel = join(stateDir, `${configured || 'proj_alpha'}.json`);
    const content = '{"version":1,"pending":[],"shared":[],"sentinel":"unchanged"}';
    writeFileSync(sentinel, content);
    writeFileSync(join(config, 'config.json'), JSON.stringify({ gatewayUrl, gatewayProfileId: configured, tenantId: 'tnt_test' }));
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(KEON_MCP_|CONTINUITY_|CORTEX_)/i.test(key)));
    Object.assign(env, { HOME: root, USERPROFILE: root, XDG_STATE_HOME: join(root, 'state') });
    if (auth === 'api-key') Object.assign(env, { KEON_MCP_API_KEY: 'fixture', KEON_MCP_TENANT_ID: tenant, KEON_MCP_ACTOR_ID: 'agent_test' });
    else env.KEON_MCP_BEARER_TOKEN = 'fixture';
    const script = `import {createRuntime} from ${JSON.stringify(runtimeUrl)};
      try { const r = await createRuntime(${JSON.stringify({ cwd, profileId: requested })});
        console.log(JSON.stringify(${stateKey} ? r.cfg.tenantId : {profileId:r.profileId,label:r.projectLabel,source:r.profileSource}));
      } catch(e) { console.log(JSON.stringify({error:e.name,message:e.message})); }`;
    const result = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, cli ? [cliPath, ...cli] : ['--input-type=module', '-e', script], { env, cwd });
      let stdout = '', stderr = '';
      child.stdout.on('data', chunk => stdout += chunk);
      child.stderr.on('data', chunk => stderr += chunk);
      child.on('error', reject);
      child.on('close', code => resolve({ code, stdout, stderr }));
    });
    assert.equal(readFileSync(sentinel, 'utf8'), content);
    assert.equal(existsSync(join(stateDir, 'proj_beta.json')), false);
    assert.equal(existsSync(join(stateDir, 'proj_kontinuity.json')), false);
    if (cli) return result;
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test('Gateway rejects an incompatible explicit project before requests or state changes', async () => {
  for (const auth of ['api-key', 'bearer']) {
    const before = requests;
    const result = await run({ requested: 'proj_beta', auth });
    assert.equal(result.error, 'GatewayProfileError');
    assert.match(result.message, /proj_beta.*proj_alpha.*Nothing was sent/);
    assert.equal(requests, before);
  }
});

test('ordinary and explicit Gateway commands reject the mismatch before any operation', async () => {
  const before = requests;
  for (const args of [
    ['--as', 'codex', 'briefing'],
    ['--as', 'codex', 'remember', 'Synthetic note', '--user-confirmed'],
    ['--as', 'codex', 'outbox', 'flush'],
    ['gateway', 'recall', 'Synthetic note'],
  ]) {
    const result = await run({ cli: ['--project', 'proj_beta', ...args] });
    assert.equal(result.code, 5, result.stderr);
    assert.match(result.stderr, /proj_beta.*proj_alpha.*Nothing was sent/);
  }
  assert.equal(requests, before);
});

test('matching projects and aliases remain usable', async () => {
  assert.deepEqual(await run({ requested: 'proj_alpha' }), { profileId: 'proj_alpha', label: 'proj_alpha', source: 'explicit' });
  assert.deepEqual(await run({ requested: 'actor_me', configured: 'proj_me' }), { profileId: 'proj_me', label: 'actor_me', source: 'explicit' });
});

test('both Kontinuity names retain the existing Gateway scope for API keys and bearer credentials', async () => {
  const before = requests;
  for (const auth of ['api-key', 'bearer']) {
    for (const requested of ['proj_continuity', 'proj_kontinuity']) {
      assert.deepEqual(await run({ requested, configured: 'proj_continuity', auth }), {
        profileId: 'proj_continuity', label: 'proj_kontinuity', source: 'explicit',
      });
    }
  }
  assert.deepEqual(await run({ configured: 'proj_continuity' }), {
    profileId: 'proj_continuity', label: 'proj_kontinuity', source: 'gateway',
  });
  assert.equal(requests, before);
});

test('inferred project describes the effective Gateway profile', async () => {
  assert.deepEqual(await run(), { profileId: 'proj_alpha', label: 'proj_alpha', source: 'gateway' });
  assert.deepEqual(await run({ cwdName: 'alpha' }), { profileId: 'proj_alpha', label: 'proj_alpha', source: 'gateway' });
  const inferred = await run({ configured: '', auth: 'bearer' });
  assert.match(inferred.profileId, /^proj_beta_[a-f0-9]{40}$/);
  assert.equal(inferred.source, 'cwd');
});

test('ready performs only a bounded scoped search and never prints returned records or refusal details', async t => {
  const calls = [];
  let response;
  const probe = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { id, method, params } = JSON.parse(body);
    if (method === 'notifications/initialized') return res.writeHead(202).end();
    let result;
    if (method === 'initialize') result = { protocolVersion: '2025-11-25' };
    else {
      calls.push({ method, params });
      result = { structuredContent: { correlation_id: 'test', tool: params.name, ok: true,
        decision: { status: 'approved' }, receipts: { request: 'test' }, ...response } };
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  t.after(() => probe.close());
  const gatewayUrl = `http://127.0.0.1:${probe.address().port}/mcp`;
  const ready = project => run({ gatewayUrl, cli: ['--json', '--project', project, 'gateway', 'ready'] });
  const mismatch = await ready('proj_beta');
  assert.equal(mismatch.code, 5);
  assert.equal(JSON.parse(mismatch.stdout).code, 'profile');
  assert.equal(calls.length, 0);

  const secret = 'private-test-record';
  for (const [envelope, exit, code] of [
    [{ result: { shards: [] } }, 0, 'read_ready'],
    [{ result: { shards: [{ content: secret }] } }, 0, 'read_ready'],
    [{ ok: false, error: { code: 'MCP_PROFILE_DENIED', message: secret, http_status: 403 } }, 1, 'refused'],
    [{ ok: false, error: { code: 'CORTEX_SEARCH_FAILED', message: secret, http_status: 503 } }, 1, 'unavailable'],
    [{ result: { content: secret } }, 1, 'response'],
    [{ decision: {}, result: { shards: [] } }, 1, 'response'],
  ]) {
    response = envelope;
    const r = await ready('proj_alpha');
    assert.equal(r.code, exit, r.stderr);
    const json = JSON.parse(r.stdout);
    assert.equal(json.ready, exit === 0);
    assert.equal(json.code, code);
    assert.equal(json.profile_id, 'proj_alpha');
    assert.ok(!(r.stdout + r.stderr).includes(secret));
    assert.equal(calls.length, 1);
    const { method, params } = calls.pop();
    assert.equal(method, 'tools/call');
    assert.equal(params.name, 'keon.cortex.memory.search.v1');
    assert.equal(params.profile_id, 'proj_alpha');
    assert.deepEqual(params.arguments, { query: 'kontinuity gateway readiness', limit: 1 });
  }
});

test('login records no verified timestamp when tools list succeeds but the scoped read fails', async () => {
  const { loginGateway } = await import('../dist/core/gateway-enrollment.js');
  const root = mkdtempSync(join(tmpdir(), 'gateway-login-'));
  try {
    const credentialPath = join(root, 'credential.json');
    const login = await loginGateway({
      endpoint, authKind: 'api-key', apiKey: 'fixture', actorId: 'agent_test',
      tenantId: 'tnt_test', profileId: 'proj_alpha',
    }, {
      env: {}, configPath: join(root, 'config.json'), credentialPath,
      client: () => ({ listTools: async () => [], search: async () => { throw new Error('private detail'); } }),
    });
    assert.equal(login.verified, false);
    assert.equal(JSON.parse(readFileSync(credentialPath, 'utf8')).verifiedAt, undefined);
    assert.match(login.verificationNote, /gateway ready/);
    assert.doesNotMatch(login.verificationNote, /private detail/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('local Gateway state is scoped to tenant, identity and endpoint', async () => {
  const first = await run({stateKey:true, auth:'api-key'});
  assert.match(first, /^gw_key_[a-f0-9]{40}$/);
  assert.equal(first, await run({stateKey:true, auth:'api-key'}));
  assert.notEqual(first, await run({stateKey:true, auth:'api-key', tenant:'tnt_second'}));
  assert.notEqual(first, await run({stateKey:true, auth:'bearer'}));
  assert.notEqual(first, await run({stateKey:true, auth:'api-key', gatewayUrl:'https://example.org/mcp'}));
});
