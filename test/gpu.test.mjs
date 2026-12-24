import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { testTmpDir } from './support/tmp.ts';

const cli = fileURLToPath(new URL('../dist/cli/continuity.js', import.meta.url));

test('gpu saves the shared choice without blocking first-run local memory', { skip: process.platform === 'win32' && 'uses a POSIX nvidia-smi stand-in' }, t => {
  const home = testTmpDir('kontinuity-gpu-');
  const bin = join(home, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'nvidia-smi'), '#!/bin/sh\necho "GPU-test-a, Test GPU A, 8192"\necho "GPU-test-b, Test GPU B, 4096"\n');
  chmodSync(join(bin, 'nvidia-smi'), 0o755);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(CORTEX_|KEON_MCP_|CONTINUITY_|KONTINUITY_)/i.test(key)));
  Object.assign(env, { HOME: home, USERPROFILE: home, XDG_STATE_HOME: home, PATH: bin + delimiter + env.PATH });
  const run = (args, expected = 0) => {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd: home, env, timeout: 20000, encoding: 'utf8' });
    assert.equal(result.status, expected, result.stderr || result.stdout);
    return result.stdout + result.stderr;
  };
  const file = join(home, '.config', 'continuity', 'gpu.json');
  for (const args of [['gpu', 'maybe'], ['gpu', 'off', '--device', '1'], ['status', '--device', '1'], ['gpu', 'on', '--device'], ['gpu', 'on', '--device', '99']]) run(args, 2);
  assert.match(run(['gpu']), /not chosen yet[\s\S]*This CLI runs no models/);
  assert.equal(existsSync(file), false, 'looking and failed choices write nothing');
  if (process.platform === 'linux' && process.arch === 'x64') {
    run(['gpu', 'on', '--device', '2']);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { enabled: true, devices: ['GPU-test-b'] });
  }
  assert.equal(JSON.parse(run(['gpu', 'off', '--json'])).enabled, false);
  t.after(() => run(['local', 'stop']));
  assert.match(run(['init']), /Local memory running/);
});
