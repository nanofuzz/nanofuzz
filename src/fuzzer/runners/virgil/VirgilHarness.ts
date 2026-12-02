import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import * as ChildProcess from "node:child_process";
import { FileCoverageData } from "istanbul-lib-coverage";
import { VirgilCompiler } from "../../compilers/virgil/VirgilCompiler";
import { VirgilProgram } from "../../analysis/virgil/VirgilProgram";
import { FuzzEnv } from "../../Types";
import * as Parser from "../../adapters/ParserAdapter";
import * as Config from "../../../Config";
import { findInAncestor } from "../../Util";
import { parseCoverageScope } from "../../measures/Util";
import { CoverageScopeConfig } from "../../measures/Types";

const HARNESS_TEMPLATE_VER = "VirgilHarness-0.4.2";

const _instrumentCache = new Map<
  string,
  {
    instrumentedSrc: string;
    staticCov: FileCoverageData;
    branchArms: Array<[number, number]>;
  }
>();

/**
 * Builds and returns the compiled Virgil harness executable for testing a target function.
 */
export function buildVirgilHarness(
  targetFile: string,
  fnName: string,
  env?: FuzzEnv,
  tmpDir?: string
): {
  binaryPath: string;
  harnessDir: string;
  staticCov: FileCoverageData;
  staticCovMap: Record<string, FileCoverageData>;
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

  const staticCovMap: Record<string, FileCoverageData> = {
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

  const cacheKey = crypto
    .createHash("sha256")
    .update(
      `${normTarget}:${fnName}:${allTrackedFiles.sort().join(",")}:${scopeConfig.target}:${HARNESS_TEMPLATE_VER}:${targetSrc}:${fileDigests}`
    )
    .digest("hex");

  const harnessDir = path.join(baseTmp, `harness-${cacheKey.slice(0, 16)}`);
  fs.mkdirSync(harnessDir, { recursive: true });
  const binaryPath = path.join(harnessDir, "harness_bin");

  const runtimeV3Src = resolveVirgilArtifact(
    path.join("runtime", "virgil", "nanofuzz_runtime.v3"),
    path.join("nanofuzz_runtime", "nanofuzz_runtime.v3")
  );
  if (!runtimeV3Src) {
    throw new Error(
      `Cannot find nanofuzz_runtime.v3: expected under build/extension/nanofuzz_runtime or packages/runtime/virgil`
    );
  }
  const runtimeDest = path.join(harnessDir, "nanofuzz_runtime.v3");
  fs.copyFileSync(runtimeV3Src, runtimeDest);

  const msgpackV3Src = resolveVirgilArtifact(
    path.join("msgpack", "virgil", "msgpack.v3"),
    path.join("msgpack", "msgpack.v3")
  );
  const msgpackDest = path.join(harnessDir, "msgpack.v3");
  if (msgpackV3Src && fs.existsSync(msgpackV3Src)) {
    fs.copyFileSync(msgpackV3Src, msgpackDest);
  }

  // Write instrumented target file
  const instTargetFile = path.join(harnessDir, path.basename(normTarget));
  fs.writeFileSync(instTargetFile, targetCov.instrumentedSrc);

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
    env
  );
  const harnessFile = path.join(harnessDir, "harness_host.v3");
  fs.writeFileSync(harnessFile, harnessSrc);

  const v3c = VirgilCompiler.resolveV3c();
  if (v3c && !fs.existsSync(binaryPath)) {
    const randomLibSrc = VirgilCompiler.resolveVirgilLibFile("util/Random.v3");
    const filesToCompile = [
      runtimeDest,
      ...(randomLibSrc && fs.existsSync(randomLibSrc) ? [randomLibSrc] : []),
      ...(fs.existsSync(msgpackDest) ? [msgpackDest] : []),
      instTargetFile,
      ...instLocalFiles,
      ...instExtFiles,
      harnessFile,
    ];
    const args = [`-output=${binaryPath}`, ...filesToCompile];
    ChildProcess.spawnSync(v3c, args, {
      cwd: harnessDir,
      encoding: "utf8",
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    });
  }

  return {
    binaryPath,
    harnessDir,
    staticCov: targetCov.staticCov,
    staticCovMap,
  };
} // fn: buildVirgilHarness

/**
 * Instruments a Virgil source code string to record statement, function, and branch coverage.
 */
export function instrumentVirgilSource(
  src: string,
  targetFile: string,
  fileId: number = 0
): {
  instrumentedSrc: string;
  staticCov: FileCoverageData;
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

  const statementMap: FileCoverageData["statementMap"] = {};
  const fnMap: FileCoverageData["fnMap"] = {};
  const branchMap: FileCoverageData["branchMap"] = {};
  const s: FileCoverageData["s"] = {};
  const f: FileCoverageData["f"] = {};
  const b: FileCoverageData["b"] = {};
  const branchArms: Array<[number, number]> = [];

  const insertions: Array<{ pos: number; text: string }> = [];

  let sIdx = 0;
  let fIdx = 0;
  let bIdx = 0;

  // 1. Function Coverage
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

  // 2. Statement Coverage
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

  // 3. Branch Coverage (if / else)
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
      });
    } else {
      insertions.push({
        pos: thenNode.startIndex,
        text: `{ NanofuzzCoverage.hit_branch(${fileId}, ${currentBIdx}, 0); `,
      });
      insertions.push({
        pos: thenNode.endIndex,
        text: ` }`,
      });
    }

    // Alternative branch probe
    if (elseNode) {
      if (elseNode.type === "block_stmt") {
        insertions.push({
          pos: elseNode.startIndex + 1,
          text: ` NanofuzzCoverage.hit_branch(${fileId}, ${currentBIdx}, 1); `,
        });
      } else {
        insertions.push({
          pos: elseNode.startIndex,
          text: `{ NanofuzzCoverage.hit_branch(${fileId}, ${currentBIdx}, 1); `,
        });
        insertions.push({
          pos: elseNode.endIndex,
          text: ` }`,
        });
      }
    } else {
      // Synthetic else branch for bypass
      insertions.push({
        pos: thenNode.endIndex,
        text: ` else { NanofuzzCoverage.hit_branch(${fileId}, ${currentBIdx}, 1); }`,
      });
    }
  }

  // Sort insertions from end to start to preserve character offsets
  insertions.sort((a, bPos) => bPos.pos - a.pos);

  let instrumentedSrc = src;
  for (const ins of insertions) {
    instrumentedSrc =
      instrumentedSrc.slice(0, ins.pos) +
      ins.text +
      instrumentedSrc.slice(ins.pos);
  }

  const staticCov: FileCoverageData = {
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

function getHarnessTemplate(): string {
  const candidates = [
    resolveVirgilArtifact(
      path.join("runners", "virgil", "VirgilRunnerHost.template.v3"),
      "VirgilRunnerHost.template.v3"
    ),
    path.resolve("./src/fuzzer/runners/virgil/VirgilRunnerHost.template.v3"),
    path.resolve("./build/extension/VirgilRunnerHost.template.v3"),
  ];

  for (const c of candidates) {
    if (c && fs.existsSync(c)) {
      return fs.readFileSync(c, "utf8");
    }
  }

  throw new Error("Could not find VirgilRunnerHost.template.v3 template file");
} // fn: getHarnessTemplate

function generateVirgilHarnessHost(
  fnName: string,
  _branchArms: Array<[number, number]>,
  env?: FuzzEnv
): string {
  const template = getHarnessTemplate();
  const fnDef = env?.function;

  const argDefs = fnDef ? fnDef.getArgDefs() : [];
  const argConversions: string[] = [];
  const callArgs: string[] = [];

  for (let i = 0; i < argDefs.length; i++) {
    const arg = argDefs[i];
    const typeAnnot = VirgilProgram.getTypeAnnotation(arg);
    const argVar = `arg_${i}`;

    if (arg.getName() === "prng" || typeAnnot.includes("->")) {
      argConversions.push(
        `            var ${argVar}: () -> float = () -> float {\n` +
          `                return float.view(Random.random2(2147483647, 0)) / 2147483647.0f;\n` +
          `            };`
      );
      callArgs.push(argVar);
      continue;
    }

    if (
      typeAnnot === "int" ||
      typeAnnot === "i32" ||
      typeAnnot === "byte" ||
      typeAnnot === "u16" ||
      typeAnnot === "i16"
    ) {
      argConversions.push(
        `            var ${argVar} = if (argsList.length > ${i}, argsList[${i}].asInt(), 0);`
      );
    } else if (
      typeAnnot === "long" ||
      typeAnnot === "i64" ||
      typeAnnot === "u64"
    ) {
      argConversions.push(
        `            var ${argVar} = if (argsList.length > ${i}, argsList[${i}].asLong(), 0L);`
      );
    } else if (typeAnnot === "float") {
      argConversions.push(
        `            var ${argVar} = if (argsList.length > ${i}, argsList[${i}].asFloat(), 0.0f);`
      );
    } else if (typeAnnot === "double") {
      argConversions.push(
        `            var ${argVar} = if (argsList.length > ${i}, argsList[${i}].asDouble(), 0.0);`
      );
    } else if (typeAnnot === "bool") {
      argConversions.push(
        `            var ${argVar} = if (argsList.length > ${i}, argsList[${i}].asBool(), false);`
      );
    } else if (typeAnnot === "string") {
      argConversions.push(
        `            var ${argVar} = if (argsList.length > ${i}, argsList[${i}].asString(), "");`
      );
    } else if (typeAnnot.startsWith("Array<byte>")) {
      argConversions.push(
        `            var ${argVar} = if (argsList.length > ${i}, argsList[${i}].asBytes(), Array<byte>.new(0));`
      );
    } else {
      argConversions.push(
        `            var ${argVar} = if (argsList.length > ${i}, argsList[${i}].asString(), "");`
      );
    }
    callArgs.push(argVar);
  }

  const isVoid = fnDef?.isVoid() ?? false;
  const returnArg = fnDef?.getReturnArg();
  const retType = returnArg
    ? VirgilProgram.getTypeAnnotation(returnArg)
    : "void";

  let fnCallCode: string;
  if (isVoid) {
    fnCallCode =
      `                ${fnName}(${callArgs.join(", ")});\n` +
      `                itemVals[1] = MsgpckNil.new();`;
  } else {
    let wrapResult: string;
    if (
      retType === "int" ||
      retType === "i32" ||
      retType === "byte" ||
      retType === "u16" ||
      retType === "i16"
    ) {
      wrapResult = `MsgpckInt.new(singleOut)`;
    } else if (retType === "long" || retType === "i64" || retType === "u64") {
      wrapResult = `MsgpckLong.new(singleOut)`;
    } else if (retType === "float") {
      wrapResult = `MsgpckFloat.new(singleOut)`;
    } else if (retType === "double") {
      wrapResult = `MsgpckDouble.new(singleOut)`;
    } else if (retType === "bool") {
      wrapResult = `MsgpckBool.new(singleOut)`;
    } else if (retType === "string") {
      wrapResult = `MsgpckString.new(singleOut)`;
    } else if (retType.startsWith("Array<byte>")) {
      wrapResult = `MsgpckBytes.new(singleOut)`;
    } else {
      wrapResult = `MsgpckNil.new()`;
    }

    fnCallCode =
      `                var singleOut = ${fnName}(${callArgs.join(", ")});\n` +
      `                itemVals[1] = ${wrapResult};`;
  }

  return template
    .replace("/* __NANOFUZZ_ARG_CONVERSIONS__ */", argConversions.join("\n"))
    .replace("/* __NANOFUZZ_FN_CALL__ */", fnCallCode);
}

/**
 * Resolves the location of a Virgil source asset (runtime, msgpack, templates)
 * across developer checkouts, build output directories, and packaged VS Code extensions.
 * Handles Windows backslashes and varying runtime directory depths.
 */
function resolveVirgilArtifact(
  packagesSubpath: string,
  builtSubpath: string
): string | undefined {
  const candidates: string[] = [
    // Built / packaged paths in build/extension/
    path.resolve(path.join(".", "build", "extension", builtSubpath)),
    path.resolve(path.join(__dirname, "..", "..", builtSubpath)),
    path.resolve(path.join(__dirname, builtSubpath)),

    // Source paths in packages/
    path.resolve(path.join(".", "packages", packagesSubpath)),
    path.resolve(
      path.join(__dirname, "..", "..", "..", "..", "packages", packagesSubpath)
    ),
  ];

  // Search up ancestors from current module for package.json
  const currModuleDir = path.dirname(
    path.resolve(module.filename ?? __dirname)
  );
  const pkgRoot = findInAncestor(currModuleDir, "package.json");
  if (pkgRoot) {
    const rootDir = path.dirname(pkgRoot);
    candidates.push(path.join(rootDir, "build", "extension", builtSubpath));
    candidates.push(path.join(rootDir, "packages", packagesSubpath));
  }

  for (const c of candidates) {
    if (fs.existsSync(c)) {
      return path.resolve(c);
    }
  }

  return undefined;
} // fn: resolveVirgilArtifact
