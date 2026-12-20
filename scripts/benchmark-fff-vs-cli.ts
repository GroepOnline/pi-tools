#!/usr/bin/env bun
/**
 * benchmark-fff-vs-cli.ts — cold/warm search benchmark: in-process FFF vs CLI subprocesses.
 *
 * Baseline (no OpenCode plugin tools): `rg -l` and `fd` run as separate processes.
 * FFF lanes use the native SDK in-process and compare smart-case literal grep against
 * `rg -F -l`, plus fuzzy file search against `fd -F -i`. Every lane records per-query
 * samples, a correctness set, versions, and the workload revision.
 *
 * "Cold" means first invocation in this process/run (OS page cache is not dropped;
 * that needs root) or a freshly built in-memory index. "Warm" means repeated calls.
 * Run with `--order fff-first` to measure the FFF index before the baseline touches
 * the page cache.
 *
 * Usage:
 *   bun scripts/benchmark-fff-vs-cli.ts [--workload DIR] [--warm N] [--index-reps N]
 *     [--out FILE] [--order baseline-first|fff-first] [--skip-fd] [--skip-fff]
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { cpus, homedir, totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "..");

const CONTENT_QUERIES = ["waitForScan", "libfff_c", "FileFinder", "frecency", "GrepOptions"];
const FILENAME_QUERIES = ["fff-api", "benchmark-compare", "watcher", "Cargo.toml", "sdk"];
const QUERY_REVISION = createHash("sha256")
  .update(JSON.stringify({ content: CONTENT_QUERIES, filename: FILENAME_QUERIES }))
  .digest("hex")
  .slice(0, 12);

interface Options {
  workload: string;
  warm: number;
  indexReps: number;
  out: string;
  order: "baseline-first" | "fff-first";
  skipFd: boolean;
  skipFff: boolean;
}

interface Sample {
  query: string;
  ms: number;
  resources?: ResourceSample;
}

interface Summary {
  n: number;
  medianMs: number;
  p95Ms: number;
  minMs: number;
  maxMs: number;
  meanMs: number;
}

interface IndexRun {
  createMs: number;
  scanMs: number;
  readyMs: number;
  totalMs: number;
}

interface FffResult<T> {
  ok: true;
  value: T;
}

interface FffFailure {
  ok: false;
  error: string;
}

type Result<T> = FffResult<T> | FffFailure;

interface FffFileItem {
  relativePath: string;
}

interface FffSearchResult {
  items: FffFileItem[];
  totalMatched: number;
  totalFiles: number;
}

interface FffGrepItem {
  relativePath: string;
}

interface FffGrepResult {
  items: FffGrepItem[];
  nextCursor: unknown;
  totalFiles: number;
}

interface FffFinder {
  fileSearch(query: string, options?: Record<string, unknown>): Result<FffSearchResult>;
  grep(query: string, options?: Record<string, unknown>): Result<FffGrepResult>;
  waitForScan(timeoutMs?: number): Promise<Result<boolean>>;
  waitForIndexReady(timeoutMs?: number): Promise<Result<boolean>>;
  destroy(): void;
}

interface FffModule {
  FileFinder: {
    create(options: Record<string, unknown>): Result<FffFinder>;
  };
  binaryExists?: () => boolean;
  findBinary?: () => string | null;
}

interface Sdk {
  module: FffModule;
  source: string;
  version: string;
  nativeLib: string | null;
}

function parseArgs(argv: string[]): Options {
  const options: Options = {
    workload: REPO_ROOT,
    warm: 5,
    indexReps: 3,
    out: join(SCRIPT_DIR, "benchmark-results", "fff-vs-cli.json"),
    order: "baseline-first",
    skipFd: false,
    skipFff: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    const [flag, inline] = arg.split("=", 2);
    const next = () => inline ?? argv[++index];
    if (flag === "--workload") options.workload = resolve(next());
    else if (flag === "--warm") options.warm = Math.max(1, Number(next()));
    else if (flag === "--index-reps") options.indexReps = Math.max(1, Number(next()));
    else if (flag === "--out") options.out = resolve(next());
    else if (flag === "--order") {
      const order = next();
      if (order !== "baseline-first" && order !== "fff-first") {
        throw new Error(`unknown --order: ${order}`);
      }
      options.order = order;
    } else if (flag === "--skip-fd") options.skipFd = true;
    else if (flag === "--skip-fff") options.skipFff = true;
    else if (flag === "--help" || flag === "-h") {
      console.log("Usage: bun scripts/benchmark-fff-vs-cli.ts [--workload DIR] [--warm N] [--index-reps N] [--out FILE] [--order baseline-first|fff-first] [--skip-fd] [--skip-fff]");
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }

  if (!Number.isFinite(options.warm) || !Number.isFinite(options.indexReps)) {
    throw new Error("--warm and --index-reps must be positive numbers");
  }
  return options;
}

function summarize(samples: readonly number[]): Summary {
  if (samples.length === 0) {
    return { n: 0, medianMs: 0, p95Ms: 0, minMs: 0, maxMs: 0, meanMs: 0 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (fraction: number) => sorted[Math.min(sorted.length - 1, Math.ceil(fraction * sorted.length) - 1)] ?? 0;
  const total = sorted.reduce((sum, value) => sum + value, 0);
  return {
    n: sorted.length,
    medianMs: at(0.5),
    p95Ms: at(0.95),
    minMs: sorted[0] ?? 0,
    maxMs: sorted[sorted.length - 1] ?? 0,
    meanMs: total / sorted.length,
  };
}

interface ResourceSample {
  userMs?: number;
  sysMs?: number;
  maxRssKb?: number;
  cpuPctOfWall?: number;
  spawnedProcesses: number;
}

function runSync(cmd: string[], cwd: string): { code: number; stdout: string; stderr: string } {
  const proc = Bun.spawnSync({ cmd, cwd, stdout: "pipe", stderr: "pipe" });
  return {
    code: proc.exitCode ?? -1,
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
  };
}

function readLoadAvg(): { load1: number; load5: number; load15: number } | null {
  try {
    const [a, b, c] = readFileSync("/proc/loadavg", "utf8").trim().split(/\s+/);
    return { load1: Number(a), load5: Number(b), load15: Number(c) };
  } catch {
    return null;
  }
}

function threadCount(): number | null {
  try {
    const status = readFileSync("/proc/self/status", "utf8");
    const m = status.match(/^Threads:\s*(\d+)/m);
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

async function runTimed(
  cmd: string[],
  cwd: string,
): Promise<{ code: number; stdout: string; stderr: string; ms: number; resources: ResourceSample }> {
  const wrapper = `
import json,resource,subprocess,sys,time
argv=sys.argv[1:]
cmd=argv[argv.index("--")+1:] if "--" in argv else argv
try:
  t=time.perf_counter()
  p=subprocess.run(cmd,stdout=subprocess.PIPE,stderr=subprocess.PIPE)
  ms=(time.perf_counter()-t)*1000
  ru=resource.getrusage(resource.RUSAGE_CHILDREN)
  meta={"__bench__":1,"code":p.returncode,"ms":ms,"userMs":ru.ru_utime*1000,"sysMs":ru.ru_stime*1000,"maxRssKb":ru.ru_maxrss,"stderr":p.stderr.decode('utf-8','replace')[:4000]}
  sys.stdout.buffer.write(p.stdout)
except Exception as e:
  meta={"__bench__":1,"code":-1,"ms":0,"stderr":str(e)}
sys.stderr.write("\\n"+json.dumps(meta))
`;
  const start = performance.now();
  const proc = Bun.spawn({
    cmd: ["python3", "-c", wrapper, "--", ...cmd],
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, NO_COLOR: "1" },
  });
  const [stdout, stderrRaw] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  await proc.exited;
  const wallMs = performance.now() - start;
  let meta: { code?: number; ms?: number; userMs?: number; sysMs?: number; maxRssKb?: number; stderr?: string } = {};
  const nl = stderrRaw.lastIndexOf("\n{");
  if (nl >= 0) {
    try {
      const parsed = JSON.parse(stderrRaw.slice(nl + 1)) as typeof meta & { __bench__?: number };
      if (parsed.__bench__ === 1) meta = parsed;
    } catch {
      // keep empty meta; stderrRaw preserved below
    }
  }
  const ms = typeof meta.ms === "number" ? meta.ms : wallMs;
  const userMs = typeof meta.userMs === "number" ? meta.userMs : undefined;
  const sysMs = typeof meta.sysMs === "number" ? meta.sysMs : undefined;
  return {
    code: typeof meta.code === "number" ? meta.code : -1,
    stdout,
    stderr: typeof meta.stderr === "string" ? meta.stderr : stderrRaw,
    ms,
    resources: {
      userMs,
      sysMs,
      maxRssKb: typeof meta.maxRssKb === "number" ? meta.maxRssKb : undefined,
      cpuPctOfWall: userMs !== undefined && sysMs !== undefined && ms > 0 ? ((userMs + sysMs) / ms) * 100 : undefined,
      spawnedProcesses: 1,
    },
  };
}

function parsePaths(stdout: string): Set<string> {
  return new Set(
    stdout
      .split("\n")
      .map((line) => line.trim().replace(/^\.\//, ""))
      .filter(Boolean),
  );
}

function contentArgs(tool: "rg", query: string): string[] {
  const args = [tool, "--hidden", "--color=never", "-F", "-l", "--no-messages", "--glob", "!.git/**"];
  if (query === query.toLowerCase()) args.push("-i");
  args.push("--", query, ".");
  return args;
}

function filenameArgs(tool: "fd", query: string): string[] {
  return [tool, "--type", "f", "--color", "never", "--hidden", "--exclude", ".git", "-F", "-i", "--", query, "."];
}

function packageVersion(file: string): string {
  let dir = dirname(file);
  for (let depth = 0; depth < 5; depth += 1) {
    const candidate = join(dir, "package.json");
    if (existsSync(candidate)) {
      try {
        const value = JSON.parse(readFileSync(candidate, "utf8")) as { version?: string };
        if (value.version) return value.version;
      } catch {
        // Keep walking; a malformed package.json is not this script's problem.
      }
    }
    dir = dirname(dir);
  }
  return "unknown";
}

async function loadSdk(repoRoot: string): Promise<Sdk> {
  const home = homedir();
  const candidates = [
    process.env.FFF_SDK_FILE,
    join(repoRoot, "packages", "fff-bun", "dist", "index.js"),
    join(repoRoot, "packages", "fff-node", "dist", "index.js"),
    join(home, ".pi", "agent", "npm", "node_modules", "@groeponline", "fff-bun", "dist", "index.js"),
    join(home, ".pi", "agent", "npm", "node_modules", "@groeponline", "fff-node", "dist", "index.js"),
    "@groeponline/fff-bun",
    "@groeponline/fff-node",
  ].filter((value): value is string => Boolean(value));

  const failures: string[] = [];
  for (const candidate of candidates) {
    const isPath = candidate.startsWith("/") || candidate.startsWith(".");
    if (isPath && !existsSync(candidate)) {
      failures.push(`${candidate}: not found`);
      continue;
    }
    const specifier = isPath ? pathToFileURL(candidate).href : candidate;
    try {
      const module = (await import(specifier)) as FffModule;
      const nativeLib = module.findBinary?.() ?? null;
      if (module.binaryExists && !module.binaryExists()) {
        failures.push(`${candidate}: binaryExists() is false`);
        continue;
      }
      return {
        module,
        source: candidate,
        version: isPath ? packageVersion(candidate) : "unknown",
        nativeLib,
      };
    } catch (error) {
      failures.push(`${candidate}: ${(error as Error).message}`);
    }
  }

  throw new Error(`FFF SDK unavailable:\n${failures.join("\n")}`);
}

async function openFinder(
  sdk: Sdk,
  workload: string,
  disableMmapCache: boolean,
  timeoutMs = 30_000,
): Promise<{ finder: FffFinder; index: IndexRun }> {
  const start = performance.now();
  const created = sdk.module.FileFinder.create({
    basePath: workload,
    ...(disableMmapCache ? { disableMmapCache: true } : {}),
  });
  const createMs = performance.now() - start;
  if (!created.ok) throw new Error(`FileFinder.create failed: ${created.error}`);
  const finder = created.value;

  const scanStart = performance.now();
  const scanned = await finder.waitForScan(timeoutMs);
  const scanMs = performance.now() - scanStart;
  if (!scanned.ok || scanned.value !== true) {
    finder.destroy();
    throw new Error(`waitForScan failed: ${scanned.ok ? "timeout" : scanned.error}`);
  }

  const readyStart = performance.now();
  const ready = await finder.waitForIndexReady(timeoutMs);
  const readyMs = performance.now() - readyStart;
  if (!ready.ok || ready.value !== true) {
    finder.destroy();
    throw new Error(`waitForIndexReady failed: ${ready.ok ? "timeout" : ready.error}`);
  }

  return {
    finder,
    index: { createMs, scanMs, readyMs, totalMs: performance.now() - start },
  };
}

function grepFiles(finder: FffFinder, query: string): { ms: number; files: Set<string>; totalFiles: number } {
  const start = performance.now();
  const files = new Set<string>();
  let cursor: unknown = null;
  let pages = 0;
  let totalFiles = 0;

  do {
    const result = finder.grep(query, { maxMatchesPerFile: 1, pageSize: 100_000, cursor });
    if (!result.ok) throw new Error(`grep(${query}) failed: ${result.error}`);
    totalFiles = result.value.totalFiles;
    for (const item of result.value.items) files.add(item.relativePath);
    cursor = result.value.nextCursor;
    pages += 1;
  } while (cursor && pages < 100);

  return { ms: performance.now() - start, files, totalFiles };
}

function searchFiles(finder: FffFinder, query: string): { ms: number; files: Set<string>; totalMatched: number } {
  const start = performance.now();
  const result = finder.fileSearch(query, { pageSize: 100 });
  if (!result.ok) throw new Error(`fileSearch(${query}) failed: ${result.error}`);
  return {
    ms: performance.now() - start,
    files: new Set(result.value.items.map((item) => item.relativePath)),
    totalMatched: result.value.totalMatched,
  };
}

async function versionOf(bin: string, args: string[], cwd: string): Promise<string | undefined> {
  const result = await runTimed([bin, ...args], cwd);
  return `${result.stdout}\n${result.stderr}`
    .split("\n")
    .map((line) => line.trim())
    .find(Boolean);
}

function workloadStats(workload: string): { gitTrackedFiles: number | null; diskBytes: number | null } {
  const tracked = runSync(["git", "-C", workload, "ls-files"], workload);
  const gitTrackedFiles = tracked.code === 0 ? tracked.stdout.split("\n").filter(Boolean).length : null;
  const du = runSync(["du", "-sb", "--exclude=.git", workload], dirname(workload));
  const match = du.code === 0 ? du.stdout.match(/^(\d+)/) : null;
  return { gitTrackedFiles, diskBytes: match ? Number(match[1]) : null };
}

function readCpuModel(): string {
  try {
    const cpuinfo = readFileSync("/proc/cpuinfo", "utf8");
    const match = cpuinfo.match(/^model name\s*:\s*(.+)$/m);
    if (match?.[1]) return match[1].trim();
  } catch {
    // Not Linux; fall back to os.cpus().
  }
  return cpus()[0]?.model?.trim() ?? "unknown";
}

function summarizeResources(samples: readonly Sample[]): Record<string, unknown> | null {
  const withRes = samples.filter((s) => s.resources);
  if (withRes.length === 0) return null;
  const cpuPct = withRes.map((s) => s.resources?.cpuPctOfWall ?? 0).filter((v) => Number.isFinite(v));
  const rss = withRes.map((s) => s.resources?.maxRssKb ?? 0).filter((v) => v > 0);
  const spawned = withRes.reduce((n, s) => n + (s.resources?.spawnedProcesses ?? 0), 0);
  const med = (v: number[]) => (v.length ? summarize(v).medianMs : 0);
  return {
    spawnedProcesses: spawned,
    medianCpuPctOfWall: med(cpuPct),
    medianMaxRssKb: med(rss),
    maxMaxRssKb: rss.length ? Math.max(...rss) : 0,
  };
}

function tableRow(label: string, summary: Summary, extra = ""): string {
  const format = (value: number) => value.toFixed(2).padStart(9);
  return `${label.padEnd(30)} ${String(summary.n).padStart(4)} ${format(summary.medianMs)} ${format(summary.p95Ms)} ${format(summary.minMs)} ${format(summary.maxMs)}  ${extra}`;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const workload = resolve(options.workload);
  if (!existsSync(workload)) throw new Error(`workload does not exist: ${workload}`);

  const hasRg = Boolean(Bun.which("rg"));
  const hasFd = !options.skipFd && Boolean(Bun.which("fd"));
  if (!hasRg) throw new Error("rg is required for the baseline lane");
  if (!options.skipFd && !hasFd) console.warn("[bench] fd missing; filename baseline skipped");

  const [sdk, rgVersion, fdVersion] = await Promise.all([
    options.skipFff ? Promise.resolve(null) : loadSdk(REPO_ROOT),
    versionOf("rg", ["--version"], workload),
    hasFd ? versionOf("fd", ["--version"], workload) : Promise.resolve(undefined),
  ]);

  const stats = workloadStats(workload);
  const git = runSync(["git", "-C", workload, "rev-parse", "--short", "HEAD"], workload);
  const branch = runSync(["git", "-C", workload, "rev-parse", "--abbrev-ref", "HEAD"], workload);
  const status = runSync(["git", "-C", workload, "status", "--porcelain"], workload);
  const commit = git.code === 0 ? git.stdout.trim() : "unknown";
  const dirty = status.code === 0 && status.stdout.trim().length > 0;

  const artifact: Record<string, unknown> = {
    schema: 1,
    generatedAt: new Date().toISOString(),
    queryRevision: QUERY_REVISION,
    order: options.order,
    workload: {
      path: workload,
      commit,
      branch: branch.code === 0 ? branch.stdout.trim() : "unknown",
      dirty,
      ...stats,
    },
    queries: { content: CONTENT_QUERIES, filename: FILENAME_QUERIES },
    environment: {
      platform: process.platform,
      arch: process.arch,
      cpu: readCpuModel(),
      cpuCount: cpus().length,
      totalMemBytes: totalmem(),
      loadAvgAtStart: readLoadAvg(),
      harnessPid: process.pid,
      harnessThreadsAtStart: threadCount(),
      bun: Bun.version,
      node: process.version,
      rg: rgVersion,
      fd: fdVersion,
      fff: sdk ? { source: sdk.source, version: sdk.version, nativeLib: sdk.nativeLib } : { skipped: true },
    },
    baseline: {
      pluginTools: "excluded: cli_capabilities/cli_resolve are discovery-only and never part of a search lane",
      lanes: {},
    },
    fff: { lanes: {} },
    correctness: { content: {}, filename: {} },
    caveats: [
      "OS page cache is not dropped; 'first touch' means the first measured invocation in this run.",
      "CLI lanes include process spawn and stdout read; FFF lanes are in-process native calls.",
      "Content lanes compare smart-case literal grep: FFF smartCase vs rg -F -l plus -i for all-lowercase queries.",
      "Filename lanes are informational: FFF fuzzy ranking vs fd fixed-string substring matching.",
      "Process/compute cost: CLI lanes record spawned process count + child CPU/RSS (Linux ru_maxrss KB) per query via python3 resource wrapper; FFF lanes spawn 0 search processes and report harness process.resourceUsage/thread deltas.",
    ],
  };
  const baselineLanes = (artifact.baseline as { lanes: Record<string, unknown> }).lanes;
  const fffLanes = (artifact.fff as { lanes: Record<string, unknown> }).lanes;
  const correctness = artifact.correctness as {
    content: Record<string, unknown>;
    filename: Record<string, unknown>;
  };

  const contentSets: { rg?: Record<string, Set<string>>; fffMmap?: Record<string, Set<string>>; fffNommap?: Record<string, Set<string>> } = {};
  const filenameSets: { fd?: Record<string, Set<string>>; fff?: Record<string, Set<string>> } = {};
  const fffIndexedFiles: number[] = [];

  const runBaselineContent = async (tool: "rg") => {
    const first: Sample[] = [];
    const sets: Record<string, Set<string>> = {};
    for (const query of CONTENT_QUERIES) {
      const result = await runTimed(contentArgs(tool, query), workload);
      if (result.code !== 0 && result.code !== 1) {
        throw new Error(`${tool} ${query} failed (${result.code}): ${result.stderr.slice(0, 200)}`);
      }
      first.push({ query, ms: result.ms, resources: result.resources });
      sets[query] = parsePaths(result.stdout);
    }
    contentSets.rg = sets;
    return first;
  };

  const runWarm = async (argsFor: (query: string) => string[]): Promise<Sample[]> => {
    const samples: Sample[] = [];
    for (let rep = 0; rep < options.warm; rep += 1) {
      for (const query of CONTENT_QUERIES) {
        const result = await runTimed(argsFor(query), workload);
        if (result.code !== 0 && result.code !== 1) {
          throw new Error(`warm lane failed (${result.code}) for ${query}: ${result.stderr.slice(0, 200)}`);
        }
        samples.push({ query, ms: result.ms, resources: result.resources });
      }
    }
    return samples;
  };

  const runBaselineFilename = async (): Promise<{ first: Sample[]; warm: Sample[]; sets: Record<string, Set<string>> }> => {
    const first: Sample[] = [];
    const warm: Sample[] = [];
    const sets: Record<string, Set<string>> = {};
    if (!hasFd) return { first, warm, sets };
    for (const query of FILENAME_QUERIES) {
      const result = await runTimed(filenameArgs("fd", query), workload);
      if (result.code !== 0 && result.code !== 1) {
        throw new Error(`fd ${query} failed (${result.code}): ${result.stderr.slice(0, 200)}`);
      }
      first.push({ query, ms: result.ms, resources: result.resources });
      sets[query] = parsePaths(result.stdout);
    }
    for (let rep = 0; rep < options.warm; rep += 1) {
      for (const query of FILENAME_QUERIES) {
        const result = await runTimed(filenameArgs("fd", query), workload);
        if (result.code !== 0 && result.code !== 1) {
          throw new Error(`fd warm ${query} failed (${result.code})`);
        }
        warm.push({ query, ms: result.ms, resources: result.resources });
      }
    }
    filenameSets.fd = sets;
    return { first, warm, sets };
  };

  const runFffConfig = async (id: "fff-mmap" | "fff-nommap", disableMmapCache: boolean) => {
    const ruStart = typeof process.resourceUsage === "function" ? process.resourceUsage() : null;
    const threadsStart = threadCount();
    const first: Sample[] = [];
    const warm: Sample[] = [];
    const indexRuns: IndexRun[] = [];
    const firstPassSets: Record<string, Set<string>> = {};
    const warmSets: Record<string, Set<string>> = {};

    for (let rep = 0; rep < options.indexReps; rep += 1) {
      const opened = await openFinder(sdk as Sdk, workload, disableMmapCache);
      indexRuns.push(opened.index);
      for (const query of CONTENT_QUERIES) {
        const result = grepFiles(opened.finder, query);
        fffIndexedFiles.push(result.totalFiles);
        first.push({ query, ms: result.ms });
        firstPassSets[query] = result.files;
      }
      opened.finder.destroy();
    }

    const opened = await openFinder(sdk as Sdk, workload, disableMmapCache);
    for (let rep = 0; rep < options.warm; rep += 1) {
      for (const query of CONTENT_QUERIES) {
        const result = grepFiles(opened.finder, query);
        warm.push({ query, ms: result.ms });
        warmSets[query] = result.files;
      }
    }

    if (id === "fff-mmap") {
      const filenameFirst: Sample[] = [];
      const filenameWarm: Sample[] = [];
      for (const query of FILENAME_QUERIES) {
        const result = searchFiles(opened.finder, query);
        filenameFirst.push({ query, ms: result.ms });
        filenameSets.fff ??= {};
        filenameSets.fff[query] = result.files;
      }
      for (let rep = 0; rep < options.warm; rep += 1) {
        for (const query of FILENAME_QUERIES) {
          filenameWarm.push({ query, ms: searchFiles(opened.finder, query).ms });
        }
      }
      fffLanes[`${id}-filename-first`] = {
        kind: "filename",
        samples: filenameFirst,
        summary: summarize(filenameFirst.map((sample) => sample.ms)),
      };
      fffLanes[`${id}-filename-warm`] = {
        kind: "filename",
        samples: filenameWarm,
        summary: summarize(filenameWarm.map((sample) => sample.ms)),
      };
    }

    opened.finder.destroy();

    const asArrays = (sets: Record<string, Set<string>>) =>
      Object.fromEntries(Object.entries(sets).map(([query, files]) => [query, [...files].sort()]));

    const ruEnd = typeof process.resourceUsage === "function" ? process.resourceUsage() : null;
    fffLanes[id] = {
      disableMmapCache,
      spawnedSearchProcesses: 0,
      inProcess: true,
      harnessResourceUsageDelta: ruStart && ruEnd ? {
        userCpuMs: Number(((ruEnd.userCPUTime - ruStart.userCPUTime) / 1000).toFixed(2)),
        systemCpuMs: Number(((ruEnd.systemCPUTime - ruStart.systemCPUTime) / 1000).toFixed(2)),
        maxRssKb: ruEnd.maxRSS,
      } : null,
      harnessThreads: { start: threadsStart, end: threadCount() },
      indexRuns,
      indexSummary: summarize(indexRuns.map((run) => run.totalMs)),
      first: {
        samples: first,
        summary: summarize(first.map((sample) => sample.ms)),
        files: asArrays(firstPassSets),
      },
      warm: {
        samples: warm,
        summary: summarize(warm.map((sample) => sample.ms)),
        files: asArrays(warmSets),
      },
    };
    if (id === "fff-mmap") contentSets.fffMmap = warmSets;
    else contentSets.fffNommap = warmSets;

    return { first, warm, indexRuns, firstPassSets, warmSets };
  };

  const baselineFirst = async () => {
    const rgFirst = await runBaselineContent("rg");
    baselineLanes["rg-content-first"] = { kind: "content", samples: rgFirst, summary: summarize(rgFirst.map((sample) => sample.ms)), resourceSummary: summarizeResources(rgFirst) };
    const rgWarm = await runWarm((query) => contentArgs("rg", query));
    baselineLanes["rg-content-warm"] = { kind: "content", samples: rgWarm, summary: summarize(rgWarm.map((sample) => sample.ms)), resourceSummary: summarizeResources(rgWarm) };

    const fd = await runBaselineFilename();
    if (fd.first.length > 0) {
      baselineLanes["fd-name-first"] = { kind: "filename", samples: fd.first, summary: summarize(fd.first.map((sample) => sample.ms)), resourceSummary: summarizeResources(fd.first) };
      baselineLanes["fd-name-warm"] = { kind: "filename", samples: fd.warm, summary: summarize(fd.warm.map((sample) => sample.ms)), resourceSummary: summarizeResources(fd.warm) };
    }
  };

  if (options.order === "baseline-first") await baselineFirst();

  if (sdk) {
    await runFffConfig("fff-mmap", false);
    await runFffConfig("fff-nommap", true);
  }

  if (options.order === "fff-first") await baselineFirst();

  // Correctness: the baseline rg set is the reference for content; fd is the recall pool for names.
  if (contentSets.rg) {
    for (const query of CONTENT_QUERIES) {
      const reference = contentSets.rg[query] ?? new Set<string>();
      const compare = (candidate: Set<string> | undefined) => {
        if (!candidate) return null;
        return {
          referenceFiles: reference.size,
          candidateFiles: candidate.size,
          equal: reference.size === candidate.size && [...reference].every((path) => candidate.has(path)),
          onlyReference: [...reference].filter((path) => !candidate.has(path)).slice(0, 10),
          onlyCandidate: [...candidate].filter((path) => !reference.has(path)).slice(0, 10),
        };
      };
      const entry = correctness.content as Record<string, unknown>;
      entry[query] = {
        rg: { files: reference.size },
        fffMmap: compare(contentSets.fffMmap?.[query]),
        fffNommap: compare(contentSets.fffNommap?.[query]),
      };
    }
  }

  if (filenameSets.fd && filenameSets.fff) {
    for (const query of FILENAME_QUERIES) {
      const fdSet = filenameSets.fd[query] ?? new Set<string>();
      const fffSet = filenameSets.fff[query] ?? new Set<string>();
      const intersection = [...fdSet].filter((path) => fffSet.has(path));
      const entry = correctness.filename as Record<string, unknown>;
      entry[query] = {
        fdFiles: fdSet.size,
        fffTopFiles: fffSet.size,
        recalled: intersection.length,
        recall: fdSet.size === 0 ? 1 : intersection.length / fdSet.size,
        topHit: fdSet.size > 0 ? intersection.length > 0 : true,
      };
    }
  }

  if (fffIndexedFiles.length > 0) {
    (artifact.workload as Record<string, unknown>).fffIndexedFiles = fffIndexedFiles[fffIndexedFiles.length - 1];
  }

  mkdirSync(dirname(options.out), { recursive: true });
  writeFileSync(options.out, `${JSON.stringify(artifact, null, 2)}\n`);

  console.log(`\nFFF vs CLI — ${workload}`);
  console.log(`commit ${commit}${dirty ? " (dirty)" : ""}  queries ${QUERY_REVISION}  order ${options.order}`);
  console.log(
    `\n${"lane".padEnd(30)} ${"n".padStart(4)} ${"median".padStart(9)} ${"p95".padStart(9)} ${"min".padStart(9)} ${"max".padStart(9)}`,
  );
  const printLane = (label: string, summary: Summary, extra = "") => {
    if (summary.n === 0) return;
    console.log(tableRow(label, summary, extra));
  };

  for (const [id, value] of Object.entries(baselineLanes)) {
    const lane = value as { kind: string; summary: Summary };
    printLane(id, lane.summary, lane.kind);
  }
  for (const [id, value] of Object.entries(fffLanes)) {
    const lane = value as {
      kind?: string;
      summary?: Summary;
      indexSummary?: Summary;
      first?: { summary: Summary };
      warm?: { summary: Summary };
    };
    if (lane.indexSummary && lane.first && lane.warm) {
      printLane(`${id}-index`, lane.indexSummary, "fresh index");
      printLane(`${id}-first`, lane.first.summary, "first query");
      printLane(`${id}-warm`, lane.warm.summary, "steady state");
    } else if (lane.summary) {
      printLane(id, lane.summary, lane.kind ?? "");
    }
  }

  const contentChecks = Object.values(correctness.content as Record<string, { fffMmap: { equal: boolean } | null; fffNommap: { equal: boolean } | null }>);
  const mmapEqual = contentChecks.every((entry) => entry.fffMmap?.equal !== false);
  const nommapEqual = contentChecks.every((entry) => entry.fffNommap?.equal !== false);
  console.log(`\ncontent set equality vs rg: mmap=${mmapEqual ? "ok" : "MISMATCH"} nommap=${nommapEqual ? "ok" : "MISMATCH"}`);
  for (const [query, value] of Object.entries(correctness.filename)) {
    const entry = value as { recall: number; fdFiles: number; fffTopFiles: number };
    console.log(`filename ${query.padEnd(18)} fd=${String(entry.fdFiles).padStart(3)} fffTop=${String(entry.fffTopFiles).padStart(3)} recall=${(entry.recall * 100).toFixed(0)}%`);
  }
  console.log(`\nartifact: ${options.out}`);

  if (!mmapEqual || !nommapEqual) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`[bench] ${(error as Error).message}`);
  process.exitCode = 1;
});
