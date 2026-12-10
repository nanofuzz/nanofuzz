import type { DashboardCard, CardRenderer } from "../DashboardCard";
import { padEndVisible, truncate } from "../CliRenderers";
import { formatElapsedAgo } from "./WorkerUtilizationCard";
import {
  FailureSummaryItem,
  FuzzBusyStatusMessage,
} from "../../../fuzzer/Types";

/**
 * Failed tests card implementing the DashboardCard contract.
 * Displays real-time failure details, generator attribution, and error diagnostics.
 */
export class FailedTestsCard implements DashboardCard {
  public readonly id = "failed-tests";

  protected _failures: FailureSummaryItem[] = [];
  protected _totalFailures = 0;
  protected _maxItemsToDisplay = 5;

  public constructor(maxItemsToDisplay = 5) {
    this._maxItemsToDisplay = maxItemsToDisplay;
  } // fn: constructor

  public isAvailable(): boolean {
    return true;
  } // fn: isAvailable

  public update(msg: FuzzBusyStatusMessage): void {
    if ("stats" in msg && msg.stats) {
      const counters = msg.stats.counters;
      this._totalFailures =
        (counters.failedTests ?? 0) + (counters.erroredTests ?? 0);
    }
    if ("recentFailures" in msg && Array.isArray(msg.recentFailures)) {
      this._failures = [...msg.recentFailures];
    }
  } // fn: update

  public extract(): FailedTestsCardModel {
    return {
      totalFailures: this._totalFailures,
      recentFailures: this._failures.slice(0, this._maxItemsToDisplay),
    };
  } // fn: extract

  public get renderer(): CardRenderer<FailedTestsCardModel> {
    return renderFailedTestsCardLines;
  } // get: renderer

  public render(width: number): string[] {
    const model = this.extract();
    return this.renderer(model, width);
  } // fn: render
} // class: FailedTestsCard

/**
 * CLI CardRenderer function for FailedTestsCard.
 *
 * @param model The FailedTestsCard view model
 * @param width Target terminal width
 * @returns Formatted terminal lines
 */
export function renderFailedTestsCardLines(
  model: FailedTestsCardModel,
  width: number
): string[] {
  const termWidth = Math.max(60, width);
  const innerWidth = termWidth - 2;

  // Title line
  const displayedCount = model.recentFailures.length;
  let titleDetail: string;
  if (model.totalFailures === 0) {
    titleDetail = "0 detected";
  } else if (model.totalFailures > displayedCount) {
    titleDetail = `last ${displayedCount} of ${model.totalFailures} detected`;
  } else {
    titleDetail = `${model.totalFailures} detected`;
  }
  const titleText = `Unique Test Failures (${titleDetail})`;
  const dashesNeeded = Math.max(0, innerWidth - (titleText.length + 3));
  const topBorder = `├─ ${titleText} ${"─".repeat(dashesNeeded)}┤`;

  // Clean state: 0 failures
  if (model.recentFailures.length === 0) {
    const cleanContent = padEndVisible("  0 failures", innerWidth);
    const contentLine = `│${cleanContent}│`;
    return [topBorder, contentLine];
  }

  // Underlined headers without uppercase
  const idColWidth = 5;
  const inputColWidth = Math.max(10, innerWidth - idColWidth - 3);

  const headerRow = ` \x1B[4m${padEndVisible("#", idColWidth)}\x1B[24m \x1B[4m${padEndVisible("Input / Error", inputColWidth)}\x1B[24m`;
  const lines: string[] = [
    topBorder,
    `│${padEndVisible(headerRow, innerWidth)}│`,
  ];

  const now = performance.now();

  // Failure rows
  for (let idx = 0; idx < model.recentFailures.length; idx++) {
    const failure = model.recentFailures[idx];
    const numStr = `#${failure.id}`;

    const shrinkTag =
      failure.shrinkStep > 0 ? ` [shrinking: step ${failure.shrinkStep}]` : "";

    const countStr =
      failure.count && failure.count > 1 ? ` (x${failure.count})` : "";

    let agoStr = "";
    if (failure.lastSeenTime && failure.lastSeenTime > 0) {
      const elapsedMs = Math.max(0, now - failure.lastSeenTime);
      agoStr = ` (last: ${formatElapsedAgo(elapsedMs)})`;
    }

    const metaSuffix = `${shrinkTag}${countStr}${agoStr}`;
    const maxInputLen = Math.max(5, inputColWidth - metaSuffix.length - 7);
    const truncatedInput = truncate(failure.inputs, maxInputLen);
    const inputWithMeta = `input: ${truncatedInput}${metaSuffix}`;

    const mainRow = ` ${padEndVisible(numStr, idColWidth)} ${padEndVisible(inputWithMeta, inputColWidth)}`;
    lines.push(`│${padEndVisible(mainRow, innerWidth)}│`);

    const errorPrefix = ` ${" ".repeat(idColWidth)} └─ `;
    const availErrorWidth = Math.max(10, innerWidth - errorPrefix.length);
    const truncatedError = truncate(failure.errorMessage, availErrorWidth);
    const errorRow = `${errorPrefix}${truncatedError}`;
    lines.push(`│${padEndVisible(errorRow, innerWidth)}│`);
  }

  return lines;
} // fn: renderFailedTestsCardLines

// ---------------------------------------------------------------------------
// Type Definitions
// ---------------------------------------------------------------------------

export type FailedTestsCardModel = {
  totalFailures: number;
  recentFailures: FailureSummaryItem[];
};
