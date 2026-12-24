import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { gpuContract, gpuHome } from './gpu-contract/contract.mjs';
import { testTmpDir } from './support/tmp.ts';
import copied from './gpu-contract/copied.json' with { type: 'json' };

const cli = fileURLToPath(new URL('../dist/cli/continuity.js', import.meta.url));
gpuContract(cli, testTmpDir);

test('the GPU rules are the ones the full CLI and Deck use', () => {
  for (const [path, expected] of Object.entries(copied)) {
    const text = readFileSync(new URL(`../${path}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
    assert.equal(createHash('sha256').update(text).digest('hex'), expected, `${path} was changed here. Change it in keon-kontinuity and run scripts/sync-gpu-cli.mjs there.`);
  }
});

test('saving a GPU choice does not block first-run local memory', async () => {
  const home = testTmpDir('kontinuity-gpu-');
  const h = gpuHome(cli, home);
  assert.equal((await h.run(['gpu', 'off'])).code, 0);
  try {
    const init = await h.run(['init']);
    assert.equal(init.code, 0, init.stderr);
    assert.match(init.stdout, /Local memory running/);
  } finally {
    await h.run(['local', 'stop']); // Before the home is removed: Windows will not delete a database in use.
  }
});

test('gateway login has no device flow here, and refuses it before any request or write', async () => {
  const home = testTmpDir('kontinuity-gpu-');
  const h = gpuHome(cli, home);
  const r = await h.run(['gateway', 'login', '--device', '--tenant', 'tnt_test']);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /unknown option "--device"/);
  assert.equal(existsSync(join(home, '.config')), false);
});
