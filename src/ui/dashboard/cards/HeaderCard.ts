import type { DashboardCard, CardRenderer } from "../DashboardCard";
import { padEndVisible, truncate, truncateStart } from "../CliRenderers";
import { formatCompactCount, formatElapsedClock } from "../Util";
import { formatThroughput } from "../../CommandLine";
import { formatElapsedAgo } from "./WorkerUtilizationCard";
import { CpuSampler } from "../../../fuzzer/Util";
import * as Config from "../../../Config";
import pkg from "../../../../package.json";
import {
  CurrentRunStats,
  FuzzBusyStatusMessage,
  FuzzOptions,
  FuzzerEngineVersion,
} from "../../../fuzzer/Types";
import { InputSchedulerType } from "../../../fuzzer/schedulers/Types";

/**
 * Header card implementing the DashboardCard contract.
 * Self-contained: holds its own metrics, timers, and CPU sampler.
 */
export class HeaderCard implements DashboardCard {
  public readonly id = "header";

  private _target: string;
  private _toolName: string;
  private _toolVersion: string;
  private _engine: FuzzerEngineVersion;
  private _scheduler: InputSchedulerType;
  private _options: FuzzOptions;
  private _cpuSampler: CpuSampler;
  private _stats?: CurrentRunStats;
  private _pct = 0;
  private _fallbackStartTime = performance.now();
  private _lastHarnessErrorTime?: number;

  public constructor(config: HeaderCardConfig) {
    this._target = config.target;
    this._toolName = Config.get("nanofuzz.name", "NaNofuzz");
    this._toolVersion = process.env.NANOFUZZ_VERSION ?? pkg.version;
    this._engine = config.engine;
    this._scheduler = config.scheduler;
    this._options = config.options;
    this._cpuSampler = config.cpuSampler;
    this._fallbackStartTime = performance.now();
  } // fn: constructor

  public isAvailable(): boolean {
    return Boolean(this._target);
  } // fn: isAvailable

  public update(msg: FuzzBusyStatusMessage): void {
    if ("stats" in msg && msg.stats) {
      const prevErrors = this._stats?.outcomes.categories.failure ?? 0;
      const newErrors = msg.stats.outcomes.categories.failure ?? 0;
      if (newErrors > prevErrors) {
        this._lastHarnessErrorTime = performance.now();
      }
      this._stats = msg.stats;
    }
    if ("pct" in msg && typeof msg.pct === "number") {
      this._pct = msg.pct;
    }
  } // fn: update

  public extract(): HeaderCardModel {
    const elapsedSec = this._getElapsedSec();
    const executed = this._getExecutedTests();
    const throughputText = formatThroughput(executed, elapsedSec, "execs");
    const stopTarget = this._formatStopTarget();
    const harnessErrors = this._stats?.outcomes.categories.failure ?? 0;
    const now = performance.now();
    const lastHarnessErrorAgo =
      harnessErrors > 0 && this._lastHarnessErrorTime !== undefined
        ? formatElapsedAgo(Math.max(0, now - this._lastHarnessErrorTime))
        : undefined;

    return {
      target: this._target,
      toolName: this._toolName,
      toolVersion: this._toolVersion,
      engine: this._engine.toUpperCase(),
      scheduler: this._scheduler.toUpperCase(),
      branding: `${this._toolName} v${this._toolVersion} [${this._engine.toUpperCase()}/${this._scheduler.toUpperCase()}]`,
      elapsedText: formatElapsedClock(elapsedSec),
      executedTests: executed,
      throughputText,
      cpuPercent: this._cpuSampler.getCpu(),
      stopTargetText: stopTarget,
      harnessErrors,
      lastHarnessErrorAgo,
    };
  } // fn: extract

  public get renderer(): CardRenderer<HeaderCardModel> {
    return renderHeaderCardLines;
  } // get: renderer

  public render(width: number): string[] {
    const model = this.extract();
    return this.renderer(model, width);
  } // fn: render

  private _getElapsedSec(): number {
    const start =
      this._stats?.timers.startTime && this._stats.timers.startTime > 0
        ? this._stats.timers.startTime
        : this._fallbackStartTime;
    return Math.max(0, (performance.now() - start) / 1000);
  } // fn: _getElapsedSec

  private _getExecutedTests(): number {
    if (!this._stats) return 0;
    return (
      (this._stats.counters.passedTests ?? 0) +
      (this._stats.counters.failedTests ?? 0) +
      (this._stats.counters.erroredTests ?? 0)
    );
  } // fn: _getExecutedTests

  private _formatStopTarget(): string {
    const pctText = `${this._pct.toFixed(1)}%`;
    const options = this._options;

    const isUnlimitedTests =
      options.maxTests <= 0 || options.maxTests === Number.MAX_SAFE_INTEGER;

    if (options.suiteTimeout > 0 && isUnlimitedTests) {
      const sec = Math.round(options.suiteTimeout / 1000);
      return `Stop at: ${sec}s (${pctText})`;
    }
    if (!isUnlimitedTests) {
      return `Stop at: ${formatCompactCount(options.maxTests)} tests (${pctText})`;
    }
    if (options.suiteTimeout > 0) {
      const sec = Math.round(options.suiteTimeout / 1000);
      return `Stop at: ${sec}s (${pctText})`;
    }
    if (options.maxFailures > 0) {
      return `Stop at: ${options.maxFailures} failures (${pctText})`;
    }
    return `Stop at: limit (${pctText})`;
  } // fn: _formatStopTarget
} // class: HeaderCard

/**
 * Renders the Header card into terminal box-drawing lines.
 *
 * @param card The HeaderCard view model
 * @param width The target terminal width in characters
 * @returns Array of formatted terminal lines
 */
export function renderHeaderCard(
  card: HeaderCardModel,
  width: number
): { lines: string[]; leftWidth: number; rightWidth: number } {
  const termWidth = Math.max(60, width);

  // Compute column widths
  const rightTitleNeeded = card.branding.length + 4;
  const rightContentNeeded = card.stopTargetText.length + 2;
  const rightWidth = Math.max(28, rightTitleNeeded, rightContentNeeded);
  const leftWidth = Math.max(30, termWidth - rightWidth - 3);

  // Line 1: Top border with titles
  const targetPrefix = "Target: ";
  const maxLeftTitleLen = Math.max(0, leftWidth - 4);
  const maxTargetLen = Math.max(0, maxLeftTitleLen - targetPrefix.length);
  const truncatedTarget = truncateStart(card.target, maxTargetLen);
  const leftTitleStr = `${targetPrefix}${truncatedTarget}`;
  const leftTitleDashes = Math.max(0, leftWidth - (leftTitleStr.length + 3));
  const topBorderLeft = `┌─ ${leftTitleStr} ${"─".repeat(leftTitleDashes)}`;

  const maxRightTitleLen = Math.max(0, rightWidth - 4);
  const truncatedRightTitle = truncate(card.branding, maxRightTitleLen);
  const rightTitleDashes = Math.max(
    0,
    rightWidth - (truncatedRightTitle.length + 3)
  );
  const topBorderRight = `┬─ ${truncatedRightTitle} ${"─".repeat(rightTitleDashes)}┐`;
  const line1 = `${topBorderLeft}${topBorderRight}`;

  // Line 2: Content row
  const execdFormatted = card.executedTests.toLocaleString("en-US");
  let leftContent = `Elapsed: ${card.elapsedText} | Exec'd: ${execdFormatted} (${card.throughputText}) | CPU: ${card.cpuPercent}%`;
  if (card.harnessErrors > 0) {
    const agoSuffix = card.lastHarnessErrorAgo
      ? ` (last: ${card.lastHarnessErrorAgo})`
      : "";
    leftContent += ` | Harness Err: ${card.harnessErrors}${agoSuffix}`;
  }
  const truncatedLeftContent = truncate(leftContent, leftWidth - 2);
  const paddedLeft = padEndVisible(truncatedLeftContent, leftWidth - 2);

  const truncatedRightContent = truncate(card.stopTargetText, rightWidth - 2);
  const paddedRight = padEndVisible(truncatedRightContent, rightWidth - 2);

  const line2 = `│ ${paddedLeft} │ ${paddedRight} │`;

  return {
    lines: [line1, line2],
    leftWidth,
    rightWidth,
  };
} // fn: renderHeaderCard

/**
 * CLI CardRenderer function for HeaderCard.
 *
 * @param model The HeaderCard view model
 * @param width Target terminal width
 * @returns Formatted terminal lines (top border and content line)
 */
export function renderHeaderCardLines(
  model: HeaderCardModel,
  width: number
): string[] {
  const { lines } = renderHeaderCard(model, width);
  return lines;
} // fn: renderHeaderCardLines

// ---------------------------------------------------------------------------
// Type Definitions
// ---------------------------------------------------------------------------

export type HeaderCardConfig = {
  target: string;
  engine: FuzzerEngineVersion;
  scheduler: InputSchedulerType;
  options: FuzzOptions;
  cpuSampler: CpuSampler;
};

export type HeaderCardModel = {
  target: string;
  toolName: string;
  toolVersion: string;
  engine: string;
  scheduler: string;
  branding: string;
  elapsedText: string;
  executedTests: number;
  throughputText: string;
  cpuPercent: number;
  stopTargetText: string;
  harnessErrors: number;
  lastHarnessErrorAgo?: string;
};
