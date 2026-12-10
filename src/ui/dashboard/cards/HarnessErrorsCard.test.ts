import {
  HarnessErrorsCard,
  renderHarnessErrorsCardLines,
} from "./HarnessErrorsCard";
import { ArgValueType } from "../../../fuzzer/analysis/Types";
import {
  FailureSummaryItem,
  FuzzBusyStatusMessage,
  FuzzTestResult,
  FuzzIoElement,
} from "../../../fuzzer/Types";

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
    passedImplicit: "unknown",
    passedHuman: "unknown",
    passedValidator: "unknown",
    passedValidators: [],
    harnessErrors: [],
    timers: { gen: 0, transform: 0, run: 0 },
    category: "failure",
    interestingReasons: [],
    ...overrides,
  };
} // fn: makeDummyTestResult

describe("HarnessErrorsCard", () => {
  it("initializes as unavailable and hidden when there are 0 harness errors", () => {
    const card = new HarnessErrorsCard();
    expect(card.isAvailable()).toBeFalse();

    const lines = card.render(80);
    expect(lines.length).toBe(0);
  });

  it("becomes available when harness errors are reported in update message", () => {
    const card = new HarnessErrorsCard();

    const errors: FailureSummaryItem[] = [
      {
        id: 1,
        result: makeDummyTestResult({
          input: [makeInput(42, "n", 0)],
          category: "failure",
          harnessErrors: [
            {
              kind: "exception",
              stage: "transformer",
              fnName: "myTransformer",
              message: "Transformer error message",
              display: "(myTransformer Error) Transformer error message",
              stack: "Error: Transformer error message\n    at ...",
            },
          ],
        }),
        count: 5,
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
          erroredTests: 5,
          failedTests: 0,
          passedTests: 45,
          inputsSkipped: 0,
          inputsInterrupted: 0,
        },
        outcomes: {
          total: 50,
          exceptions: 0,
          timeouts: 0,
          categories: {
            ok: 45,
            badValue: 0,
            timeout: 0,
            exception: 0,
            skip: 0,
            disagree: 0,
            failure: 5,
          },
          oracles: {
            heuristic: { pass: 45, fail: 0, unknown: 5 },
            human: { pass: 0, fail: 0, unknown: 50 },
            property: { pass: 0, fail: 0, unknown: 50 },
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
      recentFailures: [],
      recentHarnessErrors: errors,
    };

    card.update(msg);
    expect(card.isAvailable()).toBeTrue();

    const model = card.extract();
    expect(model.totalErrors).toBe(5);
    expect(model.recentErrors.length).toBe(1);

    const lines = card.render(80);
    expect(lines[0]).toContain("Test Harness Errors (1 detected)");
    expect(lines[1]).toContain("#1 input: (42)");
    expect(lines[1]).toContain("5 times");
    expect(lines[2]).toContain(
      "transformer 'myTransformer': Transformer error message"
    );
  });

  it("renders multiple harness errors cleanly without competing with test failures", () => {
    const errors: FailureSummaryItem[] = [
      {
        id: 1,
        result: makeDummyTestResult({
          input: [makeInput("bad", "s", 0)],
          harnessErrors: [
            {
              kind: "timeout",
              stage: "validator",
              fnName: "myValidator",
              message: "Timeout exceeding 100 ms",
              display: "(myValidator timeout)",
            },
          ],
        }),
        count: 1,
        lastSeenTime: performance.now(),
      },
    ];

    const model = {
      totalErrors: 1,
      recentErrors: errors,
      lang: "typescript" as const,
    };

    const lines = renderHarnessErrorsCardLines(model, 80);
    expect(lines.length).toBe(3);
    expect(lines[0]).toContain("Test Harness Errors (1 detected)");
    expect(lines[2]).toContain(
      "validator 'myValidator': Timeout exceeding 100 ms"
    );
  });
});
