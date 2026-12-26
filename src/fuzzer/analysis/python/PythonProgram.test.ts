import * as ProgramFactory from "../ProgramFactory";
import { ArgDef } from "../ArgDef";
import { ArgDefGenerator } from "../ArgDefGenerator";
import { ArgTag } from "../Types";
import { PythonProgram } from "./PythonProgram";
import seedrandom from "seedrandom";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import * as Parser from "../../adapters/ParserAdapter";

class InspectablePythonProgram extends PythonProgram {
  public get functionsNotSupported() {
    return this._functions.unsupported;
  }
}

describe("fuzzer/analysis/python/PythonProgram: ", () => {
  beforeAll(async () => {
    await Parser.init();
  });

  it("distinguishes int and float input options", () => {
    // Set the global default to false so this verifies that `int` supplies
    // its own constraint rather than inheriting the default by coincidence.
    const options = ArgDef.getDefaultOptions();
    options.numInteger = false;
    const fn = ProgramFactory.fromSource(
      () => `type UserId = int
def update(user_id: UserId, count: int, ratio: float, values: list[float]) -> None:
  pass`,
      "python",
      "",
      options
    ).functionsExported["update"];

    const args = fn.getArgDefs();
    expect(args.map((arg) => arg.getType())).toEqual([
      ArgTag.NUMBER,
      ArgTag.NUMBER,
      ArgTag.NUMBER,
      ArgTag.NUMBER,
    ]);
    expect(args.map((arg) => arg.getOptions().numInteger)).toEqual([
      true,
      true,
      false,
      false,
    ]);
  });

  it("Local type alias", () => {
    expect(
      ProgramFactory.fromSource(
        () => `type a = str
def greeting(name: a) -> a:
  return 'Hello ' + name`,
        "python"
      ).types
    ).toEqual({
      a: {
        isExported: true,
        optional: false,
        dims: 0,
        module: "",
        name: "a",
        type: {
          dims: 0,
          type: ArgTag.STRING,
          children: [],
          resolved: true,
        },
      },
    });
  });

  it("Plain union type alias: T = typeA | typeB", () => {
    const types = ProgramFactory.fromSource(
      () => `T = int | str`,
      "python"
    ).types;

    expect(types["T"]).toBeDefined();
    expect(types["T"].name).toEqual("T");
    expect(types["T"].isExported).toBeTrue();
    expect(types["T"].type?.type).toEqual(ArgTag.UNION);
    expect(types["T"].type?.children.map((child) => child.type?.type)).toEqual([
      ArgTag.NUMBER,
      ArgTag.STRING,
    ]);
  });

  it("Plain union type alias in function", () => {
    const fns = ProgramFactory.fromSource(
      () => `T = int | str
def process(val: T) -> T:
  return val`,
      "python"
    ).functionsExported;

    expect(Object.keys(fns).length).toEqual(1);
    expect(fns["process"]).toBeDefined();
    const args = fns["process"].getArgDefs();
    expect(args.length).toEqual(1);
    expect(args[0].getName()).toEqual("val");
    expect(args[0].getType()).toEqual(ArgTag.UNION);
    expect(args[0].getTypeRef()).toEqual("T");
    expect(args[0].getChildren().length).toEqual(2);
    expect(args[0].getChildren().map((c) => c.getType())).toEqual([
      ArgTag.NUMBER,
      ArgTag.STRING,
    ]);
    expect(PythonProgram.getTypeAnnotation(args[0])).toEqual("T");
  });

  it("Chained plain union type alias and complex arms", () => {
    const types = ProgramFactory.fromSource(
      () => `NumberOrStringOrBool = int | str | bool
MaybeList = list[int] | None
Parenthesized = (int | str)`,
      "python"
    ).types;

    expect(types["NumberOrStringOrBool"].type?.type).toEqual(ArgTag.UNION);
    expect(types["MaybeList"].type?.type).toEqual(ArgTag.UNION);
    expect(types["MaybeList"].type?.children[0].type).toEqual(
      jasmine.objectContaining({ type: ArgTag.NUMBER, dims: 1 })
    );
    expect(types["MaybeList"].type?.children[1].type?.type).toEqual(
      ArgTag.LITERAL
    );
    expect(types["Parenthesized"].type?.type).toEqual(ArgTag.UNION);
    expect(
      types["Parenthesized"].type?.children.map((c) => c.type?.type)
    ).toEqual([ArgTag.NUMBER, ArgTag.STRING]);
  });

  it("Plain union type alias with TypeAlias annotation", () => {
    const types = ProgramFactory.fromSource(
      () => `from typing import TypeAlias
AnnotatedAlias: TypeAlias = int | str`,
      "python"
    ).types;

    expect(types["AnnotatedAlias"]).toBeDefined();
    expect(types["AnnotatedAlias"].type?.type).toEqual(ArgTag.UNION);
    expect(
      types["AnnotatedAlias"].type?.children.map((c) => c.type?.type)
    ).toEqual([ArgTag.NUMBER, ArgTag.STRING]);
  });

  it("Plain union type alias with inline comments", () => {
    const types = ProgramFactory.fromSource(
      () => `# Leading comment
T = (
  int # arm 1
  | str # arm 2
  | bool # arm 3
) # trailing comment
U = int | /* not python comment */ str # comment
V: TypeAlias = int | str # inline comment`,
      "python"
    ).types;

    expect(types["T"]).toBeDefined();
    expect(types["T"].type?.type).toEqual(ArgTag.UNION);
    expect(types["T"].type?.children.length).toBeGreaterThanOrEqual(2);
    expect(types["V"]).toBeDefined();
  });

  it("Ignores non-type bitwise OR and typed variable assignments", () => {
    const types = ProgramFactory.fromSource(
      () => `FLAGS = 1 | 2
typed_var: int = 1 | 2
T = int | str`,
      "python"
    ).types;

    expect(types["FLAGS"]).toBeUndefined();
    expect(types["typed_var"]).toBeUndefined();
    expect(types["T"]).toBeDefined();
    expect(types["T"].type?.type).toEqual(ArgTag.UNION);
  });

  it("Throws error on duplicate plain type alias", () => {
    expect(() =>
      ProgramFactory.fromSource(
        () => `T = int | str
T = float | bool`,
        "python"
      )
    ).toThrowError(/Duplicate type alias 'T'/);
  });

  describe("Explicit TypeAlias Annotation (X: TypeAlias = ...)", () => {
    it("extracts primitive, literal, and None aliases with TypeAlias", () => {
      const types = ProgramFactory.fromSource(
        () => `from typing import TypeAlias, Literal
MyInt: TypeAlias = int
MyFloat: TypeAlias = float
MyStr: TypeAlias = str
MyBool: TypeAlias = bool
MyNone: TypeAlias = None
MyLit: TypeAlias = Literal["active"]`,
        "python"
      ).types;

      expect(types["MyInt"].type?.type).toEqual(ArgTag.NUMBER);
      expect(types["MyInt"].type?.options?.numInteger).toBeTrue();
      expect(types["MyFloat"].type?.type).toEqual(ArgTag.NUMBER);
      expect(types["MyFloat"].type?.options?.numInteger).toBeFalse();
      expect(types["MyStr"].type?.type).toEqual(ArgTag.STRING);
      expect(types["MyBool"].type?.type).toEqual(ArgTag.BOOLEAN);
      expect(types["MyNone"].type?.type).toEqual(ArgTag.LITERAL);
      expect(types["MyNone"].type?.value).toBeUndefined();
      expect(types["MyLit"].type?.type).toEqual(ArgTag.LITERAL);
      expect(types["MyLit"].type?.value).toEqual("active");
    });

    it("extracts containers, tuples, and unions with TypeAlias", () => {
      const types = ProgramFactory.fromSource(
        () => `import typing
StrList: typing.TypeAlias = list[str]
Pair: typing.TypeAlias = tuple[int, str]
EmptyTuple: typing.TypeAlias = tuple[()]
Lookup: typing.TypeAlias = dict[str, float]
Tags: typing.TypeAlias = set[str]
Result: typing.TypeAlias = int | str
MaybeInt: typing.TypeAlias = typing.Optional[int]`,
        "python"
      ).types;

      expect(types["StrList"].type?.type).toEqual(ArgTag.STRING);
      expect(types["StrList"].type?.dims).toEqual(1);
      expect(types["Pair"].type?.type).toEqual(ArgTag.TUPLE);
      expect(types["Pair"].type?.children.map((c) => c.type?.type)).toEqual([
        ArgTag.NUMBER,
        ArgTag.STRING,
      ]);
      expect(types["EmptyTuple"].type?.type).toEqual(ArgTag.TUPLE);
      expect(types["EmptyTuple"].type?.children.length).toEqual(0);
      expect(types["Lookup"].type?.type).toEqual(ArgTag.DICTIONARY);
      expect(types["Tags"].type?.type).toEqual(ArgTag.SET);
      expect(types["Result"].type?.type).toEqual(ArgTag.UNION);
      expect(types["MaybeInt"].type?.type).toEqual(ArgTag.UNION);
    });

    it("handles qualified imports, aliases, chained references, and comments", () => {
      const types = ProgramFactory.fromSource(
        () => `from typing import TypeAlias as TA
UserId: TA = int
UserList: TA = ( # comment
    list[ # inner comment
        UserId # ref
    ]
)
NestedUnion: TA = (int | (str | float))`,
        "python"
      ).types;

      expect(types["UserId"].type?.type).toEqual(ArgTag.NUMBER);
      expect(types["UserList"].typeRefName).toEqual("UserId");
      expect(types["UserList"].dims).toEqual(1);
      expect(types["NestedUnion"].type?.type).toEqual(ArgTag.UNION);
    });

    it("resolves TypeAlias in function parameters and returns", () => {
      const fns = ProgramFactory.fromSource(
        () => `from typing import TypeAlias
UserId: TypeAlias = int
UserList: TypeAlias = list[UserId]
def get_first(users: UserList) -> UserId:
    return users[0]`,
        "python"
      ).functionsExported;

      const fn = fns["get_first"];
      expect(fn).toBeDefined();
      const args = fn.getArgDefs();
      expect(args.length).toEqual(1);
      expect(args[0].getName()).toEqual("users");
      expect(args[0].getType()).toEqual(ArgTag.NUMBER);
      expect(args[0].getDim()).toEqual(1);
      expect(args[0].getTypeRef()).toEqual("UserList");
      expect(PythonProgram.getTypeAnnotation(args[0])).toEqual("UserList");
      expect(fn.getReturnType()?.typeRefName).toEqual("UserId");
      expect(fn.getReturnType()?.type?.type).toEqual(ArgTag.NUMBER);
    });

    it("ignores non-TypeAlias variable annotations and throws on duplicate TypeAlias", () => {
      const types = ProgramFactory.fromSource(
        () => `from typing import TypeAlias
counter: int = 10
msg: str = "hello"
ValidAlias: TypeAlias = float`,
        "python"
      ).types;

      expect(types["counter"]).toBeUndefined();
      expect(types["msg"]).toBeUndefined();
      expect(types["ValidAlias"]).toBeDefined();

      expect(() =>
        ProgramFactory.fromSource(
          () => `from typing import TypeAlias
X: TypeAlias = int
X: TypeAlias = str`,
          "python"
        )
      ).toThrowError(/Duplicate type alias 'X'/);
    });
  });

  describe("Generic & Container Assignment Aliases (X = Container[...])", () => {
    it("extracts PEP 585 built-in and typing generic container aliases", () => {
      const types = ProgramFactory.fromSource(
        () => `from typing import List, Dict, Tuple, Set, FrozenSet, Sequence, Mapping, Union, Optional, Literal
IntList = list[int]
StrDict = dict[str, float]
Coord = tuple[int, int]
StrSet = set[str]
FrozenStrSet = frozenset[str]

TypingList = List[str]
TypingDict = Dict[str, int]
TypingTuple = Tuple[float, float]
TypingSet = Set[int]
TypingSeq = Sequence[int]
TypingMap = Mapping[str, bool]
UnionAlias = Union[int, str]
OptAlias = Optional[float]
LitAlias = Literal["start"]`,
        "python"
      ).types;

      expect(types["IntList"].type?.type).toEqual(ArgTag.NUMBER);
      expect(types["IntList"].type?.dims).toEqual(1);
      expect(types["StrDict"].type?.type).toEqual(ArgTag.DICTIONARY);
      expect(types["Coord"].type?.type).toEqual(ArgTag.TUPLE);
      expect(types["StrSet"].type?.type).toEqual(ArgTag.SET);
      expect(types["FrozenStrSet"].type?.type).toEqual(ArgTag.SET);

      expect(types["TypingList"].type?.type).toEqual(ArgTag.STRING);
      expect(types["TypingList"].type?.dims).toEqual(1);
      expect(types["TypingDict"].type?.type).toEqual(ArgTag.DICTIONARY);
      expect(types["TypingTuple"].type?.type).toEqual(ArgTag.TUPLE);
      expect(types["TypingSet"].type?.type).toEqual(ArgTag.SET);
      expect(types["TypingSeq"].type?.type).toEqual(ArgTag.NUMBER);
      expect(types["TypingSeq"].type?.dims).toEqual(1);
      expect(types["TypingMap"].type?.type).toEqual(ArgTag.DICTIONARY);
      expect(types["UnionAlias"].type?.type).toEqual(ArgTag.UNION);
      expect(types["OptAlias"].type?.type).toEqual(ArgTag.UNION);
      expect(types["LitAlias"].type?.type).toEqual(ArgTag.LITERAL);
      expect(types["LitAlias"].type?.value).toEqual("start");
    });

    it("handles complex nested containers, empty tuples, parentheses, and comments", () => {
      const types = ProgramFactory.fromSource(
        () => `Matrix = list[list[float]]
MixedList = list[int | str]
Empty = tuple[()]
Parenthesized = (list[int])
CommentedList = list[ # comment
    tuple[int, str] # inner
]`,
        "python"
      ).types;

      expect(types["Matrix"].type?.type).toEqual(ArgTag.NUMBER);
      expect(types["Matrix"].type?.dims).toEqual(2);
      expect(types["MixedList"].type?.type).toEqual(ArgTag.UNION);
      expect(types["MixedList"].type?.dims).toEqual(1);
      expect(types["Empty"].type?.type).toEqual(ArgTag.TUPLE);
      expect(types["Empty"].type?.children.length).toEqual(0);
      expect(types["Parenthesized"].type?.type).toEqual(ArgTag.NUMBER);
      expect(types["Parenthesized"].type?.dims).toEqual(1);
      expect(types["CommentedList"].type?.type).toEqual(ArgTag.TUPLE);
      expect(types["CommentedList"].type?.dims).toEqual(1);
    });

    it("ignores runtime subscripts, slices, and index operations", () => {
      const types = ProgramFactory.fromSource(
        () => `first = items[0]
val = data["key"]
subset = arr[1:5]
ValidContainer = list[str]`,
        "python"
      ).types;

      expect(types["first"]).toBeUndefined();
      expect(types["val"]).toBeUndefined();
      expect(types["subset"]).toBeUndefined();
      expect(types["ValidContainer"]).toBeDefined();
    });

    it("resolves container aliases in function signatures", () => {
      const fns = ProgramFactory.fromSource(
        () => `ScoreBoard = dict[str, list[int]]
def record_scores(board: ScoreBoard) -> ScoreBoard:
    return board`,
        "python"
      ).functionsExported;

      const fn = fns["record_scores"];
      const arg = fn.getArgDefs()[0];
      expect(arg.getType()).toEqual(ArgTag.DICTIONARY);
      expect(arg.getTypeRef()).toEqual("ScoreBoard");
      expect(PythonProgram.getTypeAnnotation(arg)).toEqual("ScoreBoard");
    });
  });

  describe("typing.NewType Aliases (X = NewType('X', BaseType))", () => {
    it("extracts NewType with primitive, container, and qualified spellings", () => {
      const types = ProgramFactory.fromSource(
        () => `from typing import NewType
import typing
UserId = NewType('UserId', int)
OrderId = typing.NewType('OrderId', str)
Rate = NewType('Rate', float)
Vector = NewType('Vector', list[float])
Coord = NewType('Coord', tuple[int, int])`,
        "python"
      ).types;

      expect(types["UserId"].name).toEqual("UserId");
      expect(types["UserId"].type?.type).toEqual(ArgTag.NUMBER);
      expect(types["UserId"].type?.options?.numInteger).toBeTrue();

      expect(types["OrderId"].name).toEqual("OrderId");
      expect(types["OrderId"].type?.type).toEqual(ArgTag.STRING);

      expect(types["Rate"].name).toEqual("Rate");
      expect(types["Rate"].type?.type).toEqual(ArgTag.NUMBER);
      expect(types["Rate"].type?.options?.numInteger).toBeFalse();

      expect(types["Vector"].name).toEqual("Vector");
      expect(types["Vector"].type?.type).toEqual(ArgTag.NUMBER);
      expect(types["Vector"].type?.dims).toEqual(1);

      expect(types["Coord"].name).toEqual("Coord");
      expect(types["Coord"].type?.type).toEqual(ArgTag.TUPLE);
    });

    it("handles chained NewType and renamed imports", () => {
      const types = ProgramFactory.fromSource(
        () => `from typing import NewType as NT
BaseId = NT('BaseId', int)
AdminId = NT('AdminId', BaseId)`,
        "python"
      ).types;

      expect(types["BaseId"].type?.type).toEqual(ArgTag.NUMBER);
      expect(types["AdminId"].typeRefName).toEqual("BaseId");
    });

    it("resolves NewType in function parameters and returns", () => {
      const fns = ProgramFactory.fromSource(
        () => `from typing import NewType
UserId = NewType('UserId', int)
def verify_user(uid: UserId) -> UserId:
    return uid`,
        "python"
      ).functionsExported;

      const fn = fns["verify_user"];
      const arg = fn.getArgDefs()[0];
      expect(arg.getType()).toEqual(ArgTag.NUMBER);
      expect(arg.getOptions().numInteger).toBeTrue();
      expect(arg.getTypeRef()).toEqual("UserId");
      expect(PythonProgram.getTypeAnnotation(arg)).toEqual("UserId");
      expect(fn.getReturnType()?.typeRefName).toEqual("UserId");
      expect(fn.getReturnType()?.type?.type).toEqual(ArgTag.NUMBER);
    });

    it("ignores malformed NewType calls and duplicate NewType definitions", () => {
      const types = ProgramFactory.fromSource(
        () => `from typing import NewType
Incomplete = NewType('Incomplete')
ValidNew = NewType('ValidNew', int)`,
        "python"
      ).types;

      expect(types["Incomplete"]).toBeUndefined();
      expect(types["ValidNew"]).toBeDefined();

      expect(() =>
        ProgramFactory.fromSource(
          () => `from typing import NewType
UserId = NewType('UserId', int)
UserId = NewType('UserId', str)`,
          "python"
        )
      ).toThrowError(/Duplicate type alias 'UserId'/);
    });
  });

  describe("Plain Primitive & Identifier Aliases (UserId = int, Alias = OtherType)", () => {
    it("extracts aliases to all built-in primitives", () => {
      const types = ProgramFactory.fromSource(
        () => `MyInt = int
MyFloat = float
MyComplex = complex
MyStr = str
MyBool = bool
MyBytes = bytes
MyByteArray = bytearray`,
        "python"
      ).types;

      expect(types["MyInt"].type?.type).toEqual(ArgTag.NUMBER);
      expect(types["MyInt"].type?.options?.numInteger).toBeTrue();
      expect(types["MyFloat"].type?.type).toEqual(ArgTag.NUMBER);
      expect(types["MyFloat"].type?.options?.numInteger).toBeFalse();
      expect(types["MyComplex"].type?.type).toEqual(ArgTag.NUMBER);
      expect(types["MyStr"].type?.type).toEqual(ArgTag.STRING);
      expect(types["MyBool"].type?.type).toEqual(ArgTag.BOOLEAN);
      expect(types["MyBytes"].type?.type).toEqual(ArgTag.BYTES);
      expect(types["MyByteArray"].type?.type).toEqual(ArgTag.BYTES);
    });

    it("handles chained aliases and aliasing existing aliases", () => {
      const types = ProgramFactory.fromSource(
        () => `PrimaryId = int
SecondaryId = PrimaryId
TertiaryId = SecondaryId
Vector = list[PrimaryId]`,
        "python"
      ).types;

      expect(types["PrimaryId"].type?.type).toEqual(ArgTag.NUMBER);
      expect(types["SecondaryId"].typeRefName).toEqual("PrimaryId");
      expect(types["TertiaryId"].typeRefName).toEqual("SecondaryId");
      expect(types["Vector"].typeRefName).toEqual("PrimaryId");
      expect(types["Vector"].dims).toEqual(1);
    });

    it("resolves plain identifier aliases in function signatures", () => {
      const fns = ProgramFactory.fromSource(
        () => `Factor = float
Amount = int
def scale(amt: Amount, factor: Factor) -> Factor:
    return amt * factor`,
        "python"
      ).functionsExported;

      const fn = fns["scale"];
      const args = fn.getArgDefs();
      expect(args[0].getType()).toEqual(ArgTag.NUMBER);
      expect(args[0].getOptions().numInteger).toBeTrue();
      expect(args[0].getTypeRef()).toEqual("Amount");
      expect(args[1].getType()).toEqual(ArgTag.NUMBER);
      expect(args[1].getOptions().numInteger).toBeFalse();
      expect(args[1].getTypeRef()).toEqual("Factor");
      expect(fn.getReturnType()?.typeRefName).toEqual("Factor");
    });

    it("ignores non-type variables, literals, and function references", () => {
      const types = ProgramFactory.fromSource(
        () => `MAX_LIMIT = 100
TIMEOUT = 30.5
NAME = "config"
IS_READY = True
NONE_VAL = None
EMPTY_ARR = []
EMPTY_MAP = {}
def helper(): pass
my_helper = helper
ValidAlias = str`,
        "python"
      ).types;

      expect(types["MAX_LIMIT"]).toBeUndefined();
      expect(types["TIMEOUT"]).toBeUndefined();
      expect(types["NAME"]).toBeUndefined();
      expect(types["IS_READY"]).toBeUndefined();
      expect(types["NONE_VAL"]).toBeUndefined();
      expect(types["EMPTY_ARR"]).toBeUndefined();
      expect(types["EMPTY_MAP"]).toBeUndefined();
      expect(types["my_helper"]).toBeUndefined();
      expect(types["ValidAlias"]).toBeDefined();
    });

    it("throws on duplicate plain primitive alias", () => {
      expect(() =>
        ProgramFactory.fromSource(
          () => `MyId = int
MyId = str`,
          "python"
        )
      ).toThrowError(/Duplicate type alias 'MyId'/);
    });
  });

  describe("Cross-Module Imports for Type Aliases", () => {
    it("resolves pre-3.12 type aliases across module imports", () => {
      const tmpDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "nanofuzz-py-cross-alias-")
      );
      try {
        const typesLib = path.join(tmpDir, "types_lib.py");
        const appPy = path.join(tmpDir, "app.py");

        fs.writeFileSync(
          typesLib,
          `from typing import TypeAlias, NewType

AccountId: TypeAlias = int
AccountList = list[AccountId]
ScoreMap = dict[str, float]
SessionId = NewType('SessionId', str)
Money = float
Status = int | str
`
        );

        fs.writeFileSync(
          appPy,
          `from types_lib import AccountId, AccountList, ScoreMap, SessionId, Money, Status

def process_account(acc: AccountId, accounts: AccountList) -> Status:
    pass

def handle_session(s: SessionId, scores: ScoreMap, balance: Money) -> SessionId:
    pass
`
        );

        const appProg = ProgramFactory.fromFile(appPy);
        const fns = appProg.functionsExported;

        const processAccount = fns["process_account"];
        expect(processAccount).toBeDefined();
        const accArgs = processAccount.getArgDefs();
        expect(accArgs[0].getName()).toEqual("acc");
        expect(accArgs[0].getType()).toEqual(ArgTag.NUMBER);
        expect(accArgs[0].getOptions().numInteger).toBeTrue();
        expect(accArgs[0].getTypeRef()).toEqual("AccountId");

        expect(accArgs[1].getName()).toEqual("accounts");
        expect(accArgs[1].getType()).toEqual(ArgTag.NUMBER);
        expect(accArgs[1].getDim()).toEqual(1);
        expect(accArgs[1].getTypeRef()).toEqual("AccountList");

        expect(processAccount.getReturnType()?.type?.type).toEqual(
          ArgTag.UNION
        );

        const handleSession = fns["handle_session"];
        expect(handleSession).toBeDefined();
        const sessArgs = handleSession.getArgDefs();
        expect(sessArgs[0].getType()).toEqual(ArgTag.STRING);
        expect(sessArgs[0].getTypeRef()).toEqual("SessionId");
        expect(sessArgs[1].getType()).toEqual(ArgTag.DICTIONARY);
        expect(sessArgs[2].getType()).toEqual(ArgTag.NUMBER);
        expect(sessArgs[2].getOptions().numInteger).toBeFalse();
        expect(sessArgs[2].getTypeRef()).toEqual("Money");
        expect(handleSession.getReturnType()?.typeRefName).toEqual("SessionId");
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("handles transitive cross-module imports and wildcard imports for type aliases", () => {
      const tmpDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "nanofuzz-py-transitive-alias-")
      );
      try {
        const basePy = path.join(tmpDir, "base_mod.py");
        const midPy = path.join(tmpDir, "mid_mod.py");
        const topPy = path.join(tmpDir, "top_mod.py");
        const wildcardPy = path.join(tmpDir, "wildcard_mod.py");

        fs.writeFileSync(
          basePy,
          `from typing import TypeAlias
BaseScore: TypeAlias = float
`
        );

        fs.writeFileSync(
          midPy,
          `from base_mod import BaseScore
ScoreList = list[BaseScore]
`
        );

        fs.writeFileSync(
          topPy,
          `from mid_mod import ScoreList
def compute_avg(scores: ScoreList) -> float:
    pass
`
        );

        fs.writeFileSync(
          wildcardPy,
          `from base_mod import *
def check_score(s: BaseScore) -> bool:
    pass
`
        );

        const topProg = ProgramFactory.fromFile(topPy);
        const topFn = topProg.functionsExported["compute_avg"];
        expect(topFn).toBeDefined();
        const arg = topFn.getArgDefs()[0];
        expect(arg.getType()).toEqual(ArgTag.NUMBER);
        expect(arg.getOptions().numInteger).toBeFalse();
        expect(arg.getDim()).toEqual(1);

        const wildcardProg = ProgramFactory.fromFile(wildcardPy);
        const wildcardFn = wildcardProg.functionsExported["check_score"];
        expect(wildcardFn).toBeDefined();
        const wildcardArg = wildcardFn.getArgDefs()[0];
        expect(wildcardArg.getType()).toEqual(ArgTag.NUMBER);
        expect(wildcardArg.getOptions().numInteger).toBeFalse();
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  it("Local type alias in function", () => {
    const fns = ProgramFactory.fromSource(
      () => `type a = str
def greeting(name: a) -> a:
  return 'Hello ' + name`,
      "python"
    ).functionsExported;
    expect(Object.keys(fns).length).toEqual(1);
    expect(fns["greeting"]).toBeDefined();
    expect(fns["greeting"].getName()).toEqual("greeting");
    expect(fns["greeting"].getCmt()).not.toBeDefined();
    expect(fns["greeting"].getSrc()).toEqual(`def greeting(name: a) -> a:
  return 'Hello ' + name`);

    const args = fns["greeting"].getArgDefs();
    expect(args.length).toEqual(1);
    expect(args[0].getName()).toEqual("name");
    expect(args[0].getDim()).toEqual(0);
    expect(args[0].getChildren().length).toEqual(0);
    expect(args[0].getType()).toEqual(ArgTag.STRING);
    expect(args[0].isConstant()).toBeFalse();
    expect(args[0].getTypeRef()).toEqual("a");
    expect(PythonProgram.getTypeAnnotation(args[0])).toEqual("a");
  });

  it("getTypeAnnotation for type-aliased list types", () => {
    const fns = ProgramFactory.fromSource(
      () => `from typing import List
type MyInt = int
type MyList = List[int]
def test_aliases(x: MyInt, y: List[MyInt], z: MyList):
  pass`,
      "python"
    ).functionsExported;

    const args = fns["test_aliases"].getArgDefs();
    expect(args.length).toEqual(3);
    expect(PythonProgram.getTypeAnnotation(args[0])).toEqual("MyInt");
    expect(PythonProgram.getTypeAnnotation(args[1])).toEqual("List[MyInt]");
    expect(PythonProgram.getTypeAnnotation(args[2])).toEqual("MyList");
  });

  it("extracts Python function docstrings", () => {
    const functions = ProgramFactory.fromSource(
      () => `def plain():
  "one line"
def multiline():
  r"""first line
  second line"""
def concatenated():
  "first" " second"
def formatted():
  f"value {1}"
def not_first():
  pass
  "not a docstring"`,
      "python"
    ).functionsExported;

    expect(
      ["plain", "multiline", "concatenated", "formatted", "not_first"].map(
        (name) => functions[name].getCmt()
      )
    ).toEqual([
      '"one line"',
      'r"""first line\n  second line"""',
      '"first" " second"',
      undefined,
      undefined,
    ]);
  });

  it("extracts primitive, collection, union, and literal aliases", () => {
    // PEP 695 aliases are analyzed without importing a runtime typing module.
    const types = ProgramFactory.fromSource(
      () => `type Count = int
type Ratio = float
type ComplexNumber = complex
type Label = str
type Enabled = bool
type Matrix = list[list[int]]
type Pair = tuple[str, float]
type Result = int | str
type Status = Literal["ok"]`,
      "python"
    ).types;

    expect(types["Count"].type?.type).toEqual(ArgTag.NUMBER);
    expect(types["Ratio"].type?.type).toEqual(ArgTag.NUMBER);
    expect(types["ComplexNumber"].type?.type).toEqual(ArgTag.NUMBER);
    expect(types["Label"].type?.type).toEqual(ArgTag.STRING);
    expect(types["Enabled"].type?.type).toEqual(ArgTag.BOOLEAN);
    expect(types["Matrix"].type).toEqual(
      jasmine.objectContaining({ type: ArgTag.NUMBER, dims: 2 })
    );
    expect(
      types["Pair"].type?.children.map((child) => child.type?.type)
    ).toEqual([ArgTag.STRING, ArgTag.NUMBER]);
    expect(
      types["Result"].type?.children.map((child) => child.type?.type)
    ).toEqual([ArgTag.NUMBER, ArgTag.STRING]);
    expect(types["Status"].type).toEqual(
      jasmine.objectContaining({ type: ArgTag.LITERAL, value: "ok" })
    );
  });

  it("extracts Python Literal values in several source forms", () => {
    const types = ProgramFactory.fromSource(
      () => `type RetryCount = Literal[0x10]
type EnabledFlag = Literal[True]
type EmptyLabel = Literal[""]`,
      "python"
    ).types;

    expect(types["RetryCount"].type?.value).toEqual(16);
    expect(types["EnabledFlag"].type?.value).toBeTrue();
    expect(types["EmptyLabel"].type?.value).toEqual("");
  });

  it("preserves deep collection dimensions and heterogeneous children", () => {
    // These are PEP 585 built-in generics, rather than typing.List/Tuple.
    const types = ProgramFactory.fromSource(
      () => `type Volume = list[list[list[float]]]
type Row = tuple[list[int], tuple[str, bool]]
type MixedColumn = list[int | str]`,
      "python"
    ).types;

    expect(types["Volume"].type).toEqual(
      jasmine.objectContaining({ type: ArgTag.NUMBER, dims: 3 })
    );
    expect(types["Row"].type?.type).toEqual(ArgTag.TUPLE);
    expect(types["Row"].type?.children[0].type).toEqual(
      jasmine.objectContaining({ type: ArgTag.NUMBER, dims: 1 })
    );
    expect(
      types["Row"].type?.children[1].type?.children.map(
        (child) => child.type?.type
      )
    ).toEqual([ArgTag.STRING, ArgTag.BOOLEAN]);
    expect(types["MixedColumn"].type).toEqual(
      jasmine.objectContaining({ type: ArgTag.UNION, dims: 1 })
    );
    expect(
      types["MixedColumn"].type?.children.map((child) => child.type?.type)
    ).toEqual([ArgTag.NUMBER, ArgTag.STRING]);
  });

  it("extracts built-in and typing dictionary/container annotations", () => {
    // Covers PEP 585 built-ins, `typing`-qualified generics, and composition
    // with a union-like wrapper. These are parser-level tests, so no typing
    // package import is needed at runtime.
    const types = ProgramFactory.fromSource(
      () => `type Scores = dict[str, list[int]]
type Lookup = typing.Dict[str, float]
type Labels = set[str]
type TaggedScores = dict[str, int | str]
type WrappedScores = Union[dict[str, int]]`,
      "python"
    ).types;

    expect(types["Scores"].type?.type).toEqual(ArgTag.DICTIONARY);
    expect(types["Scores"].type?.children.map((child) => child.name)).toEqual([
      "keys",
      "values",
    ]);
    expect(types["Scores"].type?.children[1].type).toEqual(
      jasmine.objectContaining({ type: ArgTag.NUMBER, dims: 1 })
    );
    expect(types["Lookup"].type?.type).toEqual(ArgTag.DICTIONARY);
    expect(types["Labels"].type?.type).toEqual(ArgTag.SET);
    expect(types["Labels"].type?.children[0].type).toEqual(
      jasmine.objectContaining({ type: ArgTag.STRING, dims: 0 })
    );
    expect(types["TaggedScores"].type?.children[1].type).toEqual(
      jasmine.objectContaining({ type: ArgTag.UNION })
    );
    expect(
      types["TaggedScores"].type?.children[1].type?.children.map(
        (child) => child.type?.type
      )
    ).toEqual([ArgTag.NUMBER, ArgTag.STRING]);
    expect(types["WrappedScores"].type?.type).toEqual(ArgTag.DICTIONARY);
  });

  it("collapses singleton annotation unions", () => {
    const types = ProgramFactory.fromSource(
      () => "type Count = Union[int]",
      "python"
    ).types;

    expect(types["Count"].type?.type).toEqual(ArgTag.NUMBER);
  });

  it("gives `Optional[T]` the same None arm as `T | None`", () => {
    const functions = ProgramFactory.fromSource(
      () => `def optional(value: Optional[int]) -> None:
    pass

def piped(value: int | None) -> None:
    pass`,
      "python"
    ).functionsExported;

    expect(functions["optional"].getRef().args?.[0].type).toEqual(
      functions["piped"].getRef().args?.[0].type
    );
    expect(
      functions["optional"]
        .getArgDefs()[0]
        .getChildren()
        .map((child) => child.getType())
    ).toEqual([ArgTag.NUMBER, ArgTag.LITERAL]);
  });

  it("extracts TypedDict annotations as fixed objects", () => {
    const types = ProgramFactory.fromSource(
      () => `class Player(TypedDict):
    name: str
    rating: int
    tags: list[str]`,
      "python"
    ).types;

    expect(types["Player"].type?.type).toEqual(ArgTag.OBJECT);
    expect(types["Player"].type?.children.map((child) => child.name)).toEqual([
      "name",
      "rating",
      "tags",
    ]);
    expect(types["Player"].type?.children[0].type?.type).toEqual(ArgTag.STRING);
    expect(types["Player"].type?.children[1].type?.type).toEqual(ArgTag.NUMBER);
    expect(types["Player"].type?.children[2].type).toEqual(
      jasmine.objectContaining({ type: ArgTag.STRING, dims: 1 })
    );
  });

  it("unwraps NotRequired annotations and marks TypedDict fields optional", () => {
    const types = ProgramFactory.fromSource(
      () => `from typing import NotRequired as Maybe, Optional, TypedDict

class Details(TypedDict):
    comment: Maybe[Optional[str]]`,
      "python"
    ).types;

    const comment = types["Details"].type?.children[0];
    expect(comment?.optional).toBeTrue();
    expect(comment?.type?.type).toEqual(ArgTag.UNION);
    expect(comment?.type?.children.map((child) => child.type?.type)).toEqual([
      ArgTag.STRING,
      ArgTag.LITERAL,
    ]);
  });

  it("recognizes qualified TypedDict bases and composite field annotations", () => {
    const types = ProgramFactory.fromSource(
      () => `class Settings(typing.TypedDict):
    retries: int | None
    labels: tuple[str, bool]`,
      "python"
    ).types;

    expect(types["Settings"].type?.type).toEqual(ArgTag.OBJECT);
    expect(types["Settings"].type?.children.map((child) => child.name)).toEqual(
      ["retries", "labels"]
    );
    expect(types["Settings"].type?.children[0].type?.type).toEqual(
      ArgTag.UNION
    );
    expect(
      types["Settings"].type?.children[0].type?.children.map(
        (child) => child.type?.type
      )
    ).toEqual([ArgTag.NUMBER, ArgTag.LITERAL]);
    expect(types["Settings"].type?.children[1].type?.type).toEqual(
      ArgTag.TUPLE
    );
  });

  it("recognizes aliased and typing_extensions TypedDict bases", () => {
    const types = ProgramFactory.fromSource(
      () => `from typing import TypedDict as TD

class User(TD):
    id: int

class Flags(typing_extensions.TypedDict):
    enabled: bool

class Admin(User):
    role: str`,
      "python"
    ).types;

    expect(types["User"].type?.type).toEqual(ArgTag.OBJECT);
    expect(types["User"].type?.children[0].name).toEqual("id");
    expect(types["Flags"].type?.type).toEqual(ArgTag.OBJECT);
    expect(types["Flags"].type?.children[0].type?.type).toEqual(ArgTag.BOOLEAN);
    expect(types["Admin"].type?.children.map((child) => child.name)).toEqual([
      "id",
      "role",
    ]);
  });

  it("resolves the runtime FuzzTestResult validator annotation", () => {
    const program = new InspectablePythonProgram(
      () => `from nanofuzz_runtime import FuzzTestResult
from typing import Literal

def target(value: int) -> int:
    return value

def targetValidator(result: FuzzTestResult) -> Literal["pass", "fail", "unknown"]:
    return "pass"`,
      path.join(__dirname, "runtime-validator.py")
    );

    expect(program.functionsExported["targetValidator"])
      .withContext(
        JSON.stringify(program.functionsNotSupported["targetValidator"])
      )
      .toBeDefined();
    expect(
      program.functionsExported["targetValidator"].isValidator()
    ).toBeTrue();
  });

  it("does not export ordinary Python classes as TypedDict objects", () => {
    const types = ProgramFactory.fromSource(
      () => `class Player:
    name: str`,
      "python"
    ).types;

    expect(types["Player"]).toBeUndefined();
  });

  it("handles Python numeric literal spellings", () => {
    // Python allows bases and digit separators; both should become JS numbers.
    const types = ProgramFactory.fromSource(
      () => `type BinaryMask = Literal[0b1010]
type SeparatedCount = Literal[1_000]
type LearningRate = Literal[0.125]`,
      "python"
    ).types;

    expect(types["BinaryMask"].type?.value).toEqual(10);
    expect(types["SeparatedCount"].type?.value).toEqual(1000);
    expect(types["LearningRate"].type?.value).toEqual(0.125);
  });

  it("retains ML-library annotations as unresolved external type references", () => {
    // Parsing imports does not require ML packages to be installed. Their
    // member types remain references until a corresponding program is loaded.
    const types = ProgramFactory.fromSource(
      () => `import numpy as np
import torch
from pandas import DataFrame

type NumpyArray = np.ndarray
type TorchTensor = torch.Tensor
type Table = DataFrame`,
      "python"
    ).types;

    expect(types["NumpyArray"].type).toBeUndefined();
    expect(types["NumpyArray"].typeRefName).toEqual("np.ndarray");
    expect(types["TorchTensor"].type).toBeUndefined();
    expect(types["TorchTensor"].typeRefName).toEqual("torch.Tensor");
    expect(types["Table"].type).toBeUndefined();
    expect(types["Table"].typeRefName).toEqual("DataFrame");
  });

  it("records common machine-learning library import styles", () => {
    // Imports are recorded structurally; no numpy, torch, sklearn, or pandas
    // installation is required for this parser-level test.
    const imports = ProgramFactory.fromSource(
      () => `import numpy as np
import torch
from sklearn.model_selection import train_test_split
from pandas import DataFrame as Frame`,
      "python"
    ).imports;

    expect(imports["np"]).toEqual(
      jasmine.objectContaining({ local: "np", imported: "*", default: false })
    );
    expect(imports["torch"]).toEqual(
      jasmine.objectContaining({
        local: "torch",
        imported: "*",
        default: false,
      })
    );
    expect(imports["train_test_split"]).toEqual(
      jasmine.objectContaining({
        local: "train_test_split",
        imported: "train_test_split",
        default: false,
      })
    );
    expect(imports["Frame"]).toEqual(
      jasmine.objectContaining({
        local: "Frame",
        imported: "DataFrame",
        default: false,
      })
    );
  });

  it("records relative, aliased, and wildcard imports", () => {
    // Relative imports are common in packages; wildcard imports intentionally
    // retain their module name so resolution can happen later.
    const imports = ProgramFactory.fromSource(
      () => `from .models import User as ModelUser
from .schemas import *`,
      "python",
      "package/routes.py"
    ).imports;

    expect(imports["ModelUser"]).toEqual(
      jasmine.objectContaining({ local: "ModelUser", imported: "User" })
    );
    expect(imports["*:.schemas"]).toEqual(
      jasmine.objectContaining({ local: "*", imported: "*" })
    );
  });

  describe("Python fuzzer test-fixture imports", () => {
    // These tests use real `.py` files instead of inline source strings. They
    // cover the same multi-file setup a Python fuzz target would use: fixture
    // one imports graph helpers and type aliases from fixture two.
    const fixtureDir = path.join(__dirname, "test_fixtures");
    const fixtureOne = path.join(fixtureDir, "fuzzer_testfixtures.py");
    const fixtureTwo = path.join(fixtureDir, "fuzzer_testfixtures2.py");
    const frameworkFixture = path.join(fixtureDir, "framework_dependencies.py");

    const loadFixtureOne = () =>
      new PythonProgram(() => fs.readFileSync(fixtureOne, "utf8"), fixtureOne);

    const loadFixtureTwo = () =>
      new PythonProgram(() => fs.readFileSync(fixtureTwo, "utf8"), fixtureTwo);

    const loadFrameworkFixture = () =>
      new InspectablePythonProgram(
        () => fs.readFileSync(frameworkFixture, "utf8"),
        frameworkFixture
      );

    it("resolves imported graph functions and type aliases", () => {
      const program = loadFixtureOne();
      const expectedImports = [
        "AdjacencyList",
        "EdgeList",
        "Items",
        "Matrix",
        "Vertex",
        "bfs_adj_list",
        "dfs_adj_list",
        "fibonacci",
        "knapsack_max_value",
        "make_adj_list",
        "minimum_coin_count",
        "multi_bfs",
        "topological_sort",
        "torch_probability_sum",
      ];

      expect(Object.keys(program.imports).sort()).toEqual(
        expectedImports.sort()
      );
      for (const name of expectedImports) {
        const sourceProgram =
          name === "torch_probability_sum" ? frameworkFixture : fixtureTwo;
        expect(program.imports[name]).toEqual(
          jasmine.objectContaining({
            local: name,
            imported: name,
            programPath: sourceProgram,
            resolved: true,
            default: false,
          })
        );
      }
    });

    it("finds every fixture-one wrapper and preserves its typed signature", () => {
      const functions = loadFixtureOne().functionsExported;
      expect(Object.keys(functions).sort()).toEqual([
        "bfs_from_imported_edges",
        "coin_count_from_imported_helper",
        "dfs_from_imported_edges",
        "fibonacci_from_imported_helper",
        "graph_fixture_demo",
        "knapsack_from_imported_helper",
        "source_distances_from_imported_grid",
        "topological_order_from_imported_edges",
        "torch_score_from_imported_helper",
      ]);

      const bfs = functions["bfs_from_imported_edges"];
      expect(bfs.getArgDefs().map((argument) => argument.getName())).toEqual([
        "start",
        "edges",
      ]);
      expect(
        bfs
          .getArgDefs()
          .map((argument) => PythonProgram.getTypeAnnotation(argument))
      ).toEqual(["Vertex", "ImportedEdges"]);
      expect(bfs.getReturnType()).toEqual(
        jasmine.objectContaining({ typeRefName: "Traversal" })
      );

      const topological = functions["topological_order_from_imported_edges"];
      expect(
        topological.getArgDefs().map((argument) => argument.getName())
      ).toEqual(["vertex_count", "edges"]);
      expect(topological.getArgDefs()[0].getType()).toEqual(ArgTag.NUMBER);
      expect(
        PythonProgram.getTypeAnnotation(topological.getArgDefs()[1])
      ).toEqual("ImportedEdges");

      const knapsack = functions["knapsack_from_imported_helper"];
      expect(
        knapsack.getArgDefs().map((argument) => argument.getName())
      ).toEqual(["items", "capacity"]);
      expect(PythonProgram.getTypeAnnotation(knapsack.getArgDefs()[0])).toEqual(
        "KnapsackItems"
      );
      expect(knapsack.getArgDefs()[1].getType()).toEqual(ArgTag.NUMBER);

      const torchScore = functions["torch_score_from_imported_helper"];
      expect(torchScore.getArgDefs()[0].getType()).toEqual(ArgTag.NUMBER);
      expect(torchScore.getArgDefs()[0].getDim()).toEqual(1);
      expect(torchScore.getReturnType()?.type?.type).toEqual(ArgTag.NUMBER);
    });

    it("extracts exported graph aliases and algorithms from fixture two", () => {
      const program = loadFixtureTwo();
      expect(Object.keys(program.types).sort()).toEqual([
        "AdjacencyList",
        "Coordinate",
        "Edge",
        "EdgeList",
        "Items",
        "Matrix",
        "Vertex",
      ]);
      for (const name of Object.keys(program.types)) {
        expect(program.types[name]).toEqual(
          jasmine.objectContaining({ isExported: true, module: fixtureTwo })
        );
      }

      expect(Object.keys(program.functionsExported).sort()).toEqual([
        "bfs_adj_list",
        "bfs_matrix",
        "dfs_adj_list",
        "dfs_matrix",
        "fibonacci",
        "is_source",
        "knapsack_max_value",
        "make_adj_list",
        "minimum_coin_count",
        "multi_bfs",
        "topological_sort",
      ]);
      expect(
        program.functionsExported["bfs_matrix"]
          .getArgDefs()
          .map((argument) => argument.getName())
      ).toEqual(["start", "matrix"]);
      expect(
        program.functionsExported["topological_sort"].getReturnType()
      ).toEqual(
        // `list[Vertex]` resolves to the shared numeric element type plus
        // one array dimension, so the retained type reference is `Vertex`.
        jasmine.objectContaining({ typeRefName: "Vertex" })
      );
    });

    it("keeps fixture-one aliases as module exports", () => {
      const types = loadFixtureOne().types;
      expect(Object.keys(types).sort()).toEqual([
        "DistanceGrid",
        "ImportedEdges",
        "ImportedGraph",
        "KnapsackItems",
        "Traversal",
      ]);
      expect(types["ImportedEdges"]).toEqual(
        jasmine.objectContaining({ isExported: true, typeRefName: "EdgeList" })
      );
    });

    it("records FastAPI, Pydantic, and PyTorch dependency import styles", () => {
      // Accessing the program may also analyze its decorated endpoint. The
      // Pydantic request type is intentionally unsupported in this fixture.
      spyOn(console, "debug");
      const imports = loadFrameworkFixture().imports;

      expect(imports["FastAPI"]).toEqual(
        jasmine.objectContaining({
          local: "FastAPI",
          imported: "FastAPI",
          default: false,
        })
      );
      expect(imports["Depends"]).toEqual(
        jasmine.objectContaining({
          local: "Depends",
          imported: "Depends",
          default: false,
        })
      );
      expect(imports["BaseModel"]).toEqual(
        jasmine.objectContaining({
          local: "BaseModel",
          imported: "BaseModel",
          default: false,
        })
      );
      expect(imports["torch"]).toEqual(
        jasmine.objectContaining({
          local: "torch",
          imported: "*",
          resolved: false,
        })
      );
      expect(imports["torch_functional"]).toEqual(
        jasmine.objectContaining({
          local: "torch_functional",
          imported: "*",
          resolved: false,
        })
      );
    });

    it("keeps PyTorch-backed helpers fuzzable and safely rejects model endpoints", () => {
      // Framework request models are intentionally unsupported today. Silence
      // the expected diagnostic while asserting that analysis remains safe.
      spyOn(console, "debug");
      const program = loadFrameworkFixture();
      const torchHelper = program.functionsExported["torch_probability_sum"];

      expect(torchHelper).toBeDefined();
      expect(torchHelper.getArgDefs()[0].getType()).toEqual(ArgTag.NUMBER);
      expect(torchHelper.getArgDefs()[0].getDim()).toEqual(1);
      expect(torchHelper.getReturnType()?.type?.type).toEqual(ArgTag.NUMBER);
      // Pydantic request objects are not a supported fuzz-input shape yet;
      // the analyzer must report this endpoint as unsupported, not crash.
      expect(program.functionsExported["create_prediction"]).toBeUndefined();
      expect(program.functionsNotSupported["create_prediction"]).toEqual(
        jasmine.objectContaining({ argument: "payload" })
      );
      expect(console.debug).not.toHaveBeenCalled();
    });
  });

  it("handles Python parameter conventions and default values", () => {
    const fn = ProgramFactory.fromSource(
      () => `def configure(
    user_id: int,
    /,
    label: str = "default",
    *weights: float,
    enabled: bool,
    **metadata: list[int],
) -> None:
    return None`,
      "python"
    ).functionsExported["configure"];
    const args = fn.getArgDefs();

    expect(args.map((arg) => arg.getName())).toEqual([
      "user_id",
      "label",
      "weights",
      "enabled",
      "metadata",
    ]);
    expect(args.map((arg) => arg.getType())).toEqual([
      ArgTag.NUMBER,
      ArgTag.STRING,
      ArgTag.NUMBER,
      ArgTag.BOOLEAN,
      ArgTag.NUMBER,
    ]);
    expect(args.map((arg) => arg.getDim())).toEqual([0, 0, 0, 0, 1]);
    expect(fn.isVoid()).toBeTrue();
  });

  it("rejects unannotated default parameters", () => {
    spyOn(console, "debug");
    const program = new InspectablePythonProgram(
      () => `def x(y=22000):
    print("hi")`,
      "default_parameter.py"
    );

    expect(program.functionsExported["x"]).toBeUndefined();
    expect(program.functionsNotSupported["x"]).toEqual(
      jasmine.objectContaining({
        reason: jasmine.stringMatching("Missing type annotation"),
      })
    );
    expect(console.debug).not.toHaveBeenCalled();
  });

  it("suppresses debug output when helper functions lack type annotations", () => {
    spyOn(console, "debug");
    const program = new InspectablePythonProgram(
      () => `def _serialize(doc, **kwargs):
    return ""

def _fragment_serialize(html_str, **kwargs):
    return ""

@given(x=st.integers())
def test_something(x: int):
    pass`,
      "helpers.py"
    );

    expect(program.functionsExported["test_something"]).toBeDefined();
    expect(program.functionsExported["_serialize"]).toBeUndefined();
    expect(program.functionsExported["_fragment_serialize"]).toBeUndefined();
    expect(console.debug).not.toHaveBeenCalled();
  });

  describe("type annotations written as `mod.Type`", () => {
    // `shapes.py` defines `Size`; each user module annotates a parameter with
    // `shapes.Size` after importing `shapes` in a different way.
    const files: Record<string, string> = {
      "__init__.py": "",
      "shapes.py": "type Size = int | str\n",
      "relative_user.py":
        "from . import shapes\n\n\ndef area(size: shapes.Size) -> int:\n    return 0\n",
      "absolute_user.py":
        "import shapes\n\n\ndef area(size: shapes.Size) -> int:\n    return 0\n",
    };
    let dir = "";
    beforeAll(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "nanofuzz-"));
      for (const [name, source] of Object.entries(files)) {
        fs.writeFileSync(path.join(dir, name), source);
      }
    });
    afterAll(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });

    for (const [statement, user] of [
      ["from . import shapes", "relative_user.py"],
      ["import shapes", "absolute_user.py"],
    ]) {
      it(`resolves \`shapes.Size\` after \`${statement}\``, () => {
        const file = path.join(dir, user);
        const size = new PythonProgram(
          () => fs.readFileSync(file, "utf8"),
          file
        ).functionsExported["area"]?.getArgDefs()[0];

        expect(size?.getType()).toEqual(ArgTag.UNION);
        expect(size?.getChildren().map((child) => child.getType())).toEqual([
          ArgTag.NUMBER,
          ArgTag.STRING,
        ]);
      });
    }
  });

  it("keeps PEP 604 union members as function argument children", () => {
    const fn = ProgramFactory.fromSource(
      () => `def parse(value: int | str) -> int | str:
    return value`,
      "python"
    ).functionsExported["parse"];
    const value = fn.getArgDefs()[0];

    expect(value.getType()).toEqual(ArgTag.UNION);
    expect(value.getChildren().map((child) => child.getType())).toEqual([
      ArgTag.NUMBER,
      ArgTag.STRING,
    ]);
    expect(fn.getReturnType()?.type?.type).toEqual(ArgTag.UNION);
  });

  it("finds decorated functions without changing their signature", () => {
    // Decorators do not change the argument or return annotations seen by the
    // parser, even when the decorator itself cannot be resolved here.
    const functions = ProgramFactory.fromSource(
      () => `@trace
def decorated(value: int) -> str:
    return str(value)`,
      "python"
    ).functionsExported;

    expect(functions["decorated"].getArgDefs()[0].getType()).toEqual(
      ArgTag.NUMBER
    );
    expect(functions["decorated"].getReturnType()?.type?.type).toEqual(
      ArgTag.STRING
    );
  });

  it("finds typed async functions", () => {
    // The analyzer extracts the inner function definition from `async def`.
    const fns = ProgramFactory.fromSource(
      () => `async def fetch_name(url: str) -> str:
    return url

async def async_void(msg: str) -> None:
    print(msg)

async def async_bare_void():
    pass

def sync_fn(x: int) -> int:
    return x * 2

lam = lambda: 42`,
      "python"
    ).functionsExported;

    expect(fns["fetch_name"].isAsync()).toBeTrue();
    expect(fns["fetch_name"].isVoid()).toBeFalse();
    expect(fns["fetch_name"].getArgDefs()[0].getType()).toEqual(ArgTag.STRING);
    expect(fns["fetch_name"].getReturnType()?.type?.type).toEqual(
      ArgTag.STRING
    );

    expect(fns["async_void"].isAsync()).toBeTrue();
    expect(fns["async_void"].isVoid()).toBeTrue();

    expect(fns["async_bare_void"].isAsync()).toBeTrue();
    expect(fns["async_bare_void"].isVoid()).toBeTrue();

    expect(fns["sync_fn"].isAsync()).toBeFalse();
    expect(fns["sync_fn"].isVoid()).toBeFalse();

    expect(fns["lam"].isAsync()).toBeFalse();
  });

  it("ignores PEP 695 aliases declared inside a function", () => {
    // Local aliases are implementation details and must not become module
    // exports that other files can resolve.
    const types = ProgramFactory.fromSource(
      () => `type PublicId = int

def build() -> PublicId:
    type LocalLabel = str
    return 1`,
      "python"
    ).types;

    expect(types["PublicId"]).toBeDefined();
    expect(types["LocalLabel"]).toBeUndefined();
  });

  it("reports FastAPI dependency injection with an unresolved ORM type", () => {
    // `Depends(...)` is a default expression, while Session is the actual
    // annotation. Without importing the SQLAlchemy source, the function is reported as
    // unsupported instead of guessing an input shape.
    spyOn(console, "debug");
    const program = new InspectablePythonProgram(
      () => `from fastapi import Depends

def create_item(item_id: int, db: Session = Depends(get_db)) -> str:
    return str(item_id)`,
      "routes.py"
    );

    expect(program.functions["create_item"]).toBeUndefined();
    expect(program.functionsNotSupported["create_item"]).toEqual(
      jasmine.objectContaining({ argument: "db" })
    );
  });

  it("Compare functional and class-based TypeDicts", () => {
    const program = new PythonProgram(
      () => `import from typing import Any, Literal, List, TypedDict

TypedDictFunc = TypedDict('FuzzTestResult', {
                           'input': List[Any], 'output': Any, 'exception': bool, 'timeout': bool})

class TypedDictClass(TypedDict):
    input: List[Any]
    output: Any
    exception: bool
    timeout: bool

def func(tdclass: TypedDictClass, tdFunc: TypedDictFunc):
    return
    `,
      "dummy.py"
    );

    expect(program.types["TypedDictClass"]).toEqual({
      module: "dummy.py",
      dims: 0,
      optional: false,
      isExported: true,
      name: "TypedDictClass",
      type: {
        type: ArgTag.OBJECT,
        dims: 0,
        resolved: true,
        children: [
          {
            module: "dummy.py",
            dims: 1,
            optional: false,
            isExported: true,
            typeRefName: "Any",
            type: {
              dims: 0,
              type: ArgTag.NUMBER,
              children: [],
              resolved: true,
            },
            name: "input",
          },
          {
            module: "dummy.py",
            dims: 0,
            optional: false,
            isExported: true,
            typeRefName: "Any",
            type: {
              dims: 0,
              type: ArgTag.NUMBER,
              children: [],
              resolved: true,
            },
            name: "output",
          },
          {
            module: "dummy.py",
            dims: 0,
            optional: false,
            isExported: true,
            type: {
              dims: 0,
              type: ArgTag.BOOLEAN,
              children: [],
              resolved: true,
            },
            name: "exception",
          },
          {
            module: "dummy.py",
            dims: 0,
            optional: false,
            isExported: true,
            type: {
              dims: 0,
              type: ArgTag.BOOLEAN,
              children: [],
              resolved: true,
            },
            name: "timeout",
          },
        ],
      },
    });

    expect(program.types["TypedDictFunc"]).toEqual({
      ...program.types["TypedDictClass"],
      name: "TypedDictFunc",
    });
  });

  it("hypothesis @given primitives with options", () => {
    const fn = ProgramFactory.fromSource(
      () => `
@given(
    trigger=st.text(min_size=1, max_size=8, alphabet="abc"),
    dep=st.text(min_size=1, max_size=8, alphabet="ABC"),
    trigger_val=st.integers(min_value=0, max_value=100)
)
def test_example(trigger, dep, trigger_val):
    pass
        `,
      "python"
    ).functionsExported["test_example"];

    const args = fn.getArgDefs();
    expect(args.length).toEqual(3);

    expect(args[0].getName()).toEqual("trigger");
    expect(args[0].getType()).toEqual(ArgTag.STRING);
    expect(args[0].getOptions().strLength).toEqual({ min: 1, max: 8 });
    expect(args[0].getOptions().strCharset).toEqual("abc");

    expect(args[1].getName()).toEqual("dep");
    expect(args[1].getType()).toEqual(ArgTag.STRING);
    expect(args[1].getOptions().strLength).toEqual({ min: 1, max: 8 });
    expect(args[1].getOptions().strCharset).toEqual("ABC");

    expect(args[2].getName()).toEqual("trigger_val");
    expect(args[2].getType()).toEqual(ArgTag.NUMBER);
    expect(args[2].getOptions().numInteger).toBeTrue();
    expect(args[2].getIntervals()).toEqual([{ min: 0, max: 100 }]);
  });

  it("hypothesis @given st.text alphabet strategy expressions", () => {
    const fn = ProgramFactory.fromSource(
      () => `
import string
from hypothesis import strategies as st

@given(
  a1=st.text(alphabet=st.characters(whitelist_categories=("L", "N"))),
  a2=st.text(alphabet=string.ascii_lowercase),
  a3=st.text(alphabet=st.characters(whitelist_categories=("L", "N", "P", "S", "Z"), blacklist_characters="'\\\\")),
  a4=st.text(alphabet=st.characters(whitelist_categories=("L", "N"), blacklist_characters='"\\\\')),
  a5=st.text(alphabet=st.characters(whitelist_categories=('L', 'N', 'Zs'), whitelist_characters=' ')),
  a6=st.text(alphabet=st.sampled_from("aäöüéèêëàâîïôûçñ")),
  a7=st.text(alphabet=st.characters(min_codepoint=0x1F600, max_codepoint=0x1F64F)),
  a8=st.text(alphabet=string.ascii_letters + string.digits),
  a9=st.text(alphabet=st.characters(min_codepoint=32, max_codepoint=126))
)
def test_alphabets(a1, a2, a3, a4, a5, a6, a7, a8, a9):
  pass
      `,
      "python"
    ).functionsExported["test_alphabets"];

    const args = fn.getArgDefs();
    expect(args[0].getOptions().strCharset).toEqual(
      "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
    );
    expect(args[0].getOptions().strRegex).toEqual("\\A(?:[\\p{L}\\p{N}])*\\Z");

    expect(args[1].getOptions().strCharset).toEqual(
      "abcdefghijklmnopqrstuvwxyz"
    );

    expect(args[2].getOptions().strRegex).toEqual(
      "\\A(?:(?!['\\\\])[\\p{L}\\p{N}\\p{P}\\p{S}\\p{Z}])*\\Z"
    );

    expect(args[3].getOptions().strRegex).toEqual(
      '\\A(?:(?!["\\\\])[\\p{L}\\p{N}])*\\Z'
    );

    expect(args[4].getOptions().strCharset).toEqual(
      "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 "
    );
    expect(args[4].getOptions().strRegex).toEqual(
      "\\A(?:[\\p{L}\\p{N}\\p{Zs} ])*\\Z"
    );

    expect(args[5].getOptions().strCharset).toEqual("aäöüéèêëàâîïôûçñ");

    expect(args[6].getOptions().strRegex).toEqual(
      "\\A(?:[\\u{1F600}-\\u{1F64F}])*\\Z"
    );
    expect(Array.from(args[6].getOptions().strCharset ?? "").length).toEqual(
      80
    );

    expect(args[7].getOptions().strCharset).toEqual(
      "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
    );

    expect(args[8].getOptions().strRegex).toEqual(
      "\\A(?:[\\u{20}-\\u{7E}])*\\Z"
    );
    expect(args[8].getOptions().strCharset?.length).toEqual(95);
  });

  it("hypothesis @given st.text alphabet with special escape sequences like \\n and \\t", () => {
    const fn = ProgramFactory.fromSource(
      () => `
import string
from hypothesis import strategies as st

@given(s=st.text(alphabet=st.sampled_from("abcdefghijklmnop \\n\\t")))
def test_special_chars(s: str):
  pass
      `,
      "python"
    ).functionsExported["test_special_chars"];

    const args = fn.getArgDefs();
    expect(args[0].getOptions().strCharset).toEqual("abcdefghijklmnop \n\t");
  });

  it("hypothesis @given default st.text and st.characters Unicode strRegex", () => {
    const fn = ProgramFactory.fromSource(
      () => `
from hypothesis import strategies as st

@given(
  t=st.text(),
  c=st.characters(),
  t_alpha=st.text(alphabet="abc")
)
def test_defaults(t, c, t_alpha):
  pass
      `,
      "python"
    ).functionsExported["test_defaults"];

    const args = fn.getArgDefs();
    expect(args[0].getOptions().strRegex).toEqual("\\A(?:.)*\\Z");
    expect(args[0].getOptions().strLength).toEqual({
      min: 0,
      max: Number.POSITIVE_INFINITY,
    });
    expect(args[0].getOptions().strCharset).toBeDefined();
    expect(args[0].getOptions().strCharset?.length).toBeGreaterThan(0);

    expect(args[1].getOptions().strRegex).toEqual("\\A(?:.)*\\Z");
    expect(args[1].getOptions().strLength).toEqual({ min: 1, max: 1 });
    expect(args[1].getOptions().strCharset).toBeDefined();
    expect(args[1].getOptions().strCharset?.length).toBeGreaterThan(0);

    expect(args[2].getOptions().strCharset).toEqual("abc");
    expect(args[2].getOptions().strLength).toEqual({
      min: 0,
      max: Number.POSITIVE_INFINITY,
    });
  });

  it("hypothesis @given unbounded dft st.integers and st.floats", () => {
    const fn = ProgramFactory.fromSource(
      () => `
from hypothesis import strategies as st

@given(
  i_default=st.integers(),
  i_min=st.integers(min_value=10),
  i_max=st.integers(max_value=100),
  f_default=st.floats(),
  f_min=st.floats(min_value=0.0),
  f_max=st.floats(max_value=50.0)
)
def test_numeric_defaults(i_default, i_min, i_max, f_default, f_min, f_max):
  pass
      `,
      "python"
    ).functionsExported["test_numeric_defaults"];

    const args = fn.getArgDefs();
    expect(args[0].getIntervals()).toEqual([{ min: -Infinity, max: Infinity }]);
    expect(args[1].getIntervals()).toEqual([{ min: 10, max: Infinity }]);
    expect(args[2].getIntervals()).toEqual([{ min: -Infinity, max: 100 }]);

    expect(args[3].getIntervals()).toEqual([{ min: -Infinity, max: Infinity }]);
    expect(args[4].getIntervals()).toEqual([{ min: 0.0, max: Infinity }]);
    expect(args[5].getIntervals()).toEqual([{ min: -Infinity, max: 50.0 }]);
  });

  it("hypothesis @settings `max_examples`", () => {
    const program = ProgramFactory.fromSource(
      () => `
MAX_EX = 250

@settings(max_examples=500)
@given(x=st.integers())
def test_with_settings(x):
    pass

@hypothesis.settings(max_examples=MAX_EX)
@given(x=st.integers())
def test_with_referenced_settings(x):
    pass

@given(x=st.integers())
def test_without_settings(x):
    pass
      `,
      "python"
    );

    const fn1 = program.functionsExported["test_with_settings"];
    expect(fn1.getRef().fuzzOptions).toEqual({ maxTests: 500 });

    const fn2 = program.functionsExported["test_with_referenced_settings"];
    expect(fn2.getRef().fuzzOptions).toEqual({ maxTests: 250 });

    const fn3 = program.functionsExported["test_without_settings"];
    expect(fn3.getRef().fuzzOptions).toBeUndefined();
  });

  it("hypothesis @settings `deadline`", () => {
    const program = ProgramFactory.fromSource(
      () => `
DEADLINE_REF = None
DEADLINE_NUM = 1200

@settings(max_examples=500, deadline=None)
@given(x=st.integers())
def test_deadline_none(x):
    pass

@settings(deadline=None)
@given(x=st.integers())
def test_only_deadline_none(x):
    pass

@hypothesis.settings(max_examples=250, deadline=DEADLINE_REF)
@given(x=st.integers())
def test_referenced_deadline_none(x):
    pass

@settings(max_examples=500, deadline=500)
@given(x=st.integers())
def test_deadline_numeric(x):
    pass

@settings(deadline=DEADLINE_NUM)
@given(x=st.integers())
def test_deadline_numeric_ref(x):
    pass
      `,
      "python"
    );

    const fn1 = program.functionsExported["test_deadline_none"];
    expect(fn1.getRef().fuzzOptions).toEqual({
      maxTests: 500,
      fnTimeout: 0,
    });

    const fn2 = program.functionsExported["test_only_deadline_none"];
    expect(fn2.getRef().fuzzOptions).toEqual({ fnTimeout: 0 });

    const fn3 = program.functionsExported["test_referenced_deadline_none"];
    expect(fn3.getRef().fuzzOptions).toEqual({
      maxTests: 250,
      fnTimeout: 0,
    });

    const fn4 = program.functionsExported["test_deadline_numeric"];
    expect(fn4.getRef().fuzzOptions).toEqual({
      maxTests: 500,
      fnTimeout: 500,
    });

    const fn5 = program.functionsExported["test_deadline_numeric_ref"];
    expect(fn5.getRef().fuzzOptions).toEqual({ fnTimeout: 1200 });
  });

  it("hypothesis @given `from_regex` strategy", () => {
    const fn = ProgramFactory.fromSource(
      () => `
PATTERN = r"[a-zA-Z_][a-zA-Z0-9_]{0,4}"
FULLMATCH = False

@given(
    inline=st.from_regex(r"[a-z]+", fullmatch=True),
    referenced=st.from_regex(PATTERN, alphabet="super"),
  partial=st.from_regex(r"[0-9]+", fullmatch=FULLMATCH),
  anchored=st.from_regex(r"\\A[a-z_]\\Z", fullmatch=True)
)
def test_regex(inline, referenced, partial, anchored):
    pass
        `,
      "python"
    ).functionsExported["test_regex"];

    expect(fn.getArgDefs().map((arg) => arg.getOptions().strRegex)).toEqual([
      "\\A[a-z]+\\Z",
      "[a-zA-Z_][a-zA-Z0-9_]{0,4}",
      "[0-9]+",
      "\\A[a-z_]\\Z",
    ]);
    expect(fn.getArgDefs()[1].getOptions().strCharset).toEqual("super");
  });

  it("hypothesis @given `binary` strategy", () => {
    const fn = ProgramFactory.fromSource(
      () => `
@given(
    data1=st.binary(),
    data2=st.binary(min_size=4, max_size=16)
)
def test_binary(data1, data2):
    pass
      `,
      "python"
    ).functionsExported["test_binary"];

    const args = fn.getArgDefs();
    expect(args.length).toEqual(2);

    expect(args[0].getName()).toEqual("data1");
    expect(args[0].getType()).toEqual(ArgTag.BYTES);
    expect(args[0].getOptions().byteLength).toEqual({
      min: 0,
      max: Infinity,
    });

    expect(args[1].getName()).toEqual("data2");
    expect(args[1].getType()).toEqual(ArgTag.BYTES);
    expect(args[1].getOptions().byteLength).toEqual({ min: 4, max: 16 });
  });

  it("hypothesis @given `uuids` strategy", () => {
    const fn = ProgramFactory.fromSource(
      () => `
@given(
    id1=st.uuids(),
    id2=st.uuids(version=4),
    id3=st.uuids(allow_nil=True),
    id4=st.uuids(version=5, allow_nil=True)
)
def test_uuid(id1, id2, id3, id4):
    pass
      `,
      "python"
    ).functionsExported["test_uuid"];

    const args = fn.getArgDefs();
    expect(args.length).toEqual(4);

    expect(args[0].getName()).toEqual("id1");
    expect(args[0].getType()).toEqual(ArgTag.STRING);
    expect(args[0].getOptions().strLength).toEqual({ min: 36, max: 36 });
    expect(args[0].getOptions().strCharset).toEqual("0123456789abcdefABCDEF-");
    expect(args[0].getOptions().strRegex).toEqual(
      "\\A[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-5][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}\\Z"
    );

    expect(args[1].getName()).toEqual("id2");
    expect(args[1].getType()).toEqual(ArgTag.STRING);
    expect(args[1].getOptions().strLength).toEqual({ min: 36, max: 36 });
    expect(args[1].getOptions().strCharset).toEqual("0123456789abcdefABCDEF-");
    expect(args[1].getOptions().strRegex).toEqual(
      "\\A[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}\\Z"
    );

    expect(args[2].getName()).toEqual("id3");
    expect(args[2].getType()).toEqual(ArgTag.STRING);
    expect(args[2].getOptions().strLength).toEqual({ min: 36, max: 36 });
    expect(args[2].getOptions().strCharset).toEqual("0123456789abcdefABCDEF-");
    expect(args[2].getOptions().strRegex).toEqual(
      "\\A(?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-5][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000)\\Z"
    );

    expect(args[3].getName()).toEqual("id4");
    expect(args[3].getType()).toEqual(ArgTag.STRING);
    expect(args[3].getOptions().strLength).toEqual({ min: 36, max: 36 });
    expect(args[3].getOptions().strCharset).toEqual("0123456789abcdefABCDEF-");
    expect(args[3].getOptions().strRegex).toEqual(
      "\\A(?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-5[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000)\\Z"
    );
  });

  it("hypothesis @given positional arguments", () => {
    const fn = ProgramFactory.fromSource(
      () => `
@given(
    st.integers(2000, 2030),
    st.integers(1, 12)
)
def test_dates(year, month):
    pass
        `,
      "python"
    ).functionsExported["test_dates"];

    const args = fn.getArgDefs();
    expect(args[0].getIntervals()).toEqual([{ min: 2000, max: 2030 }]);
    expect(args[1].getIntervals()).toEqual([{ min: 1, max: 12 }]);
  });

  it("hypothesis @given positional arguments (comments)", () => {
    const pgm = ProgramFactory.fromSource(
      () => `
from hypothesis import given, settings
from hypothesis import strategies as st

@settings(max_examples=500, deadline=None)
@given(
    st.integers(min_value=2, max_value=5),  # number of lines where name appears
    st.text(alphabet=st.characters(whitelist_categories=['Ll']), min_size=1, max_size=8),
)
def test_bug2_used_names_occurrence_order(n_lines, name_base):
    pass
`,
      "python"
    );
    const fn = pgm.functionsExported["test_bug2_used_names_occurrence_order"];
    expect(fn).toBeDefined();
    const args = fn.getArgDefs();
    expect(args.length).toBe(2);
  });

  it("hypothesis @given negative numeric values", () => {
    const fn = ProgramFactory.fromSource(
      () => `
@given(
    integer=st.integers(min_value=-10, max_value=200),
    decimal=st.floats(min_value=-1.5, max_value=2.5)
)
def test_bounds(integer, decimal):
    pass
        `,
      "python"
    ).functionsExported["test_bounds"];

    const args = fn.getArgDefs();
    expect(args[0].getIntervals()).toEqual([{ min: -10, max: 200 }]);
    expect(args[1].getIntervals()).toEqual([{ min: -1.5, max: 2.5 }]);
  });

  it("hypothesis @given constant expressions (powers, bitwise, binary arithmetic)", () => {
    const fn = ProgramFactory.fromSource(
      () => `
@given(
    seconds=st.integers(min_value=2**30, max_value=2**34 - 1),
    nanoseconds=st.integers(min_value=1, max_value=10**9 - 1),
    flags=st.integers(min_value=1 << 4, max_value=(1 << 8) - 1),
    buffer_size=st.integers(min_value=64 * 1024, max_value=128 * 1024)
)
def test_expressions(seconds, nanoseconds, flags, buffer_size):
    pass
        `,
      "python"
    ).functionsExported["test_expressions"];

    const args = fn.getArgDefs();
    expect(args[0].getIntervals()).toEqual([
      { min: 1073741824, max: 17179869183 },
    ]);
    expect(args[1].getIntervals()).toEqual([{ min: 1, max: 999999999 }]);
    expect(args[2].getIntervals()).toEqual([{ min: 16, max: 255 }]);
    expect(args[3].getIntervals()).toEqual([{ min: 65536, max: 131072 }]);
  });

  it("hypothesis @given `lists` nested and fixed_dictionaries", () => {
    const fn = ProgramFactory.fromSource(
      () => `
@given(
    complex_data=st.lists(
        st.lists(
            st.fixed_dictionaries({
                'id': st.integers(min_value=1, max_value=10),
                'tags': st.lists(st.text())
            })
        )
    )
)
def test_nested(complex_data):
    pass
        `,
      "python"
    ).functionsExported["test_nested"];

    const arg = fn.getArgDefs()[0];
    expect(arg.getName()).toEqual("complex_data");
    // Outer list + inner list = 2 dimensions
    expect(arg.getDim()).toEqual(2);
    expect(arg.getType()).toEqual(ArgTag.OBJECT);

    const fields = arg.getChildren();
    expect(fields.map((f) => f.getName())).toEqual(["id", "tags"]);

    const idField = fields.find((f) => f.getName() === "id");
    expect(idField?.getType()).toEqual(ArgTag.NUMBER);
    expect(idField?.getIntervals()).toEqual([{ min: 1, max: 10 }]);

    const tagsField = fields.find((f) => f.getName() === "tags");
    expect(tagsField?.getType()).toEqual(ArgTag.STRING);
    expect(tagsField?.getDim()).toEqual(1); // st.lists(st.text()) nested inside dict
  });

  it("hypothesis @given `lists` uniqueness", () => {
    const fn = ProgramFactory.fromSource(
      () => `
USE_UNIQUE_VALUES = True

@given(
    unique_values=st.lists(st.one_of(st.integers(), st.text()), unique=True),
    duplicate_values=st.lists(st.integers(), unique=False),
    unconstrained_values=st.lists(st.integers()),
    referenced_unique_values=st.lists(st.integers(), unique=USE_UNIQUE_VALUES)
)
def test_lists(unique_values, duplicate_values, unconstrained_values, referenced_unique_values):
    pass
        `,
      "python"
    ).functionsExported["test_lists"];

    expect(fn.getArgDefs().map((arg) => arg.getOptions().dimsUnique)).toEqual([
      true,
      false,
      false,
      true,
    ]);
  });

  it("hypothesis @given `sampled_from`", () => {
    const fn = ProgramFactory.fromSource(
      () => `
@given(
    status=st.sampled_from(["active", "pending", "closed"])
)
def test_sampled(status):
    pass
        `,
      "python"
    ).functionsExported["test_sampled"];

    const arg = fn.getArgDefs()[0];
    expect(arg.getType()).toEqual(ArgTag.UNION);
    expect(arg.getChildren().map((c) => c.getConstantValue())).toEqual([
      "active",
      "pending",
      "closed",
    ]);
    expect(
      arg.getChildren().every((c) => c.getType() === ArgTag.LITERAL)
    ).toBeTrue();
  });

  it("never creates a union with zero members for unresolved `sampled_from` sequences", () => {
    const pgm = ProgramFactory.fromSource(
      () => `
UNKNOWN_SEQ = some_func()
@given(
    status=st.sampled_from(UNKNOWN_SEQ)
)
def test_sampled_unresolved(status):
    pass
        `,
      "python"
    );

    expect(pgm.functionsExported["test_sampled_unresolved"]).toBeUndefined();
    expect(pgm.functionsNotSupported["test_sampled_unresolved"]).toBeDefined();
  });

  it("hypothesis @given `sampled_from` module-level constants", () => {
    const fn = ProgramFactory.fromSource(
      () => `
_KEYWORDS = ["if", "else", "while", "return", "def", "class"]

@settings(max_examples=500, deadline=None)
@given(kw=st.sampled_from(_KEYWORDS))
def test_terminal_priority_keyword_wins(kw):
    print("test")
        `,
      "python"
    ).functionsExported["test_terminal_priority_keyword_wins"];

    const arg = fn.getArgDefs()[0];
    expect(arg.getType()).toEqual(ArgTag.UNION);
    expect(arg.getChildren().map((child) => child.getConstantValue())).toEqual([
      "if",
      "else",
      "while",
      "return",
      "def",
      "class",
    ]);
  });

  it("hypothesis @given `sampled_from` tuples", () => {
    const fn = ProgramFactory.fromSource(
      () => `
@given(st.sampled_from([("input", "disabled")]))
def test_sampled_tuple(elem_attr):
    pass
        `,
      "python"
    ).functionsExported["test_sampled_tuple"];

    const arg = fn.getArgDefs()[0];
    expect(arg.getType()).toEqual(ArgTag.TUPLE);
    expect(arg.getChildren().map((child) => child.getConstantValue())).toEqual([
      "input",
      "disabled",
    ]);
  });

  it("hypothesis @given `sampled_from` dictionaries", () => {
    const fn = ProgramFactory.fromSource(
      () => `
@given(st.sampled_from([{"mode": "disabled", "retry": 0}]))
def test_sampled_dictionary(config):
    pass
        `,
      "python"
    ).functionsExported["test_sampled_dictionary"];

    const arg = fn.getArgDefs()[0];
    expect(arg.getType()).toEqual(ArgTag.OBJECT);
    expect(arg.getChildren().map((child) => child.getName())).toEqual([
      "mode",
      "retry",
    ]);
    expect(arg.getChildren().map((child) => child.getConstantValue())).toEqual([
      "disabled",
      0,
    ]);
  });

  it("hypothesis @given `permutations`", () => {
    const fn = ProgramFactory.fromSource(
      () => `
@given(
    items=st.permutations(["a", "b", "c"])
)
def test_perm(items):
    pass
        `,
      "python"
    ).functionsExported["test_perm"];

    const arg = fn.getArgDefs()[0];
    expect(arg.getDim()).toEqual(1);
    expect(arg.getOptions().dimsUnique).toBeTrue();
    expect(arg.getOptions().dimLength).toEqual([{ min: 3, max: 3 }]);
    expect(arg.getType()).toEqual(ArgTag.UNION);
    expect(arg.getChildren().map((c) => c.getConstantValue())).toEqual([
      "a",
      "b",
      "c",
    ]);
  });

  it("hypothesis @given `permutations` range and constant reference", () => {
    const fn = ProgramFactory.fromSource(
      () => `
RANGE_CONST = range(1, 5)

@given(
    nums=st.permutations(range(3)),
    ref_nums=st.permutations(RANGE_CONST)
)
def test_perm_range(nums, ref_nums):
    pass
        `,
      "python"
    ).functionsExported["test_perm_range"];

    const args = fn.getArgDefs();
    expect(args[0].getDim()).toEqual(1);
    expect(args[0].getOptions().dimsUnique).toBeTrue();
    expect(args[0].getOptions().dimLength).toEqual([{ min: 3, max: 3 }]);
    expect(args[0].getChildren().map((c) => c.getConstantValue())).toEqual([
      0, 1, 2,
    ]);

    expect(args[1].getDim()).toEqual(1);
    expect(args[1].getOptions().dimsUnique).toBeTrue();
    expect(args[1].getOptions().dimLength).toEqual([{ min: 4, max: 4 }]);
    expect(args[1].getChildren().map((c) => c.getConstantValue())).toEqual([
      1, 2, 3, 4,
    ]);
  });

  it("hypothesis @given `permutations` range(2001) generates 2001 unique elements performantly", () => {
    const fn = ProgramFactory.fromSource(
      () => `
@given(
    nums=st.permutations(range(2001))
)
def test_perm_large(nums):
    pass
        `,
      "python"
    ).functionsExported["test_perm_large"];

    const arg = fn.getArgDefs()[0];
    expect(arg.getDim()).toEqual(1);
    expect(arg.getOptions().dimsUnique).toBeTrue();
    expect(arg.getOptions().dimLength).toEqual([{ min: 2001, max: 2001 }]);

    const generated = ArgDefGenerator.gen(arg, seedrandom("range2001"));
    expect(Array.isArray(generated)).toBeTrue();
    if (Array.isArray(generated)) {
      expect(generated.length).toEqual(2001);
      expect(new Set(generated).size).toEqual(2001);
    }
  });

  it("hypothesis @given `fixed_dictionaries` optional keys", () => {
    const fn = ProgramFactory.fromSource(
      () => `
@given(
    payload=st.fixed_dictionaries(
        mapping={'req_id': st.integers()},
        optional={'opt_tag': st.text()}
    )
)
def test_optional_dict(payload):
    pass
        `,
      "python"
    ).functionsExported["test_optional_dict"];

    const arg = fn.getArgDefs()[0];
    expect(arg.getType()).toEqual(ArgTag.OBJECT);
    const fields = arg.getChildren();

    const reqField = fields.find((f) => f.getName() === "req_id");
    const optField = fields.find((f) => f.getName() === "opt_tag");

    expect(reqField?.isOptional()).toBeFalse();
    expect(optField?.isOptional()).toBeTrue();
  });

  it("hypothesis @given `dictionaries` strategy", () => {
    const fn = ProgramFactory.fromSource(
      () => `
@settings(max_examples=500, deadline=None)
@given(
    pairs=st.dictionaries(
        st.integers(min_value=0, max_value=200),
        st.integers(min_value=0, max_value=200),
        min_size=3, max_size=20,
    ),
)
def test_popitem_returns_key_value_pair(pairs):
    pass
      `,
      "python"
    ).functionsExported["test_popitem_returns_key_value_pair"];

    const arg = fn.getArgDefs()[0];
    expect(arg.getName()).toEqual("pairs");
    expect(arg.getType()).toEqual(ArgTag.DICTIONARY);
    const children = arg.getChildren();
    expect(children.length).toEqual(2);

    expect(children[0].getName()).toEqual("keys");
    expect(children[0].getType()).toEqual(ArgTag.NUMBER);
    expect(children[0].getIntervals()).toEqual([{ min: 0, max: 200 }]);

    expect(children[1].getName()).toEqual("values");
    expect(children[1].getType()).toEqual(ArgTag.NUMBER);
    expect(children[1].getIntervals()).toEqual([{ min: 0, max: 200 }]);

    expect(arg.getOptions().dictLength).toEqual({ min: 3, max: 20 });
  });

  it("hypothesis @given unbounded dft st.lists, st.sets, and st.dictionaries", () => {
    const fn = ProgramFactory.fromSource(
      () => `
from hypothesis import strategies as st

@given(
    l_dft=st.lists(st.integers()),
    s_dft=st.sets(st.integers()),
    d_dft=st.dictionaries(st.text(), st.integers())
)
def test_unbounded_collections(l_dft, s_dft, d_dft):
    pass
      `,
      "python"
    ).functionsExported["test_unbounded_collections"];

    const args = fn.getArgDefs();
    expect(args[0].getOptions().dimLength).toEqual([{ min: 0, max: Infinity }]);

    expect(args[1].getType()).toEqual(ArgTag.SET);
    expect(args[1].getOptions().setLength).toEqual({ min: 0, max: Infinity });

    expect(args[2].getType()).toEqual(ArgTag.DICTIONARY);
    expect(args[2].getOptions().dictLength).toEqual({ min: 0, max: Infinity });
  });

  it("hypothesis @given takes precedence over native type annotations", () => {
    const fn = ProgramFactory.fromSource(
      () => `
@given(
    val=st.integers(min_value=50, max_value=60)
)
def test_precedence(val: float):
    pass
        `,
      "python"
    ).functionsExported["test_precedence"];

    const arg = fn.getArgDefs()[0];
    expect(arg.getType()).toEqual(ArgTag.NUMBER);
    expect(arg.getOptions().numInteger).toBeTrue();
    expect(arg.getIntervals()).toEqual([{ min: 50, max: 60 }]);
  });

  it("hypothesis @given follows references to strategy defs", () => {
    const fn = ProgramFactory.fromSource(
      () => `
values_st = st.one_of(
    st.integers(min_value=-1000, max_value=1000),
    st.text(alphabet="abcdef", min_size=1, max_size=10),
)

keys_st = st.text(alphabet="abcdefghij", min_size=1, max_size=5)

@settings(max_examples=200, deadline=None)
@given(
    key=keys_st,
    old_value=values_st,
    new_value=values_st,
)
def test_add_overwrites_boundary_expired_item(key, old_value, new_value):
    pass
      `,
      "python"
    ).functionsExported["test_add_overwrites_boundary_expired_item"];

    const args = fn.getArgDefs();
    expect(args.length).toEqual(3);

    // key=keys_st
    expect(args[0].getName()).toEqual("key");
    expect(args[0].getType()).toEqual(ArgTag.STRING);
    expect(args[0].getOptions().strCharset).toEqual("abcdefghij");
    expect(args[0].getOptions().strLength).toEqual({ min: 1, max: 5 });

    // old_value=values_st
    expect(args[1].getName()).toEqual("old_value");
    expect(args[1].getType()).toEqual(ArgTag.UNION);
    const oldChildren = args[1].getChildren();
    expect(oldChildren.length).toEqual(2);
    expect(oldChildren[0].getType()).toEqual(ArgTag.NUMBER);
    expect(oldChildren[0].getIntervals()).toEqual([{ min: -1000, max: 1000 }]);
    expect(oldChildren[1].getType()).toEqual(ArgTag.STRING);
    expect(oldChildren[1].getOptions().strCharset).toEqual("abcdef");
    expect(oldChildren[1].getOptions().strLength).toEqual({ min: 1, max: 10 });

    // new_value=values_st
    expect(args[2].getName()).toEqual("new_value");
    expect(args[2].getType()).toEqual(ArgTag.UNION);
    const newChildren = args[2].getChildren();
    expect(newChildren.length).toEqual(2);
    expect(newChildren[0].getType()).toEqual(ArgTag.NUMBER);
    expect(newChildren[0].getIntervals()).toEqual([{ min: -1000, max: 1000 }]);
    expect(newChildren[1].getType()).toEqual(ArgTag.STRING);
    expect(newChildren[1].getOptions().strCharset).toEqual("abcdef");
    expect(newChildren[1].getOptions().strLength).toEqual({ min: 1, max: 10 });
  });

  it("hypothesis @given `one_of` accepts list, tuple, splatted, and literal arms", () => {
    const fn = ProgramFactory.fromSource(
      () => `
values_list = [st.integers(), st.text(alphabet="abc", min_size=1)]
values_tuple = (st.booleans(), st.floats(min_value=0.0, max_value=1.0))

@given(
    a=st.one_of([st.integers(min_value=1, max_value=10), st.text()]),
    b=st.one_of((st.booleans(), st.none())),
    c=st.one_of(values_list),
    d=st.one_of(*values_tuple),
    e=st.one_of(st.just(0), st.just(None), st.floats(min_value=0.001)),
    f=st.one_of(st.integers(), None, "literal"),
    single=st.one_of(st.integers(min_value=5, max_value=50)),
)
def test_one_of_variants(a, b, c, d, e, f, single):
    pass
      `,
      "python"
    ).functionsExported["test_one_of_variants"];

    const args = fn.getArgDefs();
    expect(args.length).toEqual(7);

    // a (from list literal)
    expect(args[0].getName()).toEqual("a");
    expect(args[0].getType()).toEqual(ArgTag.UNION);
    expect(args[0].getChildren().length).toEqual(2);
    expect(args[0].getChildren()[0].getType()).toEqual(ArgTag.NUMBER);
    expect(args[0].getChildren()[1].getType()).toEqual(ArgTag.STRING);

    // b (from tuple literal with none)
    expect(args[1].getName()).toEqual("b");
    expect(args[1].getType()).toEqual(ArgTag.UNION);
    expect(args[1].getChildren().length).toEqual(2);
    expect(args[1].getChildren()[0].getType()).toEqual(ArgTag.BOOLEAN);
    expect(args[1].getChildren()[1].getType()).toEqual(ArgTag.LITERAL);

    // c (from referenced list)
    expect(args[2].getName()).toEqual("c");
    expect(args[2].getType()).toEqual(ArgTag.UNION);
    expect(args[2].getChildren().length).toEqual(2);

    // d (from splatted tuple)
    expect(args[3].getName()).toEqual("d");
    expect(args[3].getType()).toEqual(ArgTag.UNION);
    expect(args[3].getChildren().length).toEqual(2);

    // e (from st.just with 0, None, float)
    expect(args[4].getName()).toEqual("e");
    expect(args[4].getType()).toEqual(ArgTag.UNION);
    expect(args[4].getChildren().length).toEqual(3);

    // f (with raw None and string literal)
    expect(args[5].getName()).toEqual("f");
    expect(args[5].getType()).toEqual(ArgTag.UNION);
    expect(args[5].getChildren().length).toEqual(3);

    // single (unwrapped when single arm)
    expect(args[6].getName()).toEqual("single");
    expect(args[6].getType()).toEqual(ArgTag.NUMBER);
    expect(args[6].getIntervals()).toEqual([{ min: 5, max: 50 }]);
  });

  it("hypothesis @given pipe operator | strategy union", () => {
    const fn = ProgramFactory.fromSource(
      () => `
@given(
    val=st.integers(min_value=0, max_value=10) | st.text(alphabet="abc", min_size=1) | st.none(),
)
def test_pipe_union(val):
    pass
      `,
      "python"
    ).functionsExported["test_pipe_union"];

    const arg = fn.getArgDefs()[0];
    expect(arg.getName()).toEqual("val");
    expect(arg.getType()).toEqual(ArgTag.UNION);
    const children = arg.getChildren();
    expect(children.length).toEqual(3);
    expect(children[0].getType()).toEqual(ArgTag.NUMBER);
    expect(children[1].getType()).toEqual(ArgTag.STRING);
    expect(children[2].getType()).toEqual(ArgTag.LITERAL);
  });

  it("hypothesis @given st.frozensets and st.iterables", () => {
    const fn = ProgramFactory.fromSource(
      () => `
@given(
    fs=st.frozensets(st.integers(min_value=1, max_value=10), min_size=1, max_size=5),
    it=st.iterables(st.text(alphabet="abc", min_size=1), min_size=2, max_size=4),
)
def test_frozenset_and_iterables(fs, it):
    pass
      `,
      "python"
    ).functionsExported["test_frozenset_and_iterables"];

    const args = fn.getArgDefs();
    expect(args.length).toEqual(2);

    expect(args[0].getName()).toEqual("fs");
    expect(args[0].getType()).toEqual(ArgTag.SET);
    expect(args[0].getBaseTypeRef()).toEqual("frozenset");

    expect(args[1].getName()).toEqual("it");
    expect(args[1].getType()).toEqual(ArgTag.STRING);
    expect(args[1].getDim()).toEqual(1);
  });

  it("hypothesis @given st.fixed_dictionaries with literal values and None", () => {
    const fn = ProgramFactory.fromSource(
      () => `
@given(
    d=st.fixed_dictionaries(
        {
            "code": 200,
            "status": "ok",
            "active": True,
            "extra": None,
            "count": st.integers(min_value=1, max_value=100),
        },
        optional={
            "tag": "beta",
        }
    )
)
def test_fixed_dict_literals(d):
    pass
      `,
      "python"
    ).functionsExported["test_fixed_dict_literals"];

    const arg = fn.getArgDefs()[0];
    expect(arg.getName()).toEqual("d");
    expect(arg.getType()).toEqual(ArgTag.OBJECT);
    const children = arg.getChildren();
    expect(children.length).toEqual(6);

    const code = children.find((c) => c.getName() === "code");
    expect(code?.getType()).toEqual(ArgTag.LITERAL);
    expect(code?.getIntervals()).toEqual([{ min: 200, max: 200 }]);

    const status = children.find((c) => c.getName() === "status");
    expect(status?.getType()).toEqual(ArgTag.LITERAL);

    const active = children.find((c) => c.getName() === "active");
    expect(active?.getType()).toEqual(ArgTag.LITERAL);

    const extra = children.find((c) => c.getName() === "extra");
    expect(extra?.getType()).toEqual(ArgTag.LITERAL);

    const count = children.find((c) => c.getName() === "count");
    expect(count?.getType()).toEqual(ArgTag.NUMBER);

    const tag = children.find((c) => c.getName() === "tag");
    expect(tag?.isOptional()).toBeTrue();
    expect(tag?.getType()).toEqual(ArgTag.LITERAL);
  });

  it("hypothesis @given st.tuples with literals, None, and splatted strategies", () => {
    const fn = ProgramFactory.fromSource(
      () => `
extra_strats = (st.booleans(), st.text(alphabet="xy", min_size=1))

@given(
    t=st.tuples(
        st.integers(min_value=1, max_value=10),
        None,
        "static_str",
        42,
        *extra_strats
    )
)
def test_tuples_advanced(t):
    pass
      `,
      "python"
    ).functionsExported["test_tuples_advanced"];

    const arg = fn.getArgDefs()[0];
    expect(arg.getName()).toEqual("t");
    expect(arg.getType()).toEqual(ArgTag.TUPLE);
    const children = arg.getChildren();
    expect(children.length).toEqual(6);
    expect(children[0].getType()).toEqual(ArgTag.NUMBER);
    expect(children[1].getType()).toEqual(ArgTag.LITERAL); // None
    expect(children[2].getType()).toEqual(ArgTag.LITERAL); // "static_str"
    expect(children[3].getType()).toEqual(ArgTag.LITERAL); // 42
    expect(children[4].getType()).toEqual(ArgTag.BOOLEAN); // extra_strats[0]
    expect(children[5].getType()).toEqual(ArgTag.STRING); // extra_strats[1]
  });

  it("hypothesis @given st.sampled_from with None and mixed literals", () => {
    const fn = ProgramFactory.fromSource(
      () => `
@given(
    choice=st.sampled_from([1, "a", None, True]),
)
def test_sampled_with_none(choice):
    pass
      `,
      "python"
    ).functionsExported["test_sampled_with_none"];

    const arg = fn.getArgDefs()[0];
    expect(arg.getName()).toEqual("choice");
    expect(arg.getType()).toEqual(ArgTag.UNION);
    const children = arg.getChildren();
    expect(children.length).toEqual(4);
  });

  it("hypothesis @given accepts standard Python types in container strategies", () => {
    const fn = ProgramFactory.fromSource(
      () => `
from hypothesis import given
from hypothesis import strategies as st

@given(
    a=st.lists(int),
    b=st.sets(str),
    c=st.dictionaries(keys=str, values=float),
    d=st.fixed_dictionaries({"x": int, "y": bool}),
    e=st.tuples(int, str, bytes),
)
def test_standard_types_in_strategies(a, b, c, d, e):
    pass
      `,
      "python"
    ).functionsExported["test_standard_types_in_strategies"];

    expect(fn).toBeDefined();
    const args = fn.getArgDefs();
    expect(args.length).toEqual(5);

    expect(args[0].getName()).toEqual("a");
    expect(args[0].getType()).toEqual(ArgTag.NUMBER);
    expect(args[0].getDim()).toEqual(1);
    expect(args[0].getOptions().numInteger).toBeTrue();

    expect(args[1].getName()).toEqual("b");
    expect(args[1].getType()).toEqual(ArgTag.SET);

    expect(args[2].getName()).toEqual("c");
    expect(args[2].getType()).toEqual(ArgTag.DICTIONARY);

    expect(args[3].getName()).toEqual("d");
    expect(args[3].getType()).toEqual(ArgTag.OBJECT);

    expect(args[4].getName()).toEqual("e");
    expect(args[4].getType()).toEqual(ArgTag.TUPLE);
  });

  it("handles unresolvable types gracefully without crashing functionsExported", () => {
    const pgm = ProgramFactory.fromSource(
      () => `
def helper_with_unknown_type(x: UnknownNonExistentClass):
    pass

@given(x=st.integers())
def test_valid(x: int):
    pass
      `,
      "python"
    );

    expect(pgm.functionsExported["test_valid"]).toBeDefined();
    expect(pgm.functionsExported["helper_with_unknown_type"]).toBeUndefined();
    expect(pgm.functionsNotSupported["helper_with_unknown_type"]).toBeDefined();
  });

  it("hypothesis @given `lists` and `sets` uniqueness", () => {
    const fn = ProgramFactory.fromSource(
      () => `
@given(
    initial=st.lists(st.integers(min_value=0, max_value=20), min_size=3, max_size=12, unique=True),
    ops=st.lists(
        st.tuples(
            st.sampled_from(['add', 'discard']),
            st.integers()
        ), 
        min_size=1, max_size=8
    ),
    unique_set=st.sets(st.integers(min_value=1, max_value=5))
)
def test_indexedset_index_invariant_after_discard(initial: list[int], ops: List[Tuple[Literal["add","discard"], int]], unique_set: set[int]):
    pass
`,
      "python"
    ).functionsExported["test_indexedset_index_invariant_after_discard"];

    const argDefs = fn.getArgDefs();
    const initialArg = argDefs.find((a) => a.getName() === "initial");
    const opsArg = argDefs.find((a) => a.getName() === "ops");
    const setArg = argDefs.find((a) => a.getName() === "unique_set");

    expect(initialArg?.getOptions().dimsUnique).toBeTrue();
    expect(opsArg?.getOptions().dimsUnique).toBeFalse();
    expect(setArg?.getOptions().dimsUnique).toBeTrue();
  });

  it("hypothesis @given `lists` handles min_size after max_size regardless of order or inline comments", () => {
    const fn = ProgramFactory.fromSource(
      () => `
@given(
    capacity=st.integers(min_value=2, max_value=4),
    ops1=st.lists(
        st.tuples(
            st.sampled_from(['read','write']),
            st.integers(min_value=0, max_value=10),
            st.just(999)
        ),
        max_size=7, # len(ops) >= capacity
        min_size=5,
    ),
    ops2=st.lists(
        st.tuples(
            st.sampled_from(['read','write']),
            st.integers(min_value=0, max_value=10),
            st.just(999)
        ),
        max_size=7,
        min_size=5,
    ),
    num_pos=st.integers(0, 10)
)
def test_lru_eviction_order_after_reads(capacity: int, ops1: list, ops2: list, num_pos: int):
    pass
`,
      "python"
    ).functionsExported["test_lru_eviction_order_after_reads"];

    const ops1Arg = fn.getArgDefs().find((a) => a.getName() === "ops1");
    const ops2Arg = fn.getArgDefs().find((a) => a.getName() === "ops2");
    const numPosArg = fn.getArgDefs().find((a) => a.getName() === "num_pos");
    expect(ops1Arg?.getOptions().dimLength).toEqual([{ min: 5, max: 7 }]);
    expect(ops2Arg?.getOptions().dimLength).toEqual([{ min: 5, max: 7 }]);
    expect(numPosArg?.getIntervals()).toEqual([{ min: 0, max: 10 }]);
  });

  it("hypothesis @given `tuples` inside `sampled_from", () => {
    const fn = ProgramFactory.fromSource(
      () => `
@given(
    capacity=st.integers(min_value=2, max_value=4),
    ops=st.lists(
        st.sampled_from([
            st.tuples(
                st.just('read'),
                st.integers(min_value=0, max_value=10)
            ),
            st.tuples(
                st.just('write'),
                st.integers(min_value=0, max_value=10),
                st.just(999)
            )
        ]),
        min_size=5,
        max_size=7,
    )
)
def test_lru_eviction_order_after_reads(capacity: int, ops: list):
    pass
`,
      "python"
    ).functionsExported["test_lru_eviction_order_after_reads"];

    const opsArg = fn.getArgDefs().find((a) => a.getName() === "ops");
    expect(opsArg?.getType()).toBe(ArgTag.UNION);
    expect(opsArg?.getDim()).toBe(1);
    expect(opsArg?.getChildren().length).toBe(2);
  });

  it("hypothesis @given `tuples` with inline comments inside `lists`", () => {
    const fns = ProgramFactory.fromSource(
      () => `from hypothesis import given
from hypothesis import strategies as st

@given(
    n=st.integers(min_value=3),
    op_choices=st.lists(
        st.tuples(
            st.booleans(),
            st.integers(), # inline comment
        ),
        min_size=1,
    ),
)
def test_indexedset(n, op_choices):
    pass`,
      "python"
    ).functionsExported;

    expect(fns["test_indexedset"]).toBeDefined();
    const args = fns["test_indexedset"].getArgDefs();
    expect(args.length).toEqual(2);
    expect(args[0].getName()).toEqual("n");
    expect(args[0].getType()).toEqual(ArgTag.NUMBER);
    expect(args[1].getName()).toEqual("op_choices");
    expect(args[1].getDim()).toEqual(1);
    expect(args[1].getType()).toEqual(ArgTag.TUPLE);
    expect(args[1].getChildren().length).toEqual(2);
    expect(args[1].getChildren()[0].getType()).toEqual(ArgTag.BOOLEAN);
    expect(args[1].getChildren()[1].getType()).toEqual(ArgTag.NUMBER);
  });

  it("isVoid===true for functions lacking return statements", () => {
    const fns = ProgramFactory.fromSource(
      () => `
def no_return():
    x = 1
    y = 2
`,
      "python"
    ).functionsExported;

    expect(fns["no_return"].isVoid()).toBeTrue();
  });

  it("isVoid===true for functions with empty return statements", () => {
    const fns = ProgramFactory.fromSource(
      () => `
def bare_return():
    return
`,
      "python"
    ).functionsExported;

    expect(fns["bare_return"].isVoid()).toBeTrue();
  });

  it("isVoid===true for functions with only `return None`", () => {
    const fns = ProgramFactory.fromSource(
      () => `
def return_none():
    return None
`,
      "python"
    ).functionsExported;

    expect(fns["return_none"].isVoid()).toBeTrue();
  });

  it("isVoid===true for functions where all branches return no value", () => {
    const fns = ProgramFactory.fromSource(
      () => `
def multi_none_returns(cond: bool):
    if cond:
        return None
    else:
        return
`,
      "python"
    ).functionsExported;

    expect(fns["multi_none_returns"].isVoid()).toBeTrue();
  });

  it("isVoid===false for functions with return <value>", () => {
    const fns = ProgramFactory.fromSource(
      () => `
def returns_value():
    return 42
`,
      "python"
    ).functionsExported;

    expect(fns["returns_value"].isVoid()).toBeFalse();
  });

  it("isVoid===true for lambdas returning None", () => {
    const fns = ProgramFactory.fromSource(
      () => `x=5
lam_none = lambda: None
lam_val = lambda: x+1
`,
      "python"
    ).functionsExported;

    expect(fns["lam_none"].isVoid()).toBeTrue();
    expect(fns["lam_val"].isVoid()).toBeFalse();
  });

  it("unrolls *args: tuple[...] variadic parameters", () => {
    const fns = ProgramFactory.fromSource(
      () => `from typing import Tuple
def transformer_lowercase(*args: tuple[str, int]):
    pass

def transformer_capitalized(*args: Tuple[str, float]):
    pass

def transformer_empty(*args: tuple[()]):
    pass`,
      "python"
    ).functionsExported;

    const lowerArgs = fns["transformer_lowercase"].getArgDefs();
    expect(
      lowerArgs.map((a) => [a.getName(), PythonProgram.getTypeAnnotation(a)])
    ).toEqual([
      ["args_0", "str"],
      ["args_1", "int"],
    ]);

    const capArgs = fns["transformer_capitalized"].getArgDefs();
    expect(
      capArgs.map((a) => [a.getName(), PythonProgram.getTypeAnnotation(a)])
    ).toEqual([
      ["args_0", "str"],
      ["args_1", "float"],
    ]);

    const emptyArgs = fns["transformer_empty"].getArgDefs();
    expect(emptyArgs.length).toEqual(0);
  });

  it("unrolls *args: MyTupleAliased variadic parameters", () => {
    const fns = ProgramFactory.fromSource(
      () => `type MyTuple = tuple[str, int]

def greeting_transformer(*args: MyTuple):
    pass`,
      "python"
    ).functionsExported;

    const args = fns["greeting_transformer"].getArgDefs();
    expect(
      args.map((a) => [a.getName(), PythonProgram.getTypeAnnotation(a)])
    ).toEqual([
      ["args_0", "str"],
      ["args_1", "int"],
    ]);
  });

  it("non-root child programs lazily resolve supported functions and categorize unsupported ones without throwing", () => {
    const tmpDir = fs.mkdtempSync(
      path.join(fs.realpathSync(os.tmpdir()), "nanofuzz-py-lazy-func-test-")
    );
    try {
      const rootPy = path.join(tmpDir, "root_app.py");
      const childPy = path.join(tmpDir, "child_lib.py");

      fs.writeFileSync(
        childPy,
        `from typing import IO

def valid_helper(n: int) -> int:
    return n * 2

def stream_helper(file: IO[str]) -> str:
    return file.read()
`
      );

      fs.writeFileSync(
        rootPy,
        `import child_lib

def main_target(x: int) -> int:
    return child_lib.valid_helper(x)
`
      );

      const rootProg = ProgramFactory.fromFile(rootPy);
      const childProg = ProgramFactory.fromFile(
        childPy,
        undefined,
        undefined,
        rootProg.root
      );

      expect(childProg.isRoot()).toBeFalse();
      expect(childProg.functions["valid_helper"]).toBeDefined();
      expect(
        childProg.functions["valid_helper"].getArgDefs()[0].getName()
      ).toBe("n");
      expect(childProg.functions["stream_helper"]).toBeUndefined();
      expect(childProg.functionsNotSupported["stream_helper"]).toBeDefined();
      expect(childProg.functionsNotSupported["stream_helper"].argument).toBe(
        "file"
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("extracts @put decorator with single and multiple targets", () => {
    const pgm = ProgramFactory.fromSource(
      () => `
from nanofuzz_runtime import put

@put(TreeValue, DerivationTree)
def fuzz_multi_targets(x: int):
    pass

@put("parse_string")
def fuzz_string_target(s: str):
    pass

def regular_fn(x: int):
    """
    Docstring with @put(serialize, deserialize)
    """
    pass
`,
      "python"
    );

    const fns = pgm.functionsExported;
    expect(fns["fuzz_multi_targets"]).toBeDefined();
    expect(fns["fuzz_multi_targets"].getPutTargets()).toEqual([
      "TreeValue",
      "DerivationTree",
    ]);

    expect(fns["fuzz_string_target"]).toBeDefined();
    expect(fns["fuzz_string_target"].getPutTargets()).toEqual(["parse_string"]);

    expect(fns["regular_fn"]).toBeDefined();
    expect(fns["regular_fn"].getPutTargets()).toEqual([
      "serialize",
      "deserialize",
    ]);
  });

  it("resolvePutTargets resolves imported targets from external files", () => {
    const tmpDir = fs.mkdtempSync(
      path.join(fs.realpathSync(os.tmpdir()), "nanofuzz-py-put-resolve-test-")
    );
    try {
      const putFile = path.join(tmpDir, "my_put.py");
      const harnessFile = path.join(tmpDir, "harness.py");

      fs.writeFileSync(
        putFile,
        `def parse_input(data: str) -> int:
    return len(data)
`
      );

      fs.writeFileSync(
        harnessFile,
        `from my_put import parse_input
from nanofuzz_runtime import put

@put(parse_input)
def fuzz_harness(data: str):
    assert parse_input(data) >= 0
`
      );

      const prog = ProgramFactory.fromFile(harnessFile);
      const fn = prog.functionsExported["fuzz_harness"];
      expect(fn).toBeDefined();
      expect(fn.getPutTargets()).toEqual(["parse_input"]);

      const resolved = prog.resolvePutTargets(fn.getPutTargets());
      expect(resolved.length).toBe(1);
      expect(resolved[0].filePath).toBe(putFile);
      expect(resolved[0].targetName).toBe("parse_input");
      expect(resolved[0].src).toContain("def parse_input");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
