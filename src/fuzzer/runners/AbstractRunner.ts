import { WorkerKind, WorkerRestartEvent, WorkerTelemetryItem } from "../Types";
import { AbstractHost } from "./AbstractHost";
import { HostWatchdog } from "./HostWatchdog";
import {
  CoverageHitsMap,
  RunnerInput,
  RunnerResult,
  RunnerResultItem,
  TypeHint,
} from "./Types";
import {
  isRunnerResult,
  isRunnerResultItem,
  normalizeValidatorsMap,
} from "./Util";

/**
 * Abstract test runner class
 */
export abstract class AbstractRunner {
  protected readonly _name: string;
  protected _busyTimeMs = 0;
  protected _restarts: WorkerRestartEvent[] = [];
  protected _seq = 0;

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
  public get coverageInfo(): CoverageHitsMap | undefined {
    return undefined;
  } // get: coverageInfo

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
  public async run(
    inputs: unknown[],
    timeout: number | undefined = 0,
    validators: string[] = [],
    env?: Record<string, string>,
    repetitions: number = 1
  ): Promise<RunnerResult> {
    const seq = this._seq++;
    await this._beforeRun();
    try {
      const host = await this._getHost();
      if (!host) {
        throw new Error(`Runner "${this.name}" has no active host`);
      }

      const input = this._createRunInput(
        inputs,
        seq,
        timeout,
        validators,
        env,
        repetitions
      );
      await this._beforeSend(host, input);
      host.sendMessage(this._encodeRunInput(input));

      const responseBuffer = await host.getResponseBuffer(
        this._getHostTimeout(timeout, validators, repetitions)
      );
      const payload = this._decodeRunOutput(responseBuffer);
      await this._ingestHostPayload(payload);
      const { rawResults, resultSeq } = this._extractHostResults(payload, seq);
      const results = rawResults.map((item, index) => {
        if (!isRunnerResultItem(item)) {
          let resultData: string;
          try {
            resultData = JSON.stringify(item);
          } catch {
            resultData = String(item);
          }
          return {
            tag: "error" as const,
            name: "RunnerError",
            message: `Runner "${this.name}" returned invalid result at index ${index}: ${resultData}`,
            source: "host" as const,
          };
        }
        return this._transformRunResult(item);
      });

      if (results.length !== repetitions) {
        throw new Error(
          `Runner "${this.name}" returned ${results.length} results, expected ${repetitions}`
        );
      }

      if (!isRunnerResult(payload)) {
        throw new Error(
          `Runner "${this.name}" returned an invalid host response`
        );
      }
      const runTime = payload.runTime;
      const result: RunnerResult = {
        results,
        seq: resultSeq,
        runTime,
        env: {},
      };
      this.recordBusyTime(result.runTime);
      if (result.seq >= 0 && result.seq !== seq) {
        throw new Error(
          "Internal error: RunnerResult seq# does not match RunnerInput"
        );
      }
      await this._afterRunResult(result);
      return result;
    } catch (error: unknown) {
      return this._handleRunError(error, seq, inputs, validators, repetitions);
    } finally {
      await this._afterRun();
    }
  } // fn: run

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

  protected _createRunInput(
    inputs: unknown[],
    seq: number,
    timeout: number | undefined,
    validators: string[],
    env: Record<string, string> | undefined,
    repetitions: number
  ): RunnerInput {
    const typeHints = this._getTypeHints();
    const collect = this._getCollectOptions();
    return {
      args: inputs,
      seq,
      repetitions,
      timeout: timeout ?? 0,
      validators,
      env: env ?? {},
      ...(typeHints ? { typeHints } : {}),
      ...(collect ? { collect } : {}),
    };
  } // fn: _createRunInput

  protected _getTypeHints(): TypeHint[] | undefined {
    return undefined;
  } // fn: _getTypeHints

  protected _getCollectOptions(): RunnerInput["collect"] {
    return undefined;
  } // fn: _getCollectOptions

  protected _encodeRunInput(_input: RunnerInput): string | Buffer {
    throw new Error(`Runner "${this.name}" does not encode run input`);
  } // fn: _encodeRunInput

  protected _decodeRunOutput(_buffer: Buffer): unknown {
    throw new Error(`Runner "${this.name}" does not decode host output`);
  } // fn: _decodeRunOutput

  protected _getHostTimeout(
    timeout: number | undefined,
    validators: string[],
    repetitions: number
  ): number {
    return timeout && timeout > 0
      ? timeout * (1 + validators.length) * repetitions +
          this._hostTimeoutPadding()
      : Infinity;
  } // fn: _getHostTimeout

  protected _hostTimeoutPadding(): number {
    return 1000;
  } // fn: _hostTimeoutPadding

  protected async _beforeRun(): Promise<void> {
    return;
  } // fn: _beforeRun

  protected async _beforeSend(
    _host: AbstractHost,
    _input: RunnerInput
  ): Promise<void> {
    return;
  } // fn: _beforeSend

  protected async _ingestHostPayload(_payload: unknown): Promise<unknown> {
    return undefined;
  } // fn: _ingestHostPayload

  protected _extractHostResults(
    payload: unknown,
    fallbackSeq: number
  ): {
    rawResults: unknown[];
    resultSeq: number;
  } {
    if (
      typeof payload !== "object" ||
      payload === null ||
      !("results" in payload) ||
      !Array.isArray(payload.results)
    ) {
      throw new Error(
        `Runner "${this.name}" did not return valid results array`
      );
    }

    const resultSeq =
      "seq" in payload && typeof payload.seq === "number"
        ? payload.seq
        : fallbackSeq;
    return { rawResults: payload.results, resultSeq };
  } // fn: _extractHostResults

  protected _transformRunResult(item: RunnerResultItem): RunnerResultItem {
    const validators = item.validators
      ? normalizeValidatorsMap(item.validators)
      : undefined;
    return validators ? { ...item, validators } : item;
  } // fn: _transformRunResult

  protected async _afterRunResult(_result: RunnerResult): Promise<void> {
    return;
  } // fn: _afterRunResult

  protected async _handleRunError(
    error: unknown,
    _seq: number,
    _inputs: unknown[],
    _validators: string[],
    _repetitions: number
  ): Promise<RunnerResult> {
    throw error;
  } // fn: _handleRunError

  protected async _afterRun(): Promise<void> {
    return;
  } // fn: _afterRun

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
