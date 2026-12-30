import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as Config from "../Config";
import { isKeyedObject } from "../Util";
import * as ParserAdapter from "../fuzzer/adapters/ParserAdapter";
import * as ProgramFactory from "../fuzzer/analysis/ProgramFactory";
import { LlmAdapter } from "../fuzzer/adapters/LlmAdapter";
import {
  listTargets,
  runFuzz,
  shrinkInputs,
  resolveFilePath,
  getDefaultFuzzOptions,
  normalizeAgentFuzzOptions,
  synthesizeReproducer,
  synthesizeTestSuite,
  selectCoveringResults,
  buildSummaryMarkdown,
  formatFuzzResult,
  formatLineRanges,
  getToolName,
  synthesizeValidator,
  synthesizeTransformer,
  synthesizeUserGenerator,
  convertAgentInputsToPinnedTests,
  formatFunctionSignature,
  AgentFuzzOptions,
} from "./Agent";
import { FuzzTestResult, FuzzStopReason } from "../fuzzer/Types";
import { FuzzStats } from "../fuzzer/FuzzStats";
import { FuzzConfigStore } from "../fuzzer/FuzzConfigStore";

jasmine.DEFAULT_TIMEOUT_INTERVAL = 60000;

describe("Agent", () => {
  const tsFixture = path.resolve(
    __dirname,
    "../fuzzer/test_fixtures/Fuzzer.testfixtures.ts"
  );
  const pyFixture = path.resolve(
    __dirname,
    "../fuzzer/test_fixtures/Fuzzer.testfixtures.py"
  );
  const rsFixture = path.resolve(
    __dirname,
    "../fuzzer/test_fixtures/Fuzzer.testfixtures.rs"
  );
  const mlFixture = path.resolve(
    __dirname,
    "../fuzzer/test_fixtures/Fuzzer.testfixtures.ml"
  );
  const javaFixture = path.resolve(
    __dirname,
    "../fuzzer/test_fixtures/Fuzzer.testfixtures.java"
  );

  beforeAll(async () => {
    await ParserAdapter.init();
  });

  beforeEach(() => {
    Config.clearOverrides();
  });

  afterEach(() => {
    Config.clearOverrides();
  });

  it("listTargets: ts", async () => {
    const result = await listTargets(tsFixture);
    expect(result.language).toBe("typescript");
    expect(result.functions.length).toBeGreaterThan(0);

    const fnMap = new Map(result.functions.map((f) => [f.name, f]));
    expect(fnMap.has("testStandardVoidReturnUndefined")).toBe(true);

    const voidFn = fnMap.get("testStandardVoidReturnUndefined")!;
    expect(voidFn.isVoid).toBe(true);
    expect(voidFn.isExported).toBe(true);
    expect(voidFn.priority).toBeGreaterThanOrEqual(50);
    expect(voidFn.args.length).toBe(1);
    expect(voidFn.args[0].name).toBe("_x");
    expect(voidFn.args[0].type).toBe("number");
    expect(voidFn.signature).toContain(
      "function testStandardVoidReturnUndefined"
    );

    const unexportedFn = fnMap.get("testUnexportedFunction");
    expect(unexportedFn).toBeDefined();
    expect(unexportedFn?.isExported).toBe(false);
    expect(unexportedFn!.priority).toBeLessThan(voidFn.priority);

    // Verify listTargets sorts functions by priority descending
    for (let i = 1; i < result.functions.length; i++) {
      expect(result.functions[i - 1].priority).toBeGreaterThanOrEqual(
        result.functions[i].priority
      );
    }

    const changeInputFn = fnMap.get("testChangeInput");
    expect(changeInputFn).toBeDefined();
    expect(changeInputFn!.args.length).toBe(1);
    expect(changeInputFn!.args[0].name).toBe("obj");

    const asyncFn = fnMap.get("testAsyncGreeting");
    expect(asyncFn).toBeDefined();
    expect(asyncFn!.isAsync).toBe(true);
    expect(asyncFn!.signature).toContain("async function testAsyncGreeting");

    expect(voidFn.validatorTemplate).toBeDefined();
    expect(voidFn.validatorTemplate).toContain("FuzzTestResult");
    expect(voidFn.validatorTemplate).toContain("@nanofuzz/runtime");
    expect(voidFn.validatorTemplate).toContain(
      'export function testStandardVoidReturnUndefinedValidator(r: FuzzTestResult): "pass" | "fail" | "unknown"'
    );
    expect(voidFn.validatorTemplate).toContain("const _x: number = r.in[0];");

    expect(voidFn.transformerTemplate).toBeDefined();
    expect(voidFn.transformerTemplate).toContain(
      'import { assume, UnsatisfiedAssumption } from "@nanofuzz/runtime";'
    );
    expect(voidFn.transformerTemplate).toContain(
      "export function testStandardVoidReturnUndefinedTransformer"
    );

    expect(voidFn.generatorTemplate).toBeDefined();
    expect(voidFn.generatorTemplate).toContain(
      "export function testStandardVoidReturnUndefinedGenerator(prng: () => number): Parameters<typeof testStandardVoidReturnUndefined> | undefined"
    );
    expect(voidFn.generatorTemplate).toContain("return [");
  });

  it("listTargets: py", async () => {
    const result = await listTargets(pyFixture);
    expect(result.language).toBe("python");
    expect(result.functions.length).toBeGreaterThan(0);

    const fnMap = new Map(result.functions.map((f) => [f.name, f]));
    expect(fnMap.has("greeting")).toBe(true);
    expect(fnMap.has("throws")).toBe(true);

    const greetingFn = fnMap.get("greeting")!;
    expect(greetingFn.args.length).toBe(1);
    expect(greetingFn.args[0].name).toBe("name");
    expect(greetingFn.signature).toContain("def greeting(name: a)");
    expect(greetingFn.validatorTemplate).toBeDefined();
    expect(greetingFn.validatorTemplate).toContain(
      "from nanofuzz_runtime import FuzzTestResult"
    );
    expect(greetingFn.validatorTemplate).toContain(
      'def greeting_validator_1(r: FuzzTestResult) -> Literal["pass", "fail", "unknown"]:'
    );
    expect(greetingFn.validatorTemplate).toContain("name: a = r['in'][0]");

    expect(greetingFn.transformerTemplate).toBeDefined();
    expect(greetingFn.transformerTemplate).toContain(
      "from nanofuzz_runtime import UnsatisfiedAssumption, assume"
    );
    expect(greetingFn.transformerTemplate).toContain(
      "def greeting_transformer"
    );

    expect(greetingFn.generatorTemplate).toBeDefined();
    expect(greetingFn.generatorTemplate).toContain(
      "from typing import Callable"
    );
    expect(greetingFn.generatorTemplate).toContain(
      "def greeting_generator(prng: Callable[[], float]) -> tuple["
    );

    const asyncFn = fnMap.get("async_greeting");
    expect(asyncFn).toBeDefined();
    expect(asyncFn!.isAsync).toBe(true);
    expect(asyncFn!.signature).toContain("async def async_greeting");
  });

  it("listTargets: rs", async () => {
    const result = await listTargets(rsFixture);
    expect(result.language).toBe("rust");
    expect(result.functions.length).toBeGreaterThan(0);

    const fnMap = new Map(result.functions.map((f) => [f.name, f]));
    expect(fnMap.has("greeting")).toBe(true);
    expect(fnMap.has("throws")).toBe(true);

    const greetingFn = fnMap.get("greeting")!;
    expect(greetingFn.args.length).toBe(1);
    expect(greetingFn.args[0].name).toBe("name");
    expect(greetingFn.signature).toContain(
      "pub fn greeting(name: String) -> String"
    );
    expect(greetingFn.validatorTemplate).toBeDefined();
    expect(greetingFn.validatorTemplate).toContain(
      "use nanofuzz_runtime::FuzzTestResult;"
    );
    expect(greetingFn.validatorTemplate).toContain(
      "use nanofuzz_runtime::ValidatorResult;"
    );
    expect(greetingFn.validatorTemplate).toContain(
      "pub fn greeting_validator_1(r: &FuzzTestResult) -> ValidatorResult {"
    );

    expect(greetingFn.transformerTemplate).toBeDefined();
    expect(greetingFn.transformerTemplate).toContain(
      "use nanofuzz_runtime::{assume, UnsatisfiedAssumption};"
    );
    expect(greetingFn.transformerTemplate).toContain(
      "pub fn greeting_transformer"
    );

    expect(greetingFn.generatorTemplate).toBeDefined();
    expect(greetingFn.generatorTemplate).toContain("pub fn greeting_generator");

    const asyncFn = fnMap.get("async_greeting");
    expect(asyncFn).toBeDefined();
    expect(asyncFn!.isAsync).toBe(true);
    expect(asyncFn!.signature).toContain("pub async fn async_greeting");
  });

  it("listTargets: ml", async () => {
    const result = await listTargets(mlFixture);
    expect(result.language).toBe("oxcaml");
    expect(result.functions.length).toBeGreaterThan(0);

    const fnMap = new Map(result.functions.map((f) => [f.name, f]));
    expect(fnMap.has("greeting")).toBe(true);
    expect(fnMap.has("throws")).toBe(true);

    const greetingFn = fnMap.get("greeting")!;
    expect(greetingFn.args.length).toBe(1);
    expect(greetingFn.args[0].name).toBe("name");
    expect(greetingFn.signature).toContain(
      "let greeting (name : string) : string"
    );
    expect(greetingFn.validatorTemplate).toBeDefined();
    expect(greetingFn.validatorTemplate).toContain("open Nanofuzz_runtime");
    expect(greetingFn.validatorTemplate).toContain(
      "let greeting_validator_1 (r : Nanofuzz_runtime.fuzz_test_result) : Nanofuzz_runtime.validator_result ="
    );

    expect(greetingFn.transformerTemplate).toBeDefined();
    expect(greetingFn.transformerTemplate).toContain("open Nanofuzz_runtime");
    expect(greetingFn.transformerTemplate).toContain(
      "let greeting_transformer"
    );

    expect(greetingFn.generatorTemplate).toBeDefined();
    expect(greetingFn.generatorTemplate).toContain(
      "let greeting_generator (_prng : unit -> float)"
    );
  });

  it("listTargets: java", async () => {
    const result = await listTargets(javaFixture);
    expect(result.language).toBe("java");
    expect(result.functions.length).toBeGreaterThan(0);

    const fnMap = new Map(result.functions.map((f) => [f.name, f]));
    expect(fnMap.has("greeting")).toBe(true);
    expect(fnMap.has("throwsException")).toBe(true);

    const greetingFn = fnMap.get("greeting")!;
    expect(greetingFn.args.length).toBe(1);
    expect(greetingFn.args[0].name).toBe("name");
    expect(greetingFn.signature).toBe("public String greeting(String name)");
    expect(
      result.unsupportedFunctions.some((f) => f.name === "javaUserGenGenerator")
    ).toBeTrue();
  });

  it("listTargets: missing file", async () => {
    await expectAsync(
      listTargets("/path/to/nonexistent/file.ts")
    ).toBeRejectedWithError(/does not exist/);
  });

  it("getToolName: dynamic", () => {
    Config.override("nanofuzz.name", "CustomFuzzBot");
    expect(getToolName()).toBe("CustomFuzzBot");
  });

  it("summary: dynamic tool name", () => {
    Config.override("nanofuzz.name", "SuperFuzz");
    const summary = buildSummaryMarkdown({
      status: "success",
      filePath: tsFixture,
      functionName: "testStandardVoidReturnUndefined",
      language: "typescript",
      toolVersion: "SuperFuzz v1.0.0",
      totalTests: 10,
      passedTests: 10,
      failedTests: 0,
      erroredTests: 0,
      timeouts: 0,
      exceptions: 0,
      counterexamples: [],
    });
    expect(summary).toContain("SuperFuzz Passed");
  });

  it("options: defaults", () => {
    const dft = getDefaultFuzzOptions();
    expect(dft.maxTests).toBeGreaterThan(0);
    expect(dft.suiteTimeout).toBeGreaterThan(0);
    expect(dft.generators.RandomInputGenerator.enabled).toBe(true);
    expect(dft.generators.AiInputGenerator.enabled).toBe(false);
    expect(dft.generators.UserInputGenerator.enabled).toBe(true);
  });

  it("options: normalize", () => {
    const custom: AgentFuzzOptions = {
      filePath: tsFixture,
      functionName: "testStandardVoidReturnUndefined",
      maxTests: 25,
      fnTimeout: 50,
      suiteTimeout: 1000,
    };
    const normalized = normalizeAgentFuzzOptions(custom);
    expect(normalized.maxTests).toBe(25);
    expect(normalized.fnTimeout).toBe(50);
    expect(normalized.suiteTimeout).toBe(1000);
    expect(normalized.useImplicit).toBe(true);

    const unlimited: AgentFuzzOptions = {
      filePath: tsFixture,
      functionName: "testStandardVoidReturnUndefined",
      maxTests: 0,
    };
    const normalizedUnlimited = normalizeAgentFuzzOptions(unlimited);
    expect(normalizedUnlimited.maxTests).toBe(Number.MAX_SAFE_INTEGER);

    const longTimeout: AgentFuzzOptions = {
      filePath: tsFixture,
      functionName: "testStandardVoidReturnUndefined",
      suiteTimeout: 60000,
    };
    const normalizedLongTimeout = normalizeAgentFuzzOptions(longTimeout);
    expect(normalizedLongTimeout.maxTests).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("shrinkInputs: leaves zero-argument inputs unchanged without execution", async () => {
    const res = await shrinkInputs({
      filePath: tsFixture,
      functionName: "testAgentZeroArg",
      inputs: [[]],
      maxSteps: 5,
      fnTimeout: 500,
    });

    const item = res.shrunkInputs[0];
    expect(item.shrunkenInput).toEqual([]);
    expect(item.outcome).toBeUndefined();
    expect(item.status).toBe("unchanged");
    expect(item.shrinkSteps).toBe(0);
    expect(res.summaryText).not.toContain("**Outcome**:");
    expect(res.summaryText).not.toContain(
      "zero-argument target should not execute"
    );
  });

  it("shrinkInputs: shrinks failing input", async () => {
    const res = await shrinkInputs({
      filePath: tsFixture,
      functionName: "testStandardVoidReturnException",
      inputs: [{ _x: 9999999 }],
      maxSteps: 50,
      fnTimeout: 500,
    });

    expect(res).toBeDefined();
    expect(res.functionName).toBe("testStandardVoidReturnException");
    expect(res.totalInputs).toBe(1);
    expect(res.shrunkInputs.length).toBe(1);
    const item = res.shrunkInputs[0];
    expect(item.outcome).toBe("exception");
    expect(item.shrinkSteps).toBeGreaterThan(0);
    expect(item.status).toBe("shrunk");
    expect(isKeyedObject(item.shrunkenInput)).toBe(true);
    if (isKeyedObject(item.shrunkenInput)) {
      expect(Number(item.shrunkenInput["_x"])).toBeLessThan(9999999);
    }
    expect(res.summaryText).toContain("NaNofuzz Input Shrinking");
    expect(res.summaryText).toContain("Processed **1** input.");
  });

  it("shrinkInputs: shrinks failing input on validator assertion failure", async () => {
    const res = await shrinkInputs({
      filePath: tsFixture,
      functionName: "testAssertionFailureTarget",
      inputs: [{ x: 9999999 }],
      maxSteps: 50,
      fnTimeout: 500,
    });

    expect(res).toBeDefined();
    expect(res.functionName).toBe("testAssertionFailureTarget");
    expect(res.totalInputs).toBe(1);
    expect(res.shrunkInputs.length).toBe(1);
    const item = res.shrunkInputs[0];
    expect(item.outcome).toBe("badValue");
    expect(item.failingValidator).toBe("testAssertionFailureTargetValidator");
    expect(item.shrinkSteps).toBeGreaterThan(0);
    expect(item.status).toBe("shrunk");
    expect(isKeyedObject(item.shrunkenInput)).toBe(true);
    if (isKeyedObject(item.shrunkenInput)) {
      expect(Number(item.shrunkenInput["x"])).toBeLessThan(9999999);
    }
  });

  it("shrinkInputs: preserves a passing validator trace while shrinking", async () => {
    const res = await shrinkInputs({
      filePath: tsFixture,
      functionName: "testPositiveInput",
      inputs: [{ x: 5 }],
      maxSteps: 50,
      fnTimeout: 500,
    });

    const item = res.shrunkInputs[0];
    expect(item.outcome).toBe("ok");
    expect(item.status).toBe("shrunk");
    expect(isKeyedObject(item.shrunkenInput)).toBe(true);
    if (isKeyedObject(item.shrunkenInput)) {
      const value = Number(item.shrunkenInput["x"]);
      expect(value).toBeGreaterThan(0);
      expect(value).toBeLessThan(5);
    }
  });

  it("shrinkInputs: reports harness errors and skipped executions", async () => {
    const harnessResult = await shrinkInputs({
      filePath: tsFixture,
      functionName: "testAgentShrinkHarnessError",
      inputs: [{ x: 5 }],
      maxSteps: 0,
      fnTimeout: 500,
    });
    const harnessItem = harnessResult.shrunkInputs[0];
    expect(harnessItem.outcome).toBe("failure");
    expect(harnessItem.errorMessage).toContain("shrink validator crashed");
    expect(harnessResult.summaryText).toContain("shrink validator crashed");

    const skipResult = await shrinkInputs({
      filePath: tsFixture,
      functionName: "testAgentShrinkSkip",
      inputs: [{ x: 5 }],
      maxSteps: 0,
      fnTimeout: 500,
    });
    const skipItem = skipResult.shrunkInputs[0];
    expect(skipItem.outcome).toBe("skip");
    expect(skipItem.errorMessage).toContain("skip shrink input");
  });

  it("reproducer: jest output", () => {
    const dummyFailure: FuzzTestResult = {
      pinned: true,
      inputGenerated: {
        tick: 0,
        value: [{ tag: "ArgValueTypeWrapped", value: 42 }],
        source: { type: "user" },
      },
      input: [
        {
          name: "x",
          offset: 0,
          value: 42,
          origin: { type: "user" },
        },
      ],
      output: [],
      exception: true,
      exceptionDetails: { name: "Error", message: "Boom" },
      timeout: false,
      passedImplicit: "fail",
      passedHuman: "unknown",
      passedValidator: "unknown",
      passedValidators: [],
      harnessErrors: [],
      timers: { gen: 0, transform: 0, run: 1 },
      category: "exception",
      interestingReasons: [],
    };

    const code = synthesizeReproducer(
      tsFixture,
      "testStandardVoidReturnException",
      dummyFailure
    );

    expect(code).toBeDefined();
    expect(code).toContain("describe(");
    expect(code).toContain("testStandardVoidReturnException");
    expect(code).toContain("it(");
  });

  it("selectCoveringResults: selects failures and interesting branch-covering inputs", () => {
    const dummyResults: FuzzTestResult[] = [
      {
        pinned: false,
        inputGenerated: {
          tick: 0,
          value: [{ tag: "ArgValueTypeWrapped", value: 1 }],
          source: { type: "user" },
        },
        input: [{ name: "x", offset: 0, value: 1, origin: { type: "user" } }],
        output: [{ name: "0", offset: 0, value: 2, origin: { type: "put" } }],
        exception: false,
        timeout: false,
        passedImplicit: "pass",
        passedHuman: "unknown",
        passedValidator: "unknown",
        passedValidators: [],
        harnessErrors: [],
        timers: { gen: 0, transform: 0, run: 1 },
        category: "ok",
        interestingReasons: ["CoverageMeasure"],
      },
      {
        pinned: false,
        inputGenerated: {
          tick: 1,
          value: [{ tag: "ArgValueTypeWrapped", value: 2 }],
          source: { type: "user" },
        },
        input: [{ name: "x", offset: 0, value: 2, origin: { type: "user" } }],
        output: [],
        exception: true,
        exceptionDetails: { name: "Error", message: "Error 2" },
        timeout: false,
        passedImplicit: "fail",
        passedHuman: "unknown",
        passedValidator: "unknown",
        passedValidators: [],
        harnessErrors: [],
        timers: { gen: 0, transform: 0, run: 1 },
        category: "exception",
        interestingReasons: [],
      },
      {
        pinned: false,
        inputGenerated: {
          tick: 2,
          value: [{ tag: "ArgValueTypeWrapped", value: 3 }],
          source: { type: "user" },
        },
        input: [{ name: "x", offset: 0, value: 3, origin: { type: "user" } }],
        output: [{ name: "0", offset: 0, value: 6, origin: { type: "put" } }],
        exception: false,
        timeout: false,
        passedImplicit: "pass",
        passedHuman: "unknown",
        passedValidator: "unknown",
        passedValidators: [],
        harnessErrors: [],
        timers: { gen: 0, transform: 0, run: 1 },
        category: "ok",
        interestingReasons: [], // not interesting, should be omitted
      },
    ];

    const selected = selectCoveringResults(dummyResults);
    expect(selected.length).toBe(2);
    expect(selected[0].category).toBe("exception");
    expect(selected[1].category).toBe("ok");
    expect(selected[1].interestingReasons).toContain("CoverageMeasure");
  });

  it("convertAgentInputsToPinnedTests: coerces number/string seeds for BIGINT and arrays for SET", () => {
    const javaSrc = `
import java.util.List;
import java.util.Set;
public class SeedCoercionDemo {
    public static void target(long count, List<Long> history, Set<String> tags) {}
}
`;
    const pgm = ProgramFactory.fromSource(() => javaSrc, "java");
    const argDefs = pgm.functionsExported["target"].getArgDefs();
    const pinned = convertAgentInputsToPinnedTests(
      [
        { count: 42, history: [10, "20"], tags: ["a", "b"] },
        [99, [1, 2], ["c"]],
      ],
      argDefs
    );

    expect(pinned.length).toBe(2);
    const val0: unknown = pinned[0].input[0].value;
    const val1: unknown = pinned[0].input[1].value;
    const val2: unknown = pinned[0].input[2].value;
    expect(val0).toEqual(42n);
    expect(val1).toEqual([10n, 20n]);
    expect(val2).toEqual(new Set(["a", "b"]));

    const val3: unknown = pinned[1].input[0].value;
    const val4: unknown = pinned[1].input[1].value;
    const val5: unknown = pinned[1].input[2].value;
    expect(val3).toEqual(99n);
    expect(val4).toEqual([1n, 2n]);
    expect(val5).toEqual(new Set(["c"]));
  });

  it("synthesizeTestSuite: directly synthesizes multi-test suite from results", async () => {
    const rawFuzz = await runFuzz({
      filePath: tsFixture,
      functionName: "testCoverageOneFile",
      maxTests: 20,
      suiteTimeout: 3000,
    });

    expect(rawFuzz.rawResults).toBeDefined();
    if (rawFuzz.rawResults) {
      const suite = await synthesizeTestSuite(
        tsFixture,
        "testCoverageOneFile",
        rawFuzz.rawResults,
        { shrink: true }
      );
      expect(suite).toBeDefined();
      expect(suite).toContain("describe(");
      expect(suite).toContain("testCoverageOneFile");
    }
  });

  it("runFuzz: ts pass", async () => {
    const result = await runFuzz({
      filePath: tsFixture,
      functionName: "testStandardVoidReturnUndefined",
      maxTests: 10,
      suiteTimeout: 2000,
    });

    expect(result.status).toBe("success");
    expect(result.functionName).toBe("testStandardVoidReturnUndefined");
    expect(result.language).toBe("typescript");
    expect(result.totalTests).toBeGreaterThan(0);
    expect(result.failedTests).toBe(0);
    expect(result.erroredTests).toBe(0);
    expect(result.counterexamples.length).toBe(0);
    expect(result.summaryText).toContain("✅ NaNofuzz Passed");
  });

  it("runFuzz: ts exception", async () => {
    const result = await runFuzz({
      filePath: tsFixture,
      functionName: "testStandardVoidReturnException",
      maxTests: 5,
      suiteTimeout: 3000,
    });

    expect(result.status).toBe("counterexample_found");
    expect(result.failedTests).toBeGreaterThan(0);
    expect(result.exceptions).toBeGreaterThan(0);
    expect(result.counterexamples.length).toBeGreaterThan(0);
    expect(result.primaryCounterexample).toBeDefined();
    expect(result.primaryCounterexample!.exception).toBe(true);
    expect(result.reproducerCode).toBeDefined();
    expect(result.reproducerCode).toContain("testStandardVoidReturnException");
    expect(result.summaryText).toContain(
      "❌ NaNofuzz Counterexample Discovered"
    );
  });

  it("runFuzz: ts unexported function", async () => {
    const result = await runFuzz({
      filePath: tsFixture,
      functionName: "testUnexportedFunction",
      inputs: [{ x: 42, y: 42 }],
      maxTests: 1,
      suiteTimeout: 3000,
    });

    expect(result.status).toBe("counterexample_found");
    expect(result.primaryCounterexample?.exception).toBe(true);
    expect(result.primaryCounterexample?.exceptionMessage).toContain(
      "unexported secret hit"
    );
  });

  it("runFuzz: py exception", async () => {
    const result = await runFuzz({
      filePath: pyFixture,
      functionName: "throws",
      maxTests: 10,
      suiteTimeout: 4000,
    });

    expect(result.status).toBe("counterexample_found");
    expect(result.language).toBe("python");
    expect(result.failedTests).toBeGreaterThan(0);
    expect(result.exceptions).toBeGreaterThan(0);
    expect(result.counterexamples.length).toBeGreaterThan(0);
    expect(result.reproducerCode).toBeDefined();
    expect(result.summaryText).toContain(
      "❌ NaNofuzz Counterexample Discovered"
    );
  });

  it("runFuzz: ts async function", async () => {
    const result = await runFuzz({
      filePath: tsFixture,
      functionName: "testAsyncGreeting",
      maxTests: 5,
      suiteTimeout: 3000,
    });

    expect(result.status).toBe("success");
    expect(result.functionName).toBe("testAsyncGreeting");
    expect(result.language).toBe("typescript");
    expect(result.totalTests).toBeGreaterThan(0);
  });

  it("runFuzz: py async function", async () => {
    const result = await runFuzz({
      filePath: pyFixture,
      functionName: "async_greeting",
      maxTests: 5,
      suiteTimeout: 3000,
    });

    expect(result.status).toBe("success");
    expect(result.functionName).toBe("async_greeting");
    expect(result.language).toBe("python");
    expect(result.totalTests).toBeGreaterThan(0);
  });

  it("runFuzz: with injected concrete inputs (object and array)", async () => {
    // 1. Injected failing object input
    const resultObj = await runFuzz({
      filePath: tsFixture,
      functionName: "testStandardVoidReturnException",
      inputs: [{ _x: 42 }],
      maxTests: 1,
      suiteTimeout: 3000,
    });

    expect(resultObj.status).toBe("counterexample_found");
    expect(resultObj.exceptions).toBeGreaterThan(0);
    expect(resultObj.primaryCounterexample?.input[0].value === 42).toBeTrue();

    // 2. Injected failing array positional input
    const resultArr = await runFuzz({
      filePath: tsFixture,
      functionName: "testStandardVoidReturnException",
      inputs: [[42]],
      maxTests: 1,
      suiteTimeout: 3000,
    });

    expect(resultArr.status).toBe("counterexample_found");
    expect(resultArr.primaryCounterexample?.input[0].value === 42).toBeTrue();
  });

  it("runFuzz: with expected output and expected exception tests", async () => {
    // 1. Expected output matches actual output -> passes
    const passRes = await runFuzz({
      filePath: tsFixture,
      functionName: "testAsyncGreeting",
      tests: [{ input: { name: "Alice" }, expectedOutput: "Hello Alice" }],
      maxTests: 1,
      suiteTimeout: 3000,
    });
    expect(passRes.status).toBe("success");
    expect(passRes.totalTests).toBeGreaterThan(0);

    // 2. Expected output mismatch -> counterexample found and direct reproducer synthesized
    const mismatchRes = await runFuzz({
      filePath: tsFixture,
      functionName: "testAsyncGreeting",
      tests: [{ input: { name: "Alice" }, expectedOutput: "Goodbye Alice" }],
      maxTests: 1,
      suiteTimeout: 3000,
    });
    expect(mismatchRes.status).toBe("counterexample_found");
    expect(["badValue", "disagree"]).toContain(
      mismatchRes.primaryCounterexample?.category ?? "ok"
    );
    expect(mismatchRes.summaryText).toContain("Actual Output");
    expect(mismatchRes.summaryText).toContain("Hello Alice");
    expect(mismatchRes.summaryText).toContain("Expected Output");
    expect(mismatchRes.summaryText).toContain("Goodbye Alice");
    expect(mismatchRes.reproducerCode).toContain("Goodbye Alice");

    // 3. Expected exception matches thrown exception -> passes
    const expectExcPass = await runFuzz({
      filePath: tsFixture,
      functionName: "testAsyncGreeting",
      tests: [{ input: { name: "boom" }, expectedException: true }],
      maxTests: 1,
      suiteTimeout: 3000,
    });
    expect(expectExcPass.status).toBe("success");
  });

  it("runFuzz: automatically loads pinned tests and options from companion .nano.json5", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-nano-test-"));
    try {
      const tsFile = path.join(tmpDir, "calculator.ts");
      fs.writeFileSync(
        tsFile,
        `export function add(a: number, b: number): number {
  if (a === 99 && b === 99) throw new Error("bad combo");
  return a + b;
}`
      );

      // Save a pinned test that triggers the exception
      FuzzConfigStore.updatePinnedTest(tsFile, "add", {
        input: [
          { name: "a", offset: 0, value: 99, origin: { type: "user" } },
          { name: "b", offset: 1, value: 99, origin: { type: "user" } },
        ],
        output: [],
        pinned: true,
      });

      const res = await runFuzz({
        filePath: tsFile,
        functionName: "add",
        maxTests: 1,
        suiteTimeout: 3000,
      });

      expect(res.status).toBe("counterexample_found");
      expect(res.primaryCounterexample?.category).toBe("exception");
      expect(res.primaryCounterexample?.input[0].value === 99).toBe(true);
      expect(res.primaryCounterexample?.input[1].value === 99).toBe(true);
    } finally {
      if (fs.existsSync(tmpDir)) {
        try {
          fs.rmSync(tmpDir, {
            recursive: true,
            force: true,
            maxRetries: 10,
            retryDelay: 100,
          });
        } catch {
          // Ignore residual file lock cleanup errors on Windows
        }
      }
    }
  });

  it("runFuzz: honors in-source @settings when not overridden by .nano.json5 or caller", async () => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "agent-settings-test-")
    );
    try {
      const pyFile = path.join(tmpDir, "settings_test.py");
      fs.writeFileSync(
        pyFile,
        `def settings(**kwargs):
    def deco(fn):
        return fn
    return deco

@settings(max_examples=3, deadline=250)
def py_double(x: int) -> int:
    return x * 2
`
      );

      const res = await runFuzz({
        filePath: pyFile,
        functionName: "py_double",
      });

      expect(res.status).toBe("success");
      expect(res.totalTests).toBe(3);
      expect(res.rawResults?.env.options.maxTests).toBe(3);
      expect(res.rawResults?.env.options.fnTimeout).toBe(250);
    } finally {
      if (fs.existsSync(tmpDir)) {
        try {
          fs.rmSync(tmpDir, {
            recursive: true,
            force: true,
            maxRetries: 10,
            retryDelay: 100,
          });
        } catch {
          // Ignore residual file lock cleanup errors on Windows
        }
      }
    }
  });

  it("runFuzz: .nano.json5 options take precedence over in-source @settings", async () => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "agent-nano-precedence-")
    );
    try {
      const pyFile = path.join(tmpDir, "settings_override.py");
      const jsonFile = path.join(tmpDir, "settings_override.py.nano.json5");
      fs.writeFileSync(
        pyFile,
        `def settings(**kwargs):
    def deco(fn):
        return fn
    return deco

@settings(max_examples=50)
def py_double(x: int) -> int:
    return x * 2
`
      );

      fs.writeFileSync(
        jsonFile,
        JSON.stringify({
          version: "0.4.0",
          functions: {
            py_double: {
              options: {
                maxTests: 4,
              },
              validators: [],
              isVoid: false,
              tests: {},
            },
          },
        })
      );

      const res = await runFuzz({
        filePath: pyFile,
        functionName: "py_double",
      });

      expect(res.status).toBe("success");
      expect(res.totalTests).toBe(4);
      expect(res.rawResults?.env.options.maxTests).toBe(4);
    } finally {
      if (fs.existsSync(tmpDir)) {
        try {
          fs.rmSync(tmpDir, {
            recursive: true,
            force: true,
            maxRetries: 10,
            retryDelay: 100,
          });
        } catch {
          // Ignore residual file lock cleanup errors on Windows
        }
      }
    }
  });

  it("runFuzz: tool call options take precedence over both .nano.json5 and in-source @settings", async () => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "agent-caller-precedence-")
    );
    try {
      const pyFile = path.join(tmpDir, "caller_override.py");
      const jsonFile = path.join(tmpDir, "caller_override.py.nano.json5");
      fs.writeFileSync(
        pyFile,
        `def settings(**kwargs):
    def deco(fn):
        return fn
    return deco

@settings(max_examples=50)
def py_double(x: int) -> int:
    return x * 2
`
      );

      fs.writeFileSync(
        jsonFile,
        JSON.stringify({
          version: "0.4.0",
          functions: {
            py_double: {
              options: {
                maxTests: 20,
              },
              validators: [],
              isVoid: false,
              tests: {},
            },
          },
        })
      );

      const res = await runFuzz({
        filePath: pyFile,
        functionName: "py_double",
        maxTests: 2,
      });

      expect(res.status).toBe("success");
      expect(res.totalTests).toBe(2);
      expect(res.rawResults?.env.options.maxTests).toBe(2);
    } finally {
      if (fs.existsSync(tmpDir)) {
        try {
          fs.rmSync(tmpDir, {
            recursive: true,
            force: true,
            maxRetries: 10,
            retryDelay: 100,
          });
        } catch {
          // Ignore residual file lock cleanup errors on Windows
        }
      }
    }
  });

  it("runFuzz: exportSuite generates synthesized test suite with covering inputs", async () => {
    const result = await runFuzz({
      filePath: tsFixture,
      functionName: "testCoverageOneFile",
      maxTests: 20,
      suiteTimeout: 3000,
      exportSuite: true,
    });

    expect(result.status).toBe("success");
    expect(result.testSuiteCode).toBeDefined();
    expect(result.testSuiteCode).toContain("describe(");
    expect(result.testSuiteCode).toContain("testCoverageOneFile");
    expect(result.summaryText).toContain(
      "Synthesized Branch-Covering Test Suite"
    );
  });

  it("runFuzz: exportFilePath writes synthesized test suite directly to file", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-export-test-"));
    try {
      const outTestFile = path.join(tmpDir, "generated.test.ts");
      const result = await runFuzz({
        filePath: tsFixture,
        functionName: "testCoverageOneFile",
        maxTests: 20,
        suiteTimeout: 3000,
        exportFilePath: outTestFile,
      });

      expect(result.testSuiteFilePath).toBe(outTestFile);
      expect(fs.existsSync(outTestFile)).toBe(true);
      const content = fs.readFileSync(outTestFile, "utf8");
      expect(content).toContain("testCoverageOneFile");
      expect(result.summaryText).toContain(outTestFile);
    } finally {
      if (fs.existsSync(tmpDir)) {
        try {
          fs.rmSync(tmpDir, {
            recursive: true,
            force: true,
            maxRetries: 10,
            retryDelay: 100,
          });
        } catch {
          // Ignore residual file lock cleanup errors on Windows
        }
      }
    }
  });

  it("runFuzz: cancel", async () => {
    let cancelCalled = false;
    const result = await runFuzz(
      {
        filePath: tsFixture,
        functionName: "testStandardVoidReturnUndefined",
        maxTests: 1000,
        suiteTimeout: 5000,
      },
      () => {
        cancelCalled = true;
        return true;
      }
    );

    expect(cancelCalled).toBe(true);
    expect(result.status).toBe("cancelled");
    expect(result.summaryText).toContain("Cancelled");
  });

  it("runFuzz: error", async () => {
    const result = await runFuzz({
      filePath: tsFixture,
      functionName: "nonexistentFunction_12345",
      maxTests: 5,
    });

    expect(result.status).toBe("error");
    expect(result.summaryText).toContain("❌ NaNofuzz Error");
  });

  it("formatFuzzResult: preserves accurate counts from stats when passing results are omitted", async () => {
    const program = ProgramFactory.fromFile(tsFixture);
    const fnDef = program.functions["testStandardVoidReturnUndefined"];
    const statsManager = new FuzzStats(
      getDefaultFuzzOptions(),
      fnDef,
      [],
      [],
      [],
      {
        engine: "auto",
        workers: "auto",
        outputResults: "failures",
        precompile: false,
      }
    );

    const mockResults = statsManager.results;
    mockResults.stopReason = FuzzStopReason.MAXTESTS;
    mockResults.stats.counters.passedTests = 99;
    mockResults.stats.counters.failedTests = 1;
    mockResults.stats.counters.inputsInjected = 4;
    mockResults.stats.generators.AiInputGenerator.counters.dupesGenerated = 4;
    mockResults.stats.generators.MutationInputGenerator.counters.dupesGenerated = 2;
    mockResults.stats.generators.RandomInputGenerator.counters.dupesGenerated = 3;
    mockResults.stats.generators.UserInputGenerator.counters.dupesGenerated = 1;
    mockResults.stats.outcomes.total = 100;
    mockResults.stats.outcomes.categories.ok = 99;
    mockResults.stats.outcomes.categories.exception = 1;
    mockResults.stats.outcomes.exceptions = 1;

    const testResult: FuzzTestResult = {
      pinned: false,
      inputGenerated: {
        value: [{ tag: "ArgValueTypeWrapped", value: 42 }],
        source: { type: "generator", generator: "RandomInputGenerator" },
        tick: 0,
      },
      input: [
        {
          name: "0",
          offset: 0,
          value: 42,
          origin: { type: "generator", generator: "RandomInputGenerator" },
        },
      ],
      output: [],
      exception: true,
      exceptionDetails: { name: "Error", message: "kaboom" },
      timeout: false,
      passedImplicit: "fail",
      passedHuman: "unknown",
      passedValidator: "unknown",
      passedValidators: [],
      harnessErrors: [],
      timers: { gen: 1, transform: 0, run: 5 },
      category: "exception",
      interestingReasons: [],
    };
    mockResults.results = [testResult];

    const formatted = await formatFuzzResult(
      mockResults,
      tsFixture,
      "testStandardVoidReturnUndefined"
    );
    expect(formatted.totalTests).toBe(100);
    expect(formatted.passedTests).toBe(99);
    expect(formatted.failedTests).toBe(1);
    expect(formatted.exceptions).toBe(1);
    expect(formatted.status).toBe("counterexample_found");
    expect(formatted.counterexamples.length).toBe(1);
    expect(formatted.generators?.seedInputs).toBe(4);
    expect(formatted.generators?.aiDuplicates).toBe(4);
    expect(formatted.generators?.mutationDuplicates).toBe(2);
    expect(formatted.generators?.randomDuplicates).toBe(3);
    expect(formatted.generators?.userDuplicates).toBe(1);
    expect(formatted.summaryText).toContain(
      "failing input out of **100** tests"
    );
    expect(formatted.summaryText).toContain("**Seed Inputs**: **4** inputs");
  });

  it("summary: diagnostics guidance", () => {
    const summary = buildSummaryMarkdown({
      status: "success",
      filePath: tsFixture,
      functionName: "testFn",
      language: "typescript",
      toolVersion: "NaNofuzz v0.4.0",
      totalTests: 10,
      passedTests: 10,
      failedTests: 0,
      erroredTests: 0,
      timeouts: 0,
      exceptions: 0,
      counterexamples: [],
      diagnostics: [
        "AI input generation is enabled, but no AI model provider is configured.",
      ],
    });

    expect(summary).toContain("Diagnostics & Guidance");
    expect(summary).toContain(
      "Executed **10** test inputs without encountering exceptions, timeouts, or oracle failures."
    );
    expect(summary).toContain("AI input generation is enabled");
  });

  it("summary: generators and origin", () => {
    const summary = buildSummaryMarkdown({
      status: "counterexample_found",
      filePath: tsFixture,
      functionName: "testFn",
      language: "typescript",
      toolVersion: "NaNofuzz v0.4.0",
      totalTests: 100,
      passedTests: 99,
      failedTests: 1,
      erroredTests: 0,
      timeouts: 0,
      exceptions: 0,
      primaryCounterexample: {
        input: [{ name: "x", offset: 0, value: 42 }],
        category: "badValue",
        exception: false,
        timeout: false,
        passedImplicit: "fail",
        passedHuman: "unknown",
        passedValidator: "unknown",
        shrunk: false,
        origin: "AI (copilot)",
      },
      counterexamples: [],
      generators: {
        aiInputs: 20,
        aiQueriesSent: 1,
        aiDuplicates: 3,
        mutationInputs: 30,
        mutationDuplicates: 2,
        randomInputs: 50,
        randomDuplicates: 4,
        userInputs: 1,
        userDuplicates: 1,
        seedInputs: 1,
      },
    });

    expect(summary).toContain("Generator Breakdown");
    expect(summary).toContain(
      "Fuzzing identified **1** failing input out of **100** tests."
    );
    expect(summary).toContain("- 🌱 **Seed Inputs**: **1** input");
    expect(summary).toContain(
      "- 🤖 **AI Generator**: **20** inputs (**3** were duplicates; **1** model query)"
    );
    expect(summary).toContain(
      "- 🧬 **Mutation Generator**: **30** inputs (**2** were duplicates)"
    );
    expect(summary).toContain(
      "- 🎲 **Random Generator**: **50** inputs (**4** were duplicates)"
    );
    expect(summary).toContain(
      "- 👤 **User Generator**: **1** input (**1** was a duplicate)"
    );
    expect(summary.indexOf("Seed Inputs")).toBeLessThan(
      summary.indexOf("AI Generator")
    );
    expect(summary.indexOf("AI Generator")).toBeLessThan(
      summary.indexOf("Mutation Generator")
    );
    expect(summary.indexOf("Mutation Generator")).toBeLessThan(
      summary.indexOf("Random Generator")
    );
    expect(summary.indexOf("Random Generator")).toBeLessThan(
      summary.indexOf("User Generator")
    );
    expect(summary).toContain("Input Source");
    expect(summary).toContain("AI (copilot)");
  });

  it("runFuzz: enableCopilotAi piggybacks when provider is disabled and restores config", async () => {
    Config.override("nanofuzz.ai.provider", "disabled");
    Config.override("nanofuzz.ai.model", "");
    Config.override("nanofuzz.ai.vendor", "");

    const result = await runFuzz({
      filePath: tsFixture,
      functionName: "testStandardVoidReturnUndefined",
      maxTests: 5,
      suiteTimeout: 2000,
      enableCopilotAi: true,
      model: "gemini-3.7-flash",
      vendor: "google",
    });

    expect(result.status).toBe("success");
    expect(Config.get("nanofuzz.ai.provider", "disabled")).toBe("disabled");
    expect(Config.get("nanofuzz.ai.model", "")).toBe("");
    expect(Config.get("nanofuzz.ai.vendor", "")).toBe("");
  });

  it("resolveFilePath: relative and file URI", () => {
    const abs = resolveFilePath(tsFixture);
    expect(abs).toBe(tsFixture);

    const rel = resolveFilePath(
      "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts"
    );
    expect(rel).toBe(tsFixture);

    const fileUri = resolveFilePath(`file://${tsFixture}`);
    expect(fileUri).toBe(tsFixture);
  });

  it("llm: copilot provider config", () => {
    Config.override("nanofuzz.ai.provider", "copilot");
    expect(LlmAdapter.isConfigured()).toBe(true);
    const adapter = new LlmAdapter();
    expect(adapter.id).toContain("v=copilot");
    expect(LlmAdapter.getMaxOutputTokens()).toBe(4096);
  });

  it("synthesis: generates validator, transformer, and generator templates for targets", async () => {
    const list = await listTargets(tsFixture);
    const targetFn = list.functions.find(
      (f) => f.name === "testStandardVoidReturnUndefined"
    );
    expect(targetFn).toBeDefined();
    expect(targetFn?.validatorTemplate).toContain(
      "testStandardVoidReturnUndefinedValidator"
    );
    expect(targetFn?.transformerTemplate).toContain(
      "testStandardVoidReturnUndefinedTransformer"
    );
    expect(targetFn?.generatorTemplate).toContain(
      "testStandardVoidReturnUndefinedGenerator"
    );

    const program = ProgramFactory.fromFile(tsFixture);
    const fnDef = program.functions["testStandardVoidReturnUndefined"];
    const valSkel = synthesizeValidator(fnDef, "typescript", [
      "testStandardVoidReturnUndefinedValidator",
    ]);
    expect(valSkel.name).toBe("testStandardVoidReturnUndefinedValidator1");
    expect(valSkel.skeleton).toContain(
      "testStandardVoidReturnUndefinedValidator1"
    );
    expect(valSkel.fullTemplate).toContain("FuzzTestResult");
    expect(valSkel.fullTemplate).toContain("@nanofuzz/runtime");

    const transSkel = synthesizeTransformer(fnDef, "typescript", [
      "testStandardVoidReturnUndefinedTransformer",
    ]);
    expect(transSkel.name).toBe("testStandardVoidReturnUndefinedTransformer1");
    expect(transSkel.skeleton).toContain(
      "testStandardVoidReturnUndefinedTransformer1"
    );

    const genSkel = synthesizeUserGenerator(fnDef, "typescript", [
      "testStandardVoidReturnUndefinedGenerator",
    ]);
    expect(genSkel.name).toBe("testStandardVoidReturnUndefinedGenerator1");
    expect(genSkel.skeleton).toContain(
      "testStandardVoidReturnUndefinedGenerator1"
    );
  });

  it("formatLineRanges: formats individual and grouped lines", () => {
    expect(formatLineRanges([])).toBe("");
    expect(formatLineRanges([5])).toBe("5");
    expect(formatLineRanges([1, 2, 3, 5, 8, 9, 10])).toBe("1-3, 5, 8-10");
    expect(formatLineRanges([10, 2, 1, 3, 9, 8, 5])).toBe("1-3, 5, 8-10");
  });

  it("summary: coverage details including uncovered and partially covered lines", () => {
    const summary = buildSummaryMarkdown({
      status: "success",
      filePath: tsFixture,
      functionName: "testFn",
      language: "typescript",
      toolVersion: "NaNofuzz v0.4.0",
      totalTests: 10,
      passedTests: 10,
      failedTests: 0,
      erroredTests: 0,
      timeouts: 0,
      exceptions: 0,
      counterexamples: [],
      coverage: {
        statementsTotal: 20,
        statementsCovered: 15,
        statementCoveragePercent: 75,
        branchesTotal: 4,
        branchesCovered: 3,
        branchCoveragePercent: 75,
        functionsTotal: 2,
        functionsCovered: 2,
        functionCoveragePercent: 100,
        uncoveredLinesByFile: {
          [tsFixture]: [12, 13, 14, 25, 30],
        },
        partiallyCoveredLinesByFile: {
          [tsFixture]: [8, 15],
        },
      },
    });

    expect(summary).toContain("Code Coverage Summary");
    expect(summary).toContain("Statement Coverage: **75%**");
    expect(summary).toContain("- **Uncovered Lines**:");
    expect(summary).toContain("12-14, 25, 30");
    expect(summary).toContain("- **Partially Covered Lines**:");
    expect(summary).toContain("8, 15");
  });

  it("summary: coverage details including top untaken branches and functions", () => {
    const summary = buildSummaryMarkdown({
      status: "success",
      filePath: tsFixture,
      functionName: "testFn",
      language: "typescript",
      toolVersion: "NaNofuzz v0.4.0",
      totalTests: 10,
      passedTests: 10,
      failedTests: 0,
      erroredTests: 0,
      timeouts: 0,
      exceptions: 0,
      counterexamples: [],
      coverage: {
        statementsTotal: 20,
        statementsCovered: 15,
        statementCoveragePercent: 75,
        branchesTotal: 4,
        branchesCovered: 3,
        branchCoveragePercent: 75,
        functionsTotal: 2,
        functionsCovered: 2,
        functionCoveragePercent: 100,
        uncoveredLinesByFile: {
          [tsFixture]: [12, 13, 14],
        },
        frontierFunctions: [
          {
            functionName: "calculateDiscount",
            filePath: tsFixture,
            uncoveredLines: [12, 13],
            isFrontier: true,
          },
          {
            functionName: "unreachedHelper",
            filePath: tsFixture,
            uncoveredLines: [14],
            isFrontier: false,
          },
        ],
      },
    });

    expect(summary).toContain("- **Untaken Branches / Functions (Top 5)**:");
    expect(summary).toContain("`calculateDiscount` in");
    expect(summary).toContain("line(s) 12-13 (partially covered)");
    expect(summary).toContain("`unreachedHelper` in");
    expect(summary).toContain("line(s) 14 (unreached)");
  });

  it("runFuzz: captures coverage frontier functions and generator diagnostics", async () => {
    const result = await runFuzz({
      filePath: tsFixture,
      functionName: "testCoverageOneFile",
      maxTests: 5,
      suiteTimeout: 2000,
    });

    expect(result.coverage).toBeDefined();
    if (result.coverage?.frontierFunctions) {
      expect(result.coverage.frontierFunctions.length).toBeLessThanOrEqual(5);
      const first = result.coverage.frontierFunctions[0];
      expect(first.filePath).toBeDefined();
      expect(first.uncoveredLines.length).toBeGreaterThan(0);
    }
  });

  it("formats Virgil function signatures correctly", () => {
    const v3Src = `def add(a: int, b: float) -> int { return a; }`;
    const program = ProgramFactory.fromSource(() => v3Src, "virgil");
    const fnDef = program.functionsExported["add"];
    expect(fnDef).toBeDefined();

    const sig = formatFunctionSignature(fnDef, "virgil");
    expect(sig).toBe("def add(a: int, b: float) -> int");
  });
});
