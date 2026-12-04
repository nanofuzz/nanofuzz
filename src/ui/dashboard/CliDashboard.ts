import { FuzzBusyStatusMessage } from "../../fuzzer/Types";
import { DashboardCard } from "./DashboardCard";
import { renderBoxBottom, renderBoxBottomWithDivider } from "./CliRenderers";

/**
 * Terminal dashboard coordinator managing the render loop, alternate screen buffer,
 * and card presentation.
 */
export class CliDashboard {
  private _stdout: CliDashboardStream;
  private _asCli?: (fn: () => void) => void;
  private _refreshIntervalMs: number;
  private _timer?: NodeJS.Timeout;
  private _isRunning = false;
  private _resizeListener?: () => void;
  private _cards: DashboardCard[];

  public constructor(cards: DashboardCard[], options?: CliDashboardOptions) {
    this._cards = cards;
    this._stdout = options?.stdout ?? process.stdout;
    this._asCli = options?.asCli;
    this._refreshIntervalMs = options?.refreshIntervalMs ?? 200;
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

    this._runCli(() => {
      // Enter alternate screen buffer, clear screen, and hide cursor
      this._stdout.write("\x1B[?1049h\x1B[2J\x1B[H\x1B[?25l");
    });

    this._resizeListener = () => {
      this.render();
    };
    this._stdout.on("resize", this._resizeListener);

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
      this._stdout.removeListener("resize", this._resizeListener);
      this._resizeListener = undefined;
    }

    this._runCli(() => {
      // Restore cursor, leave alternate screen buffer, and reset terminal attributes
      this._stdout.write("\x1B[0m\x1B[?25h\x1B[?1049l");
    });
  } // fn: stop

  /**
   * Forwards a fuzzer busy status message to each card.
   *
   * @param msg Fuzzer status update message
   */
  public update(msg: FuzzBusyStatusMessage): void {
    for (const card of this._cards) {
      card.update(msg);
    }
  } // fn: update

  /**
   * Renders the current dashboard snapshot to the terminal.
   */
  public render(): void {
    if (!this._isRunning) return;

    const width =
      this._stdout.columns && this._stdout.columns > 0
        ? this._stdout.columns
        : 80;

    const allLines: string[] = [];
    const activeCards = this._cards.filter((c) => c.isAvailable());

    for (const card of activeCards) {
      const cardLines = card.render(width);
      allLines.push(...cardLines);
    }

    if (activeCards.length === 1 && activeCards[0].id === "header") {
      const rightWidth = Math.max(28, width - Math.max(30, width - 28 - 3) - 3);
      const leftWidth = Math.max(30, width - rightWidth - 3);
      allLines.push(renderBoxBottomWithDivider(leftWidth, rightWidth));
    } else if (allLines.length > 0) {
      allLines.push(renderBoxBottom(width));
    }

    const frame = "\x1B[H" + allLines.join("\r\n") + "\x1B[J";
    this._runCli(() => {
      this._stdout.write(frame);
    });
  } // fn: render

  private _runCli(fn: () => void): void {
    if (this._asCli) {
      this._asCli(fn);
    } else {
      fn();
    }
  } // fn: _runCli
} // class: CliDashboard

// ---------------------------------------------------------------------------
// Type Definitions
// ---------------------------------------------------------------------------

export type CliDashboardOptions = {
  stdout?: CliDashboardStream;
  asCli?: (fn: () => void) => void;
  refreshIntervalMs?: number;
};

/**
 * Interface representing standard output write stream capabilities needed by CliDashboard.
 */
export interface CliDashboardStream {
  columns?: number;
  write(buffer: string | Uint8Array): boolean;
  on(event: string, listener: (...args: unknown[]) => void): this;
  removeListener(event: string, listener: (...args: unknown[]) => void): this;
}
