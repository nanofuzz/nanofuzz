import { FailedTestsCard, renderFailedTestsCardLines } from "./FailedTestsCard";
import {
  FailureSummaryItem,
  FuzzBusyStatusMessage,
} from "../../../fuzzer/Types";
import { createCliDashboard } from "../DashboardFactory";
import { ConsoleIsolator } from "../../ConsoleIsolator";
import { CpuSampler } from "../../../fuzzer/Util";
import { FuzzConfigStore } from "../../../fuzzer/FuzzConfigStore";

describe("FailedTestsCard", () => {
  it("initializes as available and renders clean 0 failures state", () => {
    const card = new FailedTestsCard();
    expect(card.isAvailable()).toBeTrue();

    const lines = card.render(80);
    expect(lines.length).toBe(2);
    expect(lines[0]).toContain("├─ Failures");
    expect(lines[1]).toContain("0 failures");
  });

  it("updates from FuzzBusyStatusMessage and renders failure table", () => {
    const card = new FailedTestsCard();

    const failures: FailureSummaryItem[] = [
      {
        id: 1,
        tick: 12,
        generator: "Mutation",
        category: "badValue",
        inputs: 'fuzz_parse("{\\"a\\": [null, NaN]}")',
        errorMessage: "Property 'valid_json' failed: Unexpected token",
        shrinkStep: 0,
      },
      {
        id: 2,
        tick: 45,
        generator: "AI",
        category: "exception",
        inputs: 'fuzz_parse("def foo():\\n    return 1/0")',
        errorMessage: "ZeroDivisionError: division by zero",
        shrinkStep: 0,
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
    };

    card.update(msg);
    const model = card.extract();
    expect(model.totalFailures).toBe(2);
    expect(model.recentFailures.length).toBe(2);

    const lines = card.render(80);
    expect(lines[0]).toContain("Failures (2 detected)");
    expect(lines[1]).toContain("GEN");
    expect(lines[1]).toContain("CATEGORY");
    expect(lines[1]).toContain("INPUT / ERROR");

    const fullRender = lines.join("\n");
    expect(fullRender).toContain("Mutation");
    expect(fullRender).toContain("badValue");
    expect(fullRender).toContain("Property 'valid_json' failed");
    expect(fullRender).toContain("AI");
    expect(fullRender).toContain("exception");
    expect(fullRender).toContain("ZeroDivisionError");
  });

  it("renders active shrinking annotations when shrinkStep > 0", () => {
    const failures: FailureSummaryItem[] = [
      {
        id: 1,
        tick: 80,
        generator: "Random",
        category: "exception",
        inputs: 'fuzz_parse("x" * 4096)',
        errorMessage: "RecursionError: maximum recursion depth exceeded",
        shrinkStep: 14,
      },
    ];

    const model = {
      totalFailures: 1,
      recentFailures: failures,
    };

    const lines = renderFailedTestsCardLines(model, 90);
    const fullRender = lines.join("\n");
    expect(fullRender).toContain("[shrinking: step 14]");
    expect(fullRender).toContain("Random");
    expect(fullRender).toContain("RecursionError");
  });

  it("handles narrow terminal width gracefully with truncation", () => {
    const failures: FailureSummaryItem[] = [
      {
        id: 1,
        tick: 1,
        generator: "Mutation",
        category: "badValue",
        inputs:
          'extremely_long_function_call_with_many_nested_arguments_and_properties("hello", [1, 2, 3, 4, 5, 6, 7, 8, 9, 10])',
        errorMessage:
          "Very long error message explaining in detail what went wrong during property verification",
        shrinkStep: 0,
      },
    ];

    const model = {
      totalFailures: 1,
      recentFailures: failures,
    };

    const lines = renderFailedTestsCardLines(model, 60);
    expect(lines.length).toBe(4);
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
      expect(cards.length).toBe(5);
      const lastCard = cards[cards.length - 1];
      expect(lastCard.id).toBe("failed-tests");
      expect(lastCard instanceof FailedTestsCard).toBeTrue();
    } finally {
      isolator.restore();
    }
  });
});
