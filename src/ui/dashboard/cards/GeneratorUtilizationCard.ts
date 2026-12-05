import type { DashboardCard, CardRenderer } from "../DashboardCard";
import { padEndVisible, truncate } from "../CliRenderers";
import {
  FuzzBusyStatusMessage,
  FuzzGeneratorStatsBase,
  FuzzOptions,
} from "../../../fuzzer/Types";

/**
 * Display names and keys for each supported input generator.
 */
const GENERATOR_ORDER = [
  { key: "MutationInputGenerator", label: "Mutation" },
  { key: "RandomInputGenerator", label: "Random" },
  { key: "AiInputGenerator", label: "AI" },
  { key: "UserInputGenerator", label: "User" },
  { key: "SeedInputGenerator", label: "Seed" },
] as const;

/**
 * Unicode progress bar blocks.
 */
function renderBar(ratio: number, barWidth: number): string {
  const filled = Math.max(0, Math.min(barWidth, Math.round(ratio * barWidth)));
  const empty = barWidth - filled;
  return `[${"█".repeat(filled)}${"░".repeat(empty)}]`;
} // fn: renderBar

/**
 * Rolling generator sample for tracking recent activity.
 */
type RollingSample = {
  timestamp: number;
  genInputs: number;
  dupeInputs: number;
  interestingHits: number;
  totalGenTimeMs: number;
};

/**
 * Generator utilization card implementing DashboardCard.
 * Self-contained: tracks rolling 2s window of generator productivity, cost, and exhaustion.
 */
export class GeneratorUtilizationCard implements DashboardCard {
  public readonly id = "generators";

  private _options: FuzzOptions;
  private _history: Map<string, RollingSample[]> = new Map();
  private _lastStats: Map<string, FuzzGeneratorStatsBase> = new Map();
  private _exhaustedGens: Set<string> = new Set();
  private _hasUpdates = false;

  public constructor(options: FuzzOptions) {
    this._options = options;
  } // fn: constructor

  public isAvailable(): boolean {
    return this._hasUpdates;
  } // fn: isAvailable

  public update(msg: FuzzBusyStatusMessage): void {
    if (msg.type !== "testing" && msg.type !== "waiting-for-generator") {
      return;
    }
    const now = performance.now();
    this._hasUpdates = true;

    const currentGenStats = msg.generatorStats;
    if (currentGenStats) {
      for (const { key } of GENERATOR_ORDER) {
        let gen: FuzzGeneratorStatsBase | undefined;
        if (key === "RandomInputGenerator")
          gen = currentGenStats.RandomInputGenerator;
        else if (key === "MutationInputGenerator")
          gen = currentGenStats.MutationInputGenerator;
        else if (key === "AiInputGenerator")
          gen = currentGenStats.AiInputGenerator;
        else if (key === "UserInputGenerator")
          gen = currentGenStats.UserInputGenerator;
        if (!gen) continue;

        const prev = this._lastStats.get(key);
        if (prev) {
          const dGen = Math.max(
            0,
            gen.counters.inputsGenerated - prev.counters.inputsGenerated
          );
          const dDupe = Math.max(
            0,
            gen.counters.dupesGenerated - prev.counters.dupesGenerated
          );
          const dTime = Math.max(0, gen.timers.gen - prev.timers.gen);

          if (dGen > 0) {
            const samples = this._history.get(key) ?? [];
            samples.push({
              timestamp: now,
              genInputs: dGen,
              dupeInputs: dDupe,
              interestingHits: 0,
              totalGenTimeMs: dTime,
            });
            this._history.set(key, samples);
          }
        }
        this._lastStats.set(key, structuredClone(gen));
      }
    }

    // Prune samples older than 2s
    const cutoff = now - 2000;
    for (const [key, samples] of this._history.entries()) {
      const filtered = samples.filter((s) => s.timestamp >= cutoff);
      this._history.set(key, filtered);
    }
  } // fn: update

  public extract(): GeneratorUtilizationModel {
    const lines: GeneratorUtilizationLine[] = [];
    const windowTotals: Record<
      string,
      { gen: number; dupe: number; timeMs: number }
    > = {};

    let totalWindowInputs = 0;
    for (const { key } of GENERATOR_ORDER) {
      const samples = this._history.get(key) ?? [];
      let gen = 0;
      let dupe = 0;
      let timeMs = 0;
      for (const s of samples) {
        gen += s.genInputs;
        dupe += s.dupeInputs;
        timeMs += s.totalGenTimeMs;
      }
      windowTotals[key] = { gen, dupe, timeMs };
      totalWindowInputs += gen;
    }

    for (const { key, label } of GENERATOR_ORDER) {
      const isEnabled = this._isGeneratorEnabled(key);
      const isExhausted = this._exhaustedGens.has(key);
      const totals = windowTotals[key] ?? { gen: 0, dupe: 0, timeMs: 0 };

      const shareRatio =
        totalWindowInputs > 0 ? totals.gen / totalWindowInputs : 0;
      const sharePct = Math.round(shareRatio * 100);

      const execd = Math.max(0, totals.gen - totals.dupe);
      const execdPct =
        totals.gen > 0 ? Math.round((execd / totals.gen) * 100) : 100;

      const avgMs =
        totals.gen > 0 ? (totals.timeMs / totals.gen).toFixed(1) : "0.0";

      lines.push({
        label,
        sharePct,
        shareRatio,
        execdPct,
        interesting: 0,
        avgMsPerInput: `${avgMs} ms/input`,
        isEnabled,
        isExhausted,
      });
    }

    return {
      windowLabel: "last 2s",
      lines,
    };
  } // fn: extract

  public get renderer(): CardRenderer<GeneratorUtilizationModel> {
    return renderGeneratorUtilizationCardLines;
  } // get: renderer

  public render(width: number): string[] {
    const model = this.extract();
    return this.renderer(model, width);
  } // fn: render

  private _isGeneratorEnabled(key: string): boolean {
    const gens: Record<string, { enabled?: boolean }> =
      this._options.generators;
    return Boolean(gens[key]?.enabled !== false);
  } // fn: _isGeneratorEnabled
} // class: GeneratorUtilizationCard

/**
 * CLI CardRenderer function for GeneratorUtilizationCard.
 *
 * @param model The GeneratorUtilizationModel view model
 * @param width Target terminal width
 * @returns Formatted terminal lines
 */
export function renderGeneratorUtilizationCardLines(
  model: GeneratorUtilizationModel,
  width: number
): string[] {
  const termWidth = Math.max(60, width);
  const innerWidth = termWidth - 2;

  // Title line: ├─ Generator Utilization (last 2s) ──────────────────────────────────...┤
  const titleText = `Generator Utilization (${model.windowLabel})`;
  const dashesNeeded = Math.max(0, innerWidth - (titleText.length + 3));
  const topBorder = `├─ ${titleText} ${"─".repeat(dashesNeeded)}┤`;

  const lines: string[] = [topBorder];
  const barWidth = 12;

  for (const item of model.lines) {
    if (!item.isEnabled) continue;

    const labelPad = item.label.padEnd(8, " ");
    const pctStr = `${item.sharePct}%`.padStart(3, " ");
    const bar = renderBar(item.shareRatio, barWidth);

    const details = item.isExhausted
      ? "(exhausted)"
      : `${`exec'd: ${item.execdPct}%`.padStart(11, " ")} | interesting: ${item.interesting} | ${item.avgMsPerInput.padStart(13, " ")}`;

    const rowContent = `• ${labelPad}: ${pctStr} ${bar} ${details}`;
    lines.push(
      `│ ${padEndVisible(truncate(rowContent, innerWidth - 2), innerWidth - 2)} │`
    );
  }

  return lines;
} // fn: renderGeneratorUtilizationCardLines

// ---------------------------------------------------------------------------
// Type Definitions
// ---------------------------------------------------------------------------

export type GeneratorUtilizationLine = {
  label: string;
  sharePct: number;
  shareRatio: number;
  execdPct: number;
  interesting: number;
  avgMsPerInput: string;
  isEnabled: boolean;
  isExhausted: boolean;
};

export type GeneratorUtilizationModel = {
  windowLabel: string;
  lines: GeneratorUtilizationLine[];
};
