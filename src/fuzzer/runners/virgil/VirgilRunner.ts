import fs from "node:fs";
import { AbstractRunner } from "../AbstractRunner";
import { PutTimeoutName } from "../AbstractHost";
import {
  CoverageHitsMap,
  RunnerInput,
  RunnerOverrides,
  RunnerResult,
} from "../Types";
import { FuzzEnv } from "../../Types";
import { normalizePathForKey } from "../../Util";
import * as Config from "../../../Config";
import * as JSONN from "../../../Jsonn";
import { VirgilHost } from "./VirgilHost";
import { buildVirgilHarness } from "./VirgilHarness";

/**
 * Test runner for compiled Virgil targets.
 */
export class VirgilRunner extends AbstractRunner {
  protected _filename: string;
  protected _fn: string;
  protected _env: FuzzEnv | undefined;
  protected _overrides: RunnerOverrides;
  protected _host: VirgilHost | undefined = undefined;
  protected _harnessBinary: string | undefined = undefined;
  protected _harnessDir: string | undefined = undefined;
  protected _compileError?: Error;
  protected _coverageInfo?: CoverageHitsMap = undefined;
  protected _pgmFiles: string[] = [];
  protected _coverageEnabled = true;

  /**
   * Constructs a new VirgilRunner for the given module file and target function.
   *
   * @param filename Absolute path to the Virgil source file
   * @param fn Target function name
   * @param env Fuzzing environment configuration
   * @param overrides Execution overrides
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
  } // constructor

  /**
   * Initializes compilation and static coverage mapping before executing test batches.
   *
   * @returns Promise resolving when startup preparations complete
   */
  public override async onRunStart(): Promise<void> {
    await super.onRunStart();
    this.killHost();

    if (this._env?.options?.measures?.CoverageMeasure?.enabled !== undefined) {
      this._coverageEnabled =
        this._env.options.measures.CoverageMeasure.enabled;
    }

    const { binaryPath, harnessDir, staticCov, staticCovMap, compileError } =
      buildVirgilHarness(this._filename, this._fn, this._env);

    this._harnessBinary = binaryPath;
    this._harnessDir = harnessDir;
    this._compileError = compileError;

    const realFile = fs.existsSync(this._filename)
      ? fs.realpathSync(this._filename)
      : this._filename;
    const allStaticCov = staticCovMap ?? { [realFile]: staticCov };
    this._coverageInfo = { ...allStaticCov };
    this._coverageInfo[this._filename] = staticCov;
    this._coverageInfo[this._filename.replace(/\\/g, "/")] = staticCov;
    this._coverageInfo[realFile] = staticCov;
    this._coverageInfo[realFile.replace(/\\/g, "/")] = staticCov;

    for (const [fPath, sCov] of Object.entries(allStaticCov)) {
      const normKey = normalizePathForKey(fPath);
      if (normKey !== fPath) {
        this._coverageInfo[normKey] = sCov;
      }
    }
    this._pgmFiles = Object.keys(allStaticCov);

    if (fs.existsSync(this._harnessBinary)) {
      await this._getHost();
    }
  } // fn: onRunStart

  /**
   * Executes a single test case input or repeated iterations against the Virgil host.
   *
   * @param inputs Array of input argument values
   * @param timeout Execution timeout in milliseconds (0 for unlimited)
   * @param validators Array of companion property validator function names
   * @param env Optional environment variable overrides
   * @param repetitions Number of repetitions to run in batch
   * @returns RunnerResult containing outcome tag, return values, errors, or timeouts
   */
  public async run(
    inputs: unknown[],
    timeout: number | undefined = 0,
    validators: string[] = [],
    env?: Record<string, string>,
    repetitions: number = 1
  ): Promise<RunnerResult> {
    return super.run(inputs, timeout, validators, env, repetitions);
  } // fn: run

  protected override _encodeRunInput(input: RunnerInput): Buffer {
    const encoded = JSONN.pack(input);
    return Buffer.from(encoded.buffer, encoded.byteOffset, encoded.byteLength);
  } // fn: _encodeRunInput

  protected override _decodeRunOutput(buffer: Buffer): unknown {
    return JSONN.unpack<unknown>(buffer);
  } // fn: _decodeRunOutput

  protected override async _handleRunError(
    error: unknown,
    seq: number
  ): Promise<RunnerResult> {
    const hostStderr = this._host?.stderr ?? "";
    const hostExitCode = this._host?.exitCode ?? null;
    this.killHost();
    if (!(error instanceof Error)) {
      throw error;
    }
    if (error.name === PutTimeoutName || error.message === "PutTimeout") {
      this.recordRestart("timeout");
      return { results: [{ tag: "timeout" }], seq, runTime: 0, env: {} };
    }
    if (hostStderr.includes("UnsatisfiedAssumption")) {
      return {
        results: [{ tag: "skip", message: hostStderr.trim() }],
        seq,
        runTime: 0,
        env: {},
      };
    }
    this.recordRestart("crash");
    if (
      hostStderr.trim().length > 0 ||
      (hostExitCode !== null && hostExitCode !== 0)
    ) {
      return {
        results: [
          {
            tag: "error",
            name: "Panic",
            message:
              hostStderr.trim() || `Process exited with code ${hostExitCode}`,
            stack: hostStderr.trim(),
            source: "put",
          },
        ],
        seq,
        runTime: 0,
        env: {},
      };
    }
    return {
      results: [
        {
          tag: "error",
          name: error.name,
          message: error.message,
          stack: error.stack,
        },
      ],
      seq,
      runTime: 0,
      env: {},
    };
  } // fn: _handleRunError

  /**
   * Spawns or returns the active Virgil runner host process.
   *
   * @returns Active VirgilHost instance ready for execution requests
   */
  protected override async _getHost(): Promise<VirgilHost> {
    if (this._host && this._host.isActive) {
      return this._host;
    }

    if (!this._harnessBinary || !fs.existsSync(this._harnessBinary)) {
      const { binaryPath, harnessDir, compileError } = buildVirgilHarness(
        this._filename,
        this._fn,
        this._env
      );
      this._harnessBinary = binaryPath;
      this._harnessDir = harnessDir;
      this._compileError = compileError;
    }

    if (!fs.existsSync(this._harnessBinary)) {
      if (this._compileError) {
        throw this._compileError;
      }
      throw new Error(
        `Virgil runner host binary not found: ${this._harnessBinary}`
      );
    }

    const host = new VirgilHost(this._harnessBinary, [], this._harnessDir);
    const hostStartupTimeout = Config.get<number>(
      "nanofuzz.fuzzer.hostStartupTimeout",
      20000
    );

    const rawOkBuf = await host.getResponseBuffer(hostStartupTimeout);
    const okcode = JSONN.unpack<string>(rawOkBuf);
    if (okcode === "READY") {
      this._host = host;
      return host;
    }

    host.kill();
    throw new Error(`Virgil runner host failed to start: ${okcode}`);
  } // fn: _getHost

  /**
   * Returns the path to the target source file being executed.
   *
   * @returns Absolute path to target source file
   */
  public override get filename(): string {
    return this._filename;
  } // get: filename

  /**
   * Returns static coverage structural metadata across all monitored files.
   *
   * @returns CoverageHitsMap mapping file paths to static branch/stmt metadata
   */
  public override get coverageInfo(): CoverageHitsMap | undefined {
    return this._coverageInfo;
  } // get: coverageInfo

  /**
   * Terminates the active runner host process and releases its process resources.
   */
  public killHost(): void {
    if (this._host) {
      this._host.kill();
      this._host = undefined;
    }
  } // fn: killHost

  /**
   * Cleans up runner host execution sessions and temporary processes on suite completion.
   *
   * @returns Promise resolving when host cleanup completes
   */
  public override async onRunEnd(): Promise<void> {
    await super.onRunEnd();
    this.killHost();
  } // fn: onRunEnd
} // class: VirgilRunner
