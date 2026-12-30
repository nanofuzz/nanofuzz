import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { isCoverageHits } from "../../measures/CoverageMeasure";
import { RustRunner } from "./RustRunner";
import { RustHost } from "./RustHost";
import { RunnerFactory } from "../RunnerFactory";
import { FunctionDef } from "../../analysis/FunctionDef";
import { ArgDef } from "../../analysis/ArgDef";
import * as ProgramFactory from "../../analysis/ProgramFactory";
import * as Parser from "../../adapters/ParserAdapter";
import { FuzzEnv } from "../../Types";
import { getDefaultFuzzExecutionOptions } from "../../FuzzerFactory";
import * as JSONN from "../../../Jsonn";

describe("fuzzer/runners/rust/RustRunner: ", () => {
  let tempDir: string;

  beforeAll(async () => {
    await Parser.init();
  });

  beforeEach(() => {
    tempDir = fs.mkdtempSync(
      path.join(fs.realpathSync(os.tmpdir()), "nanofuzz-rustrunner-test-")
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

  it("executes basic Rust functions with numbers and return values", async () => {
    const rsPath = path.join(tempDir, "add.rs");
    fs.writeFileSync(
      rsPath,
      `pub fn add(a: i32, b: i32) -> i32 {
    a + b
}
`
    );

    const program = ProgramFactory.fromFile(rsPath, "rust");
    const fnDef = program.functionsExported["add"];
    const env = createTestEnv(fnDef);

    const runner = new RustRunner(rsPath, "add", env);
    await runner.onRunStart();

    const res = await runner.run([10, 32], 5000);
    expect(res.results[0].tag).toBe("value");
    if (res.results[0].tag === "value") {
      expect(res.results[0].value).toBe(42);
    }

    await runner.onRunEnd();
  });

  it("reports exact hot-loop branch counts through the runner", async () => {
    const rsPath = path.join(tempDir, "coverage.rs");
    fs.writeFileSync(
      rsPath,
      `pub fn count_positive(n: i32) -> i32 {
    let mut count = 0;
    for _ in 0..n.abs() {
        if n > 0 {
            count += 1;
        } else {
            count -= 1;
        }
    }
    count
}
`
    );

    const program = ProgramFactory.fromFile(rsPath, "rust");
    const fnDef = program.functionsExported["count_positive"];
    const env = createTestEnv(fnDef);
    const runner = new RustRunner(rsPath, "count_positive", env);
    await runner.onRunStart();

    const positiveRes = await runner.run([10_000], 5000);
    expect(positiveRes.results[0].tag).toBe("value");
    const positiveCoverage = positiveRes.results[0].coverageData;
    expect(isCoverageHits(positiveCoverage)).toBeTrue();
    if (isCoverageHits(positiveCoverage)) {
      const fileCoverage = Object.values(positiveCoverage)[0];
      expect(fileCoverage.b["0"]).toEqual([10_000, 0]);
    }

    const negativeRes = await runner.run([-7], 5000);
    expect(negativeRes.results[0].tag).toBe("value");
    const negativeCoverage = negativeRes.results[0].coverageData;
    expect(isCoverageHits(negativeCoverage)).toBeTrue();
    if (isCoverageHits(negativeCoverage)) {
      const fileCoverage = Object.values(negativeCoverage)[0];
      expect(fileCoverage.b["0"]).toEqual([0, 7]);
    }

    await runner.onRunEnd();
  });

  it("executes functions with strings, booleans, and vectors", async () => {
    const rsPath = path.join(tempDir, "compound.rs");
    fs.writeFileSync(
      rsPath,
      `pub fn greet(name: &str, count: i32, uppercase: bool, items: Vec<i32>) -> String {
    let mut msg = format!("Hello, {}! count={} sum={}", name, count, items.iter().sum::<i32>());
    if uppercase {
        msg = msg.to_uppercase();
    }
    msg
}
`
    );

    const program = ProgramFactory.fromFile(rsPath, "rust");
    const fnDef = program.functionsExported["greet"];
    const env = createTestEnv(fnDef);

    const runner = new RustRunner(rsPath, "greet", env);
    await runner.onRunStart();

    const res = await runner.run(["Alice", 3, true, [1, 2, 3]], 5000);
    expect(res.results[0].tag).toBe("value");
    if (res.results[0].tag === "value") {
      expect(res.results[0].value).toBe("HELLO, ALICE! COUNT=3 SUM=6");
    }

    await runner.onRunEnd();
  });

  it("executes functions with Box and VecDeque through the runner", async () => {
    const rsPath = path.join(tempDir, "containers.rs");
    fs.writeFileSync(
      rsPath,
      `use std::collections::VecDeque;

pub fn modify_containers(
    mut b: Box<i32>,
    mut q: VecDeque<String>
) -> (Box<i32>, VecDeque<String>) {
    *b += 10;
    q.push_back("end".to_string());
    (b, q)
}
`
    );

    const program = ProgramFactory.fromFile(rsPath, "rust");
    const fnDef = program.functionsExported["modify_containers"];
    const env = createTestEnv(fnDef);

    const runner = new RustRunner(rsPath, "modify_containers", env);
    await runner.onRunStart();

    const res = await runner.run([5, ["start"]], 5000);
    expect(res.results[0].tag).toBe("value");
    if (res.results[0].tag === "value") {
      expect(res.results[0].value).toEqual([15, ["start", "end"]]);
    }

    await runner.onRunEnd();
  });

  it("executes functions with Rc and Arc through the runner", async () => {
    const rsPath = path.join(tempDir, "shared_ptrs.rs");
    fs.writeFileSync(
      rsPath,
      `use std::rc::Rc;
use std::sync::Arc;

pub fn shared_ptrs(r: Rc<i32>, a: Arc<String>) -> (i32, String) {
    (*r + 1, format!("{}_arc", *a))
}
`
    );

    const program = ProgramFactory.fromFile(rsPath, "rust");
    const fnDef = program.functionsExported["shared_ptrs"];
    const env = createTestEnv(fnDef);

    const runner = new RustRunner(rsPath, "shared_ptrs", env);
    await runner.onRunStart();

    const res = await runner.run([41, "nanofuzz"], 5000);
    expect(res.results[0].tag).toBe("value");
    if (res.results[0].tag === "value") {
      expect(res.results[0].value).toEqual([42, "nanofuzz_arc"]);
    }

    await runner.onRunEnd();
  });

  it("executes functions with Maps, Sets, Options, Tuples, Slices, and Fixed Arrays through the runner", async () => {
    const rsPath = path.join(tempDir, "all_collections.rs");
    fs.writeFileSync(
      rsPath,
      `use std::collections::{HashMap, HashSet};

pub fn check_all(
    map: HashMap<String, i32>,
    set: HashSet<i32>,
    opt: Option<String>,
    pair: (i32, bool),
    slice: &[i32],
    arr: [i32; 2],
    ch: char
) -> (i32, usize, String, i32, i32, i32, String) {
    let map_sum: i32 = map.values().sum();
    let set_size = set.len();
    let opt_val = opt.unwrap_or_else(|| "none".to_string());
    let pair_sum = if pair.1 { pair.0 * 2 } else { pair.0 };
    let slice_sum: i32 = slice.iter().sum();
    let arr_sum: i32 = arr[0] + arr[1];
    let ch_str = ch.to_string();
    (map_sum, set_size, opt_val, pair_sum, slice_sum, arr_sum, ch_str)
}
`
    );

    const program = ProgramFactory.fromFile(rsPath, "rust");
    const fnDef = program.functionsExported["check_all"];
    const env = createTestEnv(fnDef);

    const runner = new RustRunner(rsPath, "check_all", env);
    await runner.onRunStart();

    // Test with values populated
    const res1 = await runner.run(
      [
        { a: 10, b: 20 },
        [1, 2, 3],
        "some_val",
        [7, true],
        [1, 2, 3, 4],
        [100, 200],
        "Z",
      ],
      5000
    );
    expect(res1.results[0].tag).toBe("value");
    if (res1.results[0].tag === "value") {
      expect(res1.results[0].value).toEqual([
        30,
        3,
        "some_val",
        14,
        10,
        300,
        "Z",
      ]);
    }

    // Test with Option as null (None), empty collections
    const res2 = await runner.run(
      [{}, [], null, [5, false], [], [0, 0], "a"],
      5000
    );
    expect(res2.results[0].tag).toBe("value");
    if (res2.results[0].tag === "value") {
      expect(res2.results[0].value).toEqual([0, 0, "none", 5, 0, 0, "a"]);
    }

    await runner.onRunEnd();
  });

  it("executes functions taking a PRNG closure with and without seed", async () => {
    const rsPath = path.join(tempDir, "prng_test.rs");
    fs.writeFileSync(
      rsPath,
      `pub fn sample(mut prng: impl FnMut() -> f64) -> f64 {
    prng()
}
`
    );

    const program = ProgramFactory.fromFile(rsPath, "rust");
    const fnDef = program.functionsExported["sample"];
    const env = createTestEnv(fnDef);

    const runner = new RustRunner(rsPath, "sample", env);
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

    await runner.onRunEnd();
  });

  it("executes functions taking and returning structs over MsgPack IPC", async () => {
    const rsPath = path.join(tempDir, "struct_test.rs");
    fs.writeFileSync(
      rsPath,
      `pub struct User {
    pub name: String,
    pub age: u32,
    pub active: bool,
}

pub fn promote_user(u: User) -> User {
    User {
        name: format!("VIP_{}", u.name),
        age: u.age + 1,
        active: true,
    }
}
`
    );

    const program = ProgramFactory.fromFile(rsPath, "rust");
    const fnDef = program.functionsExported["promote_user"];
    const env = createTestEnv(fnDef);

    const runner = new RustRunner(rsPath, "promote_user", env);
    await runner.onRunStart();

    const res = await runner.run(
      [{ name: "Alice", age: 30, active: false }],
      5000
    );
    expect(res.results[0].tag).toBe("value");
    if (res.results[0].tag === "value") {
      expect(res.results[0].value).toEqual({
        name: "VIP_Alice",
        age: 31,
        active: true,
      });
    }

    await runner.onRunEnd();
  });

  it("executes functions with enums and Result over MsgPack IPC", async () => {
    const rsPath = path.join(tempDir, "enum_result_test.rs");
    fs.writeFileSync(
      rsPath,
      `pub enum Action {
    Increment(i32),
    Reset,
}

pub fn handle_action(state: i32, action: Action) -> Result<i32, String> {
    match action {
        Action::Increment(val) => {
            if val < 0 {
                Err("cannot increment by negative".to_string())
            } else {
                Ok(state + val)
            }
        }
        Action::Reset => Ok(0),
    }
}
`
    );

    const program = ProgramFactory.fromFile(rsPath, "rust");
    const fnDef = program.functionsExported["handle_action"];
    const env = createTestEnv(fnDef);

    const runner = new RustRunner(rsPath, "handle_action", env);
    await runner.onRunStart();

    // Data variant returning Ok
    const res1 = await runner.run([10, { Increment: 5 }], 5000);
    expect(res1.results[0].tag).toBe("value");
    if (res1.results[0].tag === "value") {
      expect(res1.results[0].value).toEqual({ Ok: 15 });
    }

    // Data variant returning Err
    const res2 = await runner.run([10, { Increment: -5 }], 5000);
    expect(res2.results[0].tag).toBe("value");
    if (res2.results[0].tag === "value") {
      expect(res2.results[0].value).toEqual({
        Err: "cannot increment by negative",
      });
    }

    // Unit variant returning Ok
    const res3 = await runner.run([10, "Reset"], 5000);
    expect(res3.results[0].tag).toBe("value");
    if (res3.results[0].tag === "value") {
      expect(res3.results[0].value).toEqual({ Ok: 0 });
    }

    await runner.onRunEnd();
  });

  it("catches panics without terminating the host process", async () => {
    const rsPath = path.join(tempDir, "divide.rs");
    fs.writeFileSync(
      rsPath,
      `pub fn divide(a: i32, b: i32) -> i32 {
    if b == 0 {
        panic!("division by zero");
    }
    a / b
}
`
    );

    const program = ProgramFactory.fromFile(rsPath, "rust");
    const fnDef = program.functionsExported["divide"];
    const env = createTestEnv(fnDef);

    const runner = new RustRunner(rsPath, "divide", env);
    await runner.onRunStart();

    // Normal invocation
    const okRes = await runner.run([10, 2], 5000);
    expect(okRes.results[0].tag).toBe("value");
    if (okRes.results[0].tag === "value") {
      expect(okRes.results[0].value).toBe(5);
    }

    // Panic invocation
    const panicRes = await runner.run([10, 0], 5000);
    expect(panicRes.results[0].tag).toBe("error");
    if (panicRes.results[0].tag === "error") {
      expect(panicRes.results[0].name).toBe("Panic");
      expect(panicRes.results[0].message).toContain("division by zero");
      expect(panicRes.results[0].source).toBe("put");
    }

    // Process is still alive and responds to subsequent invocations
    const recoverRes = await runner.run([100, 4], 5000);
    expect(recoverRes.results[0].tag).toBe("value");
    if (recoverRes.results[0].tag === "value") {
      expect(recoverRes.results[0].value).toBe(25);
    }

    await runner.onRunEnd();
  });

  it("catches UnsatisfiedAssumption and reports skip", async () => {
    const rsPath = path.join(tempDir, "filtered.rs");
    fs.writeFileSync(
      rsPath,
      `use nanofuzz_runtime::assume;

pub fn must_be_positive(x: i32) -> i32 {
    assume!(x > 0, "x must be positive");
    x * 2
}
`
    );

    const program = ProgramFactory.fromFile(rsPath, "rust");
    const fnDef = program.functionsExported["must_be_positive"];
    const env = createTestEnv(fnDef);

    const runner = new RustRunner(rsPath, "must_be_positive", env);
    await runner.onRunStart();

    // Valid input
    const okRes = await runner.run([5], 5000);
    expect(okRes.results[0].tag).toBe("value");
    if (okRes.results[0].tag === "value") {
      expect(okRes.results[0].value).toBe(10);
    }

    // Skipped input (unsatisfied assumption)
    const skipRes = await runner.run([-3], 5000);
    expect(skipRes.results[0].tag).toBe("skip");
    if (skipRes.results[0].tag === "skip") {
      expect(skipRes.results[0].message).toBe("x must be positive");
    }

    await runner.onRunEnd();
  });

  it("executes property validators in-host", async () => {
    const rsPath = path.join(tempDir, "validator_test.rs");
    fs.writeFileSync(
      rsPath,
      `use nanofuzz_runtime::FuzzTestResult;

pub fn double(x: i32) -> i32 {
    x * 2
}

pub fn doubleValidator(r: &FuzzTestResult) -> &'static str {
    let in_val: i32 = r.get_in(0).unwrap();
    let out_val: i32 = r.get_out().unwrap();
    if out_val == in_val * 2 {
        "pass"
    } else {
        "fail"
    }
}
`
    );

    const program = ProgramFactory.fromFile(rsPath, "rust");
    const fnDef = program.functionsExported["double"];
    const validatorDef = program.functionsExported["doubleValidator"];
    const env = createTestEnv(fnDef, [validatorDef.getRef()]);

    const runner = new RustRunner(rsPath, "double", env);
    await runner.onRunStart();

    const res = await runner.run([7], 5000, ["doubleValidator"]);
    expect(res.results[0].tag).toBe("value");
    if (res.results[0].tag === "value") {
      expect(res.results[0].value).toBe(14);
      expect(res.results[0].validators).toBeDefined();
      expect(res.results[0].validators!["doubleValidator"]).toEqual({
        tag: "value",
        value: ["pass"],
      });
    }

    // Batch run with repetitions > 1 and validators
    const batchRes = await runner.run([7], 5000, ["doubleValidator"], {}, 3);
    expect(batchRes.results.length).toBe(3);
    for (let i = 0; i < batchRes.results.length; i++) {
      expect(batchRes.results[i].validators).toBeDefined();
      expect(batchRes.results[i].validators!["doubleValidator"]).toEqual({
        tag: "value",
        value: ["pass"],
      });
    }

    await runner.onRunEnd();
  });

  it("captures rust assert! failures in validators and reports failure tuple with message", async () => {
    const rsPath = path.join(tempDir, "assert_validator_test.rs");
    fs.writeFileSync(
      rsPath,
      `use nanofuzz_runtime::{FuzzTestResult, assert};

pub fn identity(x: i32) -> i32 {
    x
}

pub fn assertValidator(r: &FuzzTestResult) -> &'static str {
    let in_val: i32 = r.get_in(0).unwrap();
    assert!(in_val > 10, "in_val must be greater than 10");
    "pass"
}
`
    );

    const program = ProgramFactory.fromFile(rsPath, "rust");
    const fnDef = program.functionsExported["identity"];
    const validatorDef = program.functionsExported["assertValidator"];
    const env = createTestEnv(fnDef, [validatorDef.getRef()]);

    const runner = new RustRunner(rsPath, "identity", env);
    await runner.onRunStart();

    const res = await runner.run([5], 5000, ["assertValidator"]);
    expect(res.results[0].tag).toBe("value");
    if (res.results[0].tag === "value") {
      expect(res.results[0].validators).toBeDefined();
      const valRes = res.results[0].validators!["assertValidator"];
      expect(valRes).toBeDefined();
      expect(valRes.tag).toBe("value");
      if (valRes.tag === "value") {
        expect(Array.isArray(valRes.value)).toBeTrue();
        if (Array.isArray(valRes.value)) {
          expect(valRes.value[0]).toBe("fail");
          expect(valRes.value[1]).toContain("in_val must be greater than 10");
        }
      }
    }

    // Batch run with repetitions > 1 and validators asserting exact failure tuple
    const batchRes = await runner.run([5], 5000, ["assertValidator"], {}, 3);
    expect(batchRes.results.length).toBe(3);
    for (let i = 0; i < batchRes.results.length; i++) {
      expect(batchRes.results[i].validators).toBeDefined();
      expect(batchRes.results[i].validators!["assertValidator"]).toEqual({
        tag: "value",
        value: ["fail", "in_val must be greater than 10"],
      });
    }

    // Batch run with repetitions > 1 where validator passes
    const batchPassRes = await runner.run(
      [20],
      5000,
      ["assertValidator"],
      {},
      3
    );
    expect(batchPassRes.results.length).toBe(3);
    for (let i = 0; i < batchPassRes.results.length; i++) {
      expect(batchPassRes.results[i].validators).toBeDefined();
      expect(batchPassRes.results[i].validators!["assertValidator"]).toEqual({
        tag: "value",
        value: ["pass"],
      });
    }

    await runner.onRunEnd();
  });

  it("evaluates property validators per-repetition on varying outputs in batch mode", async () => {
    const rsPath = path.join(tempDir, "batch_varying_val.rs");
    fs.writeFileSync(
      rsPath,
      `use nanofuzz_runtime::FuzzTestResult;
use std::sync::atomic::{AtomicI32, Ordering};

static COUNTER: AtomicI32 = AtomicI32::new(0);

pub fn next_val() -> i32 {
    let c = COUNTER.fetch_add(1, Ordering::SeqCst);
    if c == 0 { 20 } else { 5 }
}

pub fn is_greater_than_ten(r: &FuzzTestResult) -> &'static str {
    let out_val: i32 = r.get_out().unwrap_or(0);
    if out_val > 10 { "pass" } else { "fail" }
}
`
    );

    const program = ProgramFactory.fromFile(rsPath, "rust");
    const fnDef = program.functionsExported["next_val"];
    const valDef = program.functionsExported["is_greater_than_ten"];
    const env = createTestEnv(fnDef, [valDef.getRef()]);

    const runner = new RustRunner(rsPath, "next_val", env);
    await runner.onRunStart();

    const batchRes = await runner.run([], 5000, ["is_greater_than_ten"], {}, 2);
    expect(batchRes.results.length).toBe(2);
    expect(batchRes.results[0].validators?.["is_greater_than_ten"]).toEqual({
      tag: "value",
      value: ["pass"],
    });
    expect(batchRes.results[1].validators?.["is_greater_than_ten"]).toEqual({
      tag: "value",
      value: ["fail"],
    });

    await runner.onRunEnd();
  });

  it("handles timeouts and recovers cleanly on subsequent calls", async () => {
    const rsPath = path.join(tempDir, "timeout_test.rs");
    fs.writeFileSync(
      rsPath,
      `pub fn loop_or_add(hang: bool, a: i32) -> i32 {
    if hang {
        loop {}
    }
    a + 1
}
`
    );

    const program = ProgramFactory.fromFile(rsPath, "rust");
    const fnDef = program.functionsExported["loop_or_add"];
    const env = createTestEnv(fnDef);

    const runner = new RustRunner(rsPath, "loop_or_add", env);
    await runner.onRunStart();

    // Call that times out
    const timeoutRes = await runner.run([true, 10], 100);
    expect(timeoutRes.results[0].tag).toBe("timeout");
    expect(runner.restarts.length).toBe(1);
    expect(runner.pid).toBeUndefined();

    // Next call succeeds after the host restarts
    const okRes = await runner.run([false, 10], 5000);
    expect(okRes.results[0].tag).toBe("value");
    if (okRes.results[0].tag === "value") {
      expect(okRes.results[0].value).toBe(11);
    }

    await runner.onRunEnd();
  });

  it("is instantiated correctly via RunnerFactory", () => {
    const rsPath = path.join(tempDir, "sample.rs");
    fs.writeFileSync(rsPath, "pub fn add(a: i32) -> i32 { a }");

    const program = ProgramFactory.fromFile(rsPath, "rust");
    const fnDef = program.functionsExported["add"];
    const env = createTestEnv(fnDef);

    const runner = RunnerFactory(env, rsPath, "add");
    expect(runner instanceof RustRunner).toBeTrue();
  });

  it("recovers from host abort with sanitizer diagnostic and respawns host", async () => {
    const rsPath = path.join(tempDir, "sanitizer_abort.rs");
    fs.writeFileSync(
      rsPath,
      `pub fn add(a: i32, b: i32) -> i32 {
    a + b
}
`
    );

    const program = ProgramFactory.fromFile(rsPath, "rust");
    const fnDef = program.functionsExported["add"];
    const env = createTestEnv(fnDef);

    const runner = new RustRunner(rsPath, "add", env);
    await runner.onRunStart();

    // Verify initial run succeeds
    const res1 = await runner.run([1, 2], 5000);
    expect(res1.results[0].tag).toBe("value");

    // Simulate active borrow sanitizer on the runner
    runner.setSanitizerNameForTest("borrow");

    runner.simulateHostAbortForTest(
      "==12345==ERROR: BorrowSanitizer: conflicting write to active shared borrow at 0x7fff\n" +
        "    #0 0x555555562143 in target::add (src/target_instrumented.rs:2)\n",
      134,
      1
    );

    const res2 = await runner.run([3, 4], 5000, [], {}, 3);
    expect(res2.results.length).toBe(3);
    expect(res2.results[0].tag).toBe("value");
    if (res2.results[0].tag === "value") {
      expect(res2.results[0].value).toBe(7);
    }
    expect(res2.results[1].tag).toBe("error");
    if (res2.results[1].tag === "error") {
      expect(res2.results[1].name).toBe("BorrowSanitizerError");
      expect(res2.results[1].message).toContain(
        "conflicting write to active shared borrow"
      );
    }
    expect(res2.results[2].tag).toBe("value");
    if (res2.results[2].tag === "value") {
      expect(res2.results[2].value).toBe(7);
    }

    // Runner should re-arm and run subsequent inputs cleanly
    runner.setSanitizerNameForTest("none");
    const res3 = await runner.run([5, 6], 5000);
    expect(res3.results[0].tag).toBe("value");
    if (res3.results[0].tag === "value") {
      expect(res3.results[0].value).toBe(11);
    }

    await runner.onRunEnd();
  });

  it("executes Rust property validators when the PUT panics", async () => {
    const rsPath = path.join(tempDir, "validator_panic_test.rs");
    fs.writeFileSync(
      rsPath,
      `use nanofuzz_runtime::FuzzTestResult;

pub fn panicking_fn(x: i32) -> i32 {
    if x < 0 {
        panic!("negative input rejected");
    }
    x * 2
}

pub fn panic_validator(r: &FuzzTestResult) -> &'static str {
    if r.exception {
        "pass"
    } else {
        "fail"
    }
}
`
    );

    const program = ProgramFactory.fromFile(rsPath, "rust");
    const fnDef = program.functionsExported["panicking_fn"];
    const validatorDef = program.functionsExported["panic_validator"];
    const env = createTestEnv(fnDef, [validatorDef.getRef()]);

    const runner = new RustRunner(rsPath, "panicking_fn", env);
    await runner.onRunStart();

    const res = await runner.run([-5], 5000, ["panic_validator"]);
    expect(res.results[0].tag).toBe("error");
    expect(res.results[0].validators).toBeDefined();
    const valRes = res.results[0].validators!["panic_validator"];
    expect(valRes).toBeDefined();
    expect(valRes.tag).toBe("value");
    if (valRes.tag === "value") {
      expect(valRes.value).toEqual(["pass"]);
    }

    await runner.onRunEnd();
  });

  it("handles Rust validators with multiple companions, direct returns, and unhandled panics", async () => {
    const rsPath = path.join(tempDir, "multi_val_test.rs");
    fs.writeFileSync(
      rsPath,
      `use nanofuzz_runtime::{FuzzTestResult, ValidatorResult};

pub fn target(x: i32) -> i32 {
    x * 2
}

pub fn pass_validator(_r: &FuzzTestResult) -> ValidatorResult {
    ValidatorResult::Pass
}

pub fn fail_validator(_r: &FuzzTestResult) -> ValidatorResult {
    ValidatorResult::Fail
}

pub fn unknown_validator(_r: &FuzzTestResult) -> ValidatorResult {
    ValidatorResult::Unknown
}

pub fn panic_validator(_r: &FuzzTestResult) -> ValidatorResult {
    panic!("validator panic: unhandled defect");
}

pub fn crash_validator(_r: &FuzzTestResult) -> ValidatorResult {
    let empty: Vec<i32> = Vec::new();
    let _val = empty[99];
    ValidatorResult::Pass
}
`
    );

    const program = ProgramFactory.fromFile(rsPath, "rust");
    const fnDef = program.functionsExported["target"];
    const vPass = program.functionsExported["pass_validator"];
    const vFail = program.functionsExported["fail_validator"];
    const vUnk = program.functionsExported["unknown_validator"];
    const vPanic = program.functionsExported["panic_validator"];
    const vCrash = program.functionsExported["crash_validator"];
    const env = createTestEnv(fnDef, [
      vPass.getRef(),
      vFail.getRef(),
      vUnk.getRef(),
      vPanic.getRef(),
      vCrash.getRef(),
    ]);

    const runner = new RustRunner(rsPath, "target", env);
    await runner.onRunStart();

    const res = await runner.run([10], 5000, [
      "pass_validator",
      "fail_validator",
      "unknown_validator",
      "panic_validator",
      "crash_validator",
    ]);

    expect(res.results[0].tag).toBe("value");
    const vals = res.results[0].validators;
    expect(vals).toBeDefined();
    expect(vals!["pass_validator"]).toEqual({ tag: "value", value: ["pass"] });
    expect(vals!["fail_validator"]).toEqual({ tag: "value", value: ["fail"] });
    expect(vals!["unknown_validator"]).toEqual({
      tag: "value",
      value: ["unknown"],
    });
    expect(vals!["panic_validator"].tag).toBe("error");
    if (vals!["panic_validator"].tag === "error") {
      expect(vals!["panic_validator"].message).toContain(
        "validator panic: unhandled defect"
      );
    }
    // Natural crash must be detected as an error, NOT a test failure tuple
    expect(vals!["crash_validator"].tag).toBe("error");

    await runner.onRunEnd();
  });

  it("executes Rust property validators when the PUT times out", async () => {
    const rsPath = path.join(tempDir, "validator_timeout_test.rs");
    fs.writeFileSync(
      rsPath,
      `use nanofuzz_runtime::{FuzzTestResult, ValidatorResult};

pub fn hanging_fn(x: i32) -> i32 {
    loop {}
}

pub fn hanging_validator(r: &FuzzTestResult) -> ValidatorResult {
    if r.timeout {
        ValidatorResult::Pass
    } else {
        ValidatorResult::Fail
    }
}
`
    );

    const program = ProgramFactory.fromFile(rsPath, "rust");
    const fnDef = program.functionsExported["hanging_fn"];
    const validatorDef = program.functionsExported["hanging_validator"];
    const env = createTestEnv(fnDef, [validatorDef.getRef()]);

    const runner = new RustRunner(rsPath, "hanging_fn", env);
    await runner.onRunStart();

    const res = await runner.run([1], 100, ["hanging_validator"]);
    expect(res.results[0].tag).toBe("timeout");
    expect(res.results[0].validators).toBeDefined();
    const valRes = res.results[0].validators!["hanging_validator"];
    expect(valRes).toBeDefined();
    expect(valRes.tag).toBe("value");
    if (valRes.tag === "value") {
      expect(valRes.value).toEqual(["pass"]);
    }

    await runner.onRunEnd();
  });

  it("isolates mixed property validators (pass, assert fail, error, timeout) when PUT returns value across 1 and 3 repetitions", async () => {
    const rsPath = path.join(tempDir, "put_value_matrix.rs");
    fs.writeFileSync(
      rsPath,
      `use nanofuzz_runtime::{FuzzTestResult, ValidatorResult};
use std::time::SystemTime;

pub fn compute_val(x: i32) -> u64 {
    let now = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).unwrap().as_nanos() as u64;
    now.wrapping_add(x as u64)
}

pub fn pass_val(_r: &FuzzTestResult) -> &'static str {
    "pass"
}

pub fn assert_fail_val(_r: &FuzzTestResult) -> &'static str {
    nanofuzz_runtime::assert!(false, "custom assert failure");
    "pass"
}

pub fn error_val(_r: &FuzzTestResult) -> &'static str {
    panic!("validator crashed unexpectedly");
}

pub fn hanging_val(_r: &FuzzTestResult) -> &'static str {
    loop {}
}
`
    );

    const program = ProgramFactory.fromFile(rsPath, "rust");
    const fnDef = program.functionsExported["compute_val"];
    const vPass = program.functionsExported["pass_val"];
    const vAssert = program.functionsExported["assert_fail_val"];
    const vError = program.functionsExported["error_val"];
    const vHang = program.functionsExported["hanging_val"];
    const env = createTestEnv(fnDef, [
      vPass.getRef(),
      vAssert.getRef(),
      vError.getRef(),
      vHang.getRef(),
    ]);

    const runner = new RustRunner(rsPath, "compute_val", env);
    await runner.onRunStart();

    const validatorNames = [
      "pass_val",
      "assert_fail_val",
      "error_val",
      "hanging_val",
    ];

    const res1 = await runner.run([10], 150, validatorNames, {}, 1);
    expect(res1.results.length).toBe(1);
    expect(res1.results[0].tag).toBe("value");
    const vals1 = res1.results[0].validators;
    expect(vals1).toBeDefined();
    expect(vals1!["pass_val"]).toEqual({ tag: "value", value: ["pass"] });
    expect(vals1!["assert_fail_val"]).toEqual({
      tag: "value",
      value: ["fail", "custom assert failure"],
    });
    expect(vals1!["error_val"].tag).toBe("error");
    if (vals1!["error_val"].tag === "error") {
      expect(vals1!["error_val"].message).toContain(
        "validator crashed unexpectedly"
      );
    }
    expect(vals1!["hanging_val"]).toEqual({ tag: "timeout" });

    const res3 = await runner.run([10], 150, validatorNames, {}, 3);
    expect(res3.results.length).toBe(3);
    for (let i = 0; i < 3; i++) {
      expect(res3.results[i].tag).toBe("value");
      const v = res3.results[i].validators;
      expect(v).toBeDefined();
      expect(v!["pass_val"]).toEqual({ tag: "value", value: ["pass"] });
      expect(v!["assert_fail_val"]).toEqual({
        tag: "value",
        value: ["fail", "custom assert failure"],
      });
      expect(v!["error_val"].tag).toBe("error");
      if (v!["error_val"].tag === "error") {
        expect(v!["error_val"].message).toContain(
          "validator crashed unexpectedly"
        );
      }
      expect(v!["hanging_val"]).toEqual({ tag: "timeout" });
    }
    if (res3.results[0].tag === "value" && res3.results[1].tag === "value") {
      expect(res3.results[0].value).not.toEqual(res3.results[1].value);
    }

    await runner.onRunEnd();
  });

  it("isolates mixed property validators (pass, assert fail, error, timeout) when PUT panics across 1 and 3 repetitions", async () => {
    const rsPath = path.join(tempDir, "put_panic_matrix.rs");
    fs.writeFileSync(
      rsPath,
      `use nanofuzz_runtime::{FuzzTestResult, ValidatorResult};

pub fn panicking_put(x: i32) -> i32 {
    panic!("put panic: invalid value {}", x);
}

pub fn exn_pass_val(r: &FuzzTestResult) -> &'static str {
    if r.exception {
        "pass"
    } else {
        "fail"
    }
}

pub fn assert_fail_val(_r: &FuzzTestResult) -> &'static str {
    nanofuzz_runtime::assert!(false, "custom assert failure");
    "pass"
}

pub fn error_val(_r: &FuzzTestResult) -> &'static str {
    panic!("validator crashed unexpectedly");
}

pub fn hanging_val(_r: &FuzzTestResult) -> &'static str {
    loop {}
}
`
    );

    const program = ProgramFactory.fromFile(rsPath, "rust");
    const fnDef = program.functionsExported["panicking_put"];
    const vPass = program.functionsExported["exn_pass_val"];
    const vAssert = program.functionsExported["assert_fail_val"];
    const vError = program.functionsExported["error_val"];
    const vHang = program.functionsExported["hanging_val"];
    const env = createTestEnv(fnDef, [
      vPass.getRef(),
      vAssert.getRef(),
      vError.getRef(),
      vHang.getRef(),
    ]);

    const runner = new RustRunner(rsPath, "panicking_put", env);
    await runner.onRunStart();

    const validatorNames = [
      "exn_pass_val",
      "assert_fail_val",
      "error_val",
      "hanging_val",
    ];

    const res1 = await runner.run([42], 150, validatorNames, {}, 1);
    expect(res1.results.length).toBe(1);
    const item1 = res1.results[0];
    expect(item1.tag).toBe("error");
    if (item1.tag === "error") {
      expect(item1.isPanic).toBe(true);
      expect(item1.message).toContain("put panic: invalid value 42");
    }
    const vals1 = item1.validators;
    expect(vals1).toBeDefined();
    expect(vals1!["exn_pass_val"]).toEqual({ tag: "value", value: ["pass"] });
    expect(vals1!["assert_fail_val"]).toEqual({
      tag: "value",
      value: ["fail", "custom assert failure"],
    });
    expect(vals1!["error_val"].tag).toBe("error");
    if (vals1!["error_val"].tag === "error") {
      expect(vals1!["error_val"].message).toContain(
        "validator crashed unexpectedly"
      );
    }
    expect(vals1!["hanging_val"]).toEqual({ tag: "timeout" });

    const res3 = await runner.run([42], 150, validatorNames, {}, 3);
    expect(res3.results.length).toBe(3);
    for (let i = 0; i < 3; i++) {
      const item3 = res3.results[i];
      expect(item3.tag).toBe("error");
      if (item3.tag === "error") {
        expect(item3.isPanic).toBe(true);
        expect(item3.message).toContain("put panic: invalid value 42");
      }
      const v = item3.validators;
      expect(v).toBeDefined();
      expect(v!["exn_pass_val"]).toEqual({ tag: "value", value: ["pass"] });
      expect(v!["assert_fail_val"]).toEqual({
        tag: "value",
        value: ["fail", "custom assert failure"],
      });
      expect(v!["error_val"].tag).toBe("error");
      if (v!["error_val"].tag === "error") {
        expect(v!["error_val"].message).toContain(
          "validator crashed unexpectedly"
        );
      }
      expect(v!["hanging_val"]).toEqual({ tag: "timeout" });
    }

    await runner.onRunEnd();
  });

  it("isolates mixed property validators (pass, assert fail, error, timeout) when PUT times out across 1 and 3 repetitions", async () => {
    const rsPath = path.join(tempDir, "put_timeout_matrix.rs");
    fs.writeFileSync(
      rsPath,
      `use nanofuzz_runtime::{FuzzTestResult, ValidatorResult};

pub fn hanging_target(x: i32) -> i32 {
    loop {}
}

pub fn timeout_pass_val(r: &FuzzTestResult) -> &'static str {
    if r.timeout {
        "pass"
    } else {
        "fail"
    }
}

pub fn assert_fail_val(_r: &FuzzTestResult) -> &'static str {
    nanofuzz_runtime::assert!(false, "custom assert failure");
    "pass"
}

pub fn error_val(_r: &FuzzTestResult) -> &'static str {
    panic!("validator crashed unexpectedly");
}

pub fn hanging_val(_r: &FuzzTestResult) -> &'static str {
    loop {}
}
`
    );

    const program = ProgramFactory.fromFile(rsPath, "rust");
    const fnDef = program.functionsExported["hanging_target"];
    const vPass = program.functionsExported["timeout_pass_val"];
    const vAssert = program.functionsExported["assert_fail_val"];
    const vError = program.functionsExported["error_val"];
    const vHang = program.functionsExported["hanging_val"];
    const env = createTestEnv(fnDef, [
      vPass.getRef(),
      vAssert.getRef(),
      vError.getRef(),
      vHang.getRef(),
    ]);

    const runner = new RustRunner(rsPath, "hanging_target", env);
    await runner.onRunStart();

    const validatorNames = [
      "timeout_pass_val",
      "assert_fail_val",
      "error_val",
      "hanging_val",
    ];

    const res1 = await runner.run([1], 150, validatorNames, {}, 1);
    expect(res1.results.length).toBe(1);
    expect(res1.results[0].tag).toBe("timeout");
    const vals1 = res1.results[0].validators;
    expect(vals1).toBeDefined();
    expect(vals1!["timeout_pass_val"]).toEqual({
      tag: "value",
      value: ["pass"],
    });
    expect(vals1!["assert_fail_val"]).toEqual({
      tag: "value",
      value: ["fail", "custom assert failure"],
    });
    expect(vals1!["error_val"].tag).toBe("error");
    if (vals1!["error_val"].tag === "error") {
      expect(vals1!["error_val"].message).toContain(
        "validator crashed unexpectedly"
      );
    }
    expect(vals1!["hanging_val"]).toEqual({ tag: "timeout" });

    const res3 = await runner.run([1], 150, validatorNames, {}, 3);
    expect(res3.results.length).toBe(3);
    for (let i = 0; i < 3; i++) {
      expect(res3.results[i].tag).toBe("timeout");
      const v = res3.results[i].validators;
      expect(v).toBeDefined();
      expect(v!["timeout_pass_val"]).toEqual({
        tag: "value",
        value: ["pass"],
      });
      expect(v!["assert_fail_val"]).toEqual({
        tag: "value",
        value: ["fail", "custom assert failure"],
      });
      expect(v!["error_val"].tag).toBe("error");
      if (v!["error_val"].tag === "error") {
        expect(v!["error_val"].message).toContain(
          "validator crashed unexpectedly"
        );
      }
      expect(v!["hanging_val"]).toEqual({ tag: "timeout" });
    }

    await runner.onRunEnd();
  });

  it("provenance environment: propagates extra env variables into rust host environment", async () => {
    const rsPath = path.join(tempDir, "prov.rs");
    fs.writeFileSync(
      rsPath,
      `pub fn read_provenance() -> String {
    std::env::var("NANOFUZZ_PROVENANCE").unwrap_or_else(|_| "none".to_string())
}
`
    );

    const program = ProgramFactory.fromFile(rsPath, "rust");
    const fnDef = program.functionsExported["read_provenance"];
    const env = createTestEnv(fnDef);

    const runner = new RustRunner(rsPath, "read_provenance", env);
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
  });

  it("subprocess crash recovery: respawns host on subsequent run after fatal process exit", async () => {
    const rsPath = path.join(tempDir, "crash_recovery.rs");
    fs.writeFileSync(
      rsPath,
      `pub fn crash_or_ok(should_crash: bool) -> String {
    if should_crash {
        std::process::exit(1);
    }
    "recovered".to_string()
}
`
    );

    const program = ProgramFactory.fromFile(rsPath, "rust");
    const fnDef = program.functionsExported["crash_or_ok"];
    const env = createTestEnv(fnDef);

    const runner = new RustRunner(rsPath, "crash_or_ok", env);
    await runner.onRunStart();

    // First call causes fatal process exit
    const crashRes = await runner.run([true], 5000);
    expect(crashRes.results[0].tag).toBe("error");
    expect(runner.restarts.length).toBe(1);
    expect(runner.restarts[0].reason).toBe("crash");

    // Second call should automatically respawn host and succeed
    const okRes = await runner.run([false], 5000);
    expect(okRes.results[0].tag).toBe("value");
    if (okRes.results[0].tag === "value") {
      expect(okRes.results[0].value).toBe("recovered");
    }
    expect(runner.restarts.length).toBe(1);

    await runner.onRunEnd();
  });

  it("error when host returns empty or undefined or mismatched results", async () => {
    class MockRustHost extends RustHost {
      private _payloads: unknown[];

      constructor(payloads: unknown | unknown[]) {
        super(process.execPath, []);
        this._payloads = Array.isArray(payloads) ? payloads : [payloads];
      }

      public override get isActive(): boolean {
        return true;
      }

      public override sendMessage(_buf: string | Buffer): void {}

      public override async getResponseBuffer(): Promise<Buffer> {
        const packed = JSONN.pack(this._payloads.shift());
        return Buffer.from(packed.buffer, packed.byteOffset, packed.byteLength);
      }

      public override kill(): void {}
    }

    class TestableRustRunner extends RustRunner {
      private _queuedHosts: RustHost[] = [];

      public setMockHost(host: RustHost): void {
        this._host = host;
      }

      public queueMockHosts(hosts: RustHost[]): void {
        this._queuedHosts.push(...hosts);
      }

      protected override async _getHost(): Promise<RustHost> {
        if (this._host?.isActive) {
          return this._host;
        }
        const host = this._queuedHosts.shift();
        if (!host) {
          throw new Error("No mock Rust host configured");
        }
        this._host = host;
        return host;
      }
    }

    const runner = new TestableRustRunner("dummy.rs", "sample");

    // host returns empty results []
    const mockHost1 = new MockRustHost({ seq: 0, runTime: 0, results: [] });
    runner.setMockHost(mockHost1);
    const resEmpty = await runner.run([1], 2000);
    expect(resEmpty.results.length).toBe(1);
    expect(resEmpty.results[0].tag).toBe("error");
    if (resEmpty.results[0].tag === "error") {
      expect(resEmpty.results[0].message).toContain(
        'Runner "sample" returned 0 results, expected 1'
      );
    }

    // host returns results === undefined
    const mockHost2 = new MockRustHost({ seq: 1, runTime: 0 });
    runner.setMockHost(mockHost2);
    const resUndefined = await runner.run([1], 2000);
    expect(resUndefined.results.length).toBe(1);
    expect(resUndefined.results[0].tag).toBe("error");
    if (resUndefined.results[0].tag === "error") {
      expect(resUndefined.results[0].message).toContain(
        'Runner "sample" returned an invalid host response'
      );
    }

    // RustRunner receives and preserves one host result per repetition.
    runner.setMockHost(
      new MockRustHost([
        { seq: 2, runTime: 1, results: [{ tag: "value", value: 1 }] },
        {
          seq: 3,
          runTime: 1,
          results: [
            { tag: "value", value: 2 },
            { tag: "value", value: 3 },
          ],
        },
      ])
    );
    runner.queueMockHosts([
      new MockRustHost([
        { seq: 4, runTime: 1, results: [{ tag: "value", value: 4 }] },
        { seq: 5, runTime: 1, results: [{ tag: "value", value: 5 }] },
      ]),
    ]);
    const resMismatched = await runner.run([1], 2000, [], {}, 4);
    expect(resMismatched.results.length).toBe(4);
    expect(resMismatched.results[0]).toEqual({ tag: "value", value: 1 });
    expect(resMismatched.results[1].tag).toBe("error");
    if (resMismatched.results[1].tag === "error") {
      expect(resMismatched.results[1].message).toContain(
        'Runner "sample" returned 2 results, expected 1'
      );
    }
    expect(resMismatched.results[2]).toEqual({ tag: "value", value: 4 });
    expect(resMismatched.results[3]).toEqual({ tag: "value", value: 5 });
  });
});

// ============================================================================
// Helper Functions
// ============================================================================

function createTestEnv(
  fnDef: FunctionDef,
  validators: FuzzEnv["validators"] = []
): FuzzEnv {
  return {
    function: fnDef,
    options: {
      argDefaults: ArgDef.getDefaultOptions(),
      maxTests: 100,
      maxDupeInputs: 50,
      maxFailures: 0,
      fnTimeout: 100,
      suiteTimeout: 0,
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
} // fn: createTestEnv
