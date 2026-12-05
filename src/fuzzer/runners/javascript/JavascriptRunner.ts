import {
  AbstractRunner,
  RunnerInput,
  RunnerOverrides,
  RunnerResult,
  TypeHint,
} from "../AbstractRunner";
import { ArgDef } from "../../analysis/ArgDef";
import { ArgTag } from "../../analysis/Types";
import { NodeHost } from "./NodeHost";
import { FuzzEnv } from "../../Types";
import {
  isCoverageMapData,
  isRecordOfFileCoverageData,
} from "../../measures/CoverageMeasure";
import { CoverageMapData } from "istanbul-lib-coverage";
import { findInAncestor, isError, normalizePathForKey } from "../../Util";
import { isRecord } from "../../../Util";
import { parseCoverageScope } from "../../measures/Util";
import { PutTimeoutName } from "../AbstractHost";
import * as CompilerFactory from "../../compilers/CompilerFactory";
import * as ProgramFactory from "../../analysis/ProgramFactory";
import { ProgramImport } from "../../analysis/Types";
import * as Config from "../../../Config";
import vscode from "vscode";
import { serialize, deserialize } from "node:v8";
import * as path from "node:path";
import * as fs from "node:fs";

/**
 * Javascript runner
 */
export class JavascriptRunner extends AbstractRunner {
  protected _filename: string;
  protected _originalFilename: string;
  protected _jsFn: string;
  protected _env: FuzzEnv | undefined;
  protected _host: NodeHost | undefined = undefined;
  protected _seq = 0;
  protected _coverageInfo: CoverageMapData | undefined = undefined;
  protected _staticCoverage: CoverageMapData | undefined = undefined;
  protected _lastRunCoverage?: CoverageMapData;
  protected _coverageEnabled = true;
  protected _coverageCallback?: (covData: unknown) => void;
  protected _overrides: RunnerOverrides;

  /**
   * Create a new Javascript function runner
   *
   * @param `module` loaded program module or file path
   * @param `jsFn` exported function within `module` to call
   * @param `env` optional fuzzer environment
   * @param `overrides` optional runner configuration overrides
   */
  public constructor(
    module: NodeJS.Module | string,
    jsFn: string,
    env?: FuzzEnv,
    overrides: RunnerOverrides = {}
  ) {
    super(jsFn);

    this._jsFn = jsFn;
    this._env = env;
    this._overrides = overrides;

    let targetPath = getModuleFilename(module, env);
    this._originalFilename = env?.function
      ? env.function.getModule()
      : targetPath;

    if (targetPath) {
      const compiler = CompilerFactory.fromSourcefile(targetPath);
      if (compiler instanceof CompilerFactory.TypescriptCompiler) {
        const compiledJs = compiler.getJsFilename(targetPath);
        if (fs.existsSync(compiledJs)) {
          targetPath = compiledJs;
        }
      }
    }

    this._filename = targetPath;
  } // fn: constructor

  /**
   * Prepares the runner for the start of the test run
   */
  public async onRunStart(): Promise<void> {
    await super.onRunStart();
    this._killHost();
    this._staticCoverage = undefined;
    if (this._env?.options?.measures?.CoverageMeasure?.enabled !== undefined) {
      this._coverageEnabled =
        this._env.options.measures.CoverageMeasure.enabled;
    }
    await this._getHost();
  } // fn: onRunStart

  /**
   * Run `jsFn` in `module` with `inputs`
   *
   * @param `inputs` inputs to function
   * @param `timeout` stop and fail after `timeout` ms
   * @param `validators` optional list of validator function names to execute in-host
   * @returns Promise<RunnerResult>
   */
  public async run(
    inputs: unknown[],
    timeout: number | undefined = 0,
    validators: string[] = [],
    env?: Record<string, string>
  ): Promise<RunnerResult> {
    const thisSeq = this._seq++;
    try {
      const host = await this._getHost();
      const typeHints =
        this._env?.function?.getArgDefs().map(getTypeHint) ?? [];

      const debugEnabled = Config.get<boolean>("nanofuzz.debug.runners", false);
      const input: RunnerInput = {
        args: inputs,
        seq: thisSeq,
        typeHints,
        timeout: timeout ?? 0,
        fnName: this._jsFn,
        filename: this._filename,
        validators: validators.length > 0 ? validators : undefined,
        env,
        collect: {
          coverageData: this._coverageEnabled ? true : undefined,
          debugData: debugEnabled ? true : undefined,
        },
      };

      const payload = serialize(input);

      host.sendMessage(payload);
      const numFunctions = 1 + (validators?.length ?? 0);
      const hostTimeout =
        timeout && timeout > 0 ? timeout * numFunctions + 500 : Infinity;
      const rawResBuf = await host.getResponseBuffer(hostTimeout);
      const parsedRes = deserialize(rawResBuf);

      if (isParsedHostResponse(parsedRes) && parsedRes.coverageData) {
        if (isRecordOfFileCoverageData(parsedRes.coverageData)) {
          this._lastRunCoverage = parsedRes.coverageData;
          if (!this._coverageInfo) {
            this._coverageInfo = {};
          }
          for (const fileKey of Object.keys(parsedRes.coverageData)) {
            const fileCov = parsedRes.coverageData[fileKey];
            const normKey = normalizePathForKey(fileKey);
            let target = this._coverageInfo[normKey];
            if (!target) {
              target = {
                path: normKey,
                statementMap: fileCov.statementMap
                  ? structuredClone(fileCov.statementMap)
                  : {},
                fnMap: fileCov.fnMap ? structuredClone(fileCov.fnMap) : {},
                branchMap: fileCov.branchMap
                  ? structuredClone(fileCov.branchMap)
                  : {},
                s: {},
                f: {},
                b: {},
              };
              this._coverageInfo[normKey] = target;
            }
            if (fileCov.s && target.s) {
              for (const sk of Object.keys(fileCov.s)) {
                target.s[sk] = (target.s[sk] ?? 0) + (fileCov.s[sk] ?? 0);
              }
            }
            if (fileCov.f && target.f) {
              for (const fk of Object.keys(fileCov.f)) {
                target.f[fk] = (target.f[fk] ?? 0) + (fileCov.f[fk] ?? 0);
              }
            }
            if (fileCov.b && target.b) {
              for (const bk of Object.keys(fileCov.b)) {
                if (!target.b[bk]) {
                  target.b[bk] = [...(fileCov.b[bk] ?? [])];
                } else if (Array.isArray(fileCov.b[bk])) {
                  for (let i = 0; i < fileCov.b[bk].length; i++) {
                    target.b[bk][i] =
                      (target.b[bk][i] ?? 0) + (fileCov.b[bk][i] ?? 0);
                  }
                }
              }
            }
          }
        }
        this._coverageCallback?.(parsedRes.coverageData);
      }

      let resultInner: RunnerResult["result"];
      if (isParsedHostResponse(parsedRes)) {
        const seq = typeof parsedRes.seq === "number" ? parsedRes.seq : thisSeq;
        const validators = parsedRes.validators;
        const runTime =
          typeof parsedRes.runTime === "number" ? parsedRes.runTime : 0;
        this.recordBusyTime(runTime);

        if (parsedRes.tag === "timeout") {
          resultInner = {
            tag: "timeout",
            seq,
            runTime,
            validators,
          };
        } else if (parsedRes.tag === "skip") {
          resultInner = {
            tag: "skip",
            message: parsedRes.message ?? "",
            seq,
            runTime,
            validators,
          };
        } else if (parsedRes.tag === "error") {
          resultInner = {
            tag: "error",
            name: parsedRes.name ?? "Error",
            message: parsedRes.message ?? "",
            stack: parsedRes.stack,
            source: parsedRes.source,
            seq,
            runTime,
            validators,
          };
        } else {
          resultInner = {
            tag: "value",
            value: parsedRes.value,
            seq,
            runTime,
            validators,
          };
        }
      } else {
        resultInner = {
          tag: "error",
          name: "UnknownJavascriptRunnerError",
          message: "Invalid response from host",
          seq: thisSeq,
          runTime: 0, // Invalid response from host; no productive run time
        };
      }

      const result: RunnerResult = {
        result: resultInner,
        env: {},
      };

      if (result.result.seq >= 0 && result.result.seq !== thisSeq) {
        throw new Error(
          `Internal error: RunnerResult seq# does not match RunnerInput`
        );
      }

      return result;
    } catch (e: unknown) {
      this._killHost();
      if (!isError(e)) {
        throw e;
      }
      this.recordRestart(e.name === PutTimeoutName ? "timeout" : "crash");
      if (this._staticCoverage) {
        this._coverageInfo = structuredClone(this._staticCoverage);
      } else {
        this._coverageInfo = undefined;
      }
      if (e.name === PutTimeoutName) {
        return {
          result: {
            tag: "timeout",
            seq: thisSeq,
            runTime: 0, // Host process died or timed out; no productive run time
          },
          env: {},
        };
      } else {
        return {
          result: {
            tag: "error",
            name: e.name,
            message: e.message,
            stack: e.stack,
            seq: thisSeq,
            runTime: 0, // Host process died or timed out; no productive run time
          },
          env: {},
        };
      }
    }
  } // fn: run

  /**
   * Gets the module/target filename associated with this runner.
   */
  public override get filename(): string {
    return this._filename;
  } // get: filename

  /**
   * Gets the current code coverage information.
   *
   * @returns the current code coverage information, or `undefined` if not available
   */
  public override get coverageInfo(): CoverageMapData | undefined {
    return this._coverageInfo;
  } // property: get coverageInfo

  /**
   * Gets the single most recent execution's coverage data.
   */
  public override get lastRunCoverage(): CoverageMapData | undefined {
    return this._lastRunCoverage;
  } // get: lastRunCoverage

  /**
   * Registers a callback to be invoked when coverage data is available.
   *
   * @param callback a function to be called with coverage data
   */
  public override onCoverage(callback: (covData: unknown) => void): void {
    this._coverageCallback = callback;
  } // fn: onCoverage

  /**
   * Tears down the runner host at the end of the test run
   */
  public async onRunEnd(): Promise<void> {
    await super.onRunEnd();
    this._killHost();
  } // fn: onRunEnd

  /**
   * Get the current Node host process (creates a new one if needed)
   */
  protected async _getHost(): Promise<NodeHost> {
    if (this._host !== undefined) {
      if (this._host.isActive) {
        return this._host;
      } else {
        this._host.kill();
        this._host = undefined;
      }
    }

    const currModuleDir = path.dirname(path.resolve(module.filename));
    const projectRoot = findInAncestor(currModuleDir, "package.json");
    if (projectRoot === undefined) {
      throw new Error(`Unable to find project root from: ${currModuleDir}`);
    }
    const runnerHost = path.resolve(
      path.join(
        path.dirname(projectRoot),
        "build",
        "extension",
        "JavascriptRunnerHost.js"
      )
    );

    const env = {
      ...process.env,
      NODE_PATH: JavascriptRunner.getNodePath(
        this._originalFilename || this._filename,
        projectRoot
      ),
    };

    const coverageScopeRaw = Config.get<unknown>(
      "nanofuzz.fuzzer.coverageScope",
      "project static"
    );
    const scopeConfig = parseCoverageScope(coverageScopeRaw);
    const isRespawn = this._staticCoverage !== undefined;
    const collectStaticCoverage =
      this._coverageEnabled &&
      this._overrides.acceptsStaticCoverage === true &&
      scopeConfig.collectStaticCoverage;

    let directPkgs: string[] = [];
    if (scopeConfig.target.includes("directimports")) {
      const srcFile =
        this._originalFilename.endsWith(".js") &&
        fs.existsSync(this._originalFilename.replace(/\.js$/, ".ts"))
          ? this._originalFilename.replace(/\.js$/, ".ts")
          : this._originalFilename;
      if (fs.existsSync(srcFile)) {
        try {
          const program = ProgramFactory.fromFile(srcFile, "typescript");
          directPkgs = extractDirectPackages(program.imports);
        } catch {
          // Fall back gracefully if file resolution or parsing fails
        }
      }
    }

    const args = [
      runnerHost,
      this._filename,
      this._jsFn,
      scopeConfig.target,
      JSON.stringify(directPkgs),
      isRespawn ? "respawn" : String(collectStaticCoverage),
    ];
    const host = new NodeHost(args, path.dirname(this._filename), env);

    const hostStartupTimeout = Config.get<number>(
      "nanofuzz.fuzzer.hostStartupTimeout",
      20000
    );
    const okcodeBuf = await host.getResponseBuffer(hostStartupTimeout);
    const okcode = deserialize(okcodeBuf);
    if (okcode === "READY") {
      this._host = host;
      const initialCoverage = deserialize(
        await host.getResponseBuffer(hostStartupTimeout)
      );
      if (!isRespawn && isCoverageMapData(initialCoverage)) {
        this._coverageInfo = {};
        for (const k of Object.keys(initialCoverage)) {
          const normKey = normalizePathForKey(k);
          this._coverageInfo[normKey] = {
            ...structuredClone(initialCoverage[k]),
            path: normKey,
          };
        }
        if (
          this._overrides.acceptsStaticCoverage === true &&
          scopeConfig.collectStaticCoverage
        ) {
          this._staticCoverage = structuredClone(this._coverageInfo);
        }
      } else if (this._staticCoverage) {
        this._coverageInfo = structuredClone(this._staticCoverage);
      }

      return host;
    } else {
      host.kill();
      if (
        isRecord(okcode) &&
        (okcode.tag === "error" || typeof okcode.message === "string")
      ) {
        const message =
          typeof okcode.message === "string"
            ? okcode.message
            : "Node runner host failed to load";
        const err = new Error(message);
        if (typeof okcode.name === "string") {
          err.name = okcode.name;
        }
        if (typeof okcode.stack === "string") {
          err.stack = okcode.stack;
        }
        throw err;
      }
      throw new Error(`NodeHost not ready (okcode: ${String(okcode)})`);
    }
  } // fn: _getHost

  /**
   * Kill the current Node host
   */
  public killHost(): void {
    this._killHost();
  }

  /**
   * Kill the current Node host
   */
  protected _killHost(): void {
    if (this._host !== undefined) {
      this._host.kill();
      this._host = undefined;
    }
  } // fn: _killHost

  /**
   * Returns the PID of the spawned Node host process if running.
   */
  public override get pid(): number | undefined {
    return this._host?.pid;
  } // get: pid

  /**
   * Constructs NODE_PATH for NodeHost to resolve dependencies of target files
   * and extension runtime packages even when no workspace folder is open.
   */
  public static getNodePath(filename: string, projectRoot?: string): string {
    const searchPaths: string[] = [];

    // Add target file's ancestor node_modules directories
    let currDir = path.resolve(path.dirname(filename));
    while (currDir) {
      searchPaths.push(path.join(currDir, "node_modules"));
      const parent = path.dirname(currDir);
      if (parent === currDir) break;
      currDir = parent;
    }

    // Add open workspace folders' node_modules directories
    try {
      const workspaceFolders = vscode.workspace?.workspaceFolders ?? [];
      for (const folder of workspaceFolders) {
        let wsDir = path.resolve(folder.uri.fsPath);
        while (wsDir) {
          searchPaths.push(path.join(wsDir, "node_modules"));
          const parent = path.dirname(wsDir);
          if (parent === wsDir) break;
          wsDir = parent;
        }
      }
    } catch {
      // vscode.workspace may not be available in non-vscode execution contexts
    }

    // Add extension's built node_modules & runtime packages
    if (projectRoot) {
      const extDir = path.dirname(projectRoot);
      searchPaths.push(path.join(extDir, "build", "extension", "node_modules"));
      searchPaths.push(path.join(extDir, "node_modules"));
      searchPaths.push(path.join(extDir, "packages", "runtime", "typescript"));
    }

    if (process.env.NODE_PATH) {
      searchPaths.push(...process.env.NODE_PATH.split(path.delimiter));
    }

    return Array.from(new Set(searchPaths.filter(Boolean))).join(
      path.delimiter
    );
  }
} // class: JavascriptRunner

function isParsedHostResponse(val: unknown): val is RunnerResult["result"] {
  return typeof val === "object" && val !== null && "tag" in val;
}

function getModuleFilename(
  module: NodeJS.Module | string,
  env?: FuzzEnv
): string {
  if (typeof module === "string") {
    return module;
  }
  if (
    typeof module === "object" &&
    module !== null &&
    "filename" in module &&
    typeof module.filename === "string"
  ) {
    return module.filename;
  }
  if (env?.function) {
    return env.function.getModule();
  }
  return "";
}

function isUuidArg(arg: ArgDef): boolean {
  return arg.getTypeRef() === "UUID" && arg.getType() === ArgTag.STRING;
}

function getBaseTypeHint(arg: ArgDef): TypeHint {
  if (isUuidArg(arg)) {
    return "uuid";
  }
  if (
    arg.getType() === ArgTag.BYTES ||
    arg.getTypeRef() === "bytes" ||
    arg.getTypeRef() === "bytearray" ||
    arg.getTypeRef() === "Uint8Array"
  ) {
    return "bytes";
  }

  switch (arg.getType()) {
    case ArgTag.SET: {
      const [elemChild] = arg.getChildren();
      const elemHint = elemChild ? getTypeHint(elemChild) : "default";
      return { kind: "set", element: elemHint };
    }
    case ArgTag.TUPLE:
      return {
        kind: "tuple",
        elements: arg.getChildren().map(getTypeHint),
      };
    case ArgTag.OBJECT: {
      const fields: Record<string, TypeHint> = {};
      for (const child of arg.getChildren()) {
        fields[child.getName()] = getTypeHint(child);
      }
      return { kind: "object", fields };
    }
    case ArgTag.UNION:
      return {
        kind: "union",
        arms: arg.getChildren().map(getTypeHint),
      };
    case ArgTag.BYTES:
      return "bytes";
    case ArgTag.NUMBER:
      return "number";
    case ArgTag.DICTIONARY: {
      const children = arg.getChildren();
      const keyHint = children[0] ? getTypeHint(children[0]) : "default";
      const valHint = children[1] ? getTypeHint(children[1]) : "default";
      return { kind: "dictionary", key: keyHint, value: valHint };
    }
    case ArgTag.BIGINT:
    case ArgTag.STRING:
    case ArgTag.BOOLEAN:
    case ArgTag.LITERAL:
    case ArgTag.UNRESOLVED:
    default:
      return "default";
  }
}

function getTypeHint(arg: ArgDef): TypeHint {
  const dims = arg.getDim();
  let hint: TypeHint = getBaseTypeHint(arg);
  for (let i = 0; i < dims; i++) {
    hint = { kind: "array", element: hint };
  }
  return hint;
} // fn: getTypeHint

const TEST_FRAMEWORK_PACKAGES = new Set([
  "nanofuzz",
  "nanofuzz-runtime",
  "@nanofuzz/runtime",
  "istanbul-lib-coverage",
  "istanbul-lib-instrument",
  "istanbul-lib-hook",
]);

/**
 * Extracts top-level 3rd-party package names directly imported by the program
 * using `program.imports`.
 */
function extractDirectPackages(
  imports: Record<string, ProgramImport>
): string[] {
  const packages = new Set<string>();

  for (const imp of Object.values(imports)) {
    const pPath = imp.programPath;
    if (pPath) {
      const normalized = pPath.replace(/\\/g, "/");
      const idx = normalized.lastIndexOf("/node_modules/");
      if (idx !== -1) {
        const sub = normalized.substring(idx + "/node_modules/".length);
        const parts = sub.split("/");
        if (parts.length > 0 && parts[0]) {
          const pkg =
            parts[0].startsWith("@") && parts.length > 1
              ? `${parts[0]}/${parts[1]}`
              : parts[0];
          if (!TEST_FRAMEWORK_PACKAGES.has(pkg.toLowerCase())) {
            packages.add(pkg);
          }
        }
      }
    }
  }

  return Array.from(packages);
} // fn: extractDirectPackages
