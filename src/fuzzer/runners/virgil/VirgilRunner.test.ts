import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import * as ProgramFactory from "../../analysis/ProgramFactory";
import { RunnerFactory } from "../RunnerFactory";
import { VirgilRunner } from "./VirgilRunner";
import { VirgilHost } from "./VirgilHost";
import { FuzzEnv } from "../../Types";
import { ArgDef } from "../../analysis/ArgDef";
import { FunctionDef } from "../../analysis/FunctionDef";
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

  it("RunnerFactory returns VirgilRunner for .v3 modules", () => {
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
          tag: "value",
          value: "ok",
          seq: 0,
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
    "executes Virgil property validators when the PUT times out",
    async () => {
      const v3File = path.join(tempDir, "hanging.v3");
      fs.writeFileSync(
        v3File,
        `def hanging() -> void {
    while (true) {}
}

def hangingValidator(r: FuzzTestResult) -> bool {
    return r.is_timeout();
}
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
      expect(res.results[0].validators).toBeDefined();
      const valRes = res.results[0].validators!["hangingValidator"];
      expect(valRes).toBeDefined();
      expect(valRes.tag).toBe("value");
      if (valRes.tag === "value") {
        expect(valRes.value).toBe("pass");
      }

      await runner.onRunEnd();
    }
  );
});
