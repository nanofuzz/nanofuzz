import * as Config from "../../Config";
import { AbstractMeasure, BaseMeasurement } from "../measures/AbstractMeasure";
import { AbstractInputScheduler } from "./AbstractInputScheduler";
import { MabScheduler } from "./MabScheduler";
import { MoptScheduler, MoptSeedState } from "./MoptScheduler";
import { InputSchedulerNextContext, InputSchedulerType } from "./Types";

/**
 * MoastScheduler: MOpt Adaptive STartup.
 *
 * Avoids the problem with MOpt schedulers where, on short runs, the scheduler
 * may be non-adaptive as it accumulates observations during startup.
 * A Moast scheduler uses an adaptive Multi-Armed Bandit (MAB) during startup
 * so that short runs benefit from high-quality adaptive scheduling. Once
 * enough observations are collected by the MAB, its probabilities and
 * velocities are seeded to the MOpt algorithm, which is immediately adaptive.
 */
export class MoastScheduler extends AbstractInputScheduler {
  protected _mab: MabScheduler; // Underlying MAB scheduler instance
  protected _mopt?: MoptScheduler; // Seeded MOpt scheduler instance created at handoff
  protected _activeDelegate: AbstractInputScheduler; // Current active delegate scheduler
  protected _phase: "mab" | "mopt" = "mab"; // Active commencement phase

  protected _minPicks = 3; // Minimum observation threshold per active subgenerator
  protected _periodT = 50; // Trailing evaluation period length matching MOpt period T
  protected _totalInputs = 0; // Cumulative inputs processed in the MAB commencement phase

  protected _progressRing: number[] = []; // Rolling progress buffer over trailing period T
  protected _costRing: number[] = []; // Rolling cost buffer over trailing period T
  protected _distributionRing: number[][] = []; // Rolling probability distribution buffer over trailing period T
  protected _lastDistribution: number[] = []; // Most recently computed selection distribution
  protected _ringHead = 0; // Circular pointer into trailing progress and cost buffers

  /**
   * Creates a new Moast (MOpt Adaptive sTarTup) scheduler.
   *
   * @param `rngSeed` seed for pseudo random number generator
   */
  public constructor(rngSeed: string | undefined) {
    super(rngSeed);
    this._mab = new MabScheduler(rngSeed);
    this._activeDelegate = this._mab;
    this._loadConfig();
  } // fn: constructor

  /**
   * Returns the scheduler type identifier.
   */
  public override get type(): InputSchedulerType {
    return "moast";
  } // property: get type

  /**
   * Returns the sub-scheduler currently active in the commencement lifecycle ("mab" or "mopt").
   */
  public override get subScheduler(): InputSchedulerType {
    return this._phase;
  } // property: get subScheduler

  /**
   * Moast scheduler requires execution feedback to calculate productivity and seed MOpt.
   */
  public override get needsFeedback(): boolean {
    return true;
  } // property: get needsFeedback

  /**
   * Lifecycle hook when a test run starts or resumes.
   * Resets internal state to the initial MAB commencement phase.
   */
  public override onRunStart(): void {
    this._loadConfig();
    this._phase = "mab";
    this._totalInputs = 0;
    this._progressRing = [];
    this._costRing = [];
    this._distributionRing = [];
    this._lastDistribution = [];
    this._ringHead = 0;
    this._mopt = undefined;
    this._mab = new MabScheduler(this._rngSeed);
    this._mab.onRunStart();
    this._activeDelegate = this._mab;
  } // fn: onRunStart

  /**
   * Returns productivity and cost metrics for a given subgenerator from the active delegate.
   *
   * @param `subgenIndex` index of the subgenerator
   * @returns object containing productivity and cost
   */
  public override getSubgenMetrics(subgenIndex: number): {
    productivity: number;
    cost: number;
  } {
    return this._activeDelegate.getSubgenMetrics(subgenIndex);
  } // fn: getSubgenMetrics

  /**
   * Selects the next subgenerator index. Evaluates transition readiness on chunk boundaries
   * and delegates selection to the current active scheduler (MAB or MOpt).
   *
   * @param `ctx` scheduler context with available and active subgenerators
   * @returns selected subgenerator index
   */
  public override next(ctx: InputSchedulerNextContext): number {
    if (this._phase === "mab") {
      this._lastDistribution = this._mab.getCurrentDistribution(ctx);
      if (this._shouldTransition(ctx)) {
        this._transitionToMopt(ctx);
      }
    }

    const selectedIdx = this._activeDelegate.next(ctx);
    this._lastSelectedSubgenIndex = selectedIdx;
    return selectedIdx;
  } // fn: next

  /**
   * Forwards execution feedback to the active delegate and records trailing progress and cost
   * while in the MAB commencement phase to calculate MOpt baseline fitness.
   *
   * @param `measurements` measurements returned from test execution
   * @param `cost` execution cost in milliseconds
   * @param `measures` measure objects configured for the fuzzer
   */
  public override onInputFeedback(
    measurements: BaseMeasurement[],
    cost: number,
    measures: readonly AbstractMeasure[]
  ): void {
    if (this._lastSelectedSubgenIndex >= 0) {
      this._mab["_lastSelectedSubgenIndex"] = this._lastSelectedSubgenIndex;
      if (this._mopt) {
        this._mopt["_lastSelectedSubgenIndex"] = this._lastSelectedSubgenIndex;
      }
    }
    this._activeDelegate.onInputFeedback(measurements, cost, measures);

    if (this._phase === "mab") {
      this._totalInputs++;

      let weightedProgress = 0;
      measurements.forEach((measurement, m) => {
        const measure = measures[m];
        if (measure) {
          if (measure.name !== measurement.name) {
            throw new Error(
              `Expected feedback for measure "${measure.name}" at offset ${String(
                m
              )} but received "${measurement.name}" instead.`
            );
          }
          weightedProgress += measure.delta(measurement) * measure.weight;
        }
      });

      this._recordRingStep(weightedProgress, cost, this._lastDistribution);
    }
  } // fn: onInputFeedback

  /**
   * Appends execution progress, cost, and selection distribution to the rolling trailing-period ring buffer.
   *
   * @param `progress` weighted delta progress for this execution
   * @param `cost` execution cost in milliseconds
   * @param `distribution` selection probability distribution at time of generation
   */
  protected _recordRingStep(
    progress: number,
    cost: number,
    distribution: number[]
  ): void {
    const capacity = this._periodT;
    if (this._progressRing.length < capacity) {
      this._progressRing.push(progress);
      this._costRing.push(cost);
      this._distributionRing.push([...distribution]);
    } else {
      this._progressRing[this._ringHead] = progress;
      this._costRing[this._ringHead] = cost;
      this._distributionRing[this._ringHead] = [...distribution];
      this._ringHead = (this._ringHead + 1) % capacity;
    }
  } // fn: _recordRingStep

  /**
   * Evaluates whether the scheduler has accumulated enough observations to transition to MOpt.
   * Requires total inputs to reach period T and all active, non-exhausted generators to have
   * accumulated at least minPicks observations within the MAB lookback window.
   *
   * @param `ctx` scheduler context with available and active subgenerators
   * @returns true if ready to transition to MOpt, false otherwise
   */
  protected _shouldTransition(ctx: InputSchedulerNextContext): boolean {
    if (this._totalInputs < this._periodT) {
      return false;
    }

    for (let i = 0; i < ctx.subgens.length; i++) {
      const isExhausted = ctx.subgens[i].nextable() === false;
      const isInactive = !ctx.activeSubgens[i];
      if (isExhausted || isInactive) {
        continue;
      }
      if (this._mab.getPicksInWindow(i) < this._minPicks) {
        return false;
      }
    }

    return true;
  } // fn: _shouldTransition

  /**
   * Computes empirical baseline fitness, seeds the MOpt particle swarm around the
   * current MAB probability distribution, and transitions active scheduling to MOpt.
   *
   * @param `ctx` scheduler context with available and active subgenerators
   */
  protected _transitionToMopt(ctx: InputSchedulerNextContext): void {
    const currentDist = this._mab.getCurrentDistribution(ctx);

    let trailingProgress = 0;
    let trailingCost = 0;
    for (let i = 0; i < this._progressRing.length; i++) {
      trailingProgress += this._progressRing[i] ?? 0;
      trailingCost += this._costRing[i] ?? 0;
    }

    const baselineFitness =
      trailingCost > 0 ? trailingProgress / trailingCost : 0;

    const subgenCount = ctx.subgens.length;
    const prevDist =
      this._distributionRing.length > 0
        ? (this._distributionRing[this._ringHead] ?? currentDist)
        : currentDist;
    const initialVelocity = currentDist.map((p, i) => p - (prevDist[i] ?? 0));
    const subgenProgress: number[] = [];
    const subgenCost: number[] = [];

    for (let i = 0; i < subgenCount; i++) {
      const metrics = this._mab.getSubgenMetrics(i);
      subgenCost[i] = metrics.cost;
      subgenProgress[i] = metrics.productivity * metrics.cost;
    }

    const seedState: MoptSeedState = {
      globalBestPos: [...currentDist],
      globalBestFitness: baselineFitness,
      initialVelocity,
      subgenProgress,
      subgenCost,
    };

    this._mopt = new MoptScheduler(this._rngSeed, seedState);
    this._mopt.onRunStart();
    this._activeDelegate = this._mopt;
    this._phase = "mopt";
  } // fn: _transitionToMopt

  /**
   * Loads configuration parameters for minPicks and trailing evaluation period T.
   */
  protected _loadConfig(): void {
    this._minPicks = Config.get<number>(
      "nanofuzz.generators.scheduler.moast.minPicks",
      3
    );
    this._periodT = Config.get<number>(
      "nanofuzz.generators.scheduler.mopt.period",
      50
    );
  } // fn: _loadConfig
} // class: MoastScheduler
