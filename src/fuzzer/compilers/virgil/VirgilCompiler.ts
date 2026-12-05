import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import * as ChildProcess from "node:child_process";
import * as JSONN from "../../../Jsonn";
import * as Config from "../../../Config";
import { findInAncestor } from "../../Util";
import { CompilerStaleness } from "../Types";
import { VirgilCompilerError, VirgilCompilerErrorDetails } from "./Types";

export interface VirgilCompilerOptions {
  tmpDir: string;
}

export const defaultVirgilCompilerOptions: VirgilCompilerOptions = {
  tmpDir: path.join(os.tmpdir(), "nanofuzz", "virgil"),
};

export type VirgilCompilationRecord = {
  srcFile: string;
  srcDatetime: string;
  v3cPath: string;
  compiledAt: string;
};

/**
 * Virgil compiler wrapper around v3c.
 */
export class VirgilCompiler {
  protected _moduleFile: string;
  protected _projectPath: string;
  protected _v3cPath?: string;
  protected _options: VirgilCompilerOptions;
  protected static _canExecuteCache: Map<
    string,
    { result: boolean; expiresAt: number }
  > = new Map();

  /**
   * Initializes a VirgilCompiler instance for the given source file.
   *
   * @param fqModulePath Fully-qualified path to the Virgil (.v3) source file
   */
  constructor(fqModulePath: string) {
    this._moduleFile = fqModulePath;

    if (!fs.existsSync(fqModulePath)) {
      throw new Error(`Cannot find module to compile: ${fqModulePath}`);
    }

    this._projectPath = path.dirname(this._moduleFile);
    this._v3cPath = VirgilCompiler.resolveV3c();
    this._options = structuredClone(defaultVirgilCompilerOptions);
  } // constructor

  /**
   * Returns a copy of the compiler configuration options.
   *
   * @returns VirgilCompilerOptions configuration object
   */
  get options(): VirgilCompilerOptions {
    return structuredClone(this._options);
  } // get: options

  /**
   * Returns the fully-qualified path to the Virgil module being compiled.
   *
   * @returns Absolute path to target module
   */
  get moduleFile(): string {
    return this._moduleFile;
  } // get: moduleFile

  /**
   * Returns the directory containing the Virgil source project.
   *
   * @returns Absolute path to containing directory
   */
  get projectPath(): string {
    return this._projectPath;
  } // get: projectPath

  /**
   * Returns the path to the resolved v3c compiler executable.
   *
   * @returns Path to compiler executable or undefined
   */
  get v3cPath(): string | undefined {
    return this._v3cPath;
  } // get: v3cPath

  /**
   * Returns all compiled dependency file paths for staleness checks.
   *
   * @returns Array of file paths this compilation depends on
   */
  public getCompiledDependencies(): string[] {
    return [this._moduleFile];
  } // fn: getCompiledDependencies

  /**
   * Evaluates if the compilation record is out-of-date relative to source files or compiler.
   *
   * @returns CompilerStaleness status code or false if up-to-date
   */
  public isStale(): CompilerStaleness {
    const recordFile = this._getCompilationRecordFilename(this._moduleFile);
    if (!fs.existsSync(recordFile)) {
      return "notcompiled";
    }

    try {
      const record = JSONN.parse<VirgilCompilationRecord>(
        fs.readFileSync(recordFile, "utf8")
      );
      if (!fs.existsSync(this._moduleFile)) {
        return "sourcechanged";
      }
      const currentSrcTime = fs.statSync(this._moduleFile).mtime.toISOString();
      if (record.srcDatetime !== currentSrcTime) {
        return "sourcechanged";
      }
      if (this._v3cPath && record.v3cPath !== this._v3cPath) {
        return "compilerchanged";
      }
      return false;
    } catch {
      return "sourcechanged";
    }
  } // fn: isStale

  /**
   * Synchronously invokes v3c to compile the target Virgil source file.
   *
   * @returns Path to the compiled module file
   * @throws VirgilCompilerError if compilation fails
   */
  public compileSync(): string {
    const v3c = this._v3cPath ?? VirgilCompiler.resolveV3c();
    if (!v3c) {
      throw new VirgilCompilerError(
        "Virgil compiler (v3c) not found in environment",
        {
          inputFile: this._moduleFile,
          v3cCli: "v3c",
        }
      );
    }

    const outDir = path.join(
      this._options.tmpDir,
      crypto
        .createHash("sha256")
        .update(this._moduleFile)
        .digest("hex")
        .slice(0, 16)
    );
    fs.mkdirSync(outDir, { recursive: true });
    const outFile = path.join(outDir, "binary");

    const runtimeV3 = VirgilCompiler.resolveVirgilRuntime();
    const isRuntimeModule =
      path.basename(this._moduleFile) === "nanofuzz_runtime.v3";
    const args = [
      `-output=${outFile}`,
      ...(runtimeV3 && fs.existsSync(runtimeV3) && !isRuntimeModule
        ? [runtimeV3]
        : []),
      this._moduleFile,
    ];
    const cli = `${v3c} ${args.join(" ")}`;

    const res = ChildProcess.spawnSync(v3c, args, {
      cwd: this._projectPath,
      encoding: "utf8",
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    });

    if (res.status !== 0) {
      const errorDetails = parseVirgilCompilerOutput(
        res.stdout ?? "",
        res.stderr ?? "",
        this._moduleFile,
        cli
      );
      throw new VirgilCompilerError(
        errorDetails.output?.[0] ?? "Virgil compilation failed",
        errorDetails
      );
    }

    const compRec = this._newCompilationRecord();
    fs.writeFileSync(
      this._getCompilationRecordFilename(this._moduleFile),
      JSONN.stringify(compRec)
    );

    return this._moduleFile;
  } // fn: compileSync

  /**
   * Compiles the Virgil file asynchronously.
   *
   * @param fqModulePath Optional module path override
   * @returns Promise resolving when compilation completes
   */
  public async compileAsync(
    fqModulePath: string = this._moduleFile
  ): Promise<void> {
    return VirgilCompiler.compileAsync(fqModulePath);
  } // fn: compileAsync

  /**
   * Static helper to compile a Virgil file asynchronously.
   *
   * @param fqModulePath Path of Virgil file to compile
   * @returns Promise resolving when compilation completes
   */
  public static async compileAsync(fqModulePath: string): Promise<void> {
    const compiler = new VirgilCompiler(fqModulePath);
    await new Promise<void>((resolve, reject) => {
      try {
        compiler.compileSync();
        resolve();
      } catch (e) {
        reject(e);
      }
    });
  } // fn: compileAsync

  /**
   * Cleans compiler cache artifacts from the temporary directory.
   *
   * @param tmpDir Cache directory to remove
   */
  public static clean(
    tmpDir: string = defaultVirgilCompilerOptions.tmpDir
  ): void {
    if (fs.existsSync(tmpDir)) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // ignore parallel cleanup collisions
      }
    }
  } // fn: clean

  /**
   * Resolves the path to the v3c executable from configuration, VIRGIL_LOC, or PATH.
   *
   * @param candidate Optional explicit candidate path
   * @param env Environment variables mapping
   * @returns Path to the executable or undefined if not found
   */
  public static resolveV3c(
    candidate?: string,
    env: Record<string, string | undefined> = process.env
  ): string | undefined {
    const configured =
      candidate ??
      Config.get<string | undefined>("nanofuzz.virgil.v3cPath", undefined);

    if (configured) {
      if (configured !== "v3c") {
        return isExecutable(configured) ? configured : undefined;
      }
    }

    // Check VIRGIL_LOC/bin/v3c (prefer v3c-host if available so target-specific options like rt.files are injected)
    const virgilLoc = env["VIRGIL_LOC"];
    if (virgilLoc) {
      const v3cHostInLoc = path.join(virgilLoc, "bin", "v3c-host");
      if (isExecutable(v3cHostInLoc)) {
        return v3cHostInLoc;
      }
      const v3cInLoc = path.join(virgilLoc, "bin", "v3c");
      if (isExecutable(v3cInLoc)) {
        return v3cInLoc;
      }
    }

    // Check system PATH
    const pathVal =
      Object.entries(env).find(([k]) => k.toLowerCase() === "path")?.[1] ?? "";

    const pathDirs = pathVal.split(path.delimiter).filter(Boolean);
    for (const dir of pathDirs) {
      const hostTarget = path.join(dir, "v3c-host");
      if (isExecutable(hostTarget)) {
        return hostTarget;
      }
      const target = path.join(dir, "v3c");
      if (isExecutable(target)) {
        return target;
      }
    }

    // Check ~/.virgil/bin
    const homeDir = os.homedir();
    if (homeDir) {
      const v3cHostInHome = path.join(homeDir, ".virgil", "bin", "v3c-host");
      if (isExecutable(v3cHostInHome)) {
        return v3cHostInHome;
      }
      const v3cInHome = path.join(homeDir, ".virgil", "bin", "v3c");
      if (isExecutable(v3cInHome)) {
        return v3cInHome;
      }
    }

    return undefined;
  } // fn: resolveV3c

  /**
   * Resolves a library file within the Virgil toolchain installation directory.
   *
   * @param relativePath Subpath relative to the Virgil lib directory
   * @param env Environment variables mapping
   * @returns Resolved absolute path or undefined if not found
   */
  public static resolveVirgilLibFile(
    relativePath: string,
    env: Record<string, string | undefined> = process.env
  ): string | undefined {
    const virgilLoc = env["VIRGIL_LOC"];
    if (virgilLoc) {
      const candidate = path.join(virgilLoc, "lib", relativePath);
      if (fs.existsSync(candidate)) return candidate;
    }

    const v3c = VirgilCompiler.resolveV3c(undefined, env);
    if (v3c) {
      const candidate = path.resolve(
        path.dirname(v3c),
        "..",
        "lib",
        relativePath
      );
      if (fs.existsSync(candidate)) return candidate;
    }
    return undefined;
  } // fn: resolveVirgilLibFile

  /**
   * Resolves the nanofuzz_runtime.v3 source file from built extension or development source paths.
   *
   * @returns Path to the nanofuzz_runtime.v3 file, or undefined if not found
   */
  public static resolveVirgilRuntime(): string | undefined {
    const currModuleDir = path.dirname(
      path.resolve(module.filename ?? __dirname)
    );
    const candidates = [
      path.join(__dirname, "nanofuzz_runtime", "nanofuzz_runtime.v3"),
      path.join(currModuleDir, "nanofuzz_runtime", "nanofuzz_runtime.v3"),
    ];

    const pkgRoot = findInAncestor(currModuleDir, "package.json");
    if (pkgRoot) {
      const rootDir = path.dirname(pkgRoot);
      candidates.push(
        path.join(
          rootDir,
          "build",
          "extension",
          "nanofuzz_runtime",
          "nanofuzz_runtime.v3"
        )
      );
    }

    candidates.push(
      path.resolve("./build/extension/nanofuzz_runtime/nanofuzz_runtime.v3")
    );

    for (const c of candidates) {
      if (fs.existsSync(c)) return path.resolve(c);
    }
    return undefined;
  } // fn: resolveVirgilRuntime

  /**
   * Returns the file path for storing the compilation cache record.
   *
   * @param moduleFile Source file path
   * @returns Absolute path to JSON record file
   */
  protected _getCompilationRecordFilename(moduleFile: string): string {
    const hash = crypto.createHash("sha256").update(moduleFile).digest("hex");
    const recordsDir = path.join(this._options.tmpDir, "records");
    fs.mkdirSync(recordsDir, { recursive: true });
    return path.join(recordsDir, `${hash}.json`);
  } // fn: _getCompilationRecordFilename

  /**
   * Generates a new compilation cache record for the current module.
   *
   * @returns VirgilCompilationRecord object
   */
  protected _newCompilationRecord(): VirgilCompilationRecord {
    return {
      srcFile: this._moduleFile,
      srcDatetime: fs.existsSync(this._moduleFile)
        ? fs.statSync(this._moduleFile).mtime.toISOString()
        : "",
      v3cPath: this._v3cPath ?? "",
      compiledAt: new Date().toISOString(),
    };
  } // fn: _newCompilationRecord
} // class: VirgilCompiler

/**
 * Checks whether the given file path exists and is executable.
 *
 * @param filePath Path to check
 * @returns True if executable, false otherwise
 */
function isExecutable(filePath: string): boolean {
  if (!fs.existsSync(filePath)) return false;
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
} // fn: isExecutable

/**
 * Parses compiler error diagnostics from v3c compiler output.
 * Format typically: "<file>:<line>:<col>: <message>"
 *
 * @param stdout Standard output from v3c
 * @param stderr Standard error from v3c
 * @param inputFile Source file that was compiled
 * @param v3cCli Executed compiler command line
 * @returns Structured VirgilCompilerErrorDetails
 */
export function parseVirgilCompilerOutput(
  stdout: string,
  stderr: string,
  inputFile: string,
  v3cCli: string
): VirgilCompilerErrorDetails {
  const combined = `${stderr}\n${stdout}`.trim();
  const lines = combined.split("\n").filter((l) => l.trim().length > 0);
  const diagnostics: NonNullable<VirgilCompilerErrorDetails["diagnostics"]> =
    [];

  const locRegex = /^([^:\n]+):(\d+):(\d+):\s+(.+)$/gm;
  let match: RegExpExecArray | null;

  while ((match = locRegex.exec(combined)) !== null) {
    const file = match[1].trim();
    const line = parseInt(match[2], 10);
    const col = parseInt(match[3], 10);
    const msg = match[4].trim();

    diagnostics.push({
      message: msg,
      level: msg.toLowerCase().startsWith("warning") ? "warning" : "error",
      span: {
        file,
        line,
        col,
      },
      rendered: match[0].trim(),
    });
  }

  return {
    inputFile,
    v3cCli,
    output: lines.length > 0 ? lines : ["Compilation failed"],
    diagnostics: diagnostics.length > 0 ? diagnostics : undefined,
  };
} // fn: parseVirgilCompilerOutput
