import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { testTmpDir } from './support/tmp.ts';

const cli = fileURLToPath(new URL('../dist/cli/continuity.js', import.meta.url));

function machine(t) {
  const cwd = testTmpDir('kontinuity-local-');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(CORTEX_|KEON_MCP_|CONTINUITY_|KONTINUITY_)/i.test(key)));
  Object.assign(env, { HOME: cwd, USERPROFILE: cwd, XDG_STATE_HOME: cwd });
  const run = (args, expected = 0) => {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd, env, timeout: 20000, encoding: 'utf8' });
    assert.equal(result.status, expected, result.error?.message || result.stderr || result.stdout);
    return result.stdout;
  };
  t.after(() => run(['local', 'stop']));
  return { run, env, config: join(cwd, '.config', 'continuity') };
}

test('the printed first handoff works across processes and survives a local restart', t => {
  const { run, config } = machine(t);
  const guide = 'https://kontinuity.net/docs/quickstart/#local';
  const demo = run(['demo']);
  assert.ok(demo.includes('kontinuity init') && demo.includes(guide));
  assert.deepEqual(Object.keys(JSON.parse(run(['demo', '--json']))).sort(), ['decision', 'steps', 'synthetic']);
  assert.equal(existsSync(config), false);

  const init = run(['init']);
  assert.ok(init.includes('fresh terminal') && init.includes(guide));
  const commands = init.split(/\r?\n/).map(line => line.trim()).filter(line => line.startsWith('kontinuity '));
  const sentence = '[decision] Run the checkout tests before release.';
  assert.deepEqual(commands, [
    `kontinuity --as codex --project proj_first remember "${sentence}" --user-confirmed`,
    'kontinuity --as claude --project proj_first recall checkout',
  ]);
  // Parse only the fixed examples above. Never hand CLI output to a shell.
  const [writer, reader] = commands.map(command =>
    Array.from(command.matchAll(/"([^"]+)"|(\S+)/g), match => match[1] ?? match[2]).slice(1));
  run(writer.slice(0, -1), 3);
  assert.doesNotMatch(run(reader), /Run the checkout tests/);
  const saved = run(writer);
  const id = saved.match(/remembered · shared (\S+)/)?.[1];
  assert.ok(id && saved.includes(sentence));
  const check = () => {
    const read = run(reader);
    assert.ok(read.includes(sentence));
    assert.equal(read.match(/\bid=(\S+)/)?.[1], id);
  };
  check();
  run(['local', 'stop']);
  check();
  assert.deepEqual(Object.keys(JSON.parse(run(['init', '--json']))).sort(), ['dbPath', 'running', 'url']);
});

test('clean machine starts persistent private SQLite, with isolated projects and a reversible stop', t => {
  const { run, config } = machine(t);
  const status = () => JSON.parse(run(['local', 'status', '--json']));
  assert.equal(status().running, false);
  assert.equal(existsSync(config), false);
  run(['--as', 'codex', '--project', 'proj_first', 'remember', 'Run the checkout tests before release.', '--user-confirmed']);
  const first = status();
  assert.ok(first.running);
  assert.match(first.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.deepEqual(Object.keys(first).sort(), ['dbPath', 'running', 'url']);
  assert.equal(existsSync(join(config, 'config.json')), false);
  assert.ok(statSync(first.dbPath).size > 0);
  if (process.platform !== 'win32') assert.equal(statSync(join(config, 'cli-local')).mode & 0o077, 0);
  assert.equal(JSON.parse(run(['init', 'local', '--json'])).url, first.url);
  run(['local', 'stop']);
  assert.equal(status().running, false);
  assert.match(run(['init']), /Local memory running/);
  const read = project => run(['--as', 'claude', '--project', project, 'recall', 'checkout']);
  assert.match(read('proj_first'), /Run the checkout tests/);
  assert.doesNotMatch(read('proj_other'), /Run the checkout tests/);
});

test('existing connections and partial settings never initialize a managed store', t => {
  const { run, env, config } = machine(t);
  const local = join(config, 'cli-local');
  run(['init', '--endpoint', 'https://example.invalid/mcp'], 2);
  assert.equal(existsSync(local), false);
  env.KEON_MCP_TENANT_ID = 'example';
  run(['--as', 'codex', 'status'], 5);
  delete env.KEON_MCP_TENANT_ID;
  env.CORTEX_GATEWAY_SERVICE_SECRET = 'explicit-test-secret';
  run(['init'], 5);
  delete env.CORTEX_GATEWAY_SERVICE_SECRET;
  mkdirSync(config, { recursive: true });
  const settings = join(config, 'config.json');
  for (const raw of ['{}', '{', '{"gatewayUrl":"https://example.invalid/mcp"}', '{"cortexUrl":"http://127.0.0.1:1","tenantId":"tnt_existing"}']) {
    writeFileSync(settings, raw);
    run(['init', 'local'], 5);
    run(['--as', 'codex', 'status'], 5);
    assert.equal(readFileSync(settings, 'utf8'), raw);
    assert.equal(existsSync(local), false);
  }
});
