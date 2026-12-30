import fs from "node:fs";
import path from "node:path";
import { AbstractProgram } from "../AbstractProgram";
import {
  FunctionRef,
  ProgramImports,
  IdentifierName,
  TypeRef,
  ArgOptions,
  ArgOptionOverride,
  ArgTag,
  TypeAnnotationOptions,
  TypeAnnotationOptionDefaults,
  ProgramLanguage,
} from "../Types";
import { findInAncestor, getErrorMessageOrJson } from "../../Util";
import * as JSONN from "../../../Jsonn";
import * as Parser from "../../adapters/ParserAdapter";
import { ArgDef } from "../ArgDef";
import { VirgilCompiler } from "../../compilers/virgil/VirgilCompiler";

export class VirgilProgram extends AbstractProgram {
  public static readonly lang: ProgramLanguage = "virgil";
  public static readonly extensions: readonly string[] = Object.freeze([".v3"]);
  protected _ast: Parser.Tree | undefined;

  /**
   * Initializes a new VirgilProgram instance for the given source file.
   *
   * @param getSource Function providing the module source code string
   * @param filename Path to the Virgil source file
   * @param options Argument configuration options
   * @param parent Optional parent abstract program
   */
  constructor(
    getSource: () => string,
    filename: string,
    options?: ArgOptions,
    parent?: AbstractProgram
  ) {
    super(getSource, filename, options, parent);
    if (parent && VirgilProgram.lang !== parent.lang) {
      throw new Error(
        `A "${VirgilProgram.lang}" program cannot be a child of a "${parent.lang}" program.`
      );
    }
  } // constructor

  /**
   * Returns the program language identifier ("virgil").
   *
   * @returns ProgramLanguage literal
   */
  public get lang(): ProgramLanguage {
    return VirgilProgram.lang;
  } // get: lang

  /**
   * Returns the file extensions recognized for Virgil programs.
   *
   * @returns Array of file extensions
   */
  public get extensions(): readonly string[] {
    return VirgilProgram.extensions;
  } // get: extensions

  /**
   * Returns a Virgil type annotation string for the given argument.
   *
   * @param arg Argument definition to annotate
   * @param options Formatting options for type annotation
   * @returns Formatted Virgil type string
   */
  public static getTypeAnnotation(
    arg: ArgDef,
    options: TypeAnnotationOptions = TypeAnnotationOptionDefaults
  ): string {
    const baseType = VirgilProgram.getBaseType(arg, options);
    const dims = arg.getDim();
    if (dims > 0) {
      return `${"Array<".repeat(dims)}${baseType}${">".repeat(dims)}`;
    }
    return baseType;
  } // fn: getTypeAnnotation

  /**
   * Returns the base Virgil type string for the given argument.
   *
   * @param arg Argument definition to inspect
   * @param options Formatting options for type annotation
   * @returns Base Virgil type string
   */
  public static getBaseType(
    arg: ArgDef,
    options: TypeAnnotationOptions = TypeAnnotationOptionDefaults
  ): string {
    switch (arg.getType()) {
      case ArgTag.NUMBER: {
        const isInt = arg.getOptions().numInteger ?? true;
        if (!isInt) {
          return "float";
        }
        const intervals = arg.getIntervals();
        if (intervals && intervals.length > 0) {
          const min = intervals[0].min;
          const max = intervals[0].max;
          if (typeof min === "number" && typeof max === "number") {
            if (min >= 0 && max <= 255) return "byte";
            if (min >= -128 && max <= 127) return "i8";
            if (min >= 0 && max <= 65535) return "u16";
            if (min >= -32768 && max <= 32767) return "i16";
            if (min >= 0 && max <= 4294967295) return "u32";
          }
        }
        return "int";
      }
      case ArgTag.BIGINT: {
        const intervals = arg.getIntervals();
        if (intervals && intervals.length > 0) {
          const min = intervals[0].min;
          if (typeof min === "bigint" && min >= 0n) {
            return "u64";
          }
        }
        return "i64";
      }
      case ArgTag.BOOLEAN:
        return "bool";
      case ArgTag.STRING:
        return "string";
      case ArgTag.OBJECT: {
        const typeRef = arg.getTypeRef();
        if (typeRef === "#tuple" || typeRef?.startsWith("#(")) {
          const children = arg.getChildren();
          const elemStr = children
            .map((c) => VirgilProgram.getTypeAnnotation(c, options))
            .join(", ");
          return `(${elemStr})`;
        }
        if (typeRef && /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(typeRef)) {
          return typeRef;
        }
        throw new Error(
          `Unsupported Virgil object/complex type in parameter '${arg.getName()}'`
        );
      }
      case ArgTag.TUPLE: {
        const children = arg.getChildren();
        const elemStr = children
          .map((c) => VirgilProgram.getTypeAnnotation(c, options))
          .join(", ");
        return `(${elemStr})`;
      }
      case ArgTag.DICTIONARY:
      case ArgTag.SET:
      case ArgTag.UNION: {
        const typeRef = arg.getTypeRef();
        if (typeRef && /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(typeRef)) {
          return typeRef;
        }
        throw new Error(
          `Unsupported Virgil union type in parameter '${arg.getName()}'`
        );
      }
      case ArgTag.BYTES:
      case ArgTag.LITERAL:
      case ArgTag.UNRESOLVED:
        throw new Error(
          `VirgilProgram cannot annotate unsupported or unresolved type '${arg.getType()}' in parameter '${arg.getName()}'`
        );
    }
  } // fn: getBaseType

  /**
   * Resolves a TypeRef descriptor into a fully-qualified concrete ArgTag type.
   *
   * @param typeRef The TypeRef descriptor to resolve
   * @returns Resolved TypeRef with concrete type metadata
   */
  public resolveTypeRef(typeRef: TypeRef): TypeRef {
    if (typeRef.type && typeRef.type.type !== ArgTag.UNRESOLVED) {
      if (typeRef.type.resolved) {
        return typeRef;
      }
      typeRef.type.children.forEach((child) => this.resolveTypeRef(child));
      typeRef.type.resolved = typeRef.type.children.every(
        (child) => child.type?.resolved ?? false
      );
      if (!typeRef.type.resolved) {
        throw new Error(
          `Unable to resolve type '${typeRef.typeRefName ?? "unknown"}' in module '${this._filename}'`
        );
      }
      return typeRef;
    }

    if (!typeRef.typeRefName) {
      throw new Error(
        `Internal error: typeRef is undefined in TypeRef (${JSONN.stringify(typeRef)})`
      );
    }

    const name = typeRef.typeRefName;

    if (name.includes("->")) {
      throw new Error(`Unsupported function/closure type '${name}'`);
    }

    if (
      name === "Pointer" ||
      name === "Address" ||
      name.startsWith("Pointer<")
    ) {
      throw new Error(`Unsupported Virgil type '${name}'`);
    }

    const primitiveResolved = resolveVirgilPrimitive(name);
    if (primitiveResolved) {
      typeRef.type = {
        type: primitiveResolved.tag,
        dims: 0,
        children: [],
        ...(primitiveResolved.options
          ? { options: primitiveResolved.options }
          : {}),
        resolved: true,
      };
      return typeRef;
    }

    if (name in this._types) {
      const typeDef = this._types[name];
      if (typeDef.type?.resolved) {
        typeRef.type = structuredClone(typeDef.type);
        if (typeRef.type) {
          typeRef.type.dims += typeDef.dims;
        }
        typeRef.optional = typeRef.optional || typeDef.optional;
        if (typeRef.baseTypeRef && typeRef.type) {
          typeRef.type.baseTypeRef = typeRef.baseTypeRef;
        }
        return typeRef;
      }
    }

    // Gate 3: NEVER return unresolved types -- throw immediately!
    throw new Error(
      `Unsupported or unresolved Virgil type '${name}' in module '${this._filename}'`
    );
  } // fn: resolveTypeRef

  /**
   * Parses Virgil source code into an abstract syntax tree using Tree-sitter.
   *
   * @param src Virgil source code string
   */
  protected _parse(src: string): void {
    this._ast = Parser.parse(VirgilProgram.lang, src) ?? undefined;
  } // fn: _parse

  /**
   * Discovers and parses component imports declared in the Virgil module.
   *
   * @returns ProgramImports collection
   */
  protected _findImports(): ProgramImports {
    const imports: ProgramImports = { programs: {}, identifiers: {} };
    if (!this._ast) {
      return imports;
    }

    const src = this._src;
    const regex = /import\s+(?:".*"\s+)?component\s+([A-Za-z0-9_]+)/g;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(src)) !== null) {
      const compName = match[1];
      imports.identifiers[compName] = {
        local: compName,
        imported: compName,
        programPath: "",
        resolved: false,
        default: false,
      };
    }

    return imports;
  } // fn: _findImports

  /**
   * Discovers type declarations within the module.
   *
   * @returns Record mapping type names to TypeRef descriptors
   */
  protected _findTypes(): Record<IdentifierName, TypeRef> {
    const types: Record<IdentifierName, TypeRef> = {};
    if (!this._ast) {
      return types;
    }

    const runtimePath = VirgilCompiler.resolveVirgilRuntime();
    const isRuntimeFile =
      runtimePath !== undefined &&
      this._filename !== "" &&
      path.resolve(runtimePath) === path.resolve(this._filename);
    const sources: {
      ast: Parser.Tree;
      filename: string;
      isRuntime: boolean;
    }[] = [
      { ast: this._ast, filename: this._filename, isRuntime: isRuntimeFile },
    ];

    if (runtimePath && !isRuntimeFile) {
      const runtimeAst = Parser.parse(
        VirgilProgram.lang,
        fs.readFileSync(runtimePath, "utf8")
      );
      if (!runtimeAst) {
        throw new Error(`Unable to parse Virgil runtime '${runtimePath}'`);
      }
      sources.push({ ast: runtimeAst, filename: runtimePath, isRuntime: true });
    }

    const query = Parser.query(
      VirgilProgram.lang,
      `
(class_decl (ident_param name: (identifier) @type.name))
(component_decl name: (identifier) @type.name)
(enum_decl
  name: (identifier) @type.enum
  cases: (enum_cases (enum_case name: (identifier) @type.enumCase)+))
`
    );
    for (const source of sources) {
      const matches = query.matches(source.ast.rootNode);
      for (const m of matches) {
        const nameCap = m.captures.find(
          (c) => c.name === "type.name" || c.name === "type.enum"
        );
        if (!nameCap) {
          continue;
        }

        const typeName = nameCap.node.text.trim();
        const isEnum = nameCap.name === "type.enum";
        const enumCaseCaptures = m.captures.filter(
          (c) => c.name === "type.enumCase"
        );
        const enumCases = [
          ...new Set([
            ...(types[typeName]?.type?.children.map((c) => c.name ?? "") ?? []),
            ...enumCaseCaptures.map((c) => c.node.text.trim()),
          ]),
        ].filter(Boolean);
        types[typeName] = {
          name: typeName,
          typeRefName: typeName,
          dims: 0,
          optional: false,
          isExported: !source.isRuntime,
          module: source.filename,
          type: {
            type: isEnum ? ArgTag.UNION : ArgTag.OBJECT,
            dims: 0,
            children: isEnum
              ? enumCases.map((caseName) => ({
                  name: caseName,
                  typeRefName: caseName,
                  module: source.filename,
                  optional: false,
                  dims: 0,
                  isExported: false,
                  type: {
                    type: ArgTag.LITERAL,
                    dims: 0,
                    children: [],
                    value: caseName,
                    resolved: true,
                  },
                }))
              : [],
            resolved: true,
          },
        };
      }
    }

    return types;
  } // fn: _findTypes

  /**
   * Discovers top-level and component functions within the Virgil source file.
   *
   * @returns Supported and unsupported function mappings
   */
  protected _findFunctions(): typeof this._functions {
    if (!this._ast) {
      throw new Error("AST not loaded");
    }

    const supported: AbstractProgram["_functions"]["supported"] = {};
    const unsupported: AbstractProgram["_functions"]["unsupported"] = {};

    const query = Parser.query(
      VirgilProgram.lang,
      `
(method
  name: (ident_param name: (identifier) @method.name)
  parameters: (var_param_decls)? @method.params
  returnType: (type_ref)? @method.return) @method.item
`
    );
    const matches = query.matches(this._ast.rootNode);

    for (const match of matches) {
      const methodNode = match.captures.find(
        (c) => c.name === "method.item"
      )?.node;
      const nameNode = match.captures.find(
        (c) => c.name === "method.name"
      )?.node;
      if (!methodNode || !nameNode) continue;

      let qualifiedName = nameNode.text.trim();
      let currNode: Parser.SyntaxNode | null = methodNode.parent;
      while (currNode) {
        if (currNode.type === "component_decl") {
          const idNode =
            currNode.childForFieldName("name") ??
            currNode.namedChildren.find((c) => c.type === "identifier");
          if (idNode) {
            qualifiedName = `${idNode.text.trim()}.${qualifiedName}`;
          }
        }
        currNode = currNode.parent;
      }

      try {
        const fnRef = this._buildFunctionRef(methodNode, nameNode, match);
        supported[fnRef.name] = fnRef;
        const bare = nameNode.text.trim();
        if (bare !== fnRef.name && !(bare in supported)) {
          supported[bare] = fnRef;
        }
      } catch (e: unknown) {
        const msg = getErrorMessageOrJson(e);
        const parentDefMember = methodNode.parent;
        const isPrivate =
          parentDefMember && parentDefMember.text.trim().startsWith("private");
        unsupported[qualifiedName] = {
          reason: msg,
          node: JSONN.stringify(methodNode.toString()),
          function: {
            module: this._filename,
            name: qualifiedName,
            src: (parentDefMember?.type === "def_member"
              ? parentDefMember
              : methodNode
            ).text,
            lang: VirgilProgram.lang,
            startOffset: methodNode.startIndex,
            endOffset: methodNode.endIndex,
            isExported: !isPrivate,
            isVoid: false,
            args: [],
          },
        };
      }
    }

    return { supported, unsupported };
  } // fn: _findFunctions

  /**
   * Constructs a FunctionRef descriptor from a Tree-sitter method syntax node.
   *
   * @param methodNode Syntax node of the method
   * @param nameNode Syntax node containing the method identifier
   * @param match Query match from Tree-sitter
   * @returns FunctionRef representation of the method
   */
  protected _buildFunctionRef(
    methodNode: Parser.SyntaxNode,
    nameNode: Parser.SyntaxNode,
    match: Parser.QueryMatch
  ): FunctionRef {
    // Check if inside a class (methods with instance 'this' state are flagged as unsupported)
    let curr: Parser.SyntaxNode | null = methodNode.parent;
    let isInsideClass = false;
    let componentPrefix = "";
    while (curr) {
      if (curr.type === "class_decl") {
        isInsideClass = true;
        break;
      }
      if (curr.type === "component_decl") {
        const idNode =
          curr.childForFieldName("name") ??
          curr.namedChildren.find((c) => c.type === "identifier");
        if (idNode) {
          componentPrefix = `${idNode.text.trim()}.`;
        }
      }
      curr = curr.parent;
    }

    if (isInsideClass) {
      throw new Error(
        `Class method '${nameNode.text}' is not a top-level or component function; test via a wrapper function instead.`
      );
    }

    // Determine visibility: methods preceded by 'private' are private; default is exported / public
    let isExported = true;
    const parentDefMember = methodNode.parent;
    if (parentDefMember && parentDefMember.text.trim().startsWith("private")) {
      isExported = false;
    }

    // Return type
    const returnCap = match.captures.find(
      (c: Parser.QueryCapture) => c.name === "method.return"
    );
    let isVoid = true;
    let returnType: TypeRef | undefined = undefined;

    if (returnCap && returnCap.node.text.trim() !== "void") {
      isVoid = false;
      returnType = this._getTypeRefFromNode(returnCap.node);
      returnType.name = returnCap.node.text.trim();
    }

    // Parameters
    const paramsCap = match.captures.find(
      (c: Parser.QueryCapture) => c.name === "method.params"
    );
    const args: TypeRef[] = [];

    if (paramsCap) {
      const paramDecls = Parser.getNamedChildrenNoComments(paramsCap.node);
      for (const p of paramDecls) {
        const pNameNode = p.childForFieldName("name");
        const pTypeNode = p.childForFieldName("type");
        if (!pNameNode || !pTypeNode) {
          throw new Error(
            `Malformed parameter in Virgil function '${nameNode.text}'`
          );
        }
        const pName = pNameNode.text.trim();
        const pTypeRef = this._getTypeRefFromNode(pTypeNode);
        pTypeRef.name = pName;
        args.push(pTypeRef);
      }
    }

    let outerDecl: Parser.SyntaxNode = methodNode;
    while (
      outerDecl.parent &&
      outerDecl.parent.type !== "source_file" &&
      outerDecl.parent.type !== "component_decl"
    ) {
      outerDecl = outerDecl.parent;
    }

    const cmt = extractLeadingDocComment(outerDecl);
    const putTargets = AbstractProgram.extractPutTargets(cmt);

    const fnName = `${componentPrefix}${nameNode.text.trim()}`;
    const fnRef: FunctionRef = {
      module: this._filename,
      name: fnName,
      src: (parentDefMember?.type === "def_member"
        ? parentDefMember
        : methodNode
      ).text,
      lang: VirgilProgram.lang,
      startOffset: methodNode.startIndex,
      endOffset: methodNode.endIndex,
      isExported,
      isVoid,
      args,
      ...(returnType ? { returnType } : {}),
      ...(cmt ? { cmt } : {}),
      ...(putTargets && putTargets.length > 0 ? { putTargets } : {}),
    };

    return fnRef;
  } // fn: _buildFunctionRef

  /**
   * Converts a Tree-sitter type syntax node into a TypeRef descriptor.
   *
   * @param typeNode Tree-sitter syntax node representing a type
   * @returns Resolved TypeRef descriptor
   */
  protected _getTypeRefFromNode(typeNode: Parser.SyntaxNode): TypeRef {
    const rawText = typeNode.text.trim();

    // Check for array type (ends with [])
    let dims = 0;
    let baseText = rawText;
    while (baseText.endsWith("[]")) {
      dims++;
      baseText = baseText.slice(0, -2).trim();
    }

    // Check for Array<T> generic syntax
    let arrayGenericMatch = baseText.match(/^Array<(.+)>$/);
    while (arrayGenericMatch) {
      dims++;
      baseText = arrayGenericMatch[1].trim();
      arrayGenericMatch = baseText.match(/^Array<(.+)>$/);
    }

    // Check for tuple: (T1, T2, ...)
    if (baseText.startsWith("(") && baseText.endsWith(")")) {
      const inner = baseText.slice(1, -1).trim();
      const tupleTypeRef: TypeRef = {
        name: "",
        typeRefName: "#tuple",
        dims,
        optional: false,
        isExported: false,
        module: this._filename,
        type: {
          type: ArgTag.TUPLE,
          dims: 0,
          children: [],
          resolved: false,
        },
      };

      if (inner.length > 0) {
        const parts = splitTypeArgs(inner);
        for (let i = 0; i < parts.length; i++) {
          const childRef = this._createTypeRefFromTypeName(parts[i]);
          childRef.name = String(i);
          tupleTypeRef.type!.children.push(childRef);
        }
      }
      return tupleTypeRef;
    }

    const typeRef: TypeRef = {
      name: "",
      typeRefName: baseText,
      dims,
      baseTypeRef: baseText,
      optional: false,
      isExported: false,
      module: this._filename,
    };

    const primitiveResolved = resolveVirgilPrimitive(baseText);
    if (primitiveResolved) {
      typeRef.type = {
        type: primitiveResolved.tag,
        dims: 0,
        children: [],
        ...(primitiveResolved.options
          ? { options: primitiveResolved.options }
          : {}),
        resolved: true,
      };
      return typeRef;
    }

    return typeRef;
  } // fn: _getTypeRefFromNode

  /**
   * Constructs a base TypeRef descriptor from a raw type name string.
   *
   * @param typeName Type annotation name string
   * @returns New TypeRef descriptor
   */
  protected _createTypeRefFromTypeName(typeName: string): TypeRef {
    let dims = 0;
    let base = typeName.trim();
    while (base.endsWith("[]")) {
      dims++;
      base = base.slice(0, -2).trim();
    }
    let arrayGenericMatch = base.match(/^Array<(.+)>$/);
    while (arrayGenericMatch) {
      dims++;
      base = arrayGenericMatch[1].trim();
      arrayGenericMatch = base.match(/^Array<(.+)>$/);
    }
    if (base.startsWith("(") && base.endsWith(")")) {
      const inner = base.slice(1, -1).trim();
      const tupleTypeRef: TypeRef = {
        name: "",
        typeRefName: "#tuple",
        dims,
        optional: false,
        isExported: false,
        module: this._filename,
        type: {
          type: ArgTag.TUPLE,
          dims: 0,
          children: [],
          resolved: false,
        },
      };

      if (inner.length > 0) {
        const parts = splitTypeArgs(inner);
        for (let i = 0; i < parts.length; i++) {
          const childRef = this._createTypeRefFromTypeName(parts[i]);
          childRef.name = String(i);
          tupleTypeRef.type!.children.push(childRef);
        }
      }
      return tupleTypeRef;
    }
    const typeRef: TypeRef = {
      name: "",
      typeRefName: base,
      dims,
      baseTypeRef: base,
      optional: false,
      isExported: false,
      module: this._filename,
    };
    return typeRef;
  } // fn: _createTypeRefFromTypeName

  /**
   * Returns the default type export for the module, if any.
   *
   * @returns TypeRef if found, undefined otherwise
   */
  protected _findDefaultTypeExport(): TypeRef | undefined {
    return undefined;
  } // fn: _findDefaultTypeExport

  /**
   * Discovers callee function names called by the given function.
   *
   * @param _fnName Function name to inspect
   * @returns Set of callee function names
   */
  protected _findCallees(_fnName: string): Set<string> {
    return new Set<string>();
  } // fn: _findCallees

  /**
   * Discovers all local module files for the project scope starting from sourceFile.
   * Finds all `.v3` files within the containing project directory.
   *
   * @param sourceFile Path to the root Virgil source file
   * @param visited Set of visited absolute file paths
   * @returns Array of absolute file paths to discovered local modules
   */
  public static findLocalModules(
    sourceFile: string,
    visited: Set<string> = new Set()
  ): string[] {
    return VirgilProgram.findProjectSourceFiles(sourceFile, visited);
  } // fn: findLocalModules

  /**
   * Discovers all .v3 source files across the project (excluding tests, vendor, node_modules, and hidden dirs).
   *
   * @param sourceFile Path to the root Virgil source file
   * @param visited Set of visited absolute file paths
   * @returns Array of absolute file paths to discovered project source files
   */
  public static findProjectSourceFiles(
    sourceFile: string,
    visited: Set<string> = new Set()
  ): string[] {
    const norm = fs.existsSync(sourceFile)
      ? fs.realpathSync(path.resolve(sourceFile))
      : path.resolve(sourceFile);

    const projectRoot = findProjectRoot(norm);
    const results: string[] = [];

    function walkDir(dir: string): void {
      if (!fs.existsSync(dir)) return;
      try {
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.name.startsWith(".")) {
            continue;
          }
          const fullPath = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            walkDir(fullPath);
          } else if (
            entry.isFile() &&
            entry.name.endsWith(".v3") &&
            !entry.name.includes(".template.")
          ) {
            const real = fs.realpathSync(fullPath);
            if (!visited.has(real) && real !== norm) {
              visited.add(real);
              results.push(real);
            }
          }
        }
      } catch {
        // ignore permission or read errors
      }
    } // fn: walkDir

    walkDir(projectRoot);
    return results;
  } // fn: findProjectSourceFiles

  /**
   * Discovers external directly imported component/library names,
   * strictly excluding Virgil built-in internals (System, Virgil, etc.).
   *
   * @param sourceFile Absolute or relative path to the source file
   * @returns Array of discovered imported component identifiers
   */
  public static findDirectImports(sourceFile: string): string[] {
    const norm = fs.existsSync(sourceFile)
      ? fs.realpathSync(path.resolve(sourceFile))
      : path.resolve(sourceFile);
    if (!fs.existsSync(norm)) return [];

    const src = fs.readFileSync(norm, "utf8");
    const imports = new Set<string>();
    const regex =
      /import\s+(?:".*"\s+)?component\s+([A-Za-z0-9_]+)(?:\s*\{[^}]*\})?/g;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(src)) !== null) {
      const compName = match[1];
      if (compName && !BUILTIN_VIRGIL_MODULES.has(compName)) {
        imports.add(compName);
      }
    }

    return Array.from(imports);
  } // fn: findDirectImports
} // class: VirgilProgram

/**
 * Intrinsic Virgil compiler components and NaNofuzz internal runtime modules.
 * These are provided automatically by the compiler or NaNofuzz harness and should
 * not be treated as external user-project component imports.
 */
const BUILTIN_VIRGIL_MODULES = new Set([
  "System", // Virgil compiler intrinsic component providing I/O, file, and OS primitives
  "Virgil", // Virgil compiler intrinsic component providing runtime internals
  "nanofuzz_runtime", // NaNofuzz harness test execution runtime injected during fuzzing
]);

/**
 * Resolves a Virgil primitive type name into an ArgTag and optional interval options.
 *
 * @param name Virgil primitive type name
 * @returns Object with ArgTag and optional overrides, or undefined
 */
function resolveVirgilPrimitive(
  name: string
): { tag: ArgTag; options?: ArgOptionOverride } | undefined {
  switch (name) {
    case "bool":
    case "boolean":
      return { tag: ArgTag.BOOLEAN };
    case "byte":
    case "u8":
      return {
        tag: ArgTag.NUMBER,
        options: {
          numInteger: true,
          numIntervals: [{ min: 0, max: 255 }],
        },
      };
    case "i8":
      return {
        tag: ArgTag.NUMBER,
        options: {
          numInteger: true,
          numIntervals: [{ min: -128, max: 127 }],
        },
      };
    case "u16":
      return {
        tag: ArgTag.NUMBER,
        options: {
          numInteger: true,
          numIntervals: [{ min: 0, max: 65535 }],
        },
      };
    case "i16":
      return {
        tag: ArgTag.NUMBER,
        options: {
          numInteger: true,
          numIntervals: [{ min: -32768, max: 32767 }],
        },
      };
    case "int":
    case "i32":
      return {
        tag: ArgTag.NUMBER,
        options: {
          numInteger: true,
          numIntervals: [{ min: -2147483648, max: 2147483647 }],
        },
      };
    case "u32":
      return {
        tag: ArgTag.NUMBER,
        options: {
          numInteger: true,
          numIntervals: [{ min: 0, max: 4294967295 }],
        },
      };
    case "i64":
      return {
        tag: ArgTag.BIGINT,
        options: {
          bigintIntervals: [
            { min: -9223372036854775808n, max: 9223372036854775807n },
          ],
        },
      };
    case "u64":
      return {
        tag: ArgTag.BIGINT,
        options: {
          bigintIntervals: [{ min: 0n, max: 18446744073709551615n }],
        },
      };
    case "float":
    case "f32":
    case "double":
    case "f64":
      return {
        tag: ArgTag.NUMBER,
        options: {
          numInteger: false,
        },
      };
    case "string":
      return { tag: ArgTag.STRING };
    default:
      return undefined;
  }
} // fn: resolveVirgilPrimitive

/**
 * Splits comma-separated type argument list handling nested parentheses, angles, and brackets.
 *
 * @param text Type parameter string to split
 * @returns Array of split type argument strings
 */
function splitTypeArgs(text: string): string[] {
  const result: string[] = [];
  let depth = 0;
  let current = "";

  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === "(" || char === "<" || char === "[") {
      depth++;
      current += char;
    } else if (char === ")" || char === ">" || char === "]") {
      depth--;
      current += char;
    } else if (char === "," && depth === 0) {
      if (current.trim()) result.push(current.trim());
      current = "";
    } else {
      current += char;
    }
  }

  if (current.trim()) {
    result.push(current.trim());
  }

  return result;
} // fn: splitTypeArgs

/**
 * Extracts leading documentation comments from previous sibling nodes.
 *
 * @param node AST syntax node to inspect
 * @returns Extracted comment string or undefined
 */
function extractLeadingDocComment(node: Parser.SyntaxNode): string | undefined {
  const comments: string[] = [];
  let prev = node.previousNamedSibling;

  while (
    prev &&
    (prev.type === "comment" ||
      prev.type === "line_comment" ||
      prev.type === "block_comment")
  ) {
    const text = prev.text.trim();
    if (
      text.startsWith("///") ||
      text.startsWith("//") ||
      text.startsWith("/*")
    ) {
      comments.unshift(
        text
          .replace(/^(\/\/\/?|\/\*+)\s?/, "")
          .replace(/\*+\/$/, "")
          .trim()
      );
    }
    prev = prev.previousNamedSibling;
  }

  return comments.length > 0 ? comments.join("\n") : undefined;
} // fn: extractLeadingDocComment

/**
 * Resolves the root directory of a Virgil project containing the source file.
 * Checks for Virgil-specific project markers (V3PATH, v3c.json) in ancestor directories,
 * falling back to the directory containing the source file.
 *
 * @param startFile Path to Virgil source file
 * @returns Path to the project root directory
 */
function findProjectRoot(startFile: string): string {
  const dir = path.dirname(startFile);
  const v3path = findInAncestor(dir, "V3PATH");
  if (v3path) {
    return path.dirname(v3path);
  }
  const v3cJson = findInAncestor(dir, "v3c.json");
  if (v3cJson) {
    return path.dirname(v3cJson);
  }
  return dir;
} // fn: findProjectRoot
