import * as Config from "../../Config";
import { AbstractInputGenerator } from "./AbstractInputGenerator";
import { AbstractMeasure, BaseMeasurement } from "../measures/AbstractMeasure";
import { Leaderboard } from "./Leaderboard";
import { GeneratorExhaustedError, NextableStatus, ScoredInput } from "./Types";
import {
  FuzzOptions,
  FuzzPinnedTest,
  FuzzTestResults,
  FuzzTestStats,
  GetFuzzerFocusFn,
  InputAndSource,
  TransformedInputAndSource,
} from "./../Types";
import { FunctionDef } from "../analysis/FunctionDef";
import { InputGeneratorFactory } from "./InputGeneratorFactory";
import { AbstractRunner } from "../runners/AbstractRunner";
import { RunnerResult } from "../runners/Types";
import * as ValueMapper from "../mappers/ValueMapper";
import * as JSONN from "../../Jsonn";
import { AbstractInputScheduler } from "../schedulers/AbstractInputScheduler";
import { SchedulerFactory } from "../schedulers/SchedulerFactory";
import { InputSchedulerType } from "../schedulers/Types";
import { CoverageHits } from "../runners/Types";

/**
 * The Composite Input Generator subsumes multiple types of input generator and biases
 * its selection of which generator to use next based on subsumed generators' progress
 * toward certain measures, which the user weights according to their goals.
 *
 * Such self-adaptation is important because different input generator types have
 * different trade-offs, and these trade-offs may change throughout a testing session.
 * The primary advantage of such an arrangement is that the fuzzer can generate more
 * interesting inputs without relying on the user to decide which particular input
 * generator to use at any particular moment in time.
 *
 * Regardless of an input's generation source, inputs that make more progress toward
 * measures are tracked on a leaderboard, which subsumed input generators may use as
 * a source of interesting inputs to mutate.
 *
 * In the case where the Composite Input Generator is started with no subordinate
 * generators (e.g., it can only produce injected inputs), isAvailable() will return
 * false when the injected inputs are exhausted.
 */
export class CompositeInputGenerator extends AbstractInputGenerator {
  protected _subgens; // Subordinate input generators
  protected _activeSubgens: boolean[] = []; // boolean array of whether subgen is active
  protected _scheduler!: AbstractInputScheduler; // Subgenerator scheduler strategy
  protected _tick = 0; // Number of inputs generated
  protected _ticksLeftInChunk = 0; // Number of input generations remaining in this chunk
  protected _measures: AbstractMeasure[]; // Measures that provide feedback
  protected interestingInputs: ScoredInput[] = []; // List of interesting inputs
  protected _selectedSubgenIndex = -1; // Selected subordinate input generator
  protected _leaderboard; // Interesting inputs
  protected _lastInput?: InputAndSource; // Last input generated
  protected _L = 500; // Lookback window size for history
  protected _chunkSize = 20; // Re-evaluate subgen after _chunkSize inputs generated
  protected _P = 0.1; // Additional chance of subgen exploration
  protected _permitSubgens = true; // Allow generators to produce inputs
  protected _genStats: FuzzTestStats["generators"]; // Generator statistics
  protected _trackCheckpoints = false; // Track checkpoints for statistics
  protected _checkpoints: NonNullable<
    FuzzTestStats["generators"]["CompositeInputGenerator"]
  >["checkpoints"] = []; // status of subgens at selection
  protected _rngSeed?: string; // Seed for pseudo random number generator
  protected _fn: FunctionDef; // Target function
  protected _allInputs: Map<string, unknown>; // Hashed inputs map
  protected _dupesSequential = 0; // Sequential duplicates count
  protected _dupesGenerated = 0; // Duplicates generated count
  protected _inputsGenerated = 0; // Inputs generated count
  protected _maxDupeInputs!: number; // Max sequential duplicates before stopping
  protected _transformRunner?: AbstractRunner; // Input transformer runner
  protected _transformerName?: string; // Active transformer name
  protected _pretransformedInputs: Set<string> = new Set(); // Pre-transformer candidate hashes
  protected _fnTimeout!: number; // Timeout for function/transformer execution
  protected _lastInputSubgenIndex = 0; // Subgen index for last generated input
  protected _cancelFn?: () => boolean; // Call/run-scoped cancellation or budget expiration check
  public static readonly INJECTED = "injected";

  /**
   * Creates a new composite input generator, which subsumes multiple concrete input
   * generators (subgens) and selects which subgen to use next based on each subgen's
   * recent productivity relative to other subgens, as calculated by various measures.
   *
   * @param `options` generator options
   * @param `rngSeed` seed for pseudo random number generator
   * @param `subgens` array of concrete input generators to subsume
   * @param `measures` array of measures used to evaluate relative productivity of the subgens
   * @param `leaderboard` running list of "interesting" inputs, according to the measures
   */
  public constructor(
    options: FuzzOptions["generators"],
    fn: FunctionDef,
    rngSeed: string | undefined,
    measures: AbstractMeasure[],
    leaderboard: Leaderboard<InputAndSource>,
    genStats: FuzzTestStats["generators"],
    allInputs: Map<string, unknown>,
    moduleSrc: string,
    getFuzzerFocus?: GetFuzzerFocusFn
  ) {
    super([], rngSeed);

    this._fn = fn;
    this._allInputs = allInputs;
    this._rngSeed = rngSeed;
    this._measures = measures;

    this._subgens = InputGeneratorFactory(
      options,
      fn,
      rngSeed,
      leaderboard,
      genStats,
      allInputs,
      moduleSrc,
      getFuzzerFocus,
      this._measures
    );
    this._leaderboard = leaderboard;
    this._genStats = genStats;

    this._loadConfig();

    this.options = options;
  } // fn: constructor

  // ---------------------------------------------------------------------------
  // Core Public Generator Contract
  // ---------------------------------------------------------------------------

  /**
   * Returns `now!`, `now`, or `soon` if further inputs may be produced, `false` otherwise.
   */
  public override nextable(): NextableStatus {
    let hasNow = false;
    let hasSoon = false;

    for (let i = 0; i < this._subgens.length; i++) {
      if (!this._activeSubgens[i]) {
        continue;
      }
      const status = this._subgens[i].nextable();
      if (status === "now!") {
        return "now!";
      }
      if (this._permitSubgens) {
        if (status === "now") {
          hasNow = true;
        } else if (status === "soon") {
          hasSoon = true;
        }
      }
    }

    if (hasNow) {
      return "now";
    }
    if (hasSoon) {
      return "soon";
    }
    return false;
  } // fn: isAvailable

  /**
   * Produces the next input (synchronous fast path when no transformer is active).
   *
   * TODO: Remove the next/nextTransformed sync/async split once v1 is retired.
   *
   * @returns the next input, including its source metadata
   */
  public override next(): InputAndSource {
    if (this._transformRunner) {
      throw new Error(
        "CompositeInputGenerator.next() cannot be called when an input transformer is configured. Use nextTransformed() instead."
      );
    }
    return this.nextWithCoverage().input;
  } // fn: next

  /**
   * Produces the next input with transient coverage from its input generator.
   *
   * @returns input and the coverage captured while generating it
   */
  public nextWithCoverage(): {
    input: InputAndSource;
    coverageData?: CoverageHits;
  } {
    if (this._transformRunner) {
      throw new Error(
        "CompositeInputGenerator.nextWithCoverage() cannot be called when an input transformer is configured. Use nextTransformedWithCoverage() instead."
      );
    }

    // Make sure we are permitted to generate inputs
    if (!this.nextable()) {
      throw new GeneratorExhaustedError();
    }

    while (this._permitSubgens || this._hasPrioritySubgen()) {
      if (!this._hasPrioritySubgen() && this._cancelFn?.()) {
        this.suppressGenerators();
        throw new GeneratorExhaustedError();
      }

      if (this.nextable() !== "now" && this.nextable() !== "now!") {
        throw new GeneratorExhaustedError();
      }
      const { candidate, genCost, coverageData } = this._generateCandidate();

      // Injected inputs from SeedInputGenerator bypass the dupe check
      if (candidate.injected) {
        return { input: this._acceptCandidate(candidate), coverageData };
      }

      // Deduplicate against _allInputs
      if (this._isDuplicate(candidate, this._allInputs)) {
        if (this._handleDuplicate(candidate, genCost) || this._cancelFn?.()) {
          if (this._cancelFn?.()) {
            this.suppressGenerators();
          }
          break;
        }
        continue;
      }

      return { input: this._acceptCandidate(candidate), coverageData };
    }

    throw new GeneratorExhaustedError();
  } // fn: nextWithCoverage

  /**
   * Produces the next transformed input (asynchronous path when transformer is active).
   *
   * TODO: Remove the next/nextTransformed sync/async split once v1 is retired.
   *
   * @returns the next transformed input, including its source metadata and transformer result
   */
  public async nextTransformed(): Promise<TransformedInputAndSource> {
    return (await this.nextTransformedWithCoverage()).input;
  } // fn: nextTransformed

  /**
   * Produces the next transformed input with transient generator coverage.
   *
   * @returns transformed input and the coverage captured while generating it
   */
  public async nextTransformedWithCoverage(): Promise<{
    input: TransformedInputAndSource;
    coverageData?: CoverageHits;
  }> {
    // Make sure we are permitted to generate inputs
    if (!this.nextable()) {
      throw new GeneratorExhaustedError();
    }

    while (this._permitSubgens || this._hasPrioritySubgen()) {
      if (!this._hasPrioritySubgen() && this._cancelFn?.()) {
        this.suppressGenerators();
        throw new GeneratorExhaustedError();
      }

      if (this.nextable() === "soon") {
        const ready = await this.waitForNextInput();
        if (!ready) {
          break;
        }
      }

      if (this.nextable() !== "now" && this.nextable() !== "now!") {
        break;
      }

      const {
        candidate: untransformedCandidate,
        genCost,
        selectedSubgen,
        coverageData,
      } = this._generateCandidate();

      // Injected inputs from SeedInputGenerator are always processed and never dupe-skipped or transformed
      if (untransformedCandidate.injected) {
        return {
          input: this._acceptCandidate(untransformedCandidate),
          coverageData,
        };
      }

      // If generator is not transformable (e.g. UserInputGenerator), bypass transformer
      if (!selectedSubgen.isTransformable || !this._transformRunner) {
        if (this._isDuplicate(untransformedCandidate, this._allInputs)) {
          if (
            this._handleDuplicate(untransformedCandidate, genCost) ||
            this._cancelFn?.()
          ) {
            if (this._cancelFn?.()) {
              this.suppressGenerators();
            }
            break;
          }
          if (this._dupesSequential % 500 === 0) {
            await new Promise((resolve) => setImmediate(resolve));
          }
          continue;
        }
        return {
          input: this._acceptCandidate(untransformedCandidate),
          coverageData,
        };
      }

      // Pre-transformer duplicate check (only if transformer is active and generator is transformable)
      if (this._transformRunner && this._fn && this._fn.getArgDefs().length) {
        if (
          this._isDuplicate(untransformedCandidate, this._pretransformedInputs)
        ) {
          if (
            this._handleDuplicate(untransformedCandidate, genCost) ||
            this._cancelFn?.()
          ) {
            if (this._cancelFn?.()) {
              this.suppressGenerators();
            }
            break;
          }
          if (this._dupesSequential % 500 === 0) {
            await new Promise((resolve) => setImmediate(resolve));
          }
          continue;
        }
      }

      // Transform candidate
      const transformRes = await this._transformCandidate(
        untransformedCandidate
      );
      if (transformRes.skip) {
        return {
          input: this._acceptSkippedCandidate(
            untransformedCandidate,
            transformRes.transformerResult,
            genCost
          ),
          coverageData,
        };
      }

      const candidate = transformRes.candidate;

      // Post-transformer duplicate check
      if (this._isDuplicate(candidate, this._allInputs)) {
        if (
          this._handleDuplicate(untransformedCandidate, genCost) ||
          this._cancelFn?.()
        ) {
          if (this._cancelFn?.()) {
            this.suppressGenerators();
          }
          break;
        }
        if (this._dupesSequential % 500 === 0) {
          await new Promise((resolve) => setImmediate(resolve));
        }
        continue;
      }

      // Accounting & return
      return { input: this._acceptCandidate(candidate), coverageData };
    } // while (generate & dupe check inputs)

    throw new GeneratorExhaustedError();
  } // fn: nextTransformedWithCoverage

  /**
   * Waits asynchronously until at least one input becomes available,
   * or until all pending generators finish or fail, or until `timeoutMs` elapses.
   *
   * @param `timeoutMs` optional max time to wait in ms
   */
  public async waitForNextInput(timeoutMs?: number): Promise<boolean> {
    const startTime = performance.now();
    while (this.nextable() === "soon") {
      if (this._cancelFn?.()) {
        this.suppressGenerators();
        break;
      }
      const pendingSubgens = this._subgens.filter(
        (g, i) => this._activeSubgens[i] && g.nextable() === "soon"
      );
      if (pendingSubgens.length > 0) {
        const remaining =
          timeoutMs !== undefined && timeoutMs > 0
            ? Math.max(0, timeoutMs - (performance.now() - startTime))
            : undefined;

        if (remaining !== undefined && remaining <= 0) {
          break;
        }

        const promises: Promise<unknown>[] = pendingSubgens.map((g) =>
          g.waitUntilReady()
        );

        let cancelInterval: NodeJS.Timeout | undefined;
        let timerId: NodeJS.Timeout | undefined;
        const timeoutPromise =
          remaining !== undefined
            ? new Promise<void>((resolve) => {
                timerId = setTimeout(resolve, remaining);
              })
            : undefined;

        try {
          await Promise.race([
            ...promises,
            new Promise<void>((resolve) => {
              cancelInterval = setInterval(() => {
                if (this._cancelFn?.()) {
                  resolve();
                }
              }, 50);
            }),
            ...(timeoutPromise ? [timeoutPromise] : []),
          ]);
        } finally {
          if (cancelInterval !== undefined) clearInterval(cancelInterval);
          if (timerId !== undefined) clearTimeout(timerId);
        }

        if (this._cancelFn?.()) {
          this.suppressGenerators();
          break;
        }
      } else {
        break;
      }
    }
    const status = this.nextable();
    return status === "now" || status === "now!";
  } // fn: waitForNextInput

  // ---------------------------------------------------------------------------
  // Lifecycle & Control
  // ---------------------------------------------------------------------------

  /**
   * Suppress all input generators. Input injection
   * is unaffected.
   */
  public suppressGenerators(): void {
    this._permitSubgens = false;
  } // fn: suppressGenerators

  /**
   * Allow input generators to generate inputs.
   */
  public permitGenerators(): void {
    this._permitSubgens = true;
  } // fn: permitGenerators

  /**
   * Sets the call/run-scoped cancellation or budget expiration check.
   */
  public set cancelFn(fn: (() => boolean) | undefined) {
    this._cancelFn = fn;
  } // property: set cancelFn

  /**
   * Sets the active worker count and propagates to subgenerators.
   */
  public override set workerCount(count: number) {
    super.workerCount = count;
    for (const subgen of this._subgens) {
      subgen.workerCount = count;
    }
  } // property: set workerCount

  /**
   * Updates input generator options and enables/disables
   * input generators accordingly.
   */
  public set options(options: FuzzOptions["generators"]) {
    const _options: Record<string, typeof options.RandomInputGenerator> =
      options; // happify the type checker
    this._activeSubgens = this._subgens.map((m) =>
      m.name in _options ? _options[m.name].enabled : true
    );
  } // property: set options

  /**
   * Loads any configurable parameters using `Config`.
   */
  protected _loadConfig(): void {
    const schedulerType = Config.get<InputSchedulerType>(
      "nanofuzz.generators.scheduler.impl",
      "mab"
    );
    this._L = Config.get<number>(
      "nanofuzz.generators.scheduler.mab.lookback",
      500
    );
    this._chunkSize = Config.get<number>(
      "nanofuzz.generators.compositeChunkSize",
      20
    );
    this._P = Config.get<number>(
      "nanofuzz.generators.scheduler.mab.exploration",
      0.1
    );
    this._trackCheckpoints = Config.get<boolean>(
      "nanofuzz.generators.compositeTrackCheckpoints",
      false
    );

    if (!this._scheduler || this._scheduler.type !== schedulerType) {
      this._scheduler = SchedulerFactory.create(schedulerType, this._rngSeed);
      this._ticksLeftInChunk = 0;
    }
  } // fn: _loadConfig

  /**
   * Applies the input transformer (if configured) to an untransformed candidate input.
   */
  protected async _transformCandidate(
    untransformedCandidate: InputAndSource
  ): Promise<{
    candidate: InputAndSource;
    skip?: boolean;
    transformerResult?: RunnerResult;
  }> {
    if (!this._transformRunner) {
      return { candidate: untransformedCandidate };
    }

    const transformerResult = await this._transformRunner.run(
      structuredClone(untransformedCandidate.value.map((e) => e.value)),
      Math.max(this._fnTimeout, 0)
    );

    const primaryResult = transformerResult.results[0];
    if (primaryResult && primaryResult.tag === "value") {
      const values = primaryResult.value;
      if (Array.isArray(values)) {
        const transformedValue = structuredClone(untransformedCandidate.value);
        let changed = false;
        transformedValue.forEach((e, i) => {
          if (i < values.length) {
            const oldValue = untransformedCandidate.value[i]?.value;
            const newValue = values[i];
            transformedValue[i].value = newValue;

            if (JSONN.stringify(oldValue) !== JSONN.stringify(newValue)) {
              changed = true;
            }
          }
        });

        const transformedCandidate: TransformedInputAndSource = {
          ...untransformedCandidate,
          value: transformedValue,
          source: changed
            ? {
                type: "transformer",
                transformer: this._transformRunner.name,
                basis: {
                  value: structuredClone(untransformedCandidate.value),
                  source: structuredClone(untransformedCandidate.source),
                },
              }
            : untransformedCandidate.source,
          transformerResult,
        };
        return { candidate: transformedCandidate };
      } else {
        const msg = `Transformer returned non-array value: ${JSONN.stringify(
          primaryResult.value
        )}`;
        return {
          candidate: untransformedCandidate,
          skip: true,
          transformerResult: {
            results: [
              {
                tag: "error",
                name: "TransformerError",
                message: msg,
              },
            ],
            seq: transformerResult.seq,
            runTime: transformerResult.runTime,
          },
        };
      }
    }

    return { candidate: untransformedCandidate, skip: true, transformerResult };
  } // fn: _transformCandidate

  /**
   * Generates an untransformed candidate from the selected subgenerator.
   */
  protected _generateCandidate(): {
    candidate: InputAndSource;
    genCost: number;
    selectedSubgen: AbstractInputGenerator;
    coverageData?: CoverageHits;
  } {
    if (
      this._ticksLeftInChunk <= 0 ||
      !this._subgens[this._selectedSubgenIndex] ||
      !this._activeSubgens[this._selectedSubgenIndex] ||
      !(
        this._subgens[this._selectedSubgenIndex].nextable() === "now!" ||
        (this._permitSubgens &&
          this._subgens[this._selectedSubgenIndex].nextable() === "now")
      )
    ) {
      this._selectedSubgenIndex = this._selectNextSubGen();
    }

    this._tick++;
    this._ticksLeftInChunk--;
    const selectedSubgen = this._subgens[this._selectedSubgenIndex];
    const startGenTime = performance.now();
    const generated = selectedSubgen.nextWithCoverage();
    const rawCandidate = generated.input;
    const genCost = performance.now() - startGenTime;
    const candidate: InputAndSource = {
      ...rawCandidate,
      tick: this._tick,
    };
    this._lastInput = candidate;
    this._lastInputSubgenIndex = this._selectedSubgenIndex;
    return {
      candidate,
      genCost,
      selectedSubgen,
      coverageData: generated.coverageData,
    };
  } // fn: _generateCandidate

  /**
   * Checks if an input is a duplicate in the given hash collection, and registers it if not.
   */
  protected _isDuplicate(
    candidate: InputAndSource,
    hashCollection: Set<string> | Map<string, unknown>
  ): boolean {
    if (this._fn && this._fn.getArgDefs().length) {
      const hash = ValueMapper.toLang(
        this._fn.getLang(),
        candidate.value.map((v) => v.value)
      );

      if (hashCollection.has(hash)) {
        return true;
      }
      if (hashCollection instanceof Set) {
        hashCollection.add(hash);
      } else {
        hashCollection.set(hash, true);
      }
    }
    return false;
  } // fn: _isDuplicate

  /**
   * Handles duplicate input accounting and feedback. Returns true if maxDupeInputs limit was reached.
   */
  protected _handleDuplicate(
    candidate: InputAndSource,
    genCost: number
  ): boolean {
    this._recordDupe(candidate, genCost);
    this.onInputFeedback([], genCost, candidate);

    if (
      this._maxDupeInputs > 0 &&
      this._dupesSequential >= this._maxDupeInputs
    ) {
      this.suppressGenerators();
      return true;
    }
    return false;
  } // fn: _handleDuplicate

  /**
   * Accepts and records a candidate input (injected or generated).
   *
   * Injected inputs are, by definition, post-transformation and post-dupe
   * check. Therefore, injected inputs bypass input transformation as well
   * as both stages of the duplicate check, but their hash is registered in
   * `_allInputs` so subsequent generated inputs are deduplicated against them.
   */
  protected _acceptCandidate(
    candidate: InputAndSource,
    genCost: number = 0
  ): InputAndSource {
    if (candidate.injected) {
      if (this._fn && this._fn.getArgDefs().length) {
        const hash = ValueMapper.toLang(
          this._fn.getLang(),
          candidate.value.map((v) => v.value)
        );
        this._allInputs.set(hash, true);
      }
      const stats = this._genStats["SeedInputGenerator"];
      if (stats) {
        stats.counters.inputsGenerated++;
        stats.timers.gen += genCost;
      }
    } else {
      this._dupesSequential = 0;
      this._recordGenerated(candidate, genCost);
    }
    this._lastInput = candidate;
    this._lastInputSubgenIndex = this._selectedSubgenIndex;
    return structuredClone(this._lastInput);
  } // fn: _acceptCandidate

  /**
   * Accepts and records a candidate input skipped or rejected by the input transformer.
   */
  protected _acceptSkippedCandidate(
    candidate: InputAndSource,
    transformerResult: RunnerResult | undefined,
    genCost: number
  ): TransformedInputAndSource {
    this._recordGenerated(candidate, genCost);
    const skippedInput: TransformedInputAndSource = {
      ...candidate,
      transformerResult,
    };
    this._lastInput = skippedInput;
    this._lastInputSubgenIndex = this._selectedSubgenIndex;
    this.onInputFeedback([], genCost, skippedInput);
    return structuredClone(skippedInput);
  } // fn: _acceptSkippedCandidate

  /**
   * Records that a candidate input was a duplicate in generator stats.
   */
  protected _recordDupe(candidate: InputAndSource, genCost: number = 0): void {
    this._dupesSequential++;
    this._dupesGenerated++;
    this._inputsGenerated++;
    if (candidate.source.type === "generator") {
      const stats = this._genStats[candidate.source.generator];
      if (stats) {
        stats.counters.dupesGenerated++;
        stats.counters.inputsGenerated++;
        stats.counters.dupeTicks.push(candidate.tick);
        stats.timers.gen += genCost;
      }
    }
  } // fn: _recordDupe

  /**
   * Records that a candidate input was generated in generator stats.
   */
  protected _recordGenerated(
    candidate: InputAndSource,
    genCost: number = 0
  ): void {
    this._inputsGenerated++;
    if (candidate.source.type === "generator") {
      const stats = this._genStats[candidate.source.generator];
      if (stats) {
        stats.counters.inputsGenerated++;
        stats.timers.gen += genCost;
      }
    }
  } // fn: _recordGenerated

  /**
   * Returns true if any active subgenerator has immediate high-priority inputs (e.g. pinned/injected).
   */
  protected _hasPrioritySubgen(): boolean {
    return this._subgens.some(
      (g, i) => this._activeSubgens[i] && g.nextable() === "now!"
    );
  } // fn: _hasPrioritySubgen

  /**
   * Provide feedback about an input to the composite input generator.
   *
   * @param `measurements` array of measurements that correspond to this._measures
   * @param `cost` cost of generating and executing the input (e.g., ms)
   * @param `input` the input for which feedback is being provided
   * @returns list of measures making the input interesting, if any
   */
  public onInputFeedback(
    measurements: BaseMeasurement[],
    cost: number,
    input: InputAndSource
  ): string[] {
    // Ensure we have either no measures (e.g., input was a dupe not executed) or
    // a matching number of measures
    if (measurements.length && measurements.length !== this._measures.length) {
      throw new Error(
        `Number of feedback measures (${measurements.length}) differs from number of expected measures (${this._measures.length})`
      );
    }

    const interestingReasons: string[] = []; // list of measures finding this input interesing
    let weightedProgress = 0; // weighted progress of input, according to measures

    // Add progress and cost to the current subgen history
    measurements.forEach((measurement, m) => {
      const measure = this._measures[m]; // measure for this measurement

      // Fail if we receive a different measurement than expected
      if (measure.name !== measurement.name) {
        throw new Error(
          `Expected feedback for measure "${measure.name}" at offset ${String(
            m
          )} but received "${measurement.name}" instead.`
        );
      }

      // Calculate progress
      const delta = measure.delta(measurement);
      weightedProgress += delta * measure.weight;

      // If progress is reported by this measure, the input might be interesting
      if (delta) {
        interestingReasons.push(measure.name);
      }
    }); // foreach: measurements

    // Forward feedback to the scheduler if it needs feedback
    if (this._scheduler.needsFeedback) {
      this._scheduler.onInputFeedback(measurements, cost, this._measures);
    }

    // Update history of composite input generator if the input was interesting
    if (interestingReasons.length > 0) {
      this.interestingInputs.push({
        input,
        tick: input.tick,
        score: weightedProgress,
        cost,
        measurements,
        interestingReasons,
      });
    }

    // Update leaderboard & last measured input if we have measures
    // (e.g., the input was not a dupe and was actually executed)
    //
    // If the input was added to the leaderboard, then return the
    // measures that contributed to its interestingness.
    if (
      measurements.length &&
      this._leaderboard.postScore(input, weightedProgress)
    ) {
      return interestingReasons;
    } else {
      return [];
    }
  } // fn: onInputFeedback

  /**
   * Selects a subgen for the next chunk via the configured scheduler.
   * Priority inputs ("now!") bypass the scheduler and use a 1-tick chunk.
   *
   * @returns the index of the selected subgen
   */
  protected _selectNextSubGen(): number {
    // High-priority inputs (e.g. pinned/human) always come first
    const priorityIdx = this._subgens.findIndex(
      (g, i) => this._activeSubgens[i] && g.nextable() === "now!"
    );
    if (priorityIdx !== -1) {
      this._ticksLeftInChunk = 1;
      return priorityIdx;
    }

    // Guard: If priority is exhausted and autonomous generation is suppressed
    if (!this._permitSubgens) {
      throw new GeneratorExhaustedError();
    }

    // Reset standard chunk size for autonomous generation
    this._ticksLeftInChunk = this._chunkSize;

    // Delegate subgenerator selection to the scheduler
    const selectedIdx = this._scheduler.next({
      tick: this._tick,
      subgens: this._subgens,
      activeSubgens: this._activeSubgens,
      measures: this._measures,
    });

    if (this._trackCheckpoints) {
      const checkpointGens: NonNullable<
        FuzzTestStats["generators"]["CompositeInputGenerator"]
      >["checkpoints"][number]["gens"] = {};

      this._subgens.forEach((subgen, g) => {
        const metrics = this._scheduler.getSubgenMetrics(g);
        checkpointGens[subgen.name] = {
          active: !!this._activeSubgens[g],
          nextable: subgen.nextable(),
          productivity: metrics.productivity,
          cost: metrics.cost,
        };
      });
      checkpointGens[this._subgens[selectedIdx].name].selected = true;

      this._checkpoints.push({
        tick: this._tick + 1,
        gens: checkpointGens,
        scheduler: this._scheduler.type,
        ...(this._scheduler.subScheduler
          ? { subScheduler: this._scheduler.subScheduler }
          : {}),
      });
    }

    return selectedIdx;
  } // fn: _selectNextSubGen

  /**
   * Return interesting inputs, their sources, and their measures
   *
   * @returns interesting inputs
   */
  public getInterestingInputs(): ScoredInput[] {
    return this.interestingInputs.map((i) => {
      return { ...i };
    });
  } // fn: getInterestingInputs

  /**
   * Returns the number of sequential duplicate inputs generated in the current run.
   */
  public get dupesSequential(): number {
    return this._dupesSequential;
  }

  /**
   * Returns the total number of duplicate inputs generated in the current run.
   */
  public get dupesGenerated(): number {
    return this._dupesGenerated;
  }

  /**
   * Returns the total number of inputs generated in the current run.
   */
  public get inputsGenerated(): number {
    return this._inputsGenerated;
  }

  /**
   * Startup when the test run begins
   */
  public override onRunStart(
    gen: boolean,
    injectedInputs: (FuzzPinnedTest | Omit<InputAndSource, "tick">)[],
    transformRunner: AbstractRunner | undefined,
    fuzzOptions: FuzzOptions,
    userGenRunner?: AbstractRunner
  ): void {
    this._dupesSequential = 0;
    this._dupesGenerated = 0;
    this._inputsGenerated = 0;
    this._ticksLeftInChunk = 0;

    const newTransformerName = transformRunner?.name;
    if (this._transformerName !== newTransformerName) {
      this._pretransformedInputs.clear();
      this._transformerName = newTransformerName;
    }
    this._transformRunner = transformRunner;
    this._fnTimeout = fuzzOptions.fnTimeout;
    this._maxDupeInputs = fuzzOptions.maxDupeInputs;

    this._loadConfig();
    this._scheduler.onRunStart();
    this._leaderboard.loadConfig();
    for (const subgen in this._subgens) {
      this._subgens[subgen].onRunStart(
        gen && this._activeSubgens[subgen],
        injectedInputs,
        transformRunner,
        fuzzOptions,
        userGenRunner
      );
    }
  } // fn: onRunStart

  /**
   * Cleanup all subgens and update stats when the test run ends
   */
  public async onRunEnd(results?: FuzzTestResults): Promise<void> {
    await super.onRunEnd(results);
    await Promise.all(this._subgens.map((g) => g.onRunEnd(results)));
    this._scheduler.onRunEnd(results);
    if (results) {
      results.stats.generators.CompositeInputGenerator = {
        config: {
          scheduler: this._scheduler.type,
          lookbackWindow: this._L,
          chunkSize: this._chunkSize,
          explorationChance: this._P,
          initialFocus: this._leaderboard.initialFocus,
          focusDecay: this._leaderboard.focusDecay,
        },
        checkpoints: this._checkpoints,
      };
    }
  } // fn: onRunEnd

  /**
   * Returns the active subgenerator scheduler
   */
  public get scheduler(): AbstractInputScheduler {
    return this._scheduler;
  } // property: get scheduler

  /**
   * Returns active subgenerators currently pending ("soon").
   */
  public getPendingGenerators(): AbstractInputGenerator[] {
    if (!this._permitSubgens) {
      return [];
    }
    return this._subgens.filter(
      (g, i) => this._activeSubgens[i] && g.nextable() === "soon"
    );
  }

  /**
   * Returns human-readable names of active subgenerators currently pending ("soon").
   */
  public getPendingGeneratorNames(): string[] {
    return this.getPendingGenerators().map((g) => g.humanName);
  }

  /**
   * Returns diagnostic messages from composite input generator and active subgens.
   */
  public override getDiagnostics(): string[] {
    const diagnostics: string[] = [];

    // Warn if all subgens are inactive
    const hasActiveSubgens = this._activeSubgens.some((active) => active);
    if (!hasActiveSubgens) {
      return ["All input generators were disabled by user options."];
    }

    // Return diagnostics from active subgens
    this._subgens.forEach((subgen, i) => {
      if (this._activeSubgens[i]) {
        diagnostics.push(
          ...subgen.getDiagnostics().map((m) => `[${subgen.humanName}] ${m}`)
        );
      }
    });

    return diagnostics;
  } // fn: getDiagnostics
} // class: CompositeInputGenerator
