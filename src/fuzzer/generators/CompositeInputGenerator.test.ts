import { CompositeInputGenerator } from "./CompositeInputGenerator";
import { AbstractInputGenerator } from "./AbstractInputGenerator";
import { Leaderboard } from "./Leaderboard";
import {
  FuzzOptions,
  FuzzStopReason,
  FuzzTestResults,
  FuzzTestStats,
  InputAndSource,
} from "../Types";
import * as ProgramFactory from "../analysis/ProgramFactory";
import { ArgDef } from "../analysis/ArgDef";
import { FunctionDef } from "../analysis/FunctionDef";
import { GeneratorExhaustedError, NextableStatus } from "./Types";
import { AbstractRunner } from "../runners/AbstractRunner";
import { RunnerResult } from "../runners/Types";
import * as ValueMapper from "../mappers/ValueMapper";
import * as Config from "../../Config";
import { getDefaultFuzzExecutionOptions } from "../FuzzerFactory";
import { FuzzConfigStore } from "../FuzzConfigStore";

function createGenStats(): FuzzTestStats["generators"] {
  return {
    RandomInputGenerator: {
      counters: {
        inputsGenerated: 0,
        dupesGenerated: 0,
        dupeTicks: [],
        interestingInputs: 0,
      },
      timers: { run: 0, val: 0, gen: 0, measure: 0, transform: 0 },
    },
    MutationInputGenerator: {
      counters: {
        inputsGenerated: 0,
        dupesGenerated: 0,
        dupeTicks: [],
        interestingInputs: 0,
      },
      timers: { run: 0, val: 0, gen: 0, measure: 0, transform: 0 },
    },
    AiInputGenerator: {
      counters: {
        inputsGenerated: 0,
        dupesGenerated: 0,
        dupeTicks: [],
        interestingInputs: 0,
      },
      timers: { run: 0, val: 0, gen: 0, measure: 0, transform: 0 },
    },
    UserInputGenerator: {
      counters: {
        inputsGenerated: 0,
        dupesGenerated: 0,
        dupeTicks: [],
        interestingInputs: 0,
      },
      timers: { run: 0, val: 0, gen: 0, measure: 0, transform: 0 },
    },
    SeedInputGenerator: {
      counters: {
        inputsGenerated: 0,
        dupesGenerated: 0,
        dupeTicks: [],
        interestingInputs: 0,
      },
      timers: { run: 0, val: 0, gen: 0, measure: 0, transform: 0 },
    },
  };
} // fn: createGenStats

function createTestFuzzOptions(
  overrides: Partial<FuzzOptions> = {}
): FuzzOptions {
  return {
    ...FuzzConfigStore.getDefaultFuzzOptions(),
    fnTimeout: 200,
    maxDupeInputs: 1000,
    ...overrides,
  };
}

function createGenOptions(
  overrides: Partial<FuzzOptions["generators"]> = {}
): FuzzOptions["generators"] {
  return {
    RandomInputGenerator: { enabled: true },
    MutationInputGenerator: { enabled: false },
    AiInputGenerator: { enabled: false },
    UserInputGenerator: { enabled: false },
    ...overrides,
  };
}

describe("src/fuzzer/generators/CompositeInputGenerator:", () => {
  it("checkpoint stats not tracked by default", async () => {
    const program = ProgramFactory.fromSource(
      () => `export function dummyFn(x: number) {}`,
      "typescript"
    );
    const fnDef = program.functionsExported["dummyFn"];

    const genStats = createGenStats();
    const options = createGenOptions();

    const leaderboard = new Leaderboard<InputAndSource>();
    const allInputs = new Map<string, unknown>();

    const cig = new CompositeInputGenerator(
      options,
      fnDef,
      "test-seed",
      [],
      leaderboard,
      genStats,
      allInputs,
      program.src
    );

    cig.onRunStart(true, [], undefined, createTestFuzzOptions());
    cig.next();

    const mockFuzzOptions: FuzzOptions = {
      argDefaults: ArgDef.getDefaultOptions(),
      measures: {
        FailedTestMeasure: { enabled: true, weight: 1 },
        CoverageMeasure: { enabled: false, weight: 0 },
      },
      generators: options,
      maxTests: 100,
      fnTimeout: 1000,
      suiteTimeout: 10000,
      seed: "test-seed",
      maxDupeInputs: 100,
      maxFailures: 0,
      useImplicit: true,
      useHuman: false,
      useProperty: true,
      useTransformer: false,
    };

    const mockResults: FuzzTestResults = {
      toolVersion: "test",
      env: {
        options: mockFuzzOptions,
        executionOptions: getDefaultFuzzExecutionOptions(),
        function: fnDef,
        validators: [],
        transformers: [],
        userGenerators: [],
      },
      results: [],
      interesting: { inputs: [] },
      stopReason: FuzzStopReason.MAXTESTS,
      stats: {
        timers: {
          total: 0,
          compile: 0,
          instrument: 0,
          put: 0,
          val: 0,
          gen: 0,
          transform: 0,
          measure: 0,
        },
        counters: {
          testingRuns: 1,
          inputsGenerated: 1,
          dupesGenerated: 0,
          inputsInjected: 0,
          erroredTests: 0,
          passedTests: 1,
          inputsSkipped: 0,
          inputsInterrupted: 0,
          failedTests: 0,
        },
        outcomes: {
          total: 0,
          oracles: {
            heuristic: {
              pass: 0,
              fail: 0,
              unknown: 0,
            },
            human: {
              fail: 0,
              unknown: 0,
              pass: 0,
            },
            property: {
              fail: 0,
              unknown: 0,
              pass: 0,
            },
          },
          exceptions: 0,
          timeouts: 0,
          categories: {
            ok: 0,
            badValue: 0,
            timeout: 0,
            exception: 0,
            skip: 0,
            disagree: 0,
            failure: 0,
          },
        },
        generators: genStats,
        measures: {},
      },
    };

    await cig.onRunEnd(mockResults);

    const cigStats = mockResults.stats.generators.CompositeInputGenerator;
    expect(cigStats).toBeDefined();
    expect(cigStats?.checkpoints).toEqual([]);
  });

  it("checkpoint stats tracked if enabled", async () => {
    Config.override("nanofuzz.generators.compositeTrackCheckpoints", true);
    try {
      const program = ProgramFactory.fromSource(
        () => `export function dummyFn(x: number) {}`,
        "typescript"
      );
      const fnDef = program.functionsExported["dummyFn"];

      const genStats = createGenStats();
      const options = createGenOptions();

      const leaderboard = new Leaderboard<InputAndSource>();
      const allInputs = new Map<string, unknown>();

      const cig = new CompositeInputGenerator(
        options,
        fnDef,
        "test-seed",
        [],
        leaderboard,
        genStats,
        allInputs,
        program.src
      );

      cig.onRunStart(true, [], undefined, createTestFuzzOptions());

      // Generating inputs triggers _selectNextSubGen
      expect(cig.nextable()).toBeTruthy();
      const input1 = cig.next();
      expect(input1).toBeDefined();

      const mockFuzzOptions: FuzzOptions = {
        argDefaults: ArgDef.getDefaultOptions(),
        measures: {
          FailedTestMeasure: { enabled: true, weight: 1 },
          CoverageMeasure: { enabled: false, weight: 0 },
        },
        generators: options,
        maxTests: 100,
        fnTimeout: 1000,
        suiteTimeout: 10000,
        seed: "test-seed",
        maxDupeInputs: 100,
        maxFailures: 0,
        useImplicit: true,
        useHuman: false,
        useProperty: true,
        useTransformer: false,
      };

      const mockResults: FuzzTestResults = {
        toolVersion: "test",
        env: {
          options: mockFuzzOptions,
          executionOptions: getDefaultFuzzExecutionOptions(),
          function: fnDef,
          validators: [],
          transformers: [],
          userGenerators: [],
        },
        results: [],
        interesting: { inputs: [] },
        stopReason: FuzzStopReason.MAXTESTS,
        stats: {
          timers: {
            total: 0,
            compile: 0,
            instrument: 0,
            put: 0,
            val: 0,
            gen: 0,
            transform: 0,
            measure: 0,
          },
          counters: {
            testingRuns: 1,
            inputsGenerated: 1,
            dupesGenerated: 0,
            inputsInjected: 0,
            erroredTests: 0,
            passedTests: 1,
            inputsSkipped: 0,
            inputsInterrupted: 0,
            failedTests: 0,
          },
          outcomes: {
            total: 0,
            oracles: {
              heuristic: {
                pass: 0,
                fail: 0,
                unknown: 0,
              },
              human: {
                fail: 0,
                unknown: 0,
                pass: 0,
              },
              property: {
                fail: 0,
                unknown: 0,
                pass: 0,
              },
            },
            exceptions: 0,
            timeouts: 0,
            categories: {
              ok: 0,
              badValue: 0,
              timeout: 0,
              exception: 0,
              skip: 0,
              disagree: 0,
              failure: 0,
            },
          },
          generators: genStats,
          measures: {},
        },
      };

      await cig.onRunEnd(mockResults);

      const cigStats = mockResults.stats.generators.CompositeInputGenerator;
      expect(cigStats).toBeDefined();
      expect(cigStats?.checkpoints).toBeDefined();
      expect(cigStats?.checkpoints.length).toBeGreaterThan(0);

      const firstCheckpoint = cigStats?.checkpoints[0];
      expect(firstCheckpoint?.tick).toBeDefined();
      expect(firstCheckpoint?.gens.RandomInputGenerator).toBeDefined();
      expect(typeof firstCheckpoint?.gens.RandomInputGenerator.nextable).toBe(
        "string"
      );
      expect(
        typeof firstCheckpoint?.gens.RandomInputGenerator.productivity
      ).toBe("number");
      expect(typeof firstCheckpoint?.gens.RandomInputGenerator.cost).toBe(
        "number"
      );
      expect(firstCheckpoint?.gens.RandomInputGenerator.selected).toBeTrue();
    } finally {
      Config.override("nanofuzz.generators.compositeTrackCheckpoints", false);
    }
  });

  it("rotates subgens after chunkSize generated inputs", async () => {
    Config.override("nanofuzz.generators.compositeTrackCheckpoints", true);
    try {
      const program = ProgramFactory.fromSource(
        () => `export function dummyFn(x: string) {}`,
        "typescript"
      );
      const fnDef = program.functionsExported["dummyFn"];

      const genStats = createGenStats();
      const options = createGenOptions();

      const leaderboard = new Leaderboard<InputAndSource>();
      const allInputs = new Map<string, unknown>();

      const cig = new CompositeInputGenerator(
        options,
        fnDef,
        "test-seed",
        [],
        leaderboard,
        genStats,
        allInputs,
        program.src
      );

      cig.onRunStart(true, [], undefined, createTestFuzzOptions());

      const chunkSize = 20;
      for (let i = 0; i < chunkSize * 2; i++) {
        cig.next();
      }

      const mockFuzzOptions: FuzzOptions = {
        argDefaults: ArgDef.getDefaultOptions(),
        measures: {
          FailedTestMeasure: { enabled: true, weight: 1 },
          CoverageMeasure: { enabled: false, weight: 0 },
        },
        generators: options,
        maxTests: 100,
        fnTimeout: 1000,
        suiteTimeout: 10000,
        seed: "test-seed",
        maxDupeInputs: 100,
        maxFailures: 0,
        useImplicit: true,
        useHuman: false,
        useProperty: true,
        useTransformer: false,
      };

      const mockResults: FuzzTestResults = {
        toolVersion: "test",
        env: {
          options: mockFuzzOptions,
          executionOptions: getDefaultFuzzExecutionOptions(),
          function: fnDef,
          validators: [],
          transformers: [],
          userGenerators: [],
        },
        results: [],
        interesting: { inputs: [] },
        stopReason: FuzzStopReason.MAXTESTS,
        stats: {
          timers: {
            total: 0,
            compile: 0,
            instrument: 0,
            put: 0,
            val: 0,
            gen: 0,
            transform: 0,
            measure: 0,
          },
          counters: {
            testingRuns: 1,
            inputsGenerated: chunkSize * 2,
            dupesGenerated: 0,
            inputsInjected: 0,
            erroredTests: 0,
            passedTests: chunkSize * 2,
            inputsSkipped: 0,
            inputsInterrupted: 0,
            failedTests: 0,
          },
          outcomes: {
            total: 0,
            oracles: {
              heuristic: {
                pass: 0,
                fail: 0,
                unknown: 0,
              },
              human: {
                fail: 0,
                unknown: 0,
                pass: 0,
              },
              property: {
                fail: 0,
                unknown: 0,
                pass: 0,
              },
            },
            exceptions: 0,
            timeouts: 0,
            categories: {
              ok: 0,
              badValue: 0,
              timeout: 0,
              exception: 0,
              skip: 0,
              disagree: 0,
              failure: 0,
            },
          },
          generators: genStats,
          measures: {},
        },
      };

      await cig.onRunEnd(mockResults);

      const cigStats = mockResults.stats.generators.CompositeInputGenerator;
      expect(cigStats?.checkpoints.length).toBe(2);
      expect(cigStats?.checkpoints[0].tick).toBe(1);
      expect(cigStats?.checkpoints[1].tick).toBe(chunkSize + 1);
    } finally {
      Config.override("nanofuzz.generators.compositeTrackCheckpoints", false);
    }
  });

  it("scheduler selection and toggling between runs (mab, random, round-robin)", async () => {
    const program = ProgramFactory.fromSource(
      () => `export function dummyFn(x: number) {}`,
      "typescript"
    );
    const fnDef = program.functionsExported["dummyFn"];

    const genStats = createGenStats();
    const options = createGenOptions({
      MutationInputGenerator: { enabled: true },
    });

    const leaderboard = new Leaderboard<InputAndSource>();
    const allInputs = new Map<string, unknown>();

    const cig = new CompositeInputGenerator(
      options,
      fnDef,
      "test-seed",
      [],
      leaderboard,
      genStats,
      allInputs,
      program.src
    );

    try {
      // Run 1: mab (default)
      Config.override("nanofuzz.generators.scheduler.impl", "mab");
      cig.onRunStart(true, [], undefined, createTestFuzzOptions());
      expect(cig.scheduler.type).toBe("mab");
      expect(cig.nextable()).toBeTruthy();
      const inputRun1 = cig.next();
      expect(inputRun1).toBeDefined();

      // Run 2: switch to random
      Config.override("nanofuzz.generators.scheduler.impl", "random");
      cig.onRunStart(true, [], undefined, createTestFuzzOptions());
      expect(cig.scheduler.type).toBe("random");
      expect(cig.nextable()).toBeTruthy();
      const inputRun2 = cig.next();
      expect(inputRun2).toBeDefined();

      // Run 3: switch to round-robin
      Config.override("nanofuzz.generators.scheduler.impl", "round-robin");
      cig.onRunStart(true, [], undefined, createTestFuzzOptions());
      expect(cig.scheduler.type).toBe("round-robin");
      expect(cig.nextable()).toBeTruthy();
      const inputRun3 = cig.next();
      expect(inputRun3).toBeDefined();

      // Run 4: switch to ucb1
      Config.override("nanofuzz.generators.scheduler.impl", "ucb1");
      cig.onRunStart(true, [], undefined, createTestFuzzOptions());
      expect(cig.scheduler.type).toBe("ucb1");
      expect(cig.nextable()).toBeTruthy();
      const inputRun4 = cig.next();
      expect(inputRun4).toBeDefined();

      // Run 5: switch to thompson
      Config.override("nanofuzz.generators.scheduler.impl", "thompson");
      cig.onRunStart(true, [], undefined, createTestFuzzOptions());
      expect(cig.scheduler.type).toBe("thompson");
      expect(cig.nextable()).toBeTruthy();
      const inputRun5 = cig.next();
      expect(inputRun5).toBeDefined();

      // Run 6: switch to ewma
      Config.override("nanofuzz.generators.scheduler.impl", "ewma");
      cig.onRunStart(true, [], undefined, createTestFuzzOptions());
      expect(cig.scheduler.type).toBe("ewma");
      expect(cig.nextable()).toBeTruthy();
      const inputRun6 = cig.next();
      expect(inputRun6).toBeDefined();

      // Run 7: switch to mopt
      Config.override("nanofuzz.generators.scheduler.impl", "mopt");
      cig.onRunStart(true, [], undefined, createTestFuzzOptions());
      expect(cig.scheduler.type).toBe("mopt");
      expect(cig.nextable()).toBeTruthy();
      const inputRun7 = cig.next();
      expect(inputRun7).toBeDefined();
    } finally {
      Config.override("nanofuzz.generators.scheduler.impl", "mab");
    }
  });

  it("accumulates checkpoints across runs when scheduler changes in between runs", async () => {
    Config.override("nanofuzz.generators.compositeTrackCheckpoints", true);
    try {
      const program = ProgramFactory.fromSource(
        () => `export function dummyFn(x: number) {}`,
        "typescript"
      );
      const fnDef = program.functionsExported["dummyFn"];

      const genStats = createGenStats();
      const options = createGenOptions({
        MutationInputGenerator: { enabled: true },
      });

      const leaderboard = new Leaderboard<InputAndSource>();
      const allInputs = new Map<string, unknown>();

      const cig = new CompositeInputGenerator(
        options,
        fnDef,
        "test-seed",
        [],
        leaderboard,
        genStats,
        allInputs,
        program.src
      );

      // Run 1 with MAB
      Config.override("nanofuzz.generators.scheduler.impl", "mab");
      cig.onRunStart(true, [], undefined, createTestFuzzOptions());
      cig.next();

      // Run 2 with Round-Robin
      Config.override("nanofuzz.generators.scheduler.impl", "round-robin");
      cig.onRunStart(true, [], undefined, createTestFuzzOptions());
      cig.next();

      const mockFuzzOptions: FuzzOptions = {
        argDefaults: ArgDef.getDefaultOptions(),
        measures: {
          FailedTestMeasure: { enabled: true, weight: 1 },
          CoverageMeasure: { enabled: false, weight: 0 },
        },
        generators: options,
        maxTests: 10,
        fnTimeout: 1000,
        suiteTimeout: 10000,
        seed: "test-seed",
        maxDupeInputs: 100,
        maxFailures: 0,
        useImplicit: true,
        useHuman: false,
        useProperty: true,
        useTransformer: false,
      };

      const mockResults: FuzzTestResults = {
        toolVersion: "test",
        env: {
          options: mockFuzzOptions,
          executionOptions: getDefaultFuzzExecutionOptions(),
          function: fnDef,
          validators: [],
          transformers: [],
          userGenerators: [],
        },
        results: [],
        interesting: { inputs: [] },
        stopReason: FuzzStopReason.MAXTESTS,
        stats: {
          timers: {
            total: 0,
            compile: 0,
            instrument: 0,
            put: 0,
            val: 0,
            gen: 0,
            transform: 0,
            measure: 0,
          },
          counters: {
            testingRuns: 2,
            inputsGenerated: 2,
            dupesGenerated: 0,
            inputsInjected: 0,
            erroredTests: 0,
            passedTests: 2,
            inputsSkipped: 0,
            inputsInterrupted: 0,
            failedTests: 0,
          },
          outcomes: {
            total: 0,
            oracles: {
              heuristic: {
                pass: 0,
                fail: 0,
                unknown: 0,
              },
              human: {
                fail: 0,
                unknown: 0,
                pass: 0,
              },
              property: {
                fail: 0,
                unknown: 0,
                pass: 0,
              },
            },
            exceptions: 0,
            timeouts: 0,
            categories: {
              ok: 0,
              badValue: 0,
              timeout: 0,
              exception: 0,
              skip: 0,
              disagree: 0,
              failure: 0,
            },
          },
          generators: genStats,
          measures: {},
        },
      };

      await cig.onRunEnd(mockResults);

      const checkpoints =
        mockResults.stats.generators.CompositeInputGenerator?.checkpoints;
      expect(checkpoints).toBeDefined();
      expect(checkpoints?.length).toBe(2);
      expect(checkpoints?.[0].scheduler).toBe("mab");
      expect(checkpoints?.[1].scheduler).toBe("round-robin");
    } finally {
      Config.override("nanofuzz.generators.compositeTrackCheckpoints", false);
      Config.override("nanofuzz.generators.scheduler.impl", "mab");
    }
  });

  it("nextable: 'now' when an input is immediately available", () => {
    const program = ProgramFactory.fromSource(
      () => `export function dummyFn(x: number) {}`,
      "typescript"
    );
    const fnDef = program.functionsExported["dummyFn"];
    const genStats = createGenStats();
    const options = createGenOptions();

    const cig = new CompositeInputGenerator(
      options,
      fnDef,
      "seed",
      [],
      new Leaderboard<InputAndSource>(),
      genStats,
      new Map(),
      program.src
    );

    cig.onRunStart(true, [], undefined, createTestFuzzOptions());
    // Tri-state expectation: 'now' (or truthy 'now')
    expect(cig.nextable()).toBe("now");
  });

  it("nextable: 'soon' when no input is ready now, but async input generation is pending", () => {
    class SoonCompositeInputGenerator extends CompositeInputGenerator {
      public setSubgenSoon(name: string): void {
        const idx = this._subgens.findIndex((g) => g.name === name);
        this._subgens[idx].nextable = () => "soon";
      }
    }

    const program = ProgramFactory.fromSource(
      () => `export function dummyFn(x: number) {}`,
      "typescript"
    );
    const fnDef = program.functionsExported["dummyFn"];
    const genStats = createGenStats();
    const options = createGenOptions({
      RandomInputGenerator: { enabled: false },
      AiInputGenerator: { enabled: true },
    });

    const cig = new SoonCompositeInputGenerator(
      options,
      fnDef,
      "seed",
      [],
      new Leaderboard<InputAndSource>(),
      genStats,
      new Map(),
      program.src
    );

    cig.onRunStart(true, [], undefined, createTestFuzzOptions());
    cig.setSubgenSoon("AiInputGenerator"); // Set AI generator to 'soon'
    expect(cig.nextable()).toBe("soon");
  });

  it("nextable: `false` when all active subgens are exhausted or disabled", () => {
    const program = ProgramFactory.fromSource(
      () => `export function dummyFn(x: number) {}`,
      "typescript"
    );
    const fnDef = program.functionsExported["dummyFn"];
    const genStats = createGenStats();
    const options = createGenOptions({
      RandomInputGenerator: { enabled: false },
    });

    const cig = new CompositeInputGenerator(
      options,
      fnDef,
      "seed",
      [],
      new Leaderboard<InputAndSource>(),
      genStats,
      new Map(),
      program.src
    );

    cig.onRunStart(true, [], undefined, createTestFuzzOptions());
    expect(cig.nextable()).toBe(false);
  });

  it("nextable: waits asynch while status is 'soon'", async () => {
    class SoonCompositeInputGenerator extends CompositeInputGenerator {
      public setSubgenSoonThenNow(name: string): void {
        let status: NextableStatus = "soon";
        const idx = this._subgens.findIndex((g) => g.name === name);
        this._subgens[idx].nextable = () => status;
        this._subgens[idx].nextSoon = async () => {
          status = "now";
          return {
            tick: 1,
            value: [],
            source: {
              type: "generator",
              generator: "AiInputGenerator",
              model: "test",
            },
          };
        };
      }
    }

    const program = ProgramFactory.fromSource(
      () => `export function dummyFn(x: number) {}`,
      "typescript"
    );
    const fnDef = program.functionsExported["dummyFn"];
    const genStats = createGenStats();
    const options = createGenOptions({
      RandomInputGenerator: { enabled: false },
      AiInputGenerator: { enabled: true },
    });

    const cig = new SoonCompositeInputGenerator(
      options,
      fnDef,
      "seed",
      [],
      new Leaderboard<InputAndSource>(),
      genStats,
      new Map(),
      program.src
    );

    cig.onRunStart(true, [], undefined, createTestFuzzOptions());
    cig.setSubgenSoonThenNow("AiInputGenerator");

    const result = await cig.waitForNextInput();
    expect(result).toBeTrue();
  });

  it("getPendingGeneratorNames human-readable labe", () => {
    class SoonCompositeInputGenerator extends CompositeInputGenerator {
      public setSubgenSoon(name: string): void {
        const idx = this._subgens.findIndex((g) => g.name === name);
        this._subgens[idx].nextable = () => "soon";
      }
    }

    const program = ProgramFactory.fromSource(
      () => `export function dummyFn(x: number) {}`,
      "typescript"
    );
    const fnDef = program.functionsExported["dummyFn"];
    const genStats = createGenStats();
    const options = createGenOptions({
      RandomInputGenerator: { enabled: false },
      AiInputGenerator: { enabled: true },
    });

    const cig = new SoonCompositeInputGenerator(
      options,
      fnDef,
      "seed",
      [],
      new Leaderboard<InputAndSource>(),
      genStats,
      new Map(),
      program.src
    );

    cig.onRunStart(true, [], undefined, createTestFuzzOptions());
    cig.setSubgenSoon("AiInputGenerator");

    expect(cig.getPendingGeneratorNames()).toEqual(["AI"]);
  });

  it("waitForNextInput: respects timeoutMs on 'soon'", async () => {
    class NeverReadyCompositeInputGenerator extends CompositeInputGenerator {
      public setSubgenNeverReady(name: string): void {
        const idx = this._subgens.findIndex((g) => g.name === name);
        this._subgens[idx].nextable = () => "soon";
        this._subgens[idx].nextSoon = async () => {
          await new Promise((r) => setTimeout(r, 5000));
          return {
            tick: 1,
            value: [],
            source: {
              type: "generator",
              generator: "AiInputGenerator",
              model: "test",
            },
          };
        };
      }
    }

    const program = ProgramFactory.fromSource(
      () => `export function dummyFn(x: number) {}`,
      "typescript"
    );
    const fnDef = program.functionsExported["dummyFn"];
    const genStats = createGenStats();
    const options = createGenOptions({
      RandomInputGenerator: { enabled: false },
      AiInputGenerator: { enabled: true },
    });

    const cig = new NeverReadyCompositeInputGenerator(
      options,
      fnDef,
      "seed",
      [],
      new Leaderboard<InputAndSource>(),
      genStats,
      new Map(),
      program.src
    );

    cig.onRunStart(true, [], undefined, createTestFuzzOptions());
    cig.setSubgenNeverReady("AiInputGenerator");

    const start = performance.now();
    const result = await cig.waitForNextInput(100);
    const elapsed = performance.now() - start;

    expect(result).toBeFalse();
    expect(elapsed).toBeLessThan(1000);
  });

  it("subgen selection ignores `soon` subgens", async () => {
    class SoonPendingCompositeInputGenerator extends CompositeInputGenerator {
      public testSelectNextSubGen(): number {
        return this._selectNextSubGen();
      }
      public setSubgenSoon(name: string): void {
        const idx = this._subgens.findIndex((g) => g.name === name);
        this._subgens[idx].nextable = () => "soon";
      }
    }

    const program = ProgramFactory.fromSource(
      () => `export function dummyFn(x: number) {}`,
      "typescript"
    );
    const fnDef = program.functionsExported["dummyFn"];
    const genStats = createGenStats();
    const options = createGenOptions({
      MutationInputGenerator: { enabled: false },
      AiInputGenerator: { enabled: true },
    });

    const cig = new SoonPendingCompositeInputGenerator(
      options,
      fnDef,
      "seed",
      [],
      new Leaderboard<InputAndSource>(),
      genStats,
      new Map(),
      program.src
    );

    cig.onRunStart(true, [], undefined, createTestFuzzOptions());
    cig.setSubgenSoon("AiInputGenerator"); // AI generator is "soon"

    expect(() => cig.testSelectNextSubGen()).not.toThrow();
    const randomIdx = cig["_subgens"].findIndex(
      (g) => g.name === "RandomInputGenerator"
    );
    expect(cig.testSelectNextSubGen()).toBe(randomIdx); // RandomInputGenerator selected
  });

  it("prioritize 'now!' over 'now' or 'soon'", () => {
    const program = ProgramFactory.fromSource(
      () => `export function dummyFn(x: number) {}`,
      "typescript"
    );
    const fnDef = program.functionsExported["dummyFn"];
    const genStats = createGenStats();
    const options = createGenOptions();

    const cig = new CompositeInputGenerator(
      options,
      fnDef,
      "seed",
      [],
      new Leaderboard<InputAndSource>(),
      genStats,
      new Map(),
      program.src
    );

    cig.onRunStart(
      true,
      [
        {
          value: [{ tag: "ArgValueTypeWrapped", value: 999 }],
          source: { type: "user" },
          injected: true,
        },
      ],
      undefined,
      createTestFuzzOptions()
    );

    expect(cig.nextable()).toBe("now!");

    const first = cig.next();
    expect(first.injected).toBeTrue();
    expect<unknown>(first.value).toEqual([
      { tag: "ArgValueTypeWrapped", value: 999 },
    ]);

    // After human input is drained, status returns to "now" from RandomInputGenerator
    expect(cig.nextable()).toBe("now");
  });

  it("next() throws if an input transformer is configured", () => {
    class MockTransformerRunner extends AbstractRunner {
      public override async run(): Promise<RunnerResult> {
        return {
          results: [{ tag: "value", value: [1] }],
          seq: 0,
          runTime: 1,
          env: {},
        };
      }
      public override killHost(): void {
        // No-op
      }
    }

    const program = ProgramFactory.fromSource(
      () => `export function dummyFn(x: number) {}`,
      "typescript"
    );
    const fnDef = program.functionsExported["dummyFn"];
    const genStats = createGenStats();

    const cig = new CompositeInputGenerator(
      createGenOptions(),
      fnDef,
      "seed",
      [],
      new Leaderboard<InputAndSource>(),
      genStats,
      new Map(),
      program.src
    );

    const mockTransformerRunner = new MockTransformerRunner("dummyTransformer");

    cig.onRunStart(true, [], mockTransformerRunner, createTestFuzzOptions());

    expect(() => cig.next()).toThrowMatching(
      (err: unknown) =>
        err instanceof Error &&
        err.message.includes(
          "CompositeInputGenerator.next() cannot be called when an input transformer is configured"
        )
    );
  });

  it("decrements chunk ticks on duplicates and rotates to next subgen after chunkSize attempts", () => {
    class ConstantGenerator extends AbstractInputGenerator {
      public constructor(specs: ArgDef[], rngSeed?: string) {
        super(specs, rngSeed);
      }
      public override nextable(): NextableStatus {
        return "now";
      }
      public override next(): InputAndSource {
        return {
          tick: 0,
          value: [{ tag: "ArgValueTypeWrapped", value: "constant_val" }],
          source: { type: "generator", generator: "RandomInputGenerator" },
        };
      }
    }

    class UniqueGenerator extends AbstractInputGenerator {
      private _seq = 0;
      public constructor(specs: ArgDef[], rngSeed?: string) {
        super(specs, rngSeed);
      }
      public override nextable(): NextableStatus {
        return "now";
      }
      public override next(): InputAndSource {
        return {
          tick: 0,
          value: [
            { tag: "ArgValueTypeWrapped", value: `unique_${this._seq++}` },
          ],
          source: {
            type: "generator",
            generator: "MutationInputGenerator",
            steps: { taken: 1, max: 10, mode: "mutate", mutators: ["num"] },
          },
        };
      }
    }

    class TestChunkCompositeInputGenerator extends CompositeInputGenerator {
      public constructor(
        fnDef: FunctionDef,
        genStats: FuzzTestStats["generators"],
        allInputs: Map<string, unknown>,
        src: string
      ) {
        super(
          createGenOptions({
            MutationInputGenerator: { enabled: true },
          }),
          fnDef,
          "test-seed",
          [],
          new Leaderboard<InputAndSource>(),
          genStats,
          allInputs,
          src
        );
        this._subgens = [
          new ConstantGenerator(this._specs, this._rngSeed),
          new UniqueGenerator(this._specs, this._rngSeed),
        ];
        this._activeSubgens = [true, true];
      }

      public get selectedSubgenIndex(): number {
        return this._selectedSubgenIndex;
      }
      public get ticksLeftInChunk(): number {
        return this._ticksLeftInChunk;
      }
    }

    Config.override("nanofuzz.generators.compositeChunkSize", 5);
    Config.override("nanofuzz.generators.scheduler.impl", "round-robin");
    try {
      const program = ProgramFactory.fromSource(
        () => `export function dummyFn(x: string) {}`,
        "typescript"
      );
      const fnDef = program.functionsExported["dummyFn"];
      const genStats = createGenStats();

      const allInputs = new Map<string, unknown>();
      const cig = new TestChunkCompositeInputGenerator(
        fnDef,
        genStats,
        allInputs,
        program.src
      );

      cig.onRunStart(
        true,
        [],
        undefined,
        createTestFuzzOptions({ maxDupeInputs: 100 })
      );

      // First call to next() starts Chunk 0 with ConstantGenerator (index 0).
      // It generates "constant_val" (unique, tick 1), leaving 4 ticks in chunk.
      const first = cig.next();
      expect<unknown>(first.value[0].value).toBe("constant_val");
      expect(first.tick).toBe(1);
      expect(cig.inputsGenerated).toBe(1);
      expect(cig.dupesGenerated).toBe(0);

      // Next call to next() will generate from ConstantGenerator:
      // Ticks 2, 3, 4, 5 generate "constant_val" (duplicates).
      // Each duplicate decrements ticksLeftInChunk (4 -> 3 -> 2 -> 1 -> 0).
      // When chunk is exhausted (5 attempts total for ConstantGenerator),
      // the scheduler rotates to UniqueGenerator (index 1), which generates "unique_0" (tick 6).
      const second = cig.next();
      expect<unknown>(second.value[0].value).toBe("unique_0");
      expect(second.tick).toBe(6);
      expect(cig.inputsGenerated).toBe(6);
      expect(cig.dupesGenerated).toBe(4);
      expect(genStats.RandomInputGenerator.counters.dupesGenerated).toBe(4);
      expect(genStats.RandomInputGenerator.counters.dupeTicks).toEqual([
        2, 3, 4, 5,
      ]);
    } finally {
      Config.override("nanofuzz.generators.compositeChunkSize", 20);
      Config.override("nanofuzz.generators.scheduler.impl", "mab");
    }
  });

  it("suppresses generators when sequential duplicates reach maxDupeInputs", () => {
    class ConstantGenerator extends AbstractInputGenerator {
      public constructor(specs: ArgDef[], rngSeed?: string) {
        super(specs, rngSeed);
      }
      public override nextable(): NextableStatus {
        return "now";
      }
      public override next(): InputAndSource {
        return {
          tick: 0,
          value: [{ tag: "ArgValueTypeWrapped", value: "always_same" }],
          source: { type: "generator", generator: "RandomInputGenerator" },
        };
      }
    }

    class TestMaxDupesCompositeInputGenerator extends CompositeInputGenerator {
      public constructor(
        fnDef: FunctionDef,
        genStats: FuzzTestStats["generators"],
        allInputs: Map<string, unknown>,
        src: string
      ) {
        super(
          createGenOptions(),
          fnDef,
          "test-seed",
          [],
          new Leaderboard<InputAndSource>(),
          genStats,
          allInputs,
          src
        );
        this._subgens = [new ConstantGenerator(this._specs, this._rngSeed)];
        this._activeSubgens = [true];
      }
    }

    const program = ProgramFactory.fromSource(
      () => `export function dummyFn(x: string) {}`,
      "typescript"
    );
    const fnDef = program.functionsExported["dummyFn"];
    const genStats = createGenStats();

    const allInputs = new Map<string, unknown>();
    const cig = new TestMaxDupesCompositeInputGenerator(
      fnDef,
      genStats,
      allInputs,
      program.src
    );

    const maxDupes = 3;
    cig.onRunStart(
      true,
      [],
      undefined,
      createTestFuzzOptions({ maxDupeInputs: maxDupes })
    );

    // First input succeeds
    const first = cig.next();
    expect<unknown>(first.value[0].value).toBe("always_same");
    expect(cig.dupesSequential).toBe(0);

    // Second call attempts to generate unique input but encounters 3 duplicates in a row.
    // It must suppress generators and throw.
    expect(() => cig.next()).toThrowMatching(
      (err: unknown) =>
        err instanceof GeneratorExhaustedError &&
        err.message.includes(
          "Injected inputs exhausted and input generators are suppressed"
        )
    );
    expect(cig.dupesSequential).toBe(maxDupes);
    expect(cig.dupesGenerated).toBe(maxDupes);
    expect(cig.nextable()).toBe(false);
  });

  it("handles injected inputs correctly and deduplicates subsequent generated inputs against them", () => {
    class MockAutonomousGen extends AbstractInputGenerator {
      private _seq = 0;
      public constructor(specs: ArgDef[], rngSeed?: string) {
        super(specs, rngSeed);
      }
      public override nextable(): NextableStatus {
        return "now";
      }
      public override next(): InputAndSource {
        const values = ["injected_val_1", "unique_gen_val"];
        const val = values[this._seq++] ?? "overflow_val";
        return {
          tick: 0,
          value: [{ tag: "ArgValueTypeWrapped", value: val }],
          source: { type: "generator", generator: "RandomInputGenerator" },
        };
      }
    }

    class TestInjectedCompositeInputGenerator extends CompositeInputGenerator {
      public constructor(
        fnDef: FunctionDef,
        genStats: FuzzTestStats["generators"],
        allInputs: Map<string, unknown>,
        src: string
      ) {
        super(
          createGenOptions(),
          fnDef,
          "test-seed",
          [],
          new Leaderboard<InputAndSource>(),
          genStats,
          allInputs,
          src
        );
        // Replace autonomous generator with MockAutonomousGen while keeping SeedInputGenerator
        const seedGen = this._subgens.find(
          (g) => g.name === "SeedInputGenerator"
        )!;
        this._subgens = [
          seedGen,
          new MockAutonomousGen(this._specs, this._rngSeed),
        ];
        this._activeSubgens = [true, true];
      }
    }

    const program = ProgramFactory.fromSource(
      () => `export function dummyFn(x: string) {}`,
      "typescript"
    );
    const fnDef = program.functionsExported["dummyFn"];
    const genStats = createGenStats();

    const allInputs = new Map<string, unknown>();
    const cig = new TestInjectedCompositeInputGenerator(
      fnDef,
      genStats,
      allInputs,
      program.src
    );

    const injected: InputAndSource[] = [
      {
        tick: 0,
        value: [{ tag: "ArgValueTypeWrapped", value: "injected_val_1" }],
        source: { type: "user" },
        injected: true,
      },
      {
        tick: 0,
        value: [{ tag: "ArgValueTypeWrapped", value: "injected_val_2" }],
        source: { type: "user" },
        injected: true,
      },
    ];

    cig.onRunStart(
      true,
      injected,
      undefined,
      createTestFuzzOptions({ maxDupeInputs: 100 })
    );

    // 1. First two calls produce the injected inputs in order with priority
    expect(cig.nextable()).toBe("now!");
    const first = cig.next();
    expect(first.injected).toBeTrue();
    expect<unknown>(first.value[0].value).toBe("injected_val_1");
    expect(first.tick).toBe(1);

    expect(cig.nextable()).toBe("now!");
    const second = cig.next();
    expect(second.injected).toBeTrue();
    expect<unknown>(second.value[0].value).toBe("injected_val_2");
    expect(second.tick).toBe(2);

    // 2. Human inputs exhausted, status transitions to autonomous "now"
    expect(cig.nextable()).toBe("now");

    // 3. Next call to next() attempts to generate autonomously:
    //    - First candidate is "injected_val_1" (tick 3), which matches the first injected input!
    //    - CIG detects the duplicate against allInputs, records dupeTick 3 in RandomInputGenerator,
    //      and continues to candidate 2 ("unique_gen_val", tick 4).
    const third = cig.next();
    expect(third.injected).toBeUndefined();
    expect<unknown>(third.value[0].value).toBe("unique_gen_val");
    expect(third.tick).toBe(4);
    expect(cig.dupesGenerated).toBe(1);
    expect(genStats.RandomInputGenerator.counters.dupesGenerated).toBe(1);
    expect(genStats.RandomInputGenerator.counters.dupeTicks).toEqual([3]);
  });

  it("injected inputs do not populate _pretransformedInputs and do not block raw generator candidates", async () => {
    class MockMultiplierTransformer extends AbstractRunner {
      public override async run(inputs: unknown[]): Promise<RunnerResult> {
        const n = typeof inputs[0] === "number" ? inputs[0] : 0;
        return {
          results: [{ tag: "value", value: [n * 10] }],
          seq: 0,
          runTime: 1,
          env: {},
        };
      }
      public override killHost(): void {
        // No-op
      }
    }

    class MockRawNumberGen extends AbstractInputGenerator {
      private _seq = 0;
      public constructor(specs: ArgDef[], rngSeed?: string) {
        super(specs, rngSeed);
      }
      public override nextable(): NextableStatus {
        return "now";
      }
      public override next(): InputAndSource {
        const values = [5, 6];
        const val = values[this._seq++] ?? 99;
        return {
          tick: 0,
          value: [{ tag: "ArgValueTypeWrapped", value: val }],
          source: { type: "generator", generator: "RandomInputGenerator" },
        };
      }
    }

    class TestTransformerInjectedCompositeInputGenerator extends CompositeInputGenerator {
      public constructor(
        fnDef: FunctionDef,
        genStats: FuzzTestStats["generators"],
        allInputs: Map<string, unknown>,
        src: string
      ) {
        super(
          createGenOptions(),
          fnDef,
          "test-seed",
          [],
          new Leaderboard<InputAndSource>(),
          genStats,
          allInputs,
          src
        );
        const seedGen = this._subgens.find(
          (g) => g.name === "SeedInputGenerator"
        )!;
        this._subgens = [
          seedGen,
          new MockRawNumberGen(this._specs, this._rngSeed),
        ];
        this._activeSubgens = [true, true];
      }
    }

    const program = ProgramFactory.fromSource(
      () => `export function dummyFn(x: number) {}`,
      "typescript"
    );
    const fnDef = program.functionsExported["dummyFn"];
    const genStats = createGenStats();

    const allInputs = new Map<string, unknown>();
    const cig = new TestTransformerInjectedCompositeInputGenerator(
      fnDef,
      genStats,
      allInputs,
      program.src
    );

    const transformerRunner = new MockMultiplierTransformer("multiplier");

    // Injected input is 5 (final/post-transformed value)
    const injected: InputAndSource[] = [
      {
        tick: 0,
        value: [{ tag: "ArgValueTypeWrapped", value: 5 }],
        source: { type: "user" },
        injected: true,
      },
    ];

    cig.onRunStart(
      true,
      injected,
      transformerRunner,
      createTestFuzzOptions({ maxDupeInputs: 100 })
    );

    // 1. Drain injected input (value 5)
    const first = await cig.nextTransformed();
    expect(first.injected).toBeTrue();
    expect<unknown>(first.value[0].value).toBe(5);

    // 2. Next call generates raw 5 from MockRawNumberGen.
    // Because injected 5 is NOT in _pretransformedInputs, raw 5 is NOT discarded at Stage 1.
    // It gets transformed: 5 -> 50.
    // 50 is checked against _allInputs (which contains 5). 50 is unique, so it is accepted!
    const second = await cig.nextTransformed();
    expect(second.injected).toBeUndefined();
    expect<unknown>(second.value[0].value).toBe(50);
    expect(second.source.type).toBe("transformer");
    expect(cig.dupesGenerated).toBe(0);
  });

  it("nextTransformed() awaits async generator when dupes drain queue w/o transformer", async () => {
    class MockAsyncDupeGen extends AbstractInputGenerator {
      private _queue: InputAndSource[] = [];
      private _inFlight = false;
      private _callCount = 0;
      private _resolveInFlight?: () => void;

      public constructor(specs: ArgDef[], rngSeed?: string) {
        super(specs, rngSeed);
      }

      public override get isTransformable(): boolean {
        return false;
      }

      public override nextable(): NextableStatus {
        if (this._queue.length > 0) {
          return "now";
        }
        if (this._inFlight) {
          return "soon";
        }
        if (this._callCount < 2) {
          this._startFetch();
          return "soon";
        }
        return false;
      }

      private _startFetch(): void {
        this._inFlight = true;
        this._callCount++;
        const val = this._callCount === 1 ? 42 : 99; // 1st is dupe (42), 2nd is unique (99)
        setTimeout(() => {
          this._queue.push({
            tick: 0,
            value: [{ tag: "ArgValueTypeWrapped", value: val }],
            source: {
              type: "generator",
              generator: "UserInputGenerator",
              fnName: "dummyFnGenerator",
            },
          });
          this._inFlight = false;
          this._resolveInFlight?.();
          this._resolveInFlight = undefined;
        }, 10);
      }

      public override async waitUntilReady(): Promise<boolean> {
        if (this.nextable() === "now") return true;
        if (this.nextable() === "soon") {
          await new Promise<void>((resolve) => {
            this._resolveInFlight = resolve;
          });
          return true;
        }
        return false;
      }

      public override next(): InputAndSource {
        const item = this._queue.shift();
        if (!item) {
          throw new Error("Queue empty in next()");
        }
        return item;
      }
    }

    class TestAsyncCompositeInputGenerator extends CompositeInputGenerator {
      public constructor(
        fnDef: FunctionDef,
        genStats: FuzzTestStats["generators"],
        allInputs: Map<string, unknown>,
        src: string
      ) {
        super(
          createGenOptions(),
          fnDef,
          "test-seed",
          [],
          new Leaderboard<InputAndSource>(),
          genStats,
          allInputs,
          src
        );
        this._subgens = [new MockAsyncDupeGen(this._specs, this._rngSeed)];
        this._activeSubgens = [true];
      }
    }

    const program = ProgramFactory.fromSource(
      () => `export function dummyFn(x: number) {}`,
      "typescript"
    );
    const fnDef = program.functionsExported["dummyFn"];
    const genStats = createGenStats();

    // Pre-populate allInputs with 42 so the 1st generated input is an immediate duplicate
    const allInputs = new Map<string, unknown>();
    allInputs.set(ValueMapper.toLang("typescript", [42]), true);

    const cig = new TestAsyncCompositeInputGenerator(
      fnDef,
      genStats,
      allInputs,
      program.src
    );

    // Start with NO transformer configured (tests the standalone UserInputGenerator path)
    cig.onRunStart(
      true,
      [],
      undefined,
      createTestFuzzOptions({ maxDupeInputs: 100 })
    );

    // When nextTransformed() runs, it must encounter the dupe (42), await in-flight (99),
    // and return 99 without throwing exhaustion
    const result = await cig.nextTransformed();
    expect<unknown>(result.value[0].value).toBe(99);
    expect(cig.dupesGenerated).toBe(1);
  });

  describe("cancelFn lifecycle & priority subgen behavior", () => {
    it("drains priority/injected inputs even when cancelFn returns true, then exhausts on next generation", () => {
      const program = ProgramFactory.fromSource(
        () => `export function dummyFn(x: number) {}`,
        "typescript"
      );
      const fnDef = program.functionsExported["dummyFn"];
      const genStats = createGenStats();
      const options = createGenOptions();
      const leaderboard = new Leaderboard<InputAndSource>();
      const allInputs = new Map<string, unknown>();

      const injected: InputAndSource[] = [
        {
          tick: 0,
          value: [{ tag: "ArgValueTypeWrapped", value: 1 }],
          source: { type: "user" },
          injected: true,
        },
        {
          tick: 0,
          value: [{ tag: "ArgValueTypeWrapped", value: 2 }],
          source: { type: "user" },
          injected: true,
        },
      ];

      const cig = new CompositeInputGenerator(
        options,
        fnDef,
        "test-seed",
        [],
        leaderboard,
        genStats,
        allInputs,
        program.src
      );

      cig.onRunStart(
        true,
        injected,
        undefined,
        createTestFuzzOptions({ maxDupeInputs: 100 })
      );

      // cancelFn returns true immediately from the start
      cig.cancelFn = () => true;

      // 1. First injected input must be delivered
      const inp1 = cig.next();
      expect(inp1.injected).toBeTrue();
      expect<unknown>(inp1.value[0].value).toBe(1);

      // 2. Second injected input must be delivered
      const inp2 = cig.next();
      expect(inp2.injected).toBeTrue();
      expect<unknown>(inp2.value[0].value).toBe(2);

      // 3. Injected inputs are exhausted. cancelFn takes effect on generative path:
      // must suppress generators and throw GeneratorExhaustedError
      expect(() => cig.next()).toThrowMatching(
        (e) => e instanceof GeneratorExhaustedError
      );
      expect(cig.nextable()).toBe(false);
    });

    it("nextTransformed() drains priority/injected inputs before cancelFn exhausts", async () => {
      const program = ProgramFactory.fromSource(
        () => `export function dummyFn(x: number) {}`,
        "typescript"
      );
      const fnDef = program.functionsExported["dummyFn"];
      const genStats = createGenStats();
      const options = createGenOptions();
      const leaderboard = new Leaderboard<InputAndSource>();
      const allInputs = new Map<string, unknown>();

      const injected: InputAndSource[] = [
        {
          tick: 0,
          value: [{ tag: "ArgValueTypeWrapped", value: 10 }],
          source: { type: "user" },
          injected: true,
        },
      ];

      const cig = new CompositeInputGenerator(
        options,
        fnDef,
        "test-seed",
        [],
        leaderboard,
        genStats,
        allInputs,
        program.src
      );

      cig.onRunStart(
        true,
        injected,
        undefined,
        createTestFuzzOptions({ maxDupeInputs: 100 })
      );

      cig.cancelFn = () => true;

      // 1. Injected delivered
      const inp1 = await cig.nextTransformed();
      expect(inp1.injected).toBeTrue();
      expect<unknown>(inp1.value[0].value).toBe(10);

      // 2. Next generative call throws GeneratorExhaustedError
      await expectAsync(cig.nextTransformed()).toBeRejectedWith(
        jasmine.any(GeneratorExhaustedError)
      );
      expect(cig.nextable()).toBe(false);
    });

    it("waitForNextInput returns immediately when cancelFn becomes true for pending subgenerator", async () => {
      const program = ProgramFactory.fromSource(
        () => `export function dummyFn(x: number) {}`,
        "typescript"
      );
      const fnDef = program.functionsExported["dummyFn"];
      const genStats = createGenStats();
      const options = {
        RandomInputGenerator: { enabled: false },
        MutationInputGenerator: { enabled: false },
        AiInputGenerator: { enabled: false },
        UserInputGenerator: { enabled: false },
      };
      const leaderboard = new Leaderboard<InputAndSource>();
      const allInputs = new Map<string, unknown>();

      // Mock subgenerator that remains "soon" with a long-running promise
      class HangingAsyncSubgen extends AbstractInputGenerator {
        public constructor(specs: ArgDef[], rngSeed: string | undefined) {
          super(specs, rngSeed);
        }
        private _ready = false;
        public nextable(): NextableStatus {
          return this._ready ? "now" : "soon";
        }
        public override async waitUntilReady(): Promise<boolean> {
          // Simulates long in-flight network call (e.g. 2000ms)
          await new Promise((resolve) => setTimeout(resolve, 2000));
          this._ready = true;
          return true;
        }
        public next(): InputAndSource {
          return {
            tick: 0,
            value: [{ tag: "ArgValueTypeWrapped", value: 1 }],
            source: {
              type: "generator",
              generator: "UserInputGenerator",
              fnName: "dummyFnGenerator",
            },
          };
        }
      }

      class TestCigWithAsyncSubgen extends CompositeInputGenerator {
        public addSubgen(subgen: AbstractInputGenerator): void {
          this._subgens.push(subgen);
          this._activeSubgens.push(true);
        }
      }

      const hangingSubgen = new HangingAsyncSubgen(
        fnDef.getArgDefs(),
        "test-seed"
      );
      const cig = new TestCigWithAsyncSubgen(
        options,
        fnDef,
        "test-seed",
        [],
        leaderboard,
        genStats,
        allInputs,
        program.src
      );

      cig.onRunStart(
        true,
        [],
        undefined,
        createTestFuzzOptions({
          suiteTimeout: 0,
          maxTests: 0,
          maxDupeInputs: 100000,
        })
      );

      cig.addSubgen(hangingSubgen);

      // CIG is now in "soon" state waiting for the async generator
      expect(cig.nextable()).toBe("soon");

      // Set cancellation token: cancelled!
      cig.cancelFn = () => true;

      // When cancelFn is true, waitForNextInput must return false immediately (< 500ms)
      const start = performance.now();
      const ready = await cig.waitForNextInput();
      const elapsed = performance.now() - start;

      expect(ready).toBeFalse();
      expect(elapsed).toBeLessThan(500);
    });

    it("waitForNextInput unblocks promptly when cancelFn transitions to true while waiting", async () => {
      const program = ProgramFactory.fromSource(
        () => `export function dummyFn(x: number) {}`,
        "typescript"
      );
      const fnDef = program.functionsExported["dummyFn"];
      const genStats = createGenStats();
      const options = {
        RandomInputGenerator: { enabled: false },
        MutationInputGenerator: { enabled: false },
        AiInputGenerator: { enabled: false },
        UserInputGenerator: { enabled: false },
      };
      const leaderboard = new Leaderboard<InputAndSource>();
      const allInputs = new Map<string, unknown>();

      class LongPendingAsyncSubgen extends AbstractInputGenerator {
        public constructor(specs: ArgDef[], rngSeed: string | undefined) {
          super(specs, rngSeed);
        }
        public nextable(): NextableStatus {
          return "soon";
        }
        public override async waitUntilReady(): Promise<boolean> {
          await new Promise((resolve) => setTimeout(resolve, 3000));
          return true;
        }
        public next(): InputAndSource {
          return {
            tick: 0,
            value: [{ tag: "ArgValueTypeWrapped", value: 1 }],
            source: {
              type: "generator",
              generator: "UserInputGenerator",
              fnName: "dummyFnGenerator",
            },
          };
        }
      }

      class TestCigWithAsyncSubgen2 extends CompositeInputGenerator {
        public addSubgen(subgen: AbstractInputGenerator): void {
          this._subgens.push(subgen);
          this._activeSubgens.push(true);
        }
      }

      const longSubgen = new LongPendingAsyncSubgen(
        fnDef.getArgDefs(),
        "test-seed"
      );
      const cig = new TestCigWithAsyncSubgen2(
        options,
        fnDef,
        "test-seed",
        [],
        leaderboard,
        genStats,
        allInputs,
        program.src
      );

      cig.onRunStart(
        true,
        [],
        undefined,
        createTestFuzzOptions({
          suiteTimeout: 0,
          maxTests: 0,
          maxDupeInputs: 100000,
        })
      );

      cig.addSubgen(longSubgen);

      let isCancelled = false;
      cig.cancelFn = () => isCancelled;

      // Transition cancelFn to true after 50ms while waitForNextInput is waiting
      setTimeout(() => {
        isCancelled = true;
      }, 50);

      // Pass a 100ms timeout (matching how Fuzzer passes remainingTimeout)
      const start = performance.now();
      const ready = await cig.waitForNextInput(100);
      const elapsed = performance.now() - start;

      expect(ready).toBeFalse();
      expect(elapsed).toBeLessThan(500);
    });

    it("waitForNextInput unblocks when cancelFn activates during untimed wait", async () => {
      const program = ProgramFactory.fromSource(
        () => `export function dummyFn(x: number) {}`,
        "typescript"
      );
      const fnDef = program.functionsExported["dummyFn"];
      const genStats = createGenStats();
      const options = {
        RandomInputGenerator: { enabled: false },
        MutationInputGenerator: { enabled: false },
        AiInputGenerator: { enabled: false },
        UserInputGenerator: { enabled: false },
      };
      const leaderboard = new Leaderboard<InputAndSource>();
      const allInputs = new Map<string, unknown>();

      class LongPendingAsyncSubgen extends AbstractInputGenerator {
        public constructor(specs: ArgDef[], rngSeed: string | undefined) {
          super(specs, rngSeed);
        }
        public nextable(): NextableStatus {
          return "soon";
        }
        public override async waitUntilReady(): Promise<boolean> {
          await new Promise((resolve) => setTimeout(resolve, 2000));
          return true;
        }
        public next(): InputAndSource {
          return {
            tick: 0,
            value: [{ tag: "ArgValueTypeWrapped", value: 1 }],
            source: { type: "generator", generator: "RandomInputGenerator" },
          };
        }
      }

      class TestCigWithAsyncSubgen2 extends CompositeInputGenerator {
        public addSubgen(subgen: AbstractInputGenerator): void {
          this._subgens.push(subgen);
          this._activeSubgens.push(true);
        }
      }

      const longSubgen = new LongPendingAsyncSubgen(
        fnDef.getArgDefs(),
        "test-seed"
      );
      const cig = new TestCigWithAsyncSubgen2(
        options,
        fnDef,
        "test-seed",
        [],
        leaderboard,
        genStats,
        allInputs,
        program.src
      );

      cig.onRunStart(
        true,
        [],
        undefined,
        createTestFuzzOptions({
          suiteTimeout: 0,
          maxTests: 0,
          maxDupeInputs: 100000,
        })
      );

      cig.addSubgen(longSubgen);

      let isCancelled = false;
      cig.cancelFn = () => isCancelled;

      setTimeout(() => {
        isCancelled = true;
      }, 50);

      const start = performance.now();
      const ready = await cig.waitForNextInput();
      const elapsed = performance.now() - start;

      expect(ready).toBeFalse();
      expect(elapsed).toBeLessThan(500);
    });

    it("nextTransformed unblocks when cancelFn activates during soon wait", async () => {
      const program = ProgramFactory.fromSource(
        () => `export function dummyFn(x: number) {}`,
        "typescript"
      );
      const fnDef = program.functionsExported["dummyFn"];
      const genStats = createGenStats();
      const options = {
        RandomInputGenerator: { enabled: false },
        MutationInputGenerator: { enabled: false },
        AiInputGenerator: { enabled: false },
        UserInputGenerator: { enabled: false },
      };
      const leaderboard = new Leaderboard<InputAndSource>();
      const allInputs = new Map<string, unknown>();

      class LongPendingAsyncSubgen extends AbstractInputGenerator {
        public constructor(specs: ArgDef[], rngSeed: string | undefined) {
          super(specs, rngSeed);
        }
        public nextable(): NextableStatus {
          return "soon";
        }
        public override async waitUntilReady(): Promise<boolean> {
          await new Promise((resolve) => setTimeout(resolve, 2000));
          return true;
        }
        public next(): InputAndSource {
          return {
            tick: 0,
            value: [{ tag: "ArgValueTypeWrapped", value: 1 }],
            source: { type: "generator", generator: "RandomInputGenerator" },
          };
        }
      }

      class TestCigWithAsyncSubgen2 extends CompositeInputGenerator {
        public addSubgen(subgen: AbstractInputGenerator): void {
          this._subgens.push(subgen);
          this._activeSubgens.push(true);
        }
      }

      const longSubgen = new LongPendingAsyncSubgen(
        fnDef.getArgDefs(),
        "test-seed"
      );
      const cig = new TestCigWithAsyncSubgen2(
        options,
        fnDef,
        "test-seed",
        [],
        leaderboard,
        genStats,
        allInputs,
        program.src
      );

      cig.onRunStart(
        true,
        [],
        undefined,
        createTestFuzzOptions({
          suiteTimeout: 0,
          maxTests: 0,
          maxDupeInputs: 100000,
        })
      );

      cig.addSubgen(longSubgen);

      let isCancelled = false;
      cig.cancelFn = () => isCancelled;

      setTimeout(() => {
        isCancelled = true;
      }, 50);

      const start = performance.now();
      await expectAsync(cig.nextTransformed()).toBeRejectedWithError(
        GeneratorExhaustedError
      );
      const elapsed = performance.now() - start;

      expect(elapsed).toBeLessThan(500);
    });
  });
});
