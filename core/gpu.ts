// Adapted from Keon Kontinuity for the standalone CLI.
/**
 * GPU inventory and this machine's GPU switch (docs/gpu.md). Shared by the Deck and both CLIs.
 *
 * Listing hardware proves nothing about whether a model runs on it: `backends` is what is worth
 * trying, in order. Only a test in the helper process can call a GPU usable.
 *
 * The choice lives in its own file. config.json cannot hold it: the standalone CLI treats that
 * file's existence as an existing connection and refuses to create local memory.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { totalmem } from "node:os";
import { basename, dirname, join } from "node:path";
import { renameReplacing } from "../src/atomic-file.ts";
import { CONFIG_DIR } from "../src/config.ts";

export type GpuVendor = "nvidia" | "amd" | "intel" | "apple" | "unknown";
export type GpuBackend = "cuda" | "vulkan" | "metal";

export interface GpuDevice {
  /** Stable across restarts: NVIDIA UUID, PCI address or Windows device id. */
  id: string;
  name: string;
  vendor: GpuVendor;
  /** Bytes, when the system reports a trustworthy number. */
  memoryBytes?: number;
  /** One pool with system memory (Apple silicon). */
  sharedMemory?: boolean;
  /** Backends worth testing, best first. Empty = not supported on this machine. */
  backends: GpuBackend[];
  /** Why `backends` is empty. */
  reason?: string;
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
  /** Device ids the owner picked. Absent = every usable GPU. */
  devices?: string[];
  test?: GpuTest;
}

export const GPU_SETTINGS_PATH = join(CONFIG_DIR, "gpu.json");

// ---------- the switch ----------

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

/** A damaged file reads as OFF, never as "not chosen": it may have held a "no". */
export function readGpuSettings(path = GPU_SETTINGS_PATH): GpuSettings {
  let text: string;
  try { text = readFileSync(path, "utf8"); }
  catch (e) { return (e as NodeJS.ErrnoException).code === "ENOENT" ? {} : { enabled: false }; }
  try {
    const raw = JSON.parse(text) as Record<string, unknown> | null;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { enabled: false };
    if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") return { enabled: false };
    if (raw.devices !== undefined && !(Array.isArray(raw.devices) && raw.devices.length && raw.devices.every(d => typeof d === "string"))) return { enabled: false };
    const test = parseTest(raw.test);
    return {
      ...(raw.enabled !== undefined ? { enabled: raw.enabled as boolean } : {}),
      ...(raw.devices !== undefined ? { devices: raw.devices as string[] } : {}),
      ...(test ? { test } : {}),
    };
  } catch { return { enabled: false }; }
}

function writeGpuSettings(settings: GpuSettings, path: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(settings, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  renameReplacing(temp, path);
}

/** Choosing different GPUs drops the old test result: it described other hardware. */
export function saveGpuChoice(enabled: boolean, devices?: string[], path = GPU_SETTINGS_PATH): GpuSettings {
  const before = readGpuSettings(path);
  const chosen = enabled ? devices : devices ?? before.devices;
  const same = JSON.stringify(chosen) === JSON.stringify(before.devices);
  const next: GpuSettings = { enabled, ...(chosen?.length ? { devices: chosen } : {}), ...(same && before.test ? { test: before.test } : {}) };
  writeGpuSettings(next, path);
  return next;
}

export function saveGpuTest(test: GpuTest, path = GPU_SETTINGS_PATH): GpuSettings {
  const next = { ...readGpuSettings(path), test };
  writeGpuSettings(next, path);
  return next;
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
  /** Resolves stdout, or undefined when the tool is missing, fails or times out. No shell. */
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
    run: (file, args) => new Promise(resolve => {
      execFile(file, args, { timeout: 8000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
        (error, stdout) => resolve(error ? undefined : stdout));
    }),
    read: path => { try { return readFileSync(path, "utf8").trim(); } catch { return undefined; } },
    list: path => { try { return readdirSync(path); } catch { return []; } },
    real: path => { try { return realpathSync(path); } catch { return undefined; } },
    totalMemory: totalmem(),
  };
}

const MIB = 1024 * 1024;
const NO_BUILD = "No GPU build for this processor yet";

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

async function nvidia(p: GpuProbe): Promise<GpuDevice[]> {
  const args = ["--query-gpu=uuid,name,memory.total", "--format=csv,noheader,nounits"];
  const out = await p.run("nvidia-smi", args) ?? (p.platform === "linux" ? await p.run("/usr/lib/wsl/lib/nvidia-smi", args) : undefined);
  return parseNvidiaSmi(out ?? "").map(d => ({
    ...d, vendor: "nvidia" as const,
    ...(p.arch === "x64" ? { backends: ["cuda", "vulkan"] as GpuBackend[] } : { backends: [], reason: NO_BUILD }),
  }));
}

const PCI_VENDORS: Record<string, GpuVendor> = { "10de": "nvidia", "1002": "amd", "8086": "intel" };

// Registry memory is 64-bit. Win32_VideoController.AdapterRAM is a uint32 and wrong above 4 GB.
const WINDOWS_SCRIPT = `
$ErrorActionPreference='SilentlyContinue'
$reg=@(Get-ChildItem 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}' | ForEach-Object { $k=Get-ItemProperty $_.PSPath; if($k.MatchingDeviceId){ $m=$k.'HardwareInformation.qwMemorySize'; if($m -eq $null){$m=$k.'HardwareInformation.MemorySize'}; if($m -is [byte[]]){ if($m.Length -ge 8){$m=[BitConverter]::ToUInt64($m,0)}elseif($m.Length -ge 4){$m=[BitConverter]::ToUInt32($m,0)}else{$m=$null} }; [pscustomobject]@{match=[string]$k.MatchingDeviceId;memory=[string]$m} } })
$gpu=@(Get-CimInstance Win32_VideoController | ForEach-Object { [pscustomobject]@{name=[string]$_.Name;pnp=[string]$_.PNPDeviceID} })
ConvertTo-Json -Compress -Depth 4 @{gpu=$gpu;reg=$reg}`;

export function parseWindowsAdapters(json: string, arch: string): GpuDevice[] {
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
      ...(arch === "x64" ? { backends: ["vulkan"] as GpuBackend[] } : { backends: [], reason: NO_BUILD }),
    }];
  });
}

async function linuxAdapters(p: GpuProbe): Promise<GpuDevice[]> {
  const found: GpuDevice[] = [];
  for (const card of p.list("/sys/class/drm").filter(n => /^card\d+$/.test(n)).sort()) {
    const dir = `/sys/class/drm/${card}/device`;
    const vendor = PCI_VENDORS[(p.read(`${dir}/vendor`) ?? "").replace(/^0x/, "").toLowerCase()];
    if (!vendor) continue;
    const slot = basename(p.real(dir) ?? card);
    // lspci -mm: slot "class" "vendor" "device" …
    const pci = /^\S+ "[^"]*" "[^"]*" "([^"]*)"/.exec((await p.run("lspci", ["-mm", "-s", slot])) ?? "")?.[1];
    const memory = vendor === "amd" ? Number(p.read(`${dir}/mem_info_vram_total`)) : 0;
    found.push({
      id: slot, vendor, name: clean(pci ?? p.read(`${dir}/product_name`) ?? "") || `${vendor === "intel" ? "Intel" : vendor.toUpperCase()} GPU`,
      ...(memory > 0 ? { memoryBytes: memory } : {}),
      ...(p.arch === "x64" ? { backends: ["vulkan"] as GpuBackend[] } : { backends: [], reason: NO_BUILD }),
    });
  }
  return found;
}

export function parseMacDisplays(json: string, arch: string, totalMemory: number): GpuDevice[] {
  let list: Record<string, unknown>[];
  try { list = (JSON.parse(json) as { SPDisplaysDataType: Record<string, unknown>[] }).SPDisplaysDataType; } catch { return []; }
  if (!Array.isArray(list)) return [];
  return list.map((g, i) => {
    const name = clean(String(g.sppci_model ?? g._name ?? "")) || "GPU";
    const apple = arch === "arm64";
    return {
      id: `${apple ? "apple" : "mac"}-${i}`, name,
      vendor: apple ? "apple" as const : /nvidia/i.test(name) ? "nvidia" as const : /amd|radeon/i.test(name) ? "amd" as const : /intel/i.test(name) ? "intel" as const : "unknown" as const,
      ...(apple ? { memoryBytes: totalMemory, sharedMemory: true, backends: ["metal"] as GpuBackend[] } : { backends: [], reason: NO_BUILD }),
    };
  });
}

/** Runs where the Deck server or CLI runs, never in a browser. Missing tools mean fewer rows, not errors. */
export async function detectGpus(p: GpuProbe = systemGpuProbe()): Promise<GpuDevice[]> {
  if (p.platform === "darwin") return parseMacDisplays(await p.run("system_profiler", ["SPDisplaysDataType", "-json"]) ?? "", p.arch, p.totalMemory);
  if (p.platform !== "win32" && p.platform !== "linux") return [];
  const [smi, others] = await Promise.all([
    nvidia(p),
    p.platform === "win32"
      ? p.run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_SCRIPT]).then(s => parseWindowsAdapters(s ?? "", p.arch))
      : linuxAdapters(p),
  ]);
  // nvidia-smi rows carry the UUID CUDA selects by, so they replace the generic NVIDIA rows.
  return [...smi, ...others.filter(d => d.vendor !== "nvidia" || !smi.length)
    .map(d => d.vendor === "nvidia" ? { ...d, backends: [], reason: "NVIDIA driver tools (nvidia-smi) not found" } : d)];
}

/** Resolve what a person typed: a row number from `kontinuity gpu`, or an id. Undefined = no match. */
export function pickGpus(devices: GpuDevice[], wanted: string[]): GpuDevice[] | undefined {
  const picked = wanted.map(w => /^\d+$/.test(w) ? devices[Number(w) - 1] : devices.find(d => d.id.toLowerCase() === w.toLowerCase()));
  return picked.every(d => d !== undefined) ? [...new Set(picked as GpuDevice[])] : undefined;
}

export function selectedGpus(devices: GpuDevice[], settings: GpuSettings): GpuDevice[] {
  return devices.filter(d => d.backends.length && (!settings.devices || settings.devices.includes(d.id)));
}

export function gpuMemoryLabel(d: GpuDevice): string {
  if (!d.memoryBytes) return "memory unknown";
  return `${Math.round(d.memoryBytes / (1024 * MIB) * 10) / 10} GB${d.sharedMemory ? " shared with the system" : ""}`;
}

export function formatGpus(devices: GpuDevice[], settings: GpuSettings, opts: { env?: NodeJS.ProcessEnv; note?: string } = {}): string {
  const state = gpuBlockedByEnv(opts.env) ? "off for this process (CONTINUITY_GPU)" : settings.enabled === undefined ? "not chosen yet" : settings.enabled ? "on" : "off";
  const t = settings.test;
  return [
    `GPU use: ${state}`,
    ...(devices.length ? devices.map((d, i) => `  ${i + 1}. ${d.name} · ${gpuMemoryLabel(d)} · ${d.backends.length ? d.backends.join(" or ") : d.reason}${settings.devices?.includes(d.id) ? " · selected" : ""}`)
      : ["  No supported GPU found. Kontinuity works without one."]),
    ...(t ? [t.ok ? `Last test: passed on ${t.backend}${t.briefMs !== undefined ? ` in ${Math.round(t.briefMs)} ms` : ""} (${t.at.slice(0, 10)})` : `Last test: failed (${t.reason ?? "unknown reason"})`]
      : devices.some(d => d.backends.length) ? ["Not tested yet. Finding a GPU does not prove it can run a model."] : []),
    ...(opts.note ? [opts.note] : []),
  ].join("\n");
}

/** The `gpu` command both CLIs share. Returns text + JSON, or a usage error. */
export async function gpuCommand(rest: string[], opts: { note?: string; path?: string; probe?: GpuProbe; env?: NodeJS.ProcessEnv } = {}): Promise<{ text: string; json: unknown } | { error: string }> {
  const [sub = "status", ...ids] = rest;
  if (!["status", "on", "off"].includes(sub) || (sub !== "on" && ids.length)) return { error: "usage: kontinuity gpu [status | on [--device <number|id>…] | off]" };
  const path = opts.path ?? GPU_SETTINGS_PATH;
  const devices = await detectGpus(opts.probe);
  let settings = readGpuSettings(path);
  if (sub === "off") settings = saveGpuChoice(false, undefined, path);
  if (sub === "on") {
    const picked = ids.length ? pickGpus(devices, ids) : devices.filter(d => d.backends.length);
    if (!picked) return { error: `No GPU matches ${ids.join(", ")}. Run kontinuity gpu to list them.` };
    const unsupported = picked.find(d => !d.backends.length);
    if (unsupported) return { error: `${unsupported.name}: ${unsupported.reason}. Nothing changed.` };
    if (!picked.length) return { error: "No supported GPU found. Nothing changed." };
    settings = saveGpuChoice(true, ids.length ? picked.map(d => d.id) : undefined, path);
  }
  const blocked = gpuBlockedByEnv(opts.env);
  return { text: formatGpus(devices, settings, { env: opts.env, note: opts.note }), json: { ...settings, blockedByEnvironment: blocked, gpus: devices, settingsPath: path } };
}

