import { ThompsonScheduler } from "./ThompsonScheduler";
import {
  MockInputGenerator,
  MockMeasure,
  MockMeasurement,
} from "./SchedulerTestUtils";
import * as Config from "../../Config";

describe("src/fuzzer/schedulers/ThompsonScheduler:", () => {
  it("properties: name, humanName, type, needsFeedback", () => {
    const scheduler = new ThompsonScheduler("seed");
    expect(scheduler.name).toBe("ThompsonScheduler");
    expect(scheduler.humanName).toBe("Thompson");
    expect(scheduler.type).toBe("thompson");
    expect(scheduler.needsFeedback).toBeTrue();
  });

  it("throw when no candidate subgens are 'now'", () => {
    const scheduler = new ThompsonScheduler("seed");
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

  it("sample and explore candidates under initial prior variance", () => {
    const scheduler = new ThompsonScheduler("thompson-seed-explore");
    const genA = new MockInputGenerator("GenA");
    const genB = new MockInputGenerator("GenB");

    const subgens = [genA, genB];
    const activeSubgens = [true, true];
    const measures = [new MockMeasure(1)];

    const counts: Record<number, number> = { 0: 0, 1: 0 };
    for (let i = 0; i < 50; i++) {
      const selected = scheduler.next({
        tick: i + 1,
        subgens,
        activeSubgens,
        measures,
      });
      counts[selected]++;
    }

    // Both should be sampled due to initial prior variance
    expect(counts[0]).toBeGreaterThan(10);
    expect(counts[1]).toBeGreaterThan(10);
  });

  it("converge toward higher-yield generator based on posterior updates", () => {
    const scheduler = new ThompsonScheduler("thompson-seed-converge");
    const genA = new MockInputGenerator("GenA");
    const genB = new MockInputGenerator("GenB");

    const subgens = [genA, genB];
    const activeSubgens = [true, true];
    const measures = [new MockMeasure(1)];

    const feedbackA: MockMeasurement = {
      type: "measure",
      name: "MockMeasure",
      deltaVal: 100,
    };
    const feedbackB: MockMeasurement = {
      type: "measure",
      name: "MockMeasure",
      deltaVal: 0,
    };

    // Train GenA with high rewards and GenB with zero rewards
    for (let i = 0; i < 50; i++) {
      const selected = scheduler.next({
        tick: i + 1,
        subgens,
        activeSubgens,
        measures,
      });
      if (selected === 0) {
        scheduler.onInputFeedback([feedbackA], 1, measures);
      } else {
        scheduler.onInputFeedback([feedbackB], 10, measures);
      }
    }

    // Subsequent selections should overwhelmingly favor GenA
    let countA = 0;
    for (let i = 0; i < 50; i++) {
      const selected = scheduler.next({
        tick: i + 51,
        subgens,
        activeSubgens,
        measures,
      });
      if (selected === 0) countA++;
    }

    expect(countA).toBeGreaterThan(40);
    expect(scheduler.getSubgenMetrics(0).productivity).toBeGreaterThan(50);
  });

  it("aggregates chunk feedback by ratio of total progress to total cost", () => {
    const scheduler = new ThompsonScheduler("chunk-seed");
    const genA = new MockInputGenerator("GenA");
    const subgens = [genA];
    const activeSubgens = [true];
    const measures = [new MockMeasure(1)];

    // Select candidate
    const selected = scheduler.next({
      tick: 1,
      subgens,
      activeSubgens,
      measures,
    });
    expect(selected).toBe(0);

    // Provide two inputs in the same chunk:
    // Input 1: 0 progress, 10 cost
    // Input 2: 100 progress, 90 cost
    // Under per-sample division, reward would be 0 + (100/90) = 1.11
    // Under chunk aggregation, reward is (0 + 100) / (10 + 90) = 1.00
    const fb0: MockMeasurement = {
      type: "measure",
      name: "MockMeasure",
      deltaVal: 0,
    };
    const fb100: MockMeasurement = {
      type: "measure",
      name: "MockMeasure",
      deltaVal: 100,
    };
    scheduler.onInputFeedback([fb0], 10, measures);
    scheduler.onInputFeedback([fb100], 90, measures);

    // Calling next triggers chunk flush on boundary
    scheduler.next({
      tick: 2,
      subgens,
      activeSubgens,
      measures,
    });

    const stats = scheduler["_stats"][0];
    expect(stats.batches).toBe(1);
    expect(stats.picks).toBe(2);
    expect(stats.totalProgress).toBe(100);
    expect(stats.totalCost).toBe(100);
    expect(stats.sumRewards).toBeCloseTo(1.0, 4);
  });

  it("handle prior variance configuration changes on onRunStart", () => {
    const scheduler = new ThompsonScheduler("seed");
    Config.override(
      "nanofuzz.generators.scheduler.thompson.priorVariance",
      2.5
    );
    scheduler.onRunStart();
    expect(scheduler["_priorVariance"]).toBe(2.5);
    Config.override(
      "nanofuzz.generators.scheduler.thompson.priorVariance",
      1.0
    );
  });
});
