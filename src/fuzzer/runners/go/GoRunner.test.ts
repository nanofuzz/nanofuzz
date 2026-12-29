import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { isCoverageHits } from "../../measures/CoverageMeasure";
import { GoRunner } from "./GoRunner";
import { GoHost } from "./GoHost";
import { RunnerFactory } from "../RunnerFactory";
import * as Parser from "../../adapters/ParserAdapter";
import * as ProgramFactory from "../../analysis/ProgramFactory";
import { FunctionRef } from "../../analysis/Types";
import { FuzzEnv } from "../../Types";
import { getDefaultFuzzExecutionOptions } from "../../FuzzerFactory";
import { intOptions } from "../../FuzzerTestHelper";

function makeTestEnv(
  file: string,
  fn: string,
  validatorNames: Array<string | FunctionRef> = []
): FuzzEnv {
  const pgm = ProgramFactory.fromFile(file, "go");
  const fnDef = pgm.functions[fn];
  const validators = validatorNames.map((validator) =>
    typeof validator === "string"
      ? pgm.functions[validator].getRef()
      : validator
  );
  return {
    function: fnDef,
    options: intOptions,
    executionOptions: getDefaultFuzzExecutionOptions(),
    validators,
    transformers: [],
    userGenerators: [],
  };
} // fn: makeTestEnv

describe("fuzzer/runners/go/GoRunner: ", () => {
  let tempDir: string;

  beforeAll(async () => {
    await Parser.init();
  });

  beforeEach(() => {
    tempDir = fs.mkdtempSync(
      path.join(fs.realpathSync(os.tmpdir()), "nanofuzz-gorunner-test-")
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

  it("instantiates GoRunner via RunnerFactory", () => {
    const goFile = path.join(tempDir, "math.go");
    fs.writeFileSync(
      goFile,
      "package mathutil\nfunc Add(a, b int) int { return a + b }\n"
    );
    const env = makeTestEnv(goFile, "Add");
    const runner = RunnerFactory(env, goFile, "Add");
    expect(runner instanceof GoRunner).toBeTrue();
  });

  it("compiles and runs a basic Go function and returns value", async () => {
    const goFile = path.join(tempDir, "calc.go");
    fs.writeFileSync(
      goFile,
      `package calc

func Multiply(a int, b int) int {
    return a * b
}
`
    );

    const env = makeTestEnv(goFile, "Multiply");
    const runner = new GoRunner(goFile, "Multiply", env);
    await runner.onRunStart();

    const res = await runner.run([6, 7]);
    expect(res.results[0].tag).toBe("value");
    if (res.results[0].tag === "value") {
      expect(res.results[0].value).toBe(42);
    }
    runner.killHost();
  });

  it("captures panics and reports them as errors", async () => {
    const goFile = path.join(tempDir, "panic_test.go");
    fs.writeFileSync(
      goFile,
      `package panictest

func MustBePositive(n int) int {
    if n <= 0 {
        panic("must be positive")
    }
    return n * 2
}
`
    );

    const env = makeTestEnv(goFile, "MustBePositive");
    const runner = new GoRunner(goFile, "MustBePositive", env);
    await runner.onRunStart();

    const resFail = await runner.run([-5]);
    expect(resFail.results[0].tag).toBe("error");
    if (resFail.results[0].tag === "error") {
      expect(resFail.results[0].message).toContain("must be positive");
    }

    const resOk = await runner.run([10]);
    expect(resOk.results[0].tag).toBe("value");
    if (resOk.results[0].tag === "value") {
      expect(resOk.results[0].value).toBe(20);
    }
    runner.killHost();
  });

  it("handles timeouts and recovers cleanly on subsequent calls without process restart", async () => {
    const goFile = path.join(tempDir, "timeout_test.go");
    fs.writeFileSync(
      goFile,
      `package timeouttest

func LoopOrAdd(hang bool, a int) int {
    if hang {
        for {}
    }
    return a + 1
}
`
    );

    const env = makeTestEnv(goFile, "LoopOrAdd");
    const runner = new GoRunner(goFile, "LoopOrAdd", env);
    await runner.onRunStart();

    const initialPid = runner.pid;
    const timeoutRes = await runner.run([true, 10], 100);
    expect(timeoutRes.results[0].tag).toBe("timeout");
    expect(runner.restarts.length).toBe(0);
    expect(runner.pid).toBe(initialPid);

    const okRes = await runner.run([false, 10], 5000);
    expect(okRes.results[0].tag).toBe("value");
    if (okRes.results[0].tag === "value") {
      expect(okRes.results[0].value).toBe(11);
    }
    runner.killHost();
  });

  it("handles repeated executions where each repetition gets its own timeout", async () => {
    const goFile = path.join(tempDir, "reps_timeout_test.go");
    fs.writeFileSync(
      goFile,
      `package repstimeouttest

import "time"

func SlowOrFast(hang bool, a int) int {
    if hang {
        for {}
    }
    time.Sleep(200 * time.Millisecond)
    return a + 1
}
`
    );

    const env = makeTestEnv(goFile, "SlowOrFast");
    const runner = new GoRunner(goFile, "SlowOrFast", env);
    await runner.onRunStart();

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

    runner.killHost();
  });

  it("catches UnsatisfiedAssumptionError and reports skip rather than error", async () => {
    const goFile = path.join(tempDir, "assume_test.go");
    fs.writeFileSync(
      goFile,
      `package assumetest

import (
    "fmt"
    "github.com/nanofuzz/runtime"
)

func CheckValid(mode int, expr string) string {
    if mode == 1 {
        runtime.Assume(len(expr) > 2, "Expression must be syntactically valid")
    } else if mode == 2 {
        if len(expr) <= 2 {
            panic(&runtime.UnsatisfiedAssumptionError{Message: "Expression must be syntactically valid"})
        }
    } else if mode == 3 {
        if len(expr) <= 2 {
            panic(fmt.Errorf("unsatisfied assumption: Expression must be syntactically valid"))
        }
    }
    return expr
}
`
    );

    const env = makeTestEnv(goFile, "CheckValid");
    const runner = new GoRunner(goFile, "CheckValid", env);
    await runner.onRunStart();

    // runtime.Assume (struct value)
    const res1 = await runner.run([1, "Ub"]);
    expect(res1.results[0].tag).toBe("skip");
    if (res1.results[0].tag === "skip") {
      expect(res1.results[0].message).toContain(
        "Expression must be syntactically valid"
      );
    }

    // Pointer *runtime.UnsatisfiedAssumptionError
    const res2 = await runner.run([2, "Ub"]);
    expect(res2.results[0].tag).toBe("skip");
    if (res2.results[0].tag === "skip") {
      expect(res2.results[0].message).toContain(
        "Expression must be syntactically valid"
      );
    }

    // A formatted error string is not an assumption type.
    const res3 = await runner.run([3, "Ub"]);
    expect(res3.results[0].tag).toBe("error");
    if (res3.results[0].tag === "error") {
      expect(res3.results[0].message).toContain(
        "unsatisfied assumption: Expression must be syntactically valid"
      );
    }

    // Valid input returns a value.
    const resOk = await runner.run([1, "1 + 2"]);
    expect(resOk.results[0].tag).toBe("value");
    if (resOk.results[0].tag === "value") {
      expect(resOk.results[0].value).toBe("1 + 2");
    }

    runner.killHost();
  });

  it("round-trips structs, slices, maps, and pointers across the IPC bridge", async () => {
    const goFile = path.join(tempDir, "types_test.go");
    fs.writeFileSync(
      goFile,
      `package types_test

type User struct {
    Name string
    Age  int
}

func ProcessAll(u User, items []int, lookup map[string]int, ptr *int) int {
    val := 0
    if ptr != nil {
        val = *ptr
    }
    sum := 0
    for _, item := range items {
        sum += item
    }
    return u.Age + sum + lookup["bonus"] + val
}
`
    );

    const env = makeTestEnv(goFile, "ProcessAll");
    const runner = new GoRunner(goFile, "ProcessAll", env);
    await runner.onRunStart();

    const user = { Name: "alice", Age: 30 };
    const items = [1, 2, 3];
    const lookup = { bonus: 7 };
    const ptr = 5;

    const res = await runner.run([user, items, lookup, ptr]);
    expect(res.results[0].tag).toBe("value");
    if (res.results[0].tag === "value") {
      // 30 + (1+2+3) + 7 + 5 = 48
      expect(res.results[0].value).toBe(48);
    }

    // Test with nil pointer
    const resNilPtr = await runner.run([user, items, lookup, null]);
    expect(resNilPtr.results[0].tag).toBe("value");
    if (resNilPtr.results[0].tag === "value") {
      // 30 + 6 + 7 + 0 = 43
      expect(resNilPtr.results[0].value).toBe(43);
    }

    runner.killHost();
  });

  it("executes functions taking a PRNG func with and without seed", async () => {
    const goPath = path.join(tempDir, "prng_test.go");
    fs.writeFileSync(
      goPath,
      `package main

func Sample(prng func() float64) float64 {
    return prng()
}
`
    );

    const env = makeTestEnv(goPath, "Sample");

    const runner = new GoRunner(goPath, "Sample", env);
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
    const unseededRes = await runner.run([{}], 5000);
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
    // asserting the EXACT hit count for single-execution per repetition (s['0'] === 1, not accumulating).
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
        expect(fileCov.s["0"]).toBe(1);
        expect(fileCov.f["0"]).toBe(1);
      }
    }

    runner.killHost();
  });

  it("captures runtime.Assert failures in Go validators and reports failure tuple with message", async () => {
    const goPath = path.join(tempDir, "validator_assert_test.go");
    fs.writeFileSync(
      goPath,
      `package main

import "github.com/nanofuzz/runtime"

func DoubleVal(x int) int {
    return x * 2
}

func DoubleValValidator(r runtime.FuzzTestResult) runtime.ValidatorResult {
    var inVal int
    switch v := r.In[0].(type) {
    case int:
        inVal = v
    case float64:
        inVal = int(v)
    }
    runtime.Assert(inVal > 10, "inVal must be greater than 10")
    return runtime.Pass
}
`
    );

    const program = ProgramFactory.fromFile(goPath, "go");
    const validatorDef = program.functionsExported["DoubleValValidator"];
    const env = makeTestEnv(goPath, "DoubleVal", [validatorDef.getRef()]);

    const runner = new GoRunner(goPath, "DoubleVal", env);
    await runner.onRunStart();

    const res = await runner.run([5], 5000, ["DoubleValValidator"]);
    expect(res.results[0].tag).toBe("value");
    if (res.results[0].tag === "value") {
      expect(res.results[0].validators).toBeDefined();
      const valRes = res.results[0].validators!["DoubleValValidator"];
      expect(valRes).toBeDefined();
      expect(valRes.tag).toBe("value");
      if (valRes.tag === "value") {
        expect(Array.isArray(valRes.value)).toBeTrue();
        if (Array.isArray(valRes.value)) {
          expect(valRes.value[0]).toBe("fail");
          expect(valRes.value[1]).toBe("inVal must be greater than 10");
        }
      }
    }

    // Batch run with repetitions > 1 and validators asserting exact failure tuple
    const batchRes = await runner.run([5], 5000, ["DoubleValValidator"], {}, 3);
    expect(batchRes.results.length).toBe(3);
    for (let i = 0; i < batchRes.results.length; i++) {
      expect(batchRes.results[i].validators).toBeDefined();
      expect(batchRes.results[i].validators!["DoubleValValidator"]).toEqual({
        tag: "value",
        value: ["fail", "inVal must be greater than 10"],
      });
    }

    // Batch run with repetitions > 1 where validator passes
    const batchPassRes = await runner.run(
      [20],
      5000,
      ["DoubleValValidator"],
      {},
      3
    );
    expect(batchPassRes.results.length).toBe(3);
    for (let i = 0; i < batchPassRes.results.length; i++) {
      expect(batchPassRes.results[i].validators).toBeDefined();
      expect(batchPassRes.results[i].validators!["DoubleValValidator"]).toEqual(
        {
          tag: "value",
          value: ["pass"],
        }
      );
    }

    runner.killHost();
  });

  it("evaluates property validators per-repetition on varying outputs in batch mode", async () => {
    const goPath = path.join(tempDir, "batch_varying_val.go");
    fs.writeFileSync(
      goPath,
      `package main

import "github.com/nanofuzz/runtime"

var counter int

func NextVal() int {
    counter++
    if counter == 1 {
        return 20
    }
    return 5
}

func IsGreaterThanTen(r runtime.FuzzTestResult) runtime.ValidatorResult {
    var outVal int
    switch v := r.Out.(type) {
    case int:
        outVal = v
    case float64:
        outVal = int(v)
    }
    if outVal > 10 {
        return runtime.Pass
    }
    return runtime.Fail
}
`
    );

    const program = ProgramFactory.fromFile(goPath, "go");
    const valDef = program.functionsExported["IsGreaterThanTen"];
    const env = makeTestEnv(goPath, "NextVal", [valDef.getRef()]);

    const runner = new GoRunner(goPath, "NextVal", env);
    await runner.onRunStart();

    const batchRes = await runner.run([], 5000, ["IsGreaterThanTen"], {}, 2);
    expect(batchRes.results.length).toBe(2);
    expect(batchRes.results[0].validators?.["IsGreaterThanTen"]).toEqual({
      tag: "value",
      value: ["pass"],
    });
    expect(batchRes.results[1].validators?.["IsGreaterThanTen"]).toEqual({
      tag: "value",
      value: ["fail"],
    });

    runner.killHost();
  });

  it("executes Go property validators when the PUT panics", async () => {
    const goPath = path.join(tempDir, "validator_panic_test.go");
    fs.writeFileSync(
      goPath,
      `package main

import "github.com/nanofuzz/runtime"

func PanickingFn(x int) int {
    if x < 0 {
        panic("negative input rejected")
    }
    return x * 2
}

func PanickingFnValidator(r runtime.FuzzTestResult) runtime.ValidatorResult {
    if r.Exception {
        return runtime.Pass
    }
    return runtime.Fail
}
`
    );

    const program = ProgramFactory.fromFile(goPath, "go");
    const validatorDef = program.functionsExported["PanickingFnValidator"];
    const env = makeTestEnv(goPath, "PanickingFn", [validatorDef.getRef()]);

    const runner = new GoRunner(goPath, "PanickingFn", env);
    await runner.onRunStart();

    const res = await runner.run([-5], 5000, ["PanickingFnValidator"]);
    expect(res.results[0].tag).toBe("error");
    expect(res.results[0].validators).toBeDefined();
    const valRes = res.results[0].validators!["PanickingFnValidator"];
    expect(valRes).toBeDefined();
    expect(valRes.tag).toBe("value");
    if (valRes.tag === "value") {
      expect(valRes.value).toEqual(["pass"]);
    }

    runner.killHost();
  });

  it("handles Go validators with multiple companions, direct returns, custom tuples, and panics", async () => {
    const goPath = path.join(tempDir, "multi_val_test.go");
    fs.writeFileSync(
      goPath,
      `package main

import "github.com/nanofuzz/runtime"

func TargetFn(x int) int {
    return x * 3
}

func PassVal(r runtime.FuzzTestResult) runtime.ValidatorResult {
    return runtime.Pass
}

func FailVal(r runtime.FuzzTestResult) runtime.ValidatorResult {
    return runtime.Fail
}

func UnknownVal(r runtime.FuzzTestResult) runtime.ValidatorResult {
    return runtime.Unknown
}

func PanicVal(r runtime.FuzzTestResult) runtime.ValidatorResult {
    panic("unhandled validator panic")
}

func AssumeVal(r runtime.FuzzTestResult) runtime.ValidatorResult {
    runtime.Assume(false)
    return runtime.Pass
}
`
    );

    const program = ProgramFactory.fromFile(goPath, "go");
    const vPass = program.functionsExported["PassVal"];
    const vFail = program.functionsExported["FailVal"];
    const vUnk = program.functionsExported["UnknownVal"];
    const vPanic = program.functionsExported["PanicVal"];
    const vAssume = program.functionsExported["AssumeVal"];
    const env = makeTestEnv(goPath, "TargetFn", [
      vPass.getRef(),
      vFail.getRef(),
      vUnk.getRef(),
      vPanic.getRef(),
      vAssume.getRef(),
    ]);

    const runner = new GoRunner(goPath, "TargetFn", env);
    await runner.onRunStart();

    const res = await runner.run([4], 5000, [
      "PassVal",
      "FailVal",
      "UnknownVal",
      "PanicVal",
      "AssumeVal",
    ]);

    expect(res.results[0].tag).toBe("value");
    const vals = res.results[0].validators;
    expect(vals).toBeDefined();
    expect(vals!["PassVal"]).toEqual({ tag: "value", value: ["pass"] });
    expect(vals!["FailVal"]).toEqual({ tag: "value", value: ["fail"] });
    expect(vals!["UnknownVal"]).toEqual({ tag: "value", value: ["unknown"] });
    expect(vals!["PanicVal"].tag).toBe("error");
    if (vals!["PanicVal"].tag === "error") {
      expect(vals!["PanicVal"].message).toContain("unhandled validator panic");
    }
    expect(vals!["AssumeVal"]).toEqual({
      tag: "skip",
      message: "precondition not met",
    });

    runner.killHost();
  });

  it("executes Go property validators when the PUT times out", async () => {
    const goPath = path.join(tempDir, "validator_timeout_test.go");
    fs.writeFileSync(
      goPath,
      `package main

import "github.com/nanofuzz/runtime"

func HangingFn(x int) int {
    for {
    }
}

func HangingFnValidator(r runtime.FuzzTestResult) runtime.ValidatorResult {
    if r.Timeout {
        return runtime.Pass
    }
    return runtime.Fail
}
`
    );

    const program = ProgramFactory.fromFile(goPath, "go");
    const validatorDef = program.functionsExported["HangingFnValidator"];
    const env = makeTestEnv(goPath, "HangingFn", [validatorDef.getRef()]);

    const runner = new GoRunner(goPath, "HangingFn", env);
    await runner.onRunStart();

    const res = await runner.run([1], 100, ["HangingFnValidator"]);
    expect(res.results[0].tag).toBe("timeout");
    expect(res.results[0].validators).toBeDefined();
    const valRes = res.results[0].validators!["HangingFnValidator"];
    expect(valRes).toBeDefined();
    expect(valRes.tag).toBe("value");
    if (valRes.tag === "value") {
      expect(valRes.value).toEqual(["pass"]);
    }

    runner.killHost();
  });

  it("reports timed-out Go validators without losing PUT outcomes across repetitions", async () => {
    const goPath = path.join(tempDir, "validator_supervision_test.go");
    fs.writeFileSync(
      goPath,
      `package main

import "github.com/nanofuzz/runtime"

var targetCounter int

func Target(mode int) int {
    if mode == 1 {
        panic("target panic")
    }
    if mode == 2 {
        select {}
    }
    targetCounter++
    return targetCounter
}

func PassValidator(r runtime.FuzzTestResult) runtime.ValidatorResult {
    return runtime.Pass
}

func FailValidator(r runtime.FuzzTestResult) runtime.ValidatorResult {
    return runtime.Fail
}

func UnknownValidator(r runtime.FuzzTestResult) runtime.ValidatorResult {
    return runtime.Unknown
}

func AssertValidator(r runtime.FuzzTestResult) runtime.ValidatorResult {
    runtime.Assert(false, "validator assertion")
    return runtime.Pass
}

func PanicValidator(r runtime.FuzzTestResult) runtime.ValidatorResult {
    panic("validator panic")
}

func HangingValidator(r runtime.FuzzTestResult) runtime.ValidatorResult {
    select {}
}
`
    );

    const program = ProgramFactory.fromFile(goPath, "go");
    const validatorNames = [
      "PassValidator",
      "FailValidator",
      "UnknownValidator",
      "AssertValidator",
      "PanicValidator",
      "HangingValidator",
    ];
    const env = makeTestEnv(
      goPath,
      "Target",
      validatorNames.map((name) => program.functionsExported[name].getRef())
    );
    const runner = new GoRunner(goPath, "Target", env);
    await runner.onRunStart();
    const initialPid = runner.pid;

    for (const testCase of [
      { mode: 0, expectedTag: "value" },
      { mode: 1, expectedTag: "error" },
      { mode: 2, expectedTag: "timeout" },
    ]) {
      for (const repetitions of [1, 3]) {
        const res = await runner.run(
          [testCase.mode],
          100,
          validatorNames,
          {},
          repetitions
        );
        expect(res.results.length).toBe(repetitions);
        for (const item of res.results) {
          expect(item.tag).toBe(testCase.expectedTag);
          expect(item.validators).toBeDefined();
          expect(item.validators!["PassValidator"]).toEqual({
            tag: "value",
            value: ["pass"],
          });
          expect(item.validators!["FailValidator"]).toEqual({
            tag: "value",
            value: ["fail"],
          });
          expect(item.validators!["UnknownValidator"]).toEqual({
            tag: "value",
            value: ["unknown"],
          });
          expect(item.validators!["AssertValidator"]).toEqual({
            tag: "value",
            value: ["fail", "validator assertion"],
          });
          expect(item.validators!["HangingValidator"]).toEqual({
            tag: "timeout",
          });
          expect(item.validators!["PanicValidator"].tag).toBe("error");
          if (item.validators!["PanicValidator"].tag === "error") {
            expect(item.validators!["PanicValidator"].message).toContain(
              "validator panic"
            );
          }
        }
        if (testCase.mode === 0 && repetitions === 3) {
          const outputs = res.results.map((item) => {
            expect(item.tag).toBe("value");
            return item.tag === "value" ? item.value : undefined;
          });
          expect(new Set(outputs).size).toBe(repetitions);
        }
      }
    }

    const afterTimeout = await runner.run([0], 100, ["HangingValidator"]);
    expect(afterTimeout.results[0].tag).toBe("value");
    expect(afterTimeout.results[0].validators?.["HangingValidator"]).toEqual({
      tag: "timeout",
    });
    expect(runner.pid).toBe(initialPid);
    runner.killHost();
  });

  it("provenance environment: propagates extra env variables into go host environment", async () => {
    const goPath = path.join(tempDir, "prov.go");
    fs.writeFileSync(
      goPath,
      `package main

import "os"

func ReadProvenance() string {
    return os.Getenv("NANOFUZZ_PROVENANCE")
}
`
    );

    const env = makeTestEnv(goPath, "ReadProvenance");
    const runner = new GoRunner(goPath, "ReadProvenance", env);
    await runner.onRunStart();

    const expectedProvenance = "SeedInput->Mutation[string-replaceOneChar]";
    const res = await runner.run([], 5000, [], {
      NANOFUZZ_PROVENANCE: expectedProvenance,
    });
    runner.killHost();

    expect(res.results[0].tag).toBe("value");
    if (res.results[0].tag === "value") {
      expect(res.results[0].value).toBe(expectedProvenance);
    }
  });

  it("subprocess crash recovery: respawns host on subsequent run after fatal exit", async () => {
    const goPath = path.join(tempDir, "crash_recovery.go");
    fs.writeFileSync(
      goPath,
      `package main

import "os"

func CrashOrOk(shouldCrash bool) string {
    if shouldCrash {
        os.Exit(1)
    }
    return "recovered"
}
`
    );

    const env = makeTestEnv(goPath, "CrashOrOk");
    const runner = new GoRunner(goPath, "CrashOrOk", env);
    await runner.onRunStart();

    // First call causes fatal process exit
    const crashRes = await runner.run([true], 5000);
    expect(crashRes.results[0].tag).toBe("error");

    // Second call should automatically respawn host and succeed
    const okRes = await runner.run([false], 5000);
    expect(okRes.results[0].tag).toBe("value");
    if (okRes.results[0].tag === "value") {
      expect(okRes.results[0].value).toBe("recovered");
    }

    runner.killHost();
  });

  it("error when host returns empty or undefined or mismatched results", async () => {
    class MockGoHost extends GoHost {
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
        return Buffer.from(JSON.stringify(this._payload), "utf-8");
      }

      public override kill(): void {}
    }

    class TestableGoRunner extends GoRunner {
      public setMockHost(host: GoHost): void {
        this._host = host;
      }
    }

    const runner = new TestableGoRunner("dummy.go", "TargetFn");

    // host returns empty results []
    const mockHost1 = new MockGoHost({ seq: 0, runTime: 0, results: [] });
    runner.setMockHost(mockHost1);
    const resEmpty = await runner.run([1], 2000);
    expect(resEmpty.results.length).toBe(1);
    expect(resEmpty.results[0].tag).toBe("error");
    if (resEmpty.results[0].tag === "error") {
      expect(resEmpty.results[0].message).toContain(
        'Runner "TargetFn" returned 0 results, expected 1'
      );
    }

    // host returns results === undefined
    const mockHost2 = new MockGoHost({ seq: 1, runTime: 0 });
    runner.setMockHost(mockHost2);
    const resUndefined = await runner.run([1], 2000);
    expect(resUndefined.results.length).toBe(1);
    expect(resUndefined.results[0].tag).toBe("error");
    if (resUndefined.results[0].tag === "error") {
      expect(resUndefined.results[0].message).toContain(
        'Runner "TargetFn" returned an invalid host response'
      );
    }

    // host returns mismatched repetition count (requested 4, returned 2)
    const mockHost3 = new MockGoHost({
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
        'Runner "TargetFn" returned 2 results, expected 4'
      );
    }
  });
});
