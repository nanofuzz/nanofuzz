import { FunctionDef } from "./analysis/FunctionDef";
import { FunctionRef } from "./analysis/Types";
import { isArgValueType } from "./analysis/Util";
import { CompositeInputGenerator } from "./generators/CompositeInputGenerator";
import { AbstractMeasure } from "./measures/AbstractMeasure";
import { CoverageMeasure } from "./measures/CoverageMeasure";
import { ExampleOracle } from "./oracles/ExampleOracle";
import { ImplicitOracle } from "./oracles/ImplicitOracle";
import { PropertyOracle } from "./oracles/PropertyOracle";
import { AbstractRunner } from "./runners/AbstractRunner";
import { CoverageHits, RunnerResult, ValidatorResult } from "./runners/Types";
import {
  FuzzOptions,
  FuzzPinnedTest,
  FuzzTestResult,
  TransformedInputAndSource,
} from "./Types";
import { categorizeResult, getIoKey, isError } from "./Util";

/**
 * Encapsulates the execution runners for an isolated worker pipeline.
 */
export interface FuzzWorkerContext {
  id: number;
  runner: AbstractRunner;
}

/**
 * Output from executing a single test on a worker.
 */
export interface FuzzExecutionOutput {
  result: FuzzTestResult;
  exeOutput?: RunnerResult;
  coverageHits: CoverageHits[];
  valTime: number;
  runTime: number;
}

/**
 * FuzzExecutor manages the single-test and multi-worker execution pipeline:
 * target execution, transformer handling, oracle judgments,
 * measurements, and feedback to the input generator.
 */
export class FuzzExecutor {
  protected _workers: FuzzWorkerContext[];
  protected _transformRunner?: AbstractRunner;
  protected _userGenRunner?: AbstractRunner;
  protected _measures: AbstractMeasure[];
  protected _options: FuzzOptions;
  protected _function: FunctionDef;
  protected _validators: FunctionRef[];
  protected _injectMap: Map<string, FuzzPinnedTest>;
  protected _getRemainingSuiteTime: () => number;

  public constructor(
    workers: FuzzWorkerContext[],
    transformRunner: AbstractRunner | undefined,
    userGenRunner: AbstractRunner | undefined,
    measures: AbstractMeasure[],
    options: FuzzOptions,
    functionDef: FunctionDef,
    validators: FunctionRef[],
    injectMap: Map<string, FuzzPinnedTest>,
    getRemainingSuiteTime: () => number
  ) {
    this._workers = workers;
    this._transformRunner = transformRunner;
    this._userGenRunner = userGenRunner;
    this._measures = measures;
    this._options = options;
    this._function = functionDef;
    this._validators = validators;
    this._injectMap = injectMap;
    this._getRemainingSuiteTime = getRemainingSuiteTime;
  } // constructor

  /**
   * Retrieves the list of worker contexts.
   */
  public get workers(): readonly FuzzWorkerContext[] {
    return this._workers;
  } // get: workers

  /**
   * Retrieves the centralized transformer runner, if configured.
   */
  public get transformRunner(): AbstractRunner | undefined {
    return this._transformRunner;
  } // get: transformRunner

  /**
   * Retrieves the centralized user generator runner, if configured.
   */
  public get userGenRunner(): AbstractRunner | undefined {
    return this._userGenRunner;
  } // get: userGenRunner

  /**
   * Retrieves the list of all runners involved in the fuzzing execution pipeline.
   *
   * @returns An array of all active runners.
   */
  public get runners(): AbstractRunner[] {
    return [
      ...this._workers.map((w) => w.runner),
      this._transformRunner,
      this._userGenRunner,
    ].filter((r): r is AbstractRunner => r !== undefined);
  } // get: runners

  /**
   * Starts all active runner processes in parallel.
   */
  public async onRunStart(): Promise<void> {
    await Promise.all(this.runners.map((r) => r.onRunStart()));
  } // fn: onRunStart

  /**
   * Stops all active runner processes in parallel.
   */
  public async stop(): Promise<void> {
    await Promise.all(this.runners.map((r) => r.onRunEnd()));
  } // fn: stop

  /**
   * Prepares measures before input generation / transformation begins.
   *
   * @returns elapsed preparation time in ms
   */
  public prepareMeasures(): number {
    const startMeasTime = performance.now();
    this._measures.forEach((m) => {
      m.onBeforeNextTestExecution();
    });
    return performance.now() - startMeasTime;
  } // fn: prepareMeasures

  /**
   * Executes a single test input candidate on a specific worker:
   * transformer check -> PUT run on worker runner -> oracle evaluation on worker.
   *
   * @param candidate the transformed input and source
   * @param worker the worker context executing this test
   * @param genTime time taken to generate the input
   * @param transformTime time spent transforming the input
   * @param cancelFn cancellation check function
   * @returns FuzzExecutionOutput or undefined if interrupted
   */
  public async runTestOnWorker(
    candidate: TransformedInputAndSource,
    worker: FuzzWorkerContext,
    genTime: number = 0,
    transformTime: number = 0,
    cancelFn?: () => boolean,
    env?: Record<string, string>,
    generationCoverageData?: CoverageHits
  ): Promise<FuzzExecutionOutput | undefined> {
    const result: FuzzTestResult = this._createInitialResult(
      candidate,
      genTime,
      transformTime
    );

    // Handle transformer result if candidate was skipped/errored by transformer
    if (candidate.transformerResult && this._transformRunner) {
      this._handleTransformerResult(
        candidate.transformerResult,
        result,
        this._transformRunner.name
      );
    }

    const coverageHits: CoverageHits[] = generationCoverageData
      ? [generationCoverageData]
      : [];
    if (candidate.transformerResult) {
      for (const item of candidate.transformerResult.results) {
        if (item.coverageData) coverageHits.push(item.coverageData);
      }
    }

    if (result.skipped || result.harnessErrors.length > 0) {
      return { result, coverageHits, valTime: 0, runTime: 0 };
    }

    // Call the PUT via the worker runner
    const validatorNames =
      this._options.useProperty && this._validators.length > 0
        ? this._validators.map((v) => v.name)
        : undefined;

    const startRunTime = performance.now();
    let exeOutput: RunnerResult;
    try {
      const cancelCheck =
        cancelFn && !candidate.injected ? cancelFn : undefined;
      exeOutput = await worker.runner.runWithInterrupt(
        () =>
          worker.runner.run(
            result.input.map((e) => e.value),
            Math.max(this._options.fnTimeout, 0),
            validatorNames,
            env
          ),
        this._getRemainingSuiteTime(),
        cancelCheck
      );
    } catch (e: unknown) {
      if (isError(e) && e.message === "runnerInterrupted") {
        return undefined;
      }

      if (isError(e)) {
        exeOutput = {
          results: [
            {
              tag: "error",
              name: e.name,
              message: e.message,
              stack: e.stack ?? "<no stack>",
            },
          ],
          seq: -1,
          runTime: 0, // Host process died or communication failed; no productive run time
          env: {},
        };
      } else {
        exeOutput = {
          results: [
            {
              tag: "error",
              name: "unknown internal runner error",
              message: "unknown",
              stack: "<no stack>",
            },
          ],
          seq: -1,
          runTime: 0, // Host process died or communication failed; no productive run time
          env: {},
        };
      }
    }
    result.timers.run = performance.now() - startRunTime;
    const runTime = result.timers.run;

    this._applyRunnerOutput(exeOutput, result);

    // Evaluate oracles
    let valTime = 0;
    if (!result.skipped) {
      const startValTime = performance.now();
      this._evaluateOracles(result, exeOutput.results[0]?.validators);
      valTime = performance.now() - startValTime;
    }

    // Collect per-execution coverage hits from input transformation and PUT execution
    for (const item of exeOutput.results) {
      if (item.coverageData) {
        coverageHits.push(item.coverageData);
      }
    }

    return {
      result,
      exeOutput,
      coverageHits,
      valTime,
      runTime,
    };
  } // fn: runTestOnWorker

  /**
   * Synchronously categorizes the result, records coverage hits, and provides feedback to generator.
   *
   * @param result the fuzz test result
   * @param candidate the transformed input candidate
   * @param generator the composite input generator
   * @param coverageHits optional snapshot of runner coverage hits from this execution
   * @returns measurement timing information
   */
  public recordTestFeedback(
    result: FuzzTestResult,
    candidate: TransformedInputAndSource,
    generator: CompositeInputGenerator,
    coverageHits?: CoverageHits[]
  ): { measureTime: number } {
    result.category = categorizeResult(result);

    this.prepareMeasures();
    if (coverageHits) {
      for (const hits of coverageHits) {
        this._measures.forEach((m) => {
          if (m instanceof CoverageMeasure) {
            m.recordHits(hits);
          }
        });
      }
    }

    const startMeasureFeedbackTime = performance.now();
    const measurements = this._measures.map((e) =>
      e.measure(candidate, result)
    );

    result.interestingReasons = generator.onInputFeedback(
      measurements,
      result.timers.run + result.timers.gen,
      candidate
    );
    const measureTime = performance.now() - startMeasureFeedbackTime;
    return { measureTime };
  } // fn: recordTestFeedback

  /**
   * Executes a single test input candidate through the pipeline sequentially on worker 0.
   * (Maintains synchronous compatibility for FuzzerV2).
   *
   * @param candidate the transformed input and source
   * @param genTime time taken to generate the input
   * @param generator the composite input generator
   * @param getEffectiveCancelFn cancellation check function
   * @param initMeasTime time spent preparing measures before generation
   * @param env optional environment variables for the worker runner
   * @returns FuzzExecutionOutput or undefined if interrupted
   */
  public async execute(
    candidate: TransformedInputAndSource,
    genTime: number,
    generator: CompositeInputGenerator,
    getEffectiveCancelFn?: () => (() => boolean) | undefined,
    initMeasTime: number = 0,
    env?: Record<string, string>,
    generationCoverageData?: CoverageHits
  ): Promise<
    { result: FuzzTestResult; valTime: number; measureTime: number } | undefined
  > {
    const worker0 = this._workers[0];
    const cancelFn = getEffectiveCancelFn ? getEffectiveCancelFn() : undefined;
    const exec = await this.runTestOnWorker(
      candidate,
      worker0,
      genTime,
      0,
      cancelFn,
      env,
      generationCoverageData
    );
    if (!exec) {
      return undefined;
    }

    const { measureTime } = this.recordTestFeedback(
      exec.result,
      candidate,
      generator,
      exec.coverageHits
    );

    return {
      result: exec.result,
      valTime: exec.valTime,
      measureTime: measureTime + initMeasTime,
    };
  } // fn: execute

  /**
   * Creates the initial fuzz test result object based on the generated input and its associated metadata.
   *
   * @param candidate The transformed input and source information for the test case.
   * @param genTime The time taken to generate the input.
   * @param transformTime Time taken for input transformation.
   * @returns The initial fuzz test result object.
   */
  protected _createInitialResult(
    candidate: TransformedInputAndSource,
    genTime: number,
    transformTime: number = 0
  ): FuzzTestResult {
    const argDefs = this._function.getArgDefs();

    const result: FuzzTestResult = {
      pinned: false,
      inputGenerated: candidate,
      input: candidate.value.map((e, i) => {
        return {
          name: argDefs[i]?.getName() ?? "?",
          offset: i,
          value: e.value,
          origin: candidate.source,
        };
      }),
      output: [],
      exception: false,
      harnessErrors: [],
      timeout: false,
      skipped: false,
      passedImplicit: "unknown",
      passedHuman: "unknown",
      passedValidator: "unknown",
      passedValidators: [],
      timers: {
        run: 0,
        gen: genTime,
        transform: transformTime,
      },
      category: "ok",
      interestingReasons: [],
    };

    if (candidate.injected) {
      const pinnedTest = this._injectMap.get(getIoKey(result.input));
      if (pinnedTest) {
        result.pinned = Boolean(pinnedTest.pinned);
        if (pinnedTest.expectedOutput) {
          result.expectedOutput = pinnedTest.expectedOutput;
        }
      }
    }

    return result;
  } // fn: _createInitialResult

  /**
   * Handles the result of a transformer applied to the input, updating the fuzz test result accordingly.
   *
   * @param transformerResult The result produced by the transformer.
   * @param result The current fuzz test result object to be updated.
   * @param transformerName The name of the transformer function.
   */
  protected _handleTransformerResult(
    transformerResult: NonNullable<
      TransformedInputAndSource["transformerResult"]
    >,
    result: FuzzTestResult,
    transformerName: string = "transformer"
  ): void {
    const fnName = transformerName;
    const primary = transformerResult.results[0];
    if (!primary) return;
    switch (primary.tag) {
      case "skip":
        result.skipped = true;
        result.skipReason = `(${fnName}) ${primary.message}`;
        break;

      case "timeout":
        result.harnessErrors.push({
          kind: "timeout",
          stage: "transformer",
          fnName,
          message: `Timeout exceeding ${this._options.fnTimeout} ms`,
          display: `(${fnName} timeout)`,
        });
        break;

      case "error": {
        const errMsg = primary.message ?? "";
        const errName = primary.name ?? "";
        if (
          errName === "UnsatisfiedAssumption" ||
          errName === "UnsatisfiedAssumptionError" ||
          errMsg.toLowerCase().startsWith("unsatisfied assumption")
        ) {
          result.skipped = true;
          const cleanMsg = errMsg.replace(/^unsatisfied assumption:\s*/i, "");
          result.skipReason = `(${fnName}) ${cleanMsg}`;
          break;
        }
        result.harnessErrors.push({
          kind: "exception",
          stage: "transformer",
          fnName,
          message: primary.message,
          display: `(${fnName} ${primary.name}) ${primary.message}`,
          stack: primary.stack ?? "<no stack>",
        });
        break;
      }

      case "value":
        break;
    }
  } // fn: _handleTransformerResult

  /**
   * Applies the output from the runner to the fuzz test result, updating its state accordingly.
   *
   * @param exeOutput The output produced by the runner.
   * @param result The current fuzz test result object to be updated.
   */
  protected _applyRunnerOutput(
    exeOutput: RunnerResult,
    result: FuzzTestResult
  ): void {
    const primary = exeOutput.results[0];
    if (!primary) return;
    switch (primary.tag) {
      case "value":
        result.output.push({
          name: "0",
          offset: 0,
          value: isArgValueType(primary.value) ? primary.value : undefined,
          origin: { type: "put" },
        });
        break;
      case "error":
        result.exception = true;
        result.exceptionDisplay = `(${primary.name}) ${primary.message}`;
        result.exceptionDetails = {
          name: primary.name,
          message: primary.message,
          stack: primary.stack,
          isPanic: primary.isPanic,
          cause: primary.cause,
        };
        break;
      case "timeout":
        result.timeout = true;
        break;
      case "skip":
        result.skipped = true;
        result.skipReason = primary.message;
        break;
    }
  } // fn: _applyRunnerOutput

  /**
   * Evaluates the results of the fuzz test against the configured oracles (implicit, human, and property).
   *
   * @param result The current fuzz test result object to be evaluated.
   * @param validatorResults Optional in-host validator results map.
   */
  protected _evaluateOracles(
    result: FuzzTestResult,
    validatorResults?: Record<string, ValidatorResult>
  ): void {
    // IMPLICIT ORACLE
    if (this._options.useImplicit) {
      result.passedImplicit = ImplicitOracle.judge(
        result.timeout,
        result.exception,
        this._function.isVoid(),
        result.output
      );
    }

    // EXAMPLE ORACLE
    if (this._options.useHuman && result.expectedOutput) {
      result.passedHuman = ExampleOracle.judge(
        result.timeout,
        result.exception,
        result.expectedOutput,
        result.output
      );
    }

    // PROPERTY ORACLE
    if (this._options.useProperty && this._validators.length > 0) {
      const { judgments, harnessErrors } = PropertyOracle.mapJudgments(
        validatorResults,
        this._validators,
        this._options.fnTimeout
      );

      result.passedValidators = judgments;
      result.harnessErrors.push(...harnessErrors);
      result.passedValidator = PropertyOracle.summarize(judgments);
    }
  } // fn: _evaluateOracles

  /**
   * Returns active runners for a worker and candidate.
   *
   * @param worker the worker context executing this test
   * @param candidate the transformed input candidate
   * @returns array of active runners
   */
  protected _getActiveRunners(
    worker: FuzzWorkerContext,
    candidate: TransformedInputAndSource
  ): AbstractRunner[] {
    const runners: AbstractRunner[] = [worker.runner];
    if (this._transformRunner && candidate.source.type === "transformer") {
      runners.push(this._transformRunner);
    }
    if (
      this._userGenRunner &&
      candidate.source.type === "generator" &&
      candidate.source.generator === "UserInputGenerator"
    ) {
      runners.push(this._userGenRunner);
    }
    return runners;
  } // fn: _getActiveRunners
} // class: FuzzExecutor
