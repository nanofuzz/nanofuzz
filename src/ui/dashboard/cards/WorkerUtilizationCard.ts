import type { DashboardCard, CardRenderer } from "../DashboardCard";
import { padEndVisible, truncate } from "../CliRenderers";
import {
  FuzzBusyStatusMessage,
  WorkerKind,
  WorkerRestartEvent,
  WorkerTelemetryItem,
} from "../../../fuzzer/Types";

/**
 * Worker utilization card implementing DashboardCard.
 * Tracks rolling 2s utilization, memory usage, and process restart events for all workers.
 */
export class WorkerUtilizationCard implements DashboardCard {
  public readonly id = "workers";

  private _workerHistory: Map<string, WorkerRollingSample[]> = new Map();
  private _latestTelemetry: Map<string, WorkerTelemetryItem> = new Map();
  private _hasUpdates = false;

  public isAvailable(): boolean {
    return this._hasUpdates && this._latestTelemetry.size > 0;
  } // fn: isAvailable

  public update(msg: FuzzBusyStatusMessage): void {
    if (
      msg.type !== "testing" &&
      msg.type !== "waiting-for-generator" &&
      msg.type !== "progress-tick"
    ) {
      return;
    }
    if (!msg.workers || msg.workers.length === 0) {
      return;
    }
    this._hasUpdates = true;
    const now = performance.now();

    for (const w of msg.workers) {
      this._latestTelemetry.set(w.id, structuredClone(w));
      const samples = this._workerHistory.get(w.id) ?? [];
      samples.push({ timestamp: now, busyTimeMs: w.busyTimeMs });

      // Retain samples within rolling window
      const cutoff = now - 2500;
      const keepIndex = samples.findLastIndex((s) => s.timestamp < cutoff);
      const sliced =
        keepIndex > 0
          ? samples.slice(keepIndex)
          : samples.filter((s) => s.timestamp >= cutoff);
      this._workerHistory.set(w.id, sliced);
    }
  } // fn: update

  public extract(): WorkerUtilizationModel {
    const lines: WorkerUtilizationLine[] = [];
    const now = performance.now();

    let numRun = 0;
    let numGen = 0;
    let numTrn = 0;

    for (const [id, telemetry] of this._latestTelemetry.entries()) {
      if (telemetry.kind === "run") numRun++;
      else if (telemetry.kind === "gen") numGen++;
      else if (telemetry.kind === "trn") numTrn++;

      const samples = this._workerHistory.get(id) ?? [];
      let utilizationRatio = 0;

      if (samples.length >= 2) {
        const oldest = samples[0];
        const newest = samples[samples.length - 1];
        const deltaBusy = Math.max(0, newest.busyTimeMs - oldest.busyTimeMs);
        const deltaWall = Math.max(
          newest.timestamp - oldest.timestamp,
          now - oldest.timestamp
        );
        if (deltaWall > 50) {
          utilizationRatio = Math.max(0, Math.min(1, deltaBusy / deltaWall));
        }
      }

      lines.push({
        id: telemetry.id,
        kind: telemetry.kind,
        utilizationPct: Math.round(utilizationRatio * 100),
        utilizationRatio,
        memoryMb: telemetry.memoryMb,
        restarts: telemetry.restarts,
      });
    }

    // Sort workers: execution workers first (R0, R1, ...), then generator (G0), then transformer (T0)
    lines.sort((a, b) => {
      if (a.kind !== b.kind) {
        const order: Record<string, number> = { run: 0, gen: 1, trn: 2 };
        return (order[a.kind] ?? 99) - (order[b.kind] ?? 99);
      }
      return a.id.localeCompare(b.id, undefined, { numeric: true });
    });

    const parts: string[] = [];
    if (numRun > 0) parts.push(`${numRun} Runner${numRun !== 1 ? "s" : ""}`);
    if (numGen > 0) parts.push(`${numGen} Generator${numGen !== 1 ? "s" : ""}`);
    if (numTrn > 0)
      parts.push(`${numTrn} Transformer${numTrn !== 1 ? "s" : ""}`);
    const breakdown = parts.join(", ");
    const windowLabel = breakdown ? `${breakdown}, last 2s` : "last 2s";

    return {
      windowLabel,
      lines,
    };
  } // fn: extract

  public get renderer(): CardRenderer<WorkerUtilizationModel> {
    return renderWorkerUtilizationCardLines;
  } // get: renderer

  public render(width: number): string[] {
    const model = this.extract();
    return this.renderer(model, width);
  } // fn: render
} // class: WorkerUtilizationCard

/**
 * Formats elapsed duration into concise human-readable relative time string.
 *
 * @param ms Duration in milliseconds
 * @returns Formatted string (e.g., '12s ago', '3m ago', '1h ago')
 */
export function formatElapsedAgo(ms: number): string {
  const sec = Math.floor(ms / 1000);
  if (sec < 60) {
    return `${Math.max(0, sec)}s ago`;
  }
  const min = Math.floor(sec / 60);
  if (min < 60) {
    return `${min}m ago`;
  }
  const hours = Math.floor(min / 60);
  return `${hours}h ago`;
} // fn: formatElapsedAgo

/**
 * Unicode progress bar renderer.
 */
function renderBar(ratio: number, barWidth: number): string {
  const filled = Math.max(0, Math.min(barWidth, Math.round(ratio * barWidth)));
  const empty = barWidth - filled;
  return `[${"█".repeat(filled)}${"░".repeat(empty)}]`;
} // fn: renderBar

/**
 * CLI CardRenderer function for WorkerUtilizationCard.
 *
 * @param model The WorkerUtilizationModel view model
 * @param width Target terminal width
 * @returns Formatted terminal lines
 */
export function renderWorkerUtilizationCardLines(
  model: WorkerUtilizationModel,
  width: number
): string[] {
  const termWidth = Math.max(60, width);
  const innerWidth = termWidth - 2;

  const titleText = `Worker Utilization (${model.windowLabel})`;
  const dashesNeeded = Math.max(0, innerWidth - (titleText.length + 3));
  const topBorder = `├─ ${titleText} ${"─".repeat(dashesNeeded)}┤`;

  const lines: string[] = [topBorder];
  const barWidth = 10;
  const now = Date.now();

  for (const item of model.lines) {
    const idPad = item.id.padEnd(2, " ");
    const pctStr = `${item.utilizationPct}%`.padStart(4, " ");
    const bar = renderBar(item.utilizationRatio, barWidth);
    const memStr =
      item.memoryMb !== undefined
        ? `${String(item.memoryMb).padStart(3, " ")} MB RAM`
        : " -- MB RAM";

    let resetNote = "";
    if (item.restarts.length > 0) {
      const lastReset = item.restarts[item.restarts.length - 1];
      const elapsedMs = Math.max(0, now - lastReset.time);
      const ago = formatElapsedAgo(elapsedMs);
      const reason = lastReset.reason;
      const count = item.restarts.length;
      const resetCountStr =
        count === 1
          ? `1 reset after ${reason}, ${ago}`
          : `${count} resets, last after ${reason}, ${ago}`;
      resetNote = ` (${resetCountStr})`;
    }

    const rowContent = `${idPad}: ${pctStr} ${bar}  ${memStr}${resetNote}`;
    lines.push(
      `│ ${padEndVisible(truncate(rowContent, innerWidth - 2), innerWidth - 2)} │`
    );
  }

  return lines;
} // fn: renderWorkerUtilizationCardLines

/**
 * Rolling sample snapshot for worker activity.
 */
type WorkerRollingSample = {
  timestamp: number;
  busyTimeMs: number;
};

/**
 * Line item in WorkerUtilizationModel.
 */
export type WorkerUtilizationLine = {
  id: string;
  kind: WorkerKind;
  utilizationPct: number;
  utilizationRatio: number;
  memoryMb?: number;
  restarts: WorkerRestartEvent[];
};

/**
 * View model extracted from WorkerUtilizationCard.
 */
export type WorkerUtilizationModel = {
  windowLabel: string;
  lines: WorkerUtilizationLine[];
};
