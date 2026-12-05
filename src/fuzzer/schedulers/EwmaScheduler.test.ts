import { EwmaScheduler } from "./EwmaScheduler";
import {
  MockInputGenerator,
  MockMeasure,
  MockMeasurement,
} from "./SchedulerTestUtils";
import * as Config from "../../Config";

describe("src/fuzzer/schedulers/EwmaScheduler:", () => {
  it("properties: name, humanName, type, needsFeedback", () => {
    const scheduler = new EwmaScheduler("seed");
    expect(scheduler.name).toBe("EwmaScheduler");
    expect(scheduler.humanName).toBe("Ewma");
    expect(scheduler.type).toBe("ewma");
    expect(scheduler.needsFeedback).toBeTrue();
  });

  it("throws when no candidate subgens are 'now'", () => {
    const scheduler = new EwmaScheduler("seed");
    const subgen = new MockInputGenerator("Gen1");
    subgen.status = "soon";

    expect(() => {
      scheduler.next({
        tick: 1,
        subgens: [subgen],
        activeSubgens: [true],
        measures: [],
      });
    }).toThrowMatching((err: Error) =>
      err.message.includes("no subgens are available")
    );
  });

  it("converges toward higher-yield generator based on rolling EWMA updates", () => {
    const scheduler = new EwmaScheduler("ewma-seed-converge");
    const genA = new MockInputGenerator("GenA");
    const genB = new MockInputGenerator("GenB");

    const subgens = [genA, genB];
    const activeSubgens = [true, true];
    const measures = [new MockMeasure(1)];

    // Force zero random exploration to test pure convergence
    Config.override("nanofuzz.generators.scheduler.ewma.exploration", 0.0);
    scheduler.onRunStart();

    // Initial picks & feedback
    scheduler.next({ tick: 1, subgens, activeSubgens, measures });
    scheduler["_lastSelectedSubgenIndex"] = 0;
    const feedbackA: MockMeasurement = {
      type: "measure",
      name: "MockMeasure",
      deltaVal: 100,
    };
    scheduler.onInputFeedback([feedbackA], 1, measures);

    scheduler.next({ tick: 2, subgens, activeSubgens, measures });
    scheduler["_lastSelectedSubgenIndex"] = 1;
    const feedbackB: MockMeasurement = {
      type: "measure",
      name: "MockMeasure",
      deltaVal: 0,
    };
    scheduler.onInputFeedback([feedbackB], 10, measures);

    // GenA has smoothed productivity = 100, GenB has smoothed productivity = 0
    let countA = 0;
    for (let i = 0; i < 50; i++) {
      const selected = scheduler.next({
        tick: i + 3,
        subgens,
        activeSubgens,
        measures,
      });
      if (selected === 0) countA++;
    }

    expect(countA).toBe(50);
    expect(scheduler.getSubgenMetrics(0).productivity).toBe(100);
    expect(scheduler.getSubgenMetrics(1).productivity).toBe(0);

    Config.override("nanofuzz.generators.scheduler.ewma.exploration", 0.1);
  });

  it("adapts smoothly when productivity shifts between generators", () => {
    const scheduler = new EwmaScheduler("ewma-seed-shift");
    const genA = new MockInputGenerator("GenA");
    const genB = new MockInputGenerator("GenB");

    const subgens = [genA, genB];
    const activeSubgens = [true, true];
    const measures = [new MockMeasure(1)];

    Config.override("nanofuzz.generators.scheduler.ewma.alpha", 0.5);
    Config.override("nanofuzz.generators.scheduler.ewma.exploration", 0.0);
    scheduler.onRunStart();

    const feedbackHigh: MockMeasurement = {
      type: "measure",
      name: "MockMeasure",
      deltaVal: 100,
    };
    const feedbackLow: MockMeasurement = {
      type: "measure",
      name: "MockMeasure",
      deltaVal: 1,
    };
    const feedbackZero: MockMeasurement = {
      type: "measure",
      name: "MockMeasure",
      deltaVal: 0,
    };

    // Initially GenA is high reward
    scheduler["_lastSelectedSubgenIndex"] = 0;
    scheduler.onInputFeedback([feedbackHigh], 1, measures);

    // GenB is low reward
    scheduler["_lastSelectedSubgenIndex"] = 1;
    scheduler.onInputFeedback([feedbackLow], 1, measures);

    expect(scheduler.getSubgenMetrics(0).productivity).toBe(100);

    // Now GenA produces 0 reward for several steps
    for (let i = 0; i < 10; i++) {
      scheduler["_lastSelectedSubgenIndex"] = 0;
      scheduler.onInputFeedback([feedbackZero], 1, measures);
    }

    // Now GenB produces 100 reward
    for (let i = 0; i < 5; i++) {
      scheduler["_lastSelectedSubgenIndex"] = 1;
      scheduler.onInputFeedback([feedbackHigh], 1, measures);
    }

    // GenB should now have much higher productivity than decayed GenA
    expect(scheduler.getSubgenMetrics(1).productivity).toBeGreaterThan(
      scheduler.getSubgenMetrics(0).productivity
    );

    const selected = scheduler.next({
      tick: 100,
      subgens,
      activeSubgens,
      measures,
    });
    expect(selected).toBe(1);

    Config.override("nanofuzz.generators.scheduler.ewma.alpha", 0.2);
    Config.override("nanofuzz.generators.scheduler.ewma.exploration", 0.1);
  });

  it("smooth progress and cost separately to prevent very short tests from distorting productivity", () => {
    const scheduler = new EwmaScheduler("ewma-dual-test");
    const genA = new MockInputGenerator("GenA");
    const subgens = [genA];
    const activeSubgens = [true];
    const measures = [new MockMeasure(1)];

    Config.override("nanofuzz.generators.scheduler.ewma.alpha", 0.5);
    scheduler.onRunStart();

    scheduler.next({ tick: 1, subgens, activeSubgens, measures });
    scheduler["_lastSelectedSubgenIndex"] = 0;

    // Input 1: normal test with 100 progress and 100ms cost (rate = 1.0)
    const feedback1: MockMeasurement = {
      type: "measure",
      name: "MockMeasure",
      deltaVal: 100,
    };
    scheduler.onInputFeedback([feedback1], 100, measures);
    expect(scheduler.getSubgenMetrics(0).productivity).toBe(1.0);

    // Input 2: tiny test with 1 progress and 0.05ms cost
    // Under per-sample division, instant reward was 1/0.05 = 20.0, dragging productivity to 10.5
    // Under dual-EWMA, smoothedProgress = 50.5, smoothedCost = 50.025 -> productivity ≈ 1.01
    const feedback2: MockMeasurement = {
      type: "measure",
      name: "MockMeasure",
      deltaVal: 1,
    };
    scheduler.onInputFeedback([feedback2], 0.05, measures);

    const metrics = scheduler.getSubgenMetrics(0);
    expect(metrics.productivity).toBeCloseTo(1.009, 3);
    expect(metrics.cost).toBeCloseTo(50.025, 3);

    Config.override("nanofuzz.generators.scheduler.ewma.alpha", 0.2);
  });

  it("handles alpha and exploration configuration changes on onRunStart", () => {
    const scheduler = new EwmaScheduler("seed");
    Config.override("nanofuzz.generators.scheduler.ewma.alpha", 0.4);
    Config.override("nanofuzz.generators.scheduler.ewma.exploration", 0.3);
    scheduler.onRunStart();
    expect(scheduler["_alpha"]).toBe(0.4);
    expect(scheduler["_exploration"]).toBe(0.3);

    Config.override("nanofuzz.generators.scheduler.ewma.alpha", 0.2);
    Config.override("nanofuzz.generators.scheduler.ewma.exploration", 0.1);
  });
});
