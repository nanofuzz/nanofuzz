import { FuzzBusyStatusMessage } from "../../fuzzer/Types";
import { DashboardCard } from "./DashboardCard";
import {
  padEndVisible,
  renderBoxBottom,
  renderBoxBottomWithDivider,
} from "./CliRenderers";
import { ConsoleIsolator } from "../ConsoleIsolator";

/**
 * Terminal dashboard coordinator managing the render loop, alternate screen buffer,
 * and card presentation.
 */
export class CliDashboard {
  private _isolator: ConsoleIsolator;
  private _refreshIntervalMs: number;
  private _timer?: NodeJS.Timeout;
  private _isRunning = false;
  private _resizeListener?: () => void;
  private _cards: DashboardCard[];

  public constructor(cards: DashboardCard[], options: CliDashboardOptions) {
    this._cards = cards;
    this._isolator = options.isolator;
    this._refreshIntervalMs = options.refreshIntervalMs;
  } // fn: constructor

  public get cards(): DashboardCard[] {
    return this._cards;
  } // fn: cards

  public get isRunning(): boolean {
    return this._isRunning;
  } // fn: isRunning

  /**
   * Starts the dashboard render loop and activates the terminal alternate buffer.
   */
  public start(): void {
    if (this._isRunning) return;
    this._isRunning = true;

    this._isolator.writeDirect("\x1B[?1049h\x1B[2J\x1B[H\x1B[?25l");

    this._resizeListener = () => {
      this.render();
    };
    process.stdout.on("resize", this._resizeListener);

    this.render();
    this._timer = setInterval(() => {
      this.render();
    }, this._refreshIntervalMs);
  } // fn: start

  /**
   * Stops the dashboard, restores the main terminal screen buffer, and restores cursor.
   */
  public stop(): void {
    if (!this._isRunning) return;
    this._isRunning = false;

    if (this._timer) {
      clearInterval(this._timer);
      this._timer = undefined;
    }

    if (this._resizeListener) {
      process.stdout.removeListener("resize", this._resizeListener);
      this._resizeListener = undefined;
    }

    this._isolator.writeDirect("\x1B[0m\x1B[?25h\x1B[?1049l");
  } // fn: stop

  /**
   * Forwards a fuzzer busy status message to each card.
   *
   * @param msg Fuzzer status update message
   */
  public update(msg: FuzzBusyStatusMessage): void {
    for (const card of this._cards) {
      try {
        card.update(msg);
      } catch {
        // Isolate update errors per-card so fuzzer never crashes
      }
    }
  } // fn: update

  /**
   * Renders the current dashboard snapshot to the terminal.
   */
  public render(): void {
    if (!this._isRunning) return;

    const width =
      process.stdout.columns && process.stdout.columns > 0
        ? process.stdout.columns
        : 80;

    const allLines: string[] = [];
    const activeCards = this._cards.filter((c) => {
      try {
        return c.isAvailable();
      } catch {
        return false;
      }
    });

    for (const card of activeCards) {
      try {
        const cardLines = card.render(width);
        allLines.push(...cardLines);
      } catch (err: unknown) {
        const errName = err instanceof Error ? err.name : "Error";
        const errMsg = err instanceof Error ? err.message : String(err);
        const innerWidth = Math.max(0, width - 2);
        allLines.push(
          `├─ ${card.id} ${"─".repeat(Math.max(0, innerWidth - card.id.length - 4))}┤`
        );
        allLines.push(
          `│ ${padEndVisible(`[${errName}: ${errMsg}]`, innerWidth - 2)} │`
        );
      }
    }

    if (activeCards.length === 1 && activeCards[0].id === "header") {
      const rightWidth = Math.max(28, width - Math.max(30, width - 28 - 3) - 3);
      const leftWidth = Math.max(30, width - rightWidth - 3);
      allLines.push(renderBoxBottomWithDivider(leftWidth, rightWidth));
    } else if (allLines.length > 0) {
      allLines.push(renderBoxBottom(width));
    }

    const frame = "\x1B[H" + allLines.join("\r\n") + "\x1B[J";
    this._isolator.writeDirect(frame);
  } // fn: render
} // class: CliDashboard

// ---------------------------------------------------------------------------
// Type Definitions
// ---------------------------------------------------------------------------

export type CliDashboardOptions = {
  isolator: ConsoleIsolator;
  refreshIntervalMs: number;
};
