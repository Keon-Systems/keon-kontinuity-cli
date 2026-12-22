import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { CONFIG_DIR, CONFIG_PATH } from "../src/config.ts";
import { gatewayCredentialPath } from "../src/gateway-credentials.ts";

export const localDir = join(CONFIG_DIR, "cli-local");
export const dbPath = join(localDir, "memory.sqlite");
const tenantFile = join(localDir, "tenant");
const owner = join(localDir, "worker");
const lock = join(localDir, "control.lock");
const stopped = { running: false, dbPath, url: undefined, tenantId: undefined, secret: undefined } as const;
const present = (path: string) => !!lstatSync(path, { throwIfNoEntry: false });

/** The managed store is only a first-run default. Even a broken symlink counts as existing configuration. */
export function useLocalDefault(): boolean {
  if ([CONFIG_PATH, gatewayCredentialPath(), join(CONFIG_DIR, "cortex-secret")].some(present)
      || process.env.CORTEX_GATEWAY_SERVICE_SECRET?.trim()) return false;
  if (Object.keys(process.env).some(key => /^(KEON_MCP_|CORTEX_)/i.test(key) && process.env[key]?.trim())) {
    throw new Error("Partial Gateway or Cortex settings detected. Complete the connection or clear those settings before using local memory.");
  }
  return true;
}

function prepare() {
  mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  if (!present(localDir)) {
    try { mkdirSync(localDir, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  const info = lstatSync(localDir);
  if (!info.isDirectory() || (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077)))) {
    throw new Error("Local memory directory must be a private directory owned by this user.");
  }
  if (process.platform === "win32") {
    const user = process.env.USERNAME;
    if (!user || !process.env.SystemRoot) throw new Error("Cannot establish private Windows storage.");
    execFileSync(join(process.env.SystemRoot, "System32", "icacls.exe"),
      [localDir, "/inheritance:r", "/grant:r", user + ":(OI)(CI)F"], { stdio: "ignore", windowsHide: true });
  }
  for (const file of [tenantFile, dbPath, owner, lock]) {
    const entry = lstatSync(file, { throwIfNoEntry: false });
    if (entry && !entry.isFile()) throw new Error("Unexpected local memory file type.");
  }
}

function alive(file: string): boolean {
  const pid = Number(readFileSync(file, "utf8"));
  if (!Number.isSafeInteger(pid) || pid < 1) throw new Error("Invalid local worker metadata.");
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

async function waitFor(ready: () => boolean, timeout = 10000) {
  const until = Date.now() + timeout;
  while (!ready()) {
    if (Date.now() > until) throw new Error("Local memory timed out. Check local status and storage permissions.");
    await delay(40);
  }
}

async function acquire() {
  await waitFor(() => {
    try { writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 }); return true; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try { if (lstatSync(lock).size && !alive(lock)) rmSync(lock); }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
      return false;
    }
  });
}

// A fresh reply through private storage proves the worker is still listening.
// Never send credentials to an endpoint cached across a restart or signal a saved PID.
async function contact(action: "stop" | "connect") {
  const id = randomUUID();
  const request = join(localDir, action + "-" + id);
  const reply = join(localDir, "reply-" + id);
  try {
    writeFileSync(request, "", { flag: "wx", mode: 0o600 });
    await waitFor(() => existsSync(reply));
    if (action === "stop") return;
    const { port, secret } = JSON.parse(readFileSync(reply, "utf8"));
    if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof secret !== "string" || !/^[a-f0-9]{64}$/.test(secret)) {
      throw new Error("Invalid local worker response.");
    }
    return { url: "http://127.0.0.1:" + port, secret };
  } finally {
    rmSync(request, { force: true });
    rmSync(reply, { force: true });
  }
}

async function launch() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    /^(HOME|USERPROFILE|SystemRoot|TEMP|TMP|TMPDIR)$/i.test(k)));
  const worker = spawn(process.execPath, [fileURLToPath(new URL("./local-worker.js", import.meta.url))], {
    detached: true, windowsHide: true, stdio: "ignore", cwd: localDir, env,
  });
  let failed = false;
  worker.on("error", () => { failed = true; });
  worker.unref();
  await waitFor(() => {
    if (failed || worker.exitCode !== null) throw new Error("Cannot start Cortex Local. Check Node.js version, installation and SQLite storage permissions.");
    return !!lstatSync(owner, { throwIfNoEntry: false })?.size;
  });
}

export async function localMemory(action: "start" | "stop" | "status") {
  if (action === "start" && !useLocalDefault()) throw new Error("Existing configuration or credentials found. Local setup left them unchanged. Use gateway status or your existing connection.");
  if (action !== "start" && !present(localDir)) return stopped;
  if (action === "start" && (process.env.HTTP_PROXY || process.env.http_proxy)
      && (process.env.NODE_USE_ENV_PROXY === "1" || process.execArgv.includes("--use-env-proxy") || process.env.NODE_OPTIONS?.includes("--use-env-proxy"))) {
    throw new Error("Disable Node HTTP proxying for local memory to protect loopback credentials.");
  }
  prepare();
  await acquire();
  try {
    if (existsSync(owner) && !alive(owner)) rmSync(owner);
    if (action === "stop") {
      if (existsSync(owner)) await contact("stop");
      return stopped;
    }
    if (!existsSync(owner)) {
      if (action === "status") return stopped;
      if (!existsSync(tenantFile)) {
        if (existsSync(dbPath)) throw new Error("Existing local database is missing its tenant. Restore the original tenant file.");
        writeFileSync(tenantFile, "local_" + randomUUID(), { mode: 0o600, flag: "wx" });
      }
    }
    const tenantId = readFileSync(tenantFile, "utf8");
    if (!/^local_[a-f0-9-]{36}$/.test(tenantId)) throw new Error("Invalid local tenant file.");
    if (!existsSync(owner)) await launch();
    const connection = await contact("connect");
    if (!connection) throw new Error("Local worker did not return a connection.");
    return { running: true, dbPath, tenantId, ...connection };
  } finally { rmSync(lock, { force: true }); }
}
