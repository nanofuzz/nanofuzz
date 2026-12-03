import { MoastScheduler } from "./MoastScheduler";
import {
  MockInputGenerator,
  MockMeasure,
  MockMeasurement,
} from "./SchedulerTestUtils";
import { SchedulerFactory } from "./SchedulerFactory";
import * as Config from "../../Config";

describe("src/fuzzer/schedulers/MoastScheduler:", () => {
  it("properties: name, humanName, type, needsFeedback", () => {
    const scheduler = new MoastScheduler("seed");
    expect(scheduler.name).toBe("MoastScheduler");
    expect(scheduler.humanName).toBe("Moast");
    expect(scheduler.type).toBe("moast");
    expect(scheduler.subScheduler).toBe("mab");
    expect(scheduler.needsFeedback).toBeTrue();
  });

  it("created by SchedulerFactory for type 'moast'", () => {
    const scheduler = SchedulerFactory.create("moast", "factory-seed");
    expect(scheduler instanceof MoastScheduler).toBeTrue();
    expect(scheduler.type).toBe("moast");
    expect(scheduler.subScheduler).toBe("mab");
  });

  it("starts in mab phase and transitions to mopt when threshold is met", () => {
    Config.override("nanofuzz.generators.scheduler.moast.minPicks", 2);
    Config.override("nanofuzz.generators.scheduler.mopt.period", 10);

    const scheduler = new MoastScheduler("moast-test-seed");
    const genA = new MockInputGenerator("GenA");
    genA.status = "now";
    const genB = new MockInputGenerator("GenB");
    genB.status = "now";

    const measure = new MockMeasure(1);
    const subgens = [genA, genB];
    const activeSubgens = [true, true];
    const measures = [measure];

    const ctx = {
      tick: 0,
      subgens,
      activeSubgens,
      measures,
    };

    expect(scheduler.type).toBe("moast");
    expect(scheduler.subScheduler).toBe("mab");

    // Run inputs while feeding back observations for both generators
    for (let i = 0; i < 10; i++) {
      const selected = scheduler.next({ ...ctx, tick: i + 1 });
      const feedback: MockMeasurement = {
        type: "measure",
        name: "MockMeasure",
        deltaVal: selected === 0 ? 5 : 1,
      };
      scheduler.onInputFeedback([feedback], 10, measures);
    }

    // Force picks for each subgen to ensure minPicks is satisfied if exploration favored one
    scheduler["_lastSelectedSubgenIndex"] = 0;
    const fbA: MockMeasurement = {
      type: "measure",
      name: "MockMeasure",
      deltaVal: 10,
    };
    scheduler.onInputFeedback([fbA], 10, measures);
    scheduler.onInputFeedback([fbA], 10, measures);

    scheduler["_lastSelectedSubgenIndex"] = 1;
    const fbB: MockMeasurement = {
      type: "measure",
      name: "MockMeasure",
      deltaVal: 2,
    };
    scheduler.onInputFeedback([fbB], 10, measures);
    scheduler.onInputFeedback([fbB], 10, measures);

    // After totalInputs >= period (10) and both subgens have >= minPicks (2), next call transitions
    const nextSelected = scheduler.next({ ...ctx, tick: 15 });
    expect(nextSelected).toBeGreaterThanOrEqual(0);
    expect(scheduler.type).toBe("moast");
    expect(scheduler.subScheduler).toBe("mopt");

    // Clean up config overrides
    Config.override("nanofuzz.generators.scheduler.moast.minPicks", 3);
    Config.override("nanofuzz.generators.scheduler.mopt.period", 50);
  });

  it("does not transition if an active generator has not reached minPicks", () => {
    Config.override("nanofuzz.generators.scheduler.moast.minPicks", 5);
    Config.override("nanofuzz.generators.scheduler.mopt.period", 10);

    const scheduler = new MoastScheduler("moast-seed-unbalanced");
    const genA = new MockInputGenerator("GenA");
    genA.status = "now";
    const genB = new MockInputGenerator("GenB");
    genB.status = "now";

    const measure = new MockMeasure(1);
    const subgens = [genA, genB];
    const activeSubgens = [true, true];
    const measures = [measure];

    const ctx = {
      tick: 0,
      subgens,
      activeSubgens,
      measures,
    };

    // Feed back 12 inputs only for generator A
    for (let i = 0; i < 12; i++) {
      scheduler.next({ ...ctx, tick: i + 1 });
      scheduler["_lastSelectedSubgenIndex"] = 0;
      const feedback: MockMeasurement = {
        type: "measure",
        name: "MockMeasure",
        deltaVal: 1,
      };
      scheduler.onInputFeedback([feedback], 5, measures);
    }

    scheduler.next({ ...ctx, tick: 13 });
    expect(scheduler.type).toBe("moast");
    expect(scheduler.subScheduler).toBe("mab");

    Config.override("nanofuzz.generators.scheduler.moast.minPicks", 3);
    Config.override("nanofuzz.generators.scheduler.mopt.period", 50);
  });

  it("resets state on onRunStart", () => {
    const scheduler = new MoastScheduler("seed");
    scheduler["_phase"] = "mopt";
    scheduler.onRunStart();
    expect(scheduler.type).toBe("moast");
    expect(scheduler.subScheduler).toBe("mab");
  });
});
