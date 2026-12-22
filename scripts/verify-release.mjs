import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

const [archive, manifest] = process.argv.slice(2);
const npm = process.env.npm_execpath;
assert(archive && manifest && npm, 'Run npm run verify:release -- <tarball> <SHA256SUMS>.');

const tarball = resolve(archive);
const digest = createHash('sha256').update(readFileSync(tarball)).digest('hex');
assert.equal(readFileSync(manifest, 'utf8').trim(), `${digest}  ${basename(tarball)}`);

const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const scratch = mkdtempSync(join(tmpdir(), 'continuity-release-'));
const home = join(scratch, 'home');
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(KONTINUITY_|CONTINUITY_|CORTEX_|KEON_MCP_)/i.test(key) && !/^npm_config_allow_scripts$/i.test(key)));
Object.assign(env, {
  HOME: home, USERPROFILE: home, XDG_STATE_HOME: join(home, 'state'),
  XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'data'),
});

function verifyInstalledFiles(root) {
  const expected = new Set([
    'package.json', 'README.md', 'LICENSE', 'NOTICE', 'cortex-local/LICENSE-FSL-1.1-Apache-2.0',
    ...['edition', 'scope', 'server', 'store', 'text-match'].map(name => `dist/cortex-local/${name}.js`),
  ]);
  for (const directory of ['cli', 'core', 'shared', 'src']) {
    for (const file of readdirSync(new URL(`../${directory}/`, import.meta.url))) {
      if (file.endsWith('.ts') && !file.endsWith('.d.ts')) {
        expected.add(`dist/${directory}/${file.slice(0, -3)}.js`);
      }
    }
  }
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    assert(entry.isFile(), 'Only regular files are permitted in the package');
    const path = join(entry.parentPath, entry.name);
    const relative = path.slice(root.length + 1).replaceAll('\\', '/');
    assert(expected.delete(relative), `Unexpected package file: ${relative}`);
    const source = readFileSync(path, 'utf8');
    // Reject old scoring modules even when bundled into a different entry point.
    assert.doesNotMatch(source, /gravity-local(?:-params)?\/|computeGravity|gravityForShard|DEFAULT_GRAVITY_PARAMS|decay_reinforcement/i, relative);
    assert.doesNotMatch(source, /github\.com\/Keon-Systems\/(?!keon-kontinuity-cli\b)/i, relative);
    if (relative.startsWith('dist/cortex-local/')) {
      // Only the existing response fields are allowed. Local search has its own contract.
      const implementation = source.replace(/gravity_(?:score:\s*0\b|version:|function_hash:|as_of:)/g, '');
      assert.doesNotMatch(implementation, /gravity|decay_reinforcement/i, relative);
    }
  }
  assert.deepEqual([...expected], [], 'Required package files missing');
  const metadata = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.equal(metadata.license, 'SEE LICENSE IN NOTICE');
  assert.deepEqual(metadata.dependencies ?? {}, {});
}

function run(args) {
  const result = spawnSync(process.execPath, [npm, ...args], { cwd: scratch, env, encoding: 'utf8', timeout: 60000 });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout.trim();
}

try {
  mkdirSync(home);
  writeFileSync(join(scratch, 'package.json'), JSON.stringify({
    private: true,
    scripts: {
      'version:primary': 'kontinuity --version',
      'version:alias': 'continuity --version',
      'demo:installed': 'kontinuity demo --json',
      'profiles:installed': 'kontinuity profiles list --json',
      'context:add': 'kontinuity context add release-test --tenant tnt_release --project proj_release',
      'context:current': 'kontinuity --context release-test context current --json',
      'local:init': 'kontinuity init local',
      'local:status': 'kontinuity local status --json',
      'local:doctor': 'kontinuity --as codex --project proj_test doctor --json',
      'local:board': 'kontinuity --as codex --project proj_test task board --json',
      'local:write': 'kontinuity --as codex --project proj_test remember "Run the checkout tests before release." --user-confirmed',
      'local:read': 'kontinuity --as claude --project proj_test recall checkout',
      'local:start': 'kontinuity local start',
      'local:stop': 'kontinuity local stop',
    },
  }));
  run(['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--no-package-lock', tarball]);
  verifyInstalledFiles(join(scratch, 'node_modules', '@keon-systems', 'kontinuity-cli'));
  for (const command of ['version:primary', 'version:alias']) {
    const output = run(['run', '--silent', command]);
    assert.equal(output.split(/\s+/).at(-1), version);
  }
  const profiles = JSON.parse(run(['run', '--silent', 'profiles:installed']));
  const alias = profiles.aliases.find(({ canonical }) => canonical === 'proj_kontinuity');
  assert.deepEqual(alias?.legacy, ['proj_continuity']);
  assert.equal(alias?.writesTo, 'proj_continuity');
  run(['run', '--silent', 'context:add']);
  assert.equal(JSON.parse(run(['run', '--silent', 'context:current'])).tenantId, 'tnt_release');
  const demo = JSON.parse(run(['run', '--silent', 'demo:installed']));
  assert.equal(demo.synthetic, true);
  assert.deepEqual(demo.steps.map((step) => step.action), ['stage', 'private_read', 'confirm_share', 'shared_read']);
  try {
    run(['run', '--silent', 'local:init']);
    assert.equal(JSON.parse(run(['run', '--silent', 'local:status'])).running, true);
    assert.equal(JSON.parse(run(['run', '--silent', 'local:doctor'])).ready, true);
    assert.deepEqual(JSON.parse(run(['run', '--silent', 'local:board'])).tasks, []);
    run(['run', '--silent', 'local:write']);
    run(['run', '--silent', 'local:stop']);
    run(['run', '--silent', 'local:start']);
    assert.match(run(['run', '--silent', 'local:read']), /Run the checkout tests before release/);
  } finally {
    run(['run', '--silent', 'local:stop']);
  }
  console.log(`Verified ${basename(tarball)} (${digest}) on ${process.platform} ${process.version}.`);
} finally {
  if (dirname(resolve(scratch)) === resolve(tmpdir())) rmSync(scratch, { recursive: true, force: true });
}
