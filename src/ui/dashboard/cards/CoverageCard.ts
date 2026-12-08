import type { DashboardCard, CardRenderer } from "../DashboardCard";
import { padEndVisible, visibleWidth } from "../CliRenderers";
import { FuzzBusyStatusMessage, FuzzOptions } from "../../../fuzzer/Types";

/**
 * Unicode sparkline block levels from 0/8 to 8/8 height.
 */
const SPARK_BARS = [
  " ",
  "\u2581",
  "\u2582",
  "\u2583",
  "\u2584",
  "\u2585",
  "\u2586",
  "\u2587",
  "\u2588",
];

/**
 * Renders a full campaign coverage curve sampled across the elapsed time from 0s to now.
 *
 * @param samples Array of timestamped coverage samples
 * @param targetWidth Max character width for sparkline
 * @param totalDurationSec Total elapsed seconds from start of run to now
 * @returns Sparkline string
 */
export function renderCoverageCurve(
  samples: { timeSec: number; pct: number }[],
  targetWidth: number,
  totalDurationSec: number
): string {
  if (targetWidth <= 0) return "";
  if (samples.length === 0) return " ".repeat(targetWidth);

  const duration = Math.max(0.001, totalDurationSec);
  const result: string[] = [];

  for (let i = 0; i < targetWidth; i++) {
    // Time at this visual column
    const colTime = (i / targetWidth) * duration;
    // Find the latest sample whose timeSec <= colTime
    let sampleVal = samples[0].pct;
    for (let s = 0; s < samples.length; s++) {
      if (samples[s].timeSec <= colTime) {
        sampleVal = samples[s].pct;
      } else {
        break;
      }
    }
    const clamped = Math.max(0, Math.min(1, isNaN(sampleVal) ? 0 : sampleVal));
    let idx = 0;
    if (clamped > 0) {
      idx = Math.max(
        1,
        Math.min(
          SPARK_BARS.length - 1,
          Math.floor(clamped * (SPARK_BARS.length - 1))
        )
      );
    }
    result.push(SPARK_BARS[idx]);
  }

  return result.join("");
} // fn: renderCoverageCurve

/**
 * Coverage card implementing the DashboardCard contract.
 * Self-contained: receives fuzzer updates, tracks its own coverage summary and sparkline history.
 */
export class CoverageCard implements DashboardCard {
  public readonly id = "coverage";

  private _options: FuzzOptions;
  private _coverageSummary?: { branchesCovered: number; branchesTotal: number };
  private _samples: { timeSec: number; pct: number }[] = [];
  private _startTime = 0;
  private _lastNewBranchTime?: number;

  public constructor(options: FuzzOptions) {
    this._options = options;
  } // fn: constructor

  public isAvailable(): boolean {
    return (
      Boolean(this._options.measures.CoverageMeasure?.enabled) &&
      this._coverageSummary !== undefined
    );
  } // fn: isAvailable

  public update(msg: FuzzBusyStatusMessage): void {
    if (this._startTime === 0) {
      this._startTime = performance.now();
    }
    if (msg.type === "testing" && msg.coverage) {
      const now = performance.now();
      const elapsedSec = Math.max(0, (now - this._startTime) / 1000);
      const cov = msg.coverage;
      const prevCovered = this._coverageSummary?.branchesCovered ?? 0;
      if (cov.branchesCovered > prevCovered) {
        this._lastNewBranchTime = now;
      }

      const normalized =
        cov.branchesTotal > 0 ? cov.branchesCovered / cov.branchesTotal : 0;

      // Append time-series sample
      this._samples.push({ timeSec: elapsedSec, pct: normalized });
      if (this._samples.length > 500) {
        // Subsample down to keep memory minimal
        this._samples = this._samples.filter((_, idx) => idx % 2 === 0);
      }

      this._coverageSummary = cov;
    }
  } // fn: update

  public extract(): CoverageCardModel {
    const summary = this._coverageSummary;
    const branchesCovered = summary?.branchesCovered ?? 0;
    const branchesTotal = summary?.branchesTotal ?? 0;
    const pct = branchesTotal > 0 ? (branchesCovered / branchesTotal) * 100 : 0;
    const now = performance.now();
    const lastNewBranchSecAgo =
      this._lastNewBranchTime !== undefined
        ? Math.max(0, (now - this._lastNewBranchTime) / 1000)
        : undefined;
    const totalDurationSec =
      this._startTime > 0 ? Math.max(0.1, (now - this._startTime) / 1000) : 0.1;

    return {
      branchesCovered,
      branchesTotal,
      pct,
      samples: [...this._samples],
      totalDurationSec,
      lastNewBranchSecAgo,
    };
  } // fn: extract

  public get renderer(): CardRenderer<CoverageCardModel> {
    return renderCoverageCardLines;
  } // get: renderer

  public render(width: number): string[] {
    const model = this.extract();
    return this.renderer(model, width);
  } // fn: render
} // class: CoverageCard

/**
 * CLI CardRenderer function for CoverageCard.
 *
 * @param model The CoverageCard view model
 * @param width Target terminal width
 * @returns Formatted terminal lines
 */
export function renderCoverageCardLines(
  model: CoverageCardModel,
  width: number
): string[] {
  const termWidth = Math.max(60, width);
  const innerWidth = termWidth - 2;

  // Title line: ├─ Coverage (142/210 branches, 67.6%) ──────────────────────────┴────────...┤
  const pctStr = `${model.pct.toFixed(1)}%`;
  const titleText = `Coverage (${model.branchesCovered.toLocaleString("en-US")}/${model.branchesTotal.toLocaleString("en-US")} branches, ${pctStr})`;
  const dashesNeeded = Math.max(0, innerWidth - (titleText.length + 3));
  const topBorder = `├─ ${titleText} ${"─".repeat(dashesNeeded)}┤`;

  // Content line: 0s [  ▂▃▅▆▆▇▇██████████████████████████████████████████████████████] now | Last new: 22s ago
  const suffix =
    model.lastNewBranchSecAgo !== undefined
      ? ` | Last new: ${Math.round(model.lastNewBranchSecAgo)}s ago`
      : "";
  const prefix = "0s [";
  const post = "] now" + suffix;
  const fixedLen = visibleWidth(prefix) + visibleWidth(post);

  const availableContent = innerWidth - 2;
  const sparklineWidth = Math.max(10, availableContent - fixedLen);

  const sparkline = renderCoverageCurve(
    model.samples,
    sparklineWidth,
    model.totalDurationSec
  );
  const rawContent = `${prefix}${sparkline}${post}`;
  const paddedContent = padEndVisible(rawContent, availableContent);

  const contentLine = `│ ${paddedContent} │`;

  return [topBorder, contentLine];
} // fn: renderCoverageCardLines

// ---------------------------------------------------------------------------
// Type Definitions
// ---------------------------------------------------------------------------

export type CoverageCardModel = {
  branchesCovered: number;
  branchesTotal: number;
  pct: number;
  samples: { timeSec: number; pct: number }[];
  totalDurationSec: number;
  lastNewBranchSecAgo?: number;
};
