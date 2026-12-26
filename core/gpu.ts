// Copied from Keon Kontinuity. Do not edit here: test/gpu.test.mjs fails if this file changes on its own.
/**
 * GPU inventory and this machine's GPU switch (docs/gpu.md). Shared by the Deck and both CLIs.
 *
 * This file is the authority for both repositories. After changing it, run
 * `node scripts/sync-gpu-cli.mjs <standalone CLI checkout>` (docs/gpu.md, "Two repositories").
 *
 * Listing hardware proves nothing about acceleration. `candidateBackends` is what could drive a
 * GPU, `usableBackend` is what this release can actually run on it, and only a running helper
 * that reports the GPU back can call acceleration verified.
 *
 * The choice lives in its own file. config.json cannot hold it: the standalone CLI treats that
 * file's existence as an existing connection and refuses to create local memory.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { totalmem } from "node:os";
import { basename, dirname, join } from "node:path";
import { renameReplacing } from "../src/atomic-file.ts";
import { CONFIG_DIR } from "../src/config.ts";
import { acquireLock } from "./projects.ts";

export type GpuVendor = "nvidia" | "amd" | "intel" | "apple" | "unknown";
export type GpuBackend = "cuda" | "vulkan" | "metal";

/** What the local model helper in this release can run on. */
export const IMPLEMENTED_BACKENDS: readonly GpuBackend[] = ["cuda", "vulkan", "metal"];

export interface GpuDevice {
  /** Stable across restarts: NVIDIA UUID, PCI address or Windows device id. */
  id: string;
  name: string;
  vendor: GpuVendor;
  /** Bytes, when the system reports a trustworthy number. */
  memoryBytes?: number;
  /** One pool with system memory (Apple silicon). */
  sharedMemory?: boolean;
  /** Backends that could drive this GPU here, best first. Listed even when not implemented. */
  candidateBackends: GpuBackend[];
  /** The candidate this release can run, or null. */
  usableBackend: GpuBackend | null;
  /** Why `usableBackend` is null. */
  reason?: string;
}

export interface GpuInventory {
  gpus: GpuDevice[];
  /** Tools that are installed but did not answer, so rows may be missing. Safe to show. */
  problems: string[];
}

export interface GpuTest {
  ok: boolean;
  at: string;
  backend?: GpuBackend;
  /** Device names the backend itself reported. */
  devices?: string[];
  freeBytes?: number;
  /** Time for one short generation after warm-up. */
  briefMs?: number;
  reason?: string;
}

export interface GpuSettings {
  /** Absent until the owner chooses. */
  enabled?: boolean;
  /** Device ids the owner picked. Absent = every supported GPU. */
  devices?: string[];
  /** Names of the picked devices, so a missing one can still be named. */
  names?: Record<string, string>;
  /** The file exists but cannot be trusted. Always reads as off, with the selection unknown. */
  problem?: "damaged" | "unreadable";
  /** Number of the request that saved this file. A hand edit or an older version leaves none. */
  request?: number;
  /** Last helper start. Recording it is not a choice. */
  test?: GpuTest;
}

export const GPU_SETTINGS_PATH = join(CONFIG_DIR, "gpu.json");

// ---------- the switch ----------

const validRequest = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n > 0 && n < 2 ** 50;

/**
 * Only a file that does not exist means "not chosen", which is what lets a hand-installed helper
 * run. A file that is there but does not say yes or no reads as OFF: it may have held a "no".
 */
function parseTest(raw: unknown): GpuTest | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const t = raw as Record<string, unknown>;
  if (typeof t.ok !== "boolean" || typeof t.at !== "string") return undefined;
  const size = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0;
  return {
    ok: t.ok, at: t.at,
    ...(t.backend === "cuda" || t.backend === "vulkan" || t.backend === "metal" ? { backend: t.backend } : {}),
    ...(Array.isArray(t.devices) && t.devices.every(d => typeof d === "string") ? { devices: t.devices as string[] } : {}),
    ...(size(t.freeBytes) ? { freeBytes: t.freeBytes as number } : {}),
    ...(size(t.briefMs) ? { briefMs: t.briefMs as number } : {}),
    ...(typeof t.reason === "string" ? { reason: t.reason } : {}),
  };
}

export function readGpuSettings(path = GPU_SETTINGS_PATH): GpuSettings {
  let text: string;
  try { text = readFileSync(path, "utf8"); }
  catch (e) {
    // A dangling link also reads as ENOENT, and it is not an absent file.
    const absent = (e as NodeJS.ErrnoException).code === "ENOENT" && !lstatSync(path, { throwIfNoEntry: false });
    return absent ? {} : { enabled: false, problem: "unreadable" };
  }
  const damaged: GpuSettings = { enabled: false, problem: "damaged" };
  try {
    const raw = JSON.parse(text) as Record<string, unknown> | null;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return damaged;
    const test = parseTest(raw.test);
    // A start records a test before the owner has chosen. That file is not a choice, and not damage.
    if (raw.enabled === undefined && raw.devices === undefined && raw.names === undefined && raw.request === undefined && test) return { test };
    if (typeof raw.enabled !== "boolean") return damaged;
    if (raw.devices !== undefined && !(Array.isArray(raw.devices) && raw.devices.length && raw.devices.every(validId))) return { ...damaged, ...(validRequest(raw.request) ? { request: raw.request } : {}) };
    const devices = raw.devices ? [...new Set(raw.devices as string[])] : undefined;
    const names = Object.entries(raw.names && typeof raw.names === "object" ? raw.names : {})
      .flatMap(([id, name]) => devices?.includes(id) && typeof name === "string" ? [[id, clean(name)]] : []);
    return {
      enabled: raw.enabled,
      ...(devices ? { devices } : {}),
      ...(names.length ? { names: Object.fromEntries(names) as Record<string, string> } : {}),
      ...(validRequest(raw.request) ? { request: raw.request } : {}),
      ...(test ? { test } : {}),
    };
  } catch { return damaged; }
}

function stored(settings: GpuSettings): Record<string, unknown> {
  return {
    ...(settings.enabled !== undefined ? { enabled: settings.enabled } : {}),
    ...(settings.devices ? { devices: settings.devices } : {}),
    ...(settings.names ? { names: settings.names } : {}),
    ...(settings.request !== undefined ? { request: settings.request } : {}),
    ...(settings.test ? { test: settings.test } : {}),
  };
}

/** Choosing different GPUs drops the old test result: it described other hardware. */
export function saveGpuTest(test: GpuTest, path = GPU_SETTINGS_PATH): Promise<string> {
  return exclusive(path, () => {
    const saved = readGpuSettings(path);
    if (saved.problem) return gpuRevision(path);
    return replace(path, stored({ ...saved, test }));
  });
}

/** Changes on every save, even one with the same content. */
export function gpuRevision(path = GPU_SETTINGS_PATH): string {
  try {
    const s = statSync(path, { bigint: true });
    return [s.ino, s.mtimeNs, s.size].join(":");
  } catch (e) { return (e as NodeJS.ErrnoException).code ?? "unknown"; }
}

/** The saved choice did not come from an older request, so this one must not replace it. */
export class GpuChoiceSuperseded extends Error {
  constructor(why: "newer" | "edited" | "order-lost") {
    super({
      newer: "A newer GPU choice was saved while this one was being checked. The newer choice was kept.",
      edited: "The GPU settings file was changed by hand or by an older version while this was being checked. That change was kept.",
      "order-lost": "The order of GPU requests was lost while this one was being checked, so it was not saved. The saved choice was kept. Try again if you still want this one.",
    }[why]);
  }
}

// Requests are numbered when the owner makes them, across every process on this computer, because
// detection takes seconds and may finish in any order. A save replaces only lower numbers.

/** Runs `fn` alone among all processes, in call order within this one. `fn` must be quick. */
const queues = new Map<string, Promise<unknown>>();
function exclusive<T>(path: string, fn: () => T): Promise<T> {
  const run = (queues.get(path) ?? Promise.resolve()).then(async () => {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    let release: (() => void) | undefined;
    for (let attempt = 0; !release; attempt++) {
      try { release = await acquireLock(path, { timeoutMs: 5000 }); }
      catch (e) {
        // Windows refuses to create a lock file that another process is still deleting.
        if (attempt >= 20 || !["EPERM", "EACCES", "EBUSY"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
        await new Promise(r => setTimeout(r, 25));
      }
    }
    try { return fn(); }
    finally {
      // The work is done either way. A lock left behind expires on its own.
      try { release(); } catch { /* another process is reading it */ }
    }
  });
  queues.set(path, run.catch(() => {}));
  return run;
}

function replace(path: string, value: unknown): string {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    const revision = gpuRevision(temp); // A rename keeps it.
    renameReplacing(temp, path);
    return revision;
  } catch (e) {
    rmSync(temp, { force: true });
    throw e;
  }
}

const counterPath = (path: string) => `${path}.requests`;
/**
 * The highest number given out, and the series it belongs to. A counter that is lost or damaged
 * may hand out a number again, so rebuilding it starts a new series. Numbers from another series
 * cannot be placed in order, and requests holding them can no longer save.
 */
interface Counter { series: string; last: number }
function readCounter(path: string): Counter | undefined {
  try {
    const raw = JSON.parse(readFileSync(counterPath(path), "utf8")) as Partial<Counter> | null;
    if (raw && typeof raw.series === "string" && raw.series && validRequest(raw.last)) return { series: raw.series, last: raw.last };
  } catch { /* missing or damaged */ }
  return undefined;
}
/** Call inside `exclusive`. A new series continues from the saved choice. */
function nextRequest(path: string, saved: GpuSettings): Counter {
  const counter = readCounter(path);
  const next = { series: counter?.series ?? randomUUID(), last: Math.max(counter?.last ?? 0, saved.request ?? 0) + 1 };
  replace(counterPath(path), next);
  return next;
}

export interface GpuTicket { request: number; series: string; /** The file when the request was made. */ before: { revision: string; request?: number } }

/** Take one as soon as the owner asks, before any detection. */
export function takeGpuTicket(path = GPU_SETTINGS_PATH): Promise<GpuTicket> {
  return exclusive(path, () => {
    const saved = readGpuSettings(path);
    const { series, last } = nextRequest(path, saved);
    return { request: last, series, before: { revision: gpuRevision(path), request: saved.request } };
  });
}

/** Off never needs detection, and keeps the selection for the next time. Resolves to the new revision. */
export function saveGpuOff(path = GPU_SETTINGS_PATH): Promise<string> {
  return exclusive(path, () => {
    const saved = readGpuSettings(path);
    const { devices, names, problem, test } = saved;
    // An empty list is not a valid selection, so it reads back as "unknown" rather than "every GPU".
    return replace(path, stored({ enabled: false, ...(problem ? { devices: [] } : devices ? { devices } : {}), ...(names ? { names } : {}), ...(test ? { test } : {}), request: nextRequest(path, saved).last }));
  });
}

/**
 * `select` sees the choice as it is saved at that moment, so resuming never brings back an older
 * selection. `stillWanted` is asked last. Resolves to the new revision, or to why nothing changed.
 */
export function saveGpuOn(select: (saved: GpuSettings) => GpuSelection | { error: string }, ticket: GpuTicket, path = GPU_SETTINGS_PATH, stillWanted = () => true): Promise<{ revision: string } | { error: string }> {
  return exclusive(path, () => {
    const saved = readGpuSettings(path);
    if (!stillWanted()) throw new GpuChoiceSuperseded("newer");
    // Checked before any number is compared. A counter below this ticket was put back from a copy.
    const counter = readCounter(path);
    if (counter?.series !== ticket.series || counter.last < ticket.request) throw new GpuChoiceSuperseded("order-lost");
    if ((saved.request ?? 0) >= ticket.request) throw new GpuChoiceSuperseded("newer");
    // Changed, but not by a numbered request: nothing says which came first, so keep what is there.
    if (saved.request === ticket.before.request && gpuRevision(path) !== ticket.before.revision) throw new GpuChoiceSuperseded("edited");
    if (saved.request === undefined && ticket.before.request !== undefined) throw new GpuChoiceSuperseded("edited");
    const selection = select(saved);
    if ("error" in selection) return selection;
    const same = JSON.stringify(selection.devices) === JSON.stringify(saved.devices);
    return { revision: replace(path, stored({ enabled: true, ...selection, ...(same && saved.test ? { test: saved.test } : {}), request: ticket.request })) };
  });
}

// ---------- the selection ----------

export type GpuSelection = Pick<GpuSettings, "devices" | "names">;
/** Exact devices, every supported GPU, or undefined to resume whatever was saved. */
export type GpuRequest = string[] | "all" | undefined;

const validId = (id: unknown): id is string => typeof id === "string" && id.trim() === id && id.length > 0 && id.length <= 256 && !/[\u0000-\u001f\u007f-\u009f]/.test(id);

/**
 * The one place that turns a request into a selection. Repeats collapse, and a list never widens
 * into "every GPU", even when it happens to name them all.
 */
export function resolveGpuRequest(request: GpuRequest, gpus: GpuDevice[], saved: GpuSettings, opts: { rowNumbers?: boolean } = {}): GpuSelection | { error: string } {
  const usable = gpus.filter(d => d.usableBackend);
  if (Array.isArray(request)) {
    if (!request.length) return { error: "Choose at least one GPU." };
    const picked = new Map<string, GpuDevice>();
    for (const wanted of request) {
      if (!validId(wanted)) return { error: "A GPU id is empty or malformed." };
      const device = opts.rowNumbers && /^\d+$/.test(wanted) ? gpus[Number(wanted) - 1] : gpus.find(d => d.id.toLowerCase() === wanted.toLowerCase());
      if (!device) return { error: `No GPU matches ${wanted}. Run kontinuity gpu to list them.` };
      if (!device.usableBackend) return { error: `${device.name}: ${device.reason}.` };
      picked.set(device.id, device);
    }
    return { devices: [...picked.keys()], names: Object.fromEntries([...picked].map(([id, d]) => [id, d.name])) };
  }
  if (request === undefined && saved.problem) return { error: `The saved GPU choice is ${saved.problem}, so the GPUs it allowed are unknown. Choose specific GPUs or all supported GPUs.` };
  // Resuming keeps a restriction even when its GPU is missing. Nothing takes its place.
  if (request === undefined && saved.devices) return { devices: saved.devices, ...(saved.names ? { names: saved.names } : {}) };
  return usable.length ? {} : { error: "No GPU that this release can use was found." };
}

/** GPUs the owner allows that are here and usable now. */
export function selectedGpus(gpus: GpuDevice[], settings: GpuSettings): GpuDevice[] {
  if (settings.problem) return [];
  return gpus.filter(d => d.usableBackend && (!settings.devices || settings.devices.includes(d.id)));
}

/** GPUs the owner picked that are not here, or not usable, now. */
export function missingGpus(gpus: GpuDevice[], settings: GpuSettings): { id: string; name: string }[] {
  return (settings.devices ?? []).filter(id => !gpus.some(d => d.id === id && d.usableBackend))
    .map(id => ({ id, name: settings.names?.[id] ?? id }));
}

/** `CONTINUITY_GPU=0` always wins. No environment value can turn the GPU on. */
export function gpuBlockedByEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(0|false|off|no)$/i.test(env.CONTINUITY_GPU?.trim() ?? "");
}

/**
 * `legacyHelper`: the Fast chat helper was set up by hand before this switch existed. It keeps
 * running until the owner makes a choice.
 */
export function gpuAllowed(settings: GpuSettings, opts: { env?: NodeJS.ProcessEnv; legacyHelper?: boolean } = {}): boolean {
  if (gpuBlockedByEnv(opts.env)) return false;
  return settings.enabled ?? opts.legacyHelper === true;
}

// ---------- inventory ----------

export interface GpuProbe {
  platform: NodeJS.Platform;
  arch: string;
  /** Resolves stdout, or undefined when the tool is not installed. Rejects when it fails or times out. No shell. */
  run(file: string, args: string[]): Promise<string | undefined>;
  read(path: string): string | undefined;
  list(path: string): string[];
  real(path: string): string | undefined;
  totalMemory: number;
}

export function systemGpuProbe(): GpuProbe {
  return {
    platform: process.platform,
    arch: process.arch,
    run: (file, args) => new Promise((resolve, reject) => {
      execFile(file, args, { timeout: 8000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
        (error, stdout) => !error ? resolve(stdout) : (error as NodeJS.ErrnoException).code === "ENOENT" ? resolve(undefined) : reject(error));
    }),
    read: path => { try { return readFileSync(path, "utf8").trim(); } catch { return undefined; } },
    list: path => { try { return readdirSync(path); } catch { return []; } },
    real: path => { try { return realpathSync(path); } catch { return undefined; } },
    totalMemory: totalmem(),
  };
}

const MIB = 1024 * 1024;
const NO_BUILD = "Not supported on this kind of computer";

/** Rows as the platform code finds them. `finish` decides what this release can do with each. */
type Row = Omit<GpuDevice, "usableBackend">;
function finish(row: Row): GpuDevice {
  const usableBackend = row.candidateBackends.find(b => IMPLEMENTED_BACKENDS.includes(b)) ?? null;
  return { ...row, usableBackend, ...(usableBackend ? {} : { reason: row.reason ?? NO_BUILD }) };
}

/** Device text reaches a terminal and the Deck: one line, no control characters. */
function clean(name: string): string {
  return name.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 120);
}

export function parseNvidiaSmi(csv: string): { id: string; name: string; memoryBytes?: number }[] {
  return csv.split(/\r?\n/).flatMap(line => {
    const [id, name, mib] = line.split(",").map(s => s.trim());
    if (!id?.startsWith("GPU-") || !name) return [];
    return [{ id, name: clean(name), ...(Number(mib) > 0 ? { memoryBytes: Number(mib) * MIB } : {}) }];
  });
}

async function nvidia(p: GpuProbe): Promise<Row[]> {
  const args = ["--query-gpu=uuid,name,memory.total", "--format=csv,noheader,nounits"];
  const out = await p.run("nvidia-smi", args) ?? (p.platform === "linux" ? await p.run("/usr/lib/wsl/lib/nvidia-smi", args) : undefined);
  return parseNvidiaSmi(out ?? "").map(d => ({
    ...d, vendor: "nvidia" as const,
    ...(p.arch === "x64" ? { candidateBackends: ["cuda", "vulkan"] as GpuBackend[] } : { candidateBackends: [], reason: NO_BUILD }),
  }));
}

const PCI_VENDORS: Record<string, GpuVendor> = { "10de": "nvidia", "1002": "amd", "8086": "intel" };

// Registry memory is 64-bit. Win32_VideoController.AdapterRAM is a uint32 and wrong above 4 GB.
const WINDOWS_SCRIPT = `
$ErrorActionPreference='SilentlyContinue'
$reg=@(Get-ChildItem 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}' | ForEach-Object { $k=Get-ItemProperty $_.PSPath; if($k.MatchingDeviceId){ $m=$k.'HardwareInformation.qwMemorySize'; if($m -eq $null){$m=$k.'HardwareInformation.MemorySize'}; if($m -is [byte[]]){ if($m.Length -ge 8){$m=[BitConverter]::ToUInt64($m,0)}elseif($m.Length -ge 4){$m=[BitConverter]::ToUInt32($m,0)}else{$m=$null} }; [pscustomobject]@{match=[string]$k.MatchingDeviceId;memory=[string]$m} } })
$gpu=@(Get-CimInstance Win32_VideoController | ForEach-Object { [pscustomobject]@{name=[string]$_.Name;pnp=[string]$_.PNPDeviceID} })
ConvertTo-Json -Compress -Depth 4 @{gpu=$gpu;reg=$reg}`;

export function parseWindowsAdapters(json: string, arch: string): Row[] {
  let raw: { gpu?: { name?: unknown; pnp?: unknown }[]; reg?: { match?: unknown; memory?: unknown }[] };
  try { raw = JSON.parse(json); } catch { return []; }
  if (!Array.isArray(raw?.gpu)) return [];
  const reg = Array.isArray(raw.reg) ? raw.reg : [];
  return raw.gpu.flatMap(g => {
    const pnp = String(g.pnp ?? "");
    const vendor = PCI_VENDORS[/^PCI\\VEN_([0-9A-F]{4})/i.exec(pnp)?.[1].toLowerCase() ?? ""];
    if (!vendor) return []; // Remote desktop, virtual and basic display adapters.
    const size = Number(reg.find(r => r.match && pnp.toLowerCase().startsWith(String(r.match).toLowerCase()))?.memory);
    return [{
      id: pnp, name: clean(String(g.name ?? "")) || `${vendor} GPU`, vendor,
      ...(size > 0 ? { memoryBytes: size } : {}),
      ...(arch === "x64" ? { candidateBackends: ["vulkan"] as GpuBackend[] } : { candidateBackends: [], reason: NO_BUILD }),
    }];
  });
}

async function linuxAdapters(p: GpuProbe): Promise<Row[]> {
  const found: Row[] = [];
  for (const card of p.list("/sys/class/drm").filter(n => /^card\d+$/.test(n)).sort()) {
    const dir = `/sys/class/drm/${card}/device`;
    const vendor = PCI_VENDORS[(p.read(`${dir}/vendor`) ?? "").replace(/^0x/, "").toLowerCase()];
    if (!vendor) continue;
    const slot = basename(p.real(dir) ?? card);
    // lspci -mm: slot "class" "vendor" "device" …
    const pci = /^\S+ "[^"]*" "[^"]*" "([^"]*)"/.exec((await p.run("lspci", ["-mm", "-s", slot]).catch(() => undefined)) ?? "")?.[1];
    const memory = vendor === "amd" ? Number(p.read(`${dir}/mem_info_vram_total`)) : 0;
    found.push({
      id: slot, vendor, name: clean(pci ?? p.read(`${dir}/product_name`) ?? "") || `${vendor === "intel" ? "Intel" : vendor.toUpperCase()} GPU`,
      ...(memory > 0 ? { memoryBytes: memory } : {}),
      ...(p.arch === "x64" ? { candidateBackends: ["vulkan"] as GpuBackend[] } : { candidateBackends: [], reason: NO_BUILD }),
    });
  }
  return found;
}

export function parseMacDisplays(json: string, arch: string, totalMemory: number): Row[] {
  let list: Record<string, unknown>[];
  try { list = (JSON.parse(json) as { SPDisplaysDataType: Record<string, unknown>[] }).SPDisplaysDataType; } catch { return []; }
  if (!Array.isArray(list)) return [];
  return list.map((g, i) => {
    const name = clean(String(g.sppci_model ?? g._name ?? "")) || "GPU";
    const apple = arch === "arm64";
    return {
      id: `${apple ? "apple" : "mac"}-${i}`, name,
      vendor: apple ? "apple" as const : /nvidia/i.test(name) ? "nvidia" as const : /amd|radeon/i.test(name) ? "amd" as const : /intel/i.test(name) ? "intel" as const : "unknown" as const,
      ...(apple ? { memoryBytes: totalMemory, sharedMemory: true, candidateBackends: ["metal"] as GpuBackend[] } : { candidateBackends: [], reason: NO_BUILD }),
    };
  });
}

/** Runs where the Deck server or CLI runs, never in a browser. Never rejects. */
export async function detectGpus(p: GpuProbe = systemGpuProbe()): Promise<GpuInventory> {
  const problems: string[] = [];
  const ask = <T>(work: Promise<T[]>, problem: string) => work.catch(() => { problems.push(problem); return [] as T[]; });
  if (p.platform === "darwin") {
    const rows = await ask(p.run("system_profiler", ["SPDisplaysDataType", "-json"]).then(s => parseMacDisplays(s ?? "", p.arch, p.totalMemory)), "macOS did not list its displays.");
    return { gpus: rows.map(finish), problems };
  }
  if (p.platform !== "win32" && p.platform !== "linux") return { gpus: [], problems };
  const smiProblem = "nvidia-smi did not answer. Check the NVIDIA driver.";
  const [smi, others] = await Promise.all([
    ask(nvidia(p), smiProblem),
    ask(p.platform === "win32"
      ? p.run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_SCRIPT]).then(s => parseWindowsAdapters(s ?? "", p.arch))
      : linuxAdapters(p), "The system did not list its display adapters."),
  ]);
  // nvidia-smi rows carry the UUID CUDA selects by, so they replace the generic NVIDIA rows.
  const rows = [...smi, ...others.filter(d => d.vendor !== "nvidia" || !smi.length)
    .map(d => d.vendor === "nvidia" ? { ...d, candidateBackends: [], reason: problems.includes(smiProblem) ? "The NVIDIA driver is not answering" : "NVIDIA driver tools (nvidia-smi) not found" } : d)];
  return { gpus: rows.map(finish), problems };
}

// ---------- what people read ----------

export function gpuMemoryLabel(d: Pick<GpuDevice, "memoryBytes" | "sharedMemory">): string {
  if (!d.memoryBytes) return "memory unknown";
  return `${Math.round(d.memoryBytes / (1024 * MIB) * 10) / 10} GB${d.sharedMemory ? " shared with the system" : ""}`;
}

export const LEGACY_NOTE = "On because Fast chat was installed by hand and no choice is saved. kontinuity gpu off turns it off.";

/** `kontinuity gpu` never starts a model, so it can never report acceleration. */
export interface GpuCommandOptions {
  /** Whether this install has the local model helper. Omit in a CLI that has no helper at all. */
  helperInstalled?: boolean;
  path?: string;
  probe?: GpuProbe;
  env?: NodeJS.ProcessEnv;
}

/** `inventory` is undefined when no hardware was looked at, and the hardware fields are then null. */
export function gpuStatus(inventory: GpuInventory | undefined, settings: GpuSettings, opts: GpuCommandOptions = {}) {
  const blocked = gpuBlockedByEnv(opts.env);
  const permitted = gpuAllowed(settings, { env: opts.env, legacyHelper: opts.helperInstalled });
  return {
    /** The saved choice. null = the owner has not chosen. */
    enabled: settings.enabled ?? null,
    selection: settings.problem ? "unknown" as const : settings.devices ? "custom" as const : "all" as const,
    ...(settings.devices ? { devices: settings.devices } : {}),
    ...(settings.names ? { names: settings.names } : {}),
    ...(settings.problem ? { settingsProblem: settings.problem } : {}),
    missing: inventory ? missingGpus(inventory.gpus, settings) : null,
    /** What applies in a new process started with this environment. */
    permitted,
    permittedBy: !permitted ? null : settings.enabled === undefined ? "hand-installed-helper" as const : "owner" as const,
    blockedByEnvironment: blocked,
    localHelper: opts.helperInstalled === undefined ? "not-in-this-cli" as const : opts.helperInstalled ? "installed" as const : "not-installed" as const,
    acceleration: "not-verified" as const,
    detectionProblems: inventory?.problems ?? null,
    gpus: inventory?.gpus.map(d => ({ ...d, selected: selectedGpus([d], settings).length > 0 })) ?? null,
    settingsPath: opts.path ?? GPU_SETTINGS_PATH,
  };
}

export function formatGpuStatus(s: ReturnType<typeof gpuStatus>): string {
  const state = s.settingsProblem ? `off. The saved choice is ${s.settingsProblem}: use kontinuity gpu on with --device or --all to replace it`
    : s.enabled === null ? s.permittedBy ? LEGACY_NOTE.replace(/^On/, "on") : "not chosen, so off" + (s.localHelper === "not-in-this-cli" ? " (a hand-installed Fast chat helper in the Deck keeps running until you choose)" : "")
    : s.enabled ? "allowed" : "off";
  return [
    `GPU use: ${state}`,
    ...(s.blockedByEnvironment ? ["  Blocked in this terminal by CONTINUITY_GPU. The saved choice is unchanged."] : []),
    ...(!s.gpus ? s.devices ? [`Kept for next time: ${s.devices.map(id => s.names?.[id] ?? id).join(", ")}`] : [] : ["GPUs found on this computer:",
    ...(s.gpus.length ? s.gpus.map((d, i) => `  ${i + 1}. ${d.name} · ${gpuMemoryLabel(d)} · ${d.usableBackend ? "can run the local model" : d.reason}${d.usableBackend && d.selected && s.selection === "custom" ? " · selected" : ""}`)
      : ["  None. Kontinuity works without one."])]),
    ...(s.detectionProblems ?? []).map(p => `  ${p}`),
    ...(s.missing?.length ? [`Selected but not available: ${s.missing.map(m => m.name).join(", ")}. No other GPU is used in its place. Pick again with --device or --all.`] : []),
    s.localHelper === "not-in-this-cli" ? "This CLI runs no models and gets no faster. It saves the choice for the Kontinuity Deck on this computer."
      : s.localHelper === "installed" ? "Local model helper: installed. Only a running Deck can confirm that it works on the GPU: see Settings there."
      : "Local model helper: not installed, so nothing in Kontinuity uses the GPU. See docs/gpu.md.",
  ].join("\n");
}

export const GPU_USAGE = "usage: kontinuity gpu [status | on [--device <number|id>]... | on --all | off]";

/** The `gpu` command both CLIs share. `code` is the exit code: 2 for a bad request, 1 for a failure. */
export async function gpuCommand(input: { rest: string[]; devices?: string[]; all?: boolean }, opts: GpuCommandOptions = {}): Promise<{ text: string; json: ReturnType<typeof gpuStatus> } | { error: string; code: 1 | 2 }> {
  const [sub = "status", ...extra] = input.rest;
  if (!["status", "on", "off"].includes(sub) || extra.length) return { error: GPU_USAGE, code: 2 };
  if (sub !== "on" && (input.devices || input.all)) return { error: `--device and --all go with kontinuity gpu on. ${GPU_USAGE}`, code: 2 };
  if (input.devices && input.all) return { error: "Use either --device or --all, not both.", code: 2 };
  const path = opts.path ?? GPU_SETTINGS_PATH;
  const report = (inventory?: GpuInventory) => {
    const status = gpuStatus(inventory, readGpuSettings(path), opts);
    return { text: formatGpuStatus(status), json: status };
  };
  try {
    if (sub === "off") {
      await saveGpuOff(path);
      return report();
    }
    const ticket = sub === "on" ? await takeGpuTicket(path) : undefined;
    const inventory = await detectGpus(opts.probe);
    if (ticket) {
      const saved = await saveGpuOn(now => resolveGpuRequest(input.all ? "all" : input.devices, inventory.gpus, now, { rowNumbers: true }), ticket, path);
      if ("error" in saved) return { error: [saved.error, ...inventory.problems, "Nothing changed."].join(" "), code: 2 };
    }
    return report(inventory);
  } catch (e) {
    if (e instanceof GpuChoiceSuperseded) return { error: `${e.message} Run the command again if you still want it.`, code: 1 };
    return { error: `Could not save the GPU setting (${(e as NodeJS.ErrnoException).code ?? "unknown error"}) at ${path}.`, code: 1 };
  }
}
