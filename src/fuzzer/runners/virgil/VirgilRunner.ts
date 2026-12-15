import fs from "node:fs";
import { AbstractRunner } from "../AbstractRunner";
import { PutTimeoutName } from "../AbstractHost";
import {
  RunnerInput,
  RunnerOverrides,
  RunnerResult,
  RunnerResultItem,
  ValidatorResult,
} from "../Types";
import { isRunnerResultItem, normalizeValidatorsMap } from "../Util";
import { CoverageMapData } from "istanbul-lib-coverage";
import { isRecordOfFileCoverageData } from "../../measures/CoverageMeasure";
import { FuzzEnv } from "../../Types";
import { isError, normalizePathForKey } from "../../Util";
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
  protected _seq = 0;
  protected _harnessBinary: string | undefined = undefined;
  protected _harnessDir: string | undefined = undefined;
  protected _compileError?: Error;
  protected _coverageInfo?: CoverageMapData = undefined;
  protected _staticCoverage?: CoverageMapData = undefined;
  protected _lastRunCoverage?: CoverageMapData = undefined;
  protected _pgmFiles: string[] = [];
  protected _coverageEnabled = true;
  protected _coverageCallback?: (covData: unknown) => void;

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
    this._staticCoverage = undefined;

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
    this._staticCoverage = structuredClone(this._coverageInfo);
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
    const thisSeq = this._seq++;
    let host: VirgilHost | undefined;

    try {
      host = await this._getHost();

      const input: RunnerInput = {
        seq: thisSeq,
        args: inputs,
        repetitions: repetitions ?? 1,
        timeout: timeout ?? 0,
        validators: validators ?? [],
        env: env ?? {},
      };

      const encoded = JSONN.pack(input);
      host.sendMessage(
        Buffer.from(encoded.buffer, encoded.byteOffset, encoded.byteLength)
      );

      const numFunctions = 1 + (validators?.length ?? 0);
      const hostTimeout =
        timeout && timeout > 0 ? timeout * numFunctions + 500 : Infinity;
      const rawResBuf = await host.getResponseBuffer(hostTimeout);
      const hostPayload: unknown = JSONN.unpack(rawResBuf);

      let rawResults: unknown[];
      if (
        typeof hostPayload === "object" &&
        hostPayload !== null &&
        "results" in hostPayload &&
        Array.isArray(hostPayload.results)
      ) {
        rawResults = hostPayload.results;
      } else if (isRunnerResultItem(hostPayload)) {
        rawResults = [hostPayload];
      } else {
        this.killHost();
        throw new Error(
          `Runner "${this.name}" did not return valid results array`
        );
      }

      const seq =
        typeof hostPayload === "object" &&
        hostPayload !== null &&
        "seq" in hostPayload &&
        typeof hostPayload.seq === "number"
          ? hostPayload.seq
          : thisSeq;
      const hostValidators =
        typeof hostPayload === "object" &&
        hostPayload !== null &&
        "validators" in hostPayload &&
        hostPayload.validators
          ? normalizeValidatorsMap(hostPayload.validators)
          : undefined;

      // Ingest dynamic coverage data
      const rawCovData =
        (typeof hostPayload === "object" &&
        hostPayload !== null &&
        "coverageData" in hostPayload
          ? hostPayload.coverageData
          : undefined) ??
        (Array.isArray(rawResults) && isRunnerResultItem(rawResults[0])
          ? rawResults[0].coverageData
          : undefined);

      if (this._coverageEnabled && this._coverageInfo) {
        if (rawCovData && isRecordOfFileCoverageData(rawCovData)) {
          this._lastRunCoverage = rawCovData;
          for (const fileKey of Object.keys(rawCovData)) {
            const fileCov = rawCovData[fileKey];
            const normKey = normalizePathForKey(fileKey);
            const target =
              this._coverageInfo[normKey] ?? this._coverageInfo[fileKey];
            if (target) {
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
          this._coverageCallback?.(rawCovData);
        }
      }

      let results: RunnerResultItem[] = rawResults.map((item, idx) => {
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
        const itemCov = item.coverageData ?? rawCovData;
        const vals = item.validators
          ? normalizeValidatorsMap(item.validators)
          : hostValidators;
        return {
          ...item,
          ...(itemCov ? { coverageData: itemCov } : {}),
          ...(vals ? { validators: vals } : {}),
        };
      });

      if (results.length === 0) {
        results = [
          {
            tag: "error",
            name: "UnknownVirgilRunnerError",
            message: "Invalid response from host",
          },
        ];
      }

      return {
        results,
        seq,
        env: {},
      };
    } catch (e: unknown) {
      const activeHost = host ?? this._host;
      const hostStderr = activeHost ? activeHost.stderr : "";
      const hostExitCode = activeHost ? activeHost.exitCode : null;
      this.killHost();

      if (e instanceof Error) {
        if (e.name === PutTimeoutName || e.message === "PutTimeout") {
          let timeoutValidators: Record<string, ValidatorResult> | undefined;
          if (validators && validators.length > 0) {
            try {
              const freshHost = await this._getHost();
              const vReq = {
                cmd: "validate_timeout",
                seq: thisSeq,
                args: inputs,
                repetitions: 1,
                validators: validators ?? [],
              };
              const vPacked = JSONN.pack(vReq);
              freshHost.sendMessage(
                Buffer.from(
                  vPacked.buffer,
                  vPacked.byteOffset,
                  vPacked.byteLength
                )
              );
              const vResBuf = await freshHost.getResponseBuffer(3000);
              const vPayload = JSONN.unpack<RunnerResult>(vResBuf);
              timeoutValidators = vPayload.results?.[0]?.validators
                ? normalizeValidatorsMap(vPayload.results[0].validators)
                : undefined;
            } catch (err: unknown) {
              this.killHost();
              const errMsg = isError(err) ? err.message : String(err);
              timeoutValidators = {};
              for (const vName of validators) {
                timeoutValidators[vName] = {
                  tag:
                    isError(err) &&
                    (err.name === PutTimeoutName ||
                      err.message === "PutTimeout")
                      ? "timeout"
                      : "error",
                  message: errMsg,
                };
              }
            }
          }
          return {
            results: [
              {
                tag: "timeout",
                ...(timeoutValidators ? { validators: timeoutValidators } : {}),
              },
            ],
            seq: thisSeq,
            env: {},
          };
        }

        if (hostStderr.includes("UnsatisfiedAssumption")) {
          return {
            results: [
              {
                tag: "skip",
                message: hostStderr.trim(),
              },
            ],
            seq: thisSeq,
            env: {},
          };
        }

        // If the process crashed/aborted with stderr or non-zero exit, capture as PUT panic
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
                  hostStderr.trim() ||
                  `Process exited with code ${hostExitCode}`,
                stack: hostStderr.trim(),
                source: "put",
              },
            ],
            seq: thisSeq,
            env: {},
          };
        }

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
      throw e;
    }
  } // fn: run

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
   * @returns CoverageMapData mapping file paths to static branch/stmt metadata
   */
  public override get coverageInfo(): CoverageMapData | undefined {
    return this._coverageInfo;
  } // get: coverageInfo

  /**
   * Returns coverage metrics recorded from the most recent test run.
   *
   * @returns CoverageMapData with hit counts
   */
  public override get lastRunCoverage(): CoverageMapData | undefined {
    return this._lastRunCoverage ?? this._coverageInfo;
  } // get: lastRunCoverage

  /**
   * Registers a callback invoked whenever dynamic coverage information arrives from the host.
   *
   * @param callback Function receiving dynamic coverage payload
   */
  public override onCoverage(callback: (covData: unknown) => void): void {
    this._coverageCallback = callback;
  } // fn: onCoverage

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
