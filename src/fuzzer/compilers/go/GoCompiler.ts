import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import * as ChildProcess from "node:child_process";
import * as JSONN from "../../../Jsonn";
import { FuzzStatusUpdater } from "../../Types";
import { findInAncestor } from "../../Util";
import * as Config from "../../../Config";
import { CompilerStaleness } from "../Types";
import {
  GoCompilerError,
  GoCompilerErrorDetails,
  GoCompilerDiagnosticSpan,
} from "./Types";
import { GoProgram } from "../../analysis/go/GoProgram";
import { compileInWorker } from "../CompilerWorkerClient";

/**
 * A Go compiler wrapper for the go toolchain.
 */
export class GoCompiler {
  protected _moduleFile: string;
  protected _projectPath: string;
  protected _goModPath?: string;
  protected _goPath?: string;
  protected _goVersion?: string;
  protected _options: GoCompilerOptions;
  protected static _canExecuteCache: Map<
    string,
    { result: boolean; expiresAt: number }
  > = new Map();

  /**
   * Creates a compiler for a Go source file and captures its project/toolchain.
   *
   * @param fqModulePath Absolute or relative path to the Go source file.
   */
  constructor(fqModulePath: string) {
    this._moduleFile = fqModulePath;

    if (!fs.existsSync(fqModulePath)) {
      throw new Error(`Cannot find module to compile: ${fqModulePath}`);
    }

    this._goModPath = findInAncestor(path.dirname(this._moduleFile), "go.mod");
    this._projectPath = this._goModPath
      ? path.dirname(this._goModPath)
      : path.dirname(this._moduleFile);

    this._goPath = GoCompiler.resolveGo();
    this._goVersion = GoCompiler.getGoVersion(this._goPath);
    this._options = structuredClone(defaultGoCompilerOptions);
  } // fn: constructor

  /** Returns a copy of the active compiler options. */
  public get options(): GoCompilerOptions {
    return structuredClone(this._options);
  } // fn: options

  /** Returns the Go source file being compiled. */
  public get moduleFile(): string {
    return this._moduleFile;
  } // fn: moduleFile

  /** Returns the nearest `go.mod` path, if the source belongs to a module. */
  public get goModPath(): string | undefined {
    return this._goModPath;
  } // fn: goModPath

  /** Returns the working directory used for Go compilation. */
  public get projectPath(): string {
    return this._projectPath;
  } // fn: projectPath

  /** Returns the selected Go executable path, if one was found. */
  public get goPath(): string | undefined {
    return this._goPath;
  } // fn: goPath

  /** Returns the selected Go toolchain version, if it could be determined. */
  public get goVersion(): string | undefined {
    return this._goVersion;
  } // fn: goVersion

  /** Returns the target, project Go sources, and module file used for freshness checks. */
  public getCompiledDependencies(): string[] {
    const deps: string[] = [this._moduleFile];
    const projectFiles = GoProgram.findProjectSourceFiles(this._moduleFile);
    for (const f of projectFiles) {
      if (!deps.includes(f)) {
        deps.push(f);
      }
    }
    if (this._goModPath && !deps.includes(this._goModPath)) {
      deps.push(this._goModPath);
    }
    return deps;
  } // fn: getCompiledDependencies

  /**
   * Checks whether the cached compilation record is missing or out of date.
   *
   * @param inSrcFile Optional alternate source file to check.
   * @returns The staleness reason, or `false` when the compile is current.
   */
  public isStale(inSrcFile?: string): CompilerStaleness {
    const target = inSrcFile ?? this._moduleFile;
    const recFile = this._getCompilationRecordFilename(target);
    if (!fs.existsSync(recFile)) {
      return "notcompiled";
    }

    try {
      const rec = JSONN.parse<GoCompilationRecord>(
        fs.readFileSync(recFile, "utf-8")
      );
      if (!fs.existsSync(rec.binaryPath)) {
        return "notcompiled";
      }

      const binMtime = fs.statSync(rec.binaryPath).mtimeMs;
      for (const dep of rec.dependencies) {
        if (!fs.existsSync(dep)) {
          return "sourcechanged";
        }
        if (fs.statSync(dep).mtimeMs > binMtime) {
          return "sourcechanged";
        }
      }

      if (rec.goVersion && rec.goVersion !== this._goVersion) {
        return "compilerchanged";
      }

      return false;
    } catch {
      return "notcompiled";
    }
  } // fn: isStale

  /**
   * Runs Go validation synchronously and reports compilation progress.
   *
   * @param updateFn Optional callback for compilation status updates.
   * @returns The source file path after successful validation.
   * @throws Error when Go is unavailable or validation fails.
   */
  public compileSync(updateFn: FuzzStatusUpdater = () => {}): string {
    if (!this._goPath || !GoCompiler.canExecute(this._goPath)) {
      throw new Error(
        "No Go compiler found. Please ensure 'go' is installed and available on PATH or configured via nanofuzz.go.goPath."
      );
    }

    updateFn({
      type: "compiling",
      file: this._moduleFile,
    });

    const isModule = this._goModPath !== undefined;
    let cwd: string;
    let args: string[];

    if (isModule) {
      cwd = this._projectPath;
      args = ["vet", "./..."];
    } else {
      fs.mkdirSync(this._options.tmpDir, { recursive: true });
      const runtimeDir = resolveGoRuntimeDir();
      const modContent = `module nanofuzz_standalone_check\n\ngo 1.22\n\nrequire github.com/nanofuzz/runtime v0.0.0\nreplace github.com/nanofuzz/runtime => ${runtimeDir.replace(/\\/g, "/")}\n`;
      fs.writeFileSync(
        path.join(this._options.tmpDir, "go.mod"),
        modContent,
        "utf8"
      );
      cwd = this._options.tmpDir;
      args = ["vet", this._moduleFile];
    }

    const res = ChildProcess.spawnSync(this._goPath, args, {
      cwd,
      encoding: "utf-8",
      maxBuffer: 20 * 1024 * 1024,
    });

    if (res.status !== 0) {
      const stderr = res.stderr || res.stdout || "Go build failed";
      throw parseGoCompilerErrors(
        stderr,
        this._moduleFile,
        [this._goPath, ...args].join(" ")
      );
    }

    return this._moduleFile;
  } // fn: compileSync

  /**
   * Validates this compiler's source file asynchronously.
   *
   * @param fqModulePath Optional alternate Go source file to validate.
   */
  public async compileAsync(
    fqModulePath: string = this._moduleFile
  ): Promise<void> {
    return GoCompiler.compileAsync(fqModulePath);
  } // fn: compileAsync

  /**
   * Creates a compiler and asynchronously validates a Go source file.
   *
   * @param fqModulePath Path to the Go source file.
   */
  public static async compileAsync(fqModulePath: string): Promise<void> {
    return compileInWorker(
      fqModulePath,
      (message) =>
        new GoCompilerError(message.errorMessage, {
          ...message.details,
          inputFile: message.details?.inputFile ?? fqModulePath,
        })
    );
  } // fn: compileAsync

  /**
   * Removes cached Go compiler artifacts.
   *
   * @param cacheDir Directory to remove; defaults to the compiler cache.
   */
  public static clean(
    cacheDir: string = defaultGoCompilerOptions.tmpDir
  ): void {
    if (fs.existsSync(cacheDir)) {
      try {
        fs.rmSync(cacheDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    }
  } // fn: clean

  /**
   * Resolves a usable Go executable from an override, configuration, or PATH.
   *
   * @param customPath Optional executable path to try first.
   * @returns The executable path, or `undefined` when Go is unavailable.
   */
  public static resolveGo(customPath?: string): string | undefined {
    if (customPath && GoCompiler.canExecute(customPath)) {
      return customPath;
    }

    const cfgPath = Config.get<string>("nanofuzz.go.goPath", "go");
    if (cfgPath && cfgPath !== "go" && GoCompiler.canExecute(cfgPath)) {
      return cfgPath;
    }

    const candidates = [
      "go",
      "/opt/homebrew/bin/go",
      "/usr/local/bin/go",
      "/usr/bin/go",
    ];

    for (const c of candidates) {
      if (GoCompiler.canExecute(c)) {
        return c;
      }
    }

    return undefined;
  } // fn: resolveGo

  /**
   * Reads the version string reported by a Go executable.
   *
   * @param goPath Optional Go executable path.
   * @returns The version, or `undefined` when it cannot be read.
   */
  public static getGoVersion(goPath?: string): string | undefined {
    if (!goPath) return undefined;
    try {
      const res = ChildProcess.spawnSync(goPath, ["version"], {
        encoding: "utf-8",
        timeout: 3000,
      });
      if (res.status === 0 && res.stdout) {
        const match = /go version\s+([^\s]+)/.exec(res.stdout);
        return match ? match[1] : res.stdout.trim();
      }
    } catch {
      // ignore
    }
    return undefined;
  } // fn: getGoVersion

  /**
   * Checks whether an executable responds successfully to `go version`.
   *
   * @param binaryPath Executable path to probe.
   * @returns `true` when the executable can be run as a Go toolchain.
   */
  public static canExecute(binaryPath?: string): boolean {
    if (!binaryPath) return false;
    const now = Date.now();
    const cached = GoCompiler._canExecuteCache.get(binaryPath);
    if (cached && cached.expiresAt > now) {
      return cached.result;
    }

    try {
      const res = ChildProcess.spawnSync(binaryPath, ["version"], {
        encoding: "utf-8",
        timeout: 3000,
      });
      const result = res.status === 0;
      GoCompiler._canExecuteCache.set(binaryPath, {
        result,
        expiresAt: now + 30000,
      });
      return result;
    } catch {
      GoCompiler._canExecuteCache.set(binaryPath, {
        result: false,
        expiresAt: now + 30000,
      });
      return false;
    }
  } // fn: canExecute

  /**
   * Gets the cache-record path for a source file.
   *
   * @param moduleFile Go source file used to identify the record.
   * @returns The path to the corresponding compilation record.
   */
  protected _getCompilationRecordFilename(moduleFile: string): string {
    const dir = path.join(
      fs.realpathSync(os.tmpdir()),
      "nanofuzz",
      "go",
      "records"
    );
    fs.mkdirSync(dir, { recursive: true });
    const safeName = path.basename(moduleFile).replace(/[^a-zA-Z0-9_-]/g, "_");
    return path.join(dir, `${safeName}.record.json`);
  } // fn: _getCompilationRecordFilename
} // class: GoCompiler

/**
 * Converts Go compiler output into a structured compiler error.
 *
 * @param output Combined Go compiler diagnostics.
 * @param inputFile Source file being compiled.
 * @param commandCli Optional command line used for compilation.
 * @returns A compiler error containing rendered output and parsed diagnostics.
 */
export function parseGoCompilerErrors(
  output: string,
  inputFile: string,
  commandCli?: string
): GoCompilerError {
  const lines = output.split(/\r?\n/);
  const diagnostics: Array<{
    message: string;
    level?: string;
    span?: GoCompilerDiagnosticSpan;
    rendered?: string;
  }> = [];

  const errorRegex = /^([^:\n]+):(\d+):(\d+):\s*(.*)$/;

  for (const line of lines) {
    const match = errorRegex.exec(line.trim());
    if (match) {
      const file = match[1];
      const lineNum = parseInt(match[2], 10);
      const colNum = parseInt(match[3], 10);
      const message = match[4];
      diagnostics.push({
        message,
        level: "error",
        span: {
          file,
          line: lineNum,
          col: colNum,
        },
        rendered: line,
      });
    }
  }

  const details: GoCompilerErrorDetails = {
    inputFile,
    commandCli,
    output: lines,
    diagnostics,
  };

  return new GoCompilerError(
    diagnostics.length > 0
      ? `Go compilation failed with ${diagnostics.length} error(s)`
      : `Go compilation failed: ${output.trim()}`,
    details
  );
} // fn: parseGoCompilerErrors

/**
 * Resolves the Go runtime module from the current bundle or generated build tree.
 * @returns Absolute path to the runtime module containing `go.mod`.
 * @throws Error when the runtime module is missing from the expected build path.
 */
export function resolveGoRuntimeDir(): string {
  const bundled = path.resolve(__dirname, "..", "runtime", "go");
  if (fs.existsSync(path.join(bundled, "go.mod"))) return bundled;

  const sourceEntrypoint = path.resolve(__dirname, "../../../extension.ts");
  if (fs.existsSync(sourceEntrypoint)) {
    const generatedBuild = path.resolve(
      __dirname,
      "../../../../build/runtime/go"
    );
    if (fs.existsSync(path.join(generatedBuild, "go.mod"))) {
      return generatedBuild;
    }
  }

  throw new Error(`Could not find the bundled Go runtime at ${bundled}`);
} // fn: resolveGoRuntimeDir

export type GoCompilerOptions = {
  buildFlags?: string[];
  tmpDir: string;
};

type GoCompilationRecord = {
  moduleFile: string;
  binaryPath: string;
  dependencies: string[];
  goVersion?: string;
  compiledAt: string;
};

export const defaultGoCompilerOptions: GoCompilerOptions = {
  buildFlags: [],
  tmpDir: path.join(fs.realpathSync(os.tmpdir()), "nanofuzz", "go"),
};
