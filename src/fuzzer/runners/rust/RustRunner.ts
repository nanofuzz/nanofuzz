import fs from "node:fs";
import { AbstractRunner } from "../AbstractRunner";
import {
  CoverageHitsMap,
  RunnerInput,
  RunnerOverrides,
  RunnerResult,
} from "../Types";
import { isCoverageHitsMap } from "../../measures/CoverageMeasure";
import { FuzzEnv } from "../../Types";
import { isError, normalizePathForKey } from "../../Util";
import * as Config from "../../../Config";
import * as JSONN from "../../../Jsonn";
import { PutTimeoutName } from "../AbstractHost";
import { RustHost } from "./RustHost";
import { buildRustHarness } from "./RustHarness";
import { getSanitizerAdapter } from "./sanitizers/Registry";
import { RustCompiler } from "../../compilers/rust/RustCompiler";

/**
 * Test runner for compiled Rust targets.
 */
export class RustRunner extends AbstractRunner {
  protected _filename: string;
  protected _fn: string;
  protected _env: FuzzEnv | undefined;
  protected _overrides: RunnerOverrides;
  protected _runtimeCratePath: string;
  protected _host: RustHost | undefined = undefined;
  protected _sanitizerName: string = "none";
  protected _harnessBinary: string | undefined = undefined;
  protected _harnessDir: string | undefined = undefined;
  protected _coverageInfo?: CoverageHitsMap = undefined;
  protected _pgmFiles: string[] = [];
  protected _coverageEnabled = true;
  protected _abortSimulation?: {
    stderr: string;
    exitCode: number;
    requestsBeforeAbort: number;
  };

  constructor(
    filename: string,
    fn: string,
    env?: FuzzEnv,
    overrides: RunnerOverrides = {},
    runtimeCratePath: string = RustCompiler.getRuntimeCratePath()
  ) {
    super(fn);
    this._filename = filename;
    this._fn = fn;
    this._env = env;
    this._overrides = overrides;
    this._runtimeCratePath = runtimeCratePath;
  } // constructor

  /**
   * Prepares the runner and compiles the harness at the start of a fuzz run.
   */
  public override async onRunStart(): Promise<void> {
    await super.onRunStart();
    this.killHost();
    if (this._env?.options?.measures?.CoverageMeasure?.enabled !== undefined) {
      this._coverageEnabled =
        this._env.options.measures.CoverageMeasure.enabled;
    }
    this._sanitizerName = Config.get<string>("nanofuzz.rust.sanitizer", "none");
    const { binaryPath, harnessDir, staticCov, staticCovMap } =
      buildRustHarness(
        this._filename,
        this._fn,
        this._runtimeCratePath,
        this._env,
        undefined,
        this._sanitizerName
      );
    this._harnessBinary = binaryPath;
    this._harnessDir = harnessDir;
    const realFile = fs.existsSync(this._filename)
      ? fs.realpathSync(this._filename)
      : this._filename;
    const allStaticCov = staticCovMap ?? { [realFile]: staticCov };
    this._coverageInfo = { ...allStaticCov };
    for (const [fPath, sCov] of Object.entries(allStaticCov)) {
      const normKey = normalizePathForKey(fPath);
      if (normKey !== fPath) {
        this._coverageInfo[normKey] = sCov;
      }
    }
    this._pgmFiles = Object.keys(allStaticCov);
    await this._getHost();
  } // fn: onRunStart

  public async run(
    inputs: unknown[],
    timeout: number | undefined = 0,
    validators: string[] = [],
    env?: Record<string, string>,
    repetitions: number = 1
  ): Promise<RunnerResult> {
    if (repetitions <= 1) {
      const result = await super.run(
        inputs,
        timeout,
        validators,
        env,
        repetitions
      );
      if (hasTimedOutResult(result.results)) {
        this.recordRestart("timeout");
        this.killHost();
      }
      return result;
    }

    const results: RunnerResult["results"] = [];
    let seq = -1;
    let runTime = 0;
    for (let repetition = 0; repetition < repetitions; repetition++) {
      const result = await super.run(inputs, timeout, validators, env, 1);
      if (repetition === 0) {
        seq = result.seq;
      }
      results.push(...result.results);
      runTime += result.runTime;
      if (hasTimedOutResult(result.results)) {
        this.recordRestart("timeout");
        this.killHost();
      }
    }
    return { results, seq, runTime, env: {} };
  } // fn: run

  protected override _encodeRunInput(input: RunnerInput): Buffer {
    const encoded = JSONN.pack(input);
    return Buffer.from(encoded.buffer, encoded.byteOffset, encoded.byteLength);
  } // fn: _encodeRunInput

  protected override _decodeRunOutput(buffer: Buffer): unknown {
    return JSONN.unpack<unknown>(buffer);
  } // fn: _decodeRunOutput

  protected override async _beforeSend(host: RustHost): Promise<void> {
    if (!this._abortSimulation) {
      return;
    }
    const simulation = this._abortSimulation;
    if (simulation.requestsBeforeAbort > 0) {
      simulation.requestsBeforeAbort--;
      return;
    }
    this._abortSimulation = undefined;
    host.appendStderrForTest(simulation.stderr);
    throw new Error(
      `Host exited unexpectedly (exit code: ${simulation.exitCode}, stderr: ${simulation.stderr})`
    );
  } // fn: _beforeSend

  protected override async _handleRunError(
    error: unknown,
    seq: number
  ): Promise<RunnerResult> {
    const hostStderr = this._host?.stderr ?? "";
    const hostExitCode = this._host?.exitCode ?? null;
    this.killHost();
    if (!isError(error)) {
      throw error;
    }
    if (error.name === PutTimeoutName) {
      this.recordRestart("timeout");
      return { results: [{ tag: "timeout" }], seq, runTime: 0, env: {} };
    }
    this.recordRestart("crash");
    const diag = getSanitizerAdapter(this._sanitizerName).parseAbort(
      hostStderr,
      hostExitCode
    );
    if (diag) {
      return {
        results: [
          {
            tag: "error",
            name: diag.name,
            message: diag.summary,
            stack: diag.stack ?? diag.rawReport,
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
   * Internal getter for the runner's host process.
   */
  protected override async _getHost(): Promise<RustHost> {
    if (this._host && this._host.isActive) {
      return this._host;
    }

    if (!this._harnessBinary) {
      this._sanitizerName = Config.get<string>(
        "nanofuzz.rust.sanitizer",
        "none"
      );
      const { binaryPath, harnessDir, staticCov, staticCovMap } =
        buildRustHarness(
          this._filename,
          this._fn,
          this._runtimeCratePath,
          this._env,
          undefined,
          this._sanitizerName
        );
      this._harnessBinary = binaryPath;
      this._harnessDir = harnessDir;
      const realFile = fs.existsSync(this._filename)
        ? fs.realpathSync(this._filename)
        : this._filename;
      const allStaticCov = staticCovMap ?? { [realFile]: staticCov };
      this._coverageInfo = { ...allStaticCov };
      for (const [fPath, sCov] of Object.entries(allStaticCov)) {
        const normKey = normalizePathForKey(fPath);
        if (normKey !== fPath) {
          this._coverageInfo[normKey] = sCov;
        }
      }
      this._pgmFiles = Object.keys(allStaticCov);
    }

    const sanitizerAdapter = getSanitizerAdapter(this._sanitizerName);
    const hostEnv = sanitizerAdapter.configureHostEnv(process.env);
    const host = new RustHost(
      this._harnessBinary,
      [],
      this._harnessDir,
      hostEnv
    );
    const hostStartupTimeout = Config.get<number>(
      "nanofuzz.fuzzer.hostStartupTimeout",
      20000
    );

    const rawOkBuf = await host.getResponseBuffer(hostStartupTimeout);
    const okcode = JSONN.unpack<string>(rawOkBuf);
    if (okcode === "READY") {
      this._host = host;
      // Consume initial static coverage handshake message
      const rawCovBuf = await host.getResponseBuffer(hostStartupTimeout);
      try {
        const rawCov = JSONN.unpack<unknown>(rawCovBuf);
        if (isCoverageHitsMap(rawCov) && Object.keys(rawCov).length > 0) {
          this._coverageInfo = rawCov;
          this._pgmFiles = Object.keys(rawCov);
        }
      } catch {
        // Fall back to pre-calculated static coverage
      }
      return host;
    } else {
      host.kill();
      throw new Error(`Rust runner host failed to start: ${okcode}`);
    }
  } // fn: _getHost

  /**
   * Returns the module filename associated with this runner.
   */
  public override get filename(): string {
    return this._filename;
  } // get: filename

  /**
   * Returns the current coverage information, if any.
   */
  public override get coverageInfo(): CoverageHitsMap | undefined {
    return this._coverageInfo;
  } // get: coverageInfo

  /**
   * Kills the running host process if active.
   */
  public killHost(): void {
    if (this._host) {
      this._host.kill();
      this._host = undefined;
    }
  } // fn: killHost

  /**
   * Returns the PID of the spawned Rust host process if running.
   */
  public override get pid(): number | undefined {
    return this._host?.pid;
  } // get: pid

  /**
   * Cleans up the host process after test execution finishes.
   */
  public override async onRunEnd(): Promise<void> {
    await super.onRunEnd();
    this.killHost();
  } // fn: onRunEnd

  /**
   * Sets the active sanitizer name for testing without reading global configuration.
   *
   * @param name Sanitizer name identifier (e.g. "borrow", "none")
   */
  public setSanitizerNameForTest(name: string): void {
    this._sanitizerName = name;
  } // fn: setSanitizerNameForTest

  /**
   * Sets mock abort simulation details for testing crash recovery without exposing host.
   *
   * @param stderr Diagnostic error output to simulate on the active host
   * @param exitCode Exit code to simulate (default 134 for SIGABRT)
   */
  public simulateHostAbortForTest(
    stderr: string,
    exitCode: number = 134,
    requestsBeforeAbort: number = 0
  ): void {
    this._abortSimulation = { stderr, exitCode, requestsBeforeAbort };
  } // fn: simulateHostAbortForTest
} // class: RustRunner

function hasTimedOutResult(results: RunnerResult["results"]): boolean {
  return results.some(
    (item) =>
      item.tag === "timeout" ||
      Object.values(item.validators ?? {}).some(
        (validator) => validator.tag === "timeout"
      )
  );
} // fn: hasTimedOutResult
