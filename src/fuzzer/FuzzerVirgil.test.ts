import { FuzzerFactory } from "./FuzzerFactory";
import { intOptions, initParser } from "./FuzzerTestHelper";
import { FuzzPinnedTest, FuzzTestResult } from "./Types";

describe("fuzzer: virgil targets", () => {
  beforeAll(async () => {
    await initParser();
  });

  it("virgil string input and property test", async () => {
    const results: FuzzTestResult[] = [];
    const fuzzResult = await FuzzerFactory(
      "./test_fixtures/Fuzzer.testfixtures.v3",
      "greeting",
      {
        ...intOptions,
        maxTests: 25,
        fnTimeout: 2000,
        useProperty: true,
        suiteTimeout: 10000,
      }
    ).test([], { gen: true }, undefined, undefined, (r) => results.push(r));

    expect(fuzzResult.stats.outcomes.total).toBeGreaterThan(0);
    expect(fuzzResult.stats.outcomes.oracles.heuristic.pass).toEqual(
      fuzzResult.stats.outcomes.total
    );
    expect(
      results.every(
        (e) =>
          e.output.length &&
          typeof e.output[0].value === "string" &&
          e.input.length &&
          typeof e.input[0].value === "string" &&
          e.output[0].value.endsWith(e.input[0].value)
      )
    ).toBeTrue();

    // Check property test results
    expect(fuzzResult.env.validators.length).toEqual(1);
    expect(fuzzResult.stats.outcomes.oracles.property.pass).toEqual(
      fuzzResult.stats.outcomes.total
    );
    results.forEach((r) => {
      expect(r.passedValidators.length).toBe(1);
      expect(r.harnessErrors.length).toBe(0);
      expect(r.passedValidator).toBe("pass");
    });
  });

  it("virgil panics and exceptions", async () => {
    const pinned: FuzzPinnedTest[] = [
      {
        input: [{ name: "n", offset: 0, value: 5, origin: { type: "user" } }],
        output: [],
        pinned: true,
      },
      {
        input: [{ name: "n", offset: 0, value: 15, origin: { type: "user" } }],
        output: [],
        pinned: true,
      },
    ];

    const fuzzResult = await FuzzerFactory(
      "./test_fixtures/Fuzzer.testfixtures.v3",
      "throws",
      {
        ...intOptions,
        maxTests: 2,
        fnTimeout: 2000,
        suiteTimeout: 10000,
      }
    ).test(pinned, {});

    expect(fuzzResult.stats.outcomes.total).toBe(2);
    expect(fuzzResult.stats.outcomes.exceptions).toBe(1);
  });

  it("virgil timeouts", async () => {
    const pinned: FuzzPinnedTest[] = [
      {
        input: [{ name: "n", offset: 0, value: 0, origin: { type: "user" } }],
        output: [],
        pinned: true,
      },
      {
        input: [{ name: "n", offset: 0, value: 1, origin: { type: "user" } }],
        output: [],
        pinned: true,
      },
    ];

    const fuzzResult = await FuzzerFactory(
      "./test_fixtures/Fuzzer.testfixtures.v3",
      "timeouts",
      {
        ...intOptions,
        maxTests: 2,
        fnTimeout: 100,
        suiteTimeout: 2000,
      }
    ).test(pinned, {});

    expect(fuzzResult.stats.outcomes.total).toBe(2);
    expect(fuzzResult.stats.outcomes.timeouts).toBe(1);
  });

  it("virgil with assume filtering", async () => {
    const pinned: FuzzPinnedTest[] = [
      {
        input: [{ name: "n", offset: 0, value: 5, origin: { type: "user" } }],
        output: [],
        pinned: true,
      },
      {
        input: [{ name: "n", offset: 0, value: 2, origin: { type: "user" } }],
        output: [],
        pinned: true,
      },
    ];

    const fuzzResult = await FuzzerFactory(
      "./test_fixtures/Fuzzer.testfixtures.v3",
      "withAssume",
      {
        ...intOptions,
        maxTests: 2,
        fnTimeout: 2000,
        suiteTimeout: 10000,
      }
    ).test(pinned, {});

    expect(fuzzResult.stats.outcomes.total).toBe(1);
    expect(fuzzResult.stats.outcomes.exceptions).toBe(0);
  });
});
