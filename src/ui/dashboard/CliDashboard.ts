import { FuzzBusyStatusMessage } from "../../fuzzer/Types";
import { DashboardState } from "./DashboardState";
import { DashboardCard } from "./DashboardCard";
import { HeaderCard } from "./cards/HeaderCard";

/**
 * Terminal dashboard coordinator managing the render loop, alternate screen buffer,
 * and card presentation.
 */
export class CliDashboard {
  private _state: DashboardState;
  private _stdout: NodeJS.WriteStream;
  private _asCli?: (fn: () => void) => void;
  private _refreshIntervalMs: number;
  private _timer?: NodeJS.Timeout;
  private _isRunning = false;
  private _resizeListener?: () => void;
  private _cards: DashboardCard[];

  public constructor(state: DashboardState, options?: CliDashboardOptions) {
    this._state = state;
    this._stdout = options?.stdout ?? process.stdout;
    this._asCli = options?.asCli;
    this._refreshIntervalMs = options?.refreshIntervalMs ?? 200;
    this._cards = options?.cards ?? [new HeaderCard()];
  } // fn: constructor

  public get state(): DashboardState {
    return this._state;
  } // fn: state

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
   * Forwards a fuzzer busy status message to the state aggregator.
   *
   * @param msg Fuzzer status update message
   */
  public update(msg: FuzzBusyStatusMessage): void {
    this._state.update(msg);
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
    for (const card of this._cards) {
      if (card.isAvailable(this._state)) {
        const cardLines = card.render(this._state, width);
        allLines.push(...cardLines);
      }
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
  stdout?: NodeJS.WriteStream;
  asCli?: (fn: () => void) => void;
  refreshIntervalMs?: number;
  cards?: DashboardCard[];
};
