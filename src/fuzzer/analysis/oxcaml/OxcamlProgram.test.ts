import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as ProgramFactory from "../ProgramFactory";
import { ArgTag } from "../Types";
import { OxcamlProgram } from "./OxcamlProgram";
import * as Parser from "../../adapters/ParserAdapter";

describe("fuzzer/analysis/oxcaml/OxcamlProgram: ", () => {
  beforeAll(async () => {
    await Parser.init();
  });

  it("identifies OCaml/OxCaml source files and recognizes oxcaml language", () => {
    expect(OxcamlProgram.understands({ filename: "test.ml" })).toBeTrue();
    expect(OxcamlProgram.understands({ filename: "test.mli" })).toBeTrue();
    expect(OxcamlProgram.understands({ lang: "oxcaml" })).toBeTrue();
    expect(OxcamlProgram.understands({ filename: "test.py" })).toBeFalse();
    expect(OxcamlProgram.understands({ filename: "test.rs" })).toBeFalse();
    expect(OxcamlProgram.understands({ filename: "test.ts" })).toBeFalse();
  });

  it("parses functions with primitive types, visibility, and return types", () => {
    const src = `
(** Adds two numbers together *)
let add (a : int) (b : float) : float =
  (float_of_int a) +. b

let _private_helper (flag : bool) : unit =
  ()
`;
    const program = ProgramFactory.fromSource(() => src, "oxcaml", "lib.ml");
    expect(program.lang).toBe("oxcaml");

    const exportedFns = program.functionsExported;
    expect("add" in exportedFns).toBeTrue();
    expect("_private_helper" in exportedFns).toBeFalse();

    const addFn = exportedFns["add"];
    expect(addFn.getName()).toBe("add");
    expect(addFn.isExported()).toBeTrue();
    expect(addFn.isVoid()).toBeFalse();

    const args = addFn.getArgDefs();
    expect(args.length).toBe(2);
    expect(args[0].getName()).toBe("a");
    expect(args[0].getType()).toBe(ArgTag.NUMBER);
    expect(args[0].getOptions().numInteger).toBeTrue();

    const intervalsA = args[0].getIntervals();
    expect(intervalsA).toBeDefined();
    expect(intervalsA[0].min).toBe(-2147483648);
    expect(intervalsA[0].max).toBe(2147483647);

    expect(args[1].getName()).toBe("b");
    expect(args[1].getType()).toBe(ArgTag.NUMBER);
    expect(args[1].getOptions().numInteger).toBeFalse();

    const returnArg = addFn.getReturnArg();
    expect(returnArg).toBeDefined();
    expect(returnArg?.getType()).toBe(ArgTag.NUMBER);
    expect(returnArg?.getOptions().numInteger).toBeFalse();
  });

  it("parses integer widths correctly: int, int32, int64, nativeint", () => {
    const src = `
let process_nums (a : int) (b : int32) (c : int64) (d : nativeint) : unit =
  ()
`;
    const program = ProgramFactory.fromSource(() => src, "oxcaml");
    const fnDef = program.functionsExported["process_nums"];
    expect(fnDef).toBeDefined();
    expect(fnDef.isVoid()).toBeTrue();

    const args = fnDef.getArgDefs();
    expect(args.length).toBe(4);

    // int
    expect(args[0].getType()).toBe(ArgTag.NUMBER);
    expect(args[0].getOptions().numInteger).toBeTrue();
    expect(args[0].getIntervals()[0].min).toBe(-2147483648);
    expect(args[0].getIntervals()[0].max).toBe(2147483647);

    // int32
    expect(args[1].getType()).toBe(ArgTag.NUMBER);
    expect(args[1].getOptions().numInteger).toBeTrue();
    expect(args[1].getIntervals()[0].min).toBe(-2147483648);
    expect(args[1].getIntervals()[0].max).toBe(2147483647);

    // int64 (BIGINT)
    expect(args[2].getType()).toBe(ArgTag.BIGINT);
    expect(args[2].getIntervals()[0].min).toBe(-9223372036854775808n);
    expect(args[2].getIntervals()[0].max).toBe(9223372036854775807n);

    // nativeint
    expect(args[3].getType()).toBe(ArgTag.NUMBER);
    expect(args[3].getOptions().numInteger).toBeTrue();
  });

  it("parses OxCaml unboxed types: #int, #float", () => {
    const src = `
let unboxed_math (x : #int) (y : #float) : #float =
  y
`;
    const program = ProgramFactory.fromSource(() => src, "oxcaml");
    const fnDef = program.functionsExported["unboxed_math"];
    expect(fnDef).toBeDefined();

    const args = fnDef.getArgDefs();
    expect(args.length).toBe(2);

    expect(args[0].getType()).toBe(ArgTag.NUMBER);
    expect(args[0].getOptions().numInteger).toBeTrue();

    expect(args[1].getType()).toBe(ArgTag.NUMBER);
    expect(args[1].getOptions().numInteger).toBeFalse();

    const returnArg = fnDef.getReturnArg();
    expect(returnArg?.getType()).toBe(ArgTag.NUMBER);
    expect(returnArg?.getOptions().numInteger).toBeFalse();
  });

  it("parses string, char, bytes, and bool types", () => {
    const src = `
let text_and_flags (s : string) (c : char) (b : bytes) (flag : bool) : string =
  s
`;
    const program = ProgramFactory.fromSource(() => src, "oxcaml");
    const fnDef = program.functionsExported["text_and_flags"];
    expect(fnDef).toBeDefined();

    const args = fnDef.getArgDefs();
    expect(args.length).toBe(4);

    expect(args[0].getType()).toBe(ArgTag.STRING);
    expect(args[1].getType()).toBe(ArgTag.STRING);
    expect(args[1].getOptions().strLength?.min).toBe(1);
    expect(args[1].getOptions().strLength?.max).toBe(1);

    expect(args[2].getType()).toBe(ArgTag.BYTES);
    expect(args[3].getType()).toBe(ArgTag.BOOLEAN);
  });

  it("parses list, array, option, and tuple types", () => {
    const src = `
let complex_types
  (items : int list)
  (matrix : float array array)
  (label : string option)
  (coord : int * string) : int * string =
  coord
`;
    const program = ProgramFactory.fromSource(() => src, "oxcaml");
    const fnDef = program.functionsExported["complex_types"];
    expect(fnDef).toBeDefined();

    const args = fnDef.getArgDefs();
    expect(args.length).toBe(4);

    // int list
    expect(args[0].getName()).toBe("items");
    expect(args[0].getDim()).toBe(1);
    expect(args[0].getType()).toBe(ArgTag.NUMBER);
    expect(args[0].getOptions().numInteger).toBeTrue();

    // float array array
    expect(args[1].getName()).toBe("matrix");
    expect(args[1].getDim()).toBe(2);
    expect(args[1].getType()).toBe(ArgTag.NUMBER);
    expect(args[1].getOptions().numInteger).toBeFalse();

    // string option
    expect(args[2].getName()).toBe("label");
    expect(args[2].isOptional()).toBeTrue();
    expect(args[2].getType()).toBe(ArgTag.STRING);

    // int * string tuple
    expect(args[3].getName()).toBe("coord");
    expect(args[3].getType()).toBe(ArgTag.TUPLE);
    const tupleChildren = args[3].getChildren();
    expect(tupleChildren.length).toBe(2);
    expect(tupleChildren[0].getType()).toBe(ArgTag.NUMBER);
    expect(tupleChildren[1].getType()).toBe(ArgTag.STRING);

    // Return type
    const returnArg = fnDef.getReturnArg();
    expect(returnArg?.getType()).toBe(ArgTag.TUPLE);
  });

  it("parses labeled and optional parameters", () => {
    const src = `
let greet ~(name : string) ?(greeting : string = "Hello") (times : int) : string =
  name
`;
    const program = ProgramFactory.fromSource(() => src, "oxcaml");
    const fnDef = program.functionsExported["greet"];
    expect(fnDef).toBeDefined();

    const args = fnDef.getArgDefs();
    expect(args.length).toBe(3);

    expect(args[0].getName()).toBe("name");
    expect(args[0].getType()).toBe(ArgTag.STRING);

    expect(args[1].getName()).toBe("greeting");
    expect(args[1].isOptional()).toBeTrue();
    expect(args[1].getType()).toBe(ArgTag.STRING);

    expect(args[2].getName()).toBe("times");
    expect(args[2].getType()).toBe(ArgTag.NUMBER);
  });

  it("parses zero-argument functions using unit parameter ()", () => {
    const src = `
let run () : unit =
  ()
`;
    const program = ProgramFactory.fromSource(() => src, "oxcaml");
    const fnDef = program.functionsExported["run"];
    expect(fnDef).toBeDefined();
    expect(fnDef.isVoid()).toBeTrue();
    expect(fnDef.getArgDefs().length).toBe(0);
  });

  it("generates correct OCaml type annotations via getTypeAnnotation", () => {
    const src = `
let demo
  (a : int)
  (b : float)
  (c : bool)
  (d : string)
  (e : int list)
  (f : string option)
  (g : int * float) : unit = ()
`;
    const program = ProgramFactory.fromSource(() => src, "oxcaml");
    const fnDef = program.functionsExported["demo"];
    const args = fnDef.getArgDefs();

    expect(OxcamlProgram.getTypeAnnotation(args[0])).toBe("int");
    expect(OxcamlProgram.getTypeAnnotation(args[1])).toBe("float");
    expect(OxcamlProgram.getTypeAnnotation(args[2])).toBe("bool");
    expect(OxcamlProgram.getTypeAnnotation(args[3])).toBe("string");
    expect(OxcamlProgram.getTypeAnnotation(args[4])).toBe("int list");
    expect(OxcamlProgram.getTypeAnnotation(args[5])).toBe("string option");
    expect(OxcamlProgram.getTypeAnnotation(args[6])).toBe("(int * float)");
  });

  it("extracts type definitions (records and variants) and open modules", () => {
    const src = `
open Base
open Stdlib.List

type point = { x : float; y : float }
type color = Red | Green | Blue

let get_x (p : point) : float = p.x
`;
    const program = ProgramFactory.fromSource(() => src, "oxcaml");

    expect(program.types["point"]).toBeDefined();
    expect(program.types["color"]).toBeDefined();

    const getXFn = program.functionsExported["get_x"];
    expect(getXFn).toBeDefined();
    const args = getXFn.getArgDefs();
    expect(args[0].getName()).toBe("p");
  });

  it("detects callees within a function body", () => {
    const src = `
let helper (x : int) : int = x + 1
let compute (x : int) : int =
  let a = helper x in
  String.length (string_of_int a)
`;
    const program = ProgramFactory.fromSource(() => src, "oxcaml");
    const computeFn = program.functionsExported["compute"];
    expect(computeFn).toBeDefined();

    const callees = computeFn.getCallees();
    expect(callees.has("helper")).toBeTrue();
    expect(callees.has("string_of_int")).toBeTrue();
  });

  it("parses mutually recursive and multiple let/and bindings with distinct start and end offsets", () => {
    const src = `let rec is_even (n : int) : bool =
  if n = 0 then true else is_odd (n - 1)
and is_odd (n : int) : bool =
  if n = 0 then false else is_even (n - 1)
and is_zero (n : int) : bool =
  n = 0
`;
    const program = ProgramFactory.fromSource(() => src, "oxcaml");
    const isEven = program.functionsExported["is_even"];
    const isOdd = program.functionsExported["is_odd"];
    const isZero = program.functionsExported["is_zero"];

    expect(isEven).toBeDefined();
    expect(isOdd).toBeDefined();
    expect(isZero).toBeDefined();

    const evenRef = isEven.getRef();
    const oddRef = isOdd.getRef();
    const zeroRef = isZero.getRef();

    // is_even starts at 'let' (offset 0)
    expect(evenRef.startOffset).toBe(0);
    expect(src.slice(evenRef.startOffset, evenRef.startOffset + 3)).toBe("let");
    expect(evenRef.src).toContain("let rec is_even");
    expect(evenRef.src).not.toContain("and is_odd");

    // is_odd starts at 'and' (not 0)
    expect(oddRef.startOffset).toBeGreaterThan(evenRef.endOffset - 1);
    expect(src.slice(oddRef.startOffset, oddRef.startOffset + 3)).toBe("and");
    expect(oddRef.src).toContain("and is_odd");
    expect(oddRef.src).not.toContain("let rec is_even");

    // is_zero starts at 'and' (not at is_even or is_odd)
    expect(zeroRef.startOffset).toBeGreaterThan(oddRef.endOffset - 1);
    expect(src.slice(zeroRef.startOffset, zeroRef.startOffset + 3)).toBe("and");
    expect(zeroRef.src).toContain("and is_zero");

    // Mutual recursion callees are extracted per-function without false positives
    const evenCallees = isEven.getCallees();
    expect(evenCallees.has("is_odd")).toBeTrue();
    expect(evenCallees.has("is_even")).toBeFalse();

    const oddCallees = isOdd.getCallees();
    expect(oddCallees.has("is_even")).toBeTrue();
    expect(oddCallees.has("is_odd")).toBeFalse();
  });

  it("extracts distinct doc comments for mutually recursive let/and bindings", () => {
    const src = `(** Checks if number is even *)
let rec is_even (n : int) : bool =
  if n = 0 then true else is_odd (n - 1)
(** Checks if number is odd *)
and is_odd (n : int) : bool =
  if n = 0 then false else is_even (n - 1)
`;
    const program = ProgramFactory.fromSource(() => src, "oxcaml");
    const isEven = program.functionsExported["is_even"];
    const isOdd = program.functionsExported["is_odd"];

    expect(isEven.getCmt()).toBe("Checks if number is even");
    expect(isOdd.getCmt()).toBe("Checks if number is odd");
  });

  it("isolates unsupported functions in let/and bindings with correct start offsets", () => {
    const src = `let rec valid_fn (x : int) : int =
  x
and unsupported_fn (cb : int -> int) : int =
  cb 42
`;
    const program = ProgramFactory.fromSource(() => src, "oxcaml");
    expect(program.functionsExported["valid_fn"]).toBeDefined();
    expect(program.functionsExported["unsupported_fn"]).toBeUndefined();

    const unsupp = program.functionsNotSupported["unsupported_fn"];
    expect(unsupp).toBeDefined();
    expect(unsupp.function).toBeDefined();
    expect(unsupp.function!.startOffset).toBeGreaterThan(0);
    expect(
      src.slice(unsupp.function!.startOffset, unsupp.function!.startOffset + 3)
    ).toBe("and");
  });

  it("classifies functions with missing type annotations as unsupported", () => {
    const src = `
let unannotated a b = a + b
`;
    const program = ProgramFactory.fromSource(() => src, "oxcaml");
    expect(program.functionsExported["unannotated"]).toBeUndefined();
    expect(program.functionsNotSupported["unannotated"]).toBeDefined();
    expect(program.functionsNotSupported["unannotated"].reason).toContain(
      "Missing type annotation"
    );
  });

  it("marks functions with function-typed parameters as unsupported", () => {
    const src = `
let evaluate_expr (x : int) : int = x

let evaluate_expr_generator (prng : unit -> float) : (int * int) option =
  Some (1, 2)

let with_callback (cb : int -> string) : string =
  cb 42
`;
    const program = ProgramFactory.fromSource(() => src, "oxcaml");
    expect(program.functionsExported["evaluate_expr"]).toBeDefined();
    expect(
      program.functionsExported["evaluate_expr_generator"]
    ).toBeUndefined();
    expect(program.functionsExported["with_callback"]).toBeUndefined();

    expect(
      program.functionsNotSupported["evaluate_expr_generator"]
    ).toBeDefined();
    expect(
      program.functionsNotSupported["evaluate_expr_generator"].reason
    ).toContain("Function-typed parameters are not supported");
    expect(program.functionsNotSupported["with_callback"]).toBeDefined();
    expect(program.functionsNotSupported["with_callback"].reason).toContain(
      "Function-typed parameters are not supported"
    );
  });

  it("marks class methods as unsupported", () => {
    const src = `
class point (x_init : int) =
  object
    val mutable x = x_init
    method get_x = x
    method set_x (n : int) = x <- n
  end
`;
    const program = ProgramFactory.fromSource(() => src, "oxcaml");
    expect(program.functionsExported["point.get_x"]).toBeUndefined();
    expect(program.functionsExported["point.set_x"]).toBeUndefined();

    expect(program.functionsNotSupported["point.get_x"]).toBeDefined();
    expect(program.functionsNotSupported["point.get_x"].reason).toContain(
      "Class and object methods are not supported"
    );
    expect(program.functionsNotSupported["point.set_x"]).toBeDefined();
    expect(program.functionsNotSupported["point.set_x"].reason).toContain(
      "Class and object methods are not supported"
    );
  });

  it("non-root child programs lazily resolve supported functions and categorize unsupported ones without throwing", () => {
    const tmpDir = fs.mkdtempSync(
      path.join(fs.realpathSync(os.tmpdir()), "nanofuzz-oxcaml-lazy-func-test-")
    );
    try {
      const rootMl = path.join(tmpDir, "root.ml");
      const childMl = path.join(tmpDir, "child.ml");

      fs.writeFileSync(
        childMl,
        `let valid_child (x : int) : int = x * 2
let unsupported_child (cb : int -> int) : int = cb 42
`
      );

      fs.writeFileSync(
        rootMl,
        `let main_target (n : int) : int = n
`
      );

      const rootProg = ProgramFactory.fromFile(rootMl);
      const childProg = ProgramFactory.fromFile(
        childMl,
        undefined,
        undefined,
        rootProg.root
      );

      expect(childProg.isRoot()).toBeFalse();
      expect(childProg.functions["valid_child"]).toBeDefined();
      expect(childProg.functions["valid_child"].getArgDefs()[0].getName()).toBe(
        "x"
      );
      expect(childProg.functions["unsupported_child"]).toBeUndefined();
      expect(
        childProg.functionsNotSupported["unsupported_child"]
      ).toBeDefined();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("extracts [@@put ...] attribute targets from functions", () => {
    const src = `
let test_harness (x : int) : int =
  x
[@@put TargetOne, TargetTwo]
`;
    const program = ProgramFactory.fromSource(() => src, "oxcaml");
    const fn = program.functionsExported["test_harness"];
    expect(fn).toBeDefined();
    expect(fn.getPutTargets()).toEqual(["TargetOne", "TargetTwo"]);
  });
});
