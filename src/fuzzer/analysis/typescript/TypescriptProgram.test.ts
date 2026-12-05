import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as ProgramFactory from "../ProgramFactory";
import { ArgTag } from "../Types";
import { TypescriptProgram } from "./TypescriptProgram";

describe("fuzzer/analysis/typescript/ProgramDef:", () => {
  it("understands: detection of TypeScript files and language identifier", () => {
    expect(TypescriptProgram.understands({ filename: "test.ts" })).toBeTrue();
    expect(TypescriptProgram.understands({ lang: "typescript" })).toBeTrue();
    expect(TypescriptProgram.understands({ filename: "test.js" })).toBeFalse();
    expect(TypescriptProgram.understands({ filename: "test.py" })).toBeFalse();
    expect(TypescriptProgram.understands({ filename: "test.rs" })).toBeFalse();
    expect(
      TypescriptProgram.understands({ filename: "test.java" })
    ).toBeFalse();
  });

  it("getLanguage: resolves correct language or * for non-source files", () => {
    expect(ProgramFactory.getLanguage({ filename: "test.ts" })).toBe(
      "typescript"
    );
    expect(ProgramFactory.getLanguage({ filename: "test.py" })).toBe("python");
    expect(ProgramFactory.getLanguage({ filename: "test.rs" })).toBe("rust");
    expect(ProgramFactory.getLanguage({ filename: "test.java" })).toBe("java");
    expect(ProgramFactory.getLanguage({ filename: "test.js" })).toBe("*");
    expect(ProgramFactory.getLanguage({ filename: "test.unknown" })).toBe("*");
  });

  it("Explicit default export type reference", () => {
    expect(
      ProgramFactory.fromSource(
        () => `type a = "b";export default a;`,
        "typescript"
      ).defaultExport
    ).toEqual({
      isExported: true,
      optional: false,
      dims: 0,
      module: "",
      name: "default",
      typeRefName: "a",
      type: {
        dims: 0,
        type: ArgTag.LITERAL,
        children: [],
        value: "b",
        resolved: true,
      },
    });
  });

  it("Explicit default export type literal", () => {
    expect(
      ProgramFactory.fromSource(() => `export default "b";`, "typescript")
        .defaultExport
    ).toEqual({
      isExported: true,
      optional: false,
      dims: 0,
      module: "",
      name: "default",
      type: {
        type: ArgTag.LITERAL,
        dims: 0,
        children: [],
        value: "b",
        resolved: true,
      },
    });
  });

  it("Explicit default export bigint literal", () => {
    expect(
      ProgramFactory.fromSource(() => `export default 100n;`, "typescript")
        .defaultExport
    ).toEqual({
      isExported: true,
      optional: false,
      dims: 0,
      module: "",
      name: "default",
      type: {
        type: ArgTag.LITERAL,
        dims: 0,
        children: [],
        value: 100n,
        resolved: true,
      },
    });
  });

  it("Implicit default export type reference", () => {
    expect(
      ProgramFactory.fromSource(
        () => `type a = "b";export {a as default};`,
        "typescript"
      ).defaultExport
    ).toEqual({
      isExported: true,
      optional: false,
      dims: 0,
      module: "",
      name: "default",
      typeRefName: "a",
      type: {
        dims: 0,
        type: ArgTag.LITERAL,
        children: [],
        value: "b",
        resolved: true,
      },
    });
  });

  it("Implicit default export type literal (expect failure)", () => {
    expect(
      () =>
        ProgramFactory.fromSource(
          () => `export {"b" as default};`,
          "typescript"
        ).defaultExport
    ).toThrow();
  });

  it("Issue #349 parenthesized types", () => {
    const exportedFunctions = ProgramFactory.fromSource(
      () => `type NumberOrString = number | string;
      export function test1a(arr: (number | string)[]): void {};
      export function test2a(a: { b: NumberOrString }): void {};
      export function test1b(arr: NumberOrString[]): void {};
      export function test2b(a: { b:  number | string }): void {};`,
      "typescript"
    ).functionsExported;
    expect(
      exportedFunctions["test1a"]
        .getArgDefs()
        .map((a) => TypescriptProgram.getTypeAnnotation(a))
    ).toEqual(["(number | string)[]"]);
    expect(
      exportedFunctions["test2a"]
        .getArgDefs()
        .map((a) => TypescriptProgram.getTypeAnnotation(a))
    ).toEqual(["{ b: NumberOrString }"]);
    expect(
      exportedFunctions["test1b"]
        .getArgDefs()
        .map((a) => TypescriptProgram.getTypeAnnotation(a))
    ).toEqual(["NumberOrString[]"]);
    expect(
      exportedFunctions["test2b"]
        .getArgDefs()
        .map((a) => TypescriptProgram.getTypeAnnotation(a))
    ).toEqual(["{ b: number | string }"]);
  });

  it("Issue 387: unsupport types do not affect other types", () => {
    const exportedTypes = ProgramFactory.fromSource(
      () => 'export type a = "a";export type b = bigint;',
      "typescript"
    ).typesExported;
    expect(exportedTypes["a"]).toEqual({
      isExported: true,
      optional: false,
      dims: 0,
      module: "",
      name: "a",
      type: {
        dims: 0,
        type: ArgTag.LITERAL,
        children: [],
        value: "a",
        resolved: true,
      },
    });
    expect(exportedTypes).not.toContain("b");
  });

  it("isVoid===true for functions lacking return", () => {
    const fns = ProgramFactory.fromSource(
      () => `
export function noReturnDecl() {
  const x = 1;
}

export const noReturnArrow = () => {
  const y = 2;
};
`,
      "typescript"
    ).functionsExported;

    expect(fns["noReturnDecl"].isVoid()).toBeTrue();
    expect(fns["noReturnArrow"].isVoid()).toBeTrue();
  });

  it("isVoid===true for functions with only bare returns", () => {
    const fns = ProgramFactory.fromSource(
      () => `
export function bareReturnDecl() {
  return;
}

export const bareReturnArrow = () => {
  return;
};
`,
      "typescript"
    ).functionsExported;

    expect(fns["bareReturnDecl"].isVoid()).toBeTrue();
    expect(fns["bareReturnArrow"].isVoid()).toBeTrue();
  });

  it("isVoid===true for functions only returning undefined", () => {
    const fns = ProgramFactory.fromSource(
      () => `
export function returnUndefinedDecl() {
  return undefined;
}

export const returnUndefinedArrow = () => {
  return undefined;
};
`,
      "typescript"
    ).functionsExported;

    expect(fns["returnUndefinedArrow"].isVoid()).toBeTrue();
    expect(fns["returnUndefinedDecl"].isVoid()).toBeTrue();
  });

  it("isVoid===true for functions where all branches return void or undefined", () => {
    const fns = ProgramFactory.fromSource(
      () => `
export function multiBranchVoid(cond: boolean) {
  if (cond) {
    return;
  } else {
    return undefined;
  }
}
`,
      "typescript"
    ).functionsExported;

    expect(fns["multiBranchVoid"].isVoid()).toBeTrue();
  });

  it("isVoid===false for functions returning non-void values", () => {
    const fns = ProgramFactory.fromSource(
      () => `
export function returnsValue() {
  return 42;
}

export function multiBranchNonVoid(n: number) {
  if (n===1) {
    return;
  } else if(n===2) {
    return undefined;
  } else {
    return 42;
  }
}

export const returnsValueArrow = () => "hello";
`,
      "typescript"
    ).functionsExported;

    expect(fns["returnsValue"].isVoid()).toBeFalse();
    expect(fns["multiBranchNonVoid"].isVoid()).toBeFalse();
    expect(fns["returnsValueArrow"].isVoid()).toBeFalse();
  });

  it("rest parameters: (...args: Parameters<typeof fn>", () => {
    const prog = ProgramFactory.fromSource(
      () => `function levenshtein(a: string, b: string): number { return 0; }
      export function levenshteinTransformer(...args: Parameters<typeof levenshtein>): Parameters<typeof levenshtein> | null {
        return args;
      }`,
      "typescript"
    );
    const transformer = prog.functionsExported["levenshteinTransformer"];
    expect(transformer).toBeDefined();
    expect(
      transformer
        .getArgDefs()
        .map((arg) => [arg.getName(), TypescriptProgram.getTypeAnnotation(arg)])
    ).toEqual([
      ["a", "string"],
      ["b", "string"],
    ]);
  });

  it("rest parameters: explicit tuple types", () => {
    const prog = ProgramFactory.fromSource(
      () => `export function myTransformer(...args: [str: string, num: number]): [string, number] {
        return args;
      }`,
      "typescript"
    );
    const transformer = prog.functionsExported["myTransformer"];
    expect(transformer).toBeDefined();
    expect(
      transformer
        .getArgDefs()
        .map((arg) => [arg.getName(), TypescriptProgram.getTypeAnnotation(arg)])
    ).toEqual([
      ["str", "string"],
      ["num", "number"],
    ]);
  });

  it("rest parameters: array types", () => {
    const prog = ProgramFactory.fromSource(
      () => `export function arrayTransformer(...items: number[]): number[] {
        return items;
      }`,
      "typescript"
    );
    const transformer = prog.functionsExported["arrayTransformer"];
    expect(transformer).toBeDefined();
    expect(
      transformer
        .getArgDefs()
        .map((arg) => [arg.getName(), TypescriptProgram.getTypeAnnotation(arg)])
    ).toEqual([["items", "number[]"]]);
  });

  it("ReturnType<typeof fn>", () => {
    const prog = ProgramFactory.fromSource(
      () => `function getVal(): number { return 10; }
      export function fn(x: ReturnType<typeof getVal>): void {}`,
      "typescript"
    );
    const fn = prog.functionsExported["fn"];
    expect(fn).toBeDefined();
    expect(
      fn
        .getArgDefs()
        .map((arg) => [arg.getName(), TypescriptProgram.getTypeAnnotation(arg)])
    ).toEqual([["x", "number"]]);
  });

  it("rest parameters: type-aliased tuple types", () => {
    const prog = ProgramFactory.fromSource(
      () => `type MyTuple = [a: string, b: number];
      export function aliasedTransformer(...args: MyTuple): void {}`,
      "typescript"
    );
    const fn = prog.functionsExported["aliasedTransformer"];
    expect(fn).toBeDefined();
    expect(
      fn
        .getArgDefs()
        .map((arg) => [arg.getName(), TypescriptProgram.getTypeAnnotation(arg)])
    ).toEqual([
      ["a", "string"],
      ["b", "number"],
    ]);
  });

  it("rest parameters: union of tuple types (inline and type-aliased)", () => {
    const prog = ProgramFactory.fromSource(
      () => `type MyTupleUnion = [str: string] | [num: number, flag: boolean];
      export function inlineUnion(...args: [string] | [number, boolean]): void {}
      export function aliasedUnion(...args: MyTupleUnion): void {}`,
      "typescript"
    );

    const inlineFn = prog.functionsExported["inlineUnion"];
    expect(inlineFn).toBeDefined();
    expect(
      inlineFn
        .getArgDefs()
        .map((arg) => [
          arg.getName(),
          TypescriptProgram.getTypeAnnotation(arg),
          arg.isOptional(),
        ])
    ).toEqual([
      ["args_0", "string | number", false],
      ["args_1", "boolean | undefined", true],
    ]);

    const aliasedFn = prog.functionsExported["aliasedUnion"];
    expect(aliasedFn).toBeDefined();
    expect(
      aliasedFn
        .getArgDefs()
        .map((arg) => [
          arg.getName(),
          TypescriptProgram.getTypeAnnotation(arg),
          arg.isOptional(),
        ])
    ).toEqual([
      ["str", "string | number", false],
      ["flag", "boolean | undefined", true],
    ]);
  });

  it("null literals and keywords in parameter types (inline)", () => {
    const prog = ProgramFactory.fromSource(
      () =>
        `export function nulls(x: null | number, o: {k: null | number}, u: (null | number)[], t: [null, null]): void {}`,
      "typescript"
    );
    const fn = prog.functionsExported["nulls"];
    expect(fn).toBeDefined();

    expect(
      fn
        .getArgDefs()
        .map((arg) => [arg.getName(), TypescriptProgram.getTypeAnnotation(arg)])
    ).toEqual([
      ["x", "null | number"],
      ["o", "{ k: null | number }"],
      ["u", "(null | number)[]"],
      ["t", "[null, null]"],
    ]);
  });

  it("null literals and keywords in parameter types (type references)", () => {
    const prog = ProgramFactory.fromSource(
      () => `type NullableNumber = null | number;
      type MyObj = { k: NullableNumber };
      type MyArray = NullableNumber[];
      type MyTuple = [null, null];
      export function nullsAliased(x: NullableNumber, o: MyObj, u: MyArray, t: MyTuple): void {}`,
      "typescript"
    );
    const fn = prog.functionsExported["nullsAliased"];
    expect(fn).toBeDefined();

    expect(
      fn
        .getArgDefs()
        .map((arg) => [arg.getName(), TypescriptProgram.getTypeAnnotation(arg)])
    ).toEqual([
      ["x", "NullableNumber"],
      ["o", "MyObj"],
      ["u", "MyArray"],
      ["t", "MyTuple"],
    ]);

    // Also verify base type expansion without using type refs
    expect(
      fn
        .getArgDefs()
        .map((arg) => [
          arg.getName(),
          TypescriptProgram.getTypeAnnotation(arg, {}),
        ])
    ).toEqual([
      ["x", "null | number"],
      ["o", "{ k: null | number }"],
      ["u", "(null | number)[]"],
      ["t", "[null, null]"],
    ]);
  });

  it("BigInt literals in parameter types and type aliases", () => {
    const prog = ProgramFactory.fromSource(
      () => `type Small = 0n | 1n;
      type Neg = -42n;
      export function bigintLiterals(x: 100n, y: Small, z: Neg): void {}`,
      "typescript"
    );
    const fn = prog.functionsExported["bigintLiterals"];
    expect(fn).toBeDefined();

    expect(
      fn
        .getArgDefs()
        .map((arg) => [arg.getName(), TypescriptProgram.getTypeAnnotation(arg)])
    ).toEqual([
      ["x", "100n"],
      ["y", "Small"],
      ["z", "Neg"],
    ]);

    // Also verify base type expansion without using type refs
    expect(
      fn
        .getArgDefs()
        .map((arg) => [
          arg.getName(),
          TypescriptProgram.getTypeAnnotation(arg, {}),
        ])
    ).toEqual([
      ["x", "100n"],
      ["y", "0n | 1n"],
      ["z", "-42n"],
    ]);
  });

  it("Record and index signature dictionary support", () => {
    const prog = ProgramFactory.fromSource(
      () => `
      type ScoreMap = Record<string, number>;
      export function testDicts(
        rec: Record<string, number>,
        idxSig: { [key: string]: boolean },
        aliased: ScoreMap,
        myMap: Map<string, number>,
        roMap: ReadonlyMap<string, boolean>,
        mySet: Set<number>,
        roSet: ReadonlySet<string>
      ): void {}
      `,
      "typescript"
    );

    const fn = prog.functionsExported["testDicts"];
    expect(fn).toBeDefined();

    const args = fn.getArgDefs();
    expect(args.length).toBe(7);

    expect(args[0].getType()).toEqual(ArgTag.DICTIONARY);
    expect(
      args[0].getChildren().map((c) => [c.getName(), c.getType()])
    ).toEqual([
      ["keys", ArgTag.STRING],
      ["values", ArgTag.NUMBER],
    ]);

    expect(args[1].getType()).toEqual(ArgTag.DICTIONARY);
    expect(
      args[1].getChildren().map((c) => [c.getName(), c.getType()])
    ).toEqual([
      ["keys", ArgTag.STRING],
      ["values", ArgTag.BOOLEAN],
    ]);

    expect(args[2].getType()).toEqual(ArgTag.DICTIONARY);
    expect(
      args[2].getChildren().map((c) => [c.getName(), c.getType()])
    ).toEqual([
      ["keys", ArgTag.STRING],
      ["values", ArgTag.NUMBER],
    ]);

    expect(args[3].getType()).toEqual(ArgTag.DICTIONARY);
    expect(args[3].getTypeRef()).toEqual("Map");
    expect(
      args[3].getChildren().map((c) => [c.getName(), c.getType()])
    ).toEqual([
      ["keys", ArgTag.STRING],
      ["values", ArgTag.NUMBER],
    ]);

    expect(args[4].getType()).toEqual(ArgTag.DICTIONARY);
    expect(args[4].getTypeRef()).toEqual("ReadonlyMap");

    expect(args[5].getType()).toEqual(ArgTag.SET);
    expect(args[5].getTypeRef()).toEqual("Set");
    expect(args[5].getDim()).toBe(0);
    expect(args[5].getOptions().dimsUnique).toBeTrue();

    expect(args[6].getType()).toEqual(ArgTag.SET);
    expect(args[6].getTypeRef()).toEqual("ReadonlySet");
    expect(args[6].getDim()).toBe(0);
    expect(args[6].getOptions().dimsUnique).toBeTrue();

    expect(
      args.map((arg) => TypescriptProgram.getTypeAnnotation(arg, {}))
    ).toEqual([
      "Record<string, number>",
      "Record<string, boolean>",
      "Record<string, number>",
      "Map<string, number>",
      "ReadonlyMap<string, boolean>",
      "Set<number>",
      "ReadonlySet<string>",
    ]);
  });

  it("Map alias type reference and base type expansion", () => {
    const prog = ProgramFactory.fromSource(
      () => `
      type AliasMap = Map<string, number>;
      export function testMap(map: Map<string, number>, aMap: AliasMap): void {}
      `,
      "typescript"
    );
    const fn = prog.functionsExported["testMap"];
    const args = fn.getArgDefs();

    expect(TypescriptProgram.getTypeAnnotation(args[0])).toEqual(
      "Map<string, number>"
    );
    expect(TypescriptProgram.getTypeAnnotation(args[1])).toEqual("AliasMap");

    expect(TypescriptProgram.getTypeAnnotation(args[0], {})).toEqual(
      "Map<string, number>"
    );
    expect(TypescriptProgram.getTypeAnnotation(args[1], {})).toEqual(
      "Map<string, number>"
    );
  });

  it("chains of type refs over Set, Map, Record w/dims", () => {
    const prog = ProgramFactory.fromSource(
      () => `
      type BaseSet = Set<number>;
      type AliasedSet = BaseSet;
      type SetArray = AliasedSet[];

      type BaseMap = Map<string, boolean>;
      type AliasedMap = BaseMap;
      type MapArray = AliasedMap[];

      type BaseRec = Record<string, number>;
      type AliasedRec = BaseRec;
      type RecArray = AliasedRec[];

      export function testChains(
        s1: AliasedSet,
        s2: SetArray,
        s3: AliasedSet[],
        m1: AliasedMap,
        m2: MapArray,
        m3: AliasedMap[],
        r1: AliasedRec,
        r2: RecArray,
        r3: AliasedRec[]
      ): void {}
      `,
      "typescript"
    );

    const fn = prog.functionsExported["testChains"];
    expect(fn).toBeDefined();

    const args = fn.getArgDefs();
    expect(args.length).toBe(9);

    // Verify Set types, dimensions, and children
    expect(args[0].getType()).toEqual(ArgTag.SET);
    expect(args[0].getDim()).toBe(0);
    expect(
      args[0].getChildren().map((c) => [c.getName(), c.getType()])
    ).toEqual([["values", ArgTag.NUMBER]]);

    expect(args[1].getType()).toEqual(ArgTag.SET);
    expect(args[1].getDim()).toBe(1);

    expect(args[2].getType()).toEqual(ArgTag.SET);
    expect(args[2].getDim()).toBe(1);

    // Verify Map types, dimensions, and children
    expect(args[3].getType()).toEqual(ArgTag.DICTIONARY);
    expect(args[3].getDim()).toBe(0);
    expect(
      args[3].getChildren().map((c) => [c.getName(), c.getType()])
    ).toEqual([
      ["keys", ArgTag.STRING],
      ["values", ArgTag.BOOLEAN],
    ]);

    expect(args[4].getType()).toEqual(ArgTag.DICTIONARY);
    expect(args[4].getDim()).toBe(1);
    expect(
      args[4].getChildren().map((c) => [c.getName(), c.getType()])
    ).toEqual([
      ["keys", ArgTag.STRING],
      ["values", ArgTag.BOOLEAN],
    ]);

    expect(args[5].getType()).toEqual(ArgTag.DICTIONARY);
    expect(args[5].getDim()).toBe(1);
    expect(
      args[5].getChildren().map((c) => [c.getName(), c.getType()])
    ).toEqual([
      ["keys", ArgTag.STRING],
      ["values", ArgTag.BOOLEAN],
    ]);

    // Verify Record types, dimensions, and children
    expect(args[6].getType()).toEqual(ArgTag.DICTIONARY);
    expect(args[6].getDim()).toBe(0);
    expect(
      args[6].getChildren().map((c) => [c.getName(), c.getType()])
    ).toEqual([
      ["keys", ArgTag.STRING],
      ["values", ArgTag.NUMBER],
    ]);

    expect(args[7].getType()).toEqual(ArgTag.DICTIONARY);
    expect(args[7].getDim()).toBe(1);

    expect(args[8].getType()).toEqual(ArgTag.DICTIONARY);
    expect(args[8].getDim()).toBe(1);

    // Default formatting (preserving top-level type references when useTypeRefs is true)
    expect(TypescriptProgram.getTypeAnnotation(args[0])).toEqual("AliasedSet");
    expect(TypescriptProgram.getTypeAnnotation(args[1])).toEqual("SetArray");
    expect(TypescriptProgram.getTypeAnnotation(args[2])).toEqual(
      "AliasedSet[]"
    );
    expect(TypescriptProgram.getTypeAnnotation(args[3])).toEqual("AliasedMap");
    expect(TypescriptProgram.getTypeAnnotation(args[4])).toEqual("MapArray");
    expect(TypescriptProgram.getTypeAnnotation(args[5])).toEqual(
      "AliasedMap[]"
    );
    expect(TypescriptProgram.getTypeAnnotation(args[6])).toEqual("AliasedRec");
    expect(TypescriptProgram.getTypeAnnotation(args[7])).toEqual("RecArray");
    expect(TypescriptProgram.getTypeAnnotation(args[8])).toEqual(
      "AliasedRec[]"
    );

    // Expanded base type annotations (useTypeRefs = false)
    expect(TypescriptProgram.getTypeAnnotation(args[0], {})).toEqual(
      "Set<number>"
    );
    expect(TypescriptProgram.getTypeAnnotation(args[1], {})).toEqual(
      "Set<number>[]"
    );
    expect(TypescriptProgram.getTypeAnnotation(args[2], {})).toEqual(
      "Set<number>[]"
    );
    expect(TypescriptProgram.getTypeAnnotation(args[3], {})).toEqual(
      "Map<string, boolean>"
    );
    expect(TypescriptProgram.getTypeAnnotation(args[4], {})).toEqual(
      "Map<string, boolean>[]"
    );
    expect(TypescriptProgram.getTypeAnnotation(args[5], {})).toEqual(
      "Map<string, boolean>[]"
    );
    expect(TypescriptProgram.getTypeAnnotation(args[6], {})).toEqual(
      "Record<string, number>"
    );
    expect(TypescriptProgram.getTypeAnnotation(args[7], {})).toEqual(
      "Record<string, number>[]"
    );
    expect(TypescriptProgram.getTypeAnnotation(args[8], {})).toEqual(
      "Record<string, number>[]"
    );
  });

  it("intersection types: issue #354 basic object intersections (aliases and literals)", () => {
    const prog = ProgramFactory.fromSource(
      () => `
      type b = {
        b_1: string;
      };
      type c = {
        c_1: number;
      };
      type a = b & c;
      type d = c & { d_1: boolean };
      type e = { d_1: boolean } & c;

      export function testA(x: a): void {}
      export function testD(x: d): void {}
      export function testE(x: e): void {}
      export function testInline(x: { p: string } & { q: number }): void {}
      `,
      "typescript"
    );

    const fnA = prog.functionsExported["testA"];
    expect(fnA).toBeDefined();
    const argA = fnA.getArgDefs()[0];
    expect(argA.getType()).toEqual(ArgTag.OBJECT);
    expect(argA.getChildren().map((c) => [c.getName(), c.getType()])).toEqual([
      ["b_1", ArgTag.STRING],
      ["c_1", ArgTag.NUMBER],
    ]);

    const fnD = prog.functionsExported["testD"];
    expect(fnD).toBeDefined();
    const argD = fnD.getArgDefs()[0];
    expect(argD.getType()).toEqual(ArgTag.OBJECT);
    expect(argD.getChildren().map((c) => [c.getName(), c.getType()])).toEqual([
      ["c_1", ArgTag.NUMBER],
      ["d_1", ArgTag.BOOLEAN],
    ]);

    const fnE = prog.functionsExported["testE"];
    expect(fnE).toBeDefined();
    const argE = fnE.getArgDefs()[0];
    expect(argE.getType()).toEqual(ArgTag.OBJECT);
    expect(argE.getChildren().map((c) => [c.getName(), c.getType()])).toEqual([
      ["d_1", ArgTag.BOOLEAN],
      ["c_1", ArgTag.NUMBER],
    ]);

    const fnInline = prog.functionsExported["testInline"];
    expect(fnInline).toBeDefined();
    const argInline = fnInline.getArgDefs()[0];
    expect(argInline.getType()).toEqual(ArgTag.OBJECT);
    expect(
      argInline.getChildren().map((c) => [c.getName(), c.getType()])
    ).toEqual([
      ["p", ArgTag.STRING],
      ["q", ArgTag.NUMBER],
    ]);
  });

  it("intersection types: object property collisions and optionality", () => {
    const prog = ProgramFactory.fromSource(
      () => `
      export function matchingCollision(x: { a: string } & { a: string }): void {}
      export function nestedCollision(
        x: { a: { x: number } } & { a: { y: string } }
      ): void {}
      export function optionalRequiredCollision(
        x: { a?: string } & { a: string }
      ): void {}
      export function conflictingProperty(
        x: { a: string } & { a: number }
      ): void {}
      `,
      "typescript"
    );

    const fnMatching = prog.functionsExported["matchingCollision"];
    expect(fnMatching).toBeDefined();
    const argMatching = fnMatching.getArgDefs()[0];
    expect(argMatching.getType()).toEqual(ArgTag.OBJECT);
    expect(
      argMatching.getChildren().map((c) => [c.getName(), c.getType()])
    ).toEqual([["a", ArgTag.STRING]]);

    const fnNested = prog.functionsExported["nestedCollision"];
    expect(fnNested).toBeDefined();
    const argNested = fnNested.getArgDefs()[0];
    expect(argNested.getType()).toEqual(ArgTag.OBJECT);
    expect(argNested.getChildren().length).toEqual(1);
    const nestedChild = argNested.getChildren()[0];
    expect(nestedChild.getName()).toEqual("a");
    expect(nestedChild.getType()).toEqual(ArgTag.OBJECT);
    expect(
      nestedChild.getChildren().map((c) => [c.getName(), c.getType()])
    ).toEqual([
      ["x", ArgTag.NUMBER],
      ["y", ArgTag.STRING],
    ]);

    const fnOptReq = prog.functionsExported["optionalRequiredCollision"];
    expect(fnOptReq).toBeDefined();
    const argOptReq = fnOptReq.getArgDefs()[0];
    expect(argOptReq.getType()).toEqual(ArgTag.OBJECT);
    const optReqChild = argOptReq.getChildren()[0];
    expect(optReqChild.getName()).toEqual("a");
    expect(optReqChild.getType()).toEqual(ArgTag.STRING);
    expect(optReqChild.isOptional()).toBeFalse();

    expect(prog.functionsExported["conflictingProperty"]).toBeUndefined();
    expect(prog.functionsNotSupported["conflictingProperty"]).toBeDefined();
  });

  it("intersection types: primitive combinations and literal edge cases", () => {
    const prog = ProgramFactory.fromSource(
      () => `
      export function identicalPrimitives(x: string & string): void {}
      export function literalSubtype(x: "foo" & string): void {}
      export function incompatiblePrimitives(x: string & number): void {}
      export function disjointLiterals(x: "a" & "b"): void {}
      `,
      "typescript"
    );

    const fnIdentical = prog.functionsExported["identicalPrimitives"];
    expect(fnIdentical).toBeDefined();
    expect(fnIdentical.getArgDefs()[0].getType()).toEqual(ArgTag.STRING);

    const fnSubtype = prog.functionsExported["literalSubtype"];
    expect(fnSubtype).toBeDefined();
    const argSubtype = fnSubtype.getArgDefs()[0];
    expect(argSubtype.getType()).toEqual(ArgTag.LITERAL);
    expect(argSubtype.getConstantValue()).toEqual("foo");

    expect(prog.functionsExported["incompatiblePrimitives"]).toBeUndefined();
    expect(prog.functionsNotSupported["incompatiblePrimitives"]).toBeDefined();

    expect(prog.functionsExported["disjointLiterals"]).toBeUndefined();
    expect(prog.functionsNotSupported["disjointLiterals"]).toBeDefined();
  });

  it("intersection types: distributive union and chained parenthesized intersections", () => {
    const prog = ProgramFactory.fromSource(
      () => `
      export function distributiveUnion(
        x: ({ a: string } | { b: number }) & { c: boolean }
      ): void {}
      export function chainedIntersection(
        x: (({ a: string } & { b: number }) & { c: boolean })
      ): void {}
      `,
      "typescript"
    );

    const fnDist = prog.functionsExported["distributiveUnion"];
    expect(fnDist).toBeDefined();
    const argDist = fnDist.getArgDefs()[0];
    expect(argDist.getType()).toEqual(ArgTag.UNION);
    expect(argDist.getChildren().length).toEqual(2);
    const branch1 = argDist.getChildren()[0];
    const branch2 = argDist.getChildren()[1];
    expect(branch1.getType()).toEqual(ArgTag.OBJECT);
    expect(branch2.getType()).toEqual(ArgTag.OBJECT);
    expect(
      branch1.getChildren().map((c) => [c.getName(), c.getType()])
    ).toEqual([
      ["a", ArgTag.STRING],
      ["c", ArgTag.BOOLEAN],
    ]);
    expect(
      branch2.getChildren().map((c) => [c.getName(), c.getType()])
    ).toEqual([
      ["b", ArgTag.NUMBER],
      ["c", ArgTag.BOOLEAN],
    ]);

    const fnChained = prog.functionsExported["chainedIntersection"];
    expect(fnChained).toBeDefined();
    const argChained = fnChained.getArgDefs()[0];
    expect(argChained.getType()).toEqual(ArgTag.OBJECT);
    expect(
      argChained.getChildren().map((c) => [c.getName(), c.getType()])
    ).toEqual([
      ["a", ArgTag.STRING],
      ["b", ArgTag.NUMBER],
      ["c", ArgTag.BOOLEAN],
    ]);
  });

  it("intersection types: branded primitives resolve to underlying primitive tags", () => {
    const prog = ProgramFactory.fromSource(
      () => `
      type UserId = string & { readonly __brand: unique symbol };
      type Port = number & { _brand: void };
      type Flag = boolean & { __tag?: "BooleanTag" };

      export function testBranded(id: UserId, port: Port, flag: Flag): void {}
      `,
      "typescript"
    );

    const fn = prog.functionsExported["testBranded"];
    expect(fn).toBeDefined();
    const args = fn.getArgDefs();
    expect(args[0].getName()).toEqual("id");
    expect(args[0].getType()).toEqual(ArgTag.STRING);
    expect(args[1].getName()).toEqual("port");
    expect(args[1].getType()).toEqual(ArgTag.NUMBER);
    expect(args[2].getName()).toEqual("flag");
    expect(args[2].getType()).toEqual(ArgTag.BOOLEAN);
  });

  it("intersection types: tuple intersections and rest parameter expansions", () => {
    const prog = ProgramFactory.fromSource(
      () => `
      export function tupleIntersection(
        t: [string, number] & [string, number]
      ): void {}
      export function tupleOptional(
        t: [string, number?] & [string, number]
      ): void {}
      export function restIntersectedObj(
        ...args: ({ a: string } & { b: number })[]
      ): void {}
      export function restIntersectedTuple(
        ...args: [name: string, age: number] & [name: string, age: number]
      ): void {}
      `,
      "typescript"
    );

    const fnTuple = prog.functionsExported["tupleIntersection"];
    expect(fnTuple).toBeDefined();
    const argTuple = fnTuple.getArgDefs()[0];
    expect(argTuple.getType()).toEqual(ArgTag.TUPLE);
    expect(argTuple.getChildren().map((c) => c.getType())).toEqual([
      ArgTag.STRING,
      ArgTag.NUMBER,
    ]);

    const fnOpt = prog.functionsExported["tupleOptional"];
    expect(fnOpt).toBeDefined();
    const argOpt = fnOpt.getArgDefs()[0];
    expect(argOpt.getType()).toEqual(ArgTag.TUPLE);
    expect(argOpt.getChildren()[1].isOptional()).toBeFalse();

    const fnRestObj = prog.functionsExported["restIntersectedObj"];
    expect(fnRestObj).toBeDefined();
    const argRestObj = fnRestObj.getArgDefs()[0];
    expect(argRestObj.getType()).toEqual(ArgTag.OBJECT);
    expect(argRestObj.getDim()).toEqual(1);
    expect(
      argRestObj.getChildren().map((c) => [c.getName(), c.getType()])
    ).toEqual([
      ["a", ArgTag.STRING],
      ["b", ArgTag.NUMBER],
    ]);

    const fnRestTuple = prog.functionsExported["restIntersectedTuple"];
    expect(fnRestTuple).toBeDefined();
    const restArgs = fnRestTuple.getArgDefs();
    expect(restArgs.length).toEqual(2);
    expect(restArgs[0].getName()).toEqual("name");
    expect(restArgs[0].getType()).toEqual(ArgTag.STRING);
    expect(restArgs[1].getName()).toEqual("age");
    expect(restArgs[1].getType()).toEqual(ArgTag.NUMBER);
  });

  it("mixed property & index signatures in object literal not yet supported", () => {
    // Eventually we would like to support this, but we don't right now
    // and need to ensure that we do not silently ingest such types.
    const prog = ProgramFactory.fromSource(
      () => `
      export function testMixed(obj: { id: string; [key: string]: number }): void {}
      `,
      "typescript"
    );
    expect(prog.functionsExported["testMixed"]).toBeUndefined();
  });

  it("detects async functions and unwraps Promise return types", () => {
    const prog = ProgramFactory.fromSource(
      () => `
      export async function fetchUser(id: number): Promise<string> {
        return "user_" + id;
      }

      export async function asyncVoid(): Promise<void> {
        console.log("done");
      }

      export async function asyncBareVoid() {
        console.log("done");
      }

      export async function asyncImplicitReturn(x: number) {
        return x * 2;
      }

      export const asyncArrow = async (name: string): Promise<boolean> => {
        return name.length > 0;
      };

      export const asyncArrowVoid = async (): Promise<void> => {
        // no-op
      };

      export function syncReturningPromise(): Promise<void> {
        return Promise.resolve();
      }

      export function regularSync(a: number, b: number): number {
        return a + b;
      }
      `,
      "typescript"
    );

    const fns = prog.functionsExported;

    expect(fns["fetchUser"].isAsync()).toBeTrue();
    expect(fns["fetchUser"].isVoid()).toBeFalse();
    expect(fns["fetchUser"].getReturnType()?.type?.type).toEqual(ArgTag.STRING);

    expect(fns["asyncVoid"].isAsync()).toBeTrue();
    expect(fns["asyncVoid"].isVoid()).toBeTrue();

    expect(fns["asyncBareVoid"].isAsync()).toBeTrue();
    expect(fns["asyncBareVoid"].isVoid()).toBeTrue();

    expect(fns["asyncImplicitReturn"].isAsync()).toBeTrue();
    expect(fns["asyncImplicitReturn"].isVoid()).toBeFalse();

    expect(fns["asyncArrow"].isAsync()).toBeTrue();
    expect(fns["asyncArrow"].isVoid()).toBeFalse();
    expect(fns["asyncArrow"].getReturnType()?.type?.type).toEqual(
      ArgTag.BOOLEAN
    );

    expect(fns["asyncArrowVoid"].isAsync()).toBeTrue();
    expect(fns["asyncArrowVoid"].isVoid()).toBeTrue();

    expect(fns["syncReturningPromise"].isAsync()).toBeTrue();
    expect(fns["syncReturningPromise"].isVoid()).toBeTrue();

    expect(fns["regularSync"].isAsync()).toBeFalse();
    expect(fns["regularSync"].isVoid()).toBeFalse();
  });

  it("marks functions with function-typed parameters as unsupported", () => {
    const prog = ProgramFactory.fromSource(
      () => `
      export function evaluateExpression(x: number): number { return x; }
      export function evaluateExpressionGenerator(
        prng: () => number
      ): Parameters<typeof evaluateExpression> | undefined {
        return [1];
      }
      export const arrowWithFnType = (cb: (a: number) => string) => { return cb(1); };
      `,
      "typescript"
    );

    expect(prog.functionsExported["evaluateExpression"]).toBeDefined();
    expect(
      prog.functionsExported["evaluateExpressionGenerator"]
    ).toBeUndefined();
    expect(prog.functionsExported["arrowWithFnType"]).toBeUndefined();

    expect(
      prog.functionsNotSupported["evaluateExpressionGenerator"]
    ).toBeDefined();
    expect(prog.functionsNotSupported["arrowWithFnType"]).toBeDefined();
  });

  it("non-root child programs lazily resolve supported functions and categorize unsupported ones without throwing", () => {
    const tmpDir = fs.mkdtempSync(
      path.join(fs.realpathSync(os.tmpdir()), "nanofuzz-ts-lazy-func-test-")
    );
    try {
      const rootTs = path.join(tmpDir, "Root.ts");
      const childTs = path.join(tmpDir, "Child.ts");

      fs.writeFileSync(
        childTs,
        `export function validChild(x: number): number { return x * 2; }
export function unsupportedChild(cb: () => void): void { cb(); }
`
      );

      fs.writeFileSync(
        rootTs,
        `import { validChild } from "./Child";
export function rootTarget(n: number): number { return validChild(n); }
`
      );

      const rootProg = ProgramFactory.fromFile(rootTs);
      const childProg = ProgramFactory.fromFile(
        childTs,
        undefined,
        undefined,
        rootProg.root
      );

      expect(childProg.isRoot()).toBeFalse();
      expect(childProg.functions["validChild"]).toBeDefined();
      expect(childProg.functions["validChild"].getArgDefs()[0].getName()).toBe(
        "x"
      );
      expect(childProg.functions["unsupportedChild"]).toBeUndefined();
      expect(childProg.functionsNotSupported["unsupportedChild"]).toBeDefined();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("extracts @put annotation targets from JSDoc comments", () => {
    const prog = ProgramFactory.fromSource(
      () => `
/**
 * Test harness for multiple PUT targets
 * @put {TreeValue, DerivationTree}
 */
export function testHarness(n: number): void {}

/**
 * Single target
 * @put TargetOne
 */
export const arrowHarness = (s: string): void => {};
`,
      "typescript"
    );

    const fns = prog.functionsExported;
    expect(fns["testHarness"]).toBeDefined();
    expect(fns["testHarness"].getPutTargets()).toEqual([
      "TreeValue",
      "DerivationTree",
    ]);

    expect(fns["arrowHarness"]).toBeDefined();
    expect(fns["arrowHarness"].getPutTargets()).toEqual(["TargetOne"]);
  });
});
