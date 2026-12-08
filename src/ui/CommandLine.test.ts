import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import JSON5 from "json5";
import * as JSONN from "../Jsonn";
import * as Config from "../Config";
import { FuzzStopReason, FuzzTestResults } from "../fuzzer/Types";
import { CodeCoverageMeasureStats } from "../fuzzer/measures/CoverageMeasure";
import { FuzzConfigStore } from "../fuzzer/FuzzConfigStore";
import {
  clearCapturedConsoleLogs,
  getCapturedConsoleLogs,
} from "./ConsoleIsolator";
import { formatDuration } from "./FuzzTextFormatter";
import {
  formatRate,
  formatThroughput,
  formatTestCounts,
  formatTestResults,
  runCliInProcess,
} from "./CommandLine";

async function runCli(
  args: string[],
  cliOptions?: { progressBar?: boolean }
): Promise<{ status: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";

  const origStdoutWrite = process.stdout.write;
  const origStderrWrite = process.stderr.write;
  const origConsoleLog = console.log;
  const origConsoleInfo = console.info;
  const origConsoleError = console.error;

  process.stdout.write = (
    chunk: string | Uint8Array,
    encodingOrCallback?: BufferEncoding | ((err?: Error | null) => void),
    callback?: (err?: Error | null) => void
  ): boolean => {
    stdout += String(chunk);
    if (typeof encodingOrCallback === "function") {
      return origStdoutWrite.bind(process.stdout)(chunk, encodingOrCallback);
    }
    if (typeof encodingOrCallback === "string") {
      return origStdoutWrite.bind(process.stdout)(
        chunk,
        encodingOrCallback,
        callback
      );
    }
    return origStdoutWrite.bind(process.stdout)(chunk);
  };

  process.stderr.write = (
    chunk: string | Uint8Array,
    encodingOrCallback?: BufferEncoding | ((err?: Error | null) => void),
    callback?: (err?: Error | null) => void
  ): boolean => {
    stderr += String(chunk);
    if (typeof encodingOrCallback === "function") {
      return origStderrWrite.bind(process.stderr)(chunk, encodingOrCallback);
    }
    if (typeof encodingOrCallback === "string") {
      return origStderrWrite.bind(process.stderr)(
        chunk,
        encodingOrCallback,
        callback
      );
    }
    return origStderrWrite.bind(process.stderr)(chunk);
  };

  console.log = (...a: unknown[]) => {
    stdout += a.map(String).join(" ") + "\n";
  };
  console.info = (...a: unknown[]) => {
    stdout += a.map(String).join(" ") + "\n";
  };
  console.error = (...a: unknown[]) => {
    stderr += a.map(String).join(" ") + "\n";
  };

  try {
    Config.clearOverrides();
    const effectiveArgs = [...args];
    if (
      !effectiveArgs.includes("--workers") &&
      !effectiveArgs.includes("-w") &&
      !effectiveArgs.includes("--help") &&
      !effectiveArgs.includes("-h") &&
      !effectiveArgs.includes("--version") &&
      !effectiveArgs.includes("-V")
    ) {
      effectiveArgs.push("--workers", "1");
    }
    if (
      !effectiveArgs.includes("--no-progress-bar") &&
      !effectiveArgs.includes("--help") &&
      !effectiveArgs.includes("-h") &&
      !effectiveArgs.includes("--version") &&
      !effectiveArgs.includes("-V") &&
      !cliOptions?.progressBar
    ) {
      effectiveArgs.push("--no-progress-bar");
    }
    const status = await runCliInProcess(effectiveArgs);
    return { status, stdout, stderr };
  } finally {
    process.stdout.write = origStdoutWrite;
    process.stderr.write = origStderrWrite;
    console.log = origConsoleLog;
    console.info = origConsoleInfo;
    console.error = origConsoleError;
  }
}

describe("cli:", () => {
  let tmpDir: string;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nanofuzz-cli-test-"));
  });

  afterAll(() => {
    if (fs.existsSync(tmpDir)) {
      try {
        fs.rmSync(tmpDir, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 100,
        });
      } catch {
        // Ignore residual file lock cleanup errors on Windows
      }
    }
  });

  beforeEach(() => {
    Config.clearOverrides();
  });

  afterEach(() => {
    Config.clearOverrides();
  });

  it("returns exit code 0 for --help and --version", async () => {
    const helpRes = await runCli(["--help"]);
    expect(helpRes.status).toBe(0);
    expect(helpRes.stdout).toContain("Usage: nanofuzz");
    expect(helpRes.stdout).toContain("--no-progress-bar");
    expect(helpRes.stdout).toContain("--dashboard");

    const versionRes = await runCli(["--version"]);
    expect(versionRes.status).toBe(0);
    expect(versionRes.stdout).toContain("NaNofuzz");

    const mcpHelpRes = await runCli(["mcp", "--help"]);
    expect(mcpHelpRes.status).toBe(0);
    expect(mcpHelpRes.stdout).toContain("Usage: nanofuzz mcp");
    expect(mcpHelpRes.stdout).toContain("--transport");
    expect(mcpHelpRes.stdout).toContain("--model-provider");
  });

  it("returns exit code 4 with reason when target function is unsupported", async () => {
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.py";
    const res = await runCli([targetFile, "py_user_genGenerator"]);

    expect(res.status).toBe(4);
    expect(res.stderr).toContain("Error: Function 'py_user_genGenerator' in ");
    expect(res.stderr).toContain("is not supported.");
    expect(res.stderr).toContain("Argument: prng");
    expect(res.stderr).toContain("Reason:");
  });

  it("returns exit code 4 when target function is not found", async () => {
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const res = await runCli([targetFile, "nonExistentFunction"]);

    expect(res.status).toBe(4);
    expect(res.stderr).toContain(
      "Error: Function 'nonExistentFunction' not found in "
    );
  });

  it("accepts <file>::<fn> combined target argument format", async () => {
    const outputFile = path.join(tmpDir, "combined_target_output.json5");
    const target =
      "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts::testCoverageOneFile";

    const res = await runCli([
      target,
      "--output-file",
      outputFile,
      "--max-tests",
      "2",
      "--seed",
      "cli_seed_combined_target",
    ]);

    expect(res.status).toBe(0);
    expect(fs.existsSync(outputFile)).toBeTrue();
    expect(res.stdout).toContain(
      "Target: src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts::testCoverageOneFile"
    );
    expect(res.stdout).toContain("Inputs: Random, Mutation");
    expect(res.stdout).toContain("Online: 1 worker, v2 engine, mab scheduler");

    const outputData = JSON5.parse<FuzzTestResults>(
      fs.readFileSync(outputFile, "utf8")
    );
    expect(outputData.stats.outcomes.total).toBeGreaterThan(0);
  });

  it("outputs Compile and Instrument messages below Target and above Inputs", async () => {
    const targetFile = path.join(tmpDir, "compile_order_target.ts");
    fs.writeFileSync(
      targetFile,
      `export function sampleFn(x: number): number {\n  return x * 2;\n}\n`,
      "utf8"
    );

    const res = await runCli([
      targetFile,
      "sampleFn",
      "--max-tests",
      "1",
      "--seed",
      "cli_compile_order_test",
    ]);

    expect(res.status).toBe(0);
    const targetIdx = res.stdout.indexOf("Target:");
    const compileIdx = res.stdout.indexOf(" - Compile...:");
    const instrumentIdx = res.stdout.indexOf(" - Instrument:");
    const inputsIdx = res.stdout.indexOf("Inputs:");
    const onlineIdx = res.stdout.indexOf("Online:");

    expect(targetIdx).toBeGreaterThanOrEqual(0);
    expect(compileIdx).toBeGreaterThan(targetIdx);
    expect(instrumentIdx).toBeGreaterThan(compileIdx);
    expect(inputsIdx).toBeGreaterThan(instrumentIdx);
    expect(onlineIdx).toBeGreaterThan(inputsIdx);
  });

  it("returns exit code 4 when missing function argument or using invalid :: syntax", async () => {
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";

    // Only filename provided, no function and no ::
    const res1 = await runCli([targetFile]);
    expect(res1.status).toBe(4);
    expect(res1.stderr).toContain(
      "Error: missing required arguments <filename> <function>"
    );

    // Filename with trailing :: but no function name
    const res2 = await runCli([`${targetFile}::`]);
    expect(res2.status).toBe(4);
    expect(res2.stderr).toContain(
      "Error: missing required arguments <filename> <function>"
    );

    // Leading :: with no filename
    const res3 = await runCli(["::testCoverageOneFile"]);
    expect(res3.status).toBe(4);
    expect(res3.stderr).toContain(
      "Error: missing required arguments <filename> <function>"
    );
  });

  it("--output-file: check matching parameters for TypeScript", async () => {
    const outputFile = path.join(tmpDir, "ts_output.json5");
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetFn = "testCoverageOneFile";
    const seed = "ts_cli_seed_123";
    const maxTests = 2;
    const maxRuntime = 5000;
    const maxDupeInputs = 500;
    const fnTimeout = 300;

    const res = await runCli([
      targetFile,
      targetFn,
      "--output-file",
      outputFile,
      "--workers",
      "1",
      "--max-tests",
      maxTests.toString(),
      "--max-runtime",
      maxRuntime.toString(),
      "--max-dupe-inputs",
      maxDupeInputs.toString(),
      "--fn-timeout",
      fnTimeout.toString(),
      "--seed",
      seed,
    ]);

    expect(res.status).toBe(0);
    expect(fs.existsSync(outputFile)).toBeTrue();

    const outputData = JSON5.parse<FuzzTestResults>(
      fs.readFileSync(outputFile, "utf8")
    );

    // Verify output matches target function
    const fnMeta = getFnNameAndModule(outputData.env.function);
    expect(fnMeta.name).toBe(targetFn);
    expect(fnMeta.module).toBe(path.resolve(targetFile));

    // Verify parameter set in output options matches CLI flags
    expect(outputData.env.options.maxTests).toBe(maxTests);
    expect(outputData.env.options.suiteTimeout).toBe(maxRuntime);
    expect(outputData.env.options.maxDupeInputs).toBe(maxDupeInputs);
    expect(outputData.env.options.fnTimeout).toBe(fnTimeout);
    expect(outputData.env.options.seed).toBe(seed);
    expect(outputData.env.executionOptions.workers).toBe(1);

    // Verify test results were produced
    expect(outputData.stats.outcomes.total).toBeGreaterThan(0);
    expect(outputData.stats.outcomes.total).toBeLessThanOrEqual(maxTests);
  });

  it("--output-file: check matching parameter set for Python", async () => {
    const outputFile = path.join(tmpDir, "py_output.json5");
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.py";
    const targetFn = "greeting";
    const seed = "py_cli_seed_456";
    const maxTests = 2;
    const maxRuntime = 4000;

    const res = await runCli([
      targetFile,
      targetFn,
      "--output-file",
      outputFile,
      "--max-tests",
      maxTests.toString(),
      "--max-runtime",
      maxRuntime.toString(),
      "--seed",
      seed,
    ]);

    expect(res.status).toBe(0);
    expect(fs.existsSync(outputFile)).toBeTrue();

    const pyOutputData = JSON5.parse<FuzzTestResults>(
      fs.readFileSync(outputFile, "utf8")
    );

    // Verify output matches target function
    const fnMeta = getFnNameAndModule(pyOutputData.env.function);
    expect(fnMeta.name).toBe(targetFn);
    expect(fnMeta.module).toBe(path.resolve(targetFile));

    // Verify parameter set in output options matches CLI flags
    expect(pyOutputData.env.options.maxTests).toBe(maxTests);
    expect(pyOutputData.env.options.suiteTimeout).toBe(maxRuntime);
    expect(pyOutputData.env.options.seed).toBe(seed);

    // Verify test results were produced
    expect(pyOutputData.stats.outcomes.total).toBeGreaterThan(0);
    expect(pyOutputData.stats.outcomes.total).toBeLessThanOrEqual(maxTests);
  });

  it("--output-file: check matching parameter set for Rust", async () => {
    const outputFile = path.join(tmpDir, "rs_output.json5");
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.rs";
    const targetFn = "greeting";
    const seed = "rs_cli_seed_789";
    const maxTests = 2;
    const maxRuntime = 10000;

    const res = await runCli([
      targetFile,
      targetFn,
      "--output-file",
      outputFile,
      "--max-tests",
      maxTests.toString(),
      "--max-runtime",
      maxRuntime.toString(),
      "--seed",
      seed,
    ]);

    expect(res.status).toBe(0);
    expect(fs.existsSync(outputFile)).toBeTrue();

    const rsOutputData = JSON5.parse<FuzzTestResults>(
      fs.readFileSync(outputFile, "utf8")
    );

    // Verify output matches target function
    const fnMeta = getFnNameAndModule(rsOutputData.env.function);
    expect(fnMeta.name).toBe(targetFn);
    expect(fnMeta.module).toBe(path.resolve(targetFile));

    // Verify parameter set in output options matches CLI flags
    expect(rsOutputData.env.options.maxTests).toBe(maxTests);
    expect(rsOutputData.env.options.suiteTimeout).toBe(maxRuntime);
    expect(rsOutputData.env.options.seed).toBe(seed);

    // Verify test results were produced
    expect(rsOutputData.stats.outcomes.total).toBeGreaterThan(0);
    expect(rsOutputData.stats.outcomes.total).toBeLessThanOrEqual(maxTests);
  });

  it("--output-file: check matching parameter set for Java", async () => {
    const outputFile = path.join(tmpDir, "java_output.json5");
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.java";
    const targetFn = "greeting";
    const seed = "java_cli_seed_789";
    const maxTests = 2;
    const maxRuntime = 10000;

    const res = await runCli([
      targetFile,
      targetFn,
      "--output-file",
      outputFile,
      "--max-tests",
      maxTests.toString(),
      "--max-runtime",
      maxRuntime.toString(),
      "--seed",
      seed,
    ]);

    expect(res.status).toBe(0);
    expect(fs.existsSync(outputFile)).toBeTrue();

    const javaOutputData = JSON5.parse<FuzzTestResults>(
      fs.readFileSync(outputFile, "utf8")
    );

    // Verify output matches target function
    const fnMeta = getFnNameAndModule(javaOutputData.env.function);
    expect(fnMeta.name).toBe(targetFn);
    expect(fnMeta.module).toBe(path.resolve(targetFile));

    // Verify parameter set in output options matches CLI flags
    expect(javaOutputData.env.options.maxTests).toBe(maxTests);
    expect(javaOutputData.env.options.suiteTimeout).toBe(maxRuntime);
    expect(javaOutputData.env.options.seed).toBe(seed);

    // Verify test results were produced
    expect(javaOutputData.stats.outcomes.total).toBeGreaterThan(0);
    expect(javaOutputData.stats.outcomes.total).toBeLessThanOrEqual(maxTests);
  });

  it("--output-file: writes packed binary output for .msgpack extension", async () => {
    const outputFile = path.join(tmpDir, "ts_output.msgpack");
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetFn = "testCoverageOneFile";
    const seed = "bin_cli_seed_789";

    const res = await runCli([
      targetFile,
      targetFn,
      "--output-file",
      outputFile,
      "--max-tests",
      "5",
      "--seed",
      seed,
    ]);

    expect(res.status).toBe(0);
    expect(fs.existsSync(outputFile)).toBeTrue();

    const binBuffer = fs.readFileSync(outputFile);
    const outputData = JSONN.unpack<FuzzTestResults>(binBuffer);

    expect(outputData.toolVersion).toBeDefined();
    expect(outputData.stats.outcomes.total).toBeGreaterThan(0);
    expect(outputData.env.options.seed).toBe(seed);
  });

  it("--output-file: writes human-readable JSONN text output for .txt extension", async () => {
    const outputFile = path.join(tmpDir, "ts_output.txt");
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetFn = "testCoverageOneFile";
    const seed = "txt_cli_seed_101";

    const res = await runCli([
      targetFile,
      targetFn,
      "--output-file",
      outputFile,
      "--max-tests",
      "5",
      "--seed",
      seed,
    ]);

    expect(res.status).toBe(0);
    expect(fs.existsSync(outputFile)).toBeTrue();

    const textContent = fs.readFileSync(outputFile, "utf8");
    const outputData = JSONN.parse<FuzzTestResults>(textContent);

    expect(outputData.toolVersion).toBeDefined();
    expect(outputData.stats.outcomes.total).toBeGreaterThan(0);
    expect(outputData.env.options.seed).toBe(seed);
  });

  it("--no-* flags: measures and generators", async () => {
    const outputFile = path.join(tmpDir, "disabled_flags_output.json5");
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetFn = "testCoverageOneFile";

    const res = await runCli([
      targetFile,
      targetFn,
      "--output-file",
      outputFile,
      "--no-coverage-measure",
      "--no-failed-test-measure",
      "--no-ai-input-generator",
      "--no-mutation-input-generator",
      "--max-tests",
      "1",
      "--seed",
      "cli_seed_no_flags",
    ]);

    expect(res.status).toBe(0);
    expect(fs.existsSync(outputFile)).toBeTrue();

    const outputData = JSON5.parse<FuzzTestResults>(
      fs.readFileSync(outputFile, "utf8")
    );

    // Verify measures and generators options in output
    expect(outputData.env.options.measures.CoverageMeasure.enabled).toBeFalse();
    expect(
      outputData.env.options.measures.FailedTestMeasure.enabled
    ).toBeFalse();
    expect(
      outputData.env.options.generators.AiInputGenerator.enabled
    ).toBeFalse();
    expect(
      outputData.env.options.generators.MutationInputGenerator.enabled
    ).toBeFalse();
    expect(
      outputData.env.options.generators.RandomInputGenerator.enabled
    ).toBeTrue();

    expect(outputData.stats.outcomes.total).toBeGreaterThan(0);
  });

  it("--no-random-input-generator", async () => {
    const outputFile = path.join(tmpDir, "no_rnd_output.json5");
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetFn = "testCoverageOneFile";

    const res = await runCli([
      targetFile,
      targetFn,
      "--output-file",
      outputFile,
      "--no-random-input-generator",
      "--no-ai-input-generator",
      "--no-mutation-input-generator",
      "--max-tests",
      "10",
      "--seed",
      "cli_seed_no_rnd",
    ]);

    expect(res.status).toBe(3); // Exit code 3 when 0 tests run
    expect(fs.existsSync(outputFile)).toBeTrue();

    const outputData = JSON5.parse<FuzzTestResults>(
      fs.readFileSync(outputFile, "utf8")
    );

    expect(
      outputData.env.options.generators.RandomInputGenerator.enabled
    ).toBeFalse();
    expect(
      outputData.env.options.generators.AiInputGenerator.enabled
    ).toBeFalse();
    expect(
      outputData.env.options.generators.MutationInputGenerator.enabled
    ).toBeFalse();
  });

  it("--workers flag accepts numeric values or 'auto'", async () => {
    const outputFile = path.join(tmpDir, "workers_output.json5");
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetFn = "testCoverageOneFile";

    const res = await runCli([
      targetFile,
      targetFn,
      "--output-file",
      outputFile,
      "--workers",
      "3",
      "--max-tests",
      "2",
      "--seed",
      "cli_seed_workers",
    ]);

    expect(res.status).toBe(0);
    expect(fs.existsSync(outputFile)).toBeTrue();
    expect(res.stdout).toContain(
      "Target: src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts::testCoverageOneFile"
    );
    expect(res.stdout).toContain("Inputs: Random, Mutation");
    expect(res.stdout).toContain("Online: 3 workers, v3 engine, mab scheduler");

    const outputData = JSON5.parse<FuzzTestResults>(
      fs.readFileSync(outputFile, "utf8")
    );

    expect(outputData.env.executionOptions.workers).toBe(3);
  });

  it("--engine auto selects v2 for 1 worker and v3 for multiple workers", async () => {
    const outputFile = path.join(tmpDir, "engine_auto_output.json5");
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetFn = "testCoverageOneFile";

    // 1 worker -> v2 engine
    const res1 = await runCli([
      targetFile,
      targetFn,
      "--output-file",
      outputFile,
      "--engine",
      "auto",
      "--workers",
      "1",
      "--max-tests",
      "2",
      "--seed",
      "cli_seed_engine_auto_1",
    ]);

    expect(res1.status).toBe(0);
    expect(res1.stdout).toContain("Online: 1 worker, v2 engine, mab scheduler");

    // 2 workers -> v3 engine
    const res2 = await runCli([
      targetFile,
      targetFn,
      "--output-file",
      outputFile,
      "--engine",
      "auto",
      "--workers",
      "2",
      "--max-tests",
      "2",
      "--seed",
      "cli_seed_engine_auto_2",
    ]);

    expect(res2.status).toBe(0);
    expect(res2.stdout).toContain(
      "Online: 2 workers, v3 engine, mab scheduler"
    );
  });

  it("--no-shrink and --max-shrink-time flags", async () => {
    const outputFile = path.join(tmpDir, "no_shrink_output.json5");
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetFn = "testCoverageOneFile";

    const res = await runCli([
      targetFile,
      targetFn,
      "--output-file",
      outputFile,
      "--no-shrink",
      "--max-shrink-time",
      "5000",
      "--max-tests",
      "1",
      "--seed",
      "cli_seed_no_shrink",
    ]);

    expect(res.status).toBe(0);
    expect(Config.get("nanofuzz.fuzzer.shrinkFailures", true)).toBeFalse();
    expect(Config.get("nanofuzz.fuzzer.maxShrinkTime", 2000)).toBe(5000);
  });

  it("--max-runner-memory flag overrides nanofuzz.fuzzer.maxRunnerMemory", async () => {
    const outputFile = path.join(tmpDir, "runner_mem_output.json5");
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetFn = "testCoverageOneFile";

    const res = await runCli([
      targetFile,
      targetFn,
      "--output-file",
      outputFile,
      "--max-runner-memory",
      "4096",
      "--max-tests",
      "1",
      "--seed",
      "cli_seed_runner_mem",
    ]);

    expect(res.status).toBe(0);
    expect(Config.get("nanofuzz.fuzzer.maxRunnerMemory", 8192)).toBe(4096);
  });

  it("--no-ai-input-backfeed flag overrides backfeedPriorInputs", async () => {
    const outputFile = path.join(tmpDir, "no_backfeed_output.json5");
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetFn = "testCoverageOneFile";

    const res = await runCli([
      targetFile,
      targetFn,
      "--output-file",
      outputFile,
      "--no-ai-input-backfeed",
      "--max-tests",
      "1",
      "--seed",
      "cli_seed_no_backfeed",
    ]);

    expect(res.status).toBe(0);
    expect(
      Config.get<boolean>("nanofuzz.ai.backfeedPriorInputs", true)
    ).toBeFalse();
  });

  it("--no-ai-coverage-guidance flag overrides coverageGuidance", async () => {
    const outputFile = path.join(tmpDir, "no_cov_guidance_output.json5");
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetFn = "testCoverageOneFile";

    const res = await runCli([
      targetFile,
      targetFn,
      "--output-file",
      outputFile,
      "--no-ai-coverage-guidance",
      "--max-tests",
      "1",
      "--seed",
      "cli_seed_no_cov_guidance",
    ]);

    expect(res.status).toBe(0);
    expect(
      Config.get<boolean>("nanofuzz.ai.coverageGuidance", true)
    ).toBeFalse();
  });

  it("--model-endpoint flag overrides nanofuzz.ai.endpoint", async () => {
    const outputFile = path.join(tmpDir, "model_endpoint_output.json5");
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetFn = "testCoverageOneFile";

    const res = await runCli([
      targetFile,
      targetFn,
      "--output-file",
      outputFile,
      "--model-endpoint",
      "http://test-endpoint:11434/v1",
      "--max-tests",
      "1",
      "--seed",
      "cli_seed_model_endpoint",
    ]);

    expect(res.status).toBe(0);
    expect(Config.get<string>("nanofuzz.ai.endpoint", "")).toBe(
      "http://test-endpoint:11434/v1"
    );
  });

  it("--model-timeout flag overrides nanofuzz.ai.requestTimeout", async () => {
    const outputFile = path.join(tmpDir, "model_timeout_output.json5");
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetFn = "testCoverageOneFile";

    const res = await runCli([
      targetFile,
      targetFn,
      "--output-file",
      outputFile,
      "--model-timeout",
      "45000",
      "--max-tests",
      "1",
      "--seed",
      "cli_seed_model_timeout",
    ]);

    expect(res.status).toBe(0);
    expect(Config.get<number>("nanofuzz.ai.requestTimeout", 60_000)).toBe(
      45_000
    );
  });

  it("shows model name on target ready line when model is configured and AI generator is enabled", async () => {
    const outputFile = path.join(tmpDir, "model_ready_output.json5");
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetFn = "testCoverageOneFile";

    const res = await runCli([
      targetFile,
      targetFn,
      "--output-file",
      outputFile,
      "--model-provider",
      "ollama",
      "--model-name",
      "qwen2.5-coder:7b",
      "--model-timeout",
      "100",
      "--max-tests",
      "1",
      "--seed",
      "cli_seed_model_ready",
    ]);

    expect(res.status).toBe(0);
    expect(res.stdout).toContain(
      "Inputs: Random, Mutation, AI (qwen2.5-coder:7b)"
    );
    expect(res.stdout).toContain("Online: 1 worker, v2 engine, mab scheduler");
  });

  it("omits AI from inputs line when --no-ai-input-generator is passed", async () => {
    const outputFile = path.join(tmpDir, "model_ready_no_ai_output.json5");
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetFn = "testCoverageOneFile";

    const res = await runCli([
      targetFile,
      targetFn,
      "--output-file",
      outputFile,
      "--model-provider",
      "ollama",
      "--model-name",
      "qwen2.5-coder:7b",
      "--no-ai-input-generator",
      "--max-tests",
      "1",
      "--seed",
      "cli_seed_model_ready_no_ai",
    ]);

    expect(res.status).toBe(0);
    expect(res.stdout).toContain("Inputs: Random, Mutation");
    expect(res.stdout).toContain("Online: 1 worker, v2 engine, mab scheduler");
    expect(res.stdout).not.toContain("qwen2.5-coder:7b");
    expect(res.stdout).not.toContain("AI");
  });

  it("accepts --ai-policy seed and configures nanofuzz.ai.policy", async () => {
    const outputFile = path.join(tmpDir, "ai_policy_seed.json5");
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetFn = "testCoverageOneFile";

    const res = await runCli([
      targetFile,
      targetFn,
      "--output-file",
      outputFile,
      "--ai-policy",
      "seed",
      "--max-tests",
      "1",
    ]);

    expect(res.status).toBe(0);
    expect(Config.get("nanofuzz.ai.policy", "eager")).toBe("seed");
  });

  it("rejects invalid --ai-policy", async () => {
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetFn = "testCoverageOneFile";

    const res = await runCli([
      targetFile,
      targetFn,
      "--ai-policy",
      "invalid_policy",
    ]);

    expect(res.status).toBe(4);
    expect(res.stderr).toContain("Invalid ai policy 'invalid_policy'");
  });

  it("reflects disabled input generators in inputs line", async () => {
    const outputFile = path.join(tmpDir, "disabled_generators_online.json5");
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetFn = "testCoverageOneFile";

    // Disable random generator -> Mutation
    const res1 = await runCli([
      targetFile,
      targetFn,
      "--output-file",
      outputFile,
      "--no-random-input-generator",
      "--max-tests",
      "1",
      "--seed",
      "cli_seed_no_rnd_online",
    ]);
    expect(res1.status).toBe(0);
    expect(res1.stdout).toContain("Inputs: Mutation");
    expect(res1.stdout).toContain("Online: 1 worker, v2 engine, mab scheduler");

    // Disable mutation generator -> Random
    const res2 = await runCli([
      targetFile,
      targetFn,
      "--output-file",
      outputFile,
      "--no-mutation-input-generator",
      "--max-tests",
      "1",
      "--seed",
      "cli_seed_no_mut_online",
    ]);
    expect(res2.status).toBe(0);
    expect(res2.stdout).toContain("Inputs: Random");
    expect(res2.stdout).toContain("Online: 1 worker, v2 engine, mab scheduler");
  });

  it("includes user generator in inputs line when user generator exists and is enabled", async () => {
    const outputFile = path.join(tmpDir, "user_generator_online.json5");
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetFn = "targetUserGen";

    // When user generator exists and is enabled -> User (targetUserGenGenerator)
    const res1 = await runCli([
      targetFile,
      targetFn,
      "--output-file",
      outputFile,
      "--max-tests",
      "1",
      "--seed",
      "cli_seed_user_gen_online",
    ]);
    expect(res1.status).toBe(0);
    expect(res1.stdout).toContain(
      "Target: src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts::targetUserGen"
    );
    expect(res1.stdout).toContain(
      "Inputs: Random, Mutation, User (targetUserGenGenerator)"
    );
    expect(res1.stdout).toContain("Online: 1 worker, v2 engine, mab scheduler");

    // When user generator exists but is disabled -> Random, Mutation
    const res2 = await runCli([
      targetFile,
      targetFn,
      "--output-file",
      outputFile,
      "--no-user-input-generator",
      "--max-tests",
      "1",
      "--seed",
      "cli_seed_no_user_gen_online",
    ]);
    expect(res2.status).toBe(0);
    expect(res2.stdout).toContain("Inputs: Random, Mutation");
    expect(res2.stdout).not.toContain("User (");
    expect(res2.stdout).toContain("Online: 1 worker, v2 engine, mab scheduler");
  });

  it("formats inputs line with Inject first and User (<fn>) when inputs are injected", async () => {
    const outputFile = path.join(tmpDir, "inject_generator_online.json5");
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetWithUserGen = "targetUserGen";
    const targetNoUserGen = "testCoverageOneFile";

    const origLoad = FuzzConfigStore.loadForFunction;
    spyOn(FuzzConfigStore, "loadForFunction").and.callFake(
      (...args: Parameters<typeof FuzzConfigStore.loadForFunction>) => {
        const cfg = origLoad(...args);
        const fn = args[1];
        if (fn === targetWithUserGen) {
          cfg.tests = {
            pin1: {
              input: [
                { name: "n", offset: 0, value: 1, origin: { type: "user" } },
                {
                  name: "s",
                  offset: 1,
                  value: "hello",
                  origin: { type: "user" },
                },
              ],
              output: [],
              pinned: true,
            },
          };
        } else if (fn === targetNoUserGen) {
          cfg.tests = {
            pin1: {
              input: [
                { name: "n", offset: 0, value: 1, origin: { type: "user" } },
              ],
              output: [],
              pinned: true,
            },
          };
        }
        return cfg;
      }
    );

    // Both injected tests and user generator are active -> Seed as first token, User (<fn>)
    const res1 = await runCli([
      targetFile,
      targetWithUserGen,
      "--output-file",
      outputFile,
      "--max-tests",
      "1",
      "--seed",
      "cli_seed_inject_with_user_gen",
    ]);
    expect(res1.status).toBe(0);
    expect(res1.stdout).toContain(
      "Inputs: Seed, Random, Mutation, User (targetUserGenGenerator)"
    );

    // Injected tests active but user generator disabled via CLI -> Seed first, no User (<fn>)
    const res2 = await runCli([
      targetFile,
      targetWithUserGen,
      "--output-file",
      outputFile,
      "--no-user-input-generator",
      "--max-tests",
      "1",
      "--seed",
      "cli_seed_inject_disabled_user_gen",
    ]);
    expect(res2.status).toBe(0);
    expect(res2.stdout).toContain("Inputs: Seed, Random, Mutation");
    expect(res2.stdout).not.toContain("User (");

    // Injected tests active on a function without user generator -> Seed first
    const res3 = await runCli([
      targetFile,
      targetNoUserGen,
      "--output-file",
      outputFile,
      "--max-tests",
      "1",
      "--seed",
      "cli_seed_inject_no_user_gen",
    ]);
    expect(res3.status).toBe(0);
    expect(res3.stdout).toContain("Inputs: Seed, Random, Mutation");
    expect(res3.stdout).not.toContain("User (");
  });

  it("captures and suppresses NodeLLM console spam during CommandLine runs", async () => {
    clearCapturedConsoleLogs();
    const outputFile = path.join(tmpDir, "nodellm_spam_suppression.json5");
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetFn = "testCoverageOneFile";

    const origLoad = FuzzConfigStore.loadForFunction;
    spyOn(FuzzConfigStore, "loadForFunction").and.callFake((...args) => {
      console.warn(
        "[NodeLLM] Skipping structured output capability validation for model qwen2.5-coder:32b"
      );
      console.log("[NodeLLM] Informational log from backend");
      return origLoad(...args);
    });

    const res = await runCli([
      targetFile,
      targetFn,
      "--output-file",
      outputFile,
      "--no-ai-input-generator",
      "--max-tests",
      "1",
      "--seed",
      "cli_seed_nodellm_spam",
    ]);

    expect(res.status).toBe(0);
    expect(res.stdout).not.toContain("[NodeLLM]");
    expect(res.stderr).not.toContain("[NodeLLM]");
    expect(res.stdout).toContain("NaNofuzz v");
    expect(res.stdout).toContain(
      "Target: src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts::testCoverageOneFile"
    );

    const captured = getCapturedConsoleLogs();
    expect(captured.length).toBeGreaterThanOrEqual(2);
    expect(
      captured.some((e) =>
        e.message.includes(
          "Skipping structured output capability validation for model qwen2.5-coder:32b"
        )
      )
    ).toBeTrue();
    expect(
      captured.some((e) => e.message.includes("Informational log from backend"))
    ).toBeTrue();
  });

  it("redirects non-CommandLine stdout writes to stderr so only CommandLine writes to stdout", async () => {
    clearCapturedConsoleLogs();
    const outputFile = path.join(tmpDir, "stdout_isolation.json5");
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetFn = "testCoverageOneFile";

    const origLoad = FuzzConfigStore.loadForFunction;
    spyOn(FuzzConfigStore, "loadForFunction").and.callFake((...args) => {
      process.stdout.write(
        "[DirectStream] Direct stdout write from dependency\n"
      );
      return origLoad(...args);
    });

    const res = await runCli([
      targetFile,
      targetFn,
      "--output-file",
      outputFile,
      "--no-ai-input-generator",
      "--max-tests",
      "1",
      "--seed",
      "cli_seed_stdout_isolation",
    ]);

    expect(res.status).toBe(0);
    // Non-CommandLine outputs MUST NOT be in stdout
    expect(res.stdout).not.toContain("[DirectStream]");

    // CommandLine's own outputs MUST be in stdout
    expect(res.stdout).toContain("NaNofuzz v");
    expect(res.stdout).toContain(
      "Target: src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts::testCoverageOneFile"
    );
    expect(res.stdout).toContain("Online:");

    // Non-CommandLine outputs MUST be redirected to stderr
    expect(res.stderr).toContain(
      "[DirectStream] Direct stdout write from dependency"
    );
  });

  it("routes captured library console logs to stderr when debug is configured without polluting stdout", async () => {
    clearCapturedConsoleLogs();
    const outputFile = path.join(tmpDir, "nodellm_debug_ai.json5");
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetFn = "testCoverageOneFile";

    const origLoad = FuzzConfigStore.loadForFunction;
    spyOn(FuzzConfigStore, "loadForFunction").and.callFake((...args) => {
      console.warn(
        "[NodeLLM] Skipping structured output capability validation for model qwen2.5-coder:32b"
      );
      console.log("[NodeLLM Debug] Querying Ollama endpoint");
      return origLoad(...args);
    });

    const res = await runCli([
      targetFile,
      targetFn,
      "--output-file",
      outputFile,
      "--debug",
      "ai",
      "--no-ai-input-generator",
      "--max-tests",
      "1",
      "--seed",
      "cli_seed_nodellm_debug_ai",
    ]);

    expect(res.status).toBe(0);
    // Stdout must never have external logs or debug output
    expect(res.stdout).not.toContain("[NodeLLM]");
    // Debug info and warnings are routed cleanly to stderr
    expect(res.stderr).toContain("[NodeLLM Debug] Querying Ollama endpoint");
    expect(res.stderr).toContain(
      "Skipping structured output capability validation for model qwen2.5-coder:32b"
    );

    const captured = getCapturedConsoleLogs();
    expect(
      captured.some((e) =>
        e.message.includes(
          "Skipping structured output capability validation for model qwen2.5-coder:32b"
        )
      )
    ).toBeTrue();
  });

  it("formatDuration: formats seconds, minutes, and hours correctly", () => {
    expect(formatDuration(0)).toBe("0s");
    expect(formatDuration(-10)).toBe("0s");
    expect(formatDuration(NaN)).toBe("0s");
    expect(formatDuration(Infinity)).toBe("0s");
    expect(formatDuration(2)).toBe("2s");
    expect(formatDuration(59)).toBe("59s");
    expect(formatDuration(60)).toBe("1m00s");
    expect(formatDuration(120)).toBe("2m00s");
    expect(formatDuration(125)).toBe("2m05s");
    expect(formatDuration(3600)).toBe("1h00m00s");
    expect(formatDuration(19325)).toBe("5h22m05s");
  });

  it("formatThroughput: formats execs/s, execs/min, and execs/hr correctly", () => {
    // Zero or invalid elapsed
    expect(formatThroughput(0, 0)).toBe("0 execs/s");
    expect(formatThroughput(5, 0)).toBe("0 execs/s");
    expect(formatThroughput(0, 10)).toBe("0 execs/s");
    expect(formatThroughput(0, 120)).toBe("0 execs/min");
    expect(formatThroughput(0, 7200)).toBe("0 execs/hr");

    // >= 1 exec/s
    expect(formatThroughput(100, 2)).toBe("50 execs/s");
    expect(formatThroughput(5, 5)).toBe("1 execs/s");
    expect(formatThroughput(10, 8)).toBe("1 execs/s");

    // < 1 exec/s but >= 1 exec/min
    expect(formatThroughput(50, 239)).toBe("13 execs/min");
    expect(formatThroughput(1, 2)).toBe("30 execs/min");
    expect(formatThroughput(1, 60)).toBe("1 execs/min");

    // < 1 exec/min (measured in execs/hr)
    expect(formatThroughput(1, 120)).toBe("30 execs/hr");
    expect(formatThroughput(5, 900)).toBe("20 execs/hr");
    expect(formatThroughput(1, 3600)).toBe("1 execs/hr");

    // formatRate alias works identically
    expect(formatRate(50, 239)).toBe("13 execs/min");

    // unit: inputs uses inputs/min and inputs/hr
    expect(formatThroughput(0, 0, "inputs")).toBe("0 inputs/s");
    expect(formatThroughput(5, 0, "inputs")).toBe("0 inputs/s");
    expect(formatThroughput(0, 10, "inputs")).toBe("0 inputs/s");
    expect(formatThroughput(0, 120, "inputs")).toBe("0 inputs/min");
    expect(formatThroughput(0, 7200, "inputs")).toBe("0 inputs/hr");

    expect(formatThroughput(100, 2, "inputs")).toBe("50 inputs/s");
    expect(formatThroughput(5, 5, "inputs")).toBe("1 inputs/s");
    expect(formatThroughput(10, 8, "inputs")).toBe("1 inputs/s");

    expect(formatThroughput(50, 239, "inputs")).toBe("13 inputs/min");
    expect(formatThroughput(1, 2, "inputs")).toBe("30 inputs/min");
    expect(formatThroughput(1, 60, "inputs")).toBe("1 inputs/min");

    expect(formatThroughput(1, 120, "inputs")).toBe("30 inputs/hr");
    expect(formatThroughput(5, 900, "inputs")).toBe("20 inputs/hr");
    expect(formatThroughput(1, 3600, "inputs")).toBe("1 inputs/hr");
  });

  it("returns exit code 4 when target path is a directory", async () => {
    const res = await runCli(["src", "myFunc"]);
    expect(res.status).toBe(4);
    expect(res.stderr).toContain("Error: 'src' is a directory, not a file.");
  });

  it("returns exit code 4 when invalid --rust-sanitizer is passed", async () => {
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const res = await runCli([
      targetFile,
      "testBoolean",
      "--rust-sanitizer",
      "invalid",
    ]);
    expect(res.status).toBe(4);
    expect(res.stderr).toContain(
      "Invalid rust sanitizer 'invalid'. Allowed: none, borrow, address"
    );
  });

  it("returns exit code 4 when invalid mcp --transport is passed", async () => {
    const res = await runCli(["mcp", "--transport", "invalid"]);
    expect(res.status).toBe(4);
    expect(res.stderr).toContain(
      "Invalid transport 'invalid'. Allowed: stdio, sse"
    );
  });

  it("formatTestResults: formats non-zero groups and omits empty/zero groups", () => {
    expect(formatTestResults(undefined)).toBe("");
    expect(
      formatTestResults({
        failedTests: 0,
        passedTests: 0,
        inputsSkipped: 0,
        dupesGenerated: 0,
        erroredTests: 0,
      })
    ).toBe("");
    expect(
      formatTestResults({
        failedTests: 0,
        passedTests: 959,
        inputsSkipped: 0,
        erroredTests: 0,
      })
    ).toBe("Passed: 959");
    expect(
      formatTestResults({
        failedTests: 1,
        passedTests: 959,
        inputsSkipped: 0,
        erroredTests: 0,
      })
    ).toBe("Failed: 1, Passed: 959");
    expect(
      formatTestResults({
        failedTests: 1,
        passedTests: 959,
        inputsSkipped: 999,
        erroredTests: 0,
      })
    ).toBe("Failed: 1, Passed: 959, Skipped: 999");
    expect(
      formatTestResults({
        failedTests: 1,
        passedTests: 959,
        inputsSkipped: 999,
        erroredTests: 2,
      })
    ).toBe("Failed: 1, Passed: 959, Skipped: 999, Errored: 2");
    expect(
      formatTestResults({
        failedTests: 0,
        passedTests: 787632,
        inputsSkipped: 86080,
        dupesGenerated: 537,
        erroredTests: 0,
      })
    ).toBe("Passed: 787632, Skipped: 86080, Dupes: 537");
    expect(
      formatTestResults({
        failedTests: 1,
        passedTests: 959,
        inputsSkipped: 999,
        dupesGenerated: 42,
        erroredTests: 2,
      })
    ).toBe("Failed: 1, Passed: 959, Skipped: 999, Dupes: 42, Errored: 2");
    expect(
      formatTestResults({
        failedTests: 0,
        passedTests: 0,
        inputsSkipped: 0,
        dupesGenerated: 10,
        erroredTests: 0,
      })
    ).toBe("Dupes: 10");
    expect(
      formatTestResults({
        failedTests: 0,
        passedTests: 0,
        inputsSkipped: 0,
        erroredTests: 5,
      })
    ).toBe("Errored: 5");
  });

  it("formatTestCounts: formats non-zero groups and omits empty/zero groups", () => {
    expect(formatTestCounts(undefined)).toBe("");
    expect(
      formatTestCounts({
        failedTests: 0,
        passedTests: 0,
        inputsSkipped: 0,
        dupesGenerated: 0,
        erroredTests: 0,
      })
    ).toBe("");
    expect(
      formatTestCounts({
        failedTests: 0,
        passedTests: 959,
        inputsSkipped: 0,
        erroredTests: 0,
      })
    ).toBe(" [Pass: 959]");
    expect(
      formatTestCounts({
        failedTests: 1,
        passedTests: 959,
        inputsSkipped: 0,
        erroredTests: 0,
      })
    ).toBe(" [Fail: 1, Pass: 959]");
    expect(
      formatTestCounts({
        failedTests: 0,
        passedTests: 959,
        inputsSkipped: 999,
        erroredTests: 0,
      })
    ).toBe(" [Pass: 959, Skip: 999]");
    expect(
      formatTestCounts({
        failedTests: 1,
        passedTests: 959,
        inputsSkipped: 999,
        erroredTests: 2,
      })
    ).toBe(" [Fail: 1, Pass: 959, Skip: 999, Err: 2]");
    expect(
      formatTestCounts({
        failedTests: 0,
        passedTests: 787632,
        inputsSkipped: 86080,
        dupesGenerated: 537,
        erroredTests: 0,
      })
    ).toBe(" [Pass: 787632, Skip: 86080, Dupe: 537]");
    expect(
      formatTestCounts({
        failedTests: 1,
        passedTests: 959,
        inputsSkipped: 999,
        dupesGenerated: 42,
        erroredTests: 2,
      })
    ).toBe(" [Fail: 1, Pass: 959, Skip: 999, Dupe: 42, Err: 2]");
    expect(
      formatTestCounts({
        failedTests: 0,
        passedTests: 0,
        inputsSkipped: 0,
        dupesGenerated: 10,
        erroredTests: 0,
      })
    ).toBe(" [Dupe: 10]");
    expect(
      formatTestCounts({
        failedTests: 0,
        passedTests: 0,
        inputsSkipped: 0,
        erroredTests: 5,
      })
    ).toBe(" [Err: 5]");
  });

  it("progress bar includes runtime and test counts in stderr", async () => {
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetFn = "testCoverageOneFile";

    const origIsTTY = process.stderr.isTTY;
    try {
      Object.defineProperty(process.stderr, "isTTY", {
        value: true,
        configurable: true,
        writable: true,
      });
      const res = await runCli(
        [
          targetFile,
          targetFn,
          "--max-tests",
          "5",
          "--seed",
          "cli_seed_bar_runtime",
        ],
        { progressBar: true }
      );

      expect(res.status).toBe(0);
      expect(res.stderr).toMatch(/Testing \[.*\] \d+%/);
      expect(res.stderr).toContain("\x1b[32m█\x1b[0m");
      expect(res.stderr).not.toContain("\x1b[31m█\x1b[0m");
      expect(res.stderr).toMatch(/@ \d+s/);
      expect(res.stderr).toMatch(/(inputs\/s|inputs\/min)/);
      expect(res.stderr).toMatch(/(execs\/s|inputs\/min)/);
      expect(res.stderr).toMatch(/\d+% sys cpu/);
      expect(res.stderr).toMatch(/Results \[.*Passed:/);
    } finally {
      Object.defineProperty(process.stderr, "isTTY", {
        value: origIsTTY,
        configurable: true,
        writable: true,
      });
    }
  });

  it("progress bar includes red blocks when errors occur in TTY mode", async () => {
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetFn = "testStandardVoidReturnException";

    const origIsTTY = process.stderr.isTTY;
    try {
      Object.defineProperty(process.stderr, "isTTY", {
        value: true,
        configurable: true,
        writable: true,
      });
      const res = await runCli(
        [
          targetFile,
          targetFn,
          "--max-failures",
          "2",
          "--max-tests",
          "10",
          "--seed",
          "cli_seed_bar_errors",
        ],
        { progressBar: true }
      );

      expect(res.stderr).toMatch(/Testing \[.*\] \d+%/);
      expect(res.stderr).toContain("\x1b[31m█\x1b[0m");
    } finally {
      Object.defineProperty(process.stderr, "isTTY", {
        value: origIsTTY,
        configurable: true,
        writable: true,
      });
    }
  });

  it("--no-progress-bar: disables progress bar in stderr", async () => {
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetFn = "testCoverageOneFile";

    const origIsTTY = process.stderr.isTTY;
    try {
      Object.defineProperty(process.stderr, "isTTY", {
        value: true,
        configurable: true,
        writable: true,
      });
      const res = await runCli([
        targetFile,
        targetFn,
        "--no-progress-bar",
        "--max-tests",
        "5",
        "--seed",
        "cli_seed_no_progress_bar",
      ]);

      expect(res.status).toBe(0);
      expect(res.stderr).not.toMatch(/Testing \[.*\]/);
      expect(res.stderr).not.toMatch(/Results \[.*Passed:/);
    } finally {
      Object.defineProperty(process.stderr, "isTTY", {
        value: origIsTTY,
        configurable: true,
        writable: true,
      });
    }
  });

  it("--dashboard: displays dashboard output and header", async () => {
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetFn = "testCoverageOneFile";

    const res = await runCli([
      targetFile,
      targetFn,
      "--dashboard",
      "--max-tests",
      "5",
      "--seed",
      "cli_seed_dashboard",
    ]);

    expect(res.status).toBe(0);
    expect(res.stdout).toContain("Target: " + targetFile + "::" + targetFn);
  });

  it("--cig-* flags: composite input generator parameters", async () => {
    const outputFile = path.join(tmpDir, "cig_flags_output.json5");
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetFn = "testCoverageOneFile";

    const res = await runCli([
      targetFile,
      targetFn,
      "--output-file",
      outputFile,
      "--cig-scheduler-mab-lookback",
      "300",
      "--cig-input-chunk-size",
      "10",
      "--cig-scheduler-mab-exploration",
      "0.2",
      "--cig-input-focus",
      "150",
      "--cig-input-focus-decay",
      "2",
      "--max-tests",
      "1",
      "--seed",
      "cli_seed_cig_flags",
    ]);

    expect(res.status).toBe(0);
    expect(fs.existsSync(outputFile)).toBeTrue();

    const outputData = JSON5.parse<FuzzTestResults>(
      fs.readFileSync(outputFile, "utf8")
    );

    expect(outputData.stats.outcomes.total).toBeGreaterThan(0);

    // Verify composite generator config recorded in output stats
    const cigStats = outputData.stats.generators.CompositeInputGenerator;
    expect(cigStats?.config).toBeDefined();
    expect(cigStats?.config?.lookbackWindow).toBe(300);
    expect(cigStats?.config?.chunkSize).toBe(10);
    expect(cigStats?.config?.explorationChance).toBe(0.2);
    expect(cigStats?.config?.initialFocus).toBe(150);
    expect(cigStats?.config?.focusDecay).toBe(2);
    expect(cigStats?.checkpoints).toEqual([]);
  });

  it("--cig-stats-checkpoints flag enables checkpoints tracking in output stats", async () => {
    const outputFile = path.join(tmpDir, "cig_checkpoints_output.json5");
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetFn = "testCoverageOneFile";

    const res = await runCli([
      targetFile,
      targetFn,
      "--output-file",
      outputFile,
      "--cig-stats-checkpoints",
      "--max-tests",
      "1",
      "--seed",
      "cli_seed_cig_checkpoints",
    ]);

    expect(res.status).toBe(0);
    expect(fs.existsSync(outputFile)).toBeTrue();

    const outputData = JSON5.parse<FuzzTestResults>(
      fs.readFileSync(outputFile, "utf8")
    );

    const cigStats = outputData.stats.generators.CompositeInputGenerator;
    expect(cigStats?.checkpoints).toBeDefined();
    expect(cigStats?.checkpoints?.length).toBeGreaterThan(0);
  });

  it("verify checkpoints", async () => {
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetFn = "testBoolean";

    function verifyCheckpointOutput(
      outputFile: string,
      isZeroMetricExpected = false
    ) {
      expect(fs.existsSync(outputFile)).toBeTrue();
      const outputData = JSON5.parse<FuzzTestResults>(
        fs.readFileSync(outputFile, "utf8")
      );

      const cigStats = outputData.stats.generators.CompositeInputGenerator;
      expect(cigStats?.checkpoints).toBeDefined();
      const checkpoints = cigStats!.checkpoints;
      expect(checkpoints.length).toBeGreaterThan(0);

      // 1. Every checkpoint has a selected subgen
      for (const cp of checkpoints) {
        const selectedGens = Object.entries(cp.gens).filter(
          ([_, g]) => g.selected === true
        );
        expect(selectedGens.length).toBe(1);
      }

      // 2. Checkpoint scheduler verification
      if (isZeroMetricExpected) {
        for (const cp of checkpoints) {
          for (const g of Object.values(cp.gens)) {
            expect(g.productivity).toBe(0);
            expect(g.cost).toBe(0);
          }
        }
      } else {
        expect(checkpoints.length).toBeGreaterThan(0);
      }

      // 3 & 4. Verify test result ticks and dupeTicks match selected subgen for each interval
      for (let i = 0; i < checkpoints.length; i++) {
        const currentCp = checkpoints[i];
        const startTick = currentCp.tick;
        const endTick =
          i < checkpoints.length - 1 ? checkpoints[i + 1].tick : Infinity;

        const selectedGenName = Object.keys(currentCp.gens).find(
          (name) => currentCp.gens[name].selected === true
        )!;
        expect(selectedGenName).toBeDefined();

        // 3. Test results with ticks between startTick and endTick match selected subgen
        const intervalResults = outputData.results.filter(
          (r) =>
            r.inputGenerated.tick >= startTick &&
            r.inputGenerated.tick < endTick &&
            r.inputGenerated.source.type === "generator"
        );

        for (const r of intervalResults) {
          if (r.inputGenerated.source.type === "generator") {
            expect(r.inputGenerated.source.generator).toBe(selectedGenName);
          }
        }

        // 4. dupeTicks between startTick and endTick are of the selected subgen
        for (const [genName, genStat] of Object.entries(
          outputData.stats.generators
        )) {
          if (!("counters" in genStat) || !genStat.counters?.dupeTicks) {
            continue;
          }
          const intervalDupeTicks = genStat.counters.dupeTicks.filter(
            (t) => t >= startTick && t < endTick
          );
          if (intervalDupeTicks.length > 0) {
            expect(genName).toBe(selectedGenName);
          }
        }
      }
    }

    // Test 1: MAB mode (default)
    const outputFileMab = path.join(tmpDir, "cig_checkpoints_mab.json5");
    const resMab = await runCli([
      targetFile,
      targetFn,
      "--output-file",
      outputFileMab,
      "--output-results",
      "all",
      "--cig-stats-checkpoints",
      "--cig-scheduler-mab-exploration",
      "0.1",
      "--cig-input-chunk-size",
      "10",
      "--max-tests",
      "20",
      "--seed",
      "cli_seed_cig_checkpoints_mab",
    ]);
    expect(resMab.status).toBe(0);
    verifyCheckpointOutput(outputFileMab, false);

    // Test 2: Random mode (--cig-scheduler random)
    const outputFileRandom = path.join(tmpDir, "cig_checkpoints_random.json5");
    const resRandom = await runCli([
      targetFile,
      targetFn,
      "--output-file",
      outputFileRandom,
      "--output-results",
      "all",
      "--cig-scheduler",
      "random",
      "--cig-stats-checkpoints",
      "--cig-input-chunk-size",
      "10",
      "--max-tests",
      "20",
      "--seed",
      "cli_seed_cig_checkpoints_random",
    ]);
    expect(resRandom.status).toBe(0);
    verifyCheckpointOutput(outputFileRandom, true);

    // Test 3: Round Robin mode (--cig-scheduler round-robin)
    const outputFileRr = path.join(tmpDir, "cig_checkpoints_rr.json5");
    const resRr = await runCli([
      targetFile,
      targetFn,
      "--output-file",
      outputFileRr,
      "--output-results",
      "all",
      "--cig-scheduler",
      "round-robin",
      "--cig-stats-checkpoints",
      "--cig-input-chunk-size",
      "10",
      "--max-tests",
      "20",
      "--seed",
      "cli_seed_cig_checkpoints_rr",
    ]);
    expect(resRr.status).toBe(0);
    verifyCheckpointOutput(outputFileRr, true);

    // Test 4: UCB1 mode (--cig-scheduler ucb1 --cig-scheduler-ucb1-exploration 2.0)
    const outputFileUcb = path.join(tmpDir, "cig_checkpoints_ucb.json5");
    const resUcb = await runCli([
      targetFile,
      targetFn,
      "--output-file",
      outputFileUcb,
      "--output-results",
      "all",
      "--cig-scheduler",
      "ucb1",
      "--cig-scheduler-ucb1-exploration",
      "2.0",
      "--cig-stats-checkpoints",
      "--cig-input-chunk-size",
      "10",
      "--max-tests",
      "20",
      "--seed",
      "cli_seed_cig_checkpoints_ucb",
    ]);
    expect(resUcb.status).toBe(0);
    verifyCheckpointOutput(outputFileUcb, false);

    // Test 5: Thompson mode (--cig-scheduler thompson --cig-scheduler-thompson-prior-variance 1.5)
    const outputFileThompson = path.join(
      tmpDir,
      "cig_checkpoints_thompson.json5"
    );
    const resThompson = await runCli([
      targetFile,
      targetFn,
      "--output-file",
      outputFileThompson,
      "--output-results",
      "all",
      "--cig-scheduler",
      "thompson",
      "--cig-scheduler-thompson-prior-variance",
      "1.5",
      "--cig-stats-checkpoints",
      "--cig-input-chunk-size",
      "10",
      "--max-tests",
      "20",
      "--seed",
      "cli_seed_cig_checkpoints_thompson",
    ]);
    expect(resThompson.status).toBe(0);
    verifyCheckpointOutput(outputFileThompson, false);

    // Test 6: EWMA mode (--cig-scheduler ewma --cig-scheduler-ewma-alpha 0.3 --cig-scheduler-ewma-exploration 0.2)
    const outputFileEwma = path.join(tmpDir, "cig_checkpoints_ewma.json5");
    const resEwma = await runCli([
      targetFile,
      targetFn,
      "--output-file",
      outputFileEwma,
      "--output-results",
      "all",
      "--cig-scheduler",
      "ewma",
      "--cig-scheduler-ewma-alpha",
      "0.3",
      "--cig-scheduler-ewma-exploration",
      "0.2",
      "--cig-stats-checkpoints",
      "--cig-input-chunk-size",
      "10",
      "--max-tests",
      "20",
      "--seed",
      "cli_seed_cig_checkpoints_ewma",
    ]);
    expect(resEwma.status).toBe(0);
    verifyCheckpointOutput(outputFileEwma, false);

    // Test 7: MOpt mode (--cig-scheduler mopt --cig-scheduler-mopt-swarm-size 4 --cig-scheduler-mopt-period 20)
    const outputFileMopt = path.join(tmpDir, "cig_checkpoints_mopt.json5");
    const resMopt = await runCli([
      targetFile,
      targetFn,
      "--output-file",
      outputFileMopt,
      "--output-results",
      "all",
      "--cig-scheduler",
      "mopt",
      "--cig-scheduler-mopt-swarm-size",
      "4",
      "--cig-scheduler-mopt-period",
      "20",
      "--cig-stats-checkpoints",
      "--cig-input-chunk-size",
      "10",
      "--max-tests",
      "20",
      "--seed",
      "cli_seed_cig_checkpoints_mopt",
    ]);
    expect(resMopt.status).toBe(0);
    verifyCheckpointOutput(outputFileMopt, false);
  });

  it("--max-failures: stops fuzzing after reaching maximum allowed failures", async () => {
    const outputFile = path.join(tmpDir, "max_failures_output.json5");
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetFn = "testStandardVoidReturnException";
    const maxFailures = 2;

    const res = await runCli([
      targetFile,
      targetFn,
      "--output-file",
      outputFile,
      "--max-failures",
      maxFailures.toString(),
      "--max-tests",
      "100",
      "--seed",
      "cli_seed_max_failures",
    ]);

    expect(res.status).toBe(1);
    expect(fs.existsSync(outputFile)).toBeTrue();

    const outputData = JSON5.parse<FuzzTestResults>(
      fs.readFileSync(outputFile, "utf8")
    );

    expect(outputData.env.options.maxFailures).toBe(maxFailures);
    expect(outputData.stopReason).toBe(FuzzStopReason.MAXFAILURES);
    expect(outputData.results.length).toBe(maxFailures);
    expect(outputData.stats.counters.failedTests).toBe(maxFailures);
  });

  it("--max-failures: defaults to 1 when omitted", async () => {
    const outputFile = path.join(tmpDir, "max_failures_default.json5");
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetFn = "testStandardVoidReturnException";

    const res = await runCli([
      targetFile,
      targetFn,
      "--output-file",
      outputFile,
      "--no-shrink",
      "--max-tests",
      "100",
      "--seed",
      "cli_seed_max_failures_default",
    ]);

    expect(res.status).toBe(1);
    expect(fs.existsSync(outputFile)).toBeTrue();

    const outputData = JSON5.parse<FuzzTestResults>(
      fs.readFileSync(outputFile, "utf8")
    );

    expect(outputData.env.options.maxFailures).toBe(1);
    expect(outputData.stopReason).toBe(FuzzStopReason.MAXFAILURES);
    expect(outputData.results.length).toBe(1);
  });

  it("--max-failures: stop fuzzing python put after 1 failure", async () => {
    const pyFile = path.join(
      tmpDir,
      `pbt_test_${Math.random().toString(36).substring(2, 9)}.py`
    );
    const targetFn = "test_range_max_exclusive_rejects_boundary";
    fs.writeFileSync(
      pyFile,
      `
def ${targetFn}(n: int) -> int:
    raise Exception("boundary error")
`,
      "utf8"
    );

    try {
      const res = await runCli([
        pyFile,
        targetFn,
        "--max-runtime",
        "300000",
        "--max-failures",
        "1",
        "--max-tests",
        "10",
        "--seed",
        "cli_seed_py_max_failures",
      ]);

      expect(res.status)
        .withContext(`stdout: ${res.stdout}\nstderr: ${res.stderr}`)
        .toBe(1);
      expect(res.stdout).toContain("Stopped for reason: maxFailures.");
    } finally {
      if (fs.existsSync(pyFile)) {
        try {
          fs.rmSync(pyFile, {
            force: true,
            maxRetries: 10,
            retryDelay: 100,
          });
        } catch {
          // Ignore residual file lock cleanup errors on Windows
        }
      }
    }
  });

  it("--output-results: verifies retention modes (all, interesting, failures, none)", async () => {
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetFn = "testStandardVoidLiteralArgs"; // passing target

    // 1. Mode: all -> records passing results
    const outFileAll = path.join(tmpDir, "out_results_all.json5");
    const resAll = await runCli([
      targetFile,
      targetFn,
      "--output-file",
      outFileAll,
      "--output-results",
      "all",
      "--max-tests",
      "5",
      "--seed",
      "cli_seed_ret_all",
    ]);
    expect(resAll.status).toBe(0);
    const dataAll = JSON5.parse<FuzzTestResults>(
      fs.readFileSync(outFileAll, "utf8")
    );
    expect(dataAll.results.length).toBe(5);

    // 1b. Mode: interesting -> records only interesting results and failures
    const outFileInteresting = path.join(
      tmpDir,
      "out_results_interesting.json5"
    );
    const resInteresting = await runCli([
      targetFile,
      targetFn,
      "--output-file",
      outFileInteresting,
      "--output-results",
      "interesting",
      "--max-tests",
      "5",
      "--seed",
      "cli_seed_ret_interesting",
    ]);
    expect(resInteresting.status).toBe(0);
    const dataInteresting = JSON5.parse<FuzzTestResults>(
      fs.readFileSync(outFileInteresting, "utf8")
    );
    expect(dataInteresting.results.length).toBeGreaterThan(0);
    expect(dataInteresting.results.length).toBeLessThan(5);
    expect(
      dataInteresting.results.every(
        (r) =>
          Boolean(r.interestingReasons && r.interestingReasons.length > 0) ||
          r.category !== "ok"
      )
    ).toBeTrue();

    // 2. Mode: failures (default) -> passing target records 0 results
    const outFileFailures = path.join(tmpDir, "out_results_failures.json5");
    const resFailures = await runCli([
      targetFile,
      targetFn,
      "--output-file",
      outFileFailures,
      "--output-results",
      "failures",
      "--max-tests",
      "5",
      "--seed",
      "cli_seed_ret_failures",
    ]);
    expect(resFailures.status).toBe(0);
    const dataFailures = JSON5.parse<FuzzTestResults>(
      fs.readFileSync(outFileFailures, "utf8")
    );
    expect(dataFailures.results.length).toBe(0);
    expect(dataFailures.stats.outcomes.total).toBe(5);

    // 2b. Mode omitted on CLI -> defaults to failures, records 0 results for passing target
    const outFileOmitted = path.join(tmpDir, "out_results_omitted.json5");
    const resOmitted = await runCli([
      targetFile,
      targetFn,
      "--output-file",
      outFileOmitted,
      "--max-tests",
      "5",
      "--seed",
      "cli_seed_ret_omitted",
    ]);
    expect(resOmitted.status).toBe(0);
    const dataOmitted = JSON5.parse<FuzzTestResults>(
      fs.readFileSync(outFileOmitted, "utf8")
    );
    expect(dataOmitted.results.length).toBe(0);
    expect(dataOmitted.stats.outcomes.total).toBe(5);
    expect(dataOmitted.env.executionOptions.outputResults).toBe("failures");

    // 3. Mode: none -> records 0 results even with failures
    const failTargetFn = "testStandardVoidReturnException";
    const outFileNone = path.join(tmpDir, "out_results_none.json5");
    const resNone = await runCli([
      targetFile,
      failTargetFn,
      "--output-file",
      outFileNone,
      "--output-results",
      "none",
      "--max-failures",
      "0",
      "--max-tests",
      "5",
      "--seed",
      "cli_seed_ret_none",
    ]);
    expect(resNone.status).toBe(1);
    const dataNone = JSON5.parse<FuzzTestResults>(
      fs.readFileSync(outFileNone, "utf8")
    );
    expect(dataNone.results.length).toBe(0);
    expect(dataNone.stats.outcomes.total).toBe(5);
    expect(dataNone.stats.outcomes.exceptions).toBe(5);
  });
  it("--max-failures 1: badValue via Property Validator with shrinking", async () => {
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetFn = "testAlwaysFailValidator";

    const res = await runCli([
      targetFile,
      targetFn,
      "--max-failures",
      "1",
      "--seed",
      "cli_seed_bv_prop_shrink",
    ]);

    expect(res.status).toBe(1);
    expect(res.stdout).toContain(
      "❌ FAILED by Property Validator (testAlwaysFailValidatorValidator):"
    );
    expect(res.stdout).toContain("- Failing test input     :");
    expect(res.stdout).toContain("- Test output            :");
    expect(res.stdout).toContain("===============");
  });

  it("--max-failures 1: badValue via Property Validator with --no-shrink", async () => {
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetFn = "testAlwaysFailValidator";

    const res = await runCli([
      targetFile,
      targetFn,
      "--max-failures",
      "1",
      "--no-shrink",
      "--seed",
      "cli_seed_bv_prop_noshrink",
    ]);

    expect(res.status).toBe(1);
    expect(res.stdout).toContain(
      "❌ FAILED by Property Validator (testAlwaysFailValidatorValidator):"
    );
    expect(res.stdout).toContain("- Failing test input     :");
    expect(res.stdout).toContain("- Test output            :");
    expect(res.stdout).not.toContain("Shrunk in");
    expect(res.stdout).toContain("===============");
  });

  it("--max-failures 1: badValue via Heuristic Validator with shrinking", async () => {
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetFn = "testReturnNaN";

    const res = await runCli([
      targetFile,
      targetFn,
      "--max-failures",
      "1",
      "--no-property-oracle",
      "--seed",
      "cli_seed_bv_heur_shrink",
    ]);

    expect(res.status).toBe(1);
    expect(res.stdout).toContain("❌ FAILED by Heuristic Validator:");
    expect(res.stdout).toContain("- Failing test input     :");
    expect(res.stdout).toContain("- Test output            : NaN");
    expect(res.stdout).toContain("===============");
  });

  it("--max-failures 1: badValue via Heuristic Validator with --no-shrink", async () => {
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetFn = "testReturnNaN";

    const res = await runCli([
      targetFile,
      targetFn,
      "--max-failures",
      "1",
      "--no-shrink",
      "--no-property-oracle",
      "--seed",
      "cli_seed_bv_heur_noshrink",
    ]);

    expect(res.status).toBe(1);
    expect(res.stdout).toContain("❌ FAILED by Heuristic Validator:");
    expect(res.stdout).toContain("- Failing test input     :");
    expect(res.stdout).toContain("- Test output            : NaN");
    expect(res.stdout).not.toContain("Shrunk in");
    expect(res.stdout).toContain("===============");
  });

  it("--max-failures 1: badValue via Example Oracle with shrinking", async () => {
    const tsFile = path.join(tmpDir, "badvalue_example.ts");
    const jsonFile = path.join(tmpDir, "badvalue_example.ts.nano.json5");
    fs.writeFileSync(
      tsFile,
      `
export function myPut(x: number): number {
  return x;
}
`,
      "utf8"
    );
    fs.writeFileSync(
      jsonFile,
      JSON.stringify({
        version: "0.4.0",
        functions: {
          myPut: {
            options: {},
            validators: [],
            isVoid: false,
            tests: {
              '{"value":[5]}': {
                input: [
                  { name: "x", offset: 0, value: 5, origin: { type: "user" } },
                ],
                output: [],
                pinned: true,
                expectedOutput: [
                  {
                    name: "0",
                    offset: 0,
                    value: 999,
                    origin: { type: "user" },
                  },
                ],
              },
            },
          },
        },
      }),
      "utf8"
    );

    const res = await runCli([
      tsFile,
      "myPut",
      "--max-failures",
      "1",
      "--seed",
      "cli_seed_bv_ex_shrink",
    ]);

    expect(res.status).toBe(1);
    expect(res.stdout).toContain("❌ FAILED by Example Oracle:");
    expect(res.stdout).toContain("- Failing test input     :");
    expect(res.stdout).toContain("- Test output            : 5");
    expect(res.stdout).toContain("===============");
  });

  it("--max-failures 1: badValue via Example Oracle with --no-shrink", async () => {
    const tsFile = path.join(tmpDir, "badvalue_example.ts");
    const jsonFile = path.join(tmpDir, "badvalue_example.ts.nano.json5");
    if (!fs.existsSync(tsFile)) {
      fs.writeFileSync(
        tsFile,
        `
export function myPut(x: number): number {
  return x;
}
`,
        "utf8"
      );
    }
    if (!fs.existsSync(jsonFile)) {
      fs.writeFileSync(
        jsonFile,
        JSON.stringify({
          version: "0.4.0",
          functions: {
            myPut: {
              options: {},
              validators: [],
              isVoid: false,
              tests: {
                '{"value":[5]}': {
                  input: [
                    {
                      name: "x",
                      offset: 0,
                      value: 5,
                      origin: { type: "user" },
                    },
                  ],
                  output: [],
                  pinned: true,
                  expectedOutput: [
                    {
                      name: "0",
                      offset: 0,
                      value: 999,
                      origin: { type: "user" },
                    },
                  ],
                },
              },
            },
          },
        }),
        "utf8"
      );
    }

    const res = await runCli([
      tsFile,
      "myPut",
      "--max-failures",
      "1",
      "--no-shrink",
      "--seed",
      "cli_seed_bv_ex_noshrink",
    ]);

    expect(res.status).toBe(1);
    expect(res.stdout).toContain("❌ FAILED by Example Oracle:");
    expect(res.stdout).toContain("- Failing test input     :");
    expect(res.stdout).toContain("- Test output            : 5");
    expect(res.stdout).not.toContain("Shrunk in");
    expect(res.stdout).toContain("===============");
  });

  it("--no-config-file: don't load saved tests and options from .nano.json5", async () => {
    const tsFile = path.join(tmpDir, "noconfig_example.ts");
    const jsonFile = path.join(tmpDir, "noconfig_example.ts.nano.json5");
    fs.writeFileSync(
      tsFile,
      `
export function myPut(x: number): number {
  return x;
}
`,
      "utf8"
    );
    fs.writeFileSync(
      jsonFile,
      JSON.stringify({
        version: "0.4.0",
        functions: {
          myPut: {
            options: {},
            validators: [],
            isVoid: false,
            tests: {
              '{"value":[5]}': {
                input: [
                  { name: "x", offset: 0, value: 5, origin: { type: "user" } },
                ],
                output: [],
                pinned: true,
                expectedOutput: [
                  {
                    name: "0",
                    offset: 0,
                    value: 999,
                    origin: { type: "user" },
                  },
                ],
              },
            },
          },
        },
      }),
      "utf8"
    );

    const res = await runCli([
      tsFile,
      "myPut",
      "--no-config-file",
      "--max-tests",
      "5",
      "--seed",
      "cli_seed_noconfig",
    ]);

    expect(res.status).toBe(0);
    expect(res.stdout).toContain("Testing finished in ");
    expect(res.stdout).toContain("Generated 5 inputs");
    expect(res.stdout).not.toContain("FAILED by Example Oracle");
  });

  it("loads options from .nano.json5 only when file exists and option is explicitly present", async () => {
    const tsFile = path.join(tmpDir, "config_precedence.ts");
    const jsonFile = path.join(tmpDir, "config_precedence.ts.nano.json5");
    const outFile = path.join(tmpDir, "config_precedence_out.json5");
    fs.writeFileSync(
      tsFile,
      `
export function calc(x: number): number {
  return x * 2;
}
`,
      "utf8"
    );
    // Explicitly specify maxTests: 7 in the config file, but omit maxFailures
    fs.writeFileSync(
      jsonFile,
      JSON.stringify({
        version: "0.4.0",
        functions: {
          calc: {
            options: {
              maxTests: 7,
            },
            validators: [],
            isVoid: false,
            tests: {},
          },
        },
      }),
      "utf8"
    );

    const res = await runCli([
      tsFile,
      "calc",
      "--output-file",
      outFile,
      "--seed",
      "cli_seed_prec",
    ]);

    expect(res.status).toBe(0);
    expect(fs.existsSync(outFile)).toBeTrue();
    const data = JSON5.parse<FuzzTestResults>(fs.readFileSync(outFile, "utf8"));
    // maxTests came from the file (7)
    expect(data.env.options.maxTests).toBe(7);
    expect(data.stats.outcomes.total).toBe(7);
    // maxFailures was NOT in the file, so it used CLI default (1), NOT the extension default (0)
    expect(data.env.options.maxFailures).toBe(1);
  });

  it("--config-file: loads explicit configuration file when specified", async () => {
    const tsFile = path.join(tmpDir, "custom_config_example.ts");
    const customConfigFile = path.join(tmpDir, "custom_seeds.json5");
    const outFile = path.join(tmpDir, "custom_config_out.json5");
    fs.writeFileSync(
      tsFile,
      `
export function myFunc(x: number): number {
  return x + 10;
}
`,
      "utf8"
    );
    fs.writeFileSync(
      customConfigFile,
      JSON.stringify({
        version: "0.4.0",
        functions: {
          myFunc: {
            options: {
              maxTests: 3,
            },
            validators: [],
            isVoid: false,
            tests: {
              '{"value":[5]}': {
                input: [
                  { name: "x", offset: 0, value: 5, origin: { type: "user" } },
                ],
                output: [],
                pinned: true,
              },
            },
          },
        },
      }),
      "utf8"
    );

    const res = await runCli([
      tsFile,
      "myFunc",
      "--config-file",
      customConfigFile,
      "--output-file",
      outFile,
      "--seed",
      "cli_seed_custom_config",
    ]);

    expect(res.status).toBe(0);
    expect(res.stdout).toContain("Inputs: Seed");
    const data = JSON5.parse<FuzzTestResults>(fs.readFileSync(outFile, "utf8"));
    expect(data.env.options.maxTests).toBe(3);
  });

  it("--no-seed-input-generator: disables pinned seed test injection even when present in config", async () => {
    const tsFile = path.join(tmpDir, "seed_toggle_example.ts");
    const jsonFile = path.join(tmpDir, "seed_toggle_example.ts.nano.json5");
    const outFile = path.join(tmpDir, "seed_toggle_out.json5");
    fs.writeFileSync(
      tsFile,
      `
export function myFunc(x: number): number {
  return x * 3;
}
`,
      "utf8"
    );
    fs.writeFileSync(
      jsonFile,
      JSON.stringify({
        version: "0.4.0",
        functions: {
          myFunc: {
            options: {},
            validators: [],
            isVoid: false,
            tests: {
              '{"value":[2]}': {
                input: [
                  { name: "x", offset: 0, value: 2, origin: { type: "user" } },
                ],
                output: [],
                pinned: true,
              },
            },
          },
        },
      }),
      "utf8"
    );

    // Run without --no-seed-input-generator: Seed is present
    const resEnabled = await runCli([
      tsFile,
      "myFunc",
      "--max-tests",
      "5",
      "--seed",
      "cli_seed_seeds_enabled",
    ]);
    expect(resEnabled.status).toBe(0);
    expect(resEnabled.stdout).toContain("Inputs: Seed");

    // Run with --no-seed-input-generator: Seed is omitted
    const resDisabled = await runCli([
      tsFile,
      "myFunc",
      "--no-seed-input-generator",
      "--output-file",
      outFile,
      "--max-tests",
      "5",
      "--seed",
      "cli_seed_seeds_disabled",
    ]);
    expect(resDisabled.status).toBe(0);
    expect(resDisabled.stdout).not.toContain("Inputs: Seed");
    const data = JSON5.parse<FuzzTestResults>(fs.readFileSync(outFile, "utf8"));
    expect(data.stats.counters.inputsInjected).toBe(0);
  });

  it("options in .nano.json5 take precedence over in-source @settings", async () => {
    const pyFile = path.join(tmpDir, "precedence_settings.py");
    const jsonFile = path.join(tmpDir, "precedence_settings.py.nano.json5");
    const outFile = path.join(tmpDir, "precedence_settings_out.json5");
    fs.writeFileSync(
      pyFile,
      `
def settings(**kwargs):
    def deco(fn):
        return fn
    return deco

@settings(max_examples=100)
def py_fn(x: int) -> int:
    return x * 2
`,
      "utf8"
    );
    // Config file specifies maxTests: 4, overriding the in-source @settings(max_examples=100)
    fs.writeFileSync(
      jsonFile,
      JSON.stringify({
        version: "0.4.0",
        functions: {
          py_fn: {
            options: {
              maxTests: 4,
            },
            validators: [],
            isVoid: false,
            tests: {},
          },
        },
      }),
      "utf8"
    );

    const res = await runCli([
      pyFile,
      "py_fn",
      "--output-file",
      outFile,
      "--seed",
      "cli_seed_settings_precedence",
    ]);

    expect(res.status).toBe(0);
    expect(fs.existsSync(outFile)).toBeTrue();
    const data = JSON5.parse<FuzzTestResults>(fs.readFileSync(outFile, "utf8"));
    // maxTests came from .nano.json5 (4), overriding in-source @settings (100)
    expect(data.env.options.maxTests).toBe(4);
    expect(data.stats.outcomes.total).toBe(4);
  });

  it("--max-failures 1: exception via PUT exception with shrinking", async () => {
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetFn = "testStandardVoidReturnException";

    const res = await runCli([
      targetFile,
      targetFn,
      "--max-failures",
      "1",
      "--seed",
      "cli_seed_exc_shrink",
    ]);

    expect(res.status).toBe(1);
    expect(res.stdout).toContain("❌ EXCEPTION:");
    expect(res.stdout).toContain("- Failing test input     :");
    expect(res.stdout).toContain("- Test output            : (none)");
    expect(res.stdout).toContain(
      "- Failed Validator(s)    : Heuristic Validator"
    );
    expect(res.stdout).toContain("Error: Random error");
    expect(res.stdout).toContain("===============");
  });

  it("--max-failures 1: exception via PUT exception with --no-shrink", async () => {
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetFn = "testStandardVoidReturnException";

    const res = await runCli([
      targetFile,
      targetFn,
      "--max-failures",
      "1",
      "--no-shrink",
      "--seed",
      "cli_seed_exc_noshrink",
    ]);

    expect(res.status).toBe(1);
    expect(res.stdout).toContain("❌ EXCEPTION:");
    expect(res.stdout).toContain("- Failing test input     :");
    expect(res.stdout).toContain("- Test output            : (none)");
    expect(res.stdout).toContain(
      "- Failed Validator(s)    : Heuristic Validator"
    );
    expect(res.stdout).toContain("Error: Random error");
    expect(res.stdout).not.toContain("Shrunk in");
    expect(res.stdout).toContain("===============");
  });

  it("--max-failures 1: timeout via PUT timeout with shrinking", async () => {
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetFn = "testTimeoutPut";

    const res = await runCli([
      targetFile,
      targetFn,
      "--max-failures",
      "1",
      "--fn-timeout",
      "50",
      "--seed",
      "cli_seed_timeout_shrink",
    ]);

    expect(res.status).toBe(1);
    expect(res.stdout).toContain("❌ TIMEOUT failed by Heuristic Validator:");
    expect(res.stdout).toContain("- Failing test input     :");
    expect(res.stdout).toContain("- Timeout after          : 50 ms");
    expect(res.stdout).toContain("===============");
  });

  it("--max-failures 1: timeout via PUT timeout with --no-shrink", async () => {
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetFn = "testTimeoutPut";

    const res = await runCli([
      targetFile,
      targetFn,
      "--max-failures",
      "1",
      "--no-shrink",
      "--fn-timeout",
      "50",
      "--seed",
      "cli_seed_timeout_noshrink",
    ]);

    expect(res.status).toBe(1);
    expect(res.stdout).toContain("❌ TIMEOUT failed by Heuristic Validator:");
    expect(res.stdout).toContain("- Failing test input     :");
    expect(res.stdout).toContain("- Timeout after          : 50 ms");
    expect(res.stdout).not.toContain("Shrunk in");
    expect(res.stdout).toContain("===============");
  });

  it("--max-failures 1: disagree via Oracle Disagreement with shrinking", async () => {
    const tsFile = path.join(tmpDir, "disagree.ts");
    const jsonFile = path.join(tmpDir, "disagree.ts.nano.json5");
    fs.writeFileSync(
      tsFile,
      `
type FuzzTestResult = any;
export function myPut(x: number): number {
  return x;
}
export function myPutValidator(r: FuzzTestResult): "pass" | "fail" | "unknown" {
  return "fail";
}
`,
      "utf8"
    );
    fs.writeFileSync(
      jsonFile,
      JSON.stringify({
        version: "0.4.0",
        functions: {
          myPut: {
            options: {},
            validators: ["myPutValidator"],
            isVoid: false,
            tests: {
              '{"value":[5]}': {
                input: [
                  { name: "x", offset: 0, value: 5, origin: { type: "user" } },
                ],
                output: [],
                pinned: true,
                expectedOutput: [
                  { name: "0", offset: 0, value: 5, origin: { type: "user" } },
                ],
              },
            },
          },
        },
      }),
      "utf8"
    );

    const res = await runCli([
      tsFile,
      "myPut",
      "--max-failures",
      "1",
      "--seed",
      "cli_seed_disagree_shrink",
    ]);

    expect(res.status).toBe(1);
    expect(res.stdout).toContain("❌ DISAGREEMENT: myPut(");
    expect(res.stdout).toContain("- Test input             :");
    expect(res.stdout).toContain("- Test output            : 5");
    expect(res.stdout).toContain("- Oracle Judgments       :");
    expect(res.stdout).toContain("- Diagnosis              :");
    expect(res.stdout).toContain("===============");
  });

  it("--max-failures 1: disagree via Oracle Disagreement with --no-shrink", async () => {
    const tsFile = path.join(tmpDir, "disagree.ts");
    const jsonFile = path.join(tmpDir, "disagree.ts.nano.json5");
    if (!fs.existsSync(tsFile)) {
      fs.writeFileSync(
        tsFile,
        `
type FuzzTestResult = any;
export function myPut(x: number): number {
  return x;
}
export function myPutValidator(r: FuzzTestResult): "pass" | "fail" | "unknown" {
  return "fail";
}
`,
        "utf8"
      );
    }
    if (!fs.existsSync(jsonFile)) {
      fs.writeFileSync(
        jsonFile,
        JSON.stringify({
          version: "0.4.0",
          functions: {
            myPut: {
              options: {},
              validators: ["myPutValidator"],
              isVoid: false,
              tests: {
                '{"value":[5]}': {
                  input: [
                    {
                      name: "x",
                      offset: 0,
                      value: 5,
                      origin: { type: "user" },
                    },
                  ],
                  output: [],
                  pinned: true,
                  expectedOutput: [
                    {
                      name: "0",
                      offset: 0,
                      value: 5,
                      origin: { type: "user" },
                    },
                  ],
                },
              },
            },
          },
        }),
        "utf8"
      );
    }

    const res = await runCli([
      tsFile,
      "myPut",
      "--max-failures",
      "1",
      "--no-shrink",
      "--seed",
      "cli_seed_disagree_noshrink",
    ]);

    expect(res.status).toBe(1);
    expect(res.stdout).toContain("❌ DISAGREEMENT: myPut(");
    expect(res.stdout).toContain("- Test input             :");
    expect(res.stdout).toContain("- Test output            : 5");
    expect(res.stdout).toContain("- Oracle Judgments       :");
    expect(res.stdout).toContain("- Diagnosis              :");
    expect(res.stdout).toContain("===============");
  });

  it("--max-failures 1: failure via Property Validator Exception", async () => {
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetFn = "targetValidatorException";

    const res = await runCli([
      targetFile,
      targetFn,
      "--max-failures",
      "1",
      "--seed",
      "cli_seed_val_exc",
    ]);

    expect(res.stdout).toContain(
      "❌ TESTING ERROR: Property validator threw an exception"
    );
    expect(res.stdout).toContain(
      "- Validator Function     : targetValidatorExceptionValidator"
    );
    expect(res.stdout).toContain("- Was validating:");
    expect(res.stdout).toContain("- Test input           :");
    expect(res.stdout).toContain("- Test output          :");
    expect(res.stdout).toContain("Error: Validator error message");
    expect(res.stdout).toContain("===============");
  });

  it("--max-failures 1: failure via Property Validator Timeout", async () => {
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetFn = "targetValidatorTimeout";

    const res = await runCli([
      targetFile,
      targetFn,
      "--max-failures",
      "1",
      "--fn-timeout",
      "50",
      "--seed",
      "cli_seed_val_timeout",
    ]);

    expect(res.stdout).toContain(
      "❌ TESTING ERROR: Property validator timed out"
    );
    expect(res.stdout).toContain(
      "- Validator Function     : targetValidatorTimeoutValidator"
    );
    expect(res.stdout).toContain("- Was validating:");
    expect(res.stdout).toContain("- Test input           :");
    expect(res.stdout).toContain("- Test output          :");
    expect(res.stdout).toContain("Timeout exceeding 50 ms");
    expect(res.stdout).toContain("===============");
  });

  it("--max-failures 1: failure via Input Transformer Exception", async () => {
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetFn = "targetTransformedException";

    const res = await runCli([
      targetFile,
      targetFn,
      "--max-failures",
      "1",
      "--seed",
      "cli_seed_trans_exc",
    ]);

    expect(res.stdout).toContain(
      "❌ TESTING ERROR: Input transformer threw an exception"
    );
    expect(res.stdout).toContain(
      "- Transformer Function   : targetTransformedExceptionTransformer"
    );
    expect(res.stdout).toContain("- Was transforming:");
    expect(res.stdout).toContain("- Test input (generated)");
    expect(res.stdout).toContain("- Test output          : (not executed)");
    expect(res.stdout).toContain("Error: Transformer error message");
    expect(res.stdout).toContain("===============");
  });

  it("--max-failures 1: failure via Input Transformer Timeout", async () => {
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetFn = "targetTransformedTimeout";

    const res = await runCli([
      targetFile,
      targetFn,
      "--max-failures",
      "1",
      "--fn-timeout",
      "50",
      "--seed",
      "cli_seed_trans_timeout",
    ]);

    expect(res.stdout).toContain(
      "❌ TESTING ERROR: Input transformer timed out"
    );
    expect(res.stdout).toContain(
      "- Transformer Function   : targetTransformedTimeoutTransformer"
    );
    expect(res.stdout).toContain("- Was transforming:");
    expect(res.stdout).toContain("- Test input (generated)");
    expect(res.stdout).toContain("- Test output          : (not executed)");
    expect(res.stdout).toContain("Timeout exceeding 50 ms");
    expect(res.stdout).toContain("===============");
  });

  it("--output-file: includes coverage counters", async () => {
    const outputFile = path.join(tmpDir, "cov_counters_output.json5");
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetFn = "testCoverageOneFile";

    const res = await runCli([
      targetFile,
      targetFn,
      "--output-file",
      outputFile,
      "--output-results",
      "all",
      "--no-property-oracle",
      "--max-tests",
      "1",
      "--seed",
      "cli_seed_cov_counters",
    ]);

    expect(res.status).toBe(0);
    expect(fs.existsSync(outputFile)).toBeTrue();

    type OutputDataWithCoverage = FuzzTestResults & {
      stats: {
        measures: {
          CodeCoverageMeasure?: CodeCoverageMeasureStats;
        };
      };
      results: (FuzzTestResults["results"][number] & {
        coverageMeasure?: {
          current?: unknown;
          accum?: unknown;
          accumDelta?: unknown;
          globalDelta?: unknown;
        };
      })[];
    };

    const outputData = JSON5.parse<OutputDataWithCoverage>(
      fs.readFileSync(outputFile, "utf8")
    );

    expect(outputData.stats.measures.CodeCoverageMeasure).toBeDefined();
    const cov = outputData.stats.measures.CodeCoverageMeasure;
    expect(cov).toBeDefined();
    if (cov) {
      expect(cov.counters).toBeDefined();
      expect(typeof cov.counters.statementsTotal).toBe("number");
      expect(typeof cov.counters.statementsCovered).toBe("number");
      expect(typeof cov.counters.functionsTotal).toBe("number");
      expect(typeof cov.counters.functionsCovered).toBe("number");
      expect(typeof cov.counters.branchesTotal).toBe("number");
      expect(typeof cov.counters.branchesCovered).toBe("number");
      expect(Array.isArray(cov.files)).toBeTrue();
      expect(cov.files.length).toBeGreaterThan(0);
    }

    // Verify results[].coverageMeasure only retains `current` (accum/accumDelta/globalDelta omitted)
    expect(outputData.results.length).toBeGreaterThan(0);
    for (const r of outputData.results) {
      if (r.coverageMeasure) {
        expect(r.coverageMeasure.current).toBeDefined();
        expect(r.coverageMeasure.accum).toBeUndefined();
        expect(r.coverageMeasure.accumDelta).toBeUndefined();
        expect(r.coverageMeasure.globalDelta).toBeUndefined();
      }
    }
  });

  it("--debug: `*` scope", async () => {
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetFn = "testCoverageOneFile";

    const resDefault = await runCli([
      targetFile,
      targetFn,
      "--debug",
      "--max-tests",
      "1",
      "--seed",
      "cli_seed_debug_default",
    ]);
    expect(resDefault.status).toBe(0);
  });

  it("--debug: `runners` scope", async () => {
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetFn = "testCoverageOneFile";

    const resRunners = await runCli([
      targetFile,
      targetFn,
      "--debug",
      "runners",
      "--max-tests",
      "1",
      "--seed",
      "cli_seed_debug_runners",
    ]);
    expect(resRunners.status).toBe(0);
  });

  it("--debug: `ai` scope", async () => {
    const targetFile = "src/fuzzer/test_fixtures/Fuzzer.testfixtures.ts";
    const targetFn = "testCoverageOneFile";

    const resAi = await runCli([
      targetFile,
      targetFn,
      "--debug",
      "ai",
      "--max-tests",
      "1",
      "--seed",
      "cli_seed_debug_ai",
    ]);
    expect(resAi.status).toBe(0);
  });
});

function getFnNameAndModule(fnObj: unknown): {
  name?: string;
  module?: string;
} {
  if (typeof fnObj === "object" && fnObj !== null) {
    if (
      "_ref" in fnObj &&
      typeof fnObj._ref === "object" &&
      fnObj._ref !== null
    ) {
      const ref = fnObj._ref;
      const name =
        "name" in ref && typeof ref.name === "string" ? ref.name : undefined;
      const module =
        "module" in ref && typeof ref.module === "string"
          ? ref.module
          : undefined;
      return { name, module };
    }
    const name =
      "name" in fnObj && typeof fnObj.name === "string"
        ? fnObj.name
        : undefined;
    const module =
      "module" in fnObj && typeof fnObj.module === "string"
        ? fnObj.module
        : undefined;
    return { name, module };
  }
  return {};
}
