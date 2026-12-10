import type { DashboardCard, CardRenderer } from "../DashboardCard";
import { padEndVisible, truncate } from "../CliRenderers";
import { formatElapsedAgo } from "./WorkerUtilizationCard";
import { toLang } from "../../../fuzzer/mappers/ValueMapper";
import { ProgramLanguage } from "../../../fuzzer/analysis/Types";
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
  protected _lang: ProgramLanguage = "typescript";

  public constructor(maxItemsToDisplay = 5) {
    this._maxItemsToDisplay = maxItemsToDisplay;
  } // fn: constructor

  public isAvailable(): boolean {
    return true;
  } // fn: isAvailable

  public update(msg: FuzzBusyStatusMessage): void {
    if ("lang" in msg && msg.lang) {
      this._lang = msg.lang;
    }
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
      recentFailures:
        this._maxItemsToDisplay > 0
          ? this._failures.slice(-this._maxItemsToDisplay)
          : [],
      lang: this._lang,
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
    const res = failure.result;

    const argStrs = res.input.map((inp) => toLang(model.lang, inp.value));
    const argsText = `(${argStrs.join(", ")})`;

    const shrinkStep = res.shrinkStep ?? 0;
    const shrinkTag = shrinkStep > 0 ? ` [shrinking: step ${shrinkStep}]` : "";

    const countStr =
      failure.count && failure.count > 1 ? ` (x${failure.count})` : "";

    let agoStr = "";
    if (failure.lastSeenTime && failure.lastSeenTime > 0) {
      const elapsedMs = Math.max(0, now - failure.lastSeenTime);
      agoStr = ` (last: ${formatElapsedAgo(elapsedMs)})`;
    }

    const metaSuffix = `${shrinkTag}${countStr}${agoStr}`;
    const maxInputLen = Math.max(5, inputColWidth - metaSuffix.length - 7);
    const truncatedInput = truncate(argsText, maxInputLen);
    const inputWithMeta = `input: ${truncatedInput}${metaSuffix}`;

    const mainRow = ` ${padEndVisible(numStr, idColWidth)} ${padEndVisible(inputWithMeta, inputColWidth)}`;
    lines.push(`│${padEndVisible(mainRow, innerWidth)}│`);

    // Format error line (└─ ...)
    let reason: string;
    if (res.category === "exception") {
      reason = res.exceptionMessage || "Unhandled exception";
    } else if (res.category === "timeout") {
      reason = "Execution timed out";
    } else if (res.category === "badValue") {
      if (failure.failingValidators && failure.failingValidators.length > 0) {
        const valNames = failure.failingValidators.join(", ");
        const extraMsg =
          res.exceptionMessage && res.exceptionMessage.trim().length > 0
            ? ` (${res.exceptionMessage.trim()})`
            : "";
        const label =
          failure.failingValidators.length === 1 ? "property" : "properties";
        reason = `Failed by ${label}: ${valNames}${extraMsg}`;
      } else if (res.passedHuman === "fail") {
        if (
          res.expectedOutput &&
          res.expectedOutput.length > 0 &&
          res.output.length > 0
        ) {
          const expVal = toLang(model.lang, res.expectedOutput[0].value);
          const actVal = toLang(model.lang, res.output[0].value);
          reason = `Example oracle failed: expected ${expVal}, got ${actVal}`;
        } else {
          reason = "Example oracle failed";
        }
      } else if (res.passedImplicit === "fail") {
        const firstOut = res.output[0]?.value;
        if (firstOut === null) {
          reason = "Heuristic validator failed: returned null";
        } else if (firstOut === undefined) {
          reason = "Heuristic validator failed: returned undefined";
        } else if (typeof firstOut === "number" && isNaN(firstOut)) {
          reason = "Heuristic validator failed: returned NaN";
        } else if (
          typeof firstOut === "number" &&
          (firstOut === Infinity || firstOut === -Infinity)
        ) {
          reason = "Heuristic validator failed: returned Infinity";
        } else {
          reason = "Heuristic validator failed";
        }
      } else {
        reason = "Property validation failed";
      }
    } else if (res.category === "disagree") {
      reason = "Oracle disagreement";
    } else if (res.category === "failure" && res.harnessErrors.length > 0) {
      const err = res.harnessErrors[0];
      reason = `[Harness Error] ${err.stage} '${err.fnName}': ${err.message}`;
    } else {
      reason = res.category;
    }

    const errorPrefix = ` ${" ".repeat(idColWidth)} └─ `;
    const availErrorWidth = Math.max(10, innerWidth - errorPrefix.length);
    const truncatedError = truncate(reason, availErrorWidth);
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
  lang: ProgramLanguage;
};
