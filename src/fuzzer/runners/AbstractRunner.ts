import { AbstractHost } from "./AbstractHost";
import {
  FuzzCoverageHitsMap,
  RunnerInput,
  RunnerResult,
  RunnerResultItem,
  TypeHint,
  ValidatorResult,
} from "./Types";
import { isRunnerResultItem, normalizeValidatorsMap } from "./Util";

/**
 * Abstract test runner class
 */
export abstract class AbstractRunner {
  protected readonly _name: string;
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
   * Optional coverage info captured during test runner initialization or execution.
   */
  public get coverageInfo(): FuzzCoverageHitsMap | undefined {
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
   * @param `inputs` test inputs
   * @param timeout  timeout threshold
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
    let started = false;
    try {
      await this._beforeRun();
      started = true;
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
      const payloadContext = await this._ingestHostPayload(payload);
      const { rawResults, resultSeq, hostValidators } =
        this._extractHostResults(payload, seq);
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
        return this._transformRunResult(
          item,
          hostValidators,
          payload,
          payloadContext
        );
      });

      if (results.length !== repetitions) {
        throw new Error(
          `Runner "${this.name}" returned ${results.length} results, expected ${repetitions}`
        );
      }

      const result: RunnerResult = { results, seq: resultSeq, env: {} };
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
      if (started) {
        await this._afterRun();
      }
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
    return 500;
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
    hostValidators?: Record<string, ValidatorResult>;
  } {
    if (
      typeof payload !== "object" ||
      payload === null ||
      !("results" in payload) ||
      !Array.isArray(payload.results)
    ) {
      if (this._allowsSingleResultPayload() && isRunnerResultItem(payload)) {
        return { rawResults: [payload], resultSeq: fallbackSeq };
      }
      throw new Error(
        `Runner "${this.name}" did not return valid results array`
      );
    }

    const resultSeq =
      "seq" in payload && typeof payload.seq === "number"
        ? payload.seq
        : fallbackSeq;
    const hostValidators =
      "validators" in payload && payload.validators
        ? normalizeValidatorsMap(payload.validators)
        : undefined;
    return { rawResults: payload.results, resultSeq, hostValidators };
  } // fn: _extractHostResults

  protected _allowsSingleResultPayload(): boolean {
    return false;
  } // fn: _allowsSingleResultPayload

  protected _transformRunResult(
    item: RunnerResultItem,
    hostValidators: Record<string, ValidatorResult> | undefined,
    _payload: unknown,
    _payloadContext: unknown
  ): RunnerResultItem {
    const validators = item.validators
      ? normalizeValidatorsMap(item.validators)
      : hostValidators;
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
