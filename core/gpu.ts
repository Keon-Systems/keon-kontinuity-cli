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
import { mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { totalmem } from "node:os";
import { basename, dirname, join } from "node:path";
import { renameReplacing } from "../src/atomic-file.ts";
import { CONFIG_DIR } from "../src/config.ts";

export type GpuVendor = "nvidia" | "amd" | "intel" | "apple" | "unknown";
export type GpuBackend = "cuda" | "vulkan" | "metal";

/** What the local model helper in this release can run on. Vulkan and Metal are planned. */
export const IMPLEMENTED_BACKENDS: readonly GpuBackend[] = ["cuda"];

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

export interface GpuSettings {
  /** Absent until the owner chooses. */
  enabled?: boolean;
  /** Device ids the owner picked. Absent = every supported GPU. */
  devices?: string[];
  /** Names of the picked devices, so a missing one can still be named. */
  names?: Record<string, string>;
  /** The file exists but cannot be trusted. Always reads as off, with the selection unknown. */
  problem?: "damaged" | "unreadable";
}

export const GPU_SETTINGS_PATH = join(CONFIG_DIR, "gpu.json");

// ---------- the switch ----------

/** A damaged file reads as OFF, never as "not chosen": it may have held a "no" or a restriction. */
export function readGpuSettings(path = GPU_SETTINGS_PATH): GpuSettings {
  let text: string;
  try { text = readFileSync(path, "utf8"); }
  catch (e) { return (e as NodeJS.ErrnoException).code === "ENOENT" ? {} : { enabled: false, problem: "unreadable" }; }
  const damaged: GpuSettings = { enabled: false, problem: "damaged" };
  try {
    const raw = JSON.parse(text) as Record<string, unknown> | null;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return damaged;
    if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") return damaged;
    if (raw.devices !== undefined && !(Array.isArray(raw.devices) && raw.devices.length && raw.devices.every(validId))) return damaged;
    const devices = raw.devices ? [...new Set(raw.devices as string[])] : undefined;
    const names = Object.entries(raw.names && typeof raw.names === "object" ? raw.names : {})
      .flatMap(([id, name]) => devices?.includes(id) && typeof name === "string" ? [[id, clean(name)]] : []);
    return {
      ...(raw.enabled !== undefined ? { enabled: raw.enabled as boolean } : {}),
      ...(devices ? { devices } : {}),
      ...(names.length ? { names: Object.fromEntries(names) as Record<string, string> } : {}),
    };
  } catch { return damaged; }
}

/** Changes on every save, even one with the same content, so a slow writer can tell it is stale. */
export function gpuRevision(path = GPU_SETTINGS_PATH): string {
  try {
    const s = statSync(path, { bigint: true });
    return [s.ino, s.mtimeNs, s.size].join(":");
  } catch (e) { return (e as NodeJS.ErrnoException).code ?? "unknown"; }
}

/** Another choice was saved after this one was made. The newer one stands. */
export class GpuChoiceSuperseded extends Error {
  constructor() { super("The GPU setting was changed somewhere else while this was being checked. That newer choice was kept."); }
}

function write(settings: { enabled: boolean; devices?: string[]; names?: Record<string, string> }, path: string, revision?: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(settings, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    // Checked last. Detection can take seconds, and another process may have saved meanwhile.
    if (revision !== undefined && gpuRevision(path) !== revision) throw new GpuChoiceSuperseded();
    renameReplacing(temp, path);
  } catch (e) {
    rmSync(temp, { force: true });
    throw e;
  }
}

/** Off never needs detection, and keeps the selection for the next time the GPU is turned on. */
export function saveGpuOff(path = GPU_SETTINGS_PATH): void {
  const { devices, names, problem } = readGpuSettings(path);
  // An empty list is not a valid selection, so it reads back as "unknown" rather than "every GPU".
  write({ enabled: false, ...(problem ? { devices: [] } : devices ? { devices } : {}), ...(names ? { names } : {}) }, path);
}

/** `revision`: from `gpuRevision` when the owner chose, before any detection. */
export function saveGpuOn(selection: GpuSelection, revision: string, path = GPU_SETTINGS_PATH): void {
  write({ enabled: true, ...selection }, path, revision);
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
const PLANNED: Partial<Record<GpuBackend, string>> = { vulkan: "Vulkan", metal: "Metal" };

/** Rows as the platform code finds them. `finish` decides what this release can do with each. */
type Row = Omit<GpuDevice, "usableBackend">;
function finish(row: Row): GpuDevice {
  const usableBackend = row.candidateBackends.find(b => IMPLEMENTED_BACKENDS.includes(b)) ?? null;
  const planned = PLANNED[row.candidateBackends[0]];
  return { ...row, usableBackend, ...(usableBackend ? {} : { reason: row.reason ?? `Not usable yet. ${planned} support is planned, and this release runs models on NVIDIA GPUs only` }) };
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

export function gpuStatus(inventory: GpuInventory, settings: GpuSettings, opts: GpuCommandOptions = {}) {
  const blocked = gpuBlockedByEnv(opts.env);
  const permitted = gpuAllowed(settings, { env: opts.env, legacyHelper: opts.helperInstalled });
  return {
    /** The saved choice. null = the owner has not chosen. */
    enabled: settings.enabled ?? null,
    selection: settings.problem ? "unknown" as const : settings.devices ? "custom" as const : "all" as const,
    ...(settings.devices ? { devices: settings.devices } : {}),
    ...(settings.problem ? { settingsProblem: settings.problem } : {}),
    missing: missingGpus(inventory.gpus, settings),
    /** What applies in a new process started with this environment. */
    permitted,
    permittedBy: !permitted ? null : settings.enabled === undefined ? "hand-installed-helper" as const : "owner" as const,
    blockedByEnvironment: blocked,
    localHelper: opts.helperInstalled === undefined ? "not-in-this-cli" as const : opts.helperInstalled ? "installed" as const : "not-installed" as const,
    acceleration: "not-verified" as const,
    detectionProblems: inventory.problems,
    gpus: inventory.gpus.map(d => ({ ...d, selected: selectedGpus([d], settings).length > 0 })),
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
    "GPUs found on this computer:",
    ...(s.gpus.length ? s.gpus.map((d, i) => `  ${i + 1}. ${d.name} · ${gpuMemoryLabel(d)} · ${d.usableBackend ? "can run the local model" : d.reason}${d.usableBackend && d.selected && s.selection === "custom" ? " · selected" : ""}`)
      : ["  None. Kontinuity works without one."]),
    ...s.detectionProblems.map(p => `  ${p}`),
    ...(s.missing.length ? [`Selected but not available: ${s.missing.map(m => m.name).join(", ")}. No other GPU is used in its place. Pick again with --device or --all.`] : []),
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
  const revision = gpuRevision(path);
  try {
    if (sub === "off") saveGpuOff(path);
    const inventory = await detectGpus(opts.probe);
    if (sub === "on") {
      const selection = resolveGpuRequest(input.all ? "all" : input.devices, inventory.gpus, readGpuSettings(path), { rowNumbers: true });
      if ("error" in selection) return { error: [selection.error, ...inventory.problems, "Nothing changed."].join(" "), code: 2 };
      saveGpuOn(selection, revision, path);
    }
    const status = gpuStatus(inventory, readGpuSettings(path), opts);
    return { text: formatGpuStatus(status), json: status };
  } catch (e) {
    if (e instanceof GpuChoiceSuperseded) return { error: `${e.message} Run the command again if you still want it.`, code: 1 };
    return { error: `Could not save the GPU setting (${(e as NodeJS.ErrnoException).code ?? "unknown error"}) at ${path}.`, code: 1 };
  }
}
