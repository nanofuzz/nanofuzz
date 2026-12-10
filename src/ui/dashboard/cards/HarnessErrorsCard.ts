import type { DashboardCard, CardRenderer } from "../DashboardCard";
import { padEndVisible, truncate } from "../CliRenderers";
import { formatElapsedAgo } from "./WorkerUtilizationCard";
import {
  FailureSummaryItem,
  FuzzBusyStatusMessage,
} from "../../../fuzzer/Types";
import { ProgramLanguage } from "../../../fuzzer/analysis/Types";
import { toLang } from "../../../fuzzer/mappers/ValueMapper";

/**
 * Dedicated Harness Errors card implementing the DashboardCard contract.
 * Displays real-time companion transformer/validator runtime errors.
 * Hidden unless harness errors are present.
 */
export class HarnessErrorsCard implements DashboardCard {
  public readonly id = "harness-errors";

  protected _errors: FailureSummaryItem[] = [];
  protected _totalErrors = 0;
  protected _maxItemsToDisplay = 5;
  protected _lang: ProgramLanguage = "typescript";

  public constructor(maxItemsToDisplay = 5) {
    this._maxItemsToDisplay = maxItemsToDisplay;
  } // fn: constructor

  public isAvailable(): boolean {
    return this._errors.length > 0 || this._totalErrors > 0;
  } // fn: isAvailable

  public update(msg: FuzzBusyStatusMessage): void {
    if ("lang" in msg && msg.lang) {
      this._lang = msg.lang;
    }
    if ("stats" in msg && msg.stats) {
      this._totalErrors = msg.stats.outcomes.categories.failure ?? 0;
    }
    if (
      "recentHarnessErrors" in msg &&
      Array.isArray(msg.recentHarnessErrors)
    ) {
      this._errors = [...msg.recentHarnessErrors];
    }
  } // fn: update

  public extract(): HarnessErrorsCardModel {
    return {
      totalErrors: this._totalErrors,
      recentErrors:
        this._maxItemsToDisplay > 0
          ? this._errors.slice(-this._maxItemsToDisplay)
          : [],
      lang: this._lang,
    };
  } // fn: extract

  public get renderer(): CardRenderer<HarnessErrorsCardModel> {
    return renderHarnessErrorsCardLines;
  } // get: renderer

  public render(width: number): string[] {
    const model = this.extract();
    return this.renderer(model, width);
  } // fn: render
} // class: HarnessErrorsCard

/**
 * CLI CardRenderer function for HarnessErrorsCard.
 *
 * @param model The HarnessErrorsCard view model
 * @param width Target terminal width
 * @returns Formatted terminal lines
 */
export function renderHarnessErrorsCardLines(
  model: HarnessErrorsCardModel,
  width: number
): string[] {
  const termWidth = Math.max(60, width);
  const innerWidth = termWidth - 2;

  const displayedCount = model.recentErrors.length;
  const uniqueCount = model.recentErrors.length;
  let titleDetail: string;
  if (model.totalErrors === 0 || uniqueCount === 0) {
    titleDetail = "0 detected";
  } else if (uniqueCount > displayedCount) {
    titleDetail = `last ${displayedCount} of ${uniqueCount} detected`;
  } else {
    titleDetail = `${uniqueCount} detected`;
  }

  const titleText = `Test Harness Errors (${titleDetail})`;
  const dashesNeeded = Math.max(0, innerWidth - (titleText.length + 3));
  const topBorder = `├─ ${titleText} ${"─".repeat(dashesNeeded)}┤`;

  if (model.recentErrors.length === 0) {
    return [];
  }

  const maxIdLen = model.recentErrors.reduce(
    (max, f) => Math.max(max, String(f.id).length + 1),
    2
  );
  const idColWidth = maxIdLen;
  const lines: string[] = [topBorder];
  const now = performance.now();

  for (let idx = 0; idx < model.recentErrors.length; idx++) {
    const failure = model.recentErrors[idx];
    const numStr = `#${failure.id}`;
    const res = failure.result;

    const argStrs = res.input.map((inp) => toLang(model.lang, inp.value));
    const argsText = `(${argStrs.join(", ")})`;

    const count = failure.count ?? 1;
    const timesStr = count === 1 ? "1 time" : `${count} times`;

    let agoStr = "0s ago";
    if (failure.lastSeenTime && failure.lastSeenTime > 0) {
      const elapsedMs = Math.max(0, now - failure.lastSeenTime);
      agoStr = formatElapsedAgo(elapsedMs);
    }

    const rightMeta = `(${timesStr}, last: ${agoStr})`;
    const prefix = ` ${padEndVisible(numStr, idColWidth)} input: `;
    const availForInput = Math.max(
      10,
      innerWidth - prefix.length - rightMeta.length - 1
    );
    const truncatedInput = truncate(argsText, availForInput);
    const leftText = `${prefix}${truncatedInput}`;

    const mainRow = `${leftText}${" ".repeat(Math.max(1, innerWidth - leftText.length - rightMeta.length))}${rightMeta}`;
    lines.push(`│${padEndVisible(mainRow, innerWidth)}│`);

    let reason: string;
    if (res.harnessErrors && res.harnessErrors.length > 0) {
      const err = res.harnessErrors[0];
      reason = `${err.stage} '${err.fnName}': ${err.message}`;
    } else {
      reason = "Harness runtime error";
    }

    const errorPrefix = ` ${" ".repeat(idColWidth)} └─ `;
    const availErrorWidth = Math.max(10, innerWidth - errorPrefix.length);
    const truncatedError = truncate(reason, availErrorWidth);
    const errorRow = `${errorPrefix}${truncatedError}`;
    lines.push(`│${padEndVisible(errorRow, innerWidth)}│`);
  }

  return lines;
} // fn: renderHarnessErrorsCardLines

// ---------------------------------------------------------------------------
// Type Definitions
// ---------------------------------------------------------------------------

export type HarnessErrorsCardModel = {
  totalErrors: number;
  recentErrors: FailureSummaryItem[];
  lang: ProgramLanguage;
};
