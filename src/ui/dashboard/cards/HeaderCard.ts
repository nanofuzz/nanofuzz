import type { DashboardState } from "../DashboardState";
import type { DashboardCard, CardRenderer } from "../DashboardCard";
import {
  padEndVisible,
  renderBoxBottomWithDivider,
  truncate,
} from "../CliRenderers";
import { formatCompactCount, formatElapsedClock } from "../Util";

/**
 * Header card implementing the DashboardCard contract.
 */
export class HeaderCard implements DashboardCard {
  public readonly id = "header";

  /**
   * Checks whether the header card is available to display.
   *
   * @param state The current dashboard state
   * @returns true if the card has data to display
   */
  public isAvailable(state: DashboardState): boolean {
    return isHeaderCardAvailable(state);
  } // fn: isAvailable

  /**
   * Extracts the HeaderCard view-model from the shared dashboard state.
   *
   * @param state The current dashboard state
   * @returns The structured HeaderCardModel
   */
  public extract(state: DashboardState): HeaderCardModel {
    return extractHeaderCard(state);
  } // fn: extract

  /**
   * Returns the appropriate render function for the card.
   */
  public get renderer(): CardRenderer<HeaderCardModel> {
    return renderHeaderCardLines;
  } // get: renderer

  /**
   * Renders the card for the given state and width.
   *
   * @param state The shared dashboard state
   * @param width The target width
   */
  public render(state: DashboardState, width: number): string[] {
    const model = this.extract(state);
    return this.renderer(model, width);
  } // fn: render
} // class: HeaderCard

/**
 * Checks whether the header card is available to display.
 * The header card is always available once testing has started.
 *
 * @param state The current dashboard state
 * @returns true if the card has data to display
 */
export function isHeaderCardAvailable(state: DashboardState): boolean {
  return Boolean(state.target);
} // fn: isHeaderCardAvailable

/**
 * Extracts the HeaderCard view-model from the shared dashboard state.
 *
 * @param state The current dashboard state
 * @returns The structured HeaderCardModel
 */
export function extractHeaderCard(state: DashboardState): HeaderCardModel {
  const elapsedSec = state.elapsedSec;
  const executed = state.executedTests;
  const rate = elapsedSec > 0 ? Math.round(executed / elapsedSec) : 0;
  const stopTarget = formatStopTarget(state);

  return {
    target: state.target,
    toolName: state.toolName,
    toolVersion: state.toolVersion,
    engine: state.engine.toUpperCase(),
    scheduler: state.scheduler.toUpperCase(),
    branding: `${state.toolName} v${state.toolVersion} [${state.engine.toUpperCase()}/${state.scheduler.toUpperCase()}]`,
    elapsedText: formatElapsedClock(elapsedSec),
    executedTests: executed,
    execsPerSec: rate,
    cpuPercent: state.cpuPercent,
    stopTargetText: stopTarget,
  };
} // fn: extractHeaderCard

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
  const leftTitleStr = `Target: ${card.target}`;
  const maxLeftTitleLen = Math.max(0, leftWidth - 4);
  const truncatedLeftTitle = truncate(leftTitleStr, maxLeftTitleLen);
  const leftTitleDashes = Math.max(
    0,
    leftWidth - (truncatedLeftTitle.length + 3)
  );
  const topBorderLeft = `┌─ ${truncatedLeftTitle} ${"─".repeat(leftTitleDashes)}`;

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
  const leftContent = `Elapsed: ${card.elapsedText} | Exec'd: ${execdFormatted} (${card.execsPerSec}/sec) | CPU: ${card.cpuPercent}%`;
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
 * @returns Formatted terminal lines including closing border
 */
export function renderHeaderCardLines(
  model: HeaderCardModel,
  width: number
): string[] {
  const { lines, leftWidth, rightWidth } = renderHeaderCard(model, width);
  lines.push(renderBoxBottomWithDivider(leftWidth, rightWidth));
  return lines;
} // fn: renderHeaderCardLines

// ---------------------------------------------------------------------------
// Helper Functions
// ---------------------------------------------------------------------------

/**
 * Formats the active stop condition and current completion percentage into a concise string.
 *
 * @param state The current dashboard state
 * @returns Human-readable stop target description, e.g. "Stop at: 100k tests (42.5%)"
 */
function formatStopTarget(state: DashboardState): string {
  const pctText = `${state.pct.toFixed(1)}%`;
  const options = state.options;

  if (options.maxTests > 0) {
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
} // fn: formatStopTarget

// ---------------------------------------------------------------------------
// Type Definitions
// ---------------------------------------------------------------------------

export type HeaderCardModel = {
  target: string;
  toolName: string;
  toolVersion: string;
  engine: string;
  scheduler: string;
  branding: string;
  elapsedText: string;
  executedTests: number;
  execsPerSec: number;
  cpuPercent: number;
  stopTargetText: string;
};
