import type { DashboardCard, CardRenderer } from "../DashboardCard";
import { padEndVisible, visibleWidth } from "../CliRenderers";
import { FuzzBusyStatusMessage, FuzzOptions } from "../../../fuzzer/Types";

/**
 * Unicode sparkline block levels from 0/8 to 8/8 height.
 */
const SPARK_BARS = [" ", " ", "▂", "▃", "▄", "▅", "▆", "▇", "█"];

/**
 * Renders a sequence of normalized numbers (0..1) into a Unicode sparkline string.
 *
 * @param values Array of numbers between 0 and 1
 * @param targetWidth Max character width to render
 * @returns Sparkline string
 */
export function renderSparkline(values: number[], targetWidth: number): string {
  if (targetWidth <= 0) return "";
  if (values.length === 0) return " ".repeat(targetWidth);

  // If we have more values than space, downsample evenly
  const sampled: number[] = [];
  if (values.length <= targetWidth) {
    sampled.push(...values);
    // Pad left with initial value or zeroes if fewer points than width
    while (sampled.length < targetWidth) {
      sampled.unshift(sampled[0] ?? 0);
    }
  } else {
    for (let i = 0; i < targetWidth; i++) {
      const idx = Math.floor((i / targetWidth) * values.length);
      sampled.push(values[idx]);
    }
  }

  return sampled
    .map((v) => {
      const clamped = Math.max(0, Math.min(1, isNaN(v) ? 0 : v));
      const idx = Math.min(
        SPARK_BARS.length - 1,
        Math.floor(clamped * (SPARK_BARS.length - 1))
      );
      return SPARK_BARS[idx];
    })
    .join("");
} // fn: renderSparkline

/**
 * Coverage card implementing the DashboardCard contract.
 * Self-contained: receives fuzzer updates, tracks its own coverage summary and sparkline history.
 */
export class CoverageCard implements DashboardCard {
  public readonly id = "coverage";

  private _options: FuzzOptions;
  private _coverageSummary?: { branchesCovered: number; branchesTotal: number };
  private _coverageHistory: number[] = [];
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
    if (msg.type === "testing" && msg.coverage) {
      const cov = msg.coverage;
      const prevCovered = this._coverageSummary?.branchesCovered ?? 0;
      if (cov.branchesCovered > prevCovered) {
        this._lastNewBranchTime = performance.now();
      }

      const normalized =
        cov.branchesTotal > 0 ? cov.branchesCovered / cov.branchesTotal : 0;
      this._coverageHistory.push(normalized);
      if (this._coverageHistory.length > 80) {
        this._coverageHistory.shift();
      }

      this._coverageSummary = cov;
    }
  } // fn: update

  public extract(): CoverageCardModel {
    const summary = this._coverageSummary;
    const branchesCovered = summary?.branchesCovered ?? 0;
    const branchesTotal = summary?.branchesTotal ?? 0;
    const pct = branchesTotal > 0 ? (branchesCovered / branchesTotal) * 100 : 0;
    const lastNewBranchSecAgo =
      this._lastNewBranchTime !== undefined
        ? Math.max(0, (performance.now() - this._lastNewBranchTime) / 1000)
        : undefined;

    return {
      branchesCovered,
      branchesTotal,
      pct,
      history: [...this._coverageHistory],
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

  // Content line: [  ▂▃▅▆▆▇▇██████████████████████████████████████████████████████]  Last new branch: 22s ago
  const suffix =
    model.lastNewBranchSecAgo !== undefined
      ? `  Last new branch: ${Math.round(model.lastNewBranchSecAgo)}s ago`
      : "";
  const suffixLen = visibleWidth(suffix);

  const availableContent = innerWidth - 2;
  const sparklineWidth = Math.max(10, availableContent - suffixLen - 2); // 2 for "[" and "]"

  const sparkline = renderSparkline(model.history, sparklineWidth);
  const rawContent = `[${sparkline}]${suffix}`;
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
  history: number[];
  lastNewBranchSecAgo?: number;
};
