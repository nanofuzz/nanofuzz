import * as path from "node:path";
import * as ParserAdapter from "../adapters/ParserAdapter";
import * as ProgramFactory from "../analysis/ProgramFactory";
import { synthesizeTransformer } from "./TransformerSynthesizer";

describe("src/fuzzer/synthesis/TransformerSynthesizer", () => {
  const tsFixture = path.resolve(
    __dirname,
    "../test_fixtures/Fuzzer.testfixtures.ts"
  );
  const pyFixture = path.resolve(
    __dirname,
    "../test_fixtures/Fuzzer.testfixtures.py"
  );

  beforeAll(async () => {
    await ParserAdapter.init();
  });

  it("synthesizes TypeScript transformer with Parameters tuple typing", () => {
    const program = ProgramFactory.fromFile(tsFixture);
    const fnDef = program.functions["testStandardVoidReturnUndefined"];
    expect(fnDef).toBeDefined();

    const result = synthesizeTransformer(fnDef, "typescript");
    expect(result.name).toBe("testStandardVoidReturnUndefinedTransformer");
    expect(result.imports.length).toBe(1);
    expect(result.imports[0].stmt).toContain(
      "import { assume, UnsatisfiedAssumption }"
    );
    expect(result.skeleton).toContain(
      "export function testStandardVoidReturnUndefinedTransformer(...args: Parameters<typeof testStandardVoidReturnUndefined>): Parameters<typeof testStandardVoidReturnUndefinedInputs>"
    );
    expect(result.skeleton).toContain("const [_x] = args;");
    expect(result.skeleton).toContain("return [_x];");
    expect(result.fullTemplate).toContain(
      "import { assume, UnsatisfiedAssumption }"
    );
  });

  it("synthesizes Python transformer with typed parameters and return tuple", () => {
    const program = ProgramFactory.fromFile(pyFixture);
    const fnDef = program.functions["greeting"];
    expect(fnDef).toBeDefined();

    const result = synthesizeTransformer(fnDef, "python");
    expect(result.name).toBe("greeting_transformer");
    expect(result.imports.length).toBe(1);
    expect(result.imports[0].stmt).toContain(
      "from nanofuzz_runtime import UnsatisfiedAssumption, assume"
    );
    expect(result.skeleton).toContain(
      "def greeting_transformer(name: a) -> tuple[a]:"
    );
    expect(result.skeleton).toContain("return (name,)");
    expect(result.fullTemplate).toContain(
      "from nanofuzz_runtime import UnsatisfiedAssumption, assume"
    );
  });

  it("synthesizes Rust transformer with typed parameters and return tuple", () => {
    const src = `pub fn add(a: i32, b: f64) -> i32 { a + (b as i32) }`;
    const program = ProgramFactory.fromSource(() => src, "rust");
    const fnDef = program.functionsExported["add"];
    expect(fnDef).toBeDefined();

    const result = synthesizeTransformer(fnDef, "rust");
    expect(result.name).toBe("add_transformer");
    expect(result.imports.length).toBe(1);
    expect(result.imports[0].stmt).toContain("use nanofuzz_runtime::{assume,");
    expect(result.skeleton).toContain(
      "pub fn add_transformer(a: i32, b: f64) -> (i32, f64) {"
    );
    expect(result.skeleton).toContain("(a, b)");
    expect(result.fullTemplate).toContain("use nanofuzz_runtime::{assume,");
  });

  it("synthesizes OxCaml input transformer with assume and tuple return", () => {
    const src = `let add (a : int) (b : int) : int = a + b`;
    const program = ProgramFactory.fromSource(() => src, "oxcaml");
    const fnDef = program.functionsExported["add"];
    expect(fnDef).toBeDefined();

    const result = synthesizeTransformer(fnDef, "oxcaml");
    expect(result.name).toBe("add_transformer");
    expect(result.imports[0].stmt).toContain("open Nanofuzz_runtime");
    expect(result.skeleton).toContain(
      "let add_transformer (a : int) (b : int) : (int * int) ="
    );
    expect(result.skeleton).toContain("(a, b)");
  });

  it("synthesizes Java transformer with typed parameters and Object[] return", () => {
    const src = `public class MathOps { public static int add(int a, double b) { return (int)(a + b); } }`;
    const program = ProgramFactory.fromSource(() => src, "java");
    const fnDef = program.functionsExported["add"];
    expect(fnDef).toBeDefined();

    const result = synthesizeTransformer(fnDef, "java");
    expect(result.name).toBe("addTransformer");
    expect(result.imports.length).toBe(2);
    expect(result.imports[0].name).toBe("Assume");
    expect(result.imports[1].name).toBe("UnsatisfiedAssumptionException");
    expect(result.skeleton).toContain(
      "public static Object[] addTransformer(int a, double b) {"
    );
    expect(result.skeleton).toContain("return new Object[] { a, b };");
    expect(result.fullTemplate).toContain(
      "import com.nanofuzz.runtime.Assume;\nimport com.nanofuzz.runtime.UnsatisfiedAssumptionException;\n"
    );
  });

  it("synthesizes Go transformer with typed parameters and return values", () => {
    const src = `package mathutil\nfunc Add(a int, b float64) int { return a + int(b) }`;
    const program = ProgramFactory.fromSource(() => src, "go");
    const fnDef = program.functionsExported["Add"];
    expect(fnDef).toBeDefined();

    const result = synthesizeTransformer(fnDef, "go");
    expect(result.name).toBe("AddTransformer");
    expect(result.skeleton).toContain(
      "func AddTransformer(a int, b float64) (int, float64) {"
    );
    expect(result.skeleton).toContain("return a, b");
    expect(result.fullTemplate).toContain(
      'import "github.com/nanofuzz/runtime"'
    );
  });

  it("synthesizes Go transformer for compound types (structs, slices, maps, pointers)", () => {
    const src = `package app
type User struct { Name string }
func Process(u User, items []string, lookup map[string]int, ptr *int) int {
    return 0
}`;
    const program = ProgramFactory.fromSource(() => src, "go");
    const fnDef = program.functionsExported["Process"];
    expect(fnDef).toBeDefined();

    const result = synthesizeTransformer(fnDef, "go");
    expect(result.name).toBe("ProcessTransformer");
    expect(result.skeleton).toContain(
      "func ProcessTransformer(u User, items []string, lookup map[string]int, ptr *int) (User, []string, map[string]int, *int) {"
    );
    expect(result.skeleton).toContain("return u, items, lookup, ptr");
  });

  it("synthesizes Virgil transformer with typed parameters and tuple return", () => {
    const src = `def add(a: int, b: float) -> int { return a; }`;
    const program = ProgramFactory.fromSource(() => src, "virgil");
    const fnDef = program.functionsExported["add"];
    expect(fnDef).toBeDefined();

    const result = synthesizeTransformer(fnDef, "virgil");
    expect(result.name).toBe("addTransformer");
    expect(result.skeleton).toContain(
      "def addTransformer(a: int, b: float) -> (int, float) {"
    );
    expect(result.skeleton).toContain("return (a, b);");
    expect(result.skeleton).toContain("NanofuzzRuntime.assume");
  });

  it("disambiguates transformer name when existing names conflict", () => {
    const program = ProgramFactory.fromFile(tsFixture);
    const fnDef = program.functions["testStandardVoidReturnUndefined"];

    const result = synthesizeTransformer(fnDef, "typescript", [
      "testStandardVoidReturnUndefinedTransformer",
    ]);
    expect(result.name).toBe("testStandardVoidReturnUndefinedTransformer1");
    expect(result.skeleton).toContain(
      "testStandardVoidReturnUndefinedTransformer1"
    );
  });
});
