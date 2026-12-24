/**
 * Test only. Loaded with `node --import` into a real CLI process, on any system, so that no test
 * reads this computer's hardware. Every hardware tool answers from KONTINUITY_TEST_TOOLS, a JSON
 * map of tool name to its output, or to {"fail": true}. A tool that is not in it is not installed.
 */
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";

const tools = JSON.parse(process.env.KONTINUITY_TEST_TOOLS ?? "{}");
const known = ["nvidia-smi", "powershell.exe", "lspci", "system_profiler"];
const { execFile } = childProcess;
childProcess.execFile = (file, args, options, done) => {
  const name = basename(file);
  if (!known.includes(name)) return execFile(file, args, options, done);
  const answer = tools[name];
  queueMicrotask(() => answer === undefined ? done(Object.assign(new Error("not installed"), { code: "ENOENT" }), "")
    : typeof answer === "string" ? done(null, answer) : done(Object.assign(new Error("timed out"), { killed: true }), ""));
};
// Linux lists display adapters from the kernel. `intel` adds one there and in the Windows listing.
const sys = p => String(p).replaceAll("\\", "/").startsWith("/sys/class/drm");
const { readdirSync, readFileSync, realpathSync } = fs;
fs.readdirSync = (p, ...rest) => sys(p) ? (tools.intel ? ["card0"] : []) : readdirSync(p, ...rest);
fs.readFileSync = (p, ...rest) => {
  if (!sys(p)) return readFileSync(p, ...rest);
  if (String(p).endsWith("card0/device/vendor")) return "0x8086\n";
  throw Object.assign(new Error("no such file"), { code: "ENOENT" });
};
fs.realpathSync = Object.assign((p, ...rest) => sys(p) ? "/sys/devices/pci0000:00/0000:00:02.0" : realpathSync(p, ...rest), realpathSync);
if (tools.intel) tools["powershell.exe"] ??= JSON.stringify({ gpu: [{ name: "Intel(R) Iris(R) Xe Graphics", pnp: "PCI\\VEN_8086&DEV_A7A0&SUBSYS_1\\3&1" }], reg: [] });
syncBuiltinESMExports();
