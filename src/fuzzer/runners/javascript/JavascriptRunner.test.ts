import { JavascriptRunner } from "./JavascriptRunner";
import { CoverageHitsMap } from "../Types";
import {
  FuzzEnv,
  FuzzGeneratorStatsBase,
  FuzzStopReason,
  FuzzTestResult,
  FuzzTestResults,
} from "../../Types";
import { ArgDef } from "../../analysis/ArgDef";
import * as ProgramFactory from "../../analysis/ProgramFactory";
import * as Parser from "../../adapters/ParserAdapter";
import * as Config from "../../../Config";
import {
  CoverageMeasure,
  isCoverageHits,
  isCoverageHitsMap,
} from "../../measures/CoverageMeasure";
import * as ts from "typescript";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { serialize } from "node:v8";
import { NodeHost } from "./NodeHost";
import { getDefaultFuzzExecutionOptions } from "../../FuzzerFactory";

describe("fuzzer/runners/JavascriptRunner", () => {
  beforeAll(async () => {
    await Parser.init();
  });

  afterEach(() => {
    Config.override("nanofuzz.fuzzer.coverageScope", "project static");
  });

  it("subprocess run and return result", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nanofuzz-jsrunner-"));
    const jsPath = path.join(tmpDir, "testModule.js");
    const jsCode = `
function add(a, b) {
  return a + b;
}
module.exports = { add };
`;
    fs.writeFileSync(jsPath, jsCode);

    try {
      const runner = new JavascriptRunner(jsPath, "add");
      await runner.onRunStart();

      const res = await runner.run([3, 4], 2000);
      await runner.onRunEnd();

      expect(res.results[0].tag).toBe("value");
      if (res.results[0].tag === "value") {
        expect(res.results[0].value).toBe(7);
      }
    } finally {
      try {
        fs.rmSync(tmpDir, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 100,
        });
      } catch {
        // ignore
      }
    }
  });

  it("Uint8Array, Set, and Map arguments", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nanofuzz-jsrunner-"));
    const jsPath = path.join(tmpDir, "typesModule.js");
    const jsCode = `
function processTypes(bytes, mySet, myMap) {
  if (!(bytes instanceof Uint8Array)) throw new Error("bytes must be Uint8Array");
  if (!(mySet instanceof Set)) throw new Error("mySet must be Set");
  if (!(myMap instanceof Map)) throw new Error("myMap must be Map");
  return {
    bytesLength: bytes.length,
    setSize: mySet.size,
    mapVal: myMap.get("key"),
  };
}
module.exports = { processTypes };
`;
    fs.writeFileSync(jsPath, jsCode);

    try {
      const srcCode = `
export function processTypes(bytes: Uint8Array, mySet: Set<string>, myMap: Map<string, number>) {
}
`;
      const program = ProgramFactory.fromSource(
        () => srcCode,
        "typescript",
        jsPath
      );
      const fnDef = program.functionsExported["processTypes"];
      const env: FuzzEnv = {
        function: fnDef,
        options: {
          argDefaults: ArgDef.getDefaultOptions(),
          maxTests: 100,
          maxDupeInputs: 100,
          maxFailures: 0,
          fnTimeout: 100,
          suiteTimeout: 0,
          useImplicit: true,
          useHuman: false,
          useProperty: false,
          useTransformer: false,
          measures: {
            CoverageMeasure: { enabled: true, weight: 1 },
            FailedTestMeasure: { enabled: true, weight: 1 },
          },
          generators: {
            RandomInputGenerator: { enabled: true },
            MutationInputGenerator: { enabled: true },
            AiInputGenerator: { enabled: false },
            UserInputGenerator: { enabled: false },
          },
        },
        executionOptions: getDefaultFuzzExecutionOptions(),
        validators: [],
        transformers: [],
        userGenerators: [],
      };

      const runner = new JavascriptRunner(jsPath, "processTypes", env);
      await runner.onRunStart();

      const bytes = new Uint8Array([1, 2, 3]);
      const mySet = new Set(["a", "b"]);
      const myMap = new Map([["key", 42]]);

      const res = await runner.run([bytes, mySet, myMap], 2000);
      await runner.onRunEnd();

      expect(res.results[0].tag).toBe("value");
      if (res.results[0].tag === "value") {
        expect(res.results[0].value).toEqual({
          bytesLength: 3,
          setSize: 2,
          mapVal: 42,
        });
      }
    } finally {
      try {
        fs.rmSync(tmpDir, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 100,
        });
      } catch {
        // ignore
      }
    }
  });

  it("executes functions taking a PRNG callable with and without seed", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nanofuzz-jsrunner-"));
    const realJsPath = fs.realpathSync(tmpDir);
    const jsPath = path.join(realJsPath, "prngModule.js");
    const jsCode = `
function sample(prng) {
  return prng();
}
module.exports = { sample };
`;
    const measure = new CoverageMeasure();
    const instJsCode = measure.onAfterCompile(jsCode, jsPath);
    fs.writeFileSync(jsPath, instJsCode);

    try {
      const runner = new JavascriptRunner(jsPath, "sample");
      await runner.onRunStart();

      // Invocation with a seeded PRNG payload succeeds deterministically
      const res1 = await runner.run(
        [{ __nanofuzz_type: "prng", seed: "fixed_seed_abc" }],
        2000
      );
      expect(res1.results[0].tag).toBe("value");
      if (res1.results[0].tag === "value") {
        expect(typeof res1.results[0].value).toBe("number");
        if (typeof res1.results[0].value === "number") {
          expect(res1.results[0].value).toBeGreaterThanOrEqual(0);
          expect(res1.results[0].value).toBeLessThan(1);
        }
      }

      const res2 = await runner.run(
        [{ __nanofuzz_type: "prng", seed: "fixed_seed_abc" }],
        2000
      );
      expect(res2.results[0].tag).toBe("value");
      if (res2.results[0].tag === "value" && res1.results[0].tag === "value") {
        expect(res2.results[0].value).toBe(res1.results[0].value);
      }

      // Invocation without a seed runs unseeded / pure random and succeeds
      const unseededRes = await runner.run([{ __nanofuzz_type: "prng" }], 2000);
      expect(unseededRes.results[0].tag).toBe("value");
      if (unseededRes.results[0].tag === "value") {
        expect(typeof unseededRes.results[0].value).toBe("number");
        if (typeof unseededRes.results[0].value === "number") {
          expect(unseededRes.results[0].value).toBeGreaterThanOrEqual(0);
          expect(unseededRes.results[0].value).toBeLessThan(1);
        }
      }

      // Invocation with repetitions requests multiple values in a single response
      const batchRes = await runner.run(
        [{ __nanofuzz_type: "prng", seed: "fixed_seed_abc" }],
        2000,
        [],
        {},
        4
      );
      expect(batchRes.results.length).toBe(4);
      expect(batchRes.results[0].tag).toBe("value");
      if (batchRes.results[0].tag === "value") {
        expect(typeof batchRes.results[0].value).toBe("number");
      }
      // Each individual result item must have its own isolated, non-empty coverageData,
      // asserting the EXACT hit count for single-execution per repetition (s['0'] === 1, not accumulating).
      expect(batchRes.results.length).toBe(4);
      for (let i = 0; i < batchRes.results.length; i++) {
        const itemCov = batchRes.results[i].coverageData;
        expect(isCoverageHits(itemCov)).toBeTrue();
        if (isCoverageHits(itemCov)) {
          const fileCov = Object.values(itemCov)[0];
          expect(fileCov.s["0"]).toBe(1);
          expect(fileCov.s["1"]).toBe(0);
          expect(fileCov.f["0"]).toBe(1);
        }
      }

      await runner.onRunEnd();
    } finally {
      try {
        fs.rmSync(tmpDir, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 100,
        });
      } catch {
        // ignore
      }
    }
  });

  it("handles validator assert throws, tuple returns, and v0.3 boolean returns", async () => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "nanofuzz-jsrunner-validators-")
    );
    const jsPath = path.join(tmpDir, "validatorModule.js");
    fs.writeFileSync(
      jsPath,
      `const assert = require("node:assert");

function target(x) {
  return x * 2;
}

function assertVal(r) {
  assert(r.out > 10, "out must be greater than 10");
  return "pass";
}

function tupleFailVal(r) {
  if (r.out <= 10) {
    return ["fail", "explicit tuple failure"];
  }
  return "pass";
}

function boolVal(r) {
  return r.out > 10;
}

module.exports = { target, assertVal, tupleFailVal, boolVal };
`
    );

    try {
      const runner = new JavascriptRunner(jsPath, "target");
      await runner.onRunStart();

      // Case 1: x = 2 -> out = 4 <= 10. assertVal throws AssertionError, tupleFailVal returns ["fail", ...], boolVal returns false
      const resFail = await runner.run([2], 2000, [
        "assertVal",
        "tupleFailVal",
        "boolVal",
      ]);
      expect(resFail.results[0].tag).toBe("value");
      const vFail = resFail.results[0].validators;
      expect(vFail).toBeDefined();
      expect(vFail!["assertVal"]).toEqual({
        tag: "value",
        value: ["fail", "out must be greater than 10"],
      });
      expect(vFail!["tupleFailVal"]).toEqual({
        tag: "value",
        value: ["fail", "explicit tuple failure"],
      });
      expect(vFail!["boolVal"]).toEqual({
        tag: "value",
        value: ["fail"],
      });

      // Case 2: x = 10 -> out = 20 > 10. All pass
      const resPass = await runner.run([10], 2000, [
        "assertVal",
        "tupleFailVal",
        "boolVal",
      ]);
      const vPass = resPass.results[0].validators;
      expect(vPass).toBeDefined();
      expect(vPass!["assertVal"]).toEqual({
        tag: "value",
        value: ["pass"],
      });
      expect(vPass!["tupleFailVal"]).toEqual({
        tag: "value",
        value: ["pass"],
      });
      expect(vPass!["boolVal"]).toEqual({
        tag: "value",
        value: ["pass"],
      });

      // Batch run with repetitions > 1 and validators passing
      const batchRes = await runner.run(
        [10],
        2000,
        ["assertVal", "boolVal"],
        {},
        3
      );
      expect(batchRes.results.length).toBe(3);
      for (let i = 0; i < batchRes.results.length; i++) {
        expect(batchRes.results[i].validators).toBeDefined();
        expect(batchRes.results[i].validators!["assertVal"]).toEqual({
          tag: "value",
          value: ["pass"],
        });
        expect(batchRes.results[i].validators!["boolVal"]).toEqual({
          tag: "value",
          value: ["pass"],
        });
      }

      // Batch run with repetitions > 1 and validators FAILING (assertion error & tuple failure)
      const batchFailRes = await runner.run(
        [2],
        2000,
        ["assertVal", "tupleFailVal", "boolVal"],
        {},
        3
      );
      expect(batchFailRes.results.length).toBe(3);
      for (let i = 0; i < batchFailRes.results.length; i++) {
        expect(batchFailRes.results[i].validators).toBeDefined();
        expect(batchFailRes.results[i].validators!["assertVal"]).toEqual({
          tag: "value",
          value: ["fail", "out must be greater than 10"],
        });
        expect(batchFailRes.results[i].validators!["tupleFailVal"]).toEqual({
          tag: "value",
          value: ["fail", "explicit tuple failure"],
        });
        expect(batchFailRes.results[i].validators!["boolVal"]).toEqual({
          tag: "value",
          value: ["fail"],
        });
      }

      // Batch run with varying output per repetition: call 1 returns 20 (pass), call 2 returns 5 (fail)
      const jsVaryingPath = path.join(tmpDir, "varyingModule.js");
      fs.writeFileSync(
        jsVaryingPath,
        `let counter = 0;
function nextVal() {
  counter++;
  return counter === 1 ? 20 : 5;
}
function isGreaterThanTen(r) {
  return r.out > 10;
}
module.exports = { nextVal, isGreaterThanTen };
`
      );
      const varyingRunner = new JavascriptRunner(jsVaryingPath, "nextVal");
      await varyingRunner.onRunStart();
      const batchVaryingRes = await varyingRunner.run(
        [],
        2000,
        ["isGreaterThanTen"],
        {},
        2
      );
      expect(batchVaryingRes.results.length).toBe(2);
      expect(
        batchVaryingRes.results[0].validators?.["isGreaterThanTen"]
      ).toEqual({
        tag: "value",
        value: ["pass"],
      });
      expect(
        batchVaryingRes.results[1].validators?.["isGreaterThanTen"]
      ).toEqual({
        tag: "value",
        value: ["fail"],
      });
      await varyingRunner.onRunEnd();

      await runner.onRunEnd();
    } finally {
      try {
        fs.rmSync(tmpDir, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 100,
        });
      } catch {
        // ignore
      }
    }
  });

  it("handles validators validating PUT exceptions and structured exceptionDetails", async () => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "nanofuzz-jsrunner-val-exn-")
    );
    const jsPath = path.join(tmpDir, "validatorExnModule.js");
    fs.writeFileSync(
      jsPath,
      `function throwsOnNegative(x) {
  if (x < 0) {
    throw new TypeError("negative value rejected");
  }
  return x * 2;
}

function exnValidator(r) {
  if (r.exception) {
    if (
      r.exceptionDetails &&
      r.exceptionDetails.name === "TypeError" &&
      r.exceptionDetails.message.includes("negative value rejected")
    ) {
      return "pass";
    }
    return ["fail", "unexpected exception details"];
  }
  return r.out >= 0 ? "pass" : "fail";
}

function stringFailValidator(r) {
  return "fail";
}

function stringUnknownValidator(r) {
  return "unknown";
}

module.exports = {
  throwsOnNegative,
  exnValidator,
  stringFailValidator,
  stringUnknownValidator,
};
`
    );

    try {
      const runner = new JavascriptRunner(jsPath, "throwsOnNegative");
      await runner.onRunStart();

      // Case 1: Target throws exception on x = -5
      const resExn = await runner.run([-5], 2000, [
        "exnValidator",
        "stringFailValidator",
        "stringUnknownValidator",
      ]);
      expect(resExn.results[0].tag).toBe("error");
      const vExn = resExn.results[0].validators;
      expect(vExn).toBeDefined();
      expect(vExn!["exnValidator"]).toEqual({
        tag: "value",
        value: ["pass"],
      });
      expect(vExn!["stringFailValidator"]).toEqual({
        tag: "value",
        value: ["fail"],
      });
      expect(vExn!["stringUnknownValidator"]).toEqual({
        tag: "value",
        value: ["unknown"],
      });

      // Case 2: Target succeeds on x = 5
      const resOk = await runner.run([5], 2000, ["exnValidator"]);
      expect(resOk.results[0].tag).toBe("value");
      const vOk = resOk.results[0].validators;
      expect(vOk).toBeDefined();
      expect(vOk!["exnValidator"]).toEqual({
        tag: "value",
        value: ["pass"],
      });

      await runner.onRunEnd();
    } finally {
      try {
        fs.rmSync(tmpDir, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 100,
        });
      } catch {
        // ignore
      }
    }
  });

  it("executes JavaScript property validators when the PUT times out", async () => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "nanofuzz-jsrunner-put-timeout-")
    );
    const jsPath = path.join(tmpDir, "putTimeoutModule.js");
    fs.writeFileSync(
      jsPath,
      `function hanging(x) {
  while (true) {}
}

function timeoutValidator(r) {
  return r.timeout ? "pass" : "fail";
}

module.exports = { hanging, timeoutValidator };
`
    );

    try {
      const runner = new JavascriptRunner(jsPath, "hanging");
      await runner.onRunStart();

      const res = await runner.run([1], 100, ["timeoutValidator"]);
      expect(res.results[0].tag).toBe("timeout");
      expect(res.results[0].validators).toBeDefined();
      expect(res.results[0].validators!["timeoutValidator"]).toEqual({
        tag: "value",
        value: ["pass"],
      });

      await runner.onRunEnd();
    } finally {
      try {
        fs.rmSync(tmpDir, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 100,
        });
      } catch {
        // ignore
      }
    }
  });

  it("handles validator that throws an unhandled error or times out", async () => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "nanofuzz-jsrunner-val-err-")
    );
    const jsPath = path.join(tmpDir, "validatorErrModule.js");
    fs.writeFileSync(
      jsPath,
      `function target(x) {
  return x + 1;
}

function buggyValidator(r) {
  throw new Error("validator internal bug");
}

function hangingValidator(r) {
  while (true) {}
}

module.exports = { target, buggyValidator, hangingValidator };
`
    );

    try {
      const runner = new JavascriptRunner(jsPath, "target");
      await runner.onRunStart();

      // Buggy validator throws unhandled Error
      const resErr = await runner.run([1], 2000, ["buggyValidator"]);
      expect(resErr.results[0].tag).toBe("value");
      const vErr = resErr.results[0].validators;
      expect(vErr).toBeDefined();
      expect(vErr!["buggyValidator"].tag).toBe("error");
      if (vErr!["buggyValidator"].tag === "error") {
        expect(vErr!["buggyValidator"].message).toContain(
          "validator internal bug"
        );
      }

      // Hanging validator should time out
      const resTimeout = await runner.run([1], 200, ["hangingValidator"]);
      expect(resTimeout.results[0].tag).toBe("value");
      const vTimeout = resTimeout.results[0].validators;
      expect(vTimeout).toBeDefined();
      expect(vTimeout!["hangingValidator"]).toEqual({ tag: "timeout" });

      await runner.onRunEnd();
    } finally {
      try {
        fs.rmSync(tmpDir, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 100,
        });
      } catch {
        // ignore
      }
    }
  });

  it("error when host returns empty or undefined or mismatched results", async () => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "nanofuzz-jsrunner-contract-")
    );
    const jsPath = path.join(tmpDir, "contractModule.js");
    fs.writeFileSync(
      jsPath,
      `function f(x) { return x; } module.exports = { f };`
    );

    try {
      const runner = new InspectableJavascriptRunner(jsPath, "f");
      await runner.onRunStart();

      // host returns results: [] (0 results when 1 was expected)
      const host1 = await runner.getHostForTesting();
      spyOn(host1, "getResponseBuffer").and.returnValue(
        Promise.resolve(serialize({ seq: 0, results: [] }))
      );
      const resEmpty = await runner.run([1], 2000);
      expect(resEmpty.results.length).toBe(1);
      expect(resEmpty.results[0].tag).toBe("error");
      if (resEmpty.results[0].tag === "error") {
        expect(resEmpty.results[0].message).toContain(
          'Runner "f" returned 0 results, expected 1'
        );
      }

      // host returns results === undefined
      const host2 = await runner.getHostForTesting();
      spyOn(host2, "getResponseBuffer").and.returnValue(
        Promise.resolve(serialize({ seq: 1 }))
      );
      const resUndefined = await runner.run([1], 2000);
      expect(resUndefined.results.length).toBe(1);
      expect(resUndefined.results[0].tag).toBe("error");
      if (resUndefined.results[0].tag === "error") {
        expect(resUndefined.results[0].message).toContain(
          'Runner "f" returned 0 results, expected 1'
        );
      }

      // host returns mismatched repetition count (requested 4, returned 2)
      const host3 = await runner.getHostForTesting();
      spyOn(host3, "getResponseBuffer").and.returnValue(
        Promise.resolve(
          serialize({
            seq: 2,
            results: [
              { tag: "value", value: 1 },
              { tag: "value", value: 2 },
            ],
          })
        )
      );
      const resMismatched = await runner.run([1], 2000, [], {}, 4);
      expect(resMismatched.results.length).toBe(1);
      expect(resMismatched.results[0].tag).toBe("error");
      if (resMismatched.results[0].tag === "error") {
        expect(resMismatched.results[0].message).toContain(
          'Runner "f" returned 2 results, expected 4'
        );
      }

      const host4 = await runner.getHostForTesting();
      const hostTimeout = new Error("host response timed out");
      hostTimeout.name = "PutTimeout";
      spyOn(host4, "getResponseBuffer").and.returnValue(
        Promise.reject(hostTimeout)
      );
      const resHostTimeout = await runner.run([1], 2000, [], {}, 4);
      expect(resHostTimeout.results).toEqual([{ tag: "timeout" }]);

      await runner.onRunEnd();
    } finally {
      try {
        fs.rmSync(tmpDir, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 100,
        });
      } catch {
        // ignore
      }
    }
  });

  it("processes bigint arguments and returns bigint values of various sizes", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nanofuzz-jsrunner-"));
    const jsPath = path.join(tmpDir, "bigintModule.js");
    const jsCode = `
function processBigInts(a, b, c, d) {
  if (typeof a !== "bigint") throw new Error("a must be bigint");
  if (typeof b !== "bigint") throw new Error("b must be bigint");
  if (typeof c !== "bigint") throw new Error("c must be bigint");
  if (typeof d !== "bigint") throw new Error("d must be bigint");
  return {
    sum64: a + 1n,
    scaled128: b * 2n,
    shifted256: c + (1n << 200n),
    negLarge: d - 1000n,
    directArray: [a, b, c, d],
  };
}
module.exports = { processBigInts };
`;
    fs.writeFileSync(jsPath, jsCode);

    try {
      const srcCode = `
export function processBigInts(a: bigint, b: bigint, c: bigint, d: bigint) {
}
`;
      const program = ProgramFactory.fromSource(
        () => srcCode,
        "typescript",
        jsPath
      );
      const fnDef = program.functionsExported["processBigInts"];
      const env: FuzzEnv = {
        function: fnDef,
        options: {
          argDefaults: ArgDef.getDefaultOptions(),
          maxTests: 100,
          maxDupeInputs: 100,
          maxFailures: 0,
          fnTimeout: 100,
          suiteTimeout: 0,
          useImplicit: true,
          useHuman: false,
          useProperty: false,
          useTransformer: false,
          measures: {
            CoverageMeasure: { enabled: true, weight: 1 },
            FailedTestMeasure: { enabled: true, weight: 1 },
          },
          generators: {
            RandomInputGenerator: { enabled: true },
            MutationInputGenerator: { enabled: true },
            AiInputGenerator: { enabled: false },
            UserInputGenerator: { enabled: false },
          },
        },
        executionOptions: getDefaultFuzzExecutionOptions(),
        validators: [],
        transformers: [],
        userGenerators: [],
      };

      const runner = new JavascriptRunner(jsPath, "processBigInts", env);
      await runner.onRunStart();

      const b64 = 0x123456789abcdef0n;
      const b128 = 0x123456789abcdef0123456789abcdef0n;
      const b256 = 1n << 250n;
      const bNeg = -1000000000000000000000000000000000000n;

      const res = await runner.run([b64, b128, b256, bNeg], 2000);
      await runner.onRunEnd();

      expect(res.results[0].tag).toBe("value");
      if (res.results[0].tag === "value") {
        expect(res.results[0].value).toEqual({
          sum64: b64 + 1n,
          scaled128: b128 * 2n,
          shifted256: b256 + (1n << 200n),
          negLarge: bNeg - 1000n,
          directArray: [b64, b128, b256, bNeg],
        });
      }
    } finally {
      try {
        fs.rmSync(tmpDir, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 100,
        });
      } catch {
        // ignore
      }
    }
  });

  it("subprocess timeouts and errors", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nanofuzz-jsrunner-"));
    const jsPath = path.join(tmpDir, "errorModule.js");
    const jsCode = `
function throwErr() {
  throw new Error("test error");
}
function infiniteLoop() {
  while (true) {}
}
module.exports = { throwErr, infiniteLoop };
`;
    fs.writeFileSync(jsPath, jsCode);

    try {
      const errRunner = new JavascriptRunner(jsPath, "throwErr");
      await errRunner.onRunStart();
      const errRes = await errRunner.run([], 2000);
      await errRunner.onRunEnd();

      expect(errRes.results[0].tag).toBe("error");
      if (errRes.results[0].tag === "error") {
        expect(errRes.results[0].message).toContain("test error");
      }

      const loopRunner = new JavascriptRunner(jsPath, "infiniteLoop");
      await loopRunner.onRunStart();
      const loopRes = await loopRunner.run([], 100);
      await loopRunner.onRunEnd();

      expect(loopRes.results[0].tag).toBe("timeout");
    } finally {
      try {
        fs.rmSync(tmpDir, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 100,
        });
      } catch {
        // ignore
      }
    }
  });

  it("fails immediately on startup if target function cannot be found", async () => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "nanofuzz-js-missing-fn-")
    );
    const jsPath = path.join(tmpDir, "sample.js");
    const jsCode = `
function existing() {
  return 1;
}
module.exports = { existing };
`;
    fs.writeFileSync(jsPath, jsCode);

    try {
      const runner = new JavascriptRunner(jsPath, "nonExistentFn");
      await expectAsync(runner.onRunStart()).toBeRejectedWithError(
        /Could not find function 'nonExistentFn'/
      );
      runner.killHost();
    } finally {
      try {
        fs.rmSync(tmpDir, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 100,
        });
      } catch {
        // ignore
      }
    }
  });

  it("fails immediately on startup if module import/require fails", async () => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "nanofuzz-js-broken-require-")
    );
    const jsPath = path.join(tmpDir, "broken.js");
    const jsCode = `
require("non_existent_module_987654321");
function fn() {
  return 1;
}
module.exports = { fn };
`;
    fs.writeFileSync(jsPath, jsCode);

    try {
      const runner = new JavascriptRunner(jsPath, "fn");
      await expectAsync(runner.onRunStart()).toBeRejectedWithError(
        /Cannot find module 'non_existent_module_987654321'/
      );
      runner.killHost();
    } finally {
      try {
        fs.rmSync(tmpDir, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 100,
        });
      } catch {
        // ignore
      }
    }
  });

  it("subprocess crash recovery", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nanofuzz-jsrunner-"));
    const jsPath = path.join(tmpDir, "crashModule.js");
    const jsCode = `
function crash() {
  process.exit(1);
}
function ok() {
  return "recovered";
}
module.exports = { crash, ok };
`;
    fs.writeFileSync(jsPath, jsCode);

    try {
      const runner = new JavascriptRunner(jsPath, "crash");
      await runner.onRunStart();

      // First run crashes the process
      const crashRes = await runner.run([], 2000);
      expect(crashRes.results[0].tag).toBe("error");
      if (crashRes.results[0].tag === "error") {
        expect(crashRes.results[0].message).toContain(
          "Host exited unexpectedly"
        );
      }

      // Next run should automatically spawn a new host and succeed
      const recoveredRunner = new JavascriptRunner(jsPath, "ok");
      const okRes = await recoveredRunner.run([], 2000);
      expect(okRes.results[0].tag).toBe("value");
      if (okRes.results[0].tag === "value") {
        expect(okRes.results[0].value).toBe("recovered");
      }

      await recoveredRunner.onRunEnd();
    } finally {
      try {
        fs.rmSync(tmpDir, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 100,
        });
      } catch {
        // ignore
      }
    }
  });

  (process.platform === "win32" ? xit : it)(
    "kills JavascriptRunnerHost when memory usage exceeds configured limit",
    async () => {
      const tmpDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "nanofuzz-jsrunner-ram-")
      );
      const jsPath = path.join(tmpDir, "leakModule.js");
      const jsCode = `
const leaked = [];
function leakMemory() {
  while (true) {
    leaked.push(Buffer.alloc(10 * 1024 * 1024, 1));
  }
}
function normalFn(x) {
  return x * 2;
}
module.exports = { leakMemory, normalFn };
`;
      fs.writeFileSync(jsPath, jsCode);

      const prevMaxMem = Config.get("nanofuzz.fuzzer.maxRunnerMemory", 8192);
      Config.override("nanofuzz.fuzzer.maxRunnerMemory", 150);

      try {
        // Memory limit configured via Config.override above (150 MB)
        const runner = new JavascriptRunner(jsPath, "leakMemory");
        await runner.onRunStart();

        const res = await runner.run([], 15000);
        expect(res.results[0].tag).toBe("error");
        if (res.results[0].tag === "error") {
          expect(res.results[0].name).toBe("HostMemoryExceededError");
          expect(res.results[0].message).toContain("exceeded RAM limit");
        }

        await runner.onRunEnd();
        Config.override("nanofuzz.fuzzer.maxRunnerMemory", prevMaxMem);

        // Subsequent run with normal runner and fresh host succeeds
        const normalRunner = new JavascriptRunner(jsPath, "normalFn");
        await normalRunner.onRunStart();
        const normalRes = await normalRunner.run([21], 5000);
        expect(normalRes.results[0].tag).toBe("value");
        if (normalRes.results[0].tag === "value") {
          expect(normalRes.results[0].value).toBe(42);
        }
        await normalRunner.onRunEnd();
      } finally {
        Config.override("nanofuzz.fuzzer.maxRunnerMemory", prevMaxMem);
        try {
          fs.rmSync(tmpDir, {
            recursive: true,
            force: true,
            maxRetries: 10,
            retryDelay: 100,
          });
        } catch {
          // ignore
        }
      }
    }
  );

  it("timeout coverage data is retained", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nanofuzz-jsrunner-"));
    const jsPath = path.join(tmpDir, "timeoutModule.js");
    const jsCode = `
function loopTimeout(n) {
  let a = 1;
  while (true) {
    /* infinite loop */
  }
}
module.exports = { loopTimeout };
`;
    fs.writeFileSync(jsPath, jsCode);

    try {
      const runner = new JavascriptRunner(jsPath, "loopTimeout");
      await runner.onRunStart();

      const timeoutRes = await runner.run([5], 100);
      expect(timeoutRes.results[0].tag).toBe("timeout");
      expect(timeoutRes.results[0].coverageData).toBeDefined();

      await runner.onRunEnd();
    } finally {
      try {
        fs.rmSync(tmpDir, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 100,
        });
      } catch {
        // ignore
      }
    }
  });

  it("heartbeat: keep long-running startups alive", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nanofuzz-jsrunner-"));
    const jsPath = path.join(tmpDir, "slowModule.js");
    const jsCode = `
const start = Date.now();
while (Date.now() - start < 1500) {} // busy wait 1.5s during require()

function slowAdd(a, b) {
  return a + b;
}
module.exports = { slowAdd };
`;
    fs.writeFileSync(jsPath, jsCode);
    const hostStartupTimeout = Config.get(
      "nanofuzz.fuzzer.hostStartupTimeout",
      20000
    );

    try {
      // Set hostStartupTimeout to 500ms. Without heartbeats (sent every 250ms),
      // a 1.5s require() would time out at t=500ms. Heartbeats reset the 500ms clock,
      // allowing the 1.5s import to succeed cleanly.
      Config.override("nanofuzz.fuzzer.hostStartupTimeout", 1000);

      const runner = new JavascriptRunner(jsPath, "slowAdd");
      const start = performance.now();
      await runner.onRunStart();
      const elapsed = performance.now() - start;
      expect(elapsed).toBeGreaterThanOrEqual(1400);

      const res = await runner.run([3, 4], 2000);
      await runner.onRunEnd();

      expect(res.results[0].tag).toBe("value");
      if (res.results[0].tag === "value") {
        expect(res.results[0].value).toBe(7);
      }
    } finally {
      Config.override("nanofuzz.fuzzer.hostStartupTimeout", hostStartupTimeout);
      try {
        fs.rmSync(tmpDir, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 100,
        });
      } catch {
        // ignore
      }
    }
  }, 10000);

  it("static coverage: static maps", async () => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "nanofuzz-static-js-")
    );
    const jsPath = path.join(tmpDir, "staticModule.js");
    const rawJsCode = `
function absVal(x) {
  if (x >= 0) {
    return x;
  } else {
    return -x;
  }
}
function deadCode() {
  return 999;
}
module.exports = { absVal, deadCode };
`;
    fs.writeFileSync(jsPath, rawJsCode);
    const measure = new CoverageMeasure();
    const instJsCode = measure.onAfterCompile(rawJsCode, jsPath);
    fs.writeFileSync(jsPath, instJsCode);

    try {
      const runner = new JavascriptRunner(jsPath, "absVal");
      await runner.onRunStart();

      // 1. Check runner.coverageInfo immediately after onRunStart before running any test inputs.
      // Expect initialCoverage sent on host connect to contain statementMap, fnMap, and branchMap.
      const initialCov = runner.coverageInfo;
      expect(isCoverageHitsMap(initialCov)).toBeTrue();
      if (isCoverageHitsMap(initialCov)) {
        const fileCov = initialCov[Object.keys(initialCov)[0]];
        expect(fileCov).toBeDefined();
        expect(fileCov?.statementMap).toBeDefined();
        expect(Object.keys(fileCov?.statementMap ?? {}).length).toBeGreaterThan(
          0
        );
        expect(fileCov?.fnMap).toBeDefined();
        expect(Object.keys(fileCov?.fnMap ?? {}).length).toBeGreaterThanOrEqual(
          2
        );
        expect(fileCov?.branchMap).toBeDefined();
      }

      // 2. Execute a test run and check runner.coverageInfo afterwards.
      // Expect runner.coverageInfo to STILL retain statementMap, fnMap, and branchMap,
      // not just stripped hit counters {s, f, b}.
      const res = await runner.run([5], 2000);
      expect(res.results[0].tag).toBe("value");

      const runCov = runner.coverageInfo;
      expect(isCoverageHitsMap(runCov)).toBeTrue();
      if (isCoverageHitsMap(runCov)) {
        const runFileCov = runCov[Object.keys(runCov)[0]];
        expect(runFileCov).toBeDefined();
        expect(runFileCov?.statementMap).toBeDefined();
        expect(
          Object.keys(runFileCov?.statementMap ?? {}).length
        ).toBeGreaterThan(0);
        expect(runFileCov?.fnMap).toBeDefined();
        expect(
          Object.keys(runFileCov?.fnMap ?? {}).length
        ).toBeGreaterThanOrEqual(2);
      }

      await runner.onRunEnd();
    } finally {
      try {
        fs.rmSync(tmpDir, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 100,
        });
      } catch {
        // ignore
      }
    }
  });

  it("static and dynamic coverage for top-level snippet", async () => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "nanofuzz-usersnippet-js-")
    );
    const tsPath = path.join(tmpDir, "userSnippet.ts");
    const jsPath = path.join(tmpDir, "userSnippet.js");
    const tsCode = `let z = 1;
z++;
let q = z;
z = q;

export function x(
  obj: {
    a?: 1;
    b?: 1;
  }[]
): number {
  return 1;
}
`;
    fs.writeFileSync(tsPath, tsCode);
    const out = ts.transpileModule(tsCode, {
      fileName: tsPath,
      compilerOptions: {
        sourceMap: true,
        inlineSources: true,
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2020,
      },
    });
    fs.writeFileSync(jsPath, out.outputText);
    fs.writeFileSync(jsPath + ".map", out.sourceMapText!);
    const realJsPath = fs.realpathSync(jsPath);

    const measure = new CoverageMeasure();
    const instJsCode = measure.onAfterCompile(out.outputText, realJsPath);
    fs.writeFileSync(realJsPath, instJsCode);

    try {
      const runner = new JavascriptRunner(realJsPath, "x", undefined, {
        acceptsStaticCoverage: true,
      });
      await runner.onRunStart();

      // Attach CoverageMeasure to runner
      measure.onRunStart([runner]);

      // 1. Initial static coverage on host connect before test execution
      const initialCov = runner.coverageInfo;
      expect(isCoverageHitsMap(initialCov)).toBeTrue();
      if (isCoverageHitsMap(initialCov)) {
        const fileKey = Object.keys(initialCov)[0];
        const rawCov = structuredClone(initialCov[fileKey]);
        const fileCov: CoverageHitsMap[string] = {
          path: "<TEMP_JS_PATH>",
          statementMap: rawCov.statementMap,
          fnMap: rawCov.fnMap,
          branchMap: rawCov.branchMap,
          s: rawCov.s,
          f: rawCov.f,
          b: rawCov.b,
        };

        expect(fileCov).toEqual({
          path: "<TEMP_JS_PATH>",
          statementMap: {
            "0": {
              start: { line: 2, column: 0 },
              end: { line: 2, column: 62 },
            },
            "1": {
              start: { line: 3, column: 0 },
              end: { line: 3, column: 14 },
            },
            "2": { start: { line: 4, column: 8 }, end: { line: 4, column: 9 } },
            "3": { start: { line: 5, column: 0 }, end: { line: 5, column: 4 } },
            "4": { start: { line: 6, column: 8 }, end: { line: 6, column: 9 } },
            "5": { start: { line: 7, column: 0 }, end: { line: 7, column: 6 } },
            "6": {
              start: { line: 9, column: 4 },
              end: { line: 9, column: 13 },
            },
          },
          fnMap: {
            "0": {
              name: "x",
              decl: {
                start: { line: 8, column: 9 },
                end: { line: 8, column: 10 },
              },
              loc: {
                start: { line: 8, column: 16 },
                end: { line: 10, column: 1 },
              },
              line: 8,
            },
          },
          branchMap: {},
          s: { "0": 1, "1": 1, "2": 1, "3": 1, "4": 1, "5": 1, "6": 0 },
          f: { "0": 0 },
          b: {},
        });
      }

      // 2. Execute test run calling function x([])
      const res = await runner.run([[]], 2000);
      expect(res.results[0].tag).toBe("value");
      for (const item of res.results) {
        if (item.coverageData) measure.recordHits(item.coverageData);
      }

      if (res.results[0].tag === "value") {
        const testResult: FuzzTestResult = {
          pinned: false,
          inputGenerated: {
            tick: 0,
            value: [],
            source: {
              type: "generator",
              generator: "RandomInputGenerator",
            },
          },
          input: [],
          output: [],
          exception: false,
          skipped: false,
          timeout: false,
          passedImplicit: "pass",
          passedHuman: "unknown",
          passedValidator: "pass",
          passedValidators: [],
          harnessErrors: [],
          timers: { gen: 0, transform: 0, run: 0 },
          category: "ok",
          interestingReasons: [],
        };

        measure.measure(
          {
            tick: 0,
            value: [
              {
                tag: "ArgValueTypeWrapped",
                value: [[]],
              },
            ],
            source: {
              type: "generator",
              generator: "RandomInputGenerator",
            },
          },
          testResult
        );
      }

      const dummyGenStats: FuzzGeneratorStatsBase = {
        counters: { inputsGenerated: 0, dupesGenerated: 0, dupeTicks: [] },
        timers: { run: 0, val: 0, gen: 0, measure: 0, transform: 0 },
      };

      const resultsStub: FuzzTestResults = {
        toolVersion: "0.0.0",
        env: {
          options: {
            argDefaults: ArgDef.getDefaultOptions(),
            maxTests: 1,
            maxDupeInputs: 1,
            maxFailures: 0,
            fnTimeout: 100,
            suiteTimeout: 1000,
            useImplicit: true,
            useHuman: false,
            useProperty: false,
            useTransformer: false,
            measures: {
              FailedTestMeasure: { enabled: false, weight: 0 },
              CoverageMeasure: { enabled: true, weight: 1 },
            },
            generators: {
              RandomInputGenerator: { enabled: true },
              MutationInputGenerator: { enabled: false },
              AiInputGenerator: { enabled: false },
              UserInputGenerator: { enabled: false },
            },
          },
          executionOptions: getDefaultFuzzExecutionOptions(),
          function: ProgramFactory.fromSource(
            () => tsCode,
            "typescript",
            tsPath
          ).functionsExported["x"],
          validators: [],
          transformers: [],
          userGenerators: [],
        },
        stopReason: FuzzStopReason.MAXTESTS,
        interesting: { inputs: [] },
        results: [],
        stats: {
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
          timers: {
            total: 10,
            compile: 0,
            instrument: 0,
            put: 10,
            val: 0,
            gen: 0,
            transform: 0,
            measure: 0,
          },
          generators: {
            RandomInputGenerator: dummyGenStats,
            MutationInputGenerator: dummyGenStats,
            AiInputGenerator: dummyGenStats,
            UserInputGenerator: dummyGenStats,
          },
          measures: {},
        },
      };

      measure.onRunEnd(resultsStub);
      const stats = await resultsStub.stats.measures.CodeCoverageMeasure!();
      expect(stats.counters.statementsTotal).toBe(6);
      expect(stats.counters.functionsTotal).toBe(1);
      expect(stats.counters.statementsCovered).toBe(6);
      expect(stats.counters.functionsCovered).toBe(1);

      const fileMapNoPath = structuredClone(stats.files[0].fileMap);
      fileMapNoPath.path = "<TEMP_TS_PATH>";
      expect(fileMapNoPath).toEqual({
        path: "<TEMP_TS_PATH>",
        statementMap: {
          "0": {
            start: { line: 6, column: 0 },
            end: { line: 6, column: 16 },
          },
          "1": {
            start: { line: 1, column: 8 },
            end: { line: 1, column: 9 },
          },
          "2": {
            start: { line: 2, column: 0 },
            end: { line: 2, column: 4 },
          },
          "3": {
            start: { line: 3, column: 8 },
            end: { line: 3, column: 9 },
          },
          "4": {
            start: { line: 4, column: 0 },
            end: { line: 4, column: 6 },
          },
          "5": {
            start: { line: 12, column: 2 },
            end: { line: 12, column: 11 },
          },
        },
        fnMap: {
          "0": jasmine.objectContaining({
            name: "x",
            decl: {
              start: { line: 6, column: 16 },
              end: { line: 6, column: 17 },
            },
            loc: {
              start: { line: 10, column: 5 },
              end: { line: 13, column: 1 },
            },
          }),
        },
        branchMap: {},
        s: {
          "0": 1,
          "1": 1,
          "2": 1,
          "3": 1,
          "4": 1,
          "5": 1,
        },
        f: {
          "0": 1,
        },
        b: {},
      });

      // 3. Execute 2 more test runs (total 3 test runs)
      for (let tick = 1; tick <= 2; tick++) {
        measure.onBeforeNextTestExecution();
        const r = await runner.run([[]], 2000);
        for (const item of r.results) {
          if (item.coverageData) measure.recordHits(item.coverageData);
        }
        if (r.results[0]?.tag === "value") {
          measure.measure(
            {
              tick,
              value: [{ tag: "ArgValueTypeWrapped", value: [[]] }],
              source: {
                type: "generator",
                generator: "RandomInputGenerator",
              },
            },
            {
              pinned: false,
              inputGenerated: {
                tick,
                value: [],
                source: {
                  type: "generator",
                  generator: "RandomInputGenerator",
                },
              },
              input: [],
              output: [],
              exception: false,
              skipped: false,
              timeout: false,
              passedImplicit: "pass",
              passedHuman: "unknown",
              passedValidator: "pass",
              passedValidators: [],
              harnessErrors: [],
              timers: { gen: 0, transform: 0, run: 0 },
              category: "ok",
              interestingReasons: [],
            }
          );
        }
      }

      measure.onRunEnd(resultsStub);
      const statsAfter3 =
        await resultsStub.stats.measures.CodeCoverageMeasure!();
      const fileMapAfter3 = JSON.parse(
        JSON.stringify(statsAfter3.files[0].fileMap)
      );
      delete fileMapAfter3.path;

      // Top-level statements MUST stay at 1 (from initial load, not accumulating),
      // while statement "5" inside x() MUST accumulate to 3 (1 hit per run * 3 runs).
      expect(fileMapAfter3.s).toEqual({
        "0": 1,
        "1": 1,
        "2": 1,
        "3": 1,
        "4": 1,
        "5": 3,
      });

      await runner.onRunEnd();
    } finally {
      try {
        fs.rmSync(tmpDir, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 100,
        });
      } catch {
        // ignore
      }
    }
  });

  it("resolves node_modules dependencies from the original project directory", async () => {
    const projectDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "nanofuzz-project-")
    );
    const nodeModulesDir = path.join(projectDir, "node_modules", "custom_dep");
    fs.mkdirSync(nodeModulesDir, { recursive: true });

    // Mock a package inside node_modules
    fs.writeFileSync(
      path.join(nodeModulesDir, "package.json"),
      JSON.stringify({ name: "custom_dep", main: "index.js" })
    );
    fs.writeFileSync(
      path.join(nodeModulesDir, "index.js"),
      "module.exports = { value: 42 };"
    );

    // Target module that requires the package
    const jsPath = path.join(projectDir, "target.js");
    fs.writeFileSync(
      jsPath,
      `
const dep = require('custom_dep');
function getVal() {
  return dep.value;
}
module.exports = { getVal };
`
    );

    try {
      const runner = new JavascriptRunner(jsPath, "getVal");
      await runner.onRunStart();

      const res = await runner.run([], 2000);
      await runner.onRunEnd();

      expect(res.results[0].tag).toBe("value");
      if (res.results[0].tag === "value") {
        expect(res.results[0].value).toBe(42);
      }
    } finally {
      try {
        fs.rmSync(projectDir, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 100,
        });
      } catch {
        // ignore
      }
    }
  });

  it("skips static coverage at init when 'static' is NOT in coverageScope", async () => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "nanofuzz-nostatic-js-")
    );
    const tsPath = path.join(tmpDir, "noStatic.ts");
    const jsPath = path.join(tmpDir, "noStatic.js");
    const tsCode = `let z = 1;
export function x(): number {
  return 1;
}
`;
    fs.writeFileSync(tsPath, tsCode);
    const out = ts.transpileModule(tsCode, {
      fileName: tsPath,
      compilerOptions: {
        sourceMap: true,
        inlineSources: true,
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2020,
      },
    });
    fs.writeFileSync(jsPath, out.outputText);
    fs.writeFileSync(jsPath + ".map", out.sourceMapText!);
    const realJsPath = fs.realpathSync(jsPath);

    Config.override("nanofuzz.fuzzer.coverageScope", "project");
    const measure = new CoverageMeasure();
    const instJsCode = measure.onAfterCompile(out.outputText, realJsPath);
    fs.writeFileSync(realJsPath, instJsCode);

    try {
      const runner = new JavascriptRunner(realJsPath, "x");
      await runner.onRunStart();
      measure.onRunStart([runner]);

      // Initial coverage at startup has 0 covered statements when static is not in coverageScope
      const initialCov = runner.coverageInfo;
      expect(isCoverageHitsMap(initialCov)).toBeTrue();

      // Dynamic coverage is still collected during test execution
      const res = await runner.run([], 2000);
      expect(res.results[0].tag).toBe("value");
      for (const item of res.results) {
        if (item.coverageData) measure.recordHits(item.coverageData);
      }

      if (res.results[0].tag === "value") {
        const testResult: FuzzTestResult = {
          pinned: false,
          inputGenerated: {
            tick: 0,
            value: [],
            source: {
              type: "generator",
              generator: "RandomInputGenerator",
            },
          },
          input: [],
          output: [],
          exception: false,
          skipped: false,
          timeout: false,
          passedImplicit: "pass",
          passedHuman: "unknown",
          passedValidator: "pass",
          passedValidators: [],
          harnessErrors: [],
          timers: { gen: 0, transform: 0, run: 0 },
          category: "ok",
          interestingReasons: [],
        };

        measure.measure(
          {
            tick: 0,
            value: [],
            source: {
              type: "generator",
              generator: "RandomInputGenerator",
            },
          },
          testResult
        );
      }

      const dummyGenStats: FuzzGeneratorStatsBase = {
        counters: { inputsGenerated: 0, dupesGenerated: 0, dupeTicks: [] },
        timers: { run: 0, val: 0, gen: 0, measure: 0, transform: 0 },
      };

      const resultsStub: FuzzTestResults = {
        toolVersion: "0.0.0",
        env: {
          options: {
            argDefaults: ArgDef.getDefaultOptions(),
            maxTests: 1,
            maxDupeInputs: 1,
            maxFailures: 0,
            fnTimeout: 100,
            suiteTimeout: 1000,
            useImplicit: true,
            useHuman: false,
            useProperty: false,
            useTransformer: false,
            measures: {
              FailedTestMeasure: { enabled: false, weight: 0 },
              CoverageMeasure: { enabled: true, weight: 1 },
            },
            generators: {
              RandomInputGenerator: { enabled: true },
              MutationInputGenerator: { enabled: false },
              AiInputGenerator: { enabled: false },
              UserInputGenerator: { enabled: false },
            },
          },
          executionOptions: getDefaultFuzzExecutionOptions(),
          function: ProgramFactory.fromSource(
            () => tsCode,
            "typescript",
            tsPath
          ).functionsExported["x"],
          validators: [],
          transformers: [],
          userGenerators: [],
        },
        stopReason: FuzzStopReason.MAXTESTS,
        interesting: { inputs: [] },
        results: [],
        stats: {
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
          timers: {
            total: 10,
            compile: 0,
            instrument: 0,
            put: 10,
            val: 0,
            gen: 0,
            transform: 0,
            measure: 0,
          },
          generators: {
            RandomInputGenerator: dummyGenStats,
            MutationInputGenerator: dummyGenStats,
            AiInputGenerator: dummyGenStats,
            UserInputGenerator: dummyGenStats,
          },
          measures: {},
        },
      };

      measure.onRunEnd(resultsStub);
      const stats = await resultsStub.stats.measures.CodeCoverageMeasure!();
      expect(stats.counters.statementsTotal).toBe(3);
      expect(stats.counters.functionsTotal).toBe(1);
      expect(stats.counters.statementsCovered).toBe(1);
      expect(stats.counters.functionsCovered).toBe(1);

      await runner.onRunEnd();
    } finally {
      Config.override("nanofuzz.fuzzer.coverageScope", "project static");
      try {
        fs.rmSync(tmpDir, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 100,
        });
      } catch {
        // ignore
      }
    }
  });

  it("async function: resolves value", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nanofuzz-async-js-"));
    const jsPath = path.join(tmpDir, "asyncModule.js");
    const jsCode = `
async function asyncAdd(a, b) {
  await new Promise((r) => setTimeout(r, 10));
  return a + b;
}
module.exports = { asyncAdd };
`;
    fs.writeFileSync(jsPath, jsCode);

    try {
      const runner = new JavascriptRunner(jsPath, "asyncAdd");
      await runner.onRunStart();

      const res = await runner.run([15, 27], 2000);
      await runner.onRunEnd();

      expect(res.results[0].tag).toBe("value");
      if (res.results[0].tag === "value") {
        expect(res.results[0].value).toBe(42);
      }
    } finally {
      try {
        fs.rmSync(tmpDir, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 100,
        });
      } catch {
        // ignore
      }
    }
  });

  it("async function: rejects with error", async () => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "nanofuzz-async-err-js-")
    );
    const jsPath = path.join(tmpDir, "asyncErrModule.js");
    const jsCode = `
async function asyncFail(msg) {
  await new Promise((r) => setTimeout(r, 10));
  throw new Error("async failure: " + msg);
}
module.exports = { asyncFail };
`;
    fs.writeFileSync(jsPath, jsCode);

    try {
      const runner = new JavascriptRunner(jsPath, "asyncFail");
      await runner.onRunStart();

      const res = await runner.run(["boom"], 2000);
      await runner.onRunEnd();

      expect(res.results[0].tag).toBe("error");
      if (res.results[0].tag === "error") {
        expect(res.results[0].message).toContain("async failure: boom");
        expect(res.results[0].source).toBe("put");
      }
    } finally {
      try {
        fs.rmSync(tmpDir, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 100,
        });
      } catch {
        // ignore
      }
    }
  });

  it("async function: timeout triggers", async () => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "nanofuzz-async-timeout-js-")
    );
    const jsPath = path.join(tmpDir, "asyncTimeoutModule.js");
    const jsCode = `
async function asyncHang() {
  await new Promise(() => {}); // never resolves
}
module.exports = { asyncHang };
`;
    fs.writeFileSync(jsPath, jsCode);

    try {
      const runner = new JavascriptRunner(jsPath, "asyncHang");
      await runner.onRunStart();

      const res = await runner.run([], 100);
      await runner.onRunEnd();

      expect(res.results[0].tag).toBe("timeout");
    } finally {
      try {
        fs.rmSync(tmpDir, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 100,
        });
      } catch {
        // ignore
      }
    }
  });

  it("provenance environment: propagates extra env variables into javascript host environment", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nanofuzz-prov-js-"));
    const jsPath = path.join(tmpDir, "provModule.js");
    const jsCode = `
function readProvenance() {
  return process.env.NANOFUZZ_PROVENANCE || "none";
}
module.exports = { readProvenance };
`;
    fs.writeFileSync(jsPath, jsCode);

    try {
      const runner = new JavascriptRunner(jsPath, "readProvenance");
      await runner.onRunStart();

      const expectedProvenance = "SeedInput->Mutation[string-replaceOneChar]";
      const res = await runner.run([], 2000, [], {
        NANOFUZZ_PROVENANCE: expectedProvenance,
      });
      await runner.onRunEnd();

      expect(res.results[0].tag).toBe("value");
      if (res.results[0].tag === "value") {
        expect(res.results[0].value).toBe(expectedProvenance);
      }
    } finally {
      try {
        fs.rmSync(tmpDir, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 100,
        });
      } catch {
        // ignore
      }
    }
  });
});

class InspectableJavascriptRunner extends JavascriptRunner {
  public getHostForTesting(): Promise<NodeHost> {
    return this._getHost();
  } // fn: getHostForTesting
}
