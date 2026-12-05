import { CoverageMapData } from "istanbul-lib-coverage";
import {
  VmGlobals,
  WorkerKind,
  WorkerRestartEvent,
  WorkerTelemetryItem,
} from "../Types";
import { AbstractHost } from "./AbstractHost";
import { HostWatchdog } from "./HostWatchdog";

/**
 * Abstract test runner class
 */
export abstract class AbstractRunner {
  protected readonly _name: string;
  protected _busyTimeMs = 0;
  protected _restarts: WorkerRestartEvent[] = [];

  /**
   * Creates a new test runner for a given module and exported module function.
   *
   * @param `module` loaded program module
   * @param `jsFn` exported function within `module` to call
   */
  public constructor(name: string) {
    this._name = name;
  } // fn: constructor

  /**
   * Returns the runner's name
   */
  public get name(): string {
    return this._name;
  } // get: name

  /**
   * Returns the module/target filename associated with this runner, if any.
   */
  public get filename(): string | undefined {
    return undefined;
  } // get: filename

  /**
   * Returns the PID of the active runner host process if spawned.
   */
  public get pid(): number | undefined {
    return undefined;
  } // get: pid

  /**
   * Cumulative execution time spent inside the runner in milliseconds.
   */
  public get busyTimeMs(): number {
    return this._busyTimeMs;
  } // get: busyTimeMs

  /**
   * Returns current RSS memory usage in MB sampled by HostWatchdog.
   */
  public get memoryMb(): number | undefined {
    return HostWatchdog.getMemoryMb(this.pid);
  } // get: memoryMb

  /**
   * Host restart events recorded for this runner.
   */
  public get restarts(): readonly WorkerRestartEvent[] {
    return this._restarts;
  } // get: restarts

  /**
   * Records execution time spent running on this runner.
   *
   * @param ms Execution duration in milliseconds
   */
  public recordBusyTime(ms: number): void {
    this._busyTimeMs += ms;
  } // fn: recordBusyTime

  /**
   * Records a host process restart event with a reason.
   *
   * @param reason The trigger for the restart
   */
  public recordRestart(reason: string = "error"): void {
    this._restarts.push({ time: Date.now(), reason });
  } // fn: recordRestart

  /**
   * Constructs a telemetry item snapshot for this runner.
   *
   * @param id Worker identifier (e.g., 'R0', 'G0', 'T0')
   * @param kind Worker kind ('run', 'gen', 'trn')
   * @returns Telemetry snapshot
   */
  public getTelemetry(id: string, kind: WorkerKind): WorkerTelemetryItem {
    return {
      id,
      kind,
      busyTimeMs: this._busyTimeMs,
      memoryMb: this.memoryMb,
      restarts: [...this._restarts],
    };
  } // fn: getTelemetry

  /**
   * Optional coverage info captured during test runner initialization or execution.
   */
  public get coverageInfo(): RunnerCoverage | undefined {
    return undefined;
  } // get: coverageInfo

  /**
   * Optional coverage info from the most recent run execution.
   */
  public get lastRunCoverage(): RunnerCoverage | undefined {
    return undefined;
  } // get: lastRunCoverage

  /**
   * Registers a callback to receive coverage hits after test execution.
   *
   * @param `callback` function called when coverage hits are produced
   */
  public onCoverage(_callback: (covData: unknown) => void): void {
    // Default no-op
  } // fn: onCoverage

  /**
   * Called prior to the start of the run
   */
  public onRunStart(): Promise<void> {
    return new Promise((resolve, _reject) => resolve());
  } // fn: onRunStart

  /**
   * Executes the test with a set of inputs and a timeout threshold.
   *
   * @param inputs test inputs
   * @param timeout timeout threshold
   * @param validators optional list of validator function names to execute in-host
   * @param env optional environment variables
   */
  public abstract run(
    inputs: unknown[],
    timeout?: number,
    validators?: string[],
    env?: Record<string, string>
  ): Promise<RunnerResult>;

  /**
   * Executes a runner function with host-level interrupt handling.
   */
  public async runWithInterrupt<T>(
    fn: () => Promise<T>,
    remainingSuiteTime?: number,
    cancelFn?: () => boolean
  ): Promise<T> {
    const host = await this._getHost();
    if (host) {
      return host.runWithInterrupt(fn, remainingSuiteTime, cancelFn);
    }
    return fn();
  } // fn: runWithInterrupt

  /**
   * Internal getter for the runner's host process if one is managed.
   */
  protected async _getHost(): Promise<AbstractHost | undefined> {
    return undefined;
  } // fn: _getHost

  /**
   * Terminates the active worker host process if one is running.
   */
  public abstract killHost(): void;

  /**
   * Called after the end of the run
   */
  public async onRunEnd(): Promise<void> {
    return new Promise((resolve, _reject) => resolve());
  } // fn: onRunEnd
} // class: AbstractRunner

/**
 * Overrides for configuring runner instances.
 */
export interface RunnerOverrides {
  acceptsStaticCoverage?: true;
}

/**
 * Coverage reported for one file in Python.
 */
export type PythonFileCoverageData = {
  executable: number[]; // static: all executable lines
  functions: FunctionInfo[]; // static: all functions
  branches: BranchInfo[]; // static: all branch points
  lines?: number[]; // dynamic: lines executed by this one call
  arcs?: Arc[]; // dynamic: arcs taken by this one call
};

/**
 * Backwards-compatibility alias for PythonFileCoverageData.
 */
export type CoverageInfo = PythonFileCoverageData;

/**
 * Coverage for the entire program under test in Python.
 */
export type PythonCoverageMapData = Record<string, PythonFileCoverageData>;

/**
 * Backwards-compatibility alias for PythonCoverageMapData.
 */
export type FullCoverage = PythonCoverageMapData;

/**
 * Unified runner coverage data: Istanbul CoverageMapData for JS/TS, or PythonCoverageMapData for Python.
 */
export type RunnerCoverage = CoverageMapData | PythonCoverageMapData;

/**
 * A function in the program under test. `lines` holds only the function's own
 * executable lines: coverage.py attributes lines per function, so lines inside
 * a nested function are not charged to its parent.
 */
export type FunctionInfo = {
  name: string; // e.g. "fn" or "Class.method"
  declLine: number; // the `def` line
  startLine: number; // first executable line of the body
  endLine: number; // last executable line of the body
  lines: number[]; // the function's own executable lines
};

/**
 * A branch point: a line with more than one possible exit.
 */
export type BranchInfo = {
  line: number; // the branching line
  exits: BranchExit[]; // every destination it can reach
};

/**
 * One possible exit from a branch. `dest` is the raw arc target, used to match
 * against the arcs actually taken. coverage.py uses non-positive `dest` values
 * to mean "left the enclosing scope"; those have no line of their own, so
 * `line` reports where to display them (the branch line itself).
 */
export type BranchExit = {
  dest: number; // arc target, for matching against `Arc`s
  line: number; // where to display this exit
};

/**
 * Result of evaluating a property validator in-host.
 */
export type ValidatorResult =
  | {
      tag: "value";
      value: unknown;
    }
  | {
      tag: "error";
      name?: string;
      message?: string;
      stack?: string;
    }
  | {
      tag: "timeout";
    }
  | {
      tag: "skip";
      message?: string;
    };

export type RunnerResult = {
  result: (
    | {
        tag: "timeout";
        coverageData?: RunnerCoverage;
        coverageArcs?: Record<string, Arc[]>;
        validators?: Record<string, ValidatorResult>;
      }
    | {
        tag: "error";
        name: string;
        message: string;
        stack?: string;
        source?: "put" | "host"; // if the error originated within the put
        coverageData?: RunnerCoverage;
        coverageArcs?: Record<string, Arc[]>; // arcs taken by this call
        validators?: Record<string, ValidatorResult>;
      }
    | {
        tag: "skip";
        message: string;
        coverageData?: RunnerCoverage;
        coverageArcs?: Record<string, Arc[]>; // arcs taken by this call
        validators?: Record<string, ValidatorResult>;
      }
    | {
        tag: "value";
        value: unknown;
        coverageData?: RunnerCoverage;
        coverageArcs?: Record<string, Arc[]>; // arcs taken by this call
        validators?: Record<string, ValidatorResult>;
      }
  ) & { seq: number; runTime: number };
  env: VmGlobals;
};

export type TypeHint =
  | "uuid"
  | "bytes"
  | "number"
  | "float"
  | "int"
  | "default"
  | { kind: "array"; element: TypeHint }
  | { kind: "set"; element: TypeHint; frozenset?: boolean }
  | { kind: "tuple"; elements: TypeHint[] }
  | { kind: "dictionary"; key: TypeHint; value: TypeHint }
  | { kind: "object"; fields: Record<string, TypeHint> }
  | { kind: "union"; arms: TypeHint[] };

export type RunnerInput = {
  args: unknown[];
  seq: number;
  typeHints?: TypeHint[];
  timeout?: number;
  fnName?: string;
  filename?: string;
  validators?: string[];
  env?: Record<string, string>;
  collect?: {
    coverageData?: true;
    debugData?: true;
  };
};

/**
 * A transition between two lines, as `[from, to]`. Runners that measure branch
 * coverage report which of these a call took.
 */
export type Arc = [number, number];
