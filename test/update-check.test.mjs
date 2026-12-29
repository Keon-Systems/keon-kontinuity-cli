import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DIST_TAGS_URL,
  UPDATE_CHECK_INTERVAL_MS,
  UPDATE_CHECK_TIMEOUT_MS,
  UPDATE_COMMAND,
  fetchLatestDistTag,
  isNewerVersion,
  maybeNotifyUpdate,
  readUpdateCheckState,
  refreshUpdateState,
  shouldSkipUpdateCheck,
  updateNoticeLine,
} from '../dist/src/update-check.js';
import { testTmpDir } from './support/tmp.ts';

const cli = fileURLToPath(new URL('../dist/cli/continuity.js', import.meta.url));
const installed = JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).version;

function ttyEnv(extra = {}) {
  return {
    ...extra,
  };
}

function statePath() {
  const home = testTmpDir('kontinuity-update-');
  const dir = join(home, '.config', 'continuity');
  mkdirSync(dir, { recursive: true });
  return { home, path: join(dir, 'update-check.json') };
}

test('version comparison treats only a strictly newer release as an update', () => {
  assert.equal(isNewerVersion('0.4.2', '0.4.1'), true);
  assert.equal(isNewerVersion('0.5.0', '0.4.1'), true);
  assert.equal(isNewerVersion('1.0.0', '0.4.1'), true);
  assert.equal(isNewerVersion('0.4.1', '0.4.1'), false);
  assert.equal(isNewerVersion('0.4.0', '0.4.1'), false);
  assert.equal(isNewerVersion('0.4.1', '0.5.0'), false);
  assert.equal(isNewerVersion('0.4.1', '0.4.1-beta.1'), true);
  assert.equal(isNewerVersion('0.4.1-beta.2', '0.4.1-beta.1'), true);
  assert.equal(isNewerVersion('0.4.1-beta.1', '0.4.1'), false);
  assert.equal(isNewerVersion('not-a-version', '0.4.1'), false);
  assert.equal(isNewerVersion('0.4.2', 'nope'), false);
});

test('every skip condition suppresses the notice and the registry check', () => {
  const cases = [
    { name: 'stdout is not a TTY', opts: { stdoutIsTTY: false, stderrIsTTY: true, env: ttyEnv() } },
    { name: 'stderr is not a TTY', opts: { stdoutIsTTY: true, stderrIsTTY: false, env: ttyEnv() } },
    { name: 'CI is set', opts: { stdoutIsTTY: true, stderrIsTTY: true, env: ttyEnv({ CI: 'true' }) } },
    { name: '--json is used', opts: { stdoutIsTTY: true, stderrIsTTY: true, json: true, env: ttyEnv() } },
    { name: 'CONTINUITY_NO_UPDATE_CHECK=1', opts: { stdoutIsTTY: true, stderrIsTTY: true, env: ttyEnv({ CONTINUITY_NO_UPDATE_CHECK: '1' }) } },
    { name: 'NO_UPDATE_NOTIFIER is set', opts: { stdoutIsTTY: true, stderrIsTTY: true, env: ttyEnv({ NO_UPDATE_NOTIFIER: '1' }) } },
  ];
  for (const { name, opts } of cases) {
    assert.equal(shouldSkipUpdateCheck(opts), true, name);
    const { path } = statePath();
    let scheduled = 0;
    const notices = [];
    maybeNotifyUpdate({
      ...opts,
      statePath: path,
      installedVersion: '0.4.1',
      now: Date.now(),
      scheduleRefresh: () => { scheduled += 1; },
      writeNotice: (line) => notices.push(line),
    });
    assert.equal(scheduled, 0, name);
    assert.deepEqual(notices, [], name);
    assert.equal(existsSync(path), false, name);
  }
  assert.equal(shouldSkipUpdateCheck({ stdoutIsTTY: true, stderrIsTTY: true, env: ttyEnv() }), false);
});

test('the registry is consulted at most once every 24 hours', async () => {
  const { path } = statePath();
  const notices = [];
  let fetches = 0;
  const fetchLatest = async () => {
    fetches += 1;
    return '0.9.0';
  };
  const start = 1_700_000_000_000;
  writeFileSync(path, JSON.stringify({ lastCheckMs: start, latest: '0.4.1' }));

  maybeNotifyUpdate({
    stdoutIsTTY: true,
    stderrIsTTY: true,
    env: {},
    statePath: path,
    installedVersion: '0.4.1',
    now: start + UPDATE_CHECK_INTERVAL_MS - 1,
    scheduleRefresh: () => { fetches += 1; },
    writeNotice: (line) => notices.push(line),
  });
  assert.equal(fetches, 0);
  assert.deepEqual(notices, []);

  let scheduled = 0;
  maybeNotifyUpdate({
    stdoutIsTTY: true,
    stderrIsTTY: true,
    env: {},
    statePath: path,
    installedVersion: '0.4.1',
    now: start + UPDATE_CHECK_INTERVAL_MS,
    scheduleRefresh: () => { scheduled += 1; },
    writeNotice: (line) => notices.push(line),
  });
  assert.equal(scheduled, 1);
  assert.equal(readUpdateCheckState(path).lastCheckMs, start + UPDATE_CHECK_INTERVAL_MS);

  await refreshUpdateState({ statePath: path, now: start + UPDATE_CHECK_INTERVAL_MS, fetchLatest });
  assert.equal(fetches, 1);
  assert.equal(readUpdateCheckState(path).latest, '0.9.0');

  maybeNotifyUpdate({
    stdoutIsTTY: true,
    stderrIsTTY: true,
    env: {},
    statePath: path,
    installedVersion: '0.4.1',
    now: start + UPDATE_CHECK_INTERVAL_MS + 10,
    scheduleRefresh: () => { scheduled += 1; },
    writeNotice: (line) => notices.push(line),
  });
  assert.equal(scheduled, 1);
  assert.deepEqual(notices, [updateNoticeLine('0.4.1', '0.9.0')]);
  assert.match(notices[0], /0\.4\.1/);
  assert.match(notices[0], /0\.9\.0/);
  assert.match(notices[0], new RegExp(UPDATE_COMMAND.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(notices[0].includes('\n'), false);
});

test('network failure, timeout, and a bad response stay silent', async () => {
  const failures = [
    async () => { throw new Error('offline'); },
    async () => undefined,
    async () => { throw Object.assign(new Error('aborted'), { name: 'TimeoutError' }); },
  ];
  for (const fetchLatest of failures) {
    const { path } = statePath();
    writeFileSync(path, JSON.stringify({ lastCheckMs: 1, latest: '0.4.1' }));
    await refreshUpdateState({ statePath: path, now: 2, fetchLatest });
    const notices = [];
    maybeNotifyUpdate({
      stdoutIsTTY: true,
      stderrIsTTY: true,
      env: {},
      statePath: path,
      installedVersion: '0.4.1',
      now: 2,
      scheduleRefresh: () => { throw new Error('refresh should be throttled'); },
      writeNotice: (line) => notices.push(line),
    });
    assert.deepEqual(notices, []);
    assert.equal(readUpdateCheckState(path).latest, '0.4.1');
  }

  const server = createServer((req, res) => {
    if (req.url === '/hang') return;
    if (req.url === '/bad-json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('not-json');
      return;
    }
    if (req.url === '/missing') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"next":"9.9.9"}');
      return;
    }
    res.writeHead(500);
    res.end('nope');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const hangStarted = Date.now();
    await assert.rejects(() => fetchLatestDistTag(AbortSignal.timeout(UPDATE_CHECK_TIMEOUT_MS), `http://127.0.0.1:${port}/hang`));
    assert.ok(Date.now() - hangStarted < UPDATE_CHECK_TIMEOUT_MS + 750);
    assert.equal(await fetchLatestDistTag(AbortSignal.timeout(UPDATE_CHECK_TIMEOUT_MS), `http://127.0.0.1:${port}/bad-json`), undefined);
    assert.equal(await fetchLatestDistTag(AbortSignal.timeout(UPDATE_CHECK_TIMEOUT_MS), `http://127.0.0.1:${port}/missing`), undefined);
    assert.equal(await fetchLatestDistTag(AbortSignal.timeout(UPDATE_CHECK_TIMEOUT_MS), `http://127.0.0.1:${port}/error`), undefined);
    assert.equal(DIST_TAGS_URL.includes('/dist-tags'), true);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test('the CLI skips the update check when stdio is not a TTY, in CI, with --json, or with the opt-out env vars', () => {
  const cases = [
    { args: ['--help'], env: {} },
    { args: ['--json', 'demo'], env: {} },
    { args: ['--help'], env: { CI: 'true' } },
    { args: ['--help'], env: { CONTINUITY_NO_UPDATE_CHECK: '1' } },
    { args: ['--help'], env: { NO_UPDATE_NOTIFIER: '1' } },
  ];
  for (const { args, env } of cases) {
    const home = testTmpDir('kontinuity-update-cli-');
    const result = spawnSync(process.execPath, [cli, ...args], {
      encoding: 'utf8',
      env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(CI|CONTINUITY_|NO_UPDATE_NOTIFIER|CORTEX_|KEON_MCP_)/i.test(key))),
        HOME: home,
        USERPROFILE: home,
        ...env,
      },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /is available\. Update with:/);
    assert.equal(existsSync(join(home, '.config', 'continuity', 'update-check.json')), false);
  }
  assert.equal(installed.length > 0, true);
});
