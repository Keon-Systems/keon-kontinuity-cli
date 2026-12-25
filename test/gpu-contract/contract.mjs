/**
 * What `kontinuity gpu` must do in both CLIs: arguments, exit codes, messages, JSON and the file
 * it saves. Runs the real CLI in its own process with an empty home and stand-in hardware tools.
 * Shared: edit it in keon-kontinuity (docs/gpu.md, "Two repositories").
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import cases from "./cases.json" with { type: "json" };

const preload = new URL("./fake-tools.mjs", import.meta.url).href;
const supported = ["win32", "linux"].includes(process.platform) && process.arch === "x64";

/** Runs the CLI in `home`, an empty test directory. The real home is never in the environment. */
export function gpuHome(cli, home) {
  const file = join(home, ".config", "continuity", "gpu.json");
  const base = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(CORTEX_|KEON_|CONTINUITY_|KONTINUITY_|NODE_TEST|XDG_)/i.test(key)));
  const probes = join(home, "probes.log");
  const run = (args, { tools = "two", env = {} } = {}) => new Promise(resolve => {
    rmSync(probes, { force: true });
    execFile(process.execPath, ["--import", preload, cli, ...args], {
      cwd: home, encoding: "utf8", timeout: 60_000, windowsHide: true,
      env: { ...base, HOME: home, USERPROFILE: home, XDG_STATE_HOME: join(home, "state"), CONTINUITY_LOCAL_STATUS: "0", KONTINUITY_TEST_TOOLS: JSON.stringify(cases.hardware[tools]), KONTINUITY_TEST_PROBES: probes, ...env },
    }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
  });
  const write = text => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };
  const read = () => existsSync(file) ? readFileSync(file, "utf8") : null;
  /** Starts a command and returns once it is waiting for the hardware tools. Call the result to let it finish. */
  const start = async (key, args) => {
    const gate = join(home, ".config", `${key}.go`), log = join(home, ".config", `${key}.log`);
    mkdirSync(dirname(gate), { recursive: true });
    const done = run(args, { env: { KONTINUITY_TEST_HOLD: gate, KONTINUITY_TEST_PROBES: log } });
    for (let i = 0; !existsSync(log); i++) {
      assert.ok(i < 1500, `${key} never looked at the hardware`);
      await new Promise(r => setTimeout(r, 20));
    }
    return () => { writeFileSync(gate, ""); return done; };
  };
  return {
    file, run, start, write, read,
    /** The choice without its request number, which only orders saves. */
    choice() { if (read() === null) return null; const { request, ...choice } = JSON.parse(read()); return choice; },
    /** How often the last command looked at the hardware. */
    probes: () => existsSync(probes) ? readFileSync(probes, "utf8").trim().split("\n").length : 0,
  };
}

/** `tempDir` is the repository's own cleanup helper, called with a name prefix. */
export function gpuContract(cli, tempDir) {
  for (const c of cases.cases) {
    // CUDA exists only on 64-bit Windows and Linux PCs. Elsewhere the same hardware is refused.
    test(`gpu contract: ${c.name}`, { concurrency: true, skip: !supported && "no usable backend on this system" }, async () => {
      const h = gpuHome(cli, tempDir("kontinuity-gpu-"));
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
        if (s.code === 0) assert.equal(h.probes() > 0, s.args[1] !== "off", `${label}: looked at the hardware ${h.probes()} times`);
        if (s.code !== 0) {
          assert.equal(r.stdout, "", `${label}: errors stay off stdout`);
          assert.equal(h.read(), before, `${label}: a refused command writes nothing`);
        }
        if (s.saved !== undefined) assert.deepEqual(h.choice(), s.saved, label);
        if (s.savedRaw) assert.equal(h.read(), s.savedRaw, label);
        assert.equal(existsSync(join(dirname(h.file), "config.json")), false, `${label}: the choice is not a connection`);
      }
    });
  }

  const ordered = (name, body) => test(`gpu contract: ${name}`, { skip: !supported && "no usable backend on this system" }, async () => {
    const h = gpuHome(cli, tempDir("kontinuity-gpu-"));
    await body(h, h.start);
  });

  ordered("a newer request wins even when the older one finishes first", async (h, start) => {
    const older = await start("older", ["gpu", "on", "--device", "1"]);
    const newer = await start("newer", ["gpu", "on", "--device", "2"]);
    assert.equal((await older()).code, 0);
    assert.deepEqual(h.choice().devices, ["GPU-A"]);
    const r = await newer();
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(h.choice().devices, ["GPU-B"]);
  });

  ordered("an older request that finishes last is refused and says a newer one was kept", async (h, start) => {
    const older = await start("older", ["gpu", "on", "--device", "1"]);
    const newer = await start("newer", ["gpu", "on", "--device", "2"]);
    assert.equal((await newer()).code, 0);
    const kept = h.read();
    const r = await older();
    assert.equal(r.code, 1);
    assert.match(r.stderr, /newer GPU choice .* was kept/i);
    assert.deepEqual([r.stdout, h.read()], ["", kept]);
  });

  ordered("off beats an on that was asked for earlier, and an on asked for later beats off", async (h, start) => {
    const older = await start("older", ["gpu", "on", "--device", "1"]);
    assert.equal((await h.run(["gpu", "off"])).code, 0);
    const newer = await start("newer", ["gpu", "on", "--device", "2"]);
    assert.equal((await older()).code, 1);
    assert.equal(h.choice().enabled, false);
    assert.equal((await newer()).code, 0);
    assert.deepEqual([h.choice().enabled, h.choice().devices], [true, ["GPU-B"]]);
  });

  ordered("resuming uses the selection saved last, not the one from when it was asked", async (h, start) => {
    assert.equal((await h.run(["gpu", "on", "--device", "1"])).code, 0);
    const select = await start("select", ["gpu", "on", "--device", "2"]);
    const resume = await start("resume", ["gpu", "on"]);
    assert.equal((await select()).code, 0);
    assert.equal((await resume()).code, 0);
    assert.deepEqual(h.choice().devices, ["GPU-B"]);
  });

  for (const [name, lose] of [["missing", file => rmSync(file)], ["damaged", file => writeFileSync(file, "{")]]) {
    for (const count of [1, 2]) {
      ordered(`${count} pending on, ${name} request counter, then off: off stays`, async (h, start) => {
        const pending = [];
        for (let i = 1; i <= count; i++) pending.push(await start(`on${i}`, ["gpu", "on", "--device", String(i)]));
        lose(`${h.file}.requests`);
        assert.equal((await h.run(["gpu", "off"])).code, 0);
        const kept = h.read();
        for (const finish of pending.reverse()) {
          const r = await finish();
          assert.equal(r.code, 1);
          assert.match(r.stderr, /was lost .* not saved/);
          assert.deepEqual([r.stdout, h.read()], ["", kept]);
        }
        assert.equal((await h.run(["gpu", "on"])).code, 0);
        assert.equal(h.choice().enabled, true);
      });
    }
  }

  ordered("a hand edit with no request number is kept, and is not called newer", async (h, start) => {
    const on = await start("on", ["gpu", "on", "--device", "1"]);
    h.write('{"enabled":false}');
    const r = await on();
    assert.equal(r.code, 1);
    assert.match(r.stderr, /changed by hand or by an older version/);
    assert.doesNotMatch(r.stderr, /newer/i);
    assert.equal(h.read(), '{"enabled":false}');
  });
}
