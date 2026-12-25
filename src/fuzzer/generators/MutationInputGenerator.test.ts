import * as ProgramFactory from "../analysis/ProgramFactory";
import seedrandom from "seedrandom";
import { RandomInputGenerator } from "./RandomInputGenerator";
import { MutationInputGenerator } from "./MutationInputGenerator";
import { Leaderboard } from "./Leaderboard";
import { FuzzGeneratorStatsBase, InputAndSource } from "../Types";
import { ArgDefValidator } from "../analysis/ArgDefValidator";
import { ArgDefMutator } from "../analysis/ArgDefMutator";
import { ArgDef } from "../analysis/ArgDef";
import { ArgTag, ArgValueTypeWrapped } from "../analysis/Types";
import * as JSONN from "../../Jsonn";
import * as Parser from "../adapters/ParserAdapter";

/**
 * Provide a seed to ensure tests are deterministic.
 */
const seed: string = "qwertyuiop";

describe("fuzzer/generator/MutationInputGenerator:", () => {
  it("adapts maxMutations based on live generator stats (dupe streaks & dupe rates)", () => {
    const program = ProgramFactory.fromSource(
      () => `export function x(n: number): number { return n + 1; }`,
      "typescript"
    );
    const specs = program.functionsExported["x"].getArgDefs();
    const leaderboard = new Leaderboard<InputAndSource>();
    const stats: FuzzGeneratorStatsBase = {
      counters: {
        inputsGenerated: 10,
        dupesGenerated: 0,
        dupeTicks: [], interestingInputs: 0,
      },
      timers: { run: 0, val: 0, gen: 0, measure: 0, transform: 0 },
    };

    const gen = new MutationInputGenerator(
      specs,
      seed,
      leaderboard,
      undefined,
      stats
    );
    expect(gen.getEffectiveMaxMutations()).toBe(2);

    // Initial 5 non-dupe steps
    for (let i = 0; i < 5; i++) {
      stats.counters.inputsGenerated++;
      gen.getEffectiveMaxMutations();
    }
    expect(gen.getEffectiveMaxMutations()).toBe(2);

    // Simulate dupe streak of 2
    stats.counters.dupesGenerated++;
    gen.getEffectiveMaxMutations();
    stats.counters.dupesGenerated++;
    expect(gen.getEffectiveMaxMutations()).toBe(4);

    // Simulate dupe streak of 4
    stats.counters.dupesGenerated++;
    gen.getEffectiveMaxMutations();
    stats.counters.dupesGenerated++;
    expect(gen.getEffectiveMaxMutations()).toBe(6);
  });

  it("bootstrap mode (empty leaderboard)", async () => {
    const program = ProgramFactory.fromSource(
      () => `export function x(n: number): number { return n + 1; }`,
      "typescript"
    );
    const specs = program.functionsExported["x"].getArgDefs();
    const leaderboard = new Leaderboard<InputAndSource>();
    const gen = new MutationInputGenerator(specs, seed, leaderboard);

    expect(gen.nextable()).toBe("now");
    const input = gen.next();
    expect(input.source.type).toBe("generator");
    if (
      input.source.type === "generator" &&
      input.source.generator === "MutationInputGenerator"
    ) {
      expect(input.source.steps).toEqual({
        taken: 0,
        max: 0,
        mode: "boot",
        mutators: [],
      });
    }
    expect(typeof input.value[0].value).toBe("number");
    expect(gen.nextable()).toBe("now");
  });

  it("dimsUnique object arrays for random and mutation generators", () => {
    const program = ProgramFactory.fromSource(
      () => `export function x(obj: { a?: 1 }[]): number { return 1; }`,
      "typescript"
    );
    const specs = program.functionsExported["x"].getArgDefs();
    specs[0].setOptions({
      dimLength: [{ min: 2, max: 2 }],
      dimsUnique: true,
    });
    const validator = new ArgDefValidator(specs);
    const initialInput = [
      {
        tag: "ArgValueTypeWrapped" as const,
        value: [{ a: 1 }, {}],
      },
    ];
    const leaderboard = new Leaderboard<InputAndSource>();
    leaderboard.postScore(
      {
        tick: 1,
        value: initialInput,
        source: { type: "user" },
      },
      1
    );

    const generators = [
      new RandomInputGenerator(specs, seed),
      new MutationInputGenerator(specs, seed, leaderboard),
    ];
    for (const generator of generators) {
      for (let index = 0; index < 100; index++) {
        const input = generator.next().value;
        expect(validator.validate(input)).toBeTrue();
        const array = input[0].value;
        expect(Array.isArray(array)).toBeTrue();
        if (Array.isArray(array)) {
          expect(
            new Set(array.map((element) => JSONN.stringify(element))).size
          ).toEqual(array.length);
        }
      }
    }
  });

  it("maintains spec order when re-adding optional object members", () => {
    // `a` must be inserted before `b` when it is re-added, regardless of
    // insertion history, so that we can do simple comparisons by serialization.
    const optionalA = new ArgDef(
      "a",
      0,
      ArgTag.NUMBER,
      ArgDef.getDefaultOptions(),
      0,
      true,
      [{ min: 1, max: 1 }]
    );
    const optionalB = new ArgDef(
      "b",
      1,
      ArgTag.NUMBER,
      ArgDef.getDefaultOptions(),
      0,
      true,
      [{ min: 1, max: 1 }]
    );
    const specs = [
      new ArgDef(
        "obj",
        0,
        ArgTag.OBJECT,
        {
          ...ArgDef.getDefaultOptions(),
          dimLength: [{ min: 2, max: 2 }],
          dimsUnique: false,
        },
        1,
        false,
        undefined,
        [optionalA, optionalB]
      ),
    ];
    // Re-adding `a` to the second object would otherwise append it after `b`.
    const input = [
      {
        tag: "ArgValueTypeWrapped" as const,
        value: [{ a: 1, b: 1 }, { b: 1 }],
      },
    ];
    const mutators = ArgDefMutator.getMutators(specs, input, seedrandom(seed));
    const mutation = mutators.find(
      (candidate) => candidate.name === "optional-genMember"
    );

    expect(mutation).toBeDefined();
    mutation?.fn();
    const array = input[0].value;
    expect(Array.isArray(array)).toBeTrue();
    if (!Array.isArray(array)) return;
    // The mutator must restore the declaration order, not append `a` after `b`.
    expect(Object.keys(array[1])).toEqual(["a", "b"]);
    // With canonical key order, the duplicate object is visible to dimsUnique.
    specs[0].setOptions({ dimsUnique: true });
    expect(new ArgDefValidator(specs).validate(input)).toBeFalse();
  });

  /**
   * Regression tests for https://github.com/nanofuzz/nanofuzz/issues/351.
   */
  describe("onRunStart() validates the leaderboard", () => {
    const tsFnWithNumberArrayInput = `function test(nums: number[]):void {0;}`;
    const intervals = [{ min: 0, max: 1 }];
    const dimLength = [{ min: 1, max: 2 }];
    const nonCompliantValue = {
      tag: "ArgValueTypeWrapped" as const,
      value: [6],
    };
    const compliantValue = {
      tag: "ArgValueTypeWrapped" as const,
      value: [1, 1],
    };

    const setupSpecs = () => {
      const program = ProgramFactory.fromSource(
        () => tsFnWithNumberArrayInput,
        "typescript"
      );
      const arg = program.functions["test"].getArgDefs();
      const nums = arg[0];
      nums.setIntervals(intervals);
      nums.setOptions({ dimLength });
      return arg;
    };

    it(`Filters out specs noncompliant values after onRunStart()`, () => {
      const arg = setupSpecs();
      const leaderboard = new Leaderboard<InputAndSource>();
      leaderboard.postScore(
        {
          tick: 1,
          value: [nonCompliantValue],
          source: {
            type: "user",
          },
        },
        1
      );
      const gen = new MutationInputGenerator(arg, seed, leaderboard);
      gen.onRunStart(true);
      expect(gen.nextable()).toBe("now");
    });

    it(`Generate specs compliant values after onRunStart()`, () => {
      const arg = setupSpecs();
      const leaderboard = new Leaderboard<InputAndSource>();
      leaderboard.postScore(
        {
          tick: 1,
          value: [compliantValue],
          source: {
            type: "user",
          },
        },
        1
      );
      leaderboard.postScore(
        {
          tick: 1,
          value: [nonCompliantValue],
          source: {
            type: "user",
          },
        },
        1
      );
      const gen = new MutationInputGenerator(arg, seed, leaderboard);
      gen.onRunStart(true);
      expect(gen.nextable()).toBe("now");

      for (let i = 0; i < 1000; i++) {
        const { value: inputs } = gen.next();
        const input = inputs[0].value;
        if (Array.isArray(input)) {
          expect([1, 2].includes(input.length)).toBeTrue();
          expect(
            input.every((n) => typeof n === "number" && [0, 1].includes(n))
          ).toBeTrue();
        }
      }
    });

    it(`Reuses leaders if specs change so noncompliant leaders become compliant`, () => {
      const arg = setupSpecs();
      const leaderboard = new Leaderboard<InputAndSource>();
      leaderboard.postScore(
        {
          tick: 1,
          value: [nonCompliantValue],
          source: {
            type: "user",
          },
        },
        1
      );

      let gen = new MutationInputGenerator(arg, seed, leaderboard);
      gen.onRunStart(true);
      expect(gen.nextable()).toBe("now");

      arg[0].setIntervals([{ min: 0, max: 6 }]);
      gen = new MutationInputGenerator(arg, seed, leaderboard);
      gen.onRunStart(true);
      expect(gen.nextable()).toBe("now");
    });

    it("escapes local minima on dictionaries with distinct-value preconditions", async () => {
      await Parser.init();
      const program = ProgramFactory.fromSource(
        () => `
from hypothesis import strategies as st

@given(
    d=st.dictionaries(
        st.integers(),
        st.integers(),
        min_size=2,
    ),
    k_idx=st.integers(),
    new_v=st.integers(),
)
def test_bug1_inverse_consistent_after_key_update(d, k_idx, new_v):
    pass
`,
        "python"
      );
      const specs =
        program.functionsExported[
          "test_bug1_inverse_consistent_after_key_update"
        ].getArgDefs();

      function checkAssumptions(input: ArgValueTypeWrapped[]): boolean {
        const d = input[0].value;
        const new_v = input[2].value;
        if (
          typeof d !== "object" ||
          d === null ||
          Array.isArray(d) ||
          d instanceof Uint8Array ||
          d instanceof Set ||
          d instanceof Map
        ) {
          return false;
        }
        const values = Object.values(d);
        const keys = Object.keys(d);
        if (new Set(values).size !== values.length) return false;
        if (keys.length < 2) return false;
        if (values.includes(new_v)) return false;
        return true;
      }

      let stuckRuns = 0;
      let evaluatedFailingRuns = 0;

      for (let s = 0; s < 10 && evaluatedFailingRuns < 3; s++) {
        const testSeed = `test_seed_${s}`;
        const leaderboard = new Leaderboard<InputAndSource>();
        const gen = new MutationInputGenerator(specs, testSeed, leaderboard);
        const first = gen.next();
        if (checkAssumptions(first.value)) {
          continue;
        }
        evaluatedFailingRuns++;
        leaderboard.postScore(first, 1.0);

        let passedInMutation = 0;
        for (let step = 0; step < 500; step++) {
          const mutant = gen.next();
          if (checkAssumptions(mutant.value)) {
            passedInMutation++;
            break;
          }
        }
        if (passedInMutation === 0) {
          stuckRuns++;
        }
      }
      expect(evaluatedFailingRuns).toBeGreaterThan(0);
      expect(stuckRuns).toBe(0);
    });
  });
});
