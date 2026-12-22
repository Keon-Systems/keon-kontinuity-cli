// This detached process owns the SQLite connection and its short-lived credential.
import { randomBytes } from "node:crypto";
import { readdirSync, renameSync, rmSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LocalCortexServer } from "../cortex-local/server.ts";
import { dbPath, localDir } from "./local.ts";

const secret = randomBytes(32).toString("hex");
const service = new LocalCortexServer({ dbPath, secret, host: "127.0.0.1", port: 0 });
await service.start();
const owner = join(localDir, "worker");
const watcher = watch(localDir, () => void handleRequests());
let stopping = false;

async function shutdown() {
  stopping = true;
  watcher.close();
  await service.stop();
  rmSync(owner, { force: true });
}

async function handleRequests() {
  if (stopping) return;
  for (const file of readdirSync(localDir)) {
    const match = /^(stop|connect)-([a-f0-9-]{36})$/.exec(file);
    if (!match) continue;
    rmSync(join(localDir, file), { force: true });
    const stop = match[1] === "stop";
    if (stop) await shutdown();
    const reply = join(localDir, "reply-" + match[2]);
    writeFileSync(reply + ".tmp", stop ? "" : JSON.stringify({ port: service.port, secret }), { flag: "wx", mode: 0o600 });
    renameSync(reply + ".tmp", reply);
    if (stop) break;
  }
}

process.once("SIGTERM", () => void shutdown());
process.once("SIGINT", () => void shutdown());
writeFileSync(owner, String(process.pid), { mode: 0o600, flag: "wx" });
