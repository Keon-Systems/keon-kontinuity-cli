/**
 * What `kontinuity gpu` must do in both CLIs: arguments, exit codes, messages, JSON and the file
 * it saves. Runs the real CLI in its own process with an empty home and stand-in hardware tools.
 * Shared: edit it in keon-kontinuity (docs/gpu.md, "Two repositories").
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import cases from "./cases.json" with { type: "json" };

const preload = new URL("./fake-tools.mjs", import.meta.url).href;
const supported = ["win32", "linux"].includes(process.platform) && process.arch === "x64";

/** An empty home, and a way to run the CLI in it. The real home is never in the environment. */
export function gpuHome(t, cli) {
  const home = mkdtempSync(join(tmpdir(), "kontinuity-gpu-"));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const file = join(home, ".config", "continuity", "gpu.json");
  const base = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(CORTEX_|KEON_|CONTINUITY_|KONTINUITY_|NODE_TEST|XDG_)/i.test(key)));
  const run = (args, { tools = "two", env = {} } = {}) => new Promise(resolve => {
    execFile(process.execPath, ["--import", preload, cli, ...args], {
      cwd: home, encoding: "utf8", timeout: 60_000, windowsHide: true,
      env: { ...base, HOME: home, USERPROFILE: home, XDG_STATE_HOME: join(home, "state"), CONTINUITY_LOCAL_STATUS: "0", KONTINUITY_TEST_TOOLS: JSON.stringify(cases.hardware[tools]), ...env },
    }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
  });
  const write = text => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };
  return { home, file, run, write, read: () => existsSync(file) ? readFileSync(file, "utf8") : null };
}

export function gpuContract(cli) {
  for (const c of cases.cases) {
    // CUDA exists only on 64-bit Windows and Linux PCs. Elsewhere the same hardware is refused.
    test(`gpu contract: ${c.name}`, { concurrency: true, skip: !supported && "no usable backend on this system" }, async t => {
      const h = gpuHome(t, cli);
      if (c.raw) h.write(c.raw);
      if (c.saved) h.write(JSON.stringify(c.saved));
      for (const s of c.steps) {
        const label = `${JSON.stringify(s.args)} on ${s.tools ?? "two"}`;
        const before = h.read();
        const r = await h.run(s.args, s);
        assert.equal(r.code, s.code, `${label}\n${r.stdout}${r.stderr}`);
        for (const pattern of s.out ?? []) assert.match(r.stdout, new RegExp(pattern), label);
        for (const pattern of s.not ?? []) assert.doesNotMatch(r.stdout, new RegExp(pattern), label);
        for (const pattern of s.err ?? []) assert.match(r.stderr, new RegExp(pattern), label);
        if (s.json) assert.partialDeepStrictEqual(JSON.parse(r.stdout), s.json, label);
        if (s.json?.missing) assert.deepEqual(JSON.parse(r.stdout).missing, s.json.missing, label);
        if (s.code !== 0) {
          assert.equal(r.stdout, "", `${label}: errors stay off stdout`);
          assert.equal(h.read(), before, `${label}: a refused command writes nothing`);
        }
        if (s.saved !== undefined) assert.deepEqual(h.read() === null ? null : JSON.parse(h.read()), s.saved, label);
        assert.equal(existsSync(join(dirname(h.file), "config.json")), false, `${label}: the choice is not a connection`);
      }
    });
  }
}
