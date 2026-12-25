import { WorkerKind, WorkerRestartEvent, WorkerTelemetryItem } from "../Types";
import { AbstractHost } from "./AbstractHost";
import { HostWatchdog } from "./HostWatchdog";
import { RunnerCoverage, RunnerResult } from "./Types";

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
   * @param env optional extra environment variables
   * @param repetitions number of times to execute the function in-host (defaults to 1)
   */
  public abstract run(
    inputs: unknown[],
    timeout?: number,
    validators?: string[],
    env?: Record<string, string>,
    repetitions?: number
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

export * from "./Types";
