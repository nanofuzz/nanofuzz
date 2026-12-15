import { AbstractRunner } from "../AbstractRunner";
import {
  Arc,
  PythonCoverageMapData,
  RunnerInput,
  RunnerOverrides,
  RunnerResult,
  RunnerResultItem,
  TypeHint,
} from "../Types";
import { isRunnerResultItem, normalizeValidatorsMap } from "../Util";
import { ArgDef } from "../../analysis/ArgDef";
import { ArgTag, ProgramImport } from "../../analysis/Types";
import { parseCoverageScope } from "../../measures/Util";
import * as ProgramFactory from "../../analysis/ProgramFactory";
import { FuzzEnv } from "../../Types";
import * as JSONN from "../../../Jsonn";
import DotEnv from "dotenv";
import vscode from "vscode";
import * as Config from "../../../Config";
import * as path from "node:path";
import * as fs from "node:fs";
import { findInAncestor, isError } from "../../Util";
import { isRecord } from "../../../Util";
import { PutTimeoutName } from "../AbstractHost";
import { PythonHost, PythonEnv } from "./PythonHost";
import { pythonModuleFor } from "./PythonModule";
import * as ChildProcess from "node:child_process";

/**
 * Python runner
 */
export class PythonRunner extends AbstractRunner {
  protected _filename: string;
  protected _runDepth = 0;
  protected _fn: string;
  protected _env: FuzzEnv | undefined;
  protected _host: PythonHost | undefined = undefined;
  protected _seq = 0;
  protected _coverageInfo?: PythonCoverageMapData = undefined;
  protected _staticCoverage?: PythonCoverageMapData = undefined;
  protected _lastRunCoverage?: PythonCoverageMapData = undefined;
  protected _pgmFiles: string[] = [];
  protected _coverageEnabled = true;
  protected _coverageCallback?: (covData: unknown) => void;
  protected _overrides: RunnerOverrides;
  protected _pythonEnv: PythonEnv | undefined;
  protected static _envs: Map<string, { env: PythonEnv; expiresAt: number }> =
    new Map();
  protected static _paths: Map<
    string,
    { paths: readonly string[]; expiresAt: number }
  > = new Map();
  protected static _canExecuteCache: Map<
    string,
    { result: boolean; expiresAt: number }
  > = new Map();

  /**
   * Create a new Python runner
   *
   * @param `filename` path and filename of Python program module
   * @param `fn` exported Python function within `module` to call
   * @param `env` optional fuzzer environment
   * @param `overrides` optional runner configuration overrides
   */
  constructor(
    filename: string,
    fn: string,
    env?: FuzzEnv,
    overrides: RunnerOverrides = {}
  ) {
    super(fn);
    this._filename = filename;
    this._fn = fn;
    this._env = env;
    this._overrides = overrides;
  } // fn: constructor

  /**
   * Prepares the runner for the start of the test run
   *
   * @returns void
   */
  public async onRunStart(): Promise<void> {
    await super.onRunStart();
    this._killHost();
    this._staticCoverage = undefined;
    if (this._env?.options?.measures?.CoverageMeasure?.enabled !== undefined) {
      this._coverageEnabled =
        this._env.options.measures.CoverageMeasure.enabled;
    }
    this._pythonEnv = PythonRunner.envFor(this._filename);
    await this._getHost();
  } // fn: onRunStart

  /**
   * Run `fn` in `module` with `inputs`
   *
   * @param `inputs` inputs to function
   * @param `timeout` stop and fail after `timeout` ms
   * @param `validators` optional list of validator function names to execute in-host
   * @returns Runner result
   */
  public async run(
    inputs: unknown[],
    timeout: number | undefined = 0,
    validators: string[] = [],
    env?: Record<string, string>,
    repetitions: number = 1
  ): Promise<RunnerResult> {
    const thisSeq = this._seq++;
    if (this._runDepth++ > 0) {
      throw new Error(
        "Internal error: PythonRunner.run calls cannot be interleaved."
      );
    }
    if (!this._pythonEnv) {
      throw new Error("Internal error: cannot 'run' prior to 'runStart'");
    }

    try {
      const host = await this._getHost();
      const typeHints =
        this._env?.function?.getArgDefs().map(getTypeHint) ?? [];

      const debugEnabled = Config.get<boolean>("nanofuzz.debug.runners", false);
      const input: RunnerInput = {
        args: inputs,
        seq: thisSeq,
        repetitions: repetitions ?? 1,
        timeout: timeout ?? 0,
        validators: validators ?? [],
        env: env ?? {},
        typeHints,
        collect: {
          coverageData: this._coverageEnabled ? true : undefined,
          debugData: debugEnabled ? true : undefined,
        },
      };

      const encoded = JSONN.pack(input);
      host.sendMessage(
        Buffer.from(encoded.buffer, encoded.byteOffset, encoded.byteLength)
      );

      const numFunctions = 1 + (validators?.length ?? 0);
      const hostTimeout =
        timeout && timeout > 0 ? timeout * numFunctions + 500 : Infinity;
      const rawResBuf = await host.getResponseBuffer(hostTimeout);
      const hostPayload = JSONN.unpack<unknown>(rawResBuf);

      const expectedCount = repetitions ?? 1;
      let items: RunnerResultItem[] = [];
      let hostSeq = thisSeq;
      if (hostPayload && typeof hostPayload === "object") {
        if ("seq" in hostPayload && typeof hostPayload.seq === "number") {
          hostSeq = hostPayload.seq;
        }
        if ("results" in hostPayload) {
          if (!Array.isArray(hostPayload.results)) {
            this.killHost();
            throw new Error(
              `Runner "${this.name}" did not return valid results array`
            );
          }
          items = hostPayload.results.map((item, idx) => {
            if (!isRunnerResultItem(item)) {
              let resultData: string;
              try {
                resultData = JSON.stringify(item);
              } catch {
                resultData = String(item);
              }
              return {
                tag: "error",
                name: "RunnerError",
                message: `Runner "${this.name}" returned invalid result at index ${idx}: ${resultData}`,
                source: "host",
              };
            }
            if (item.validators) {
              return {
                ...item,
                validators: normalizeValidatorsMap(item.validators),
              };
            }
            return item;
          });
        }
      }

      if (items.length !== expectedCount) {
        this.killHost();
        throw new Error(
          `Runner "${this.name}" IPC contract violation: requested ${expectedCount} repetition(s) but host returned ${items.length}`
        );
      }

      const result: RunnerResult = {
        results: items,
        seq: hostSeq,
        env: {},
      };

      if (result.seq >= 0 && result.seq !== thisSeq) {
        throw new Error(
          `Internal error: RunnerResult seq# does not match RunnerInput`
        );
      }

      // Refresh the dynamic coverage with what this call executed.
      if (!this._coverageEnabled) {
        this._coverageInfo = undefined;
        this._lastRunCoverage = undefined;
      } else {
        if (!this._coverageInfo) {
          this._coverageInfo = {};
        }
        const primary = result.results[0];
        const coverageData = primary?.coverageData;
        const coverageArcs = primary?.coverageArcs;

        if (isRecord(coverageData)) {
          // Clear previous call's dynamic lines and arcs
          for (const filename of Object.keys(this._coverageInfo)) {
            delete this._coverageInfo[filename].lines;
            delete this._coverageInfo[filename].arcs;
          }
          const lastRunCoverage: PythonCoverageMapData = {};
          for (const key of Object.keys(coverageData)) {
            const idx = Number(key);
            const filename =
              !isNaN(idx) && this._pgmFiles && this._pgmFiles[idx] !== undefined
                ? this._pgmFiles[idx]
                : key;
            if (!this._coverageInfo[filename]) {
              this._coverageInfo[filename] = {
                executable: [],
                functions: [],
                branches: [],
              };
            }
            const linesVal = coverageData[key];
            if (isNumberArray(linesVal)) {
              this._coverageInfo[filename].lines = linesVal;
            }
            const arcsVal = isRecord(coverageArcs)
              ? coverageArcs[key]
              : undefined;
            if (isArcArray(arcsVal)) {
              this._coverageInfo[filename].arcs = arcsVal;
            }

            lastRunCoverage[filename] = {
              ...this._coverageInfo[filename],
              lines: this._coverageInfo[filename].lines
                ? [...this._coverageInfo[filename].lines]
                : undefined,
              arcs: this._coverageInfo[filename].arcs
                ? [...this._coverageInfo[filename].arcs]
                : undefined,
            };
          }
          this._lastRunCoverage = lastRunCoverage;
        } else {
          this._lastRunCoverage = undefined;
        }
        this._coverageCallback?.(this._coverageInfo);
      }

      return result;
    } catch (e: unknown) {
      this._killHost();
      if (!isError(e)) {
        throw e;
      }
      if (this._staticCoverage) {
        this._coverageInfo = structuredClone(this._staticCoverage);
      } else {
        this._coverageInfo = undefined;
      }
      this._lastRunCoverage = undefined;
      if (e.name === PutTimeoutName) {
        return { results: [{ tag: "timeout" }], seq: thisSeq, env: {} };
      } else {
        return {
          results: [
            {
              tag: "error",
              name: e.name,
              message: e.message,
              stack: e.stack,
            },
          ],
          seq: thisSeq,
          env: {},
        };
      }
    } finally {
      this._runDepth--;
    }
  } // fn: run

  /**
   * Tears down the runner host at the end of the test run
   *
   * @returns void
   */
  public async onRunEnd(): Promise<void> {
    await super.onRunEnd();
    this._killHost();
    this._pythonEnv = undefined;
  } // fn: onRunEnd

  /**
   * Returns the module/target filename associated with this runner
   */
  public override get filename(): string {
    return this._filename;
  } // get: filename

  /**
   * Returns the current coverage information, if any
   */
  public override get coverageInfo(): PythonCoverageMapData | undefined {
    return this._coverageInfo;
  } // fn: coverageInfo

  /**
   * Returns the single most recent execution's coverage information.
   */
  public override get lastRunCoverage(): PythonCoverageMapData | undefined {
    return this._lastRunCoverage ?? this._coverageInfo;
  } // get: lastRunCoverage

  /**
   * Registers a callback to be invoked with coverage data
   *
   * @param callback the callback to register
   */
  public override onCoverage(callback: (covData: unknown) => void): void {
    this._coverageCallback = callback;
  } // fn: onCoverage

  /**
   * Returns the python environment for a file
   *
   * @param `filename` Python source file in a workspace
   * @returns a python environment
   */
  public static envFor(filename: string): PythonEnv {
    const cached = PythonRunner._envs.get(filename);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.env;
    }

    const pythonEnv: PythonEnv = {
      env: { ...process.env },
      libs: findPythonLibDir(path.dirname(module.filename)),
      paths: [],
      module: pythonModuleFor(filename),
      // The interpreter that VS Code's Python extension uses for the file, or
      // else python3 on PATH (e.g., in the CLI, from an activated virtual
      // environment)
      interpreter: selectedInterpreterFor(filename) ?? "python3",
    };

    // Load .env file if configured
    if (Config.get<boolean>("python.terminal.useEnvFile", false)) {
      const envFile = Config.get<string | undefined>(
        "python.envFile",
        undefined
      );
      if (envFile && fs.existsSync(envFile)) {
        DotEnv.config({ processEnv: pythonEnv.env, path: envFile });
      }
    }

    // Build PYTHONPATH entries for resolving nanofuzz_runtime. The program's
    // own directories do not go on PYTHONPATH: Python searches it before the
    // standard library, even while it starts up, so a module named like a
    // standard library module (e.g., a `logging.py` or an `encodings.py`)
    // would shadow it. Instead, the runner host puts the program's source root
    // on sys.path once it has started (see `PythonModule`).
    const pyPaths: string[] = [];

    const currModuleDir = path.dirname(path.resolve(module.filename));
    const projectRoot = findInAncestor(currModuleDir, "package.json");
    if (projectRoot) {
      const extDir = path.dirname(projectRoot);
      pyPaths.push(path.join(extDir, "build", "extension"));
      pyPaths.push(path.join(extDir, "packages", "runtime", "python", "src"));
    }

    if (pythonEnv.env.PYTHONPATH) {
      pyPaths.push(
        ...pythonEnv.env.PYTHONPATH.split(
          process.platform === "win32" ? ";" : ":"
        ).map((p) => (p ? path.resolve(p) : p))
      );
    }

    const uniquePyPaths = Array.from(
      new Set(pyPaths.filter((p) => p && fs.existsSync(p)))
    );
    pythonEnv.env.PYTHONPATH = uniquePyPaths.join(
      process.platform === "win32" ? ";" : ":"
    );

    pythonEnv.interpreter = PythonRunner.resolveInterpreter(
      pythonEnv.interpreter,
      pythonEnv.env,
      path.dirname(filename)
    );

    // The program's sys.path, as the runner host sets it up
    pythonEnv.paths = Object.freeze([
      pythonEnv.module.sourceRoot,
      ...PythonRunner._pathsFor(pythonEnv),
    ]);

    const frozenEnv = Object.freeze(pythonEnv);
    PythonRunner._envs.set(filename, {
      env: frozenEnv,
      expiresAt: Date.now() + 10000,
    });

    return frozenEnv;
  } // fn: envFor

  /**
   * Returns the syspaths used by the interpreter
   *
   * @param `interpreter` path to python interpreter
   * @returns array of paths
   */
  protected static _pathsFor(pythonEnv: PythonEnv): readonly string[] {
    const interpreter = pythonEnv.interpreter;
    const cached = PythonRunner._paths.get(interpreter);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.paths;
    }

    try {
      // Prints sys.path separated by null characters (`\0`), using nothing but
      // `sys`, which is built into the interpreter: any other module (e.g.,
      // `json`) could be shadowed by one on the search path, such as a
      // `json.py` on the user's PYTHONPATH
      const output = ChildProcess.execFileSync(
        interpreter,
        [
          "-c",
          "import sys; sys.stdout.buffer.write('\\0'.join(sys.path).encode('utf-8', 'surrogateescape'))",
        ],
        { encoding: "utf8", env: pythonEnv.env }
      );
      const paths = Object.freeze(output.split("\0").filter((e) => e !== ""));
      PythonRunner._paths.set(interpreter, {
        paths,
        expiresAt: Date.now() + 10000,
      });
      return paths;
    } catch (_e: unknown) {
      // No interpreter on PATH, or it failed to run
      const paths = Object.freeze([]);
      PythonRunner._paths.set(interpreter, {
        paths,
        expiresAt: Date.now() + 10000,
      });
      return paths;
    }
  } //fn: _pathsFor

  /**
   * Resolves the Python interpreter. If an explicit candidate path is provided
   * (e.g. from VS Code's Python extension), it is used directly.
   *
   * If a generic command name is provided (e.g. "python3" or "python" in CLI mode),
   * resolution checks in order:
   *  1. NANOFUZZ_PYTHON_PATH environment variable override
   *  2. Active shell VIRTUAL_ENV environment variable
   *  3. Virtual environments (.venv, venv, env) in contextDir or cwd ancestor directories
   *  4. System python3 / python on PATH
   *
   * @param candidate Preferred python executable or command (defaults to "python3")
   * @param env Environment variables to use when probing executable
   * @param contextDir Target file directory to begin ancestor virtualenv search
   * @returns Resolved python executable command or path
   */
  public static resolveInterpreter(
    candidate: string = "python3",
    env?: Record<string, string | undefined>,
    contextDir?: string
  ): string {
    const candidates: string[] = [];

    // When candidate is generic ("python3" or "python"), an explicit interpreter was not
    // provided by VS Code (e.g., running via the CLI or headless). Discover the project's
    // virtual environment before falling back to the system interpreter.
    const isGeneric =
      !candidate ||
      candidate === "python3" ||
      candidate === "python" ||
      candidate === "python3.exe" ||
      candidate === "python.exe";

    if (isGeneric) {
      if (process.env.NANOFUZZ_PYTHON_PATH) {
        candidates.push(process.env.NANOFUZZ_PYTHON_PATH);
      }
      if (process.env.VIRTUAL_ENV) {
        const binNames =
          process.platform === "win32" ? ["python.exe"] : ["python3", "python"];
        for (const binName of binNames) {
          const venvBin = path.join(
            process.env.VIRTUAL_ENV,
            process.platform === "win32" ? "Scripts" : "bin",
            binName
          );
          if (fs.existsSync(venvBin)) {
            candidates.push(venvBin);
            break;
          }
        }
      }
      const searchDirs: string[] = [];
      if (contextDir) searchDirs.push(contextDir);
      searchDirs.push(process.cwd());
      for (const dir of searchDirs) {
        const venvPy = findVenvPython(dir);
        if (venvPy && !candidates.includes(venvPy)) {
          candidates.push(venvPy);
        }
      }
    }

    if (candidate) {
      if (candidate.endsWith("python") || candidate.endsWith("python.exe")) {
        const python3Alt = candidate.replace(/python(\.exe)?$/, "python3$1");
        if (process.platform === "win32") {
          candidates.push(candidate, python3Alt);
        } else {
          candidates.push(python3Alt, candidate);
        }
      } else if (
        candidate.endsWith("python3") ||
        candidate.endsWith("python3.exe")
      ) {
        const pythonAlt = candidate.replace(/python3(\.exe)?$/, "python$1");
        if (process.platform === "win32") {
          candidates.push(pythonAlt, candidate);
        } else {
          candidates.push(candidate, pythonAlt);
        }
      } else {
        candidates.push(candidate);
      }
    }

    if (process.platform === "win32") {
      if (!candidates.includes("python")) candidates.push("python");
      if (!candidates.includes("python3")) candidates.push("python3");
    } else {
      if (!candidates.includes("python3")) candidates.push("python3");
      if (!candidates.includes("python")) candidates.push("python");
    }

    for (const bin of candidates) {
      if (PythonRunner.canExecute(bin, env)) {
        return bin;
      }
    }

    return candidate || "python3";
  } // fn: resolveInterpreter

  /**
   * Probes whether a python executable candidate can be spawned successfully.
   * Results are cached to avoid repeated synchronous spawnSync calls.
   */
  public static canExecute(
    bin: string,
    env?: Record<string, string | undefined>
  ): boolean {
    const pathVal = env?.PATH ?? process.env.PATH ?? "";
    const cacheKey = `${bin}:${pathVal}`;
    const cached = PythonRunner._canExecuteCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.result;
    }

    try {
      const res = ChildProcess.spawnSync(bin, ["-c", "import sys"], {
        env: env ?? process.env,
        encoding: "utf8",
      });
      const ok = res.status === 0 && !res.error;
      PythonRunner._canExecuteCache.set(cacheKey, {
        result: ok,
        expiresAt: Date.now() + 10000,
      });
      return ok;
    } catch {
      PythonRunner._canExecuteCache.set(cacheKey, {
        result: false,
        expiresAt: Date.now() + 10000,
      });
      return false;
    }
  } // fn: canExecute

  /**
   * Clears environment and interpreter resolution caches
   */
  public static clearCache(): void {
    PythonRunner._envs.clear();
    PythonRunner._paths.clear();
    PythonRunner._canExecuteCache.clear();
  }

  /**
   * Get the current Python host process (creates a new one if needed)
   */
  protected async _getHost(): Promise<PythonHost> {
    if (this._host !== undefined) {
      if (this._host.isActive) {
        return this._host;
      } else {
        this._host.kill();
        this._host = undefined;
      }
    }

    if (!this._pythonEnv) {
      throw new Error("Internal error: cannot '_getHost' prior to 'runStart'");
    }

    // Find the runner host under three different conditions:
    //  1. Executing within VSCode as /build/extension/extension.js
    //  2. Executing within Node as /build/cli/cli.cjs
    //  3. Executing within Jasmine as /src/fuzzer/runners/PythonRunner.ts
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
        "PythonRunnerHost.py"
      )
    );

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
    if (
      scopeConfig.target.includes("directimports") &&
      fs.existsSync(this._filename)
    ) {
      try {
        const program = ProgramFactory.fromFile(this._filename);
        directPkgs = extractDirectPackages(program.imports);
      } catch {
        // Fall back gracefully if file resolution or parsing fails
      }
    }

    const args = [
      runnerHost,
      this._filename,
      this._pythonEnv.module.name,
      this._fn,
      scopeConfig.target,
      JSON.stringify(directPkgs),
      isRespawn ? "respawn" : String(collectStaticCoverage),
      this._pythonEnv.module.sourceRoot,
    ];

    const host = new PythonHost(
      args,
      path.dirname(module.filename),
      this._pythonEnv
    );

    const hostStartupTimeout = Config.get<number>(
      "nanofuzz.fuzzer.hostStartupTimeout",
      20000
    );

    // a longer timeout tolerance for the host to pre-warm the coverage
    const rawOkBuf = await host.getResponseBuffer(hostStartupTimeout);
    const okcode = JSONN.unpack<unknown>(rawOkBuf);
    if (okcode === "READY") {
      this._host = host;

      // Get the static coverage structure, which the host sends once. The
      // dynamic `lines`/`arcs` are filled in by each `run`.
      const rawCovBuf = await host.getResponseBuffer(hostStartupTimeout);
      const rawCov = JSONN.unpack<unknown>(rawCovBuf);
      if (!isRespawn) {
        const extracted = extractStartupCoverage(rawCov);
        if (extracted) {
          this._coverageInfo = extracted.covInfo;
          this._pgmFiles = extracted.files;
        } else if (isPythonCoverageMapData(rawCov)) {
          this._coverageInfo = rawCov;
          this._pgmFiles = Object.keys(rawCov);
        } else {
          this._coverageInfo = {};
          this._pgmFiles = [];
        }
        this._staticCoverage = structuredClone(this._coverageInfo);
      } else {
        const extracted = extractStartupCoverage(rawCov);
        if (extracted?.files && extracted.files.length > 0) {
          this._pgmFiles = extracted.files;
        }
        if (this._staticCoverage) {
          this._coverageInfo = structuredClone(this._staticCoverage);
        }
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
            : "Python runner host failed to load";
        const err = new Error(message);
        if (typeof okcode.name === "string") {
          err.name = okcode.name;
        }
        if (typeof okcode.stack === "string") {
          err.stack = okcode.stack;
        }
        throw err;
      }
      throw new Error(`PythonHost not ready (okcode: ${String(okcode)})`);
    }
  } // get: host

  /**
   * Kill the current Python host
   */
  public killHost(): void {
    this._killHost();
  } // fn: killHost

  /**
   * Kill the current Python host
   */
  protected _killHost(): void {
    if (this._host !== undefined) {
      this._host.kill();
      this._host = undefined;
    }
  } // fn: _killHost
} // class: PythonRunner

/**
 * Searches for a virtual environment Python executable in ancestor directories.
 *
 * @param startDir the starting directory
 * @returns absolute path to python executable, or null if not found
 */
function findVenvPython(startDir: string): string | null {
  for (const venvName of [".venv", "venv", "env"]) {
    const venvDir = findInAncestor(startDir, venvName);
    if (venvDir) {
      for (const binName of ["python3", "python", "python.exe"]) {
        const binPath = path.join(
          venvDir,
          process.platform === "win32" ? "Scripts" : "bin",
          binName
        );
        if (fs.existsSync(binPath)) {
          return binPath;
        }
      }
    }
  }
  return null;
} // fn: findVenvPython

/**
 * Finds the Python library directory
 *
 * @param dir the starting directory
 * @returns the Python library directory, or null if not found
 */
function findPythonLibDir(dir: string): string | null {
  // Co-located with this module (e.g., as built)
  const vendorDir = path.resolve(path.join(dir, "_nanofuzz_python"));
  if (fs.existsSync(vendorDir)) {
    return vendorDir;
  }

  // Find build folder (e.g., during development)
  const buildFolder = findInAncestor(module.filename, "build");
  if (buildFolder) {
    const buildVendor = path.resolve(
      path.join(buildFolder, "extension", "_nanofuzz_python")
    );
    if (fs.existsSync(buildVendor)) {
      return buildVendor;
    }
  }

  return null;
} // fn: findPythonLibDir

/**
 * The part of the API of VS Code's Python extension (ms-python.python) that
 * NaNofuzz uses
 */
type PythonExtensionApi = {
  environments: {
    getActiveEnvironmentPath(resource?: vscode.Uri): { path: string };
  };
};

/**
 * Returns the interpreter that VS Code's Python extension uses for a file
 * (Python: Select Interpreter), if the extension is active
 *
 * @param `filename` Python source file
 * @returns the interpreter's path; or a command (e.g., `python`), if the
 * extension has not found an interpreter
 */
function selectedInterpreterFor(filename: string): string | undefined {
  const python =
    vscode.extensions.getExtension<PythonExtensionApi>("ms-python.python");
  if (!python?.isActive) {
    return undefined;
  }
  return python.exports.environments.getActiveEnvironmentPath(
    vscode.Uri.file(filename)
  ).path;
} // fn: selectedInterpreterFor

const TEST_FRAMEWORK_PACKAGES = new Set([
  "hypothesis",
  "nanofuzz_runtime",
  "nanofuzz",
  "_nanofuzz_python",
]);

/**
 * Extracts top-level 3rd-party package names directly imported by the program
 * using `program.imports`.
 */
function extractDirectPackages(
  imports: Record<string, ProgramImport>
): string[] {
  const packages = new Set<string>();

  for (const [key, imp] of Object.entries(imports)) {
    const pPath = imp.programPath;
    let isTestFramework = false;
    if (pPath) {
      const normalized = pPath.replace(/\\/g, "/");
      const parts = normalized.split("/");

      if (parts.includes("site-packages") || parts.includes("dist-packages")) {
        const idx = parts.includes("site-packages")
          ? parts.indexOf("site-packages")
          : parts.indexOf("dist-packages");
        if (idx + 1 < parts.length) {
          const pkg = parts[idx + 1];
          if (TEST_FRAMEWORK_PACKAGES.has(pkg.toLowerCase())) {
            isTestFramework = true;
          } else {
            packages.add(pkg);
          }
        }
      }
    }

    if (!isTestFramework) {
      const pkgName = key.replace(/^\*:/, "").split(".")[0];
      if (
        pkgName &&
        !pkgName.startsWith(".") &&
        !TEST_FRAMEWORK_PACKAGES.has(pkgName.toLowerCase())
      ) {
        packages.add(pkgName);
      }
    }
  }

  return Array.from(packages);
} // fn: extractDirectPackages

/**
 * Checks if the argument is a UUID string
 *
 * @param arg the argument definition
 * @returns true if the argument is a UUID string, false otherwise
 */
function isUuidArg(arg: ArgDef): boolean {
  return arg.getTypeRef() === "UUID" && arg.getType() === ArgTag.STRING;
} // fn: isUuidArg

/**
 * Gets the base type hint for the argument
 *
 * @param arg the argument definition
 * @returns the base type hint
 */
function getBaseTypeHint(arg: ArgDef): TypeHint {
  if (isUuidArg(arg)) {
    return "uuid";
  }
  if (
    arg.getType() === ArgTag.BYTES ||
    arg.getTypeRef() === "bytes" ||
    arg.getTypeRef() === "bytearray"
  ) {
    return "bytes";
  }

  switch (arg.getType()) {
    case ArgTag.SET: {
      const [elemChild] = arg.getChildren();
      const elemHint = elemChild ? getTypeHint(elemChild) : "default";
      const typeRef = arg.getTypeRef();
      const baseTypeRef = arg.getBaseTypeRef();
      const isFrozen =
        typeRef === "frozenset" ||
        typeRef === "FrozenSet" ||
        baseTypeRef === "frozenset" ||
        baseTypeRef === "FrozenSet";
      return { kind: "set", element: elemHint, frozenset: isFrozen };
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

    case ArgTag.BIGINT:
    case ArgTag.NUMBER:
      return arg.getOptions().numInteger ? "int" : "float";
    case ArgTag.DICTIONARY: {
      const children = arg.getChildren();
      const keyHint = children[0] ? getTypeHint(children[0]) : "default";
      const valHint = children[1] ? getTypeHint(children[1]) : "default";
      return { kind: "dictionary", key: keyHint, value: valHint };
    }
    case ArgTag.STRING:
    case ArgTag.BOOLEAN:
    case ArgTag.LITERAL:
    case ArgTag.UNRESOLVED:
    default:
      return "default";
  }
} // fn: getBaseTypeHint

/**
 * Gets the type hint for the argument, including array dimensions
 *
 * @param arg the argument definition
 * @returns the type hint
 */
function getTypeHint(arg: ArgDef): TypeHint {
  const dims = arg.getDim();
  let hint: TypeHint = getBaseTypeHint(arg);
  for (let i = 0; i < dims; i++) {
    hint = { kind: "array", element: hint };
  }
  return hint;
} // fn: getTypeHint

/**
 * A branch point: a line with more than one possible exit.
 */
export type BranchInfo = {
  line: number; // the branching line
  exits: BranchExit[]; // every destination it can reach
};

/**
 * One possible exit from a branch. `dest` is the raw arc target, used to match
 * against the arcs actually taken. coverage.py uses non-positive `dest` values
 * to mean "left the enclosing scope"; those have no line of their own, so
 * `line` reports where to display them (the branch line itself).
 */
export type BranchExit = {
  dest: number; // arc target, for matching against `Arc`s
  line: number; // where to display this exit
};

function isNumberArray(val: unknown): val is number[] {
  return Array.isArray(val) && val.every((item) => typeof item === "number");
}

function isArcArray(val: unknown): val is Arc[] {
  return (
    Array.isArray(val) &&
    val.every(
      (item) =>
        Array.isArray(item) &&
        item.length === 2 &&
        typeof item[0] === "number" &&
        typeof item[1] === "number"
    )
  );
}

function extractStartupCoverage(val: unknown):
  | {
      covInfo: PythonCoverageMapData;
      files: string[];
    }
  | undefined {
  if (
    isRecord(val) &&
    "covInfo" in val &&
    isRecord(val.covInfo) &&
    !("executable" in val.covInfo) &&
    "files" in val &&
    Array.isArray(val.files)
  ) {
    const files = val.files.filter((f): f is string => typeof f === "string");
    if (isPythonCoverageMapData(val.covInfo)) {
      return { covInfo: val.covInfo, files };
    }
  }
  return undefined;
} // fn: extractStartupCoverage

export function isPythonCoverageMapData(
  val: unknown
): val is PythonCoverageMapData {
  if (!isRecord(val)) return false;
  const values = Object.values(val);
  if (values.length === 0) return true;
  return values.every(
    (item) =>
      isRecord(item) &&
      "executable" in item &&
      "functions" in item &&
      "branches" in item &&
      Array.isArray(item.executable)
  );
} // fn: isPythonCoverageMapData

export {
  Arc,
  PythonFileCoverageData,
  PythonCoverageMapData,
  RunnerCoverage,
} from "../Types";
export type { PythonEnv } from "./PythonHost";
