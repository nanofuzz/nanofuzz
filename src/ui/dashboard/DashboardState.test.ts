import { FuzzConfigStore } from "../../fuzzer/FuzzConfigStore";
import { FuzzTestingMessage } from "../../fuzzer/Types";
import { DashboardState } from "./DashboardState";
import { extractHeaderCard, isHeaderCardAvailable } from "./cards/HeaderCard";

describe("ui/dashboard/DashboardState", () => {
  it("initializes state and extracts header card snapshot", () => {
    const options = FuzzConfigStore.getDefaultFuzzOptions();
    options.maxTests = 100000;

    const state = new DashboardState({
      target: "src/calc.ts::add",
      toolName: "NaNofuzz",
      toolVersion: "0.4.2",
      engine: "v3",
      scheduler: "mab",
      options,
    });

    expect(state.target).toBe("src/calc.ts::add");
    expect(isHeaderCardAvailable(state)).toBeTrue();

    const snapshot = state.getSnapshot();
    expect(snapshot.header.target).toBe("src/calc.ts::add");
    expect(snapshot.header.branding).toBe("NaNofuzz v0.4.2 [V3/MAB]");
    expect(snapshot.header.stopTargetText).toContain("Stop at: 100k tests");
  });

  it("updates metrics when testing messages arrive", () => {
    const options = FuzzConfigStore.getDefaultFuzzOptions();
    options.maxTests = 1000;

    const state = new DashboardState({
      target: "src/calc.ts::add",
      toolName: "NaNofuzz",
      toolVersion: "0.4.2",
      engine: "v3",
      scheduler: "mab",
      options,
    });

    const msg: FuzzTestingMessage = {
      type: "testing",
      fnName: "add",
      lang: "typescript",
      inputs: [],
      pct: 42.5,
      stillInjecting: false,
      isCancelled: false,
      stats: {
        counters: {
          inputsInjected: 0,
          inputsGenerated: 50,
          dupesGenerated: 2,
          dupesSequential: 0,
          erroredTests: 0,
          failedTests: 5,
          passedTests: 40,
          inputsSkipped: 0,
          inputsInterrupted: 0,
        },
        outcomes: {
          total: 45,
          exceptions: 0,
          timeouts: 0,
          categories: {
            ok: 40,
            badValue: 5,
            exception: 0,
            timeout: 0,
            failure: 0,
            disagree: 0,
            skip: 0,
          },
          oracles: {
            heuristic: { pass: 40, fail: 5, unknown: 0 },
            human: { pass: 0, fail: 0, unknown: 0 },
            property: { pass: 0, fail: 0, unknown: 0 },
          },
        },
        timers: {
          startTime: performance.now() - 2000,
          startGenTime: performance.now() - 2000,
        },
      },
    };

    state.update(msg);
    expect(state.pct).toBe(42.5);
    expect(state.executedTests).toBe(45);

    const card = extractHeaderCard(state);
    expect(card.executedTests).toBe(45);
    expect(card.stopTargetText).toContain("42.5%");
  });
});
