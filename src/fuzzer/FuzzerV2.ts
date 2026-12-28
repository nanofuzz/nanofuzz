import * as fs from "fs";
import * as Config from "../Config";
import * as JSONN from "../Jsonn";
import { deepFreeze } from "../Util";
import { ArgDef } from "./analysis/ArgDef";
import { FunctionRef } from "./analysis/Types";
import { CompositeInputGenerator } from "./generators/CompositeInputGenerator";
import { GeneratorExhaustedError } from "./generators/Types";
import * as CompilerFactory from "./compilers/CompilerFactory";
import { Instrumenter } from "./compilers/Instrumenter";
import * as ProgramFactory from "./analysis/ProgramFactory";
import { FunctionDef } from "./analysis/FunctionDef";
import {
  BaseMeasureConfig,
  FuzzEnv,
  FuzzExecutionOptions,
  FuzzMode,
  FuzzOptions,
  FuzzPinnedTest,
  FuzzResultCallback,
  FuzzStatusUpdater,
  FuzzStatusObserver,
  FuzzBusyStatusMessage,
  FuzzStopReason,
  FuzzTestResult,
  FuzzTestResults,
  FuzzerFocus,
  InputAndSource,
  TransformedInputAndSource,
} from "./Types";
import { isOptionValid } from "./analysis/Util";
import { CompanionManager } from "./analysis/CompanionManager";
import { MeasureFactory } from "./measures/MeasureFactory";
import { RunnerFactory } from "./runners/RunnerFactory";
import { Leaderboard } from "./generators/Leaderboard";
import {
  collectWorkerTelemetry,
  getIoKey,
  isError,
  isSameJudgments,
  resolveFullProvenance,
} from "./Util";
import { AbstractProgram } from "./analysis/AbstractProgram";
import { AbstractRunner } from "./runners/AbstractRunner";
import { AbstractMeasure } from "./measures/AbstractMeasure";
import { CoverageMeasure } from "./measures/CoverageMeasure";
import { CompilerStaleness } from "./compilers/Types";
import { FuzzExecutor } from "./FuzzExecutor";
import { FuzzStats } from "./FuzzStats";
import { CoverageHits } from "./runners/Types";

/**
 * FuzzerV2 (Tester) is the modernized, simplified orchestrator for the fuzzer.
 * It coordinates candidate input generation from CompositeInputGenerator, single-test
 * execution via FuzzExecutor, and metric tracking / stop conditions via FuzzStats.
 */
export class FuzzerV2 {
  protected _module: string;
  protected _fnName: string;
  protected _options: FuzzOptions;
  protected _executionOptions: FuzzExecutionOptions;
  protected _program: AbstractProgram;
  protected _function: FunctionDef;
  protected _validators: FunctionRef[] = [];
  protected _transformers: FunctionRef[] = [];
  protected _userGenerators: FunctionRef[] = [];
  protected _measures: AbstractMeasure[];
  protected _covMeasure?: CoverageMeasure;
  protected _leaderboard = new Leaderboard<InputAndSource>();
  protected _allInputs: Map<string, unknown> = new Map();
  protected _state: "init" | "ready" | "running" | "paused" | "crashed" =
    "init";

  protected _compositeInputGenerator: CompositeInputGenerator;
  protected _executor?: FuzzExecutor;
  protected _stats: FuzzStats;
  protected _lastCompiler?: ReturnType<
    (typeof CompilerFactory)["fromSourcefile"]
  >;
  protected _trackProvenance = false;
  protected _leaderboardProvenance: Map<number, string> = new Map();

  // Cooperative Shrink State
  protected _interruptedQueue: {
    candidate: TransformedInputAndSource;
    coverageData?: CoverageHits;
  }[] = [];
  protected _fuzzerFocus: FuzzerFocus = deepFreeze({ mode: "gen" });
  protected _failingResultToShrink?: FuzzTestResult;
  protected _shrinkStartTime = 0;
  protected _savedGeneratorOptions?: FuzzOptions["generators"];

  public constructor(
    module: string,
    fnName: string,
    options: FuzzOptions,
    executionOptions: FuzzExecutionOptions
  ) {
    this._module = require.resolve(module);
    this._fnName = fnName;
    this._executionOptions = structuredClone(executionOptions);

    const normalizedOptions: FuzzOptions = {
      ...options,
      argDefaults: ArgDef.normalizeOptions(options?.argDefaults),
    };

    try {
      this._program = ProgramFactory.fromFile(
        this._module,
        undefined,
        normalizedOptions.argDefaults
      );
    } catch (e: unknown) {
      throw new Error(
        `The program could not be parsed. Please fix the errors and retest.${
          isError(e) ? ` (${e.message})` : ``
        }`,
        { cause: e }
      );
    }

    const fnList = this._program.functions;
    if (!Object.hasOwn(fnList, this._fnName)) {
      if (Object.hasOwn(this._program.functionsNotSupported, this._fnName)) {
        const reason = this._program.functionsNotSupported[this._fnName].reason;
        throw new Error(
          `Function ${this._fnName} in ${this._module} is not supported for reason: ${reason}`
        );
      }
      throw new Error(
        `Could not find function ${this._fnName} in: ${this._module}`
      );
    }
    this._function = fnList[this._fnName];

    this._validators = CompanionManager.getValidators(
      this._program,
      this._function
    );
    this._transformers = CompanionManager.getTransformers(
      this._program,
      this._function
    );
    this._userGenerators = CompanionManager.getUserGenerators(
      this._program,
      this._function
    );

    if (!isOptionValid(normalizedOptions)) {
      throw new Error(
        `Invalid options provided: ${JSONN.stringify(normalizedOptions, null, 2)}`
      );
    }
    this._options = structuredClone(normalizedOptions);

    const optMeasures: Record<string, BaseMeasureConfig> =
      this._options.measures;
    this._measures = MeasureFactory(this._program.lang).filter((m) =>
      m.name in optMeasures ? optMeasures[m.name].enabled : false
    );
    this._covMeasure = this._measures.find(
      (m): m is CoverageMeasure => m instanceof CoverageMeasure
    );

    this._stats = new FuzzStats(
      this._options,
      this._function,
      this._validators,
      this._transformers,
      this._userGenerators,
      this._executionOptions
    );

    this._compositeInputGenerator = new CompositeInputGenerator(
      this._options.generators,
      this._function,
      options.seed,
      this._measures,
      this._leaderboard,
      this._stats.results.stats.generators,
      this._allInputs,
      this._program.src,
      this.getFuzzerFocus.bind(this)
    );

    if (this._executionOptions.precompile) {
      CompilerFactory.fromSourcefile(module)?.compileAsync(module);
    }
  } // fn: constructor

  /**
   * Retrieves the current fuzzer focus.
   *
   * @returns The current fuzzer focus.
   */
  protected getFuzzerFocus(): FuzzerFocus {
    return this._fuzzerFocus;
  } // fn: getFuzzerFocus

  /**
   * Determines whether the compiler or fuzzer options are stale and need to be updated.
   *
   * @param options The fuzzing options to check for staleness.
   * @returns The staleness status of the compiler or fuzzer options.
   */
  public isStale(
    options: FuzzOptions
  ): CompilerStaleness | "optionschanged" | "crashed" {
    if (this._lastCompiler) {
      const compilerIsStale = this._lastCompiler.isStale();
      if (compilerIsStale) {
        return compilerIsStale;
      }
    }

    const retestRelevantOptions = (opt: FuzzOptions): Partial<FuzzOptions> => {
      return {
        measures: opt.measures,
        useProperty: opt.useProperty,
        useImplicit: opt.useImplicit,
        useHuman: opt.useHuman,
      };
    };

    if (
      JSONN.stringify(retestRelevantOptions(options)) !==
      JSONN.stringify(retestRelevantOptions(this._options))
    ) {
      return "optionschanged";
    }

    if (this._state === "crashed") {
      return "crashed";
    }

    return false;
  } // fn: isStale

  /**
   * Sets the fuzzing options for the fuzzer instance.
   * @param options The new fuzzing options to apply.
   */
  public set options(options: FuzzOptions) {
    const normalizedOptions: FuzzOptions = {
      ...options,
      argDefaults: ArgDef.normalizeOptions(options?.argDefaults),
    };

    if (!isOptionValid(normalizedOptions)) {
      throw new Error(
        `Invalid options provided: ${JSONN.stringify(normalizedOptions, null, 2)}`
      );
    }

    if (JSONN.stringify(this._options) !== JSONN.stringify(normalizedOptions)) {
      this._options = structuredClone(normalizedOptions);
      if (this._stats) {
        this._stats.options = this._options;
      }
      this._compositeInputGenerator.options = this._options.generators;
    }
  } // set: options

  /**
   * Retrieves the current environment configuration of the fuzzer.
   */
  public get env(): FuzzEnv {
    return {
      options: structuredClone(this._options),
      executionOptions: structuredClone(this._executionOptions),
      function: this._function,
      validators: structuredClone(this._validators),
      transformers: structuredClone(this._transformers),
      userGenerators: structuredClone(this._userGenerators),
    };
  } // get: env

  /**
   * Retrieves the current execution options.
   */
  public get executionOptions(): FuzzExecutionOptions {
    return structuredClone(this._executionOptions);
  } // get: executionOptions

  /**
   * Retrieves the current state of the fuzzer.
   */
  public get state(): typeof this._state {
    return this._state;
  } // fn: state

  /**
   * Retrieves the active worker count.
   */
  public get workerCount(): number {
    return 1;
  } // get: workerCount

  /**
   * Retrieves the fuzzer engine version.
   */
  public get engine(): "v2" {
    return "v2";
  } // fn: engine

  /**
   * Executes the fuzzing run and returns the finalized results.
   *
   * @param injectTests An array of pinned tests to inject into the fuzzing run.
   * @param mode The fuzzing mode to use for this run.
   * @param observer Optional status observer to receive status updates.
   * @param cancelFn Optional function to determine if the fuzzing run should be canceled.
   * @param onResultFn Optional callback function to receive individual test results.
   * @returns A promise that resolves with the fuzz test results.
   */
  public async test(
    injectTests: FuzzPinnedTest[] = [],
    mode: FuzzMode = { gen: true },
    observer?: FuzzStatusObserver,
    cancelFn: () => boolean = () => false,
    onResultFn?: FuzzResultCallback
  ): Promise<FuzzTestResults> {
    const state = this.state;
    if (!(state === "init" || state === "paused")) {
      throw new Error(
        `Testing cannot be started or resumed from state ${state}`
      );
    }

    this._stats.startRun();

    const intervalMs =
      typeof observer?.granularity === "number" && observer.granularity > 0
        ? observer.granularity
        : 0;
    let lastClientUpdateTimestamp = 0;
    let lastPendingPayload: FuzzBusyStatusMessage | undefined = undefined;
    let lastUpdateTimestamp = 0;
    let periodicTimer: ReturnType<typeof setInterval> | undefined = undefined;

    const update: FuzzStatusUpdater = (payload) => {
      lastUpdateTimestamp = performance.now();
      if (payload.type === "testing-complete" && periodicTimer !== undefined) {
        clearInterval(periodicTimer);
        periodicTimer = undefined;
      }
      if (observer) {
        const isMilestone =
          payload.type === "compiling" ||
          payload.type === "instrumenting" ||
          payload.type === "testing-complete";
        const now = performance.now();
        if (isMilestone) {
          if (lastPendingPayload) {
            observer.update({ ...lastPendingPayload });
            lastPendingPayload = undefined;
          }
          lastClientUpdateTimestamp = now;
          observer.update({ ...payload });
        } else if (
          intervalMs <= 0 ||
          now - lastClientUpdateTimestamp >= intervalMs
        ) {
          lastPendingPayload = undefined;
          lastClientUpdateTimestamp = now;
          observer.update({ ...payload });
        } else {
          lastPendingPayload = payload;
        }
      }
    };

    this._executor = await this._initExecutor(injectTests, mode, update);

    let stillInjecting = injectTests.length > 0;
    this._state = "ready";
    lastUpdateTimestamp = performance.now();

    const checkPeriodicUpdate = () => {
      if (
        observer?.heartbeat &&
        this._state === "running" &&
        performance.now() - lastUpdateTimestamp >= 100
      ) {
        const stopCondition = this._stats!.shouldStop(
          this._options,
          this._compositeInputGenerator.nextable() !== false,
          stillInjecting,
          injectTests.length,
          cancelFn(),
          this._fuzzerFocus.mode,
          Boolean(mode.gen),
          {
            generated: this._compositeInputGenerator.inputsGenerated,
            dupes: this._compositeInputGenerator.dupesGenerated,
            sequentialDupes: this._compositeInputGenerator.dupesSequential,
          }
        );
        const pct = typeof stopCondition === "number" ? stopCondition : 100;
        update({
          type: "progress-tick",
          pct,
          stats: this._stats!.currentRun,
          generatorStats: this._stats!.results.stats.generators,
          workers: collectWorkerTelemetry(
            this._executor?.workers ?? [],
            this._executor?.userGenRunner,
            this._executor?.transformRunner
          ),
        });
      }
    };

    if (observer?.heartbeat) {
      periodicTimer = setInterval(checkPeriodicUpdate, 50);
    }

    try {
      this._compositeInputGenerator.cancelFn = () => {
        if (cancelFn()) return true;
        if (this._options.suiteTimeout > 0 && this._stats!.startGenTime > 0) {
          if (
            performance.now() - this._stats!.startGenTime >=
            this._options.suiteTimeout
          ) {
            return true;
          }
        }
        return false;
      };

      this._trackProvenance = Boolean(
        process.env.NANOFUZZ_DYNAMIC_BUG_ELICITATION
      );

      while (true) {
        stillInjecting =
          this._stats.currentRun.counters.inputsInjected < injectTests.length;
        this._state = "running";
        checkPeriodicUpdate();

        const stopCondition = this._stats.shouldStop(
          this._options,
          this._compositeInputGenerator.nextable() !== false,
          stillInjecting,
          injectTests.length,
          cancelFn(),
          this._fuzzerFocus.mode,
          Boolean(mode.gen),
          {
            generated: this._compositeInputGenerator.inputsGenerated,
            dupes: this._compositeInputGenerator.dupesGenerated,
            sequentialDupes: this._compositeInputGenerator.dupesSequential,
          }
        );

        if (typeof stopCondition !== "number") {
          if (this._fuzzerFocus.mode === "shrink") {
            this._exitShrink();
            continue;
          }
          return await this._finalizeRun(stopCondition, update, cancelFn);
        }

        // Prepare measures for next test execution (before transformers & runners execute)
        const initMeasTime = this._executor!.prepareMeasures();

        // If non-injected generation has begun, record startGenTime
        const startGenTime = performance.now();
        if (!stillInjecting && this._stats!.startGenTime === 0) {
          this._stats!.markGenStarted(startGenTime);
        }

        // Fetch candidate input
        let candidate: TransformedInputAndSource;
        let generationCoverageData: CoverageHits | undefined;
        let genTime = 0;

        if (this._interruptedQueue.length > 0) {
          const interrupted = this._interruptedQueue.shift()!;
          candidate = interrupted.candidate;
          generationCoverageData = interrupted.coverageData;
          this._stats.decrementInterrupted();
        } else {
          // Handle async generator wait (e.g. LLM inputs)
          if (this._compositeInputGenerator.nextable() === "soon") {
            const remainingTimeout =
              this._options.suiteTimeout > 0 && this._stats!.startGenTime > 0
                ? Math.max(
                    0,
                    this._options.suiteTimeout -
                      (performance.now() - this._stats!.startGenTime)
                  )
                : undefined;

            if (remainingTimeout !== undefined && remainingTimeout <= 0) {
              continue;
            }

            const waitTimer = setTimeout(() => {
              update({
                type: "waiting-for-generator",
                pendingGenerators:
                  this._compositeInputGenerator.getPendingGeneratorNames(),
                stats: this._stats!.currentRun,
                pct: typeof stopCondition === "number" ? stopCondition : 0,
                generatorStats: this._stats!.results.stats.generators,
                workers: collectWorkerTelemetry(
                  this._executor?.workers ?? [],
                  this._executor?.userGenRunner,
                  this._executor?.transformRunner
                ),
              });
            }, 200);
            try {
              await this._compositeInputGenerator.waitForNextInput(
                remainingTimeout
              );
            } catch (e: unknown) {
              this._state = "crashed";
              if (this._stats) {
                this._stats.results.stopReason = FuzzStopReason.CRASH;
              }
              throw e;
            } finally {
              clearTimeout(waitTimer);
            }
          }

          if (
            this._compositeInputGenerator.nextable() !== "now" &&
            this._compositeInputGenerator.nextable() !== "now!" &&
            !stillInjecting
          ) {
            continue;
          }

          try {
            const generated =
              await this._compositeInputGenerator.nextTransformedWithCoverage();
            candidate = generated.input;
            generationCoverageData = generated.coverageData;
          } catch (e: unknown) {
            if (e instanceof GeneratorExhaustedError) {
              continue;
            }
            this._state = "crashed";
            if (this._stats) {
              this._stats.results.stopReason = FuzzStopReason.CRASH;
            }
            throw e;
          }
          genTime = performance.now() - startGenTime;
        }

        if (!candidate.injected) {
          stillInjecting = false;
          if (this._stats!.startGenTime === 0) {
            this._stats!.markGenStarted(startGenTime);
          }
        }

        // Notify front-end / status update before executing the test
        const currentStopCondition = this._stats!.shouldStop(
          this._options,
          this._compositeInputGenerator.nextable() !== false,
          stillInjecting,
          injectTests.length,
          cancelFn(),
          this._fuzzerFocus.mode,
          Boolean(mode.gen),
          {
            generated: this._compositeInputGenerator.inputsGenerated,
            dupes: this._compositeInputGenerator.dupesGenerated,
            sequentialDupes: this._compositeInputGenerator.dupesSequential,
          }
        );
        const currentPct =
          typeof currentStopCondition === "number" ? currentStopCondition : 100;
        this._notify(candidate, currentPct, update, cancelFn, stillInjecting);

        const provenance =
          this._trackProvenance && candidate
            ? resolveFullProvenance(
                candidate.source,
                this._leaderboardProvenance
              )
            : undefined;

        // Execute single test pipeline: Run -> Oracles -> Measures -> Feedback
        const execution = await this._executor!.execute(
          candidate,
          genTime,
          this._compositeInputGenerator,
          () => {
            return () => !stillInjecting && cancelFn();
          },
          initMeasTime,
          provenance ? { NANOFUZZ_PROVENANCE: provenance } : undefined,
          generationCoverageData
        );

        if (!execution) {
          this._stats.recordInterrupted(candidate);
          this._interruptedQueue.push({
            candidate,
            coverageData: generationCoverageData,
          });
          continue; // Interrupted
        }

        const { result, valTime, measureTime } = execution;

        if (
          this._trackProvenance &&
          result.interestingReasons &&
          result.interestingReasons.length > 0 &&
          provenance
        ) {
          this._leaderboardProvenance.set(candidate.tick, provenance);
        }

        // Record stats and outcomes
        this._stats.record(
          result,
          candidate,
          valTime,
          measureTime,
          this._fuzzerFocus.mode
        );

        // Cooperative shrinking step
        this._shrink(result);

        // Notify result callback
        if (onResultFn) {
          onResultFn(deepFreeze(result));
        }
      }
    } catch (e: unknown) {
      if (cancelFn()) {
        return await this._finalizeRun(FuzzStopReason.PAUSE, update, cancelFn); // <--- Finalize clean results on cancel instead of throwing
      }
      if (this._state === "running") {
        this._state = "crashed";
      }
      throw e;
    } finally {
      this._exitShrink();
      if (periodicTimer !== undefined) {
        clearInterval(periodicTimer);
        periodicTimer = undefined;
      }
      if (this._executor) {
        await this._executor.stop();
      }
    }
  } // fn: test

  /**
   * Initializes the fuzz executor with the given pinned tests, fuzzing mode, and status updater.
   *
   * @param injectTests The list of pinned tests to inject into the fuzzer.
   * @param mode The current fuzzing mode, indicating whether generation is enabled.
   * @param update The status updater function to report progress and messages.
   * @returns A promise that resolves to the initialized fuzz executor.
   */
  protected async _initExecutor(
    injectTests: FuzzPinnedTest[],
    mode: FuzzMode,
    update: FuzzStatusUpdater
  ): Promise<FuzzExecutor> {
    if (mode.gen) {
      this._compositeInputGenerator.permitGenerators();
    } else {
      this._compositeInputGenerator.suppressGenerators();
    }

    const fqSrcFile = fs.realpathSync(this._function.getModule());
    const startCompTime = performance.now();
    this._lastCompiler = CompilerFactory.fromSourcefile(fqSrcFile);
    const mod = this._lastCompiler
      ? this._lastCompiler.compileSync(update)
      : fqSrcFile;
    if (this._stats) {
      this._stats.results.stats.timers.compile =
        performance.now() - startCompTime;
    }

    const instrumentTime = performance.now();
    const targetMod =
      this._lastCompiler instanceof CompilerFactory.TypescriptCompiler
        ? Instrumenter.prepareInstrumentedTree(
            mod,
            this._lastCompiler.getCompiledDependencies(),
            this._measures,
            this._lastCompiler.options.tmpDir,
            update
          )
        : mod;
    if (this._stats) {
      this._stats.results.stats.timers.instrument =
        performance.now() - instrumentTime;
    }

    const runner = RunnerFactory(
      this.env,
      targetMod,
      this._function.getName(),
      { acceptsStaticCoverage: true }
    );
    await runner.onRunStart();

    let transformRunner: ReturnType<typeof RunnerFactory> | undefined;
    if (this.env.options.useTransformer && this.env.transformers.length) {
      transformRunner = RunnerFactory(
        this.env,
        targetMod,
        this.env.transformers[0].name
      );
      await transformRunner.onRunStart();
    }

    let userGenRunner: ReturnType<typeof RunnerFactory> | undefined;
    if (
      this.env.options.generators.UserInputGenerator?.enabled &&
      this.env.userGenerators.length
    ) {
      userGenRunner = RunnerFactory(
        this.env,
        targetMod,
        this.env.userGenerators[0].name
      );
      await userGenRunner.onRunStart();
    }

    this._compositeInputGenerator.onRunStart(
      Boolean(mode.gen),
      injectTests,
      transformRunner,
      this._options,
      userGenRunner
    );

    const workers = [
      {
        id: 0,
        runner,
      },
    ];

    const runners = [runner, transformRunner, userGenRunner].filter(
      (r): r is AbstractRunner => r !== undefined
    );
    this._measures.forEach((m) => {
      m.onRunStart(runners, this.env);
    });

    const injectMap = new Map(injectTests.map((t) => [getIoKey(t.input), t]));

    const getRemainingSuiteTime = (): number => {
      const timeSinceGenStart =
        this._stats && this._stats.currentRun.timers.startGenTime > 0
          ? performance.now() - this._stats.currentRun.timers.startGenTime
          : 0;
      return this._options.suiteTimeout > 0 &&
        this._stats &&
        this._stats.currentRun.timers.startGenTime > 0
        ? Math.max(0, this._options.suiteTimeout - timeSinceGenStart)
        : Infinity;
    };

    return new FuzzExecutor(
      workers,
      transformRunner,
      userGenRunner,
      this._measures,
      this._options,
      this._function,
      this._validators,
      injectMap,
      getRemainingSuiteTime
    );
  } // fn: _initExecutor

  /**
   * Shrinks the given failing fuzz test result if the fuzzer is in shrink mode.
   * Updates the fuzzer focus and manages the shrinking process.
   *
   * @param result The current fuzz test result.
   */
  protected _shrink(result: FuzzTestResult): void {
    if (this._fuzzerFocus.mode === "shrink" && this._failingResultToShrink) {
      const targetFailure = this._failingResultToShrink;

      const sameJudgments = isSameJudgments(result, targetFailure);
      const sameCategory = result.category === targetFailure.category;
      const sameException =
        result.exception === targetFailure.exception &&
        (!result.exception ||
          result.exceptionDetails?.message ===
            targetFailure.exceptionDetails?.message);

      if (sameJudgments && sameCategory && sameException) {
        this._fuzzerFocus = deepFreeze({
          mode: "shrink",
          target: result.inputGenerated,
        });
        targetFailure.input = result.input;
        targetFailure.output = result.output;
        targetFailure.shrinkStep = (targetFailure.shrinkStep ?? 0) + 1;
      }

      const maxShrinkTime = Config.get("nanofuzz.fuzzer.maxShrinkTime", 2000);
      const shrinkTimeElapsed = performance.now() - this._shrinkStartTime;
      const timeExceeded =
        maxShrinkTime > 0 && shrinkTimeElapsed >= maxShrinkTime;
      const stepCapExceeded = (targetFailure.shrinkStep ?? 0) >= 100;
      const noMoreShrinks = this._compositeInputGenerator.nextable() === false;

      if (timeExceeded || stepCapExceeded || noMoreShrinks) {
        this._exitShrink();
      }
    } else {
      const isFailingResult =
        result.category === "badValue" ||
        result.category === "exception" ||
        result.category === "timeout";

      const shouldShrinkTrigger =
        isFailingResult &&
        this._options.maxFailures === 1 &&
        Config.get("nanofuzz.fuzzer.shrinkFailures", true) &&
        !result.inputGenerated.injected &&
        this._function.getArgDefs().length > 0;

      if (shouldShrinkTrigger) {
        this._failingResultToShrink = result;
        this._failingResultToShrink.shrinkStep = 0;
        this._shrinkStartTime = performance.now();
        this._savedGeneratorOptions = structuredClone(this._options.generators);

        this._fuzzerFocus = deepFreeze({
          mode: "shrink",
          target: result.inputGenerated,
        });

        this._compositeInputGenerator.options = {
          RandomInputGenerator: { enabled: false },
          MutationInputGenerator: { enabled: true },
          AiInputGenerator: { enabled: false },
          UserInputGenerator: { enabled: false },
        };
      }
    }
  } // fn: _shrink

  /**
   * Exits the shrinking mode and restores the previous generator options.
   */
  protected _exitShrink(): void {
    this._fuzzerFocus = deepFreeze({ mode: "gen" });
    if (this._savedGeneratorOptions) {
      this._compositeInputGenerator.options = this._savedGeneratorOptions;
      this._savedGeneratorOptions = undefined;
    }
    this._failingResultToShrink = undefined;
  } // fn: _exitShrink

  /**
   * Notifies the status updater about the upcoming test and progress.
   *
   * @param candidate The candidate input about to be tested.
   * @param pct The current progress percentage.
   * @param update The status updater function to report progress and msgs.
   * @param cancelFn Optional function to check if the run should be cancelled.
   * @param stillInjecting Indicates if the fuzzer is still injecting inputs.
   */
  protected _notify(
    candidate: TransformedInputAndSource,
    pct: number,
    update: FuzzStatusUpdater,
    cancelFn: () => boolean = () => false,
    stillInjecting: boolean = false
  ): void {
    update({
      type: "testing",
      fnName: this._function.getName(),
      lang: this._function.getLang(),
      inputs: candidate.value.map((i) => i.value),
      stats: this._stats!.currentRun,
      pct,
      stillInjecting,
      isCancelled: cancelFn(),
      coverage: this._covMeasure?.getBranchCoverageSummary(),
      generatorStats: this._stats!.results.stats.generators,
      workers: collectWorkerTelemetry(
        this._executor?.workers ?? [],
        this._executor?.userGenRunner,
        this._executor?.transformRunner
      ),
      recentFailures: [...this._stats!.recentFailures],
      recentHarnessErrors: [...this._stats!.recentHarnessErrors],
    });
  } // fn: _notify

  /**
   * Finalizes the fuzzing run by stopping the executor, collecting diagnostics,
   * and updating the status.
   *
   * @param stopReason The reason why the fuzzing run is stopping.
   * @param update The status updater function to report progress and msgs.
   * @param cancelFn Optional function to check if the run should be cancelled.
   * @returns A promise that resolves to the final fuzz test results.
   */
  protected async _finalizeRun(
    stopReason: FuzzStopReason,
    update: FuzzStatusUpdater,
    cancelFn: () => boolean = () => false
  ): Promise<FuzzTestResults> {
    const results = this._stats!.finalize(stopReason);

    results.interesting.inputs =
      this._compositeInputGenerator.getInterestingInputs();

    this._measures.forEach((e) => {
      e.onRunEnd(results);
    });
    await this._compositeInputGenerator.onRunEnd(results);

    if (this._executor) {
      await this._executor.stop();
    }

    update({
      type: "testing-complete",
      cancelled: cancelFn(),
      pct: 100,
      stats: this._stats!.currentRun,
      recentFailures: [...(this._stats?.recentFailures ?? [])],
      recentHarnessErrors: [...(this._stats?.recentHarnessErrors ?? [])],
    });

    this._leaderboardProvenance.clear();
    this._trackProvenance = false;
    this._state = "paused";
    return results;
  } // fn: _finalizeRun

  /**
   * Retrieves diagnostic messages from the input generator.
   *
   * @returns An array of diagnostic messages from the input generator.
   */
  public getInputGeneratorDiagnostics(): string[] {
    return this._compositeInputGenerator.getDiagnostics();
  } // fn: getInputGeneratorDiagnostics
} // class: FuzzerV2
