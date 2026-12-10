import {
  WorkerUtilizationCard,
  formatElapsedAgo,
  renderWorkerUtilizationCardLines,
  WorkerUtilizationModel,
} from "./WorkerUtilizationCard";
import { CurrentRunStats, FuzzBusyStatusMessage } from "../../../fuzzer/Types";

describe("ui/dashboard/cards/WorkerUtilizationCard", () => {
  it("reports unavailable before receiving worker telemetry", () => {
    const card = new WorkerUtilizationCard();
    expect(card.isAvailable()).toBeFalse();

    const emptyMsg: FuzzBusyStatusMessage = {
      type: "testing",
      fnName: "testFn",
      lang: "typescript",
      inputs: [],
      stats: createEmptyStats(),
      pct: 0,
      workers: [],
      stillInjecting: false,
      isCancelled: false,
      recentFailures: [],
      recentHarnessErrors: [],
    };
    card.update(emptyMsg);
    expect(card.isAvailable()).toBeFalse();
  });

  it("updates and extracts worker telemetry for run, gen, and trn workers", () => {
    const card = new WorkerUtilizationCard();

    const msg1: FuzzBusyStatusMessage = {
      type: "testing",
      fnName: "testFn",
      lang: "typescript",
      inputs: [],
      stats: createEmptyStats(),
      pct: 10,
      stillInjecting: false,
      isCancelled: false,
      workers: [
        { id: "R0", kind: "run", busyTimeMs: 0, memoryMb: 42, restarts: [] },
        { id: "R1", kind: "run", busyTimeMs: 0, memoryMb: 38, restarts: [] },
        {
          id: "R2",
          kind: "run",
          busyTimeMs: 0,
          memoryMb: 41,
          restarts: [
            {
              time: Date.now() - 180000,
              reason: "timeout",
            },
          ],
        },
        { id: "G0", kind: "gen", busyTimeMs: 0, memoryMb: 55, restarts: [] },
        { id: "T0", kind: "trn", busyTimeMs: 0, memoryMb: 30, restarts: [] },
      ],
      recentFailures: [],
      recentHarnessErrors: [],
    };
    card.update(msg1);
    expect(card.isAvailable()).toBeTrue();

    const modelInitial = card.extract();
    expect(modelInitial.windowLabel).toBe(
      "3 Runners, 1 Generator, 1 Transformer, last 2s"
    );
    expect(modelInitial.lines.length).toBe(5);

    // Verify ordering: R0, R1, R2, G0, T0
    expect(modelInitial.lines.map((l) => l.id)).toEqual([
      "R0",
      "R1",
      "R2",
      "G0",
      "T0",
    ]);
  });

  it("formats relative elapsed time correctly", () => {
    expect(formatElapsedAgo(5000)).toBe("5s ago");
    expect(formatElapsedAgo(59000)).toBe("59s ago");
    expect(formatElapsedAgo(180000)).toBe("3m ago");
    expect(formatElapsedAgo(3600000)).toBe("1h ago");
    expect(formatElapsedAgo(7200000)).toBe("2h ago");
  });

  it("renders lines with box borders, utilization bars, RAM, and restart notes", () => {
    const model: WorkerUtilizationModel = {
      windowLabel: "4 run, 1 gen, 1 trn, last 2s",
      lines: [
        {
          id: "R0",
          kind: "run",
          utilizationPct: 84,
          utilizationRatio: 0.84,
          memoryMb: 42,
          restarts: [],
        },
        {
          id: "R1",
          kind: "run",
          utilizationPct: 79,
          utilizationRatio: 0.79,
          memoryMb: 38,
          restarts: [],
        },
        {
          id: "R2",
          kind: "run",
          utilizationPct: 82,
          utilizationRatio: 0.82,
          memoryMb: 41,
          restarts: [
            {
              time: Date.now() - 180000,
              reason: "timeout",
            },
          ],
        },
        {
          id: "R3",
          kind: "run",
          utilizationPct: 75,
          utilizationRatio: 0.75,
          memoryMb: 39,
          restarts: [],
        },
        {
          id: "G0",
          kind: "gen",
          utilizationPct: 15,
          utilizationRatio: 0.15,
          memoryMb: 55,
          restarts: [],
        },
        {
          id: "T0",
          kind: "trn",
          utilizationPct: 5,
          utilizationRatio: 0.05,
          memoryMb: 30,
          restarts: [],
        },
      ],
    };

    const rendered = renderWorkerUtilizationCardLines(model, 80);
    expect(rendered.length).toBe(7); // 1 header border + 6 worker rows
    expect(rendered[0]).toContain(
      "Worker Utilization (4 run, 1 gen, 1 trn, last 2s)"
    );
    expect(rendered[1]).toContain("R0:  84% [████████░░]   42 MB RAM");
    expect(rendered[3]).toContain(
      "R2:  82% [████████░░]   41 MB RAM (1 reset after timeout, 3m ago)"
    );
    expect(rendered[5]).toContain("G0:  15% [██░░░░░░░░]   55 MB RAM");
    expect(rendered[6]).toContain("T0:   5% [█░░░░░░░░░]   30 MB RAM");
  });
});

/**
 * Creates empty CurrentRunStats structure for tests.
 */
function createEmptyStats(): CurrentRunStats {
  return {
    counters: {
      inputsInjected: 0,
      inputsGenerated: 0,
      dupesGenerated: 0,
      dupesSequential: 0,
      erroredTests: 0,
      failedTests: 0,
      passedTests: 0,
      inputsSkipped: 0,
      inputsInterrupted: 0,
    },
    outcomes: {
      total: 0,
      exceptions: 0,
      timeouts: 0,
      categories: {
        ok: 0,
        badValue: 0,
        exception: 0,
        timeout: 0,
        disagree: 0,
        failure: 0,
        skip: 0,
      },
      oracles: {
        heuristic: { pass: 0, fail: 0, unknown: 0 },
        human: { pass: 0, fail: 0, unknown: 0 },
        property: { pass: 0, fail: 0, unknown: 0 },
      },
      firstFailure: undefined,
    },
    timers: {
      startTime: 0,
      startGenTime: 0,
    },
  };
} // fn: createEmptyStats
