import type { DashboardCard, CardRenderer } from "../DashboardCard";
import { padEndVisible, truncate } from "../CliRenderers";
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
  protected _maxItemsToDisplay = 3;

  public constructor(maxItemsToDisplay = 3) {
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
  const titleText =
    model.totalFailures > 0
      ? `Failures (${model.totalFailures} detected)`
      : "Failures";
  const dashesNeeded = Math.max(0, innerWidth - (titleText.length + 3));
  const topBorder = `├─ ${titleText} ${"─".repeat(dashesNeeded)}┤`;

  // Clean state: 0 failures
  if (model.recentFailures.length === 0) {
    const cleanContent = padEndVisible("  0 failures", innerWidth);
    const contentLine = `│${cleanContent}│`;
    return [topBorder, contentLine];
  }

  // Column headers
  const idColWidth = 3;
  const genColWidth = 10;
  const catColWidth = 11;
  const fixedPrefixWidth = idColWidth + 1 + genColWidth + 1 + catColWidth + 1;
  const inputColWidth = Math.max(10, innerWidth - fixedPrefixWidth - 1);

  const headerRow = ` ${padEndVisible("#", idColWidth)} ${padEndVisible("GEN", genColWidth)} ${padEndVisible("CATEGORY", catColWidth)} ${padEndVisible("INPUT / ERROR", inputColWidth)}`;
  const lines: string[] = [
    topBorder,
    `│${padEndVisible(headerRow, innerWidth)}│`,
  ];

  // Failure rows
  for (let idx = 0; idx < model.recentFailures.length; idx++) {
    const failure = model.recentFailures[idx];
    const numStr = String(idx + 1);
    const genStr = failure.generator;
    const catStr = failure.category;

    const shrinkTag =
      failure.shrinkStep > 0 ? ` [shrinking: step ${failure.shrinkStep}]` : "";

    const maxInputLen = Math.max(5, inputColWidth - shrinkTag.length);
    const truncatedInput = truncate(failure.inputs, maxInputLen);
    const inputWithShrink = `${truncatedInput}${shrinkTag}`;

    const mainRow = ` ${padEndVisible(numStr, idColWidth)} ${padEndVisible(genStr, genColWidth)} ${padEndVisible(catStr, catColWidth)} ${padEndVisible(inputWithShrink, inputColWidth)}`;
    lines.push(`│${padEndVisible(mainRow, innerWidth)}│`);

    const errorPrefix = ` ${" ".repeat(idColWidth)} ${" ".repeat(genColWidth)} ${" ".repeat(catColWidth)} └─ `;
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
