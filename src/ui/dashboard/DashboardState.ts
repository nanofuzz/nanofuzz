import { CpuSampler } from "../../fuzzer/Util";
import {
  CurrentRunStats,
  FuzzBusyStatusMessage,
  FuzzOptions,
} from "../../fuzzer/Types";
import { extractHeaderCard, HeaderCardModel } from "./cards/HeaderCard";

/**
 * Shared in-memory dashboard state aggregating telemetry and rolling calculations.
 * Platform-agnostic: utilized by both CLI and Webview renderers.
 */
export class DashboardState {
  private _target: string;
  private _toolName: string;
  private _toolVersion: string;
  private _engine: string;
  private _scheduler: string;
  private _options: FuzzOptions;
  private _cpuSampler: CpuSampler;
  private _stats?: CurrentRunStats;
  private _pct = 0;
  private _fallbackStartTime = performance.now();

  public constructor(options: DashboardStateConfig) {
    this._target = options.target;
    this._toolName = options.toolName;
    this._toolVersion = options.toolVersion;
    this._engine = options.engine;
    this._scheduler = options.scheduler;
    this._options = options.options;
    this._cpuSampler = options.cpuSampler ?? new CpuSampler();
    this._fallbackStartTime = performance.now();
  } // fn: constructor

  public get target(): string {
    return this._target;
  } // fn: target

  public get toolName(): string {
    return this._toolName;
  } // fn: toolName

  public get toolVersion(): string {
    return this._toolVersion;
  } // fn: toolVersion

  public get engine(): string {
    return this._engine;
  } // fn: engine

  public get scheduler(): string {
    return this._scheduler;
  } // fn: scheduler

  public get options(): FuzzOptions {
    return this._options;
  } // fn: options

  public get stats(): CurrentRunStats | undefined {
    return this._stats;
  } // fn: stats

  public get pct(): number {
    return this._pct;
  } // fn: pct

  public get cpuPercent(): number {
    return this._cpuSampler.getCpu();
  } // fn: cpuPercent

  public get elapsedSec(): number {
    const start =
      this._stats?.timers.startTime && this._stats.timers.startTime > 0
        ? this._stats.timers.startTime
        : this._fallbackStartTime;
    return Math.max(0, (performance.now() - start) / 1000);
  } // fn: elapsedSec

  public get executedTests(): number {
    if (!this._stats) return 0;
    return (
      (this._stats.counters.passedTests ?? 0) +
      (this._stats.counters.failedTests ?? 0) +
      (this._stats.counters.erroredTests ?? 0)
    );
  } // fn: executedTests

  /**
   * Updates state with new message telemetry received from the fuzzer.
   *
   * @param msg Fuzzer busy status message
   */
  public update(msg: FuzzBusyStatusMessage): void {
    if ("stats" in msg && msg.stats) {
      this._stats = msg.stats;
    }
    if ("pct" in msg && typeof msg.pct === "number") {
      this._pct = msg.pct;
    }
  } // fn: update

  /**
   * Extracts a serializable JSON snapshot of all active cards.
   *
   * @returns Platform-agnostic dashboard snapshot
   */
  public getSnapshot(): DashboardSnapshot {
    return {
      header: extractHeaderCard(this),
    };
  } // fn: getSnapshot
} // class: DashboardState

// ---------------------------------------------------------------------------
// Type Definitions
// ---------------------------------------------------------------------------

/**
 * Platform-agnostic, serializable JSON snapshot of active dashboard card view-models.
 */
export type DashboardSnapshot = {
  header: HeaderCardModel;
};

export type DashboardStateConfig = {
  target: string;
  toolName: string;
  toolVersion: string;
  engine: string;
  scheduler: string;
  options: FuzzOptions;
  cpuSampler?: CpuSampler;
};
