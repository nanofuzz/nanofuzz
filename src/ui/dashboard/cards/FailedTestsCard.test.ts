import { FailedTestsCard, renderFailedTestsCardLines } from "./FailedTestsCard";
import { ArgValueType } from "../../../fuzzer/analysis/Types";
import {
  FailureSummaryItem,
  FuzzBusyStatusMessage,
  FuzzIoElement,
  FuzzTestResult,
} from "../../../fuzzer/Types";
import { createCliDashboard } from "../DashboardFactory";
import { ConsoleIsolator } from "../../ConsoleIsolator";
import { CpuSampler } from "../../../fuzzer/Util";
import { FuzzConfigStore } from "../../../fuzzer/FuzzConfigStore";

function makeInput(
  value: ArgValueType,
  name = "arg",
  offset = 0
): FuzzIoElement {
  return {
    name,
    offset,
    value,
    origin: { type: "unknown" },
  };
} // fn: makeInput

function makeDummyTestResult(
  overrides: Partial<FuzzTestResult> = {}
): FuzzTestResult {
  return {
    pinned: false,
    inputGenerated: {
      tick: 0,
      value: [],
      source: { type: "unknown" },
    },
    input: [],
    output: [],
    exception: false,
    timeout: false,
    passedImplicit: "pass",
    passedHuman: "pass",
    passedValidator: "pass",
    passedValidators: [],
    harnessErrors: [],
    timers: { gen: 0, transform: 0, run: 0 },
    category: "badValue",
    interestingReasons: [],
    ...overrides,
  };
} // fn: makeDummyTestResult

describe("FailedTestsCard", () => {
  it("initializes as available and renders clean 0 failures state", () => {
    const card = new FailedTestsCard();
    expect(card.isAvailable()).toBeTrue();

    const lines = card.render(80);
    expect(lines.length).toBe(2);
    expect(lines[0]).toContain("├─ Unique Test Failures (0 detected)");
    expect(lines[1]).toContain("0 failures");
  });

  it("updates from FuzzBusyStatusMessage and renders failure table", () => {
    const card = new FailedTestsCard();

    const failures: FailureSummaryItem[] = [
      {
        id: 1,
        result: makeDummyTestResult({
          input: [makeInput('{"a": [null, NaN]}', "s", 0)],
          passedValidators: [["fail"]],
        }),
        failingValidators: ["valid_json"],
        count: 1,
        lastSeenTime: 1000,
      },
      {
        id: 2,
        result: makeDummyTestResult({
          input: [makeInput("def foo():\n    return 1/0", "code", 0)],
          category: "exception",
          exception: true,
          exceptionDetails: {
            name: "ZeroDivisionError",
            message: "division by zero",
          },
        }),
        count: 3,
        lastSeenTime: 1000,
      },
    ];

    const msg: FuzzBusyStatusMessage = {
      type: "testing",
      fnName: "testFn",
      lang: "typescript",
      inputs: [],
      stats: {
        counters: {
          inputsInjected: 0,
          inputsGenerated: 50,
          dupesGenerated: 0,
          dupesSequential: 0,
          erroredTests: 0,
          failedTests: 2,
          passedTests: 48,
          inputsSkipped: 0,
          inputsInterrupted: 0,
        },
        outcomes: {
          total: 50,
          exceptions: 1,
          timeouts: 0,
          categories: {
            ok: 48,
            badValue: 1,
            timeout: 0,
            exception: 1,
            skip: 0,
            disagree: 0,
            failure: 0,
          },
          oracles: {
            heuristic: { pass: 49, fail: 1, unknown: 0 },
            human: { pass: 0, fail: 0, unknown: 50 },
            property: { pass: 48, fail: 1, unknown: 1 },
          },
        },
        timers: {
          startTime: 1000,
          startGenTime: 1000,
        },
      },
      pct: 50,
      stillInjecting: false,
      isCancelled: false,
      workers: [],
      recentFailures: failures,
      recentHarnessErrors: [],
    };

    card.update(msg);
    const model = card.extract();
    expect(model.totalFailures).toBe(2);
    expect(model.recentFailures.length).toBe(2);

    const lines = card.render(80);
    expect(lines[0]).toContain("Unique Test Failures (2 detected)");

    const fullRender = lines.join("\n");
    expect(fullRender).toContain("#1");
    expect(fullRender).toContain("#2");
    expect(fullRender).toContain("Failed by property: valid_json");
    expect(fullRender).toContain("ZeroDivisionError: division by zero");
  });

  it("renders active shrinking annotations when shrinkStep > 0", () => {
    const failures: FailureSummaryItem[] = [
      {
        id: 1,
        result: makeDummyTestResult({
          input: [makeInput("x".repeat(4096), "s", 0)],
          category: "exception",
          exception: true,
          exceptionDetails: {
            name: "RecursionError",
            message: "maximum recursion depth exceeded",
          },
          shrinkStep: 14,
        }),
        count: 1,
        lastSeenTime: performance.now(),
      },
    ];

    const model = {
      totalFailures: 1,
      recentFailures: failures,
      lang: "typescript" as const,
    };

    const lines = renderFailedTestsCardLines(model, 90);
    const fullRender = lines.join("\n");
    expect(fullRender).toContain("[shrinking: step 14]");
    expect(fullRender).toContain("RecursionError");
  });

  it("handles narrow terminal width gracefully with truncation", () => {
    const failures: FailureSummaryItem[] = [
      {
        id: 1,
        result: makeDummyTestResult({
          input: [
            makeInput("hello", "a", 0),
            makeInput([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], "b", 1),
          ],
        }),
        failingValidators: [
          "long_property_validation_name_that_explains_in_detail_what_went_wrong",
        ],
        count: 1,
        lastSeenTime: performance.now(),
      },
    ];

    const model = {
      totalFailures: 1,
      recentFailures: failures,
      lang: "typescript" as const,
    };

    const lines = renderFailedTestsCardLines(model, 60);
    expect(lines.length).toBe(3);
    for (const line of lines) {
      expect(line.startsWith("│") || line.startsWith("├")).toBeTrue();
      expect(line.endsWith("│") || line.endsWith("┤")).toBeTrue();
    }
    const fullRender = lines.join("\n");
    expect(fullRender).toContain("...");
  });

  it("is included as the last card created by createCliDashboard", () => {
    const isolator = ConsoleIsolator.activate();
    try {
      const options = FuzzConfigStore.getDefaultFuzzOptions();
      const cpuSampler = new CpuSampler();
      const dash = createCliDashboard({
        target: "src/calc.ts::add",
        engine: "v3",
        scheduler: "mab",
        options,
        cpuSampler,
        isolator,
        refreshIntervalMs: 50,
      });

      const cards = dash.cards;
      expect(cards.length).toBe(6);
      const failedCard = cards.find((c) => c.id === "failed-tests");
      expect(failedCard instanceof FailedTestsCard).toBeTrue();
      const lastCard = cards[cards.length - 1];
      expect(lastCard.id).toBe("harness-errors");
    } finally {
      isolator.restore();
    }
  });
});
