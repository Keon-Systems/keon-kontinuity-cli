// Update-available notice for the standalone CLI. Uses only Node APIs.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { renameReplacing } from "./atomic-file.ts";
import { CONFIG_DIR } from "./config.ts";
import { packageVersion } from "../shared/package-version.ts";

export const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const UPDATE_CHECK_TIMEOUT_MS = 1500;
export const UPDATE_COMMAND = "npm install --global @keon-systems/kontinuity-cli";
export const UPDATE_STATE_PATH = join(CONFIG_DIR, "update-check.json");
export const DIST_TAGS_URL = "https://registry.npmjs.org/-/package/@keon-systems/kontinuity-cli/dist-tags";

const VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export interface UpdateCheckState {
  lastCheckMs?: number;
  latest?: string;
}

export interface UpdateCheckOptions {
  env?: NodeJS.ProcessEnv;
  json?: boolean;
  stdoutIsTTY?: boolean;
  stderrIsTTY?: boolean;
  now?: number;
  installedVersion?: string;
  statePath?: string;
  fetchLatest?: (signal: AbortSignal) => Promise<string | undefined>;
  scheduleRefresh?: () => void;
  writeNotice?: (line: string) => void;
}

interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
  pre?: string;
}

function parseVersion(value: string): ParsedVersion | undefined {
  const match = VERSION.exec(value.trim());
  if (!match) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    ...(match[4] ? { pre: match[4] } : {}),
  };
}

/** True when `latest` is a strictly newer release than `installed`. Invalid versions are not newer. */
export function isNewerVersion(latest: string, installed: string): boolean {
  const a = parseVersion(latest);
  const b = parseVersion(installed);
  if (!a || !b) return false;
  if (a.major !== b.major) return a.major > b.major;
  if (a.minor !== b.minor) return a.minor > b.minor;
  if (a.patch !== b.patch) return a.patch > b.patch;
  if (!a.pre && b.pre) return true;
  if (a.pre && !b.pre) return false;
  if (a.pre && b.pre) return a.pre > b.pre;
  return false;
}

export function updateNoticeLine(installed: string, latest: string): string {
  return `kontinuity ${installed} is installed; ${latest} is available. Update with: ${UPDATE_COMMAND}`;
}

export function shouldSkipUpdateCheck(opts: UpdateCheckOptions = {}): boolean {
  const env = opts.env ?? process.env;
  if (opts.json) return true;
  if (env.CI) return true;
  if (env.CONTINUITY_NO_UPDATE_CHECK === "1") return true;
  if (env.NO_UPDATE_NOTIFIER !== undefined) return true;
  const stdoutIsTTY = opts.stdoutIsTTY ?? Boolean(process.stdout.isTTY);
  const stderrIsTTY = opts.stderrIsTTY ?? Boolean(process.stderr.isTTY);
  return !stdoutIsTTY || !stderrIsTTY;
}

export function readUpdateCheckState(path = UPDATE_STATE_PATH): UpdateCheckState {
  try {
    if (!existsSync(path)) return {};
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown> | null;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const state: UpdateCheckState = {};
    if (typeof raw.lastCheckMs === "number" && Number.isFinite(raw.lastCheckMs) && raw.lastCheckMs > 0) {
      state.lastCheckMs = raw.lastCheckMs;
    }
    if (typeof raw.latest === "string" && parseVersion(raw.latest)) state.latest = raw.latest;
    return state;
  } catch {
    return {};
  }
}

function writeUpdateCheckState(state: UpdateCheckState, path: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
    renameReplacing(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

export async function fetchLatestDistTag(
  signal: AbortSignal,
  url = DIST_TAGS_URL,
  fetchImpl: typeof fetch = fetch,
): Promise<string | undefined> {
  const response = await fetchImpl(url, {
    signal,
    headers: { accept: "application/json" },
  });
  if (!response.ok) return undefined;
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return undefined;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
  const latest = (body as { latest?: unknown }).latest;
  return typeof latest === "string" && parseVersion(latest) ? latest : undefined;
}

/** Fetch the registry dist-tag and store it. Never throws. */
export async function refreshUpdateState(opts: UpdateCheckOptions = {}): Promise<void> {
  const path = opts.statePath ?? UPDATE_STATE_PATH;
  const now = opts.now ?? Date.now();
  const previous = readUpdateCheckState(path);
  try {
    writeUpdateCheckState({ ...previous, lastCheckMs: now }, path);
  } catch {
    /* A failed write must not surface. */
  }
  try {
    const timeout = AbortSignal.timeout(UPDATE_CHECK_TIMEOUT_MS);
    const latest = await (opts.fetchLatest ?? ((signal) => fetchLatestDistTag(signal)))(timeout);
    if (!latest) return;
    writeUpdateCheckState({ lastCheckMs: now, latest }, path);
  } catch {
    /* Network failure, timeout, or a bad response stays silent. */
  }
}

function defaultScheduleRefresh(): void {
  const script = fileURLToPath(import.meta.url);
  const child = spawn(process.execPath, [script, "--refresh"], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: process.env,
  });
  child.unref();
}

/**
 * Print a cached notice when a newer version is already known, then refresh at most
 * once every 24 hours in a detached process. Never throws and never waits on the network.
 */
export function maybeNotifyUpdate(opts: UpdateCheckOptions = {}): void {
  try {
    if (shouldSkipUpdateCheck(opts)) return;
    const path = opts.statePath ?? UPDATE_STATE_PATH;
    const now = opts.now ?? Date.now();
    const installed = opts.installedVersion ?? packageVersion();
    const state = readUpdateCheckState(path);
    if (state.latest && isNewerVersion(state.latest, installed)) {
      const line = updateNoticeLine(installed, state.latest);
      (opts.writeNotice ?? ((text) => { process.stderr.write(`${text}\n`); }))(line);
    }
    if (state.lastCheckMs !== undefined && now - state.lastCheckMs < UPDATE_CHECK_INTERVAL_MS) return;
    try {
      writeUpdateCheckState({ ...state, lastCheckMs: now }, path);
    } catch {
      /* Continue: a later successful refresh can still record the result. */
    }
    (opts.scheduleRefresh ?? defaultScheduleRefresh)();
  } catch {
    /* The notice must never fail a command. */
  }
}

const invokedDirectly = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly && process.argv.includes("--refresh")) {
  void refreshUpdateState();
}
