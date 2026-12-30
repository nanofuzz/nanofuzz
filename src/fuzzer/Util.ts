import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";
import * as JSONN from "../Jsonn";
import { CompositeOracle } from "./oracles/CompositeOracle";
import {
  FuzzIoElement,
  FuzzResultCategory,
  FuzzTestResult,
  FuzzValueOrigin,
  WorkerTelemetryItem,
} from "./Types";
import { AbstractRunner } from "./runners/AbstractRunner";

/**
 * Type guard function that returns true if the input object
 * has properties "message" and "stack" typed as string.
 * This function is primarily for checking whether `unknown`
 * exception types have the message and stack fields.
 *
 * @param obj the object to check
 * @returns type guard if `obj` has `message`, `stack`, and `name` properties of type `string`
 */
export function isError(obj: unknown): obj is Error {
  return (
    obj !== undefined &&
    obj !== null &&
    typeof obj === "object" &&
    !Array.isArray(obj) &&
    "message" in obj &&
    "stack" in obj &&
    "name" in obj &&
    typeof obj.message === "string" &&
    typeof obj.stack === "string" &&
    typeof obj.name === "string"
  );
} // fn: isError

/**
 * In-memory cache of normalized file path keys to avoid repeated expensive calls
 * to path.normalize() and platform casing conversions during high-frequency test
 * execution and coverage merging. Capped at 10,000 entries to prevent unbounded memory growth.
 */
const normPathCache = new Map<string, string>();

/**
 * Normalizes a file path string for use as a key (in maps) to avoid cross-platform issues.
 */
export function normalizePathForKey(rawPath: string): string {
  const cached = normPathCache.get(rawPath);
  if (cached !== undefined) {
    return cached;
  }

  let p = rawPath.trim();
  p = path.normalize(p);

  // On Windows, treat paths case-insensitively, but on POSIX, paths
  // are (usually) case sensitive.
  if (process.platform === "win32") {
    p = p.toLowerCase();
  }

  if (normPathCache.size < 10000) {
    normPathCache.set(rawPath, p);
  }

  return p;
} // fn: normalizePathForKey

/*
 * Extracts an error message from an unknown exception value.
 *
 * If the value is an Error-like object (has message and stack),
 * returns the message. Otherwise, stringifies the value using JSONN.
 *
 * @param e the exception value to extract a message from
 *
 * @returns the error message string
 */
export function getErrorMessageOrJson(e: unknown): string {
  return isError(e) ? e.message : JSONN.stringify(e);
} // fn: getErrorMessageOrJson

/**
 * Returns `dir`'s nearest item by traversing ancestor paths or `undefined` if not found.
 *
 * Adapted from: https://github.com/joshrtay/find-mod/blob/master/lib/index.js
 *
 * @param dir path
 * @param item file to find
 * @returns path to closest item (or `undefined`` if not found)
 */
export function findInAncestor(dir: string, item: string): string | undefined {
  while (!fs.existsSync(path.resolve(path.join(dir, item)))) {
    dir = path.resolve(path.join(dir, "..")); // ascend to parent
    if (dir === path.dirname(dir)) {
      return undefined;
    }
  }
  return path.resolve(path.join(dir, item));
} // fn: findInAncestor

/**
 * Returns the nearest item by searching recursively through descendant paths.
 * Returns `undefined` if not found.
 *
 * @param dir path
 * @param item to find
 * @returns path to closest item (or `undefined`` if not found)
 */
export function findInDescendants(
  dir: string,
  item: string
): string | undefined {
  const queue: string[] = [path.resolve(dir)];
  const visited = new Set<string>();

  while (queue.length > 0) {
    const currentDir = queue.shift()!;

    // Check if item exists in the current directory
    const targetPath = path.resolve(path.join(currentDir, item));
    if (fs.existsSync(targetPath)) {
      return targetPath;
    }

    // Add subdirectories to the queue
    try {
      const entries = fs.readdirSync(currentDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory()) {
          const subDir = path.resolve(path.join(currentDir, entry.name));
          // Prevent infinite loops from symlinks
          if (!visited.has(subDir)) {
            visited.add(subDir);
            queue.push(subDir);
          }
        }
      }
    } catch (_e: unknown) {
      // Ignore directories we don't have permission to read
      continue;
    }
  }

  return undefined;
} // fn: findInDescendants

/**
 * Returns true if all oracle judgments of two test results are identical without allocating arrays or stringifying.
 */
export function isSameJudgments(a: FuzzTestResult, b: FuzzTestResult): boolean {
  if (a.passedImplicit !== b.passedImplicit) {
    return false;
  }
  if (a.passedHuman !== b.passedHuman) {
    return false;
  }
  const aVals = a.passedValidators;
  const bVals = b.passedValidators;
  if (aVals.length !== bVals.length) {
    return false;
  }
  for (let i = 0; i < aVals.length; i++) {
    const [aJ] = aVals[i];
    const [bJ] = bVals[i];
    if (aJ !== bJ) {
      return false;
    }
  }
  return true;
} // fn: isSameJudgments

/**
 * Checks whether a candidate reproduces the baseline behavior required for a
 * shrink. The comparison includes every oracle verdict, result category,
 * timeout state, and exception state. When both results are exceptions, their
 * names, messages, panic markers, and normalized causes must also match.
 * Exception stack traces are intentionally excluded because equivalent runs
 * can have different runtime frames.
 *
 * @param baseline The canonical result for the input currently being shrunk.
 * @param candidate The canonical result for a proposed smaller input.
 * @returns True only when both executions preserve the same shrink behavior.
 */
export function isSameShrinkResult(
  baseline: FuzzTestResult,
  candidate: FuzzTestResult
): boolean {
  if (
    !isSameJudgments(baseline, candidate) ||
    baseline.category !== candidate.category ||
    baseline.exception !== candidate.exception ||
    baseline.timeout !== candidate.timeout
  ) {
    return false;
  }

  if (!baseline.exception) return true;

  const baselineDetails = baseline.exceptionDetails;
  const candidateDetails = candidate.exceptionDetails;
  return (
    baselineDetails?.name === candidateDetails?.name &&
    baselineDetails?.message === candidateDetails?.message &&
    baselineDetails?.isPanic === candidateDetails?.isPanic &&
    baselineDetails?.cause?.name === candidateDetails?.cause?.name &&
    baselineDetails?.cause?.message === candidateDetails?.cause?.message &&
    baselineDetails?.cause?.isPanic === candidateDetails?.cause?.isPanic
  );
} // fn: isSameShrinkResult

/**
 * Categorizes the result of a fuzz test according to the available
 * categories defined in ResultType.
 * @param result of the test
 * @returns the category of the result
 */
export function categorizeResult(result: FuzzTestResult): FuzzResultCategory {
  if (result.harnessErrors.length > 0) {
    return "failure"; // Validator or transformer failed
  }
  if (result.skipped) {
    return "skip";
  }

  // Returns the type of bad value: execption, timeout, or badvalue
  const getBadValueType = (result: FuzzTestResult): FuzzResultCategory => {
    if (result.exception) {
      return "exception"; // PUT threw exception
    } else if (result.timeout) {
      return "timeout"; // PUT timedout
    } else {
      return "badValue"; // PUT returned bad value
    }
  };

  // Use the Composite Oracle to render a single judgment from among
  // the various oracles. We describe this in the TerzoN paper:
  //
  // TerzoN: Human-in-the-Loop Software Testing with a Composite Oracle
  // https://doi.org/10.1145/3580446
  //
  // Subsequently, map the judgment to a FuzzResultCategory
  switch (
    CompositeOracle.judge([
      [result.passedValidator, result.passedHuman],
      [result.passedImplicit],
    ])
  ) {
    case "pass":
      return "ok";
    case "fail":
      return getBadValueType(result);
    case "unknown":
      return "disagree";
  }
} // fn: categorizeResult

/**
 * Determines the number of concurrent runner worker processes.
 *
 * In 'auto' mode:
 *  - CLI mode (process.env.BUILD_TARGET === "node-cli"): favors throughput with (cores - 1).
 *  - Non-CLI / IDE mode: favors responsiveness with floor(cores / 2).
 *  - Both modes clamp to total system memory assuming ~100MB per worker with 1024MB safety reserve.
 *  - Minimum of 1 worker is always guaranteed.
 *
 * @param configured configured worker count or "auto"
 * @param isCli whether running in CLI mode
 * @param availableCores optional explicit core count for testing/overrides
 * @param totalMemoryBytes optional explicit total memory in bytes for testing/overrides
 * @returns resolved integer worker count >= 1
 */
export function determineWorkerCount(
  configured: number | "auto" | string,
  isCli: boolean = process.env.BUILD_TARGET === "node-cli",
  availableCores?: number,
  totalMemoryBytes?: number
): number {
  if (typeof configured === "number" && configured >= 1) {
    return Math.floor(configured);
  }
  if (typeof configured === "string" && configured !== "auto") {
    const parsed = parseInt(configured, 10);
    if (!isNaN(parsed) && parsed >= 1) return parsed;
  }

  const cpus =
    availableCores !== undefined
      ? availableCores
      : os.availableParallelism
        ? os.availableParallelism()
        : os.cpus().length;
  const cpuTarget = isCli
    ? Math.max(1, cpus - 1)
    : Math.max(1, Math.floor(cpus / 2));

  // 100 MB memory clamp with 1024 MB OS/IDE safety buffer based on total system memory
  const totalMemMB =
    (totalMemoryBytes !== undefined ? totalMemoryBytes : os.totalmem()) /
    (1024 * 1024);
  const memClamp = Math.max(
    1,
    Math.floor(Math.max(0, totalMemMB - 1024) / 100)
  );

  return Math.max(1, Math.min(cpuTarget, memClamp));
} // fn: determineWorkerCount

/**
 * Gets the input key as a string from an array of `FuzzIoElement`s
 *
 * @param `io` array of `FuzzIoElements`
 * @returns string representation of input key
 */
export function getIoKey(io: FuzzIoElement[]): string {
  return JSONN.stringify(
    io.map((input) => {
      return { value: input.value };
    })
  );
} // fn: getIoKey

/**
/**
 * Normalizes a file path for user-facing display across CLI, Extension, and Tool adapters.
 * Returns a clean relative path (with forward slashes) rooted at the workspace or CWD,
 * falling back to the original path if the relative path is not shorter or traverses out.
 *
 * @param filePath Path to format for display
 * @returns Clean normalized display path (e.g. "src/math.ts")
 */
export function getDisplayPath(filePath: string): string {
  // Normalize backslashes and repair POSIX paths missing leading slash (e.g. "Users/..." or "home/...")
  let normalizedInput = filePath.replace(/\\/g, "/");
  if (
    !normalizedInput.startsWith("/") &&
    (normalizedInput.startsWith("Users/") ||
      normalizedInput.startsWith("home/") ||
      normalizedInput.startsWith("var/") ||
      normalizedInput.startsWith("tmp/") ||
      normalizedInput.startsWith("private/"))
  ) {
    normalizedInput = "/" + normalizedInput;
  }

  let displayPath = normalizedInput;

  // Query workspace relative path when running in VS Code host
  const vs = Reflect.get(globalThis, "vscode");
  if (isVscodeLike(vs)) {
    displayPath = vs.workspace.asRelativePath(normalizedInput, false);
  } else if (
    typeof process !== "undefined" &&
    typeof process.cwd === "function"
  ) {
    // Check direct prefix match after normalizing path separators
    const cwd = process.cwd().replace(/\\/g, "/");
    if (normalizedInput.startsWith(cwd + "/")) {
      displayPath = normalizedInput.slice(cwd.length + 1);
    } else {
      // Fall back to path.relative if shorter and not traversing out
      const rel = path.relative(process.cwd(), normalizedInput);
      if (
        rel &&
        !rel.startsWith("..") &&
        !path.isAbsolute(rel) &&
        rel.length < normalizedInput.length
      ) {
        displayPath = rel;
      }
    }
  }

  // Normalize backslashes to forward slashes for cross-platform display
  return displayPath.replace(/\\/g, "/");
} // fn: getDisplayPath

/**
 * Shape of a VS Code global object providing workspace path resolution.
 */
interface VscodeLike {
  workspace: {
    asRelativePath: (
      filePath: string,
      includeWorkspaceFolder?: boolean
    ) => string;
  };
}

/**
 * Type guard checking if an unknown object provides VS Code workspace path methods.
 */
function isVscodeLike(val: unknown): val is VscodeLike {
  if (val === null || typeof val !== "object" || Array.isArray(val)) {
    return false;
  }
  if (!("workspace" in val)) {
    return false;
  }
  const ws = Reflect.get(val, "workspace");
  if (ws === null || typeof ws !== "object" || Array.isArray(ws)) {
    return false;
  }
  return typeof Reflect.get(ws, "asRelativePath") === "function";
} // fn: isVscodeLike

/**
 * Unwinds the recursive input provenance lineage without altering FuzzValueOrigin.
 *
 * @param origin The input provenance origin object.
 * @param leaderboardProvenance Optional map recording provenance strings for leaderboard ticks.
 * @returns Serialized lineage string showing generator and mutator steps (e.g. "SeedInput->Mutation[replaceOneChar]").
 */
export function resolveFullProvenance(
  origin: FuzzValueOrigin,
  leaderboardProvenance?: Map<number, string>
): string {
  const steps: string[] = [];

  function walk(curr: FuzzValueOrigin): void {
    if (curr.type === "generator") {
      if (curr.generator === "MutationInputGenerator") {
        if (
          curr.tick !== undefined &&
          leaderboardProvenance &&
          leaderboardProvenance.has(curr.tick)
        ) {
          steps.push(leaderboardProvenance.get(curr.tick)!);
        }
        const muts = curr.steps?.mutators?.join(",") || "mutate";
        steps.push(`Mutation[${muts}]`);
      } else if (curr.generator === "UserInputGenerator") {
        steps.push(`CustomGen[${curr.fnName}]`);
      } else if (curr.generator === "AiInputGenerator") {
        steps.push(`AI[${curr.model}]`);
      } else {
        steps.push(curr.generator);
      }
    } else if (curr.type === "transformer") {
      walk(curr.basis.source);
      steps.push(`Transformer[${curr.transformer}]`);
    } else if (curr.type === "user") {
      steps.push("SeedInput");
    } else {
      steps.push(curr.type);
    }
  }

  walk(origin);
  return steps.join("->");
} // fn: resolveFullProvenance

/**
 * Samples and calculates aggregate system CPU utilization across all platforms.
 */
export class CpuSampler {
  private _lastSample?: { idle: number; total: number; time: number };
  private _cachedCpu: number = 0;

  /**
   * Returns the current aggregate system CPU percentage (0–100%).
   * Re-samples at most once every intervalMs (default 1000ms).
   */
  public getCpu(intervalMs: number = 1000): number {
    const now = Date.now();
    const current = this._getTicks();

    if (!this._lastSample) {
      this._lastSample = { ...current, time: now };
      return this._cachedCpu;
    }

    const elapsed = now - this._lastSample.time;
    if (elapsed >= intervalMs) {
      const deltaIdle = current.idle - this._lastSample.idle;
      const deltaTotal = current.total - this._lastSample.total;
      if (deltaTotal > 0) {
        this._cachedCpu = Math.max(
          0,
          Math.min(100, Math.round((1 - deltaIdle / deltaTotal) * 100))
        );
      }
      this._lastSample = { ...current, time: now };
    }

    return this._cachedCpu;
  } // fn: getCpu

  private _getTicks(): { idle: number; total: number } {
    const cpus = os.cpus();
    let idle = 0;
    let total = 0;
    for (const cpu of cpus) {
      for (const time of Object.values(cpu.times)) {
        total += time;
      }
      idle += cpu.times.idle;
    }
    return { idle, total };
  } // fn: _getTicks
} // class: CpuSampler

/**
 * Collects worker telemetry items for an array of test execution runners,
 * optional generator runner, and optional transformer runner.
 *
 * @param workers Execution runners or worker contexts
 * @param userGenRunner Optional user generator runner
 * @param transformRunner Optional transformer runner
 * @returns Array of WorkerTelemetryItem
 */
export function collectWorkerTelemetry(
  workers: readonly (
    | AbstractRunner
    | { id?: number; runner: AbstractRunner }
  )[],
  userGenRunner?: AbstractRunner,
  transformRunner?: AbstractRunner
): WorkerTelemetryItem[] {
  const list: WorkerTelemetryItem[] = [];
  for (let i = 0; i < workers.length; i++) {
    const item = workers[i];
    const runner = item instanceof AbstractRunner ? item : item.runner;
    const id =
      item instanceof AbstractRunner || item.id === undefined
        ? `R${i}`
        : `R${item.id}`;
    list.push(runner.getTelemetry(id, "run"));
  }
  if (userGenRunner) {
    list.push(userGenRunner.getTelemetry("G0", "gen"));
  }
  if (transformRunner) {
    list.push(transformRunner.getTelemetry("T0", "trn"));
  }
  return list;
} // fn: collectWorkerTelemetry
