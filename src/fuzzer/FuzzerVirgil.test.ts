import path from "node:path";
import { FuzzerFactory } from "./FuzzerFactory";
import { intOptions, initParser, forEachEngine } from "./FuzzerTestHelper";
import { FuzzPinnedTest, FuzzStopReason, FuzzTestResult } from "./Types";
import { FuzzConfigStore } from "./FuzzConfigStore";

describe("fuzzer: virgil targets", () => {
  const itIfNotWin32 = process.platform === "win32" ? xit : it;

  beforeAll(async () => {
    await initParser();
  });

  forEachEngine((engine) => {
    itIfNotWin32("virgil string input and property test", async () => {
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
        },
        { engine }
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

    itIfNotWin32("virgil panics and exceptions", async () => {
      const pinned: FuzzPinnedTest[] = [
        {
          input: [{ name: "n", offset: 0, value: 5, origin: { type: "user" } }],
          output: [],
          pinned: true,
        },
        {
          input: [
            { name: "n", offset: 0, value: 15, origin: { type: "user" } },
          ],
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
        },
        { engine }
      ).test(pinned, {}, undefined, undefined, (r) => results.push(r));

      expect(fuzzResult.stats.outcomes.total).toBe(2);
      expect(fuzzResult.stats.outcomes.exceptions).toBe(1);
    });

    itIfNotWin32("virgil timeouts", async () => {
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
        },
        { engine }
      ).test(pinned, {});

      expect(fuzzResult.stats.outcomes.total).toBe(2);
      expect(fuzzResult.stats.outcomes.timeouts).toBe(1);
    });

    itIfNotWin32("virgil with assume filtering", async () => {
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
        },
        { engine }
      ).test(pinned, {});

      expect(fuzzResult.stats.outcomes.total).toBe(1);
      expect(fuzzResult.stats.outcomes.exceptions).toBe(0);
    });

    itIfNotWin32(
      "virgil transformer input transformation and skips",
      async () => {
        const skips: FuzzTestResult[] = [];
        const passed: FuzzTestResult[] = [];
        const fuzzResult = await FuzzerFactory(
          "./test_fixtures/Fuzzer.testfixtures.v3",
          "transformed",
          {
            ...intOptions,
            maxTests: 25,
            fnTimeout: 2000,
            suiteTimeout: 10000,
            useTransformer: true,
          },
          { engine }
        ).test([], { gen: true }, undefined, undefined, (r) => {
          if (r.category === "skip") skips.push(r);
          if (r.category === "ok") passed.push(r);
        });

        expect(fuzzResult.stats.outcomes.total).toBeGreaterThan(0);
        expect(fuzzResult.stats.outcomes.categories.skip).toBeGreaterThan(0);
        expect(fuzzResult.stats.outcomes.categories.ok).toBeGreaterThan(0);

        expect(skips.length).toBeGreaterThan(0);
        skips.forEach((r) => {
          expect(r.skipped).toBeTrue();
        });

        expect(passed.length).toBeGreaterThan(0);
        passed.forEach((r) => {
          const transformedInput = Number(r.input[0].value);
          const actualOutput: unknown = r.output[0].value;
          expect(actualOutput).toBe(transformedInput + 1);

          if (transformedInput !== 0) {
            expect(r.input[0].origin.type).toBe("transformer");
            if (r.input[0].origin.type === "transformer") {
              expect(r.input[0].origin.transformer).toBe(
                "transformedTransformer"
              );
              expect(r.input[0].origin.basis.source.type).toBe("generator");
            }
          }
        });

        const covStats =
          await fuzzResult.stats.measures.CodeCoverageMeasure?.();
        expect(covStats).toBeDefined();
        if (covStats && covStats.files.length) {
          const fileStats = covStats.files[0];
          const coveredFnNames = Object.keys(fileStats.fileMap.f).map(
            (idx) => fileStats.fileMap.fnMap[idx]?.name
          );
          expect(coveredFnNames).toContain("transformed");
          expect(coveredFnNames).toContain("transformedTransformer");
        }
      }
    );

    itIfNotWin32(
      "injected inputs bypass Virgil input transformer",
      async () => {
        const injectedInput: FuzzPinnedTest = {
          input: [
            {
              name: "n",
              offset: 0,
              value: 5,
              origin: { type: "user" },
            },
          ],
          output: [],
          pinned: true,
        };

        const results: FuzzTestResult[] = [];
        await FuzzerFactory(
          "./test_fixtures/Fuzzer.testfixtures.v3",
          "transformed",
          {
            ...intOptions,
            maxTests: 0,
            suiteTimeout: 10000,
            useTransformer: true,
          },
          { engine }
        ).test([injectedInput], {}, undefined, undefined, (r) =>
          results.push(r)
        );

        expect(results.length).toBe(1);
        const injectedResult = results[0];

        // Verify injected input was NOT skipped by transformer
        expect(injectedResult.skipped).toBeFalse();

        // Verify input value was NOT transformed (remains 5)
        expect<unknown>(injectedResult.input[0].value).toBe(5);

        // Verify output is transformed(5) => 6
        expect<unknown>(injectedResult.output[0].value).toBe(6);

        // Verify origin was preserved as user input
        expect(injectedResult.input[0].origin.type).toBe("user");
      }
    );

    itIfNotWin32(
      "Virgil UserInputGenerator generation, origin tagging, and execution",
      async () => {
        const results: FuzzTestResult[] = [];
        const fuzzResult = await FuzzerFactory(
          "./test_fixtures/Fuzzer.testfixtures.v3",
          "userGen",
          {
            ...intOptions,
            maxTests: 20,
            fnTimeout: 2000,
            suiteTimeout: 10000,
            generators: {
              RandomInputGenerator: { enabled: false },
              MutationInputGenerator: { enabled: false },
              AiInputGenerator: { enabled: false },
              UserInputGenerator: { enabled: true },
            },
          },
          { engine }
        ).test([], { gen: true }, undefined, undefined, (r) => results.push(r));

        expect(fuzzResult.stats.outcomes.total).toBe(20);
        expect(fuzzResult.stats.outcomes.categories.ok).toBe(20);
        expect(fuzzResult.stopReason).toBe(FuzzStopReason.MAXTESTS);
        expect(fuzzResult.env.userGenerators.length).toBe(1);
        expect(results.length).toBe(20);

        results.forEach((r) => {
          expect(r.input[0].origin.type).toBe("generator");
          if (r.input[0].origin.type === "generator") {
            expect(r.input[0].origin.generator).toBe("UserInputGenerator");
          }
          expect<unknown>(r.input[1].value).toBe("custom");
          expect<unknown>(r.output[0].value).toBe("custom:");
        });

        const covStats =
          await fuzzResult.stats.measures.CodeCoverageMeasure?.();
        expect(covStats).toBeDefined();
        if (covStats && covStats.files.length) {
          const fileStats = covStats.files[0];
          const coveredFnNames = Object.keys(fileStats.fileMap.f).map(
            (idx) => fileStats.fileMap.fnMap[idx]?.name
          );
          expect(coveredFnNames).toContain("userGen");
          expect(
            coveredFnNames.some(
              (name) => name && name.includes("userGenGenerator")
            )
          ).toBeTrue();
        }
      }
    );

    itIfNotWin32(
      "Virgil UserInputGenerator with array of tuples and complex return types",
      async () => {
        const results: FuzzTestResult[] = [];
        const fuzzResult = await FuzzerFactory(
          "./test_fixtures/Fuzzer.testfixtures.v3",
          "complexGen",
          {
            ...intOptions,
            maxTests: 5,
            fnTimeout: 2000,
            suiteTimeout: 10000,
            generators: {
              RandomInputGenerator: { enabled: false },
              MutationInputGenerator: { enabled: false },
              AiInputGenerator: { enabled: false },
              UserInputGenerator: { enabled: true },
            },
          },
          { engine }
        ).test([], { gen: true }, undefined, undefined, (r) => results.push(r));

        expect(fuzzResult.stats.outcomes.total).toBe(5);
        expect(fuzzResult.stats.outcomes.categories.ok).toBe(5);
        expect(fuzzResult.env.userGenerators.length).toBe(1);
        expect(results.length).toBe(5);

        results.forEach((r) => {
          expect(r.input[0].origin.type).toBe("generator");
          if (r.input[0].origin.type === "generator") {
            expect(r.input[0].origin.generator).toBe("UserInputGenerator");
          }
          expect<unknown>(r.output[0].value).toBe(100);
        });
      }
    );

    itIfNotWin32(
      "virgil messagepack decode with official seed outputs and validator",
      async () => {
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
                  0xac, 0x68, 0x65, 0x6c, 0x6c, 0x6f, 0x20, 0x77, 0x6f, 0x72,
                  0x6c, 0x64, 0x21,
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
          },
          { engine }
        ).test(seeds, { gen: true }, undefined, undefined, (r) =>
          results.push(r)
        );

        expect(fuzzResult.stats.outcomes.total).toBeGreaterThan(0);
        expect(
          fuzzResult.stats.outcomes.oracles.heuristic.pass
        ).toBeGreaterThan(0);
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
      }
    );

    itIfNotWin32(
      "virgil messagepack encode with official seed outputs and validator",
      async () => {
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
                  0xac, 0x68, 0x65, 0x6c, 0x6c, 0x6f, 0x20, 0x77, 0x6f, 0x72,
                  0x6c, 0x64, 0x21,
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
          },
          { engine }
        ).test(seeds, { gen: true }, undefined, undefined, (r) =>
          results.push(r)
        );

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
      }
    );

    itIfNotWin32(
      "achieves code coverage across official MessagePack test suite",
      async () => {
        const testSet = FuzzConfigStore.loadForModule(
          path.resolve("./packages/msgpack/virgil/msgpack.v3")
        );
        const decodePinned = Object.values(
          testSet.functions["decode"]?.tests ?? {}
        );
        const encodePinned = Object.values(
          testSet.functions["encode"]?.tests ?? {}
        );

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
          },
          { engine }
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
          },
          { engine }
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
            const isHit =
              fileDecode.fileMap.s[k] > 0 || fileEncode.fileMap.s[k] > 0;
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
      }
    );
  });
});
