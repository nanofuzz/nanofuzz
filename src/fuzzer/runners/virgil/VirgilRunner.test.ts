import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { isCoverageHits } from "../../measures/CoverageMeasure";
import * as ProgramFactory from "../../analysis/ProgramFactory";
import { RunnerFactory } from "../RunnerFactory";
import { VirgilRunner } from "./VirgilRunner";
import { VirgilHost } from "./VirgilHost";
import { FuzzEnv } from "../../Types";
import { ArgDef } from "../../analysis/ArgDef";
import { FunctionDef } from "../../analysis/FunctionDef";
import { RandomInputGenerator } from "../../generators/RandomInputGenerator";
import * as Parser from "../../adapters/ParserAdapter";
import * as JSONN from "../../../Jsonn";

import { getDefaultFuzzExecutionOptions } from "../../FuzzerFactory";

function createRunnerTestEnv(
  fnDef: FunctionDef,
  validators: FuzzEnv["validators"] = []
): FuzzEnv {
  return {
    function: fnDef,
    options: {
      argDefaults: ArgDef.getDefaultOptions(),
      maxTests: 10,
      maxDupeInputs: 5,
      maxFailures: 0,
      fnTimeout: 500,
      suiteTimeout: 1000,
      useImplicit: true,
      useHuman: false,
      useProperty: validators.length > 0,
      useTransformer: false,
      measures: {
        CoverageMeasure: { enabled: true, weight: 1 },
        FailedTestMeasure: { enabled: true, weight: 1 },
      },
      generators: {
        RandomInputGenerator: { enabled: true },
        MutationInputGenerator: { enabled: false },
        AiInputGenerator: { enabled: false },
        UserInputGenerator: { enabled: false },
      },
    },
    executionOptions: getDefaultFuzzExecutionOptions(),
    validators,
    transformers: [],
    userGenerators: [],
  };
}

describe("fuzzer/runners/virgil/VirgilRunner: ", () => {
  let tempDir: string;

  beforeAll(async () => {
    await Parser.init();
  });

  beforeEach(() => {
    tempDir = fs.mkdtempSync(
      path.join(fs.realpathSync(os.tmpdir()), "nanofuzz-v3run-test-")
    );
  });

  afterEach(() => {
    if (fs.existsSync(tempDir)) {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    }
  });

  it("RunnerFactory returns VirgilRunner for .v3 modules", async () => {
    const v3File = path.join(tempDir, "test.v3");
    fs.writeFileSync(
      v3File,
      "def add(a: int, b: int) -> int { return a + b; }\n"
    );

    const program = ProgramFactory.fromFile(v3File, "virgil");
    const fnDef = program.functionsExported["add"];
    expect(fnDef).toBeDefined();

    const env = createRunnerTestEnv(fnDef);

    const runner = RunnerFactory(env, v3File, "add");
    expect(runner).toBeDefined();
    expect(runner instanceof VirgilRunner).toBeTrue();
    expect(runner.filename).toBe(v3File);
    expect(runner.name).toBe("add");
  });

  it("VirgilHost spawns child process with standard streams", () => {
    const host = new VirgilHost(process.execPath, [
      "-e",
      "setInterval(() => {}, 1000)",
    ]);
    expect(host.isActive).toBeTrue();
    host.kill();
    expect(host.isActive).toBeFalse();
  });

  (process.platform === "win32" ? xit : it)(
    "VirgilRunner lifecycle: onRunStart builds harness and initializes static coverage",
    async () => {
      const v3File = path.join(tempDir, "math.v3");
      fs.writeFileSync(
        v3File,
        `def clamp(x: int) -> int {
    if (x < 0) return 0;
    return x;
}\n`
      );

      const program = ProgramFactory.fromFile(v3File, "virgil");
      const fnDef = program.functionsExported["clamp"];
      const env = createRunnerTestEnv(fnDef);

      const runner = new VirgilRunner(v3File, "clamp", env);
      await runner.onRunStart();

      expect(runner.coverageInfo).toBeDefined();
      const cov =
        runner.coverageInfo![v3File] ??
        runner.coverageInfo![v3File.replace(/\\/g, "/")] ??
        runner.coverageInfo![fs.realpathSync(v3File)];
      expect(cov).toBeDefined();
      expect(Object.keys(cov.fnMap).length).toBe(1);
      expect(cov.fnMap["0"].name).toBe("clamp");
      expect(Object.keys(cov.branchMap).length).toBe(1);

      await runner.onRunEnd();
    }
  );

  (process.platform === "win32" ? xit : it)(
    "executes target function with v3c compiler",
    async () => {
      const v3File = path.join(tempDir, "compute.v3");
      fs.writeFileSync(
        v3File,
        `def square(n: int) -> int {
    return n * n;
}\n`
      );

      const program = ProgramFactory.fromFile(v3File, "virgil");
      const fnDef = program.functionsExported["square"];
      const env = createRunnerTestEnv(fnDef);

      const runner = new VirgilRunner(v3File, "square", env);
      await runner.onRunStart();
      const result = await runner.run([5], 1000);
      expect(result).toBeDefined();
      expect(result.runTime).toBeGreaterThan(0);
      await runner.onRunEnd();
    }
  );

  (process.platform === "win32" ? xit : it)(
    "round-trips nullary enum arguments and return values",
    async () => {
      const v3File = path.join(tempDir, "enum_roundtrip.v3");
      fs.writeFileSync(
        v3File,
        `enum Direction(rank: int) { North(1), South(2) }

def reverse(direction: Direction) -> Direction {
    if (direction == Direction.North) return Direction.South;
    return Direction.North;
} // fn: reverse
`
      );

      const program = ProgramFactory.fromFile(v3File, "virgil");
      const fnDef = program.functionsExported["reverse"];
      expect(fnDef).toBeDefined();
      const runner = new VirgilRunner(
        v3File,
        "reverse",
        createRunnerTestEnv(fnDef)
      );
      await runner.onRunStart();

      const result = await runner.run(["North"], 1000);
      expect(result.results[0].tag).toBe("value");
      if (result.results[0].tag === "value") {
        expect(result.results[0].value).toEqual("South");
      }

      await runner.onRunEnd();
    }
  );

  (process.platform === "win32" ? xit : it)(
    "fuzzes generated enum arguments through the compiled runner",
    async () => {
      const v3File = path.join(tempDir, "enum_fuzzing.v3");
      fs.writeFileSync(
        v3File,
        `enum Direction { North, South }

def reverse(direction: Direction) -> Direction {
    if (direction == Direction.North) return Direction.South;
    return Direction.North;
} // fn: reverse
`
      );

      const program = ProgramFactory.fromFile(v3File, "virgil");
      const fnDef = program.functionsExported["reverse"];
      expect(fnDef).toBeDefined();
      const inputGenerator = new RandomInputGenerator(
        fnDef.getArgDefs(),
        "enum-fuzz-regression"
      );
      const generatedInputs = Array.from(
        { length: 16 },
        () => inputGenerator.next().value[0].value
      );

      expect(generatedInputs.includes("North")).toBeTrue();
      expect(generatedInputs.includes("South")).toBeTrue();

      const runner = new VirgilRunner(
        v3File,
        "reverse",
        createRunnerTestEnv(fnDef)
      );
      await runner.onRunStart();
      for (const direction of generatedInputs) {
        const result = await runner.run([direction], 1000);
        expect(result.results[0].tag).toBe("value");
        if (result.results[0].tag === "value") {
          expect(result.results[0].value).toBe(
            direction === "North" ? "South" : "North"
          );
        }
      }
      await runner.onRunEnd();
    }
  );

  (process.platform === "win32" ? xit : it)(
    "executes functions taking a PRNG closure with and without seed",
    async () => {
      const v3File = path.join(tempDir, "prng_sample.v3");
      fs.writeFileSync(
        v3File,
        `def target(x: int) -> int {
    return x + 10;
}

def targetGenerator(prng: () -> float) -> (int,) {
    return (int.truncf(prng() * 100.0f),);
}\n`
      );

      const program = ProgramFactory.fromFile(v3File, "virgil");
      const fnDef = program.functionsExported["target"];
      expect(fnDef).toBeDefined();
      const env = createRunnerTestEnv(fnDef);

      const runner = new VirgilRunner(v3File, "targetGenerator", env);
      await runner.onRunStart();

      // Invocation with a seeded PRNG payload succeeds deterministically
      const res1 = await runner.run(
        [{ __nanofuzz_type: "prng", seed: "fixed_seed_abc" }],
        5000
      );
      expect(res1.results[0].tag).toBe("value");
      if (res1.results[0].tag === "value") {
        const arr = res1.results[0].value;
        expect(Array.isArray(arr)).toBeTrue();
        if (Array.isArray(arr) && arr.length > 0) {
          const val = arr[0];
          expect(typeof val).toBe("number");
          if (typeof val === "number") {
            expect(val).toBeGreaterThanOrEqual(0);
            expect(val).toBeLessThan(100);
          }
        }
      }

      const res2 = await runner.run(
        [{ __nanofuzz_type: "prng", seed: "fixed_seed_abc" }],
        5000
      );
      expect(res2.results[0].tag).toBe("value");
      if (res2.results[0].tag === "value" && res1.results[0].tag === "value") {
        expect(res2.results[0].value).toEqual(res1.results[0].value);
      }

      // Different seed produces different output
      const res3 = await runner.run(
        [{ __nanofuzz_type: "prng", seed: "different_seed_xyz" }],
        5000
      );
      expect(res3.results[0].tag).toBe("value");
      if (res3.results[0].tag === "value" && res1.results[0].tag === "value") {
        expect(res3.results[0].value).not.toEqual(res1.results[0].value);
      }

      // Invocation without a seed runs unseeded / default seed and succeeds
      const unseededRes = await runner.run([{}], 5000);
      expect(unseededRes.results[0].tag).toBe("value");
      if (unseededRes.results[0].tag === "value") {
        const arr = unseededRes.results[0].value;
        expect(Array.isArray(arr)).toBeTrue();
        if (Array.isArray(arr) && arr.length > 0) {
          const val = arr[0];
          expect(typeof val).toBe("number");
          if (typeof val === "number") {
            expect(val).toBeGreaterThanOrEqual(0);
            expect(val).toBeLessThan(100);
          }
        }
      }

      // Invocation with repetitions requests multiple values in a single response
      const batchRes = await runner.run(
        [{ __nanofuzz_type: "prng", seed: "fixed_seed_abc" }],
        5000,
        [],
        {},
        4
      );
      expect(batchRes.results.length).toBe(4);
      expect(batchRes.results[0].tag).toBe("value");
      if (batchRes.results[0].tag === "value") {
        expect(Array.isArray(batchRes.results[0].value)).toBeTrue();
      }
      // Each individual result item must have its own isolated, non-empty coverageData,
      // and identical deterministic calls must produce matching coverage snapshots.
      const firstCov = batchRes.results[0].coverageData;
      expect(firstCov).toBeDefined();
      expect(Object.keys(firstCov || {}).length).toBeGreaterThan(0);
      expect(isCoverageHits(firstCov)).toBeTrue();
      if (isCoverageHits(firstCov)) {
        const firstFileCov = Object.values(firstCov)[0];
        expect(firstFileCov.s["0"]).toBe(0);
        expect(firstFileCov.s["1"]).toBe(1);
      }
      for (let i = 0; i < batchRes.results.length; i++) {
        expect(batchRes.results[i].coverageData).toEqual(firstCov);
      }

      await runner.onRunEnd();
    }
  );

  it("propagate extra env variables into run request payload", async () => {
    const v3File = path.join(tempDir, "prov.v3");
    fs.writeFileSync(
      v3File,
      `def readProv() -> string {
    return "ok";
}\n`
    );

    const program = ProgramFactory.fromFile(v3File, "virgil");
    const fnDef = program.functionsExported["readProv"];
    const env = createRunnerTestEnv(fnDef);

    let sentBuffer: Buffer | undefined;

    class MockVirgilHost extends VirgilHost {
      public override get isActive(): boolean {
        return true;
      }
      public override sendMessage(buf: string | Buffer): void {
        sentBuffer = typeof buf === "string" ? Buffer.from(buf, "utf-8") : buf;
      }
      public override async getResponseBuffer(): Promise<Buffer> {
        const packed = JSONN.pack({
          results: [{ tag: "value", value: "ok" }],
          seq: 0,
          runTime: 1,
        });
        return Buffer.from(packed.buffer, packed.byteOffset, packed.byteLength);
      }
      public override kill(): void {}
    }

    class TestableVirgilRunner extends VirgilRunner {
      public setMockHost(host: VirgilHost): void {
        this._host = host;
      }
    }

    const runner = new TestableVirgilRunner(v3File, "readProv", env);
    const mockHost = new MockVirgilHost(process.execPath);
    runner.setMockHost(mockHost);

    const expectedProvenance = "SeedInput->Mutation[string-replaceOneChar]";
    const res = await runner.run([], 1000, [], {
      NANOFUZZ_PROVENANCE: expectedProvenance,
    });

    expect(res.results[0].tag).toBe("value");
    expect(sentBuffer).toBeDefined();
    const unpacked = JSONN.unpack<{
      seq: number;
      env?: Record<string, string>;
    }>(sentBuffer!);
    expect(unpacked.env).toBeDefined();
    expect(unpacked.env?.NANOFUZZ_PROVENANCE).toBe(expectedProvenance);
  });

  it("supervises crashed host: converts process exit with stderr into Panic error result", async () => {
    const v3File = path.join(tempDir, "crash.v3");
    fs.writeFileSync(v3File, "def crash() -> void {}\n");

    const program = ProgramFactory.fromFile(v3File, "virgil");
    const fnDef = program.functionsExported["crash"];
    const env = createRunnerTestEnv(fnDef);

    class CrashingHost extends VirgilHost {
      private _active = true;
      public override get isActive(): boolean {
        return this._active;
      }
      public override get exitCode(): number {
        return 139; // SIGSEGV
      }
      public override get stderr(): string {
        return "System.error: Array index out of bounds at crash.v3:1\n";
      }
      public override sendMessage(_buf: string | Buffer): void {}
      public override async getResponseBuffer(): Promise<Buffer> {
        this._active = false;
        throw new Error("Host pipe error: read ECONNRESET");
      }
      public override kill(): void {
        this._active = false;
      }
    }

    class TestableVirgilRunner extends VirgilRunner {
      public setMockHost(host: VirgilHost): void {
        this._host = host;
      }
    }

    const runner = new TestableVirgilRunner(v3File, "crash", env);
    const mockHost = new CrashingHost(process.execPath);
    runner.setMockHost(mockHost);

    const res = await runner.run([], 1000);
    expect(res.results[0].tag).toBe("error");
    if (res.results[0].tag === "error") {
      expect(res.results[0].name).toBe("Panic");
      expect(res.results[0].message).toContain("Array index out of bounds");
      expect(res.results[0].source).toBe("put");
    }
  });

  (process.platform === "win32" ? xit : it)(
    "coverage scope: restricts measured files to NANOFUZZ_COVERAGE_INCLUDE_FILES when set",
    async () => {
      const helperPath = path.join(tempDir, "helper.v3");
      const appPath = path.join(tempDir, "app.v3");

      fs.writeFileSync(helperPath, "def helper() -> int { return 1; }\n");
      fs.writeFileSync(appPath, "def run() -> int { return 2; }\n");

      try {
        process.env.NANOFUZZ_COVERAGE_INCLUDE_FILES = JSON.stringify([
          helperPath,
        ]);

        const program = ProgramFactory.fromFile(appPath, "virgil");
        const fnDef = program.functionsExported["run"];
        const env = createRunnerTestEnv(fnDef);

        const runner = new VirgilRunner(appPath, "run", env);
        await runner.onRunStart();
        const cov = runner.coverageInfo;
        await runner.onRunEnd();

        expect(cov).toBeDefined();
        if (cov) {
          const fileKeys = Object.keys(cov).map((p) => p.replace(/\\/g, "/"));
          expect(fileKeys.some((f) => f.includes("helper.v3"))).toBeTrue();
          expect(fileKeys.some((f) => f.includes("app.v3"))).toBeTrue();
        }
      } finally {
        delete process.env.NANOFUZZ_COVERAGE_INCLUDE_FILES;
      }
    }
  );

  (process.platform === "win32" ? xit : it)(
    "does not rerun Virgil validators after a host timeout",
    async () => {
      const v3File = path.join(tempDir, "hanging.v3");
      fs.writeFileSync(
        v3File,
        `def hanging() -> void {
    while (true) {}
}

def hangingValidator(r: FuzzTestResult) -> ValidatorResult {
    if (r.is_timeout()) return ValidatorResult.Pass;
    return ValidatorResult.Fail;
} // fn: hangingValidator
`
      );

      const program = ProgramFactory.fromFile(v3File, "virgil");
      const fnDef = program.functionsExported["hanging"];
      const validatorDef = program.functionsExported["hangingValidator"];
      const env = createRunnerTestEnv(fnDef, [validatorDef.getRef()]);

      const runner = new VirgilRunner(v3File, "hanging", env);
      await runner.onRunStart();

      const res = await runner.run([], 100, ["hangingValidator"]);
      expect(res.results[0].tag).toBe("timeout");
      expect(res.results[0].validators).toBeUndefined();

      await runner.onRunEnd();
    }
  );

  (process.platform === "win32" ? xit : it)(
    "executes Virgil property validators in multi-call batch mode",
    async () => {
      const v3File = path.join(tempDir, "greeting_val.v3");
      fs.writeFileSync(
        v3File,
        `def greeting(name: string) -> string {
    var prefix = "Hello ";
    var res = string.new(prefix.length + name.length);
    for (i < prefix.length) {
        res[i] = prefix[i];
    }
    for (j < name.length) {
        res[prefix.length + j] = name[j];
    }
    return res;
}

def greetingValidator(r: FuzzTestResult) -> ValidatorResult {
    var inStr = r.get_in_string(0);
    var outStr = r.get_out_string();
    if (outStr.length >= inStr.length) {
        var start = outStr.length - inStr.length;
        for (k < inStr.length) {
            if (outStr[start + k] != inStr[k]) return ValidatorResult.Fail;
        }
        return ValidatorResult.Pass;
    }
    return ValidatorResult.Fail;
} // fn: greetingValidator

def failValidator(r: FuzzTestResult) -> ValidatorResult {
    return ValidatorResult.Fail;
} // fn: failValidator

def unknownValidator(r: FuzzTestResult) -> ValidatorResult {
    return ValidatorResult.Unknown;
} // fn: unknownValidator
`
      );

      const program = ProgramFactory.fromFile(v3File, "virgil");
      const fnDef = program.functionsExported["greeting"];
      const validatorDef = program.functionsExported["greetingValidator"];
      const failValidatorDef = program.functionsExported["failValidator"];
      const unknownValidatorDef = program.functionsExported["unknownValidator"];
      const env = createRunnerTestEnv(fnDef, [
        validatorDef.getRef(),
        failValidatorDef.getRef(),
        unknownValidatorDef.getRef(),
      ]);

      const runner = new VirgilRunner(v3File, "greeting", env);
      await runner.onRunStart();

      const batchRes = await runner.run(
        ["Alice"],
        5000,
        ["greetingValidator", "failValidator", "unknownValidator"],
        {},
        3
      );
      expect(batchRes.results.length).toBe(3);
      for (let i = 0; i < batchRes.results.length; i++) {
        expect(batchRes.results[i].validators).toBeDefined();
        const v = batchRes.results[i].validators;
        if (v) {
          expect(v["greetingValidator"]).toEqual({
            tag: "value",
            value: ["pass"],
          });
          expect(v["failValidator"]).toEqual({
            tag: "value",
            value: ["fail"],
          });
          expect(v["unknownValidator"]).toEqual({
            tag: "value",
            value: ["unknown"],
          });
        }
      }

      // Batch run with varying output per repetition: call 1 returns "Hello Alice" (pass), call 2 returns "Wrong" (fail)
      const v3Varying = path.join(tempDir, "varying_val.v3");
      fs.writeFileSync(
        v3Varying,
        `var counter = 0;

def greeting(name: string) -> string {
    counter++;
    if (counter == 1) {
        var prefix = "Hello ";
        var res = string.new(prefix.length + name.length);
        for (i < prefix.length) {
            res[i] = prefix[i];
        }
        for (j < name.length) {
            res[prefix.length + j] = name[j];
        }
        return res;
    }
    return "Wrong";
}

def greetingValidator(r: FuzzTestResult) -> ValidatorResult {
    var inStr = r.get_in_string(0);
    var outStr = r.get_out_string();
    if (outStr.length >= inStr.length) {
        var start = outStr.length - inStr.length;
        for (k < inStr.length) {
            if (outStr[start + k] != inStr[k]) return ValidatorResult.Fail;
        }
        return ValidatorResult.Pass;
    }
      return ValidatorResult.Fail;
    } // fn: greetingValidator
`
      );

      const vProg = ProgramFactory.fromFile(v3Varying, "virgil");
      const vFnDef = vProg.functionsExported["greeting"];
      const vValDef = vProg.functionsExported["greetingValidator"];
      const vEnv = createRunnerTestEnv(vFnDef, [vValDef.getRef()]);
      const vRunner = new VirgilRunner(v3Varying, "greeting", vEnv);
      await vRunner.onRunStart();
      const vBatch = await vRunner.run(
        ["Alice"],
        5000,
        ["greetingValidator"],
        {},
        2
      );
      expect(vBatch.results.length).toBe(2);
      expect(vBatch.results[0].validators?.["greetingValidator"]).toEqual({
        tag: "value",
        value: ["pass"],
      });
      expect(vBatch.results[1].validators?.["greetingValidator"]).toEqual({
        tag: "value",
        value: ["fail"],
      });
      await vRunner.onRunEnd();

      await runner.onRunEnd();
    }
  );

  (process.platform === "win32" ? xit : it)(
    "subprocess crash recovery: respawns host on subsequent run after fatal process exit",
    async () => {
      const v3File = path.join(tempDir, "crash_recovery.v3");
      fs.writeFileSync(
        v3File,
        `def crashOrOk(shouldCrash: bool) -> string {
    if (shouldCrash) {
        System.error("FatalError", "fatal process abort\\n");
    }
    return "recovered";
}
`
      );

      const program = ProgramFactory.fromFile(v3File, "virgil");
      const fnDef = program.functionsExported["crashOrOk"];
      const env = createRunnerTestEnv(fnDef);

      const runner = new VirgilRunner(v3File, "crashOrOk", env);
      await runner.onRunStart();

      // First call causes fatal process termination
      const crashRes = await runner.run([true], 5000);
      expect(crashRes.results[0].tag).toBe("error");

      // Second call should automatically respawn host and succeed
      const okRes = await runner.run([false], 5000);
      expect(okRes.results[0].tag).toBe("value");
      if (okRes.results[0].tag === "value") {
        expect(okRes.results[0].value).toBe("recovered");
      }

      await runner.onRunEnd();
    }
  );

  xit("handles Virgil validator that hangs by isolating validator failure", async () => {
    const v3File = path.join(tempDir, "val_hang.v3");
    fs.writeFileSync(
      v3File,
      `def simple(x: int) -> int {
    return x;
}

def hangingVal(r: FuzzTestResult) -> ValidatorResult {
    while (true) {}
    return ValidatorResult.Pass;
} // fn: hangingVal
`
    );

    const program = ProgramFactory.fromFile(v3File, "virgil");
    const fnDef = program.functionsExported["simple"];
    const validatorDef = program.functionsExported["hangingVal"];
    const env = createRunnerTestEnv(fnDef, [validatorDef.getRef()]);

    const runner = new VirgilRunner(v3File, "simple", env);
    await runner.onRunStart();

    const res = await runner.run([5], 200, ["hangingVal"]);
    // PUT succeeded, but validator timed out
    expect(res.results[0].tag).toBe("value");
    expect(res.results[0].validators).toBeDefined();
    if (res.results[0].validators) {
      expect(res.results[0].validators["hangingVal"]).toEqual({
        tag: "timeout",
      });
    }

    await runner.onRunEnd();
  });

  xit("handles Virgil validator that panics by isolating validator error without failing PUT", async () => {
    const v3File = path.join(tempDir, "val_panic.v3");
    fs.writeFileSync(
      v3File,
      `def compute(x: int) -> int {
    return x + 1;
}

def crashingVal(r: FuzzTestResult) -> ValidatorResult {
    System.error("ValError", "crashing validator\\n");
    return ValidatorResult.Pass;
} // fn: crashingVal
`
    );

    const program = ProgramFactory.fromFile(v3File, "virgil");
    const fnDef = program.functionsExported["compute"];
    const validatorDef = program.functionsExported["crashingVal"];
    const env = createRunnerTestEnv(fnDef, [validatorDef.getRef()]);

    const runner = new VirgilRunner(v3File, "compute", env);
    await runner.onRunStart();

    const res = await runner.run([5], 5000, ["crashingVal"]);
    // PUT succeeded (tag: "value", value: 6), but validator crashed and should be isolated to tag: "error"
    expect(res.results[0].tag).toBe("value");
    if (res.results[0].tag === "value") {
      expect(res.results[0].value).toBe(6);
    }
    expect(res.results[0].validators).toBeDefined();
    if (res.results[0].validators) {
      expect(res.results[0].validators["crashingVal"]?.tag).toBe("error");
    }

    await runner.onRunEnd();
  });

  it("error when host returns empty or undefined or mismatched results", async () => {
    class MockVirgilHostPayload extends VirgilHost {
      private _payload: unknown;

      constructor(payload: unknown) {
        super(process.execPath, []);
        this._payload = payload;
      }

      public override get isActive(): boolean {
        return true;
      }

      public override sendMessage(_buf: string | Buffer): void {}

      public override async getResponseBuffer(): Promise<Buffer> {
        const packed = JSONN.pack(this._payload);
        return Buffer.from(packed.buffer, packed.byteOffset, packed.byteLength);
      }

      public override kill(): void {}
    }

    class TestableVirgilRunner extends VirgilRunner {
      public setMockHost(host: VirgilHost): void {
        this._host = host;
      }
    }

    const runner = new TestableVirgilRunner("dummy.v3", "compute");

    // host returns empty results []
    const mockHost1 = new MockVirgilHostPayload({
      seq: 0,
      runTime: 0,
      results: [],
    });
    runner.setMockHost(mockHost1);
    const resEmpty = await runner.run([1], 2000);
    expect(resEmpty.results.length).toBe(1);
    expect(resEmpty.results[0].tag).toBe("error");
    if (resEmpty.results[0].tag === "error") {
      expect(resEmpty.results[0].message).toContain(
        'Runner "compute" returned 0 results, expected 1'
      );
    }

    // host returns results === undefined
    const mockHost2 = new MockVirgilHostPayload({ seq: 1, runTime: 0 });
    runner.setMockHost(mockHost2);
    const resUndefined = await runner.run([1], 2000);
    expect(resUndefined.results.length).toBe(1);
    expect(resUndefined.results[0].tag).toBe("error");
    if (resUndefined.results[0].tag === "error") {
      expect(resUndefined.results[0].message).toContain(
        'Runner "compute" returned an invalid host response'
      );
    }

    // host returns mismatched repetition count (requested 4, returned 2)
    const mockHost3 = new MockVirgilHostPayload({
      seq: 2,
      runTime: 0,
      results: [
        { tag: "value", value: 1 },
        { tag: "value", value: 2 },
      ],
    });
    runner.setMockHost(mockHost3);
    const resMismatched = await runner.run([1], 2000, [], {}, 4);
    expect(resMismatched.results.length).toBe(1);
    expect(resMismatched.results[0].tag).toBe("error");
    if (resMismatched.results[0].tag === "error") {
      expect(resMismatched.results[0].message).toContain(
        'Runner "compute" returned 2 results, expected 4'
      );
    }
  });
});
