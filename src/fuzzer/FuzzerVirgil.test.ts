import path from "node:path";
import { FuzzerFactory } from "./FuzzerFactory";
import { intOptions, initParser } from "./FuzzerTestHelper";
import { FuzzPinnedTest, FuzzTestResult } from "./Types";
import { FuzzConfigStore } from "./FuzzConfigStore";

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

    const results: FuzzTestResult[] = [];
    const fuzzResult = await FuzzerFactory(
      "./test_fixtures/Fuzzer.testfixtures.v3",
      "throws",
      {
        ...intOptions,
        maxTests: 2,
        fnTimeout: 2000,
        suiteTimeout: 10000,
      }
    ).test(pinned, {}, undefined, undefined, (r) => results.push(r));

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

  it("virgil messagepack decode with official seed outputs and validator", async () => {
    const seeds: FuzzPinnedTest[] = [
      {
        input: [
          {
            name: "src",
            offset: 0,
            value: [0xa8, 0x6e, 0x61, 0x6e, 0x6f, 0x66, 0x75, 0x7a, 0x7a],
            origin: { type: "user" },
          },
        ],
        output: [],
        expectedOutput: [
          {
            name: "0",
            offset: 0,
            value: "nanofuzz",
            origin: { type: "user" },
          },
        ],
        pinned: true,
      },
      {
        input: [
          {
            name: "src",
            offset: 0,
            value: [
              0xac, 0x68, 0x65, 0x6c, 0x6c, 0x6f, 0x20, 0x77, 0x6f, 0x72, 0x6c,
              0x64, 0x21,
            ],
            origin: { type: "user" },
          },
        ],
        output: [],
        expectedOutput: [
          {
            name: "0",
            offset: 0,
            value: "hello world!",
            origin: { type: "user" },
          },
        ],
        pinned: true,
      },
    ];

    const results: FuzzTestResult[] = [];
    const fuzzResult = await FuzzerFactory(
      "../../packages/msgpack/virgil/msgpack.v3",
      "decode",
      {
        ...intOptions,
        maxTests: 10,
        fnTimeout: 2000,
        useProperty: true,
        useHuman: true,
        suiteTimeout: 10000,
      }
    ).test(seeds, { gen: true }, undefined, undefined, (r) => results.push(r));

    expect(fuzzResult.stats.outcomes.total).toBeGreaterThan(0);
    expect(fuzzResult.stats.outcomes.oracles.heuristic.pass).toBeGreaterThan(0);
    expect(fuzzResult.stats.outcomes.oracles.property.pass).toEqual(
      fuzzResult.stats.outcomes.total
    );
    expect(results.length).toBeGreaterThanOrEqual(2);
    const outVals = results.map((r) => r.output[0]?.value);
    expect(outVals.includes("nanofuzz")).toBeTrue();
    expect(outVals.includes("hello world!")).toBeTrue();
    results.forEach((r) => {
      expect(r.passedValidators.length).toBe(1);
      expect(r.passedValidator).toBe("pass");
    });
  });

  it("virgil messagepack encode with official seed outputs and validator", async () => {
    const seeds: FuzzPinnedTest[] = [
      {
        input: [
          {
            name: "s",
            offset: 0,
            value: "nanofuzz",
            origin: { type: "user" },
          },
        ],
        output: [],
        expectedOutput: [
          {
            name: "0",
            offset: 0,
            value: new Uint8Array([
              0xa8, 0x6e, 0x61, 0x6e, 0x6f, 0x66, 0x75, 0x7a, 0x7a,
            ]),
            origin: { type: "user" },
          },
        ],
        pinned: true,
      },
      {
        input: [
          {
            name: "s",
            offset: 0,
            value: "hello world!",
            origin: { type: "user" },
          },
        ],
        output: [],
        expectedOutput: [
          {
            name: "0",
            offset: 0,
            value: new Uint8Array([
              0xac, 0x68, 0x65, 0x6c, 0x6c, 0x6f, 0x20, 0x77, 0x6f, 0x72, 0x6c,
              0x64, 0x21,
            ]),
            origin: { type: "user" },
          },
        ],
        pinned: true,
      },
    ];

    const results: FuzzTestResult[] = [];
    const fuzzResult = await FuzzerFactory(
      "../../packages/msgpack/virgil/msgpack.v3",
      "encode",
      {
        ...intOptions,
        maxTests: 10,
        fnTimeout: 2000,
        useProperty: true,
        useHuman: true,
        suiteTimeout: 10000,
      }
    ).test(seeds, { gen: true }, undefined, undefined, (r) => results.push(r));

    expect(fuzzResult.stats.outcomes.total).toBeGreaterThan(0);
    expect(fuzzResult.stats.outcomes.oracles.heuristic.pass).toEqual(
      fuzzResult.stats.outcomes.total
    );
    expect(fuzzResult.stats.outcomes.oracles.property.pass).toEqual(
      fuzzResult.stats.outcomes.total
    );
    expect(results.length).toBeGreaterThanOrEqual(2);
    results.forEach((r) => {
      expect(r.passedValidators.length).toBe(1);
      expect(r.passedValidator).toBe("pass");
    });
  });

  it("achieves code coverage across official MessagePack test suite", async () => {
    const testSet = FuzzConfigStore.loadForModule(
      path.resolve("./packages/msgpack/virgil/msgpack.v3")
    );
    const decodePinned = Object.values(testSet.functions["decode"]?.tests ?? {});
    const encodePinned = Object.values(testSet.functions["encode"]?.tests ?? {});

    const fuzzerDecode = FuzzerFactory(
      "../../packages/msgpack/virgil/msgpack.v3",
      "decode",
      {
        ...intOptions,
        maxTests: 100,
        fnTimeout: 2000,
        useProperty: true,
        useHuman: true,
        suiteTimeout: 15000,
      }
    );

    const fuzzerEncode = FuzzerFactory(
      "../../packages/msgpack/virgil/msgpack.v3",
      "encode",
      {
        ...intOptions,
        maxTests: 100,
        fnTimeout: 2000,
        useProperty: true,
        useHuman: true,
        suiteTimeout: 15000,
      }
    );

    const resDecode = await fuzzerDecode.test(decodePinned, { gen: true });
    const resEncode = await fuzzerEncode.test(encodePinned, { gen: true });

    expect(resDecode.stats.outcomes.total).toBeGreaterThanOrEqual(49);
    expect(resEncode.stats.outcomes.total).toBeGreaterThanOrEqual(36);

    const covFnDecode = resDecode.stats.measures.CodeCoverageMeasure;
    const covFnEncode = resEncode.stats.measures.CodeCoverageMeasure;
    expect(covFnDecode).toBeDefined();
    expect(covFnEncode).toBeDefined();

    if (covFnDecode && covFnEncode) {
      const covDataDecode = await covFnDecode();
      const covDataEncode = await covFnEncode();

      const fileDecode = covDataDecode.files[0];
      const fileEncode = covDataEncode.files[0];

      // Combine statement hits across both decode and encode campaigns
      const sm = fileDecode.fileMap.statementMap;
      let coreTotal = 0;
      let coreCovered = 0;
      for (const k of Object.keys(sm)) {
        const line = sm[k]?.start?.line ?? 0;
        const isHit = fileDecode.fileMap.s[k] > 0 || fileEncode.fileMap.s[k] > 0;
        if (line <= 540) {
          coreTotal++;
          if (isHit) coreCovered++;
        }
      }

      // Combine branch hits across both decode and encode campaigns
      let branchTotal = 0;
      let branchCovered = 0;
      for (const k of Object.keys(fileDecode.fileMap.b)) {
        const loc = fileDecode.fileMap.branchMap[k]?.locations?.[0];
        const line = loc?.start?.line ?? 0;
        if (line <= 540) {
          const dArms = fileDecode.fileMap.b[k] ?? [];
          const eArms = fileEncode.fileMap.b[k] ?? [];
          branchTotal += dArms.length;
          for (let i = 0; i < dArms.length; i++) {
            if ((dArms[i] ?? 0) > 0 || (eArms[i] ?? 0) > 0) {
              branchCovered++;
            }
          }
        }
      }

      const coreStmtRatio = coreCovered / coreTotal;
      const coreBranchRatio = branchCovered / branchTotal;

      expect(coreStmtRatio).toBeGreaterThan(0.8);
      expect(coreBranchRatio).toBeGreaterThan(0.85);
    }
  });
});
