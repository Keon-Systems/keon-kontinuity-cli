import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { CONFIG_DIR, type ContinuityConfig } from "../src/config.ts";

/** Same non-secret on-disk format as the full Kontinuity CLI. */
export interface NamedContext {
  name: string;
  endpoint: string;
  tenantId: string;
  profileId: string;
  repo?: string;
  secretFile?: string;
}

const dir = join(CONFIG_DIR, "contexts");
const names = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const files = /^context-([a-z0-9][a-z0-9_-]{0,47})\.json$/;
const ids = /^[A-Za-z0-9_.-]{1,128}$/;
const filename = (name: string) => join(dir, `context-${name}.json`);

function validName(name: string) {
  if (!names.test(name)) throw new Error("Context name must be 1–48 lowercase letters, digits, underscores or hyphens, and start with a letter or digit.");
  return name;
}

function endpoint(value: unknown): string {
  let url: URL;
  try {
    if (typeof value !== "string") throw new Error();
    url = new URL(value);
  } catch { throw new Error("Provide a valid Cortex endpoint URL."); }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || /[?#]/.test(url.href)) {
    throw new Error("Use an HTTP(S) Cortex URL without embedded credentials, a query or a fragment.");
  }
  if (url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    throw new Error("Remote Cortex endpoints require HTTPS.");
  }
  return url.href.replace(/\/+$/, "");
}

function id(value: unknown, field: string): string {
  if (typeof value !== "string" || !ids.test(value)) throw new Error(`Provide a valid ${field} identifier.`);
  return value;
}

function pathOption(value: unknown, label: string, cwd?: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim() || /[\r\n\0]/.test(value)) throw new Error(`${label} must be a path.`);
  const path = /^~[/\\]/.test(value) ? join(homedir(), value.slice(2)) : value;
  if (cwd) return resolve(cwd, path);
  if (!isAbsolute(path)) throw new Error(`${label} in a saved context must be absolute.`);
  return path;
}

function definition(name: string, raw: Record<string, unknown>, cwd?: string): NamedContext {
  return {
    name, endpoint: endpoint(raw.endpoint), tenantId: id(raw.tenantId, "tenant (--tenant)"),
    profileId: id(raw.profileId, "project profile (--project)"),
    repo: pathOption(raw.repo, "Checkout", cwd), secretFile: pathOption(raw.secretFile, "Credential file", cwd),
  };
}

export function selectedContextName(explicit?: string): string | undefined {
  return explicit ?? (process.env.CONTINUITY_CONTEXT?.trim() || undefined);
}

export function listContexts(): NamedContext[] {
  let entries: string[];
  try { entries = readdirSync(dir); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  return entries.sort().flatMap(entry => {
    const name = files.exec(entry)?.[1];
    if (!name) return [];
    try {
      const raw: unknown = JSON.parse(readFileSync(filename(name), "utf8"));
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error();
      return [definition(name, raw as Record<string, unknown>)];
    } catch { throw new Error(`Invalid saved context ${name}. Check ${filename(name)}.`); }
  });
}

function check(context: NamedContext, base: ContinuityConfig, all: NamedContext[]) {
  const baseEndpoint = endpoint(base.cortexUrl);
  if (context.endpoint !== baseEndpoint && !context.secretFile) throw new Error("An alternate Cortex endpoint requires --secret-file. The default credential is not forwarded.");
  // Local state and queued writes use tenant IDs as a namespace. Don't let two
  // independent servers (or case variants on a case-insensitive disk) share it.
  const conflicts = (tenantId: string, url: string) => tenantId.toLowerCase() === context.tenantId.toLowerCase()
    && (tenantId !== context.tenantId || url !== context.endpoint);
  if (conflicts(base.tenantId, baseEndpoint) || all.some(other => conflicts(other.tenantId, other.endpoint))) {
    throw new Error("Use distinct tenant IDs for distinct endpoints so local state cannot mix (tenant IDs must also differ by more than case).");
  }
}

export function getContext(name: string, base: ContinuityConfig): NamedContext {
  validName(name);
  const all = listContexts();
  const context = all.find(row => row.name === name);
  if (!context) throw new Error(`Unknown context ${name}. Run kontinuity context list.`);
  check(context, base, all);
  return context;
}

export function saveContext(input: { name: string; endpoint?: string; tenantId?: string; profileId?: string; repo?: string; secretFile?: string }, base: ContinuityConfig): NamedContext {
  const name = validName(input.name);
  const context = definition(name, { ...input, endpoint: input.endpoint ?? base.cortexUrl }, process.cwd());
  const all = listContexts();
  if (all.some(row => row.name === name)) throw new Error(`Context ${name} already exists. Choose a new name.`);
  check(context, base, all);
  mkdirSync(dir, { mode: 0o700, recursive: true });
  const { name: _name, ...record } = context;
  writeFileSync(filename(name), `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  return context;
}
