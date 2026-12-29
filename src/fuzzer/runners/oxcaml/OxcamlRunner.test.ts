import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { isCoverageHits } from "../../measures/CoverageMeasure";
import { OxcamlRunner } from "./OxcamlRunner";
import { OxcamlHost } from "./OxcamlHost";
import { RunnerFactory } from "../RunnerFactory";
import { FunctionDef } from "../../analysis/FunctionDef";
import { ArgDef } from "../../analysis/ArgDef";
import * as ProgramFactory from "../../analysis/ProgramFactory";
import * as Parser from "../../adapters/ParserAdapter";
import { FuzzEnv } from "../../Types";
import { getDefaultFuzzExecutionOptions } from "../../FuzzerFactory";
import * as JSONN from "../../../Jsonn";

describe("fuzzer/runners/oxcaml/OxcamlRunner: ", () => {
  let tempDir: string;

  beforeAll(async () => {
    await Parser.init();
  });

  beforeEach(() => {
    tempDir = fs.mkdtempSync(
      path.join(fs.realpathSync(os.tmpdir()), "nanofuzz-oxcamlrunner-test-")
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

  it("executes basic OCaml functions with numbers and return values", async () => {
    const mlPath = path.join(tempDir, "add.ml");
    fs.writeFileSync(
      mlPath,
      `let add (a : int) (b : int) : int =
  a + b
`
    );

    const program = ProgramFactory.fromFile(mlPath, "oxcaml");
    const fnDef = program.functionsExported["add"];
    const env = createTestEnv(fnDef);

    const runner = new OxcamlRunner(mlPath, "add", env);
    await runner.onRunStart();

    const res = await runner.run([10, 32], 5000);
    expect(res.results[0].tag).toBe("value");
    if (res.results[0].tag === "value") {
      expect(res.results[0].value).toBe(42);
    }

    await runner.onRunEnd();
  });

  it("executes functions with strings, booleans, and lists", async () => {
    const mlPath = path.join(tempDir, "compound.ml");
    fs.writeFileSync(
      mlPath,
      `let greet (name : string) (count : int) (uppercase : bool) (items : int list) : string =
  let sum = List.fold_left (+) 0 items in
  let msg = Printf.sprintf "Hello, %s! count=%d sum=%d" name count sum in
  if uppercase then String.uppercase_ascii msg else msg
`
    );

    const program = ProgramFactory.fromFile(mlPath, "oxcaml");
    const fnDef = program.functionsExported["greet"];
    const env = createTestEnv(fnDef);

    const runner = new OxcamlRunner(mlPath, "greet", env);
    await runner.onRunStart();

    const res = await runner.run(["Alice", 3, true, [1, 2, 3]], 5000);
    expect(res.results[0].tag).toBe("value");
    if (res.results[0].tag === "value") {
      expect(res.results[0].value).toBe("HELLO, ALICE! COUNT=3 SUM=6");
    }

    await runner.onRunEnd();
  });

  it("catches exceptions without terminating the host process", async () => {
    const mlPath = path.join(tempDir, "divide.ml");
    fs.writeFileSync(
      mlPath,
      `let divide (a : int) (b : int) : int =
  if b = 0 then
    raise (Failure "division by zero")
  else
    a / b
`
    );

    const program = ProgramFactory.fromFile(mlPath, "oxcaml");
    const fnDef = program.functionsExported["divide"];
    const env = createTestEnv(fnDef);

    const runner = new OxcamlRunner(mlPath, "divide", env);
    await runner.onRunStart();

    // Normal invocation
    const okRes = await runner.run([10, 2], 5000);
    expect(okRes.results[0].tag).toBe("value");
    if (okRes.results[0].tag === "value") {
      expect(okRes.results[0].value).toBe(5);
    }

    // Exception invocation
    const errRes = await runner.run([10, 0], 5000);
    expect(errRes.results[0].tag).toBe("error");
    if (errRes.results[0].tag === "error") {
      expect(errRes.results[0].message).toContain("division by zero");
      expect(errRes.results[0].stack).toBeDefined();
      expect(errRes.results[0].stack).toContain("divide.ml");
    }

    // Host should still be alive and responsive
    const nextOkRes = await runner.run([20, 4], 5000);
    expect(nextOkRes.results[0].tag).toBe("value");
    if (nextOkRes.results[0].tag === "value") {
      expect(nextOkRes.results[0].value).toBe(5);
    }

    await runner.onRunEnd();
  });

  it("executes in-host property validators and reports pass/fail", async () => {
    const mlPath = path.join(tempDir, "validator_test.ml");
    fs.writeFileSync(
      mlPath,
      `let double (x : int) : int =
  x * 2

let doubleValidator (result : Nanofuzz_runtime.fuzz_test_result) : Nanofuzz_runtime.validator_result =
  match Nanofuzz_runtime.get_in 0 result with
  | Some (\`Int x) ->
    (match Nanofuzz_runtime.get_out result with
     | \`Int out_val ->
       if out_val = x * 2 then Nanofuzz_runtime.Pass else Nanofuzz_runtime.Fail
     | _ -> Nanofuzz_runtime.Unknown)
  | _ -> Nanofuzz_runtime.Unknown
`
    );

    const program = ProgramFactory.fromFile(mlPath, "oxcaml");
    const fnDef = program.functionsExported["double"];
    const validatorDef = program.functionsExported["doubleValidator"];
    expect(validatorDef).toBeDefined();

    const env = createTestEnv(fnDef, [validatorDef.getRef()]);

    const runner = new OxcamlRunner(mlPath, "double", env);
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

  it("captures assert_true failures in OCaml validators and reports failure tuple with message", async () => {
    const mlPath = path.join(tempDir, "assert_validator_test.ml");
    fs.writeFileSync(
      mlPath,
      `let identity (x : int) : int =
  x

let assertValidator (result : Nanofuzz_runtime.fuzz_test_result) : Nanofuzz_runtime.validator_result =
  match Nanofuzz_runtime.get_in 0 result with
  | Some (\`Int x) ->
    Nanofuzz_runtime.assert_true ~message:"x must be greater than 10" (x > 10);
    Nanofuzz_runtime.Pass
  | _ -> Nanofuzz_runtime.Unknown
`
    );

    const program = ProgramFactory.fromFile(mlPath, "oxcaml");
    const fnDef = program.functionsExported["identity"];
    const validatorDef = program.functionsExported["assertValidator"];
    expect(validatorDef).toBeDefined();

    const env = createTestEnv(fnDef, [validatorDef.getRef()]);

    const runner = new OxcamlRunner(mlPath, "identity", env);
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
          expect(valRes.value[1]).toBe("x must be greater than 10");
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
        value: ["fail", "x must be greater than 10"],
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

  it("executes OCaml property validators when the PUT raises an exception", async () => {
    const mlPath = path.join(tempDir, "validator_exn_test.ml");
    fs.writeFileSync(
      mlPath,
      `exception Negative_input of string

let panicking_fn (x : int) : int =
  if x < 0 then raise (Negative_input "negative input rejected")
  else x * 2

let exn_validator (result : Nanofuzz_runtime.fuzz_test_result) : Nanofuzz_runtime.validator_result =
  if result.exception_ then Nanofuzz_runtime.Pass
  else Nanofuzz_runtime.Fail
`
    );

    const program = ProgramFactory.fromFile(mlPath, "oxcaml");
    const fnDef = program.functionsExported["panicking_fn"];
    const validatorDef = program.functionsExported["exn_validator"];
    expect(validatorDef).toBeDefined();

    const env = createTestEnv(fnDef, [validatorDef.getRef()]);

    const runner = new OxcamlRunner(mlPath, "panicking_fn", env);
    await runner.onRunStart();

    const res = await runner.run([-5], 5000, ["exn_validator"]);
    expect(res.results[0].tag).toBe("error");
    expect(res.results[0].validators).toBeDefined();
    const valRes = res.results[0].validators!["exn_validator"];
    expect(valRes).toBeDefined();
    expect(valRes.tag).toBe("value");
    if (valRes.tag === "value") {
      expect(valRes.value).toEqual(["pass"]);
    }

    await runner.onRunEnd();
  });

  it("handles OCaml validators with multiple companions, direct returns, and unhandled exceptions", async () => {
    const mlPath = path.join(tempDir, "multi_val_test.ml");
    fs.writeFileSync(
      mlPath,
      `let target (x : int) : int =
  x * 2

let pass_val (_r : Nanofuzz_runtime.fuzz_test_result) : Nanofuzz_runtime.validator_result =
  Nanofuzz_runtime.Pass

let fail_val (_r : Nanofuzz_runtime.fuzz_test_result) : Nanofuzz_runtime.validator_result =
  Nanofuzz_runtime.Fail

let unknown_val (_r : Nanofuzz_runtime.fuzz_test_result) : Nanofuzz_runtime.validator_result =
  Nanofuzz_runtime.Unknown

let buggy_val (_r : Nanofuzz_runtime.fuzz_test_result) : Nanofuzz_runtime.validator_result =
  failwith "unhandled ocaml validator failure"
`
    );

    const program = ProgramFactory.fromFile(mlPath, "oxcaml");
    const fnDef = program.functionsExported["target"];
    const vPass = program.functionsExported["pass_val"];
    const vFail = program.functionsExported["fail_val"];
    const vUnk = program.functionsExported["unknown_val"];
    const vBuggy = program.functionsExported["buggy_val"];
    const env = createTestEnv(fnDef, [
      vPass.getRef(),
      vFail.getRef(),
      vUnk.getRef(),
      vBuggy.getRef(),
    ]);

    const runner = new OxcamlRunner(mlPath, "target", env);
    await runner.onRunStart();

    const res = await runner.run([10], 5000, [
      "pass_val",
      "fail_val",
      "unknown_val",
      "buggy_val",
    ]);

    expect(res.results[0].tag).toBe("value");
    const vals = res.results[0].validators;
    expect(vals).toBeDefined();
    expect(vals!["pass_val"]).toEqual({ tag: "value", value: ["pass"] });
    expect(vals!["fail_val"]).toEqual({ tag: "value", value: ["fail"] });
    expect(vals!["unknown_val"]).toEqual({ tag: "value", value: ["unknown"] });
    expect(vals!["buggy_val"].tag).toBe("error");
    if (vals!["buggy_val"].tag === "error") {
      expect(vals!["buggy_val"].message).toContain(
        "unhandled ocaml validator failure"
      );
    }

    await runner.onRunEnd();
  });

  (process.platform === "win32" ? xit : it)(
    "times out a hanging validator without timing out a successful PUT",
    async () => {
      const mlPath = path.join(tempDir, "successful_put_hanging_validator.ml");
      fs.writeFileSync(
        mlPath,
        `let target (x : int) : int =
  x

let hanging_validator (_r : Nanofuzz_runtime.fuzz_test_result) : Nanofuzz_runtime.validator_result =
  let rec loop () = loop () in
  loop ()
`
      );

      const program = ProgramFactory.fromFile(mlPath, "oxcaml");
      const fnDef = program.functionsExported["target"];
      const validatorDef = program.functionsExported["hanging_validator"];
      const env = createTestEnv(fnDef, [validatorDef.getRef()]);

      const runner = new OxcamlRunner(mlPath, "target", env);
      await runner.onRunStart();
      try {
        const res = await runner.run([41], 200, ["hanging_validator"]);
        expect(res.results[0].tag).toBe("value");
        if (res.results[0].tag === "value") {
          expect(res.results[0].value).toBe(41);
          expect(res.results[0].validators?.["hanging_validator"]).toEqual({
            tag: "timeout",
          });
        }
      } finally {
        await runner.onRunEnd();
      }
    }
  );

  (process.platform === "win32" ? xit : it)(
    "executes OCaml property validators when the PUT times out",
    async () => {
      const mlPath = path.join(tempDir, "validator_timeout_test.ml");
      fs.writeFileSync(
        mlPath,
        `let rec hanging_fn (x : int) : int =
  hanging_fn x

let hanging_validator (r : Nanofuzz_runtime.fuzz_test_result) : Nanofuzz_runtime.validator_result =
  if r.timeout then Nanofuzz_runtime.Pass
  else Nanofuzz_runtime.Fail
`
      );

      const program = ProgramFactory.fromFile(mlPath, "oxcaml");
      const fnDef = program.functionsExported["hanging_fn"];
      const validatorDef = program.functionsExported["hanging_validator"];
      const env = createTestEnv(fnDef, [validatorDef.getRef()]);

      const runner = new OxcamlRunner(mlPath, "hanging_fn", env);
      await runner.onRunStart();

      const res = await runner.run([1], 1000, ["hanging_validator"]);
      expect(res.results[0].tag).toBe("timeout");
      expect(res.results[0].validators).toBeDefined();
      const valRes = res.results[0].validators!["hanging_validator"];
      expect(valRes).toBeDefined();
      expect(valRes.tag).toBe("value");
      if (valRes.tag === "value") {
        expect(valRes.value).toEqual(["pass"]);
      }

      await runner.onRunEnd();
    }
  );

  (process.platform === "win32" ? xit : it)(
    "times out a hanging validator while preserving the successful PUT result",
    async () => {
      const mlPath = path.join(tempDir, "hanging_validator_test.ml");
      fs.writeFileSync(
        mlPath,
        `let identity (x : int) : int = x

let hanging_validator (_r : Nanofuzz_runtime.fuzz_test_result) : Nanofuzz_runtime.validator_result =
  let rec loop () = loop () in
  loop ()
`
      );

      const program = ProgramFactory.fromFile(mlPath, "oxcaml");
      const fnDef = program.functionsExported["identity"];
      const validatorDef = program.functionsExported["hanging_validator"];
      const env = createTestEnv(fnDef, [validatorDef.getRef()]);

      const runner = new OxcamlRunner(mlPath, "identity", env);
      await runner.onRunStart();

      const res = await runner.run([42], 200, ["hanging_validator"]);
      expect(res.results.length).toBe(1);
      expect(res.results[0].tag).toBe("value");
      if (res.results[0].tag === "value") {
        expect(res.results[0].value).toBe(42);
      }
      expect(res.results[0].validators?.["hanging_validator"]).toEqual({
        tag: "timeout",
      });

      const recovered = await runner.run([43], 5000);
      expect(recovered.results[0].tag).toBe("value");
      if (recovered.results[0].tag === "value") {
        expect(recovered.results[0].value).toBe(43);
      }

      await runner.onRunEnd();
    }
  );

  (process.platform === "win32" ? xit : it)(
    "handles timeouts and recovers cleanly on subsequent calls",
    async () => {
      const mlPath = path.join(tempDir, "timeout_test.ml");
      fs.writeFileSync(
        mlPath,
        `let loop_or_add (hang : bool) (a : int) : int =
  if hang then
    let rec loop () = loop () in loop ()
  else
    a + 1
`
      );

      const program = ProgramFactory.fromFile(mlPath, "oxcaml");
      const fnDef = program.functionsExported["loop_or_add"];
      const env = createTestEnv(fnDef);

      const runner = new OxcamlRunner(mlPath, "loop_or_add", env);
      await runner.onRunStart();

      const initialPid = runner.pid;
      // Call that times out
      const timeoutRes = await runner.run([true, 10], 100);
      expect(timeoutRes.results[0].tag).toBe("timeout");
      expect(runner.restarts.length).toBe(0);
      expect(runner.pid).toBe(initialPid);

      // Next call succeeds on same host
      const okRes = await runner.run([false, 10], 5000);
      expect(okRes.results[0].tag).toBe("value");
      if (okRes.results[0].tag === "value") {
        expect(okRes.results[0].value).toBe(11);
      }

      await runner.onRunEnd();
    }
  );

  it("executes functions with record types over the IPC bridge", async () => {
    const mlPath = path.join(tempDir, "record_test.ml");
    fs.writeFileSync(
      mlPath,
      `type user = { name : string; age : int }

let birthday (u : user) : user =
  { name = u.name; age = u.age + 1 }
`
    );

    const program = ProgramFactory.fromFile(mlPath, "oxcaml");
    const fnDef = program.functionsExported["birthday"];
    const env = createTestEnv(fnDef);

    const runner = new OxcamlRunner(mlPath, "birthday", env);
    await runner.onRunStart();

    const res = await runner.run([{ name: "Alice", age: 30 }], 5000);
    expect(res.results[0].tag).toBe("value");
    if (res.results[0].tag === "value") {
      expect(res.results[0].value).toEqual({ name: "Alice", age: 31 });
    }

    await runner.onRunEnd();
  });

  it("executes functions with Hashtbl types over the IPC bridge", async () => {
    const mlPath = path.join(tempDir, "hashtbl_test.ml");
    fs.writeFileSync(
      mlPath,
      `let scale_hashtbl (tbl : (string, int) Hashtbl.t) : (string, int) Hashtbl.t =
  let out = Hashtbl.create (Hashtbl.length tbl) in
  Hashtbl.iter (fun k v -> Hashtbl.add out k (v * 10)) tbl;
  out
`
    );

    const program = ProgramFactory.fromFile(mlPath, "oxcaml");
    const fnDef = program.functionsExported["scale_hashtbl"];
    const env = createTestEnv(fnDef);

    const runner = new OxcamlRunner(mlPath, "scale_hashtbl", env);
    await runner.onRunStart();

    const inputMap = new Map([
      ["apple", 2],
      ["banana", 5],
    ]);
    const res = await runner.run([inputMap], 5000);
    expect(res.results[0].tag).toBe("value");
    if (res.results[0].tag === "value") {
      expect(res.results[0].value).toEqual(
        new Map([
          ["apple", 20],
          ["banana", 50],
        ])
      );
    }

    await runner.onRunEnd();
  });

  it("executes functions with Set and Map functor types over the IPC bridge", async () => {
    const mlPath = path.join(tempDir, "functors_test.ml");
    fs.writeFileSync(
      mlPath,
      `module IntSet = Set.Make(Int)
module StringMap = Map.Make(String)

let double_set (s : IntSet.t) : IntSet.t =
  IntSet.map (fun x -> x * 2) s

let uppercase_map (m : int StringMap.t) : int StringMap.t =
  StringMap.fold (fun k v acc -> StringMap.add (String.uppercase_ascii k) v acc) m StringMap.empty
`
    );

    const program = ProgramFactory.fromFile(mlPath, "oxcaml");

    // Test Set
    const setDef = program.functionsExported["double_set"];
    const setEnv = createTestEnv(setDef);
    const setRunner = new OxcamlRunner(mlPath, "double_set", setEnv);
    await setRunner.onRunStart();

    const setRes = await setRunner.run([new Set([1, 2, 3])], 5000);
    expect(setRes.results[0].tag).toBe("value");
    if (setRes.results[0].tag === "value") {
      expect(setRes.results[0].value).toEqual(new Set([2, 4, 6]));
    }
    await setRunner.onRunEnd();

    // Test Map
    const mapDef = program.functionsExported["uppercase_map"];
    const mapEnv = createTestEnv(mapDef);
    const mapRunner = new OxcamlRunner(mlPath, "uppercase_map", mapEnv);
    await mapRunner.onRunStart();

    const mapRes = await mapRunner.run(
      [
        new Map([
          ["hello", 1],
          ["world", 2],
        ]),
      ],
      5000
    );
    expect(mapRes.results[0].tag).toBe("value");
    if (mapRes.results[0].tag === "value") {
      expect(mapRes.results[0].value).toEqual(
        new Map([
          ["HELLO", 1],
          ["WORLD", 2],
        ])
      );
    }
    await mapRunner.onRunEnd();
  });

  it("executes functions with association lists over the IPC bridge", async () => {
    const mlPath = path.join(tempDir, "assoc_test.ml");
    fs.writeFileSync(
      mlPath,
      `let inc_assoc (l : (string * int) list) : (string * int) list =
  List.map (fun (k, v) -> (k, v + 1)) l
`
    );

    const program = ProgramFactory.fromFile(mlPath, "oxcaml");
    const fnDef = program.functionsExported["inc_assoc"];
    const env = createTestEnv(fnDef);

    const runner = new OxcamlRunner(mlPath, "inc_assoc", env);
    await runner.onRunStart();

    const res = await runner.run(
      [
        [
          ["a", 10],
          ["b", 20],
        ],
      ],
      5000
    );
    expect(res.results[0].tag).toBe("value");
    if (res.results[0].tag === "value") {
      expect(res.results[0].value).toEqual([
        ["a", 11],
        ["b", 21],
      ]);
    }

    await runner.onRunEnd();
  });

  it("executes functions with list types over the IPC bridge", async () => {
    const mlPath = path.join(tempDir, "list_ipc_test.ml");
    fs.writeFileSync(
      mlPath,
      `let double_list (l : int list) : int list =
  List.map (fun x -> x * 2) l
`
    );

    const program = ProgramFactory.fromFile(mlPath, "oxcaml");
    const fnDef = program.functionsExported["double_list"];
    const env = createTestEnv(fnDef);

    const runner = new OxcamlRunner(mlPath, "double_list", env);
    await runner.onRunStart();

    const res = await runner.run([[1, 2, 3]], 5000);
    expect(res.results[0].tag).toBe("value");
    if (res.results[0].tag === "value") {
      expect(res.results[0].value).toEqual([2, 4, 6]);
    }

    await runner.onRunEnd();
  });

  it("executes functions with array types over the IPC bridge", async () => {
    const mlPath = path.join(tempDir, "array_ipc_test.ml");
    fs.writeFileSync(
      mlPath,
      `let inc_array (arr : int array) : int array =
  Array.map (fun x -> x + 1) arr
`
    );

    const program = ProgramFactory.fromFile(mlPath, "oxcaml");
    const fnDef = program.functionsExported["inc_array"];
    const env = createTestEnv(fnDef);

    const runner = new OxcamlRunner(mlPath, "inc_array", env);
    await runner.onRunStart();

    const res = await runner.run([[10, 20, 30]], 5000);
    expect(res.results[0].tag).toBe("value");
    if (res.results[0].tag === "value") {
      expect(res.results[0].value).toEqual([11, 21, 31]);
    }

    await runner.onRunEnd();
  });

  it("executes functions with tuple types over the IPC bridge", async () => {
    const mlPath = path.join(tempDir, "tuple_ipc_test.ml");
    fs.writeFileSync(
      mlPath,
      `let swap_pair (p : int * string) : string * int =
  let (n, s) = p in (s, n)
`
    );

    const program = ProgramFactory.fromFile(mlPath, "oxcaml");
    const fnDef = program.functionsExported["swap_pair"];
    const env = createTestEnv(fnDef);

    const runner = new OxcamlRunner(mlPath, "swap_pair", env);
    await runner.onRunStart();

    const res = await runner.run([[42, "hello"]], 5000);
    expect(res.results[0].tag).toBe("value");
    if (res.results[0].tag === "value") {
      expect(res.results[0].value).toEqual(["hello", 42]);
    }

    await runner.onRunEnd();
  });

  it("executes functions with option types over the IPC bridge", async () => {
    const mlPath = path.join(tempDir, "option_ipc_test.ml");
    fs.writeFileSync(
      mlPath,
      `let bump_opt (opt : int option) : int option =
  match opt with
  | Some n -> Some (n + 10)
  | None -> None
`
    );

    const program = ProgramFactory.fromFile(mlPath, "oxcaml");
    const fnDef = program.functionsExported["bump_opt"];
    const env = createTestEnv(fnDef);

    const runner = new OxcamlRunner(mlPath, "bump_opt", env);
    await runner.onRunStart();

    const someRes = await runner.run([5], 5000);
    expect(someRes.results[0].tag).toBe("value");
    if (someRes.results[0].tag === "value") {
      expect(someRes.results[0].value).toBe(15);
    }

    const noneRes = await runner.run([null], 5000);
    expect(noneRes.results[0].tag).toBe("value");
    if (noneRes.results[0].tag === "value") {
      expect(noneRes.results[0].value).toBeNull();
    }

    await runner.onRunEnd();
  });

  it("executes functions with bytes types over the IPC bridge", async () => {
    const mlPath = path.join(tempDir, "bytes_ipc_test.ml");
    fs.writeFileSync(
      mlPath,
      `let reverse_bytes (b : bytes) : bytes =
  let len = Bytes.length b in
  let res = Bytes.create len in
  for i = 0 to len - 1 do
    Bytes.set res i (Bytes.get b (len - 1 - i))
  done;
  res
`
    );

    const program = ProgramFactory.fromFile(mlPath, "oxcaml");
    const fnDef = program.functionsExported["reverse_bytes"];
    const env = createTestEnv(fnDef);

    const runner = new OxcamlRunner(mlPath, "reverse_bytes", env);
    await runner.onRunStart();

    const inputBytes = new Uint8Array([1, 2, 3, 4]);
    const res = await runner.run([inputBytes], 5000);
    expect(res.results[0].tag).toBe("value");
    if (res.results[0].tag === "value") {
      expect(res.results[0].value).toEqual(new Uint8Array([4, 3, 2, 1]));
    }

    await runner.onRunEnd();
  });

  it("executes functions with nested record types over the IPC bridge", async () => {
    const mlPath = path.join(tempDir, "nested_record_test.ml");
    fs.writeFileSync(
      mlPath,
      `type person = { name : string; age : int }
type company = { boss : person; title : string }

let promote (c : company) : company =
  { boss = { name = c.boss.name; age = c.boss.age + 1 }; title = "Senior " ^ c.title }
`
    );

    const program = ProgramFactory.fromFile(mlPath, "oxcaml");
    const fnDef = program.functionsExported["promote"];
    const env = createTestEnv(fnDef);

    const runner = new OxcamlRunner(mlPath, "promote", env);
    await runner.onRunStart();

    const companyInput = {
      boss: { name: "Dave", age: 40 },
      title: "Engineer",
    };
    const res = await runner.run([companyInput], 5000);
    expect(res.results[0].tag).toBe("value");
    if (res.results[0].tag === "value") {
      expect(res.results[0].value).toEqual({
        boss: { name: "Dave", age: 41 },
        title: "Senior Engineer",
      });
    }

    await runner.onRunEnd();
  });

  it("executes functions with result types over the IPC bridge", async () => {
    const mlPath = path.join(tempDir, "result_ipc_test.ml");
    fs.writeFileSync(
      mlPath,
      `let safe_divide (a : int) (b : int) : (int, string) result =
  if b = 0 then Error "divide by zero"
  else Ok (a / b)
`
    );

    const program = ProgramFactory.fromFile(mlPath, "oxcaml");
    const fnDef = program.functionsExported["safe_divide"];
    const env = createTestEnv(fnDef);

    const runner = new OxcamlRunner(mlPath, "safe_divide", env);
    await runner.onRunStart();

    const okRes = await runner.run([10, 2], 5000);
    expect(okRes.results[0].tag).toBe("value");
    if (okRes.results[0].tag === "value") {
      expect(okRes.results[0].value).toEqual({ ok: 5 });
    }

    const errRes = await runner.run([10, 0], 5000);
    expect(errRes.results[0].tag).toBe("value");
    if (errRes.results[0].tag === "value") {
      expect(errRes.results[0].value).toEqual({ error: "divide by zero" });
    }

    await runner.onRunEnd();
  });

  it("executes functions with enum variant types over the IPC bridge", async () => {
    const mlPath = path.join(tempDir, "enum_ipc_test.ml");
    fs.writeFileSync(
      mlPath,
      `type level = Debug | Info | Warn | Error

let level_to_weight (l : level) : int =
  match l with
  | Debug -> 0
  | Info -> 1
  | Warn -> 2
  | Error -> 3
`
    );

    const program = ProgramFactory.fromFile(mlPath, "oxcaml");
    const fnDef = program.functionsExported["level_to_weight"];
    const env = createTestEnv(fnDef);

    const runner = new OxcamlRunner(mlPath, "level_to_weight", env);
    await runner.onRunStart();

    const resWarn = await runner.run(["Warn"], 5000);
    expect(resWarn.results[0].tag).toBe("value");
    if (resWarn.results[0].tag === "value") {
      expect(resWarn.results[0].value).toBe(2);
    }

    const resDebug = await runner.run(["Debug"], 5000);
    expect(resDebug.results[0].tag).toBe("value");
    if (resDebug.results[0].tag === "value") {
      expect(resDebug.results[0].value).toBe(0);
    }

    await runner.onRunEnd();
  });

  it("executes functions with Buffer and bigstring types over the IPC bridge", async () => {
    const mlPath = path.join(tempDir, "buffers_ipc_test.ml");
    fs.writeFileSync(
      mlPath,
      `open Bigarray

let append_hello (buf : Buffer.t) : string =
  Buffer.add_string buf " hello";
  Buffer.contents buf

let sum_bigarray (ba : (char, int8_unsigned_elt, c_layout) Array1.t) : int =
  let sum = ref 0 in
  for i = 0 to Array1.dim ba - 1 do
    sum := !sum + Char.code ba.{i}
  done;
  !sum
`
    );

    const program = ProgramFactory.fromFile(mlPath, "oxcaml");

    // Test Buffer.t
    const bufFn = program.functionsExported["append_hello"];
    const bufEnv = createTestEnv(bufFn);
    const bufRunner = new OxcamlRunner(mlPath, "append_hello", bufEnv);
    await bufRunner.onRunStart();

    const bufRes = await bufRunner.run(["prefix"], 5000);
    expect(bufRes.results[0].tag).toBe("value");
    if (bufRes.results[0].tag === "value") {
      expect(bufRes.results[0].value).toBe("prefix hello");
    }
    await bufRunner.onRunEnd();

    // Test Bigarray
    const baFn = program.functionsExported["sum_bigarray"];
    const baEnv = createTestEnv(baFn);
    const baRunner = new OxcamlRunner(mlPath, "sum_bigarray", baEnv);
    await baRunner.onRunStart();

    const baRes = await baRunner.run([new Uint8Array([1, 2, 3])], 5000);
    expect(baRes.results[0].tag).toBe("value");
    if (baRes.results[0].tag === "value") {
      expect(baRes.results[0].value).toBe(6);
    }
    await baRunner.onRunEnd();
  });

  it("executes functions with tagged sum types (payload variants) over the IPC bridge", async () => {
    const mlPath = path.join(tempDir, "variants_ipc_test.ml");
    fs.writeFileSync(
      mlPath,
      `type shape = Circle of float | Rect of float * float | Point

let area (s : shape) : float =
  match s with
  | Circle r -> 3.14 *. r *. r
  | Rect (w, h) -> w *. h
  | Point -> 0.0

let double_shape (s : shape) : shape =
  match s with
  | Circle r -> Circle (r *. 2.0)
  | Rect (w, h) -> Rect (w *. 2.0, h *. 2.0)
  | Point -> Point
`
    );

    const program = ProgramFactory.fromFile(mlPath, "oxcaml");

    // Test area
    const areaFn = program.functionsExported["area"];
    const areaEnv = createTestEnv(areaFn);
    const areaRunner = new OxcamlRunner(mlPath, "area", areaEnv);
    await areaRunner.onRunStart();

    const circleRes = await areaRunner.run(
      [{ tag: "Circle", value: 10.0 }],
      5000
    );
    expect(circleRes.results[0].tag).toBe("value");
    if (circleRes.results[0].tag === "value") {
      expect(circleRes.results[0].value).toBeCloseTo(314.0, 1);
    }

    const rectRes = await areaRunner.run(
      [{ tag: "Rect", value: [5.0, 8.0] }],
      5000
    );
    expect(rectRes.results[0].tag).toBe("value");
    if (rectRes.results[0].tag === "value") {
      expect(rectRes.results[0].value).toBe(40.0);
    }

    const pointRes = await areaRunner.run(["Point"], 5000);
    expect(pointRes.results[0].tag).toBe("value");
    if (pointRes.results[0].tag === "value") {
      expect(pointRes.results[0].value).toBe(0.0);
    }
    await areaRunner.onRunEnd();

    // Test returning variant
    const doubleFn = program.functionsExported["double_shape"];
    const doubleEnv = createTestEnv(doubleFn);
    const doubleRunner = new OxcamlRunner(mlPath, "double_shape", doubleEnv);
    await doubleRunner.onRunStart();

    const doubleRes = await doubleRunner.run(
      [{ tag: "Circle", value: 3.0 }],
      5000
    );
    expect(doubleRes.results[0].tag).toBe("value");
    if (doubleRes.results[0].tag === "value") {
      expect(doubleRes.results[0].value).toEqual({ tag: "Circle", value: 6.0 });
    }
    await doubleRunner.onRunEnd();
  });

  it("executes functions with polymorphic variants over the IPC bridge", async () => {
    const mlPath = path.join(tempDir, "poly_ipc_test.ml");
    fs.writeFileSync(
      mlPath,
      `type color = [ \`Red | \`Green | \`Custom of int ]

let color_code (c : color) : int =
  match c with
  | \`Red -> 1
  | \`Green -> 2
  | \`Custom n -> n

let next_color (c : color) : color =
  match c with
  | \`Red -> \`Green
  | \`Green -> \`Custom 10
  | \`Custom n -> \`Custom (n + 1)
`
    );

    const program = ProgramFactory.fromFile(mlPath, "oxcaml");

    const codeFn = program.functionsExported["color_code"];
    const codeEnv = createTestEnv(codeFn);
    const codeRunner = new OxcamlRunner(mlPath, "color_code", codeEnv);
    await codeRunner.onRunStart();

    const redRes = await codeRunner.run(["`Red"], 5000);
    expect(redRes.results[0].tag).toBe("value");
    if (redRes.results[0].tag === "value") {
      expect(redRes.results[0].value).toBe(1);
    }

    const customRes = await codeRunner.run(
      [{ tag: "`Custom", value: 42 }],
      5000
    );
    expect(customRes.results[0].tag).toBe("value");
    if (customRes.results[0].tag === "value") {
      expect(customRes.results[0].value).toBe(42);
    }
    await codeRunner.onRunEnd();

    // Test returning polymorphic variant
    const nextFn = program.functionsExported["next_color"];
    const nextEnv = createTestEnv(nextFn);
    const nextRunner = new OxcamlRunner(mlPath, "next_color", nextEnv);
    await nextRunner.onRunStart();

    const nextRed = await nextRunner.run(["`Red"], 5000);
    expect(nextRed.results[0].tag).toBe("value");
    if (nextRed.results[0].tag === "value") {
      expect(nextRed.results[0].value).toBe("`Green");
    }

    const nextCustom = await nextRunner.run(
      [{ tag: "`Custom", value: 5 }],
      5000
    );
    expect(nextCustom.results[0].tag).toBe("value");
    if (nextCustom.results[0].tag === "value") {
      expect(nextCustom.results[0].value).toEqual({ tag: "`Custom", value: 6 });
    }
    await nextRunner.onRunEnd();
  });

  it("executes functions with nested tuple in list parameter (repro_variant_list)", async () => {
    const mlPath = path.join(tempDir, "repro_variant_list.ml");
    fs.writeFileSync(
      mlPath,
      `open Nanofuzz_runtime

type buffer_op = Push | Pop | Peek | Clear

let test_ops (ops : (buffer_op * int) list) : int =
  List.length ops
`
    );

    const program = ProgramFactory.fromFile(mlPath, "oxcaml");
    const opsDef = program.functionsExported["test_ops"];
    const opsEnv = createTestEnv(opsDef);
    const opsRunner = new OxcamlRunner(mlPath, "test_ops", opsEnv);
    await opsRunner.onRunStart();

    const opsRes = await opsRunner.run(
      [
        [
          ["Push", 10],
          ["Pop", 0],
          ["Peek", 1],
        ],
      ],
      5000
    );
    expect(opsRes.results[0].tag).toBe("value");
    if (opsRes.results[0].tag === "value") {
      expect(opsRes.results[0].value).toBe(3);
    }
    await opsRunner.onRunEnd();
  });

  it("executes functions with variant list parameter", async () => {
    const mlPath = path.join(tempDir, "variant_list_ipc_test.ml");
    fs.writeFileSync(
      mlPath,
      `open Nanofuzz_runtime

type buffer_op = Push | Pop | Peek | Clear

let test_simple_ops (ops : buffer_op list) : int =
  List.length ops
`
    );

    const program = ProgramFactory.fromFile(mlPath, "oxcaml");
    const simpleDef = program.functionsExported["test_simple_ops"];
    const simpleEnv = createTestEnv(simpleDef);
    const simpleRunner = new OxcamlRunner(mlPath, "test_simple_ops", simpleEnv);
    await simpleRunner.onRunStart();

    const simpleRes = await simpleRunner.run(
      [["Push", "Pop", "Clear", "Peek"]],
      5000
    );
    expect(simpleRes.results[0].tag).toBe("value");
    if (simpleRes.results[0].tag === "value") {
      expect(simpleRes.results[0].value).toBe(4);
    }
    await simpleRunner.onRunEnd();
  });

  it("is instantiated correctly via RunnerFactory", () => {
    const mlPath = path.join(tempDir, "sample.ml");
    fs.writeFileSync(mlPath, "let add (a : int) : int = a");

    const program = ProgramFactory.fromFile(mlPath, "oxcaml");
    const fnDef = program.functionsExported["add"];
    const env = createTestEnv(fnDef);

    const runner = RunnerFactory(env, mlPath, "add");
    expect(runner instanceof OxcamlRunner).toBeTrue();
  });

  it("provenance environment: propagates extra env variables into oxcaml host environment", async () => {
    const mlPath = path.join(tempDir, "prov.ml");
    fs.writeFileSync(
      mlPath,
      `let read_provenance (dummy : int) : string =
  Sys.getenv_opt "NANOFUZZ_PROVENANCE" |> Option.value ~default:"none"
`
    );

    const program = ProgramFactory.fromFile(mlPath, "oxcaml");
    const fnDef = program.functionsExported["read_provenance"];
    const env = createTestEnv(fnDef);

    const runner = new OxcamlRunner(mlPath, "read_provenance", env);
    await runner.onRunStart();

    const expectedProvenance = "SeedInput->Mutation[string-replaceOneChar]";
    const res = await runner.run([0], 5000, [], {
      NANOFUZZ_PROVENANCE: expectedProvenance,
    });
    await runner.onRunEnd();

    expect(res.results[0].tag).toBe("value");
    if (res.results[0].tag === "value") {
      expect(res.results[0].value).toBe(expectedProvenance);
    }
  });

  it("executes generator functions taking PRNG with multiplexed batch_size", async () => {
    const mlPath = path.join(tempDir, "gen_test.ml");
    fs.writeFileSync(
      mlPath,
      `let targetFn (x : int) : int = x + 1

let targetFnGenerator (_prng : unit -> float) : int option =
  Some (int_of_float (_prng () *. 100.0))
`
    );

    const program = ProgramFactory.fromFile(mlPath, "oxcaml");
    const fnDef = program.functionsExported["targetFnGenerator"];
    const env = createTestEnv(fnDef);

    const runner = new OxcamlRunner(mlPath, "targetFnGenerator", env);
    await runner.onRunStart();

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
      const firstVal = batchRes.results[0].value;
      expect(Array.isArray(firstVal)).toBeTrue();
      if (Array.isArray(firstVal)) {
        expect(typeof firstVal[0]).toBe("number");
      }
    }
    // Each individual result item must have its own isolated, non-empty coverageData,
    // and identical deterministic calls must produce matching coverage snapshots.
    const firstCov = batchRes.results[0].coverageData;
    expect(firstCov).toBeDefined();
    expect(Object.keys(firstCov || {}).length).toBeGreaterThan(0);
    expect(isCoverageHits(firstCov)).toBeTrue();
    if (isCoverageHits(firstCov)) {
      const firstFileCov = Object.values(firstCov)[0];
      expect(firstFileCov.s["1"]).toBe(1);
    }
    for (let i = 0; i < batchRes.results.length; i++) {
      expect(batchRes.results[i].coverageData).toEqual(firstCov);
    }

    await runner.onRunEnd();
  });

  it("evaluates property validators per-repetition on varying outputs in batch mode", async () => {
    const mlPath = path.join(tempDir, "batch_varying_val.ml");
    fs.writeFileSync(
      mlPath,
      `let counter = ref 0
let nextVal () : int =
  incr counter;
  if !counter = 1 then 20 else 5

let isGreaterThanTen (result : Nanofuzz_runtime.fuzz_test_result) : Nanofuzz_runtime.validator_result =
  match result.out with
  | \`Int n when n > 10 -> Nanofuzz_runtime.Pass
  | \`Int _ -> Nanofuzz_runtime.Fail
  | _ -> Nanofuzz_runtime.Unknown
`
    );

    const program = ProgramFactory.fromFile(mlPath, "oxcaml");
    const fnDef = program.functionsExported["nextVal"];
    const valDef = program.functionsExported["isGreaterThanTen"];
    const env = createTestEnv(fnDef, [valDef.getRef()]);

    const runner = new OxcamlRunner(mlPath, "nextVal", env);
    await runner.onRunStart();

    // In batch mode of 2 repetitions:
    // Call 1 returns 20 -> isGreaterThanTen should be "pass"
    // Call 2 returns 5  -> isGreaterThanTen should be "fail"
    const batchRes = await runner.run([], 5000, ["isGreaterThanTen"], {}, 2);
    expect(batchRes.results.length).toBe(2);
    expect(batchRes.results[0].validators?.["isGreaterThanTen"]).toEqual({
      tag: "value",
      value: ["pass"],
    });
    expect(batchRes.results[1].validators?.["isGreaterThanTen"]).toEqual({
      tag: "value",
      value: ["fail"],
    });

    await runner.onRunEnd();
  });

  it("subprocess crash recovery: respawns host on subsequent run after fatal process exit", async () => {
    const mlPath = path.join(tempDir, "crash_recovery.ml");
    fs.writeFileSync(
      mlPath,
      `let crash_or_ok (should_crash : bool) : string =
  if should_crash then exit 1
  else "recovered"
`
    );

    const program = ProgramFactory.fromFile(mlPath, "oxcaml");
    const fnDef = program.functionsExported["crash_or_ok"];
    const env = createTestEnv(fnDef);

    const runner = new OxcamlRunner(mlPath, "crash_or_ok", env);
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

    await runner.onRunEnd();
  });

  it("error when host returns empty or undefined or mismatched results", async () => {
    class MockOxcamlHost extends OxcamlHost {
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

    class TestableOxcamlRunner extends OxcamlRunner {
      public setMockHost(host: OxcamlHost): void {
        this._host = host;
      }
    }

    const runner = new TestableOxcamlRunner("dummy.ml", "double_fn");

    // host returns empty results []
    const mockHost1 = new MockOxcamlHost({ seq: 0, runTime: 0, results: [] });
    runner.setMockHost(mockHost1);
    const resEmpty = await runner.run([1], 2000);
    expect(resEmpty.results.length).toBe(1);
    expect(resEmpty.results[0].tag).toBe("error");
    if (resEmpty.results[0].tag === "error") {
      expect(resEmpty.results[0].message).toContain(
        'Runner "double_fn" returned 0 results, expected 1'
      );
    }

    // host returns results === undefined
    const mockHost2 = new MockOxcamlHost({ seq: 1, runTime: 0 });
    runner.setMockHost(mockHost2);
    const resUndefined = await runner.run([1], 2000);
    expect(resUndefined.results.length).toBe(1);
    expect(resUndefined.results[0].tag).toBe("error");
    if (resUndefined.results[0].tag === "error") {
      expect(resUndefined.results[0].message).toContain(
        'Runner "double_fn" returned an invalid host response'
      );
    }

    // host returns mismatched repetition count (requested 4, returned 2)
    const mockHost3 = new MockOxcamlHost({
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
        'Runner "double_fn" returned 2 results, expected 4'
      );
    }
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
