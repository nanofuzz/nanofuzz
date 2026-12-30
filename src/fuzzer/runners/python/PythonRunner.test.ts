import { PythonRunner } from "./PythonRunner";
import { PythonHost, PythonEnv } from "./PythonHost";
import { pythonModuleFor } from "./PythonModule";
import { RunnerResultItem } from "../Types";
import * as JSONN from "../../../Jsonn";
import { FuzzEnv, FuzzTestResult } from "../../Types";
import { FunctionDef } from "../../analysis/FunctionDef";
import {
  CoverageMeasure,
  isCoverageHits,
} from "../../measures/CoverageMeasure";
import { resultsStub as makeResultsStub } from "../../measures/CoverageMeasureTestHelper";
import { findInAncestor, normalizePathForKey } from "../../Util";
import { ArgDef } from "../../analysis/ArgDef";
import { ArgTag } from "../../analysis/Types";
import * as ProgramFactory from "../../analysis/ProgramFactory";
import * as Parser from "../../adapters/ParserAdapter";
import * as Config from "../../../Config";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { spawnSync } from "node:child_process";
import vscode from "vscode";
import { getDefaultFuzzExecutionOptions } from "../../FuzzerFactory";

describe("fuzzer/runners/PythonRunner", () => {
  beforeAll(async () => {
    await Parser.init();
  });

  afterEach(() => {
    Config.override("nanofuzz.fuzzer.coverageScope", "project static");
  });

  it("resolves python interpreter trying python3 first and python as fallback", () => {
    const spy = spyOn(PythonRunner, "canExecute");

    // Case 1: python3 works
    spy.and.callFake((bin: string) => bin === "python3");
    expect(PythonRunner.resolveInterpreter("python3")).toBe("python3");
    expect(PythonRunner.resolveInterpreter("python")).toBe("python3");

    // Case 2: python3 fails, python works
    spy.and.callFake((bin: string) => bin === "python");
    expect(PythonRunner.resolveInterpreter("python3")).toBe("python");
    expect(PythonRunner.resolveInterpreter("python")).toBe("python");

    // Case 3: venv path python3 fails, venv path python works
    spy.and.callFake((bin: string) => bin === "/venv/bin/python");
    expect(PythonRunner.resolveInterpreter("/venv/bin/python3")).toBe(
      "/venv/bin/python"
    );

    // Case 4: neither works, returns candidate
    spy.and.callFake(() => false);
    expect(PythonRunner.resolveInterpreter("python3")).toBe("python3");
  });

  /**
   * Verifies startup rejects an interpreter older than the supported minimum
   * before attempting to create the Python runner host.
   */
  it("rejects Python interpreters older than 3.13 before starting the host", async () => {
    const target = path.resolve("target.py");
    const pythonEnv = PythonRunner.envFor(target);
    spyOn(PythonRunner, "envFor").and.returnValue(pythonEnv);

    const runner = new (class extends PythonRunner {
      /**
       * Supplies a deterministic older version so the test does not depend on
       * which Python interpreters are installed on the machine.
       *
       * @returns The simulated interpreter version.
       */
      protected override _getPythonVersion(): string {
        return "3.12";
      }
    })(target, "fn");

    await expectAsync(runner.onRunStart()).toBeRejectedWithError(
      /Python runner requires Python 3\.13 or later.*Python 3\.12/
    );
  });

  it("runs programs with the interpreter selected in VS Code", () => {
    // A made-up interpreter, which `canExecute` accepts
    const selected = path.resolve("venv", "bin", "python");
    spyOn(PythonRunner, "canExecute").and.callFake((bin) => bin === selected);
    spyOn(vscode.extensions, "getExtension")
      .withArgs("ms-python.python")
      .and.returnValue(
        jasmine.createSpyObj<vscode.Extension<unknown>>("python", [], {
          isActive: true,
          exports: {
            environments: {
              getActiveEnvironmentPath: () => ({ path: selected }),
            },
          },
        })
      );
    PythonRunner.clearCache();
    try {
      expect(PythonRunner.envFor(path.resolve("target.py")).interpreter).toBe(
        selected
      );
    } finally {
      PythonRunner.clearCache();
    }
  });

  it("handles binary bytes inputs and outputs", async () => {
    const tmpDir = getTmpDir("nanofuzz-runner-");
    const pyPath = path.join(tmpDir, "binary_test.py");
    const pyCode = `
def process_bytes(data: bytes) -> bytes:
    assert isinstance(data, bytes), "data must be bytes"
    return data + b"!"
`;
    fs.writeFileSync(pyPath, pyCode);

    try {
      const srcCode = `
def process_bytes(data: bytes) -> bytes:
    pass
`;
      const program = ProgramFactory.fromSource(
        () => srcCode,
        "python",
        pyPath
      );
      const fnDef = program.functionsExported["process_bytes"];
      const env = createFuzzEnv(fnDef);

      const runner = new PythonRunner(pyPath, "process_bytes", env);
      await runner.onRunStart();

      const inputBytes = new Uint8Array([104, 101, 108, 108, 111]); // "hello"
      const res = await runner.run([inputBytes], 10000);

      await runner.onRunEnd();

      expect(res.results[0].tag).toBe("value");
      if (res.results[0].tag === "value") {
        expect(res.results[0].value).toEqual([104, 101, 108, 108, 111, 33]); // "hello!"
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
        // Ignore residual file lock cleanup errors on Windows
      }
    }
  });

  describe("imports", () => {
    type ProjectOptions = {
      pythonPath?: string[]; // relative directories for PYTHONPATH
    };

    /**
     * Writes `files` (path relative to a new temporary directory -> source),
     * sets up `options`, and calls `fn` with the temporary directory
     */
    async function withProject<T>(
      files: Record<string, string>,
      options: ProjectOptions,
      fn: (dir: string) => T | Promise<T>
    ): Promise<T> {
      const dir = getTmpDir("nanofuzz-imports-");
      const savedPythonPath = process.env.PYTHONPATH;
      try {
        for (const [file, code] of Object.entries(files)) {
          const filePath = path.join(dir, file);
          fs.mkdirSync(path.dirname(filePath), { recursive: true });
          fs.writeFileSync(filePath, code);
        }
        if (options.pythonPath) {
          process.env.PYTHONPATH = options.pythonPath
            .map((p) => path.join(dir, p))
            .join(path.delimiter);
        }
        PythonRunner.clearCache();
        return await fn(dir);
      } finally {
        if (savedPythonPath === undefined) {
          delete process.env.PYTHONPATH;
        } else {
          process.env.PYTHONPATH = savedPythonPath;
        }
        PythonRunner.clearCache();
        try {
          fs.rmSync(dir, {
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

    /**
     * Runs a function once in a new project made of `files` (see
     * `withProject`), and returns its result: e.g., with
     * `{ file: "mypkg/target.py", fn: "fn", args: [1] }`, runs `fn(1)` from
     * `mypkg/target.py`
     */
    async function runInProject(
      files: Record<string, string>,
      run: ProjectOptions & {
        file: string; // the file to import the function from
        fn: string; // the function's name
        args: unknown[]; // the function's arguments
        validators?: string[]; // property validators to run on its result
        timeout?: number; // per-run timeout in ms
      }
    ): Promise<RunnerResultItem> {
      return withProject(files, run, async (dir) => {
        const pyPath = path.join(dir, run.file);
        const program = ProgramFactory.fromSource(
          () => files[run.file],
          "python",
          pyPath
        );
        const env = createFuzzEnv(program.functionsExported[run.fn]);
        const runner = new PythonRunner(pyPath, run.fn, env);
        await runner.onRunStart();
        try {
          return (
            await runner.run(run.args, run.timeout ?? 10000, run.validators)
          ).results[0];
        } finally {
          await runner.onRunEnd();
        }
      });
    }

    function expectValue(result: RunnerResultItem, value: unknown) {
      expect(result.tag).withContext(JSON.stringify(result)).toBe("value");
      if (result.tag === "value") {
        expect(result.value).toEqual(value);
      }
    }

    /**
     * Source of a module that raises if imported as `name`: e.g., saved as
     * `mypkg/logging.py`, it fails the test if Python imports it in place of
     * the standard library's `logging`
     */
    const shadow = (name: string) =>
      `if __name__ == "${name}":
    raise ImportError(f"{__file__} shadowed the standard library's '{__name__}'")
`;

    it("imports the bundled runtime from build/runtime/python", async () => {
      const packageJson = findInAncestor(__dirname, "package.json");
      expect(packageJson).toBeDefined();
      const expectedRuntime = path.join(
        path.dirname(packageJson!),
        "build",
        "runtime",
        "python",
        "nanofuzz_runtime",
        "__init__.py"
      );
      const result = await runInProject(
        {
          "target.py": `import nanofuzz_runtime

def runtime_path() -> str:
    return nanofuzz_runtime.__file__
`,
        },
        { file: "target.py", fn: "runtime_path", args: [] }
      );
      expectValue(result, expectedRuntime);
    });

    it("runs programs whose package has a logging.py", async () => {
      // The runner host itself imports the standard library's `logging`, so it
      // would fail to start if it imported `mypkg/logging.py` instead
      const result = await runInProject(
        {
          "mypkg/__init__.py": "",
          "mypkg/logging.py": shadow("logging"),
          "mypkg/target.py": "def fn(x: int) -> int:\n    return x\n",
        },
        { file: "mypkg/target.py", fn: "fn", args: [1] }
      );
      expectValue(result, 1);
    });

    it("finds the interpreter's search path when the user's PYTHONPATH has a json.py", async () => {
      // NaNofuzz gets the search path by running Python. If that command
      // imported `json`, it would get the `json.py` below instead, fail, and
      // leave the search path empty, so `userlib` would be missing from it.
      await withProject(
        {
          "userlib/json.py": shadow("json"),
          "proj/target.py": "def fn() -> None:\n    pass\n",
        },
        { pythonPath: ["userlib"] },
        (dir) => {
          const paths = PythonRunner.envFor(
            path.join(dir, "proj", "target.py")
          ).paths.map((p) => normalizePathForKey(p));
          expect(paths).toContain(
            normalizePathForKey(path.join(dir, "userlib"))
          );
        }
      );
    });

    it("puts the source root first in the search path used to analyze imports", async () => {
      await withProject(
        {
          "mypkg/__init__.py": "",
          "mypkg/target.py": "def fn() -> None:\n    pass\n",
        },
        {},
        (dir) => {
          const paths = PythonRunner.envFor(
            path.join(dir, "mypkg", "target.py")
          ).paths.map((p) => normalizePathForKey(p));
          // The source root first, as the program is imported from it
          expect(paths[0]).toBe(normalizePathForKey(dir));
        }
      );
    });

    it("starts Python when the program's package has an encodings.py", async () => {
      // An `encodings` found before the standard library's stops Python from
      // starting
      const result = await runInProject(
        {
          "mypkg/__init__.py": "",
          "mypkg/encodings.py": shadow("encodings"),
          "mypkg/target.py": "def fn(x: int) -> int:\n    return x\n",
        },
        { file: "mypkg/target.py", fn: "fn", args: [1] }
      );
      expectValue(result, 1);
    });

    it("does not let modules of the program's package shadow the standard library", async () => {
      const result = await runInProject(
        {
          "mypkg/__init__.py": "",
          "mypkg/csv.py": shadow("csv"),
          "mypkg/target.py":
            "import csv\n\ndef fn(x: int) -> int:\n    return x\n",
        },
        { file: "mypkg/target.py", fn: "fn", args: [1] }
      );
      expectValue(result, 1);
    });

    it("supports relative imports in the program", async () => {
      const result = await runInProject(
        {
          "mypkg/__init__.py": "",
          "mypkg/helper.py": "def inc(x: int) -> int:\n    return x + 1\n",
          "mypkg/target.py": `from .helper import inc

def add_one(x: int) -> int:
    return inc(x)
`,
        },
        { file: "mypkg/target.py", fn: "add_one", args: [1] }
      );
      expectValue(result, 2);
    });

    it("loads the program once, even when imported by its package name", async () => {
      const result = await runInProject(
        {
          "mypkg/__init__.py": "",
          "mypkg/target.py": `import sys

def same_module(x: int) -> bool:
    import mypkg.target
    return mypkg.target is sys.modules[__name__]
`,
        },
        { file: "mypkg/target.py", fn: "same_module", args: [1] }
      );
      expectValue(result, true);
    });

    it("imports a package's __init__.py as the package", async () => {
      const result = await runInProject(
        {
          "mypkg/__init__.py": `def describe(x: int) -> str:
    return f"{__name__}:{x}"
`,
        },
        { file: "mypkg/__init__.py", fn: "describe", args: [1] }
      );
      expectValue(result, "mypkg:1");
    });

    it("imports the program's package first, before other copies on PYTHONPATH", async () => {
      const result = await runInProject(
        {
          "other/mypkg/__init__.py": "",
          "other/mypkg/target.py": `def describe(x: int) -> str:
    return "other copy"
`,
          "proj/mypkg/__init__.py": "",
          "proj/mypkg/target.py": `def describe(x: int) -> str:
    return "this copy"
`,
        },
        {
          file: "proj/mypkg/target.py",
          fn: "describe",
          args: [1],
          pythonPath: ["other", "proj"],
        }
      );
      expectValue(result, "this copy");
    });

    it("runs property validators of programs in packages", async () => {
      const result = await runInProject(
        {
          "mypkg/__init__.py": "",
          "mypkg/target.py": `def double(x: int) -> int:
    return x * 2

def doubleValidator(r) -> str:
    return "pass" if r["out"] == r["in"][0] * 2 else "fail"
`,
        },
        {
          file: "mypkg/target.py",
          fn: "double",
          args: [1],
          validators: ["doubleValidator"],
        }
      );
      expectValue(result, 2);
      expect(result.validators?.["doubleValidator"]).toEqual(
        jasmine.objectContaining({ tag: "value", value: ["pass"] })
      );
    });

    it("captures python assert statement and returns failure tuple with message", async () => {
      const result = await runInProject(
        {
          "pkg/__init__.py": "",
          "pkg/target.py": `def identity(x: int) -> int:
    return x

def assertValidator(r) -> str:
    assert r["out"] > 10, "out must be greater than 10"
    return "pass"

def tupleValidator(r):
    if r["out"] <= 10:
        return ("fail", "tuple fail explanation")
    return "pass"

def boolValidator(r) -> bool:
    return r["out"] > 10
`,
        },
        {
          file: "pkg/target.py",
          fn: "identity",
          args: [5],
          validators: ["assertValidator", "tupleValidator", "boolValidator"],
        }
      );
      expectValue(result, 5);
      expect(result.validators?.["assertValidator"]).toEqual(
        jasmine.objectContaining({
          tag: "value",
          value: ["fail", "out must be greater than 10"],
        })
      );
      expect(result.validators?.["tupleValidator"]).toEqual(
        jasmine.objectContaining({
          tag: "value",
          value: ["fail", "tuple fail explanation"],
        })
      );
      expect(result.validators?.["boolValidator"]).toEqual(
        jasmine.objectContaining({
          tag: "value",
          value: ["fail"],
        })
      );

      // Verify batch repetitions with failing validators
      await withProject(
        {
          "pkg/__init__.py": "",
          "pkg/target.py": `def identity(x: int) -> int:
    return x

def assertValidator(r) -> str:
    assert r["out"] > 10, "out must be greater than 10"
    return "pass"

def tupleValidator(r):
    if r["out"] <= 10:
        return ["fail", "tuple fail explanation"]
    return "pass"

def boolValidator(r):
    return r["out"] > 10
`,
        },
        {},
        async (dir) => {
          const pyPath = path.join(dir, "pkg/target.py");
          const program = ProgramFactory.fromFile(pyPath, "python");
          const env = createFuzzEnv(program.functionsExported["identity"]);
          const runner = new PythonRunner(pyPath, "identity", env);
          await runner.onRunStart();
          try {
            // Batch run where validators fail
            const batchFail = await runner.run(
              [5],
              10000,
              ["assertValidator", "tupleValidator", "boolValidator"],
              {},
              3
            );
            expect(batchFail.results.length).toBe(3);
            for (let i = 0; i < batchFail.results.length; i++) {
              expect(
                batchFail.results[i].validators?.["assertValidator"]
              ).toEqual(
                jasmine.objectContaining({
                  tag: "value",
                  value: ["fail", "out must be greater than 10"],
                })
              );
              expect(
                batchFail.results[i].validators?.["tupleValidator"]
              ).toEqual(
                jasmine.objectContaining({
                  tag: "value",
                  value: ["fail", "tuple fail explanation"],
                })
              );
              expect(
                batchFail.results[i].validators?.["boolValidator"]
              ).toEqual(
                jasmine.objectContaining({
                  tag: "value",
                  value: ["fail"],
                })
              );
            }

            // Batch run where validators pass
            const batchPass = await runner.run(
              [20],
              10000,
              ["assertValidator", "tupleValidator", "boolValidator"],
              {},
              3
            );
            expect(batchPass.results.length).toBe(3);
            for (let i = 0; i < batchPass.results.length; i++) {
              expect(
                batchPass.results[i].validators?.["assertValidator"]
              ).toEqual(
                jasmine.objectContaining({
                  tag: "value",
                  value: ["pass"],
                })
              );
              expect(
                batchPass.results[i].validators?.["tupleValidator"]
              ).toEqual(
                jasmine.objectContaining({
                  tag: "value",
                  value: ["pass"],
                })
              );
              expect(
                batchPass.results[i].validators?.["boolValidator"]
              ).toEqual(
                jasmine.objectContaining({
                  tag: "value",
                  value: ["pass"],
                })
              );
            }
          } finally {
            await runner.onRunEnd();
          }
        }
      );
    });

    it("runs property validators when Python target raises an exception", async () => {
      const result = await runInProject(
        {
          "pkg/__init__.py": "",
          "pkg/target.py": `def throws_on_negative(x: int) -> int:
    if x < 0:
        raise ValueError("negative value not allowed")
    return x * 2

def exn_validator(r) -> str:
    if r.get("exception"):
        details = r.get("exception_details") or {}
        if details.get("name") == "ValueError" and "negative value not allowed" in details.get("message", ""):
            return "pass"
        return "fail"
    return "pass" if r.get("out") >= 0 else "fail"

def direct_fail_validator(r) -> str:
    return "fail"

def direct_unknown_validator(r) -> str:
    return "unknown"
`,
        },
        {
          file: "pkg/target.py",
          fn: "throws_on_negative",
          args: [-5],
          validators: [
            "exn_validator",
            "direct_fail_validator",
            "direct_unknown_validator",
          ],
        }
      );

      expect(result.tag).toBe("error");
      expect(result.validators?.["exn_validator"]).toEqual(
        jasmine.objectContaining({
          tag: "value",
          value: ["pass"],
        })
      );
      expect(result.validators?.["direct_fail_validator"]).toEqual(
        jasmine.objectContaining({
          tag: "value",
          value: ["fail"],
        })
      );
      expect(result.validators?.["direct_unknown_validator"]).toEqual(
        jasmine.objectContaining({
          tag: "value",
          value: ["unknown"],
        })
      );
    });

    it("executes Python property validators when the PUT times out", async () => {
      const result = await runInProject(
        {
          "pkg/__init__.py": "",
          "pkg/target.py": `def hanging(x: int) -> int:
    while True:
        pass

def timeout_validator(r) -> str:
    return "pass" if r.get("timeout") else "fail"
`,
        },
        {
          file: "pkg/target.py",
          fn: "hanging",
          args: [1],
          validators: ["timeout_validator"],
          timeout: 100,
        }
      );

      expect(result.tag).toBe("timeout");
      expect(result.validators?.["timeout_validator"]).toEqual(
        jasmine.objectContaining({
          tag: "value",
          value: ["pass"],
        })
      );
    });

    it("reports a PUT timeout when the PUT catches Exception", async () => {
      const result = await runInProject(
        {
          "pkg/__init__.py": "",
          "pkg/target.py": `def catches_timeout() -> int:
    try:
        while True:
            pass
    except Exception:
        return 1
`,
        },
        {
          file: "pkg/target.py",
          fn: "catches_timeout",
          args: [],
          timeout: 100,
        }
      );

      expect(result.tag).toBe("timeout");
    });

    it("captures unhandled exception and timeout in Python property validator", async () => {
      const result = await runInProject(
        {
          "pkg/__init__.py": "",
          "pkg/target.py": `def identity(x: int) -> int:
    return x

def buggy_validator(r):
    return 1 / 0

def hanging_validator(r):
    while True:
        pass
`,
        },
        {
          file: "pkg/target.py",
          fn: "identity",
          args: [1],
          validators: ["buggy_validator", "hanging_validator"],
          timeout: 200,
        }
      );

      expectValue(result, 1);
      expect(result.validators?.["buggy_validator"]).toEqual(
        jasmine.objectContaining({
          tag: "error",
          name: "ZeroDivisionError",
        })
      );
      expect(result.validators?.["hanging_validator"]).toEqual(
        jasmine.objectContaining({
          tag: "timeout",
        })
      );
    });

    it("reports a missing source root of a module of a package", async () => {
      // NaNofuzz works out the source root (see `PythonModule`) and passes it
      // to the runner host. Without it (e.g., when started by hand), the
      // runner host cannot import a module of a package, so it says so right
      // away, rather than failing later with "No module named ...".
      await withProject(
        {
          "mypkg/__init__.py": "",
          "mypkg/target.py": "def fn() -> None:\n    pass\n",
        },
        {},
        (dir) => {
          const pyPath = path.join(dir, "mypkg", "target.py");
          const pythonEnv = PythonRunner.envFor(pyPath);
          const runnerHost = path.join(
            path.dirname(findInAncestor(__dirname, "package.json")!),
            "build",
            "extension",
            "PythonRunnerHost.py"
          );
          // The runner host's arguments, but no source root: the file, its
          // module name, the function, the coverage scope and direct imports
          const res = spawnSync(
            pythonEnv.interpreter,
            [runnerHost, pyPath, "mypkg.target", "fn", "project", "[]"],
            { env: pythonEnv.env, encoding: "utf8", timeout: 20000 }
          );
          // Like other errors while it starts, it reports this to NaNofuzz,
          // on stdout
          expect(res.stdout).toContain(
            "Missing source_root for 'mypkg.target', a module of a package"
          );
        }
      );
    });
  });

  // TODO: also add oxcaml runner and parity tests once OCaml/OxCaml support is added
  it("executes functions taking a PRNG callable with and without seed", async () => {
    const tmpDir = getTmpDir("nanofuzz-runner-");
    const pyPath = path.join(tmpDir, "prng_test.py");
    const pyCode = `
def sample(prng):
    return prng()
`;
    fs.writeFileSync(pyPath, pyCode);

    try {
      const srcCode = `
def sample(prng: int) -> float:
    pass
`;
      const program = ProgramFactory.fromSource(
        () => srcCode,
        "python",
        pyPath
      );
      const fnDef = program.functionsExported["sample"];
      const env = createFuzzEnv(fnDef);

      const runner = new PythonRunner(pyPath, "sample", env);
      await runner.onRunStart();

      // Invocation with a seeded PRNG payload succeeds deterministically
      const res1 = await runner.run(
        [{ __nanofuzz_type: "prng", seed: "fixed_seed_abc" }],
        5000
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
        5000
      );
      expect(res2.results[0].tag).toBe("value");
      if (res2.results[0].tag === "value" && res1.results[0].tag === "value") {
        expect(res2.results[0].value).toBe(res1.results[0].value);
      }

      // Invocation without a seed runs unseeded / pure random and succeeds
      const unseededRes = await runner.run([{ __nanofuzz_type: "prng" }], 5000);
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
        5000,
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
      // asserting the exact hit count for single-execution per repetition (s['0'] === 1, not accumulating).
      expect(batchRes.results.length).toBe(4);
      const firstCov = batchRes.results[0].coverageData;
      expect(firstCov).toBeDefined();
      for (let i = 0; i < batchRes.results.length; i++) {
        const itemCov = batchRes.results[i].coverageData;
        expect(itemCov).toBeDefined();
        expect(itemCov).toEqual(firstCov);
        expect(isCoverageHits(itemCov)).toBeTrue();
        if (isCoverageHits(itemCov)) {
          const fileCov = Object.values(itemCov)[0];
          expect(fileCov.s["1"]).toBe(1);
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
        // Ignore residual file lock cleanup errors on Windows
      }
    }
  });

  it("omits coverageData when coverage is disabled", async () => {
    const tmpDir = getTmpDir("nanofuzz-runner-");
    const pyPath = path.join(tmpDir, "nocov_test.py");
    const pyCode = `def add_nums(a: int, b: int) -> int:
    return a + b
`;
    fs.writeFileSync(pyPath, pyCode);

    try {
      const pgm = ProgramFactory.fromFile(pyPath);
      const fnDef = pgm.functionsExported["add_nums"];
      const env = createFuzzEnv(fnDef);
      env.options.measures.CoverageMeasure.enabled = false;
      const runner = new PythonRunner(pyPath, "add_nums", env);
      await runner.onRunStart();

      const res = await runner.run([1, 2], 5000, [], {}, 3);
      expect(res.results.length).toBe(3);
      for (const item of res.results) {
        expect(item.tag).toBe("value");
        expect(item.coverageData).toBeUndefined();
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
        // Ignore residual file lock cleanup errors on Windows
      }
    }
  });

  it("nested UUID inputs and outputs", async () => {
    const tmpDir = getTmpDir("nanofuzz-runner-");
    const pyPath = path.join(tmpDir, "uuid_test.py");
    const pyCode = `import uuid

def process_nested(uuids_list, obj_data, tuple_data, plain_str):
    assert all(isinstance(u, uuid.UUID) for u in uuids_list), "uuids_list elements must be uuid.UUID"
    assert isinstance(obj_data['id'], uuid.UUID), "obj_data['id'] must be uuid.UUID"
    assert isinstance(tuple_data[0], uuid.UUID), "tuple_data[0] must be uuid.UUID"
    assert isinstance(plain_str, str), "plain_str must remain str"
    return {
        "status": "ok",
        "returned_uuid": uuid.UUID("12345678-1234-4123-8123-123456789abc"),
        "returned_list": [uuid.UUID("87654321-4321-3214-3218-cba987654321")]
    }
`;
    fs.writeFileSync(pyPath, pyCode);

    try {
      const srcCode = `import uuid
from typing import TypedDict, List, Tuple

class UserObj(TypedDict):
    id: uuid.UUID

def process_nested(uuids_list: list[uuid.UUID], obj_data: UserObj, tuple_data: tuple[uuid.UUID, int], plain_str: str):
    pass
`;
      const program = ProgramFactory.fromSource(
        () => srcCode,
        "python",
        pyPath
      );
      const fnDef = program.functionsExported["process_nested"];
      const env = createFuzzEnv(fnDef);

      const runner = new PythonRunner(pyPath, "process_nested", env);
      await runner.onRunStart();

      const uuidStr1 = "12345678-1234-4123-8123-123456789abc";
      const uuidStr2 = "87654321-4321-3214-3218-cba987654321";
      const hexNotUuid = "12345678123441238123123456789abc";

      const res = await runner.run(
        [[uuidStr1, uuidStr2], { id: uuidStr1 }, [uuidStr2, 42], hexNotUuid],
        10000
      );

      await runner.onRunEnd();

      expect(res.results[0].tag).toBe("value");
      if (res.results[0].tag === "value") {
        expect(res.results[0].value).toEqual({
          status: "ok",
          returned_uuid: "12345678-1234-4123-8123-123456789abc",
          returned_list: ["87654321-4321-3214-3218-cba987654321"],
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
        // Ignore residual file lock cleanup errors on Windows
      }
    }
  });

  it("set & frozenset inputs and outputs", async () => {
    const tmpDir = getTmpDir("nanofuzz-runner-");
    const pyPath = path.join(tmpDir, "set_test.py");
    const pyCode = `from typing import FrozenSet

def process_sets(s_data: set[int], f_data: FrozenSet[str]):
    assert isinstance(s_data, set), "s_data must be a python set"
    assert isinstance(f_data, frozenset), "f_data must be a python frozenset"
    return {
        "set_res": {x * 2 for x in s_data},
        "frozenset_res": frozenset(x.upper() for x in f_data)
    }
`;
    fs.writeFileSync(pyPath, pyCode);

    try {
      const srcCode = `from typing import FrozenSet

def process_sets(s_data: set[int], f_data: FrozenSet[str]):
    pass
`;
      const program = ProgramFactory.fromSource(
        () => srcCode,
        "python",
        pyPath
      );
      const fnDef = program.functionsExported["process_sets"];
      const env = createFuzzEnv(fnDef);

      const runner = new PythonRunner(pyPath, "process_sets", env);
      await runner.onRunStart();

      const inputSet = new Set([1, 2, 3]);
      const inputFrozenSet = new Set(["a", "b"]);

      const res = await runner.run([inputSet, inputFrozenSet], 10000);

      await runner.onRunEnd();

      expect(res.results[0].tag).toBe("value");
      if (res.results[0].tag === "value") {
        const val = res.results[0].value;
        if (
          val !== null &&
          typeof val === "object" &&
          "set_res" in val &&
          "frozenset_res" in val &&
          Array.isArray(val.set_res) &&
          Array.isArray(val.frozenset_res)
        ) {
          expect(new Set(val.set_res)).toEqual(new Set([2, 4, 6]));
          expect(new Set(val.frozenset_res)).toEqual(new Set(["A", "B"]));
        } else {
          fail("Expected object with set_res and frozenset_res arrays");
        }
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
        // Ignore residual file lock cleanup errors on Windows
      }
    }
  });

  it("handles tuple arguments, dict with numeric keys, and non-string dict return keys", async () => {
    const tmpDir = getTmpDir("nanofuzz-runner-");
    const pyPath = path.join(tmpDir, "tuple_dict_test.py");
    const pyCode = `
def process_data(t: tuple[int, str], d: dict[int, str]):
    assert isinstance(t, tuple), "t must be a tuple"
    assert all(isinstance(k, int) for k in d.keys()), "d keys must be int"
    return {
        10: "ten",
        20: "twenty"
    }
`;
    fs.writeFileSync(pyPath, pyCode);

    try {
      const srcCode = `
def process_data(t: tuple[int, str], d: dict[int, str]):
    pass
`;
      const program = ProgramFactory.fromSource(
        () => srcCode,
        "python",
        pyPath
      );
      const fnDef = program.functionsExported["process_data"];
      const env = createFuzzEnv(fnDef);

      const runner = new PythonRunner(pyPath, "process_data", env);
      await runner.onRunStart();

      const res = await runner.run(
        [[10, "foo"], { "1": "one", "2": "two" }],
        10000
      );

      await runner.onRunEnd();

      expect(res.results[0].tag).toBe("value");
      if (res.results[0].tag === "value") {
        expect(res.results[0].value).toEqual({
          "10": "ten",
          "20": "twenty",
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
        // Ignore residual file lock cleanup errors on Windows
      }
    }
  });

  it("handles NaN and Infinity float numbers passed as strings", async () => {
    const tmpDir = getTmpDir("nanofuzz-runner-");
    const pyPath = path.join(tmpDir, "float_test.py");
    const pyCode = `import math

def process_floats(nan_val: float, inf_val: float) -> dict:
    assert isinstance(nan_val, float), "nan_val must be float"
    assert math.isnan(nan_val), "nan_val must be NaN"
    assert isinstance(inf_val, float), "inf_val must be float"
    assert math.isinf(inf_val), "inf_val must be Infinity"
    return {"nan": nan_val, "inf": inf_val}
`;
    fs.writeFileSync(pyPath, pyCode);

    try {
      const srcCode = `
def process_floats(nan_val: float, inf_val: float):
    pass
`;
      const program = ProgramFactory.fromSource(
        () => srcCode,
        "python",
        pyPath
      );
      const fnDef = program.functionsExported["process_floats"];
      const env = createFuzzEnv(fnDef);

      const runner = new PythonRunner(pyPath, "process_floats", env);
      await runner.onRunStart();

      const res = await runner.run(["NaN", "Infinity"], 10000);

      await runner.onRunEnd();

      expect(res.results[0].tag).toBe("value");
      if (res.results[0].tag === "value") {
        const val = res.results[0].value;
        if (
          val !== null &&
          typeof val === "object" &&
          "nan" in val &&
          "inf" in val
        ) {
          expect(Number.isNaN(val.nan)).toBeTrue();
          expect(val.inf).toBe(Infinity);
        } else {
          fail("Expected object with nan and inf properties");
        }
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
        // Ignore residual file lock cleanup errors on Windows
      }
    }
  });

  it("converts generated 0 to an int in Python if numInteger and float otherwise", async () => {
    const tmpDir = getTmpDir("nanofuzz-runner-zero-");
    const pyPath = path.join(tmpDir, "zero_test.py");
    const pyCode = `
def check_zero_types(int_val: int, float_val: float) -> dict:
    return {
        "int_type": type(int_val).__name__,
        "float_type": type(float_val).__name__,
        "int_is_int": type(int_val) is int,
        "int_is_float": type(int_val) is float,
        "float_is_int": type(float_val) is int,
        "float_is_float": type(float_val) is float,
    }
`;
    fs.writeFileSync(pyPath, pyCode);

    try {
      const program = ProgramFactory.fromSource(() => pyCode, "python", pyPath);
      const fnDef = program.functionsExported["check_zero_types"];
      const env = createFuzzEnv(fnDef);

      const args = fnDef.getArgDefs();
      expect(args[0].getType()).toBe(ArgTag.NUMBER);
      expect(args[0].getOptions().numInteger).toBe(true);
      expect(args[1].getType()).toBe(ArgTag.NUMBER);
      expect(args[1].getOptions().numInteger).toBe(false);

      const runner = new PythonRunner(pyPath, "check_zero_types", env);
      await runner.onRunStart();

      // Passing generated 0 for both arguments:
      // When numInteger is true -> int in Python (0)
      // When numInteger is false (otherwise) -> float in Python (0.0)
      const res = await runner.run([0, 0], 10000);

      expect(res.results[0].tag).toBe("value");
      if (res.results[0].tag === "value") {
        expect(res.results[0].value).toEqual({
          int_type: "int",
          float_type: "float",
          int_is_int: true,
          int_is_float: false,
          float_is_int: false,
          float_is_float: true,
        });
      }

      // Toggling numInteger on NaNofuzz ArgDef options: first arg becomes float, second becomes int
      args[0].setOptions({ numInteger: false });
      args[1].setOptions({ numInteger: true });

      const resToggled = await runner.run([0, 0], 10000);
      expect(resToggled.results[0].tag).toBe("value");
      if (resToggled.results[0].tag === "value") {
        expect(resToggled.results[0].value).toEqual({
          int_type: "float",
          float_type: "int",
          int_is_int: false,
          int_is_float: true,
          float_is_int: true,
          float_is_float: false,
        });
      }

      // When both have numInteger: false, both become float in Python
      args[0].setOptions({ numInteger: false });
      args[1].setOptions({ numInteger: false });

      const resBothFloat = await runner.run([0, 0], 10000);
      expect(resBothFloat.results[0].tag).toBe("value");
      if (resBothFloat.results[0].tag === "value") {
        expect(resBothFloat.results[0].value).toEqual({
          int_type: "float",
          float_type: "float",
          int_is_int: false,
          int_is_float: true,
          float_is_int: false,
          float_is_float: true,
        });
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
        // Ignore residual file lock cleanup errors on Windows
      }
    }
  });

  it("skips coverage collection when coverage is disabled", async () => {
    const tmpDir = getTmpDir("nanofuzz-runner-");
    const pyPath = path.join(tmpDir, "nocov_test.py");
    const pyCode = `
def add_one(x: int) -> int:
    return x + 1
`;
    fs.writeFileSync(pyPath, pyCode);

    try {
      const program = ProgramFactory.fromSource(() => pyCode, "python", pyPath);
      const fnDef = program.functionsExported["add_one"];
      const env = createFuzzEnv(fnDef);
      env.options.measures.CoverageMeasure.enabled = false;

      const runner = new PythonRunner(pyPath, "add_one", env);
      await runner.onRunStart();

      const res = await runner.run([5], 10000);
      await runner.onRunEnd();

      expect(res.results[0].tag).toBe("value");
      expect(runner.coverageInfo).toBeUndefined();
    } finally {
      try {
        fs.rmSync(tmpDir, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 100,
        });
      } catch {
        // Ignore
      }
    }
  });

  it("timeouts with partial coverage", async () => {
    const tmpDir = getTmpDir("nanofuzz-runner-");
    const pyPath = path.join(tmpDir, "timeout_test.py");
    const pyCode = `
def loop_timeout(n: int) -> int:
    a = 1
    if n > 0:
        while True:
            pass
    b = 2
    return a + b
`;
    fs.writeFileSync(pyPath, pyCode);

    try {
      const srcCode = `
def loop_timeout(n: int) -> int:
    pass
`;
      const program = ProgramFactory.fromSource(
        () => srcCode,
        "python",
        pyPath
      );
      const fnDef = program.functionsExported["loop_timeout"];
      const env = createFuzzEnv(fnDef);

      const runner = new PythonRunner(pyPath, "loop_timeout", env);
      await runner.onRunStart();

      // First run times out in-host
      const initialPid = runner.pid;
      const timeoutRes = await runner.run([5], 100);
      expect(timeoutRes.results[0].tag).toBe("timeout");
      expect(runner.restarts.length).toBe(0);
      expect(runner.pid).toBe(initialPid);
      expect(runner.coverageInfo).toBeDefined();

      // Second run after timeout reuses same host and succeeds
      const fastRes = await runner.run([0], 0);
      expect(fastRes.results[0].tag).toBe("value");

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
        // Ignore
      }
    }
  });

  it("handles hanging property validator with in-host timeout without restarting process", async () => {
    const tmpDir = getTmpDir("nanofuzz-runner-val-timeout-");
    const pyPath = path.join(tmpDir, "val_timeout_test.py");
    const pyCode = `
def add_one(n: int) -> int:
    return n + 1

def add_oneValidator(r) -> str:
    while True:
        pass
    return "pass"
`;
    fs.writeFileSync(pyPath, pyCode);

    try {
      const srcCode = `
def add_one(n: int) -> int:
    pass

def add_oneValidator(r) -> str:
    pass
`;
      const program = ProgramFactory.fromSource(
        () => srcCode,
        "python",
        pyPath
      );
      const fnDef = program.functionsExported["add_one"];
      const env = createFuzzEnv(fnDef);

      const runner = new PythonRunner(pyPath, "add_one", env);
      await runner.onRunStart();

      try {
        const initialPid = runner.pid;
        const res = await runner.run([5], 100, ["add_oneValidator"]);
        expect(res.results[0].tag).toBe("value");
        if (res.results[0].tag === "value") {
          expect(res.results[0].value).toBe(6);
        }
        expect(res.results[0].validators?.["add_oneValidator"]).toEqual({
          tag: "timeout",
        });
        expect(runner.restarts.length).toBe(0);
        expect(runner.pid).toBe(initialPid);
      } finally {
        await runner.onRunEnd();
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
        // Ignore
      }
    }
  });

  it("does not let a PUT swallow its timeout with except Exception", async () => {
    const tmpDir = getTmpDir("nanofuzz-runner-timeout-catch-");
    const pyPath = path.join(tmpDir, "timeout_catch_test.py");
    const pyCode = `
def catches_timeout(n: int) -> int:
    if n > 0:
        try:
            while True:
                pass
        except Exception:
            return 42
    return 7
`;
    fs.writeFileSync(pyPath, pyCode);

    try {
      const srcCode = `
def catches_timeout(n: int) -> int:
    pass
`;
      const program = ProgramFactory.fromSource(
        () => srcCode,
        "python",
        pyPath
      );
      const fnDef = program.functionsExported["catches_timeout"];
      const env = createFuzzEnv(fnDef);
      const runner = new PythonRunner(pyPath, "catches_timeout", env);
      await runner.onRunStart();

      try {
        const timeoutRes = await runner.run([1], 100);
        expect(timeoutRes.results[0].tag).toBe("timeout");

        const fastRes = await runner.run([0], 0);
        const fastResult = fastRes.results[0];
        expect(fastResult.tag).toBe("value");
        if (fastResult.tag === "value") {
          expect(fastResult.value).toBe(7);
        }
      } finally {
        await runner.onRunEnd();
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
        // Ignore
      }
    }
  });

  it("handles repeated executions where each repetition gets its own timeout", async () => {
    const tmpDir = getTmpDir("nanofuzz-runner-reps-timeout-");
    const pyPath = path.join(tmpDir, "reps_timeout_test.py");
    const pyCode = `
import time

def slow_or_fast(hang: bool, a: int) -> int:
    if hang:
        while True:
            pass
    time.sleep(0.2)
    return a + 1
`;
    fs.writeFileSync(pyPath, pyCode);

    try {
      const srcCode = `
def slow_or_fast(hang: bool, a: int) -> int:
    pass
`;
      const program = ProgramFactory.fromSource(
        () => srcCode,
        "python",
        pyPath
      );
      const fnDef = program.functionsExported["slow_or_fast"];
      const env = createFuzzEnv(fnDef);

      const runner = new PythonRunner(pyPath, "slow_or_fast", env);
      await runner.onRunStart();

      try {
        const initialPid = runner.pid;
        // Each repetition sleeps 200ms; the 500ms timeout is per repetition, not for the 600ms batch.
        const res = await runner.run([false, 10], 500, [], undefined, 3);
        expect(res.results.length).toBe(3);
        for (const item of res.results) {
          expect(item.tag).toBe("value");
          if (item.tag === "value") {
            expect(item.value).toBe(11);
          }
        }
        expect(runner.restarts.length).toBe(0);
        expect(runner.pid).toBe(initialPid);
      } finally {
        await runner.onRunEnd();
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
        // Ignore
      }
    }
  });

  (process.platform === "win32" ? xit : it)(
    "kills PythonRunnerHost when memory usage exceeds configured limit",
    async () => {
      const tmpDir = getTmpDir("nanofuzz-runner-ram-");
      const pyPath = path.join(tmpDir, "leak_test.py");
      const pyCode = `
_leaked = []

def leak_memory(n: int) -> int:
    while True:
        _leaked.append(b"x" * (10 * 1024 * 1024))

def normal_fn(n: int) -> int:
    return n * 2
`;
      fs.writeFileSync(pyPath, pyCode);

      const prevMaxMem = Config.get("nanofuzz.fuzzer.maxRunnerMemory", 8192);
      Config.override("nanofuzz.fuzzer.maxRunnerMemory", 100);

      try {
        const srcCode = `
def leak_memory(n: int) -> int:
    pass
def normal_fn(n: int) -> int:
    pass
`;
        const program = ProgramFactory.fromSource(
          () => srcCode,
          "python",
          pyPath
        );
        const fnDef = program.functionsExported["leak_memory"];
        const env = createFuzzEnv(fnDef);

        // Memory limit configured via Config.override above (1024 MB)
        const runner = new PythonRunner(pyPath, "leak_memory", env);
        await runner.onRunStart();

        const res = await runner.run([1], 20000);
        expect(res.results[0].tag).toBe("error");
        if (res.results[0].tag === "error") {
          expect(res.results[0].name).toBe("HostMemoryExceededError");
          expect(res.results[0].message).toContain("exceeded RAM limit");
        }

        await runner.onRunEnd();
        Config.override("nanofuzz.fuzzer.maxRunnerMemory", prevMaxMem);

        // Subsequent run with normal runner and fresh host succeeds
        const normalDef = program.functionsExported["normal_fn"];
        const normalEnv = createFuzzEnv(normalDef);
        const normalRunner = new PythonRunner(pyPath, "normal_fn", normalEnv);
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
          // Ignore
        }
      }
    }
  );

  it("heartbeat: keep long-running startups alive", async () => {
    const tmpDir = getTmpDir("nanofuzz-runner-");
    const pyPath = path.join(tmpDir, "slow_import_hb.py");
    const pyCode = `import time
time.sleep(7.5)

def slow_fn(x: int) -> int:
    return x * 2
`;
    fs.writeFileSync(pyPath, pyCode);
    const hostStartupTimeout = Config.get(
      "nanofuzz.fuzzer.hostStartupTimeout",
      20000
    );

    try {
      const program = ProgramFactory.fromSource(() => pyCode, "python", pyPath);
      const fnDef = program.functionsExported["slow_fn"];
      const env = createFuzzEnv(fnDef, {
        maxTests: 10,
        maxDupeInputs: 10,
      });

      // Set hostStartupTimeout to 5000ms. Without heartbeats (sent every 250ms),
      // a 7.5s import would time out. Heartbeats reset the 5000ms clock,
      // allowing the 7.5s import to succeed cleanly.
      Config.override("nanofuzz.fuzzer.hostStartupTimeout", 5000);

      const runner = new PythonRunner(pyPath, "slow_fn", env);
      const start = performance.now();
      await runner.onRunStart();
      const elapsed = performance.now() - start;
      expect(elapsed).toBeGreaterThanOrEqual(7400);

      const res = await runner.run([10], 15000);
      await runner.onRunEnd();

      expect(res.results[0].tag).toBe("value");
      if (res.results[0].tag === "value") {
        expect(res.results[0].value).toBe(20);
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
        // Ignore
      }
    }
  });

  it("executes without naming conflict when a file named logging.py exists in project directory", async () => {
    const tmpDir = getTmpDir("nanofuzz-logging-py-");
    const loggingPath = path.join(tmpDir, "logging.py");
    fs.writeFileSync(
      loggingPath,
      `def custom_log(msg: str) -> str:
    return f"[CUSTOM] {msg}"
`
    );

    const pyPath = path.join(tmpDir, "calc.py");
    const pyCode = `import logging

def compute(x: int) -> int:
    logging.info("computing")
    return x * 3
`;
    fs.writeFileSync(pyPath, pyCode);

    try {
      const program = ProgramFactory.fromSource(() => pyCode, "python", pyPath);
      const fnDef = program.functionsExported["compute"];
      const env = createFuzzEnv(fnDef);

      const runner = new PythonRunner(pyPath, "compute", env);
      await runner.onRunStart();

      const res = await runner.run([7], 10000);
      await runner.onRunEnd();

      expect(res.results[0].tag).toBe("value");
      if (res.results[0].tag === "value") {
        expect(res.results[0].value).toBe(21);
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
        // Ignore
      }
    }
  });

  it("can directly fuzz a file named logging.py without naming conflicts", async () => {
    const tmpDir = getTmpDir("nanofuzz-target-logging-py-");
    const pyPath = path.join(tmpDir, "logging.py");
    const pyCode = `def format_log(level: str, msg: str) -> str:
    return f"[{level.upper()}] {msg}"
`;
    fs.writeFileSync(pyPath, pyCode);

    try {
      const program = ProgramFactory.fromSource(() => pyCode, "python", pyPath);
      const fnDef = program.functionsExported["format_log"];
      const env = createFuzzEnv(fnDef);

      const runner = new PythonRunner(pyPath, "format_log", env);
      await runner.onRunStart();

      const res = await runner.run(["info", "hello world"], 10000);
      await runner.onRunEnd();

      expect(res.results[0].tag).toBe("value");
      if (res.results[0].tag === "value") {
        expect(res.results[0].value).toBe("[INFO] hello world");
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
        // Ignore
      }
    }
  });

  it("coverage scope: 'project' vs 'project directimports'", async () => {
    const normalizePath = (p: string): string => {
      try {
        if (fs.existsSync(p)) {
          const real = fs.realpathSync.native
            ? fs.realpathSync.native(p)
            : fs.realpathSync(p);
          return real.replace(/\\/g, "/").toLowerCase();
        }
      } catch {
        // Fall back if realpathSync throws on Windows file lock
      }
      return path.resolve(p).replace(/\\/g, "/").toLowerCase();
    };

    const isPathInsideDir = (filePath: string, dirPath: string): boolean => {
      const realFile = normalizePath(filePath);
      const realDir = normalizePath(dirPath);
      const folderName = path.basename(dirPath).toLowerCase();
      return (
        realFile.startsWith(realDir) ||
        realFile.includes(realDir) ||
        realFile.includes("/" + folderName + "/")
      );
    };

    const pkgs = ["msgpack", "pytest"];
    for (const pkg of pkgs) {
      const tmpDir = getTmpDir("nanofuzz-covscope-");
      const helperPath = path.join(tmpDir, "local_helper.py");
      const pyPath = path.join(tmpDir, "cov_scope_test.py");

      fs.writeFileSync(
        helperPath,
        `def add_one(x: int) -> int:
    return x + 1
`
      );

      const pyCode = `import ${pkg}
import local_helper

def calculate(x: int) -> int:
    val = local_helper.add_one(x)
    if "${pkg}" == "msgpack":
        _ = msgpack.packb({"a": val})
    elif "${pkg}" == "pytest":
        _ = pytest.__name__
    return val * 2
`;
      fs.writeFileSync(pyPath, pyCode);

      try {
        const program = ProgramFactory.fromSource(
          () => pyCode,
          "python",
          pyPath
        );
        const fnDef = program.functionsExported["calculate"];
        const env = createFuzzEnv(fnDef);

        // Case 1: Default 'project static' scope
        Config.override("nanofuzz.fuzzer.coverageScope", "project static");
        const runnerProject = new PythonRunner(pyPath, "calculate", env, {
          acceptsStaticCoverage: true,
        });
        await runnerProject.onRunStart();
        const resProject = await runnerProject.run([1], 30000);
        const covProject = runnerProject.coverageInfo;
        await runnerProject.onRunEnd();

        expect(resProject.results[0].tag).toBe("value");
        expect(covProject).toBeDefined();
        if (covProject) {
          const fileKeys = Object.keys(covProject).map((p) =>
            p.replace(/\\/g, "/")
          );
          // Positive check: Includes target file and local helper
          expect(
            fileKeys.some((f) => f.includes("cov_scope_test.py"))
          ).toBeTrue();
          expect(
            fileKeys.some((f) => f.includes("local_helper.py"))
          ).toBeTrue();

          // Strict negative check: EVERY file covered MUST be a local project file
          expect(fileKeys.every((f) => isPathInsideDir(f, tmpDir))).toBeTrue();
        }

        // Case 2: 'project directimports static' scope
        Config.override(
          "nanofuzz.fuzzer.coverageScope",
          "project directimports static"
        );
        const runnerImports = new PythonRunner(pyPath, "calculate", env, {
          acceptsStaticCoverage: true,
        });
        await runnerImports.onRunStart();
        const resImports = await runnerImports.run([1], 30000);
        const covImports = runnerImports.coverageInfo;
        await runnerImports.onRunEnd();

        expect(resImports.results[0].tag).toBe("value");
        expect(covImports).toBeDefined();
        if (covImports) {
          const fileKeys = Object.keys(covImports).map((p) =>
            p.replace(/\\/g, "/")
          );
          // Positive check: Includes target file, local helper, and directly imported package
          expect(
            fileKeys.some((f) => f.includes("cov_scope_test.py"))
          ).toBeTrue();
          expect(
            fileKeys.some((f) => f.includes("local_helper.py"))
          ).toBeTrue();
          expect(
            fileKeys.some((f) => f.toLowerCase().includes(pkg.toLowerCase()))
          ).toBeTrue();

          // Strict negative check: EVERY file covered MUST be either a local project file OR a non-system package
          expect(
            fileKeys.every(
              (f) =>
                isPathInsideDir(f, tmpDir) ||
                f.toLowerCase().includes(pkg.toLowerCase())
            )
          ).toBeTrue();
        }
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
          // Ignore
        }
      }
    }
  });

  it("fails invalid coverageScope", async () => {
    const tmpDir = getTmpDir("nanofuzz-covscope-invalid-");
    const pyPath = path.join(tmpDir, "dummy.py");
    fs.writeFileSync(pyPath, "def fn(): pass\n");

    try {
      const program = ProgramFactory.fromSource(
        () => "def fn(): pass\n",
        "python",
        pyPath
      );
      const fnDef = program.functionsExported["fn"];
      const env = createFuzzEnv(fnDef);

      // Set bad coverageScope input
      Config.override("nanofuzz.fuzzer.coverageScope", "invalid-scope-value");
      const runner = new PythonRunner(pyPath, "fn", env);

      await expectAsync(runner.onRunStart()).toBeRejectedWithError(
        /Invalid coverageScope configuration 'invalid-scope-value'/
      );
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
        // Ignore
      }
    }
  }, 30000);

  it("coverage scope: measures across package source_root", async () => {
    const tmpDir = getTmpDir("nanofuzz-sourceroot-cov-");
    const pkgDir = path.join(tmpDir, "mypkg");
    const subDir = path.join(pkgDir, "sub");
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(pkgDir, "__init__.py"), "");
    fs.writeFileSync(path.join(subDir, "__init__.py"), "");
    fs.writeFileSync(
      path.join(pkgDir, "core.py"),
      `def compute(x: int) -> int:
    if x > 0:
        return x * 2
    return -x
`
    );
    const runnerPath = path.join(subDir, "harness.py");
    fs.writeFileSync(
      runnerPath,
      `from mypkg.core import compute

def test_fn(x: int) -> int:
    return compute(x)
`
    );

    try {
      const program = ProgramFactory.fromFile(runnerPath);
      const fnDef = program.functionsExported["test_fn"];
      const env = createFuzzEnv(fnDef);

      const runner = new PythonRunner(runnerPath, "test_fn", env, {
        acceptsStaticCoverage: true,
      });
      await runner.onRunStart();
      const res = await runner.run([5], 30000);
      const cov = runner.coverageInfo;
      await runner.onRunEnd();

      expect(res.results[0].tag).toBe("value");
      expect(cov).toBeDefined();
      if (cov) {
        const fileKeys = Object.keys(cov).map((p) => p.replace(/\\/g, "/"));
        expect(fileKeys.some((f) => f.includes("core.py"))).toBeTrue();
        expect(fileKeys.some((f) => f.includes("harness.py"))).toBeTrue();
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
        // Ignore
      }
    }
  }, 30000);

  it("coverage scope: excludes in-tree site-packages", async () => {
    const tmpDir = getTmpDir("nanofuzz-intree-sitepkg-");
    const sitePkgDir = path.join(
      tmpDir,
      ".venv",
      "lib",
      "python3.13",
      "site-packages",
      "intree_mock_pkg"
    );
    fs.mkdirSync(sitePkgDir, { recursive: true });
    fs.writeFileSync(
      path.join(sitePkgDir, "__init__.py"),
      `def mock_lib_fn(x: int) -> int:
    return x * 10
`
    );
    const runnerPath = path.join(tmpDir, "app.py");
    const parentSitePkg = path.dirname(sitePkgDir);
    fs.writeFileSync(
      runnerPath,
      `import sys
sys.path.insert(0, r"${parentSitePkg.replace(/\\/g, "/")}")
from intree_mock_pkg import mock_lib_fn

def run_app(x: int) -> int:
    return mock_lib_fn(x)
`
    );

    try {
      const program = ProgramFactory.fromSource(
        () => fs.readFileSync(runnerPath, "utf8"),
        "python",
        runnerPath
      );
      const fnDef = program.functionsExported["run_app"];
      const env = createFuzzEnv(fnDef);

      Config.override("nanofuzz.fuzzer.coverageScope", "project static");
      const runner = new PythonRunner(runnerPath, "run_app", env, {
        acceptsStaticCoverage: true,
      });
      await runner.onRunStart();
      const res = await runner.run([2], 30000);
      const cov = runner.coverageInfo;
      await runner.onRunEnd();

      expect(res.results[0].tag).toBe("value");
      expect(cov).toBeDefined();
      if (cov) {
        const fileKeys = Object.keys(cov).map((p) => p.replace(/\\/g, "/"));
        expect(fileKeys.some((f) => f.includes("app.py"))).toBeTrue();
        expect(fileKeys.some((f) => f.includes("intree_mock_pkg"))).toBeFalse();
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
        // Ignore
      }
    }
  }, 30000);

  it("coverage scope: restricts measured files to NANOFUZZ_COVERAGE_INCLUDE_FILES when set", async () => {
    const tmpDir = getTmpDir("nanofuzz-include-cov-");
    const helperPath = path.join(tmpDir, "helper.py");
    const pyPath = path.join(tmpDir, "main_app.py");

    fs.writeFileSync(
      helperPath,
      "def helper_fn(x: int) -> int: return x + 1\n"
    );
    fs.writeFileSync(
      pyPath,
      `import helper
def run_main(x: int) -> int:
    return helper.helper_fn(x)
`
    );

    try {
      process.env.NANOFUZZ_COVERAGE_INCLUDE_FILES = JSON.stringify([
        helperPath,
      ]);
      PythonRunner.clearCache();
      const program = ProgramFactory.fromFile(pyPath);
      const fnDef = program.functionsExported["run_main"];
      const env = createFuzzEnv(fnDef);

      const runner = new PythonRunner(pyPath, "run_main", env, {
        acceptsStaticCoverage: true,
      });
      await runner.onRunStart();
      const res = await runner.run([1], 30000);
      const cov = runner.coverageInfo;
      await runner.onRunEnd();

      expect(res.results[0].tag).toBe("value");
      expect(cov).toBeDefined();
      if (cov) {
        const fileKeys = Object.keys(cov).map((p) => p.replace(/\\/g, "/"));
        expect(fileKeys.some((f) => f.includes("helper.py"))).toBeTrue();
        expect(fileKeys.some((f) => f.includes("main_app.py"))).toBeFalse();
      }
    } finally {
      delete process.env.NANOFUZZ_COVERAGE_INCLUDE_FILES;
      PythonRunner.clearCache();
      try {
        fs.rmSync(tmpDir, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 100,
        });
      } catch {
        // Ignore
      }
    }
  }, 30000);

  it("fails immediately on startup if Python module import fails", async () => {
    const tmpDir = getTmpDir("nanofuzz-import-fail-");
    const pyPath = path.join(tmpDir, "bad_import.py");
    const pyCode = `import non_existent_dummy_module_987654321

def fn(x: int) -> int:
    return x + 1
`;
    fs.writeFileSync(pyPath, pyCode);

    try {
      const program = ProgramFactory.fromSource(() => pyCode, "python", pyPath);
      const fnDef = program.functionsExported["fn"];
      const env = createFuzzEnv(fnDef);

      const runner = new PythonRunner(pyPath, "fn", env);
      await expectAsync(runner.onRunStart()).toBeRejectedWithError(
        /non_existent_dummy_module_987654321/
      );
    } finally {
      try {
        fs.rmSync(tmpDir, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 100,
        });
      } catch {
        // Ignore
      }
    }
  }, 30000);

  it("fails immediately on startup if target function is not callable or not found", async () => {
    const tmpDir = getTmpDir("nanofuzz-noncallable-");
    const pyPath = path.join(tmpDir, "non_callable.py");
    const pyCode = `fn = 42\n`;
    fs.writeFileSync(pyPath, pyCode);

    try {
      const program = ProgramFactory.fromSource(() => pyCode, "python", pyPath);
      const fnDef = program.functionsExported["fn"];
      const env = createFuzzEnv(fnDef);

      const runner = new PythonRunner(pyPath, "fn", env);
      await expectAsync(runner.onRunStart()).toBeRejectedWithError(
        /'fn' is not callable/
      );
    } finally {
      try {
        fs.rmSync(tmpDir, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 100,
        });
      } catch {
        // Ignore
      }
    }
  }, 30000);

  it("static coverage: retains static coverage structure across test runs, timeouts, and errors", async () => {
    const tmpDir = getTmpDir("nanofuzz-static-py-");
    const pyPath = path.join(tmpDir, "static_test.py");
    const pyCode = `
def process_val(x: int) -> int:
    a = 1
    if x > 0:
        return x + a
    else:
        return -x

def uncalled_func(y: int) -> int:
    return y * 2
`;
    fs.writeFileSync(pyPath, pyCode);

    try {
      const srcCode = `
def process_val(x: int) -> int:
    pass
def uncalled_func(y: int) -> int:
    pass
`;
      const program = ProgramFactory.fromSource(
        () => srcCode,
        "python",
        pyPath
      );
      const fnDef = program.functionsExported["process_val"];
      const env = createFuzzEnv(fnDef);

      const runner = new PythonRunner(pyPath, "process_val", env, {
        acceptsStaticCoverage: true,
      });
      await runner.onRunStart();

      // Check runner.coverageInfo immediately after onRunStart before running any test inputs.
      // Expect initial static analysis (statementMap, fnMap, branchMap) for the file.
      expect(runner.coverageInfo).toBeDefined();
      const realPyPath = getRealPath(pyPath);
      const initialCov =
        runner.coverageInfo?.[pyPath] ?? runner.coverageInfo?.[realPyPath];
      expect(initialCov).toBeDefined();
      expect(initialCov?.statementMap).toBeDefined();
      expect(
        Object.keys(initialCov?.statementMap ?? {}).length
      ).toBeGreaterThan(0);
      expect(initialCov?.fnMap).toBeDefined();
      expect(
        Object.keys(initialCov?.fnMap ?? {}).length
      ).toBeGreaterThanOrEqual(2);
      expect(initialCov?.branchMap).toBeDefined();

      // Execute a normal test run.
      // Expect runner.coverageInfo to retain static fields (statementMap, fnMap, branchMap) with dynamic hit counts in execution results.
      const valRes = await runner.run([5], 10000);
      expect(valRes.results[0].tag).toBe("value");
      expect(runner.coverageInfo).toBeDefined();
      const runCov =
        runner.coverageInfo?.[pyPath] ?? runner.coverageInfo?.[realPyPath];
      expect(runCov).toBeDefined();
      expect(runCov?.statementMap).toBeDefined();
      expect(Object.keys(runCov?.statementMap ?? {}).length).toBeGreaterThan(0);
      expect(runCov?.fnMap).toBeDefined();

      // Execute a test run that times out using a second runner/file.
      // Expect runner.coverageInfo to RETAIN the static structure (statementMap, fnMap, branchMap)
      // rather than being wiped to undefined.
      const pyPath2 = path.join(tmpDir, "timeoutModule.py");
      const pyTimeoutCode = `
def process_val(x: int) -> int:
    while True:
        pass
`;
      fs.writeFileSync(pyPath2, pyTimeoutCode);
      const runner2 = new PythonRunner(pyPath2, "process_val", env, {
        acceptsStaticCoverage: true,
      });
      await runner2.onRunStart();
      const timeoutRes = await runner2.run([1], 100);
      expect(timeoutRes.results[0].tag).toBe("timeout");

      // Critical check: static coverage structure must NOT be lost on timeout!
      expect(runner2.coverageInfo).toBeDefined();
      const realPyPath2 = getRealPath(pyPath2);
      const timeoutCov =
        runner2.coverageInfo?.[pyPath2] ?? runner2.coverageInfo?.[realPyPath2];
      expect(timeoutCov).toBeDefined();
      expect(timeoutCov?.statementMap).toBeDefined();
      expect(
        Object.keys(timeoutCov?.statementMap ?? {}).length
      ).toBeGreaterThan(0);
      expect(timeoutCov?.fnMap).toBeDefined();

      await runner.onRunEnd();
      await runner2.onRunEnd();
    } finally {
      try {
        fs.rmSync(tmpDir, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 100,
        });
      } catch {
        // Ignore
      }
    }
  });

  it("static and dynamic coverage for top-level snippet", async () => {
    const tmpDir = getTmpDir("nanofuzz-usersnippet-py-");
    const pyPath = path.join(tmpDir, "user_snippet.py");
    const pyCode = `z = 1
z += 1
q = z
z = q

def x(val: int) -> int:
    return 1
`;
    fs.writeFileSync(pyPath, pyCode);
    const realPyPath = getRealPath(pyPath);

    const program = ProgramFactory.fromSource(
      () => pyCode,
      "python",
      realPyPath
    );
    const fnDef = program.functionsExported["x"];
    const env = createFuzzEnv(fnDef);

    const measure = new CoverageMeasure();

    try {
      const runner = new PythonRunner(realPyPath, "x", env, {
        acceptsStaticCoverage: true,
      });
      await runner.onRunStart();

      // Attach CoverageMeasure to runner
      measure.onRunStart([runner]);

      // Initial static coverage on host connect before test execution
      const initialCov = runner.coverageInfo;
      expect(initialCov).toBeDefined();

      // Execute test run calling function x(0)
      const res = await runner.run([0], 10000);
      expect(res.results[0].tag).toBe("value");

      if (res.results[0].tag === "value") {
        if (res.results[0].coverageData) {
          measure.recordHits(res.results[0].coverageData);
        }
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
                value: [0],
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

      const resultsStub = makeResultsStub(env);

      measure.onRunEnd(resultsStub);
      const stats = await resultsStub.stats.measures.CodeCoverageMeasure!();
      expect(stats.counters.statementsTotal).toBe(6);
      expect(stats.counters.functionsTotal).toBe(1);
      expect(stats.counters.statementsCovered).toBe(6);
      expect(stats.counters.functionsCovered).toBe(1);

      const fileMapNoPath = structuredClone(stats.files[0].fileMap);

      // Single run expectation: all 6 statements are covered (1 hit each)
      expect(fileMapNoPath.s).toEqual({
        "0": 1,
        "1": 1,
        "2": 1,
        "3": 1,
        "4": 1,
        "5": 1,
      });

      // Execute 2 more test runs (total 3 test runs)
      for (let tick = 1; tick <= 2; tick++) {
        measure.onBeforeNextTestExecution();
        const r = await runner.run([0], 2000);
        if (r.results[0]?.tag === "value") {
          if (r.results[0].coverageData) {
            measure.recordHits(r.results[0].coverageData);
          }
          measure.measure(
            {
              tick,
              value: [{ tag: "ArgValueTypeWrapped", value: [0] }],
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

      // Top-level statements MUST stay at 1 (from initial module load, not accumulating),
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
        // Ignore
      }
    }
  });

  it("skips static coverage at init when 'static' is NOT in coverageScope", async () => {
    const tmpDir = getTmpDir("nanofuzz-nostatic-py-");
    const pyPath = path.join(tmpDir, "no_static_test.py");
    const pyCode = `z = 1
z += 1

def x(val: int) -> int:
    return 1
`;
    fs.writeFileSync(pyPath, pyCode);
    const realPyPath = getRealPath(pyPath);

    const program = ProgramFactory.fromSource(
      () => pyCode,
      "python",
      realPyPath
    );
    const fnDef = program.functionsExported["x"];
    const env = createFuzzEnv(fnDef);

    Config.override("nanofuzz.fuzzer.coverageScope", "project");
    const measure = new CoverageMeasure();

    try {
      const runner = new PythonRunner(realPyPath, "x", env);
      await runner.onRunStart();
      measure.onRunStart([runner]);

      // Initial coverage at startup has static structure but no module-load lines when static is NOT in coverageScope
      const initialCov =
        runner.coverageInfo?.[pyPath] ?? runner.coverageInfo?.[realPyPath];
      expect(initialCov).toBeDefined();
      expect(initialCov?.statementMap).toBeDefined();
      expect(
        Object.keys(initialCov?.statementMap ?? {}).length
      ).toBeGreaterThan(0);

      // Dynamic coverage is still collected during test execution
      const res = await runner.run([0], 10000);
      expect(res.results.length).toBe(1);
      expect(res.results[0].tag).toBe("value");
      expect(res.results[0].coverageData).toBeDefined();

      if (res.results[0]?.tag === "value") {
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
                value: [0],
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

      const resultsStub = makeResultsStub(env);

      measure.onRunEnd(resultsStub);
      const stats = await resultsStub.stats.measures.CodeCoverageMeasure!();
      expect(stats.files.length).toBe(1);
      expect(stats.files[0].path).toBe(normalizePathForKey(realPyPath));
      expect(
        Object.keys(stats.files[0].fileMap.statementMap).length
      ).toBeGreaterThan(0);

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
        // Ignore
      }
    }
  });

  it("async coroutine: resolves value", async () => {
    const tmpDir = getTmpDir("nanofuzz-async-py-");
    const pyPath = path.join(tmpDir, "async_test.py");
    const pyCode = `import asyncio

async def async_add(a: int, b: int) -> int:
    await asyncio.sleep(0.01)
    return a + b
`;
    fs.writeFileSync(pyPath, pyCode);

    try {
      const srcCode = `
async def async_add(a: int, b: int) -> int:
    pass
`;
      const program = ProgramFactory.fromSource(
        () => srcCode,
        "python",
        pyPath
      );
      const fnDef = program.functionsExported["async_add"];
      const env = createFuzzEnv(fnDef);

      const runner = new PythonRunner(pyPath, "async_add", env);
      await runner.onRunStart();

      const res = await runner.run([12, 30], 10000);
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
        // Ignore
      }
    }
  });

  it("async coroutine: raises exception", async () => {
    const tmpDir = getTmpDir("nanofuzz-async-err-py-");
    const pyPath = path.join(tmpDir, "async_err_test.py");
    const pyCode = `import asyncio

async def async_fail(msg: str):
    await asyncio.sleep(0.01)
    raise ValueError("async error: " + msg)
`;
    fs.writeFileSync(pyPath, pyCode);

    try {
      const srcCode = `
async def async_fail(msg: str):
    pass
`;
      const program = ProgramFactory.fromSource(
        () => srcCode,
        "python",
        pyPath
      );
      const fnDef = program.functionsExported["async_fail"];
      const env = createFuzzEnv(fnDef);

      const runner = new PythonRunner(pyPath, "async_fail", env);
      await runner.onRunStart();

      const res = await runner.run(["boom"], 10000);
      await runner.onRunEnd();

      expect(res.results[0].tag).toBe("error");
      if (res.results[0].tag === "error") {
        expect(res.results[0].message).toContain("async error: boom");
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
        // Ignore
      }
    }
  });

  it("async coroutine: timeout triggers", async () => {
    const tmpDir = getTmpDir("nanofuzz-async-timeout-py-");
    const pyPath = path.join(tmpDir, "async_timeout_test.py");
    const pyCode = `import asyncio

async def async_hang():
    await asyncio.sleep(10)
`;
    fs.writeFileSync(pyPath, pyCode);

    try {
      const srcCode = `
async def async_hang():
    pass
`;
      const program = ProgramFactory.fromSource(
        () => srcCode,
        "python",
        pyPath
      );
      const fnDef = program.functionsExported["async_hang"];
      const env = createFuzzEnv(fnDef);

      const runner = new PythonRunner(pyPath, "async_hang", env);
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
        // Ignore
      }
    }
  });

  it("serialization error: returns an error result over IPC when Python output exceeds MessagePack integer limits", async () => {
    const tmpDir = getTmpDir("nanofuzz-overflow-py-");
    const pyPath = path.join(tmpDir, "overflow_test.py");
    const pyCode = `
def return_huge_int() -> int:
    return 10 ** 400
`;
    fs.writeFileSync(pyPath, pyCode);

    try {
      const srcCode = `
def return_huge_int() -> int:
    pass
`;
      const program = ProgramFactory.fromSource(
        () => srcCode,
        "python",
        pyPath
      );
      const fnDef = program.functionsExported["return_huge_int"];
      const env = createFuzzEnv(fnDef);

      const runner = new PythonRunner(pyPath, "return_huge_int", env);
      await runner.onRunStart();

      const res = await runner.run([], 5000);
      await runner.onRunEnd();

      expect(res.runTime).toBeGreaterThan(0);
      expect(res.results[0].tag).toBe("error");
      if (res.results[0].tag === "error") {
        expect(["OverflowError", "TypeError"]).toContain(res.results[0].name);
        expect(res.results[0].message).toContain("Serialization failure");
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
        // Ignore
      }
    }
  });

  it("provenance environment: propagates extra env variables into python host environment", async () => {
    const tmpDir = getTmpDir("nanofuzz-provenance-py-");
    const pyPath = path.join(tmpDir, "prov_test.py");
    const pyCode = `import os

def read_provenance() -> str:
    return os.environ.get("NANOFUZZ_PROVENANCE", "none")
`;
    fs.writeFileSync(pyPath, pyCode);

    try {
      const srcCode = `
def read_provenance() -> str:
    pass
`;
      const program = ProgramFactory.fromSource(
        () => srcCode,
        "python",
        pyPath
      );
      const fnDef = program.functionsExported["read_provenance"];
      const env = createFuzzEnv(fnDef);

      const runner = new PythonRunner(pyPath, "read_provenance", env);
      await runner.onRunStart();

      const expectedProvenance = "SeedInput->Mutation[string-replaceOneChar]";
      const res = await runner.run([], 5000, [], {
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
        // Ignore
      }
    }
  });

  it("subprocess crash recovery: respawns host on subsequent run after fatal process exit", async () => {
    const tmpDir = getTmpDir("nanofuzz-crash-py-");
    const pyPath = path.join(tmpDir, "crash_mod.py");
    fs.writeFileSync(
      pyPath,
      `import os

def crash_or_ok(should_crash: bool) -> str:
    if should_crash:
        os._exit(1)
    return "recovered"
`
    );

    try {
      const program = ProgramFactory.fromFile(pyPath, "python");
      const fnDef = program.functionsExported["crash_or_ok"];
      const env = createFuzzEnv(fnDef);

      const runner = new PythonRunner(pyPath, "crash_or_ok", env);
      await runner.onRunStart();

      // First call causes fatal process termination via os._exit
      const crashRes = await runner.run([true], 5000);
      expect(crashRes.results[0].tag).toBe("error");

      // Second call should automatically respawn host and succeed
      const okRes = await runner.run([false], 5000);
      expect(okRes.results[0].tag).toBe("value");
      if (okRes.results[0].tag === "value") {
        expect(okRes.results[0].value).toBe("recovered");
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
        // Ignore
      }
    }
  });

  it("error when host returns empty or undefined or mismatched results", async () => {
    const dummyPyEnv: PythonEnv = {
      env: {},
      interpreter: process.execPath,
      libs: null,
      paths: [],
      module: pythonModuleFor("dummy.py"),
    };

    class MockPythonHost extends PythonHost {
      private _payload: unknown;

      constructor(payload: unknown) {
        super([], undefined, dummyPyEnv);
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

    class TestablePythonRunner extends PythonRunner {
      constructor(filename: string, fn: string) {
        super(filename, fn);
        this._pythonEnv = dummyPyEnv;
      }

      public setMockHost(host: PythonHost): void {
        this._host = host;
      }
    }

    const runner = new TestablePythonRunner("dummy.py", "target_fn");

    // host returns empty results []
    const mockHost1 = new MockPythonHost({ seq: 0, runTime: 0, results: [] });
    runner.setMockHost(mockHost1);
    const resEmpty = await runner.run([1], 2000);
    expect(resEmpty.results.length).toBe(1);
    expect(resEmpty.results[0].tag).toBe("error");
    if (resEmpty.results[0].tag === "error") {
      expect(resEmpty.results[0].message).toContain(
        'Runner "target_fn" returned 0 results, expected 1'
      );
    }

    // host returns results === undefined
    const mockHost2 = new MockPythonHost({ seq: 1, runTime: 0 });
    runner.setMockHost(mockHost2);
    const resUndefined = await runner.run([1], 2000);
    expect(resUndefined.results.length).toBe(1);
    expect(resUndefined.results[0].tag).toBe("error");
    if (resUndefined.results[0].tag === "error") {
      expect(resUndefined.results[0].message).toContain(
        'Runner "target_fn" returned an invalid host response'
      );
    }

    // host returns mismatched repetition count (requested 4, returned 2)
    const mockHost3 = new MockPythonHost({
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
        'Runner "target_fn" returned 2 results, expected 4'
      );
    }
  });

  it("cross-checks multi-file complex control flow between coverage.py baseline and sys.monitoring collector", async () => {
    const tmpDir = getTmpDir("nanofuzz-py-crosscheck-");
    const calcPath = path.join(tmpDir, "calc.py");
    const appPath = path.join(tmpDir, "app.py");

    const calcCode = `def factorial(n: int) -> int:
    if n <= 1:
        return 1
    return n * factorial(n - 1)

def loop_accum(n: int) -> int:
    total = 0
    for i in range(n):
        total += (i * 2) if i % 2 == 0 else (i * 3)
    return total
`;

    const appCode = `import calc

def compute(x: int) -> int:
    fact = calc.factorial(x)
    accum = calc.loop_accum(x)
    return fact + accum
`;
    fs.writeFileSync(calcPath, calcCode, "utf8");
    fs.writeFileSync(appPath, appCode, "utf8");

    try {
      // Run under coverage.py baseline to capture executed lines and branch arcs
      const covPyScript = `import coverage, os, sys, json
tmpdir = sys.argv[1]
app_file = os.path.realpath(os.path.join(tmpdir, 'app.py'))
calc_file = os.path.realpath(os.path.join(tmpdir, 'calc.py'))
sys.path.insert(0, tmpdir)
import app
cov = coverage.Coverage(branch=True, source=[tmpdir], data_file=None)
cov.start()
res = app.compute(5)
cov.stop()
d = cov.get_data()
out = {
    'calc_lines': sorted(d.lines(calc_file) or []),
    'calc_arcs': sorted(d.arcs(calc_file) or []),
    'app_lines': sorted(d.lines(app_file) or []),
    'app_arcs': sorted(d.arcs(app_file) or []),
    'res': res
}
print(json.dumps(out))
`;
      const pythonEnv = PythonRunner.envFor(appPath);
      const pyProc = spawnSync(
        pythonEnv.interpreter,
        ["-c", covPyScript, tmpDir],
        {
          encoding: "utf8",
          env: pythonEnv.env,
        }
      );
      expect(pyProc.status).withContext(pyProc.stderr).toBe(0);
      const covPyData = JSON.parse(pyProc.stdout);
      expect(covPyData.res).toBe(120 + 24); // factorial(5)=120, loop_accum(5)=24

      // Run under our PythonRunner with the new sys.monitoring collector
      const program = ProgramFactory.fromFile(appPath, "python");
      const fnDef = program.functionsExported["compute"];
      const env = createFuzzEnv(fnDef, { fnTimeout: 5000 });

      const runner = new PythonRunner(appPath, "compute", env);
      await runner.onRunStart();

      const runResult = await runner.run([5], 5000, [], {}, 1);
      expect(runResult.results.length).toBe(1);
      expect(runResult.results[0].tag).toBe("value");
      if (runResult.results[0].tag === "value") {
        expect(runResult.results[0].value).toBe(144);
      }

      const rawItemCov = runResult.results[0].coverageData;
      expect(isCoverageHits(rawItemCov)).toBeTrue();
      if (isCoverageHits(rawItemCov)) {
        const normApp = Object.keys(rawItemCov).find((k) =>
          k.endsWith("app.py")
        );
        const normCalc = Object.keys(rawItemCov).find((k) =>
          k.endsWith("calc.py")
        );
        expect(normApp).toBeDefined();
        expect(normCalc).toBeDefined();

        const appCov = rawItemCov[normApp!];
        const calcCov = rawItemCov[normCalc!];
        const staticCov = runner.coverageInfo!;
        const appStatic = staticCov[normApp!];
        const calcStatic = staticCov[normCalc!];

        // Cross-check: every line reported by coverage.py must have hit count >= 1 in our collector
        const calcHitLines = Object.entries(calcCov.s)
          .filter(([, hits]) => hits > 0)
          .map(([sKey]) => calcStatic.statementMap[sKey].start.line);

        for (const l of covPyData.calc_lines) {
          expect(calcHitLines).toContain(l);
        }

        const appHitLines = Object.entries(appCov.s)
          .filter(([, hits]) => hits > 0)
          .map(([sKey]) => appStatic.statementMap[sKey].start.line);

        for (const l of covPyData.app_lines) {
          expect(appHitLines).toContain(l);
        }

        // Exact frequency checks: factorial is recursive with depth 5 -> entered 5 times
        expect(calcCov.f["0"]).toBe(5);

        // loop_accum loop executes 5 times -> loop body statement executes 5 times
        const loopBodyStmt = Object.entries(calcStatic.statementMap).find(
          ([, loc]) => loc.start.line === 9
        );
        expect(loopBodyStmt).toBeDefined();
        if (loopBodyStmt) {
          expect(calcCov.s[loopBodyStmt[0]]).toBe(5);
        }

        // Branch arm checks: factorial if n <= 1 took true branch once (base case) and false branch 4 times
        const factBranch = Object.entries(calcStatic.branchMap).find(
          ([, b]) => b.line === 2
        );
        expect(factBranch).toBeDefined();
        if (factBranch) {
          const armHits = calcCov.b[factBranch[0]];
          expect(armHits).toEqual([1, 4]);
        }
      }

      // Multi-repetition test: assert each repetition returns distinct, non-aliased coverage instances
      const batchResult = await runner.run([5], 5000, [], {}, 3);
      expect(batchResult.results.length).toBe(3);

      const covRep0 = batchResult.results[0].coverageData;
      const covRep1 = batchResult.results[1].coverageData;
      const covRep2 = batchResult.results[2].coverageData;

      expect(covRep0).toBeDefined();
      expect(covRep1).toBeDefined();
      expect(covRep2).toBeDefined();

      // References must NOT be identical (no accidental shared object reference)
      expect(covRep0).not.toBe(covRep1);
      expect(covRep1).not.toBe(covRep2);

      // Contents must match for identical deterministic calls
      expect(covRep0).toEqual(covRep1);
      expect(covRep1).toEqual(covRep2);

      await runner.onRunEnd();
    } finally {
      if (fs.existsSync(tmpDir)) {
        try {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
    }
  });
});

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Generates a default FuzzEnv for testing.
 * Placed at the bottom of the module.
 */
function createFuzzEnv(
  fnDef: FunctionDef,
  optionsOverrides?: Record<string, unknown>,
  validators: FuzzEnv["validators"] = []
): FuzzEnv {
  const env: FuzzEnv = {
    function: fnDef,
    options: {
      argDefaults: ArgDef.getDefaultOptions(),
      maxTests: 1000,
      maxDupeInputs: 1000,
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
    validators,
    transformers: [],
    userGenerators: [],
  };
  if (optionsOverrides) {
    Object.assign(env.options, optionsOverrides);
  }
  return env;
} // fn: createFuzzEnv

function getRealPath(p: string): string {
  let real = fs.realpathSync.native
    ? fs.realpathSync.native(p)
    : fs.realpathSync(p);
  if (process.platform === "win32") {
    const colonIdx = real.indexOf(":");
    if (colonIdx > 0) {
      real =
        real.substring(0, colonIdx).toUpperCase() + real.substring(colonIdx);
    }
  }
  return real;
}

function getTmpDir(prefix: string): string {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return getRealPath(tmpDir);
}
