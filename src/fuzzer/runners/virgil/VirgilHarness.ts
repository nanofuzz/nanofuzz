import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import * as ChildProcess from "node:child_process";
import { CoverageHitsMap } from "../Types";
import {
  VirgilCompiler,
  parseVirgilCompilerOutput,
} from "../../compilers/virgil/VirgilCompiler";
import { VirgilCompilerError } from "../../compilers/virgil/Types";
import { VirgilProgram } from "../../analysis/virgil/VirgilProgram";
import * as ProgramFactory from "../../analysis/ProgramFactory";
import { CompanionManager } from "../../analysis/CompanionManager";
import { FuzzEnv } from "../../Types";
import { ArgTag, TypeRef } from "../../analysis/Types";
import * as Parser from "../../adapters/ParserAdapter";
import * as Config from "../../../Config";
import { findInAncestor } from "../../Util";
import { parseCoverageScope } from "../../measures/Util";
import { CoverageScopeConfig } from "../../measures/Types";

/**
 * Derives the Virgil type annotation string from a TypeRef.
 */
function getTypeRefAnnotation(ref: TypeRef): string {
  let base = ref.baseTypeRef ?? ref.typeRefName ?? "void";
  if (ref.typeRefName === "#tuple" && ref.type?.children) {
    const inner = ref.type.children.map(getTypeRefAnnotation).join(", ");
    base = `(${inner})`;
  } else if (ref.name && ref.name.startsWith("(") && ref.name.endsWith(")")) {
    base = ref.name;
  }
  const dims = ref.dims;
  if (dims > 0) {
    return `${"Array<".repeat(dims)}${base}${">".repeat(dims)}`;
  }
  return base;
} // fn: getTypeRefAnnotation

const _instrumentCache = new Map<
  string,
  {
    instrumentedSrc: string;
    staticCov: CoverageHitsMap[string];
    branchArms: Array<[number, number]>;
  }
>();

/**
 * Builds and returns the compiled Virgil harness executable for testing a target function.
 *
 * @param targetFile Absolute path to target Virgil source file
 * @param fnName Target function identifier to test
 * @param env Fuzzing environment configuration
 * @param tmpDir Optional directory for temporary artifacts
 * @returns Built harness binary path, directory, and coverage mappings
 */
export function buildVirgilHarness(
  targetFile: string,
  fnName: string,
  env?: FuzzEnv,
  tmpDir?: string
): {
  binaryPath: string;
  harnessDir: string;
  staticCov: CoverageHitsMap[string];
  staticCovMap: CoverageHitsMap;
  compileError?: VirgilCompilerError;
} {
  const normTarget = fs.existsSync(targetFile)
    ? fs.realpathSync(path.resolve(targetFile))
    : path.resolve(targetFile);
  if (!fs.existsSync(normTarget)) {
    throw new Error(`Target file does not exist: ${normTarget}`);
  }

  const baseTmp =
    tmpDir ?? path.join(fs.realpathSync(os.tmpdir()), "nanofuzz", "virgil");
  fs.mkdirSync(baseTmp, { recursive: true });

  const coverageScopeRaw = Config.get<unknown>(
    "nanofuzz.fuzzer.coverageScope",
    "project static"
  );
  let scopeConfig: CoverageScopeConfig = {
    target: "project",
    collectStaticCoverage: true,
  };
  try {
    scopeConfig = parseCoverageScope(coverageScopeRaw);
  } catch {
    // default scope
  }

  const targetSrc = fs.readFileSync(normTarget, "utf8");
  const targetCov = instrumentVirgilSource(targetSrc, normTarget, 0);

  const staticCovMap: CoverageHitsMap = {
    [normTarget.replace(/\\/g, "/")]: targetCov.staticCov,
  };

  const localModules: string[] = [];
  const externalFiles: string[] = [];

  // Check for explicit coverage whitelist override via NANOFUZZ_COVERAGE_INCLUDE_FILES
  const includeEnv = process.env.NANOFUZZ_COVERAGE_INCLUDE_FILES;
  let hasExplicitIncludes = false;
  if (includeEnv) {
    try {
      const rawIncludes: string[] = JSON.parse(includeEnv);
      const projectRoot = path.dirname(normTarget);
      for (const inc of rawIncludes) {
        const resolvedInc = path.isAbsolute(inc)
          ? path.resolve(inc)
          : path.resolve(projectRoot, inc);
        if (fs.existsSync(resolvedInc)) {
          const realInc = fs.realpathSync(resolvedInc);
          if (realInc !== normTarget && !localModules.includes(realInc)) {
            localModules.push(realInc);
          }
        }
      }
      hasExplicitIncludes = true;
    } catch (e: unknown) {
      throw new Error(
        `Failed to parse NANOFUZZ_COVERAGE_INCLUDE_FILES environment variable: ${
          e instanceof Error ? e.message : String(e)
        }`,
        { cause: e }
      );
    }
  }

  if (!hasExplicitIncludes) {
    if (scopeConfig.target.includes("project")) {
      const discovered = VirgilProgram.findLocalModules(normTarget);
      for (const d of discovered) {
        if (d !== normTarget && !localModules.includes(d)) {
          localModules.push(d);
        }
      }
    }

    if (scopeConfig.target.includes("directimports")) {
      const directImports = VirgilProgram.findDirectImports(normTarget);
      for (const imp of directImports) {
        const candidates = [
          path.join(path.dirname(normTarget), `${imp}.v3`),
          path.join(path.dirname(normTarget), "vendor", imp, `${imp}.v3`),
          path.join(path.dirname(normTarget), "deps", imp, `${imp}.v3`),
          path.join(path.dirname(path.dirname(normTarget)), imp, `${imp}.v3`),
          path.join(
            path.dirname(path.dirname(normTarget)),
            imp,
            "src",
            `${imp}.v3`
          ),
        ];
        for (const cand of candidates) {
          if (fs.existsSync(cand)) {
            const realCand = fs.realpathSync(cand);
            if (
              !externalFiles.includes(realCand) &&
              !localModules.includes(realCand) &&
              realCand !== normTarget
            ) {
              externalFiles.push(realCand);
            }
            break;
          }
        }
      }
    }
  }

  const allTrackedFiles = [normTarget, ...localModules, ...externalFiles];

  // Build composite digest of content/mtime across all tracked dependency files
  const fileDigests = allTrackedFiles
    .sort()
    .map((f) => {
      try {
        const stat = fs.statSync(f);
        return `${f}:${stat.mtimeMs}:${stat.size}`;
      } catch {
        return `${f}:missing`;
      }
    })
    .join(";");

  const templateSrc = getHarnessTemplate();

  const cacheKey = crypto
    .createHash("sha256")
    .update(
      `${normTarget}:${fnName}:${allTrackedFiles.sort().join(",")}:${scopeConfig.target}:${templateSrc}:${targetSrc}:${fileDigests}`
    )
    .digest("hex");

  const harnessDir = path.join(baseTmp, `harness-${cacheKey.slice(0, 16)}`);
  fs.mkdirSync(harnessDir, { recursive: true });
  const binaryName =
    process.platform === "win32" ? "VirgilRunnerHost.exe" : "VirgilRunnerHost";
  const binaryPath = path.join(harnessDir, binaryName);

  const runtimeV3Src = resolveVirgilRuntime();
  if (!runtimeV3Src) {
    throw new Error(
      `Cannot find nanofuzz_runtime.v3: expected at build/runtime/virgil/nanofuzz_runtime.v3`
    );
  }
  const runtimeDest = path.join(harnessDir, "nanofuzz_runtime.v3");
  fs.copyFileSync(runtimeV3Src, runtimeDest);

  const isMsgpackTarget = path.basename(normTarget) === "msgpack.v3";
  const msgpackV3Src = resolveVirgilMsgpack();
  const msgpackDest = path.join(harnessDir, "msgpack.v3");
  if (msgpackV3Src && fs.existsSync(msgpackV3Src) && !isMsgpackTarget) {
    fs.copyFileSync(msgpackV3Src, msgpackDest);
  }

  // Write instrumented target file with NanofuzzTargetShim component for cross-file access
  const prog = ProgramFactory.fromFile(normTarget, "virgil");
  const targetFnRef =
    prog.functions[fnName]?.getRef() ??
    prog.functionsNotSupported[fnName]?.function ??
    env?.function?.getRef();
  const rawArgs = targetFnRef?.args ?? [];
  const typedParams = rawArgs
    .map((a, i) => `p_${i}: ${getTypeRefAnnotation(a)}`)
    .join(", ");
  const shimCallArgs = rawArgs.map((_, i) => `p_${i}`).join(", ");
  const isVoid = targetFnRef?.isVoid ?? false;
  const retType = targetFnRef?.returnType
    ? getTypeRefAnnotation(targetFnRef.returnType)
    : "void";
  const validators = env?.validators ?? [];

  let shimSrc = `\n\ncomponent NanofuzzTargetShim {\n`;
  if (isVoid) {
    shimSrc += `    def invoke(${typedParams}) {\n        ${fnName}(${shimCallArgs});\n    }\n`;
  } else {
    shimSrc += `    def invoke(${typedParams}) -> ${retType} {\n        return ${fnName}(${shimCallArgs});\n    }\n`;
  }
  for (let vi = 0; vi < validators.length; vi++) {
    const v = validators[vi];
    const validatorReturnType = v.returnType
      ? getTypeRefAnnotation(v.returnType)
      : "void";
    if (validatorReturnType !== "ValidatorResult") {
      throw new Error(
        `Virgil property validator '${v.name}' must return ValidatorResult`
      );
    }
    shimSrc += `    def invoke_val_${vi}(r: FuzzTestResult) -> ValidatorResult {\n        return ${v.name}(r);\n    }\n`;
  }
  shimSrc += `}\n`;

  const instTargetFile = path.join(harnessDir, path.basename(normTarget));
  fs.writeFileSync(instTargetFile, targetCov.instrumentedSrc + shimSrc);

  // Write instrumented local module files
  const instLocalFiles: string[] = [];
  for (let i = 0; i < localModules.length; i++) {
    const locFile = localModules[i];
    const locSrc = fs.readFileSync(locFile, "utf8");
    const locCov = instrumentVirgilSource(locSrc, locFile, i + 1);
    staticCovMap[locFile.replace(/\\/g, "/")] = locCov.staticCov;
    const destLoc = path.join(harnessDir, `loc_${i}_${path.basename(locFile)}`);
    fs.writeFileSync(destLoc, locCov.instrumentedSrc);
    instLocalFiles.push(destLoc);
  }

  // Write instrumented external dependency files
  const instExtFiles: string[] = [];
  for (let j = 0; j < externalFiles.length; j++) {
    const extFile = externalFiles[j];
    const extSrc = fs.readFileSync(extFile, "utf8");
    const fileId = 1 + localModules.length + j;
    const extCov = instrumentVirgilSource(extSrc, extFile, fileId);
    staticCovMap[extFile.replace(/\\/g, "/")] = extCov.staticCov;
    const destExt = path.join(harnessDir, `ext_${j}_${path.basename(extFile)}`);
    fs.writeFileSync(destExt, extCov.instrumentedSrc);
    instExtFiles.push(destExt);
  }

  // Generate harness host runner
  const harnessSrc = generateVirgilHarnessHost(
    fnName,
    targetCov.branchArms,
    env,
    staticCovMap,
    allTrackedFiles,
    normTarget
  );
  const harnessFile = path.join(harnessDir, "harness_host.v3");
  fs.writeFileSync(harnessFile, harnessSrc);

  let compileError: VirgilCompilerError | undefined;
  const v3c = VirgilCompiler.resolveV3c();
  if (v3c && !fs.existsSync(binaryPath)) {
    const randomLibSrc = VirgilCompiler.resolveVirgilLibFile("util/Random.v3");
    const filesToCompile = [
      runtimeDest,
      ...(randomLibSrc && fs.existsSync(randomLibSrc) ? [randomLibSrc] : []),
      ...(fs.existsSync(msgpackDest) && !isMsgpackTarget ? [msgpackDest] : []),
      instTargetFile,
      ...instLocalFiles,
      ...instExtFiles,
      harnessFile,
    ];
    const args = [`-output=${harnessDir}`, ...filesToCompile];
    const res = ChildProcess.spawnSync(v3c, args, {
      cwd: harnessDir,
      encoding: "utf8",
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    });
    if (res.status !== 0) {
      const errorDetails = parseVirgilCompilerOutput(
        res.stdout ?? "",
        res.stderr ?? "",
        harnessFile,
        `${v3c} ${args.join(" ")}`
      );
      compileError = new VirgilCompilerError(
        errorDetails.output?.[0] ?? "Virgil harness compilation failed",
        errorDetails
      );
    }
  }

  return {
    binaryPath,
    harnessDir,
    staticCov: targetCov.staticCov,
    staticCovMap,
    compileError,
  };
} // fn: buildVirgilHarness

/**
 * Instruments a Virgil source code string to record statement, function, and branch coverage.
 *
 * @param src Raw Virgil source code string to instrument
 * @param targetFile File path identifier associated with this source
 * @param fileId Numeric identifier distinguishing this file in coverage bitmap
 * @returns Object containing instrumented code, static coverage, and branch arms
 */
export function instrumentVirgilSource(
  src: string,
  targetFile: string,
  fileId: number = 0
): {
  instrumentedSrc: string;
  staticCov: CoverageHitsMap[string];
  branchArms: Array<[number, number]>;
} {
  const cacheKey = crypto
    .createHash("sha256")
    .update(`${targetFile}:${fileId}:${src}`)
    .digest("hex");

  if (_instrumentCache.has(cacheKey)) {
    const cached = _instrumentCache.get(cacheKey)!;
    return {
      instrumentedSrc: cached.instrumentedSrc,
      staticCov: structuredClone(cached.staticCov),
      branchArms: [...cached.branchArms],
    };
  }

  const tree = Parser.parse("virgil", src);
  if (!tree) {
    throw new Error(`Failed to parse Virgil source: ${targetFile}`);
  }

  const statementMap: CoverageHitsMap[string]["statementMap"] = {};
  const fnMap: CoverageHitsMap[string]["fnMap"] = {};
  const branchMap: CoverageHitsMap[string]["branchMap"] = {};
  const s: CoverageHitsMap[string]["s"] = {};
  const f: CoverageHitsMap[string]["f"] = {};
  const b: CoverageHitsMap[string]["b"] = {};
  const branchArms: Array<[number, number]> = [];

  const insertions: Array<{ pos: number; text: string; priority?: number }> =
    [];

  let sIdx = 0;
  let fIdx = 0;
  let bIdx = 0;

  // Function Coverage
  const fnQuery = Parser.query(
    "virgil",
    `
(method
  name: (ident_param name: (identifier) @method.name)
  body: (method_body (block_stmt) @method.block)) @method.item
`
  );
  const fnMatches = fnQuery.matches(tree.rootNode);

  for (const match of fnMatches) {
    const nameNode = match.captures.find((c) => c.name === "method.name")?.node;
    const blockNode = match.captures.find(
      (c) => c.name === "method.block"
    )?.node;
    if (!nameNode || !blockNode) continue;

    const currentFIdx = String(fIdx++);
    const fnName = nameNode.text.trim();
    fnMap[currentFIdx] = {
      name: fnName,
      decl: {
        start: {
          line: nameNode.startPosition.row + 1,
          column: nameNode.startPosition.column,
        },
        end: {
          line: nameNode.endPosition.row + 1,
          column: nameNode.endPosition.column,
        },
      },
      loc: {
        start: {
          line: blockNode.startPosition.row + 1,
          column: blockNode.startPosition.column,
        },
        end: {
          line: blockNode.endPosition.row + 1,
          column: blockNode.endPosition.column,
        },
      },
      line: nameNode.startPosition.row + 1,
    };
    f[currentFIdx] = 0;

    // Insert probe immediately after the opening '{'
    insertions.push({
      pos: blockNode.startIndex + 1,
      text: ` NanofuzzCoverage.hit_fn(${fileId}, ${currentFIdx}); `,
    });
  }

  // Statement Coverage
  const stmtQuery = Parser.query(
    "virgil",
    `
[
  (return_stmt) @stmt.item
  (expr_stmt) @stmt.item
  (var_stmt) @stmt.item
]
`
  );
  const stmtMatches = stmtQuery.matches(tree.rootNode);

  for (const match of stmtMatches) {
    const itemNode = match.captures.find((c) => c.name === "stmt.item")?.node;
    if (!itemNode) continue;

    const currentSIdx = String(sIdx++);
    statementMap[currentSIdx] = {
      start: {
        line: itemNode.startPosition.row + 1,
        column: itemNode.startPosition.column,
      },
      end: {
        line: itemNode.endPosition.row + 1,
        column: itemNode.endPosition.column,
      },
    };
    s[currentSIdx] = 0;

    insertions.push({
      pos: itemNode.startIndex,
      text: `NanofuzzCoverage.hit_stmt(${fileId}, ${currentSIdx}); `,
    });
  }

  // Branch Coverage (if / else)
  const ifQuery = Parser.query(
    "virgil",
    `
(if_stmt) @if.item
`
  );
  const ifMatches = ifQuery.matches(tree.rootNode);

  for (const match of ifMatches) {
    const itemNode = match.captures.find((c) => c.name === "if.item")?.node;
    if (!itemNode) continue;

    const namedChildren = itemNode.namedChildren;
    if (namedChildren.length < 2) continue;

    const thenNode = namedChildren[1];
    const elseNode = namedChildren.length > 2 ? namedChildren[2] : undefined;

    const currentBIdx = String(bIdx++);
    branchArms.push([Number(currentBIdx), 2]);

    const locations = [
      {
        start: {
          line: thenNode.startPosition.row + 1,
          column: thenNode.startPosition.column,
        },
        end: {
          line: thenNode.endPosition.row + 1,
          column: thenNode.endPosition.column,
        },
      },
      elseNode
        ? {
            start: {
              line: elseNode.startPosition.row + 1,
              column: elseNode.startPosition.column,
            },
            end: {
              line: elseNode.endPosition.row + 1,
              column: elseNode.endPosition.column,
            },
          }
        : {
            start: {
              line: itemNode.endPosition.row + 1,
              column: itemNode.endPosition.column,
            },
            end: {
              line: itemNode.endPosition.row + 1,
              column: itemNode.endPosition.column,
            },
          },
    ];

    branchMap[currentBIdx] = {
      loc: {
        start: {
          line: itemNode.startPosition.row + 1,
          column: itemNode.startPosition.column,
        },
        end: {
          line: itemNode.endPosition.row + 1,
          column: itemNode.endPosition.column,
        },
      },
      type: "if",
      locations,
      line: itemNode.startPosition.row + 1,
    };
    b[currentBIdx] = [0, 0];

    // Consequent branch probe
    if (thenNode.type === "block_stmt") {
      insertions.push({
        pos: thenNode.startIndex + 1,
        text: ` NanofuzzCoverage.hit_branch(${fileId}, ${currentBIdx}, 0); `,
        priority: 10,
      });
    } else {
      insertions.push({
        pos: thenNode.startIndex,
        text: `{ NanofuzzCoverage.hit_branch(${fileId}, ${currentBIdx}, 0); `,
        priority: 20, // before hit_stmt
      });
      if (elseNode) {
        insertions.push({
          pos: thenNode.endIndex,
          text: ` }`,
          priority: 0,
        });
      } else {
        insertions.push({
          pos: thenNode.endIndex,
          text: ` } else { NanofuzzCoverage.hit_branch(${fileId}, ${currentBIdx}, 1); }`,
          priority: 0,
        });
      }
    }

    // Alternative branch probe
    if (elseNode) {
      if (elseNode.type === "block_stmt") {
        insertions.push({
          pos: elseNode.startIndex + 1,
          text: ` NanofuzzCoverage.hit_branch(${fileId}, ${currentBIdx}, 1); `,
          priority: 10,
        });
      } else {
        insertions.push({
          pos: elseNode.startIndex,
          text: `{ NanofuzzCoverage.hit_branch(${fileId}, ${currentBIdx}, 1); `,
          priority: 20,
        });
        insertions.push({
          pos: elseNode.endIndex,
          text: ` }`,
          priority: 0,
        });
      }
    } else if (thenNode.type === "block_stmt") {
      // Synthetic else branch for bypass when thenNode was a block_stmt
      insertions.push({
        pos: thenNode.endIndex,
        text: ` else { NanofuzzCoverage.hit_branch(${fileId}, ${currentBIdx}, 1); }`,
        priority: 0,
      });
    }
  }

  // Sort insertions from end to start to preserve character offsets.
  // When positions tie, sort by priority descending (higher priority inserted later -> appears earlier).
  insertions.sort((a, bPos) => {
    if (bPos.pos !== a.pos) return bPos.pos - a.pos;
    return (a.priority ?? 0) - (bPos.priority ?? 0);
  });

  let instrumentedSrc = src;
  for (const ins of insertions) {
    instrumentedSrc =
      instrumentedSrc.slice(0, ins.pos) +
      ins.text +
      instrumentedSrc.slice(ins.pos);
  }

  const staticCov: CoverageHitsMap[string] = {
    path: targetFile,
    statementMap,
    fnMap,
    branchMap,
    s,
    f,
    b,
  };

  const res = {
    instrumentedSrc,
    staticCov,
    branchArms,
  };
  _instrumentCache.set(cacheKey, res);

  return {
    instrumentedSrc,
    staticCov: structuredClone(staticCov),
    branchArms: [...branchArms],
  };
} // fn: instrumentVirgilSource

/**
 * Resolves the nanofuzz_runtime.v3 source file from built extension or development source paths.
 *
 * @returns Path to the nanofuzz_runtime.v3 file, or undefined if not found
 */
function resolveVirgilRuntime(): string | undefined {
  return VirgilCompiler.resolveVirgilRuntime();
} // fn: resolveVirgilRuntime

/**
 * Resolves the msgpack.v3 source file from built extension or development source paths.
 *
 * @returns Path to the msgpack.v3 file, or undefined if not found
 */
function resolveVirgilMsgpack(): string | undefined {
  const currModuleDir = path.dirname(
    path.resolve(module.filename ?? __dirname)
  );
  const candidates: string[] = [
    path.join(__dirname, "msgpack", "msgpack.v3"),
    path.join(currModuleDir, "msgpack", "msgpack.v3"),
  ];

  const pkgRoot = findInAncestor(currModuleDir, "package.json");
  if (pkgRoot) {
    const rootDir = path.dirname(pkgRoot);
    candidates.push(
      path.join(rootDir, "build", "extension", "msgpack", "msgpack.v3")
    );
  }

  candidates.push(path.resolve("./build/extension/msgpack/msgpack.v3"));

  for (const c of candidates) {
    if (fs.existsSync(c)) {
      return path.resolve(c);
    }
  }

  return undefined;
} // fn: resolveVirgilMsgpack

/**
 * Resolves and returns the harness runner template source code string.
 *
 * @returns String content of the VirgilRunnerHost template
 */
function getHarnessTemplate(): string {
  const currModuleDir = path.dirname(
    path.resolve(module.filename ?? __dirname)
  );
  const candidates: string[] = [
    path.join(__dirname, "VirgilRunnerHost.template.v3"),
    path.resolve(currModuleDir, "VirgilRunnerHost.template.v3"),
  ];

  const projectRoot = findInAncestor(currModuleDir, "package.json");
  if (projectRoot) {
    const rootDir = path.dirname(projectRoot);
    candidates.push(
      path.join(rootDir, "build", "extension", "VirgilRunnerHost.template.v3")
    );
  }

  candidates.push(
    path.resolve("./build/extension/VirgilRunnerHost.template.v3")
  );

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return fs.readFileSync(candidate, "utf8");
    }
  }

  throw new Error("Could not find VirgilRunnerHost.template.v3 template file");
} // fn: getHarnessTemplate

interface VirgilTypeCodec {
  defaultValue: string;
  decodeFn: string;
  encodeFn: string;
  readExpr: (idxOrVal: number | string) => string;
  wrapExpr: (valExpr: string) => string;
}

function sanitizeVirgilTypeName(t: string): string {
  return t
    .replace(/\s+/g, "")
    .replace(/^Array<(.+)>$/, "Array_$1")
    .replace(/^\((.+)\)$/, "Tuple_$1")
    .replace(/[<()]/g, "_")
    .replace(/[>)]/g, "")
    .replace(/,/g, "_")
    .replace(/[^a-zA-Z0-9_]/g, "_");
} // fn: sanitizeVirgilTypeName

function splitVirgilTypeArgs(text: string): string[] {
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
} // fn: splitVirgilTypeArgs

/**
 * Resolves codec configuration for a Virgil type annotation string.
 *
 * @param typeAnnot Virgil type annotation
 * @param helpers Optional Map collecting helper method definitions
 * @returns VirgilTypeCodec with reader and wrapper expressions
 */
function getVirgilTypeCodec(
  typeAnnot: string,
  helpers: Map<string, string> = new Map(),
  enumCasesByType: Map<string, string[]> = new Map()
): VirgilTypeCodec {
  let norm = typeAnnot.trim();
  while (norm.startsWith("(") && norm.endsWith(")")) {
    const inner = norm.slice(1, -1).trim();
    if (inner.includes(",")) {
      break;
    }
    norm = inner;
  }

  const enumCases = enumCasesByType.get(norm);
  if (enumCases?.length) {
    const suffix = sanitizeVirgilTypeName(norm);
    const decodeFn = `decode_${suffix}`;
    const encodeFn = `encode_${suffix}`;
    if (!helpers.has(decodeFn)) {
      const decodeCases = enumCases
        .map(
          (caseName) =>
            `        if (str_eq(caseName, "${caseName}")) return ${norm}.${caseName};`
        )
        .join("\n");
      helpers.set(
        decodeFn,
        `    def ${decodeFn}(m: Msgpck) -> ${norm} {\n` +
          `        if (m == null || m.isNil()) return ${norm}.${enumCases[0]};\n` +
          `        var caseName = m.asString();\n` +
          `${decodeCases}\n` +
          `        System.error("InvalidEnumValue", caseName);\n` +
          `        return ${norm}.${enumCases[0]};\n` +
          `    }`
      );
    }
    if (!helpers.has(encodeFn)) {
      const encodeCases = enumCases
        .slice(0, -1)
        .map(
          (caseName) =>
            `        if (value == ${norm}.${caseName}) return MsgpckString.new("${caseName}");`
        )
        .join("\n");
      helpers.set(
        encodeFn,
        `    def ${encodeFn}(value: ${norm}) -> Msgpck {\n` +
          `${encodeCases}${encodeCases ? "\n" : ""}` +
          `        return MsgpckString.new("${enumCases[enumCases.length - 1]}");\n` +
          `    }`
      );
    }
    return {
      defaultValue: `${norm}.${enumCases[0]}`,
      decodeFn,
      encodeFn,
      readExpr: (a) =>
        typeof a === "number"
          ? `${decodeFn}(if (argsList.length > ${a}, argsList[${a}], MsgpckNil.new()))`
          : `${decodeFn}(${a})`,
      wrapExpr: (v) => `${encodeFn}(${v})`,
    };
  }

  if (
    norm === "int" ||
    norm === "i32" ||
    norm === "u16" ||
    norm === "i16" ||
    norm === "u32"
  ) {
    return {
      defaultValue: "0",
      decodeFn: "decodeInt",
      encodeFn: "encodeInt",
      readExpr: (a) =>
        typeof a === "number"
          ? `decodeInt(if (argsList.length > ${a}, argsList[${a}], MsgpckNil.new()))`
          : `decodeInt(${a})`,
      wrapExpr: (v) => `encodeInt(${v})`,
    };
  }
  if (norm === "byte" || norm === "u8" || norm === "i8") {
    return {
      defaultValue: "byte.view(0)",
      decodeFn: "decodeByte",
      encodeFn: "encodeByte",
      readExpr: (a) =>
        typeof a === "number"
          ? `decodeByte(if (argsList.length > ${a}, argsList[${a}], MsgpckNil.new()))`
          : `decodeByte(${a})`,
      wrapExpr: (v) => `encodeByte(${v})`,
    };
  }
  if (norm === "long" || norm === "i64" || norm === "u64") {
    return {
      defaultValue: "0L",
      decodeFn: "decodeLong",
      encodeFn: "encodeLong",
      readExpr: (a) =>
        typeof a === "number"
          ? `decodeLong(if (argsList.length > ${a}, argsList[${a}], MsgpckNil.new()))`
          : `decodeLong(${a})`,
      wrapExpr: (v) => `encodeLong(${v})`,
    };
  }
  if (norm === "float" || norm === "f32") {
    return {
      defaultValue: "0.0f",
      decodeFn: "decodeFloat",
      encodeFn: "encodeFloat",
      readExpr: (a) =>
        typeof a === "number"
          ? `decodeFloat(if (argsList.length > ${a}, argsList[${a}], MsgpckNil.new()))`
          : `decodeFloat(${a})`,
      wrapExpr: (v) => `encodeFloat(${v})`,
    };
  }
  if (norm === "double" || norm === "f64") {
    return {
      defaultValue: "0.0",
      decodeFn: "decodeDouble",
      encodeFn: "encodeDouble",
      readExpr: (a) =>
        typeof a === "number"
          ? `decodeDouble(if (argsList.length > ${a}, argsList[${a}], MsgpckNil.new()))`
          : `decodeDouble(${a})`,
      wrapExpr: (v) => `encodeDouble(${v})`,
    };
  }
  if (norm === "bool") {
    return {
      defaultValue: "false",
      decodeFn: "decodeBool",
      encodeFn: "encodeBool",
      readExpr: (a) =>
        typeof a === "number"
          ? `decodeBool(if (argsList.length > ${a}, argsList[${a}], MsgpckNil.new()))`
          : `decodeBool(${a})`,
      wrapExpr: (v) => `encodeBool(${v})`,
    };
  }
  if (norm === "string") {
    return {
      defaultValue: '""',
      decodeFn: "decodeString",
      encodeFn: "encodeString",
      readExpr: (a) =>
        typeof a === "number"
          ? `decodeString(if (argsList.length > ${a}, argsList[${a}], MsgpckNil.new()))`
          : `decodeString(${a})`,
      wrapExpr: (v) => `encodeString(${v})`,
    };
  }
  if (norm === "Array<byte>" || norm === "Array<u8>") {
    return {
      defaultValue: "Array<byte>.new(0)",
      decodeFn: "decodeBytes",
      encodeFn: "encodeBytes",
      readExpr: (a) =>
        typeof a === "number"
          ? `decodeBytes(if (argsList.length > ${a}, argsList[${a}], MsgpckNil.new()))`
          : `decodeBytes(${a})`,
      wrapExpr: (v) => `encodeBytes(${v})`,
    };
  }
  if (norm === "Msgpck") {
    return {
      defaultValue: "MsgpckNil.new()",
      decodeFn: "id",
      encodeFn: "id",
      readExpr: (a) =>
        typeof a === "number"
          ? `if (argsList.length > ${a}, argsList[${a}], MsgpckNil.new())`
          : `${a}`,
      wrapExpr: (v) => v,
    };
  }

  // Tuple Types: (T1, T2, ...)
  if (norm.startsWith("(") && norm.endsWith(")")) {
    const inner = norm.slice(1, -1).trim();
    const parts = splitVirgilTypeArgs(inner);
    if (parts.length > 1) {
      const suffix = sanitizeVirgilTypeName(norm);
      const childCodecs = parts.map((p) =>
        getVirgilTypeCodec(p, helpers, enumCasesByType)
      );
      const defVal = `(${childCodecs.map((c) => c.defaultValue).join(", ")})`;
      const decodeFn = `decode_${suffix}`;
      const encodeFn = `encode_${suffix}`;

      if (!helpers.has(decodeFn)) {
        const readDef =
          `    def ${decodeFn}(m: Msgpck) -> ${norm} {\n` +
          `        if (m == null || m.isNil()) return ${defVal};\n` +
          `        var l = m.asList();\n` +
          `        return (${childCodecs.map((c, i) => `${c.decodeFn}(l[${i}])`).join(", ")});\n` +
          `    }`;
        helpers.set(decodeFn, readDef);
      }

      if (!helpers.has(encodeFn)) {
        const wrapDef =
          `    def ${encodeFn}(t: ${norm}) -> Msgpck {\n` +
          `        return MsgpckList.new([${childCodecs.map((c, i) => `${c.encodeFn}(t.${i})`).join(", ")}]);\n` +
          `    }`;
        helpers.set(encodeFn, wrapDef);
      }

      return {
        defaultValue: defVal,
        decodeFn,
        encodeFn,
        readExpr: (a) =>
          typeof a === "number"
            ? `${decodeFn}(if (argsList.length > ${a}, argsList[${a}], MsgpckNil.new()))`
            : `${decodeFn}(${a})`,
        wrapExpr: (v) => `${encodeFn}(${v})`,
      };
    }
  }

  // Array Types: Array<T>
  if (norm.startsWith("Array<") && norm.endsWith(">")) {
    const elemType = norm.slice(6, -1).trim();
    const suffix = sanitizeVirgilTypeName(norm);
    const elemCodec = getVirgilTypeCodec(elemType, helpers, enumCasesByType);
    const defVal = `${norm}.new(0)`;
    const decodeFn = `decode_${suffix}`;
    const encodeFn = `encode_${suffix}`;

    if (!helpers.has(decodeFn)) {
      const readDef =
        `    def ${decodeFn}(m: Msgpck) -> ${norm} {\n` +
        `        return decodeArray(m, ${elemCodec.decodeFn});\n` +
        `    }`;
      helpers.set(decodeFn, readDef);
    }

    if (!helpers.has(encodeFn)) {
      const wrapDef =
        `    def ${encodeFn}(arr: ${norm}) -> Msgpck {\n` +
        `        return encodeArray(arr, ${elemCodec.encodeFn});\n` +
        `    }`;
      helpers.set(encodeFn, wrapDef);
    }

    return {
      defaultValue: defVal,
      decodeFn,
      encodeFn,
      readExpr: (a) =>
        typeof a === "number"
          ? `${decodeFn}(if (argsList.length > ${a}, argsList[${a}], MsgpckNil.new()))`
          : `${decodeFn}(${a})`,
      wrapExpr: (v) => `${encodeFn}(${v})`,
    };
  }

  return {
    defaultValue: '""',
    decodeFn: "decodeString",
    encodeFn: "encodeString",
    readExpr: (a) =>
      typeof a === "number"
        ? `decodeString(if (argsList.length > ${a}, argsList[${a}], MsgpckNil.new()))`
        : `decodeString(${a})`,
    wrapExpr: (v) => `encodeString(${v})`,
  };
} // fn: getVirgilTypeCodec

/**
 * Generates the source code of the Virgil runner host executing the target function and validators.
 *
 * @param fnName Name of function under test
 * @param _branchArms Static branch arms mapping
 * @param env Fuzzing environment configuration
 * @param staticCovMap Static file coverage mapping across monitored files
 * @param allTrackedFiles Ordered array of all monitored files in the compilation scope
 * @param targetFile Normalized path to target Virgil source file
 * @returns Complete populated VirgilRunnerHost source code
 */
function generateVirgilHarnessHost(
  fnName: string,
  _branchArms: Array<[number, number]>,
  env?: FuzzEnv,
  staticCovMap?: CoverageHitsMap,
  allTrackedFiles?: string[],
  targetFile?: string
): string {
  const template = getHarnessTemplate();
  let targetFnRef =
    env?.function?.getName() === fnName ? env?.function?.getRef() : undefined;
  if (!targetFnRef && targetFile) {
    const prog = ProgramFactory.fromFile(targetFile, "virgil");
    targetFnRef =
      prog.functions[fnName]?.getRef() ??
      prog.functionsNotSupported[fnName]?.function ??
      env?.function?.getRef();
  }

  const isTransformer = CompanionManager.isTransformer(fnName, "virgil");
  const isGenerator = CompanionManager.isUserGenerator(fnName, "virgil");

  const helpers = new Map<string, string>();
  const rawArgs = targetFnRef?.args ?? [];
  const enumCasesByType = new Map<string, string[]>();
  const pendingTypeRefs = [
    ...rawArgs,
    ...(targetFnRef?.returnType ? [targetFnRef.returnType] : []),
  ];
  while (pendingTypeRefs.length > 0) {
    const typeRef = pendingTypeRefs.pop()!;
    if (typeRef.type?.type === ArgTag.UNION && typeRef.typeRefName) {
      const caseNames = typeRef.type.children
        .map((child) => child.type?.value)
        .filter((value): value is string => typeof value === "string");
      if (caseNames.length > 0) {
        enumCasesByType.set(typeRef.typeRefName, caseNames);
      }
    }
    pendingTypeRefs.push(...(typeRef.type?.children ?? []));
  }
  const argConversions: string[] = [];
  const callArgs: string[] = [];

  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i];
    const typeAnnot = getTypeRefAnnotation(arg);
    const argVar = `arg_${i}`;

    if (arg.name === "prng" || typeAnnot.includes("->")) {
      argConversions.push(
        `            var seedArg_${i} = if (argsList.length > ${i}, argsList[${i}], MsgpckNil.new());\n` +
          `            if (!seedArg_${i}.isNil()) {\n` +
          `                var seedMap_${i} = MsgpckMap.!(seedArg_${i});\n` +
          `                var seedStr_${i} = seedMap_${i}.get("seed").asString();\n` +
          `                var seedVal_${i} = seedMap_${i}.get("seed").asInt();\n` +
          `                if (seedStr_${i}.length > 0) {\n` +
          `                    var h_${i} = 12345;\n` +
          `                    for (si < seedStr_${i}.length) {\n` +
          `                        h_${i} = (h_${i} * 31) + int.view(seedStr_${i}[si]);\n` +
          `                    }\n` +
          `                    Random.seed = h_${i};\n` +
          `                } else if (seedVal_${i} != 0) {\n` +
          `                    Random.seed = seedVal_${i};\n` +
          `                }\n` +
          `            }\n` +
          `            var ${argVar}: () -> float = VirgilRunnerHost.prng_sample;`
      );
      callArgs.push(argVar);
      continue;
    }

    const codec = getVirgilTypeCodec(typeAnnot, helpers, enumCasesByType);
    argConversions.push(`            var ${argVar} = ${codec.readExpr(i)};`);
    callArgs.push(argVar);
  }

  const isVoid = targetFnRef?.isVoid ?? false;
  const retTypeRef = targetFnRef?.returnType;
  const retType = retTypeRef ? getTypeRefAnnotation(retTypeRef) : "void";

  const validators = env?.validators ?? [];
  let fnCallCode: string;

  let validatorSection = "";
  if (validators.length > 0) {
    const inStringsLines = rawArgs.map((a, i) => {
      const t = getTypeRefAnnotation(a);
      if (t === "string") return `inStrings[${i}] = arg_${i};`;
      return `inStrings[${i}] = "";`;
    });
    const inBytesLines = rawArgs.map((a, i) => {
      const t = getTypeRefAnnotation(a);
      if (t.startsWith("Array<byte>")) return `inBytesList[${i}] = arg_${i};`;
      return `inBytesList[${i}] = Array<byte>.new(0);`;
    });

    const vCalls = validators.map((v, vi) => {
      return (
        `                var vResult_${vi} = NanofuzzTargetShim.invoke_val_${vi}(ftr);\n` +
        `                var vVerdict_${vi} = NanofuzzRuntime.validator_result_to_string(vResult_${vi});\n` +
        `                var vItemKeys_${vi} = Array<string>.new(2);\n` +
        `                var vItemVals_${vi} = Array<Msgpck>.new(2);\n` +
        `                vItemKeys_${vi}[0] = "tag";\n` +
        `                vItemVals_${vi}[0] = MsgpckString.new("value");\n` +
        `                vItemKeys_${vi}[1] = "value";\n` +
        `                vItemVals_${vi}[1] = MsgpckString.new(vVerdict_${vi});\n` +
        `                vKeys[${vi}] = "${v.name}";\n` +
        `                vVals[${vi}] = MsgpckMap.new(vItemKeys_${vi}, vItemVals_${vi});`
      );
    });

    const outStrExpr =
      retType === "string"
        ? "singleOut"
        : retType.startsWith("Array<")
          ? `if (singleOut != null && singleOut.length > 0, "non-empty", "")`
          : '""';

    validatorSection =
      `                var inStrings = Array<string>.new(${rawArgs.length});\n` +
      `                ${inStringsLines.join("\n                ")}\n` +
      `                var inBytesList = Array<Array<byte>>.new(${rawArgs.length});\n` +
      `                ${inBytesLines.join("\n                ")}\n` +
      `                var outStr = ${outStrExpr};\n` +
      `                var ftr = FuzzTestResult.new(inStrings, outStr, false, false);\n` +
      `                ftr.set_in_bytes(inBytesList);\n` +
      (retType.startsWith("Array<byte>")
        ? `                ftr.set_out_bytes(singleOut);\n`
        : "") +
      `                var vKeys = Array<string>.new(${validators.length});\n` +
      `                var vVals = Array<Msgpck>.new(${validators.length});\n` +
      vCalls.join("\n") +
      `\n                itemKeys[2] = "validators";\n` +
      `                itemVals[2] = MsgpckMap.new(vKeys, vVals);`;
  }

  if (isVoid) {
    if (validators.length > 0) {
      fnCallCode =
        `                NanofuzzTargetShim.invoke(${callArgs.join(", ")});\n` +
        `                var itemKeys = Array<string>.new(3);\n` +
        `                var itemVals = Array<Msgpck>.new(3);\n` +
        `                itemKeys[0] = "tag"; itemVals[0] = MsgpckString.new("value");\n` +
        `                itemKeys[1] = "value"; itemVals[1] = MsgpckNil.new();\n` +
        validatorSection +
        `\n                resultsList[r] = MsgpckMap.new(itemKeys, itemVals);`;
    } else {
      fnCallCode =
        `                NanofuzzTargetShim.invoke(${callArgs.join(", ")});\n` +
        `                var itemKeys = Array<string>.new(2);\n` +
        `                var itemVals = Array<Msgpck>.new(2);\n` +
        `                itemKeys[0] = "tag"; itemVals[0] = MsgpckString.new("value");\n` +
        `                itemKeys[1] = "value"; itemVals[1] = MsgpckNil.new();\n` +
        `                resultsList[r] = MsgpckMap.new(itemKeys, itemVals);`;
    }
  } else if (isGenerator || isTransformer) {
    // Both user generators and transformers return values that must be packaged as an array (MsgpckList)
    const isMultiTuple =
      (retTypeRef?.dims ?? 0) === 0 &&
      (retTypeRef?.typeRefName === "#tuple" ||
        Boolean(
          retTypeRef?.name?.startsWith("(") && retTypeRef?.name?.endsWith(")")
        )) &&
      Boolean(
        retTypeRef?.type?.children && retTypeRef.type.children.length > 1
      );

    if (isMultiTuple && retTypeRef?.type?.children) {
      const children = retTypeRef.type.children;
      const wrapElements = children.map((c, ci) => {
        const cAnnot = getTypeRefAnnotation(c);
        const cCodec = getVirgilTypeCodec(cAnnot, helpers, enumCasesByType);
        return `listItems[${ci}] = ${cCodec.wrapExpr(`singleOut.${ci}`)};`;
      });

      fnCallCode =
        `                var singleOut = NanofuzzTargetShim.invoke(${callArgs.join(", ")});\n` +
        `                var listItems = Array<Msgpck>.new(${children.length});\n` +
        `                ${wrapElements.join("\n                ")}\n` +
        `                var itemKeys = Array<string>.new(2);\n` +
        `                var itemVals = Array<Msgpck>.new(2);\n` +
        `                itemKeys[0] = "tag"; itemVals[0] = MsgpckString.new("value");\n` +
        `                itemKeys[1] = "value"; itemVals[1] = MsgpckList.new(listItems);\n` +
        `                resultsList[r] = MsgpckMap.new(itemKeys, itemVals);`;
    } else {
      const retCodec = getVirgilTypeCodec(retType, helpers, enumCasesByType);
      const wrapResult = retCodec.wrapExpr("singleOut");

      fnCallCode =
        `                var singleOut = NanofuzzTargetShim.invoke(${callArgs.join(", ")});\n` +
        `                var listItems = Array<Msgpck>.new(1);\n` +
        `                listItems[0] = ${wrapResult};\n` +
        `                var itemKeys = Array<string>.new(2);\n` +
        `                var itemVals = Array<Msgpck>.new(2);\n` +
        `                itemKeys[0] = "tag"; itemVals[0] = MsgpckString.new("value");\n` +
        `                itemKeys[1] = "value"; itemVals[1] = MsgpckList.new(listItems);\n` +
        `                resultsList[r] = MsgpckMap.new(itemKeys, itemVals);`;
    }
  } else {
    const retCodec = getVirgilTypeCodec(retType, helpers, enumCasesByType);
    const wrapResult = retCodec.wrapExpr("singleOut");

    if (validators.length > 0) {
      fnCallCode =
        `                var singleOut = NanofuzzTargetShim.invoke(${callArgs.join(", ")});\n` +
        `                var itemKeys = Array<string>.new(3);\n` +
        `                var itemVals = Array<Msgpck>.new(3);\n` +
        `                itemKeys[0] = "tag"; itemVals[0] = MsgpckString.new("value");\n` +
        `                itemKeys[1] = "value"; itemVals[1] = ${wrapResult};\n` +
        validatorSection +
        `\n                resultsList[r] = MsgpckMap.new(itemKeys, itemVals);`;
    } else {
      fnCallCode =
        `                var singleOut = NanofuzzTargetShim.invoke(${callArgs.join(", ")});\n` +
        `                var itemKeys = Array<string>.new(2);\n` +
        `                var itemVals = Array<Msgpck>.new(2);\n` +
        `                itemKeys[0] = "tag"; itemVals[0] = MsgpckString.new("value");\n` +
        `                itemKeys[1] = "value"; itemVals[1] = ${wrapResult};\n` +
        `                resultsList[r] = MsgpckMap.new(itemKeys, itemVals);`;
    }
  }

  fnCallCode = fnCallCode
    .replace(
      /(var itemKeys = Array<string>\.new\()(\d+)(\);)/g,
      (_match, prefix, length, suffix) =>
        `${prefix}${Number(length) + 1}${suffix}`
    )
    .replace(
      /(var itemVals = Array<Msgpck>\.new\()(\d+)(\);)/g,
      (_match, prefix, length, suffix) =>
        `${prefix}${Number(length) + 1}${suffix}`
    )
    .replaceAll(
      "resultsList[r] = MsgpckMap.new(itemKeys, itemVals);",
      'itemKeys[itemKeys.length - 1] = "coverageData";\n' +
        "                itemVals[itemVals.length - 1] = buildCoverageData();\n" +
        "                resultsList[r] = MsgpckMap.new(itemKeys, itemVals);"
    );

  let buildCovCode = "        return MsgpckNil.new();";
  if (staticCovMap && allTrackedFiles && allTrackedFiles.length > 0) {
    const fileBlocks: string[] = [];
    fileBlocks.push(
      `        var fileKeys = Array<string>.new(${allTrackedFiles.length});`
    );
    fileBlocks.push(
      `        var fileVals = Array<Msgpck>.new(${allTrackedFiles.length});`
    );

    for (let fIdx = 0; fIdx < allTrackedFiles.length; fIdx++) {
      const fPath = allTrackedFiles[fIdx];
      const normKey = fPath.replace(/\\/g, "/");
      const fCov = staticCovMap[normKey] ?? staticCovMap[fPath];
      const sKeys = fCov ? Object.keys(fCov.statementMap) : [];
      const fKeys = fCov ? Object.keys(fCov.fnMap) : [];
      const bKeys = fCov ? Object.keys(fCov.branchMap) : [];

      fileBlocks.push(`        fileKeys[${fIdx}] = "${normKey}";`);

      // s
      fileBlocks.push(
        `        var sKeys_${fIdx}: Array<string> = [ ${sKeys.map((k) => `"${k}"`).join(", ")} ];`
      );
      fileBlocks.push(
        `        var sVals_${fIdx} = Array<Msgpck>.new(${sKeys.length});`
      );
      fileBlocks.push(`        for (i = 0; i < ${sKeys.length}; i++) {`);
      fileBlocks.push(
        `            sVals_${fIdx}[i] = MsgpckInt.new(NanofuzzCoverage.get_stmt_hit(${fIdx}, i));`
      );
      fileBlocks.push(`        }`);

      // f
      fileBlocks.push(
        `        var fKeys_${fIdx}: Array<string> = [ ${fKeys.map((k) => `"${k}"`).join(", ")} ];`
      );
      fileBlocks.push(
        `        var fVals_${fIdx} = Array<Msgpck>.new(${fKeys.length});`
      );
      fileBlocks.push(`        for (i = 0; i < ${fKeys.length}; i++) {`);
      fileBlocks.push(
        `            fVals_${fIdx}[i] = MsgpckInt.new(NanofuzzCoverage.get_fn_hit(${fIdx}, i));`
      );
      fileBlocks.push(`        }`);

      // b
      fileBlocks.push(
        `        var bKeys_${fIdx}: Array<string> = [ ${bKeys.map((k) => `"${k}"`).join(", ")} ];`
      );
      fileBlocks.push(
        `        var bVals_${fIdx} = Array<Msgpck>.new(${bKeys.length});`
      );
      fileBlocks.push(`        for (i = 0; i < ${bKeys.length}; i++) {`);
      fileBlocks.push(`            var arms = Array<Msgpck>.new(2);`);
      fileBlocks.push(
        `            arms[0] = MsgpckInt.new(NanofuzzCoverage.get_branch_hit(${fIdx}, i, 0));`
      );
      fileBlocks.push(
        `            arms[1] = MsgpckInt.new(NanofuzzCoverage.get_branch_hit(${fIdx}, i, 1));`
      );
      fileBlocks.push(`            bVals_${fIdx}[i] = MsgpckList.new(arms);`);
      fileBlocks.push(`        }`);

      // file map
      fileBlocks.push(`        var cKeys_${fIdx} = Array<string>.new(3);`);
      fileBlocks.push(`        var cVals_${fIdx} = Array<Msgpck>.new(3);`);
      fileBlocks.push(
        `        cKeys_${fIdx}[0] = "s"; cVals_${fIdx}[0] = MsgpckMap.new(sKeys_${fIdx}, sVals_${fIdx});`
      );
      fileBlocks.push(
        `        cKeys_${fIdx}[1] = "f"; cVals_${fIdx}[1] = MsgpckMap.new(fKeys_${fIdx}, fVals_${fIdx});`
      );
      fileBlocks.push(
        `        cKeys_${fIdx}[2] = "b"; cVals_${fIdx}[2] = MsgpckMap.new(bKeys_${fIdx}, bVals_${fIdx});`
      );
      fileBlocks.push(
        `        fileVals[${fIdx}] = MsgpckMap.new(cKeys_${fIdx}, cVals_${fIdx});`
      );
    }

    fileBlocks.push(`        return MsgpckMap.new(fileKeys, fileVals);`);
    buildCovCode = fileBlocks.join("\n");
  }

  const helpersCode = Array.from(helpers.values()).join("\n\n");

  return template
    .replace("/* __NANOFUZZ_TYPE_CODEC_HELPERS__ */", helpersCode)
    .replace("/* __NANOFUZZ_ARG_CONVERSIONS__ */", argConversions.join("\n"))
    .replace("/* __NANOFUZZ_FN_CALL__ */", fnCallCode)
    .replace("/* __NANOFUZZ_BUILD_COVERAGE__ */", buildCovCode);
} // fn: generateVirgilHarnessHost
