// Enable Node.js compile cache if supported by Node runtime (Node 22.8+)
import moduleApi from "node:module";
if (
  "enableCompileCache" in moduleApi &&
  typeof moduleApi.enableCompileCache === "function"
) {
  moduleApi.enableCompileCache();
}
import * as Commander from "commander";
import * as Config from "../Config";
import * as fs from "node:fs";
import { MultiBar, SingleBar, Presets } from "cli-progress";
import * as ParserAdapter from "../fuzzer/adapters/ParserAdapter";
import { ArgDef } from "../fuzzer/analysis/ArgDef";
import {
  CurrentRunStats,
  FuzzBusyStatusMessage,
  FuzzExecutionOptions,
  FuzzOptions,
  FuzzTestResults,
} from "../fuzzer/Types";
import {
  formatCompilingStatus,
  formatDuration,
  formatInstrumentingStatus,
  formatRunSummary,
} from "./FuzzTextFormatter";
import { FuzzerEngineVersion, FuzzerFactory } from "../fuzzer/FuzzerFactory";
import * as CompilerFactory from "../fuzzer/compilers/CompilerFactory";
import * as ProgramFactory from "../fuzzer/analysis/ProgramFactory";
import { parseCoverageScope } from "../fuzzer/measures/Util";
import path from "node:path";
import * as JSONN from "../Jsonn";
import { isError, getDisplayPath, CpuSampler } from "../fuzzer/Util";
import { isKeyedObject } from "../Util";
import { LlmAdapter } from "../fuzzer/adapters/LlmAdapter";
import { LlmDelayCalculator } from "../fuzzer/adapters/LlmDelayCalculator";
import { FuzzPinnedTest } from "../fuzzer/Types";
import { InputSchedulerType } from "../fuzzer/schedulers/Types";
import { FuzzConfigStore } from "../fuzzer/FuzzConfigStore";
import { ConsoleIsolator } from "./ConsoleIsolator";
import { runMcpServer, McpServerOptions } from "./McpServer";
import { CliDashboard } from "./dashboard/CliDashboard";
import { HeaderCard } from "./dashboard/cards/HeaderCard";
import { CoverageCard } from "./dashboard/cards/CoverageCard";
import pkg from "../../package.json";

const nanofuzzVersion = process.env.NANOFUZZ_VERSION ?? pkg.version;

/**
 * Command line interface for NaNofuzz.
 *
 * Usage: yarn nanofuzz --help
 *
 * Uses mostly pytest-compatible exitcodes:
 *   - Exit code 0: Tests ran and all passed successfully
 *   - Exit code 1: Tests ran and some of the tests failed
 *   - Exit code 2: User cancelled testing
 *   - Exit code 3: Internal error happened while running tests
 *                  Includes cases where no tests were run
 *                  (e.g., all inputs generated were skipped)
 *   - Exit code 4: Command line usage error
 *   - Exit code 5: <not used>
 */
const EXIT_OK = 0;
const ERROR_TEST_FAILURE = 1;
const USER_CANCELLED = 2;
const ERROR_INTERNAL = 3;
const ERROR_USAGE = 4;

function createProgram(): Commander.Command {
  const program = new Commander.Command();
  program
    .name("nanofuzz")
    .version(`NaNofuzz ${nanofuzzVersion}`)
    .argument(`<filename>`, `Module to test (or <file>::<fn>)`)
    .argument(`[function]`, `Function to test`)

    // -------------------------- Fuzzer Run Parameters -------------------------- //

    .option(
      `--output-file <filename>`,
      `Output file for test results (.json5 or .mpk)`
    )
    .option(
      `--max-runtime <integer>`,
      `Max runtime in ms (0=no limit)`,
      parseIntArgGeZero,
      3000
    )
    .option(
      `--max-tests <integer>`,
      `Max tests to run (0=no limit)`,
      parseIntArgGeZero,
      1000
    )
    .option(
      `--max-dupe-inputs <integer>`,
      `Max duplicate input streak`,
      parseIntArgGeZero,
      1000
    )
    .option(
      `--max-failures <integer>`,
      `Max test failures (0=no limit)`,
      parseIntArgGeZero,
      1
    )
    .option(
      `--fn-timeout <integer>`,
      `Per-test timeout (ms)`,
      parseIntArgGeZero,
      500
    )
    .option(
      `--host-startup-timeout <integer>`,
      `Runner startup timeout (ms)`,
      parseIntArgGeOne,
      20000
    )
    .option(
      `--max-runner-memory <integer>`,
      `Max RAM for runner host (MB)`,
      parseIntArgGeOne,
      8192
    )
    .option(`--seed <string>`, `PRNG seed for deterministic runs`)
    .option(`--no-shrink`, `Don't shrink failing inputs`)
    .option(
      `--max-shrink-time <integer>`,
      `Max shrinking time (ms, 0=no limit)`,
      parseIntArgGeZero,
      2000
    )
    .option(
      `--output-results <mode>`,
      `Return test results: all, interesting, failures, none`,
      parseOutputResults,
      "failures"
    )
    .option(`--no-progress-bar`, `Disable progress bar`)
    .option(`--dashboard`, `Show real-time fuzzing dashboard`)
    .option(`--config-file <filename>`, `Path to .json5 config file`)
    .option(`--no-config-file`, `Ignore .nano.json5 config`)
    .option(
      `--engine <v1|v2|v3|auto>`,
      `Fuzzer engine: auto,v1,v2,v3`,
      parseEngineOption,
      "auto"
    )
    .option(
      `--workers <integer|auto>`,
      `Number of worker processes`,
      parseWorkersOption,
      "auto"
    )

    // ------------------------------- Transformers ------------------------------ //

    .option(`--no-transformer`, `Disable input transformers`)

    // --------------------------------- Oracles --------------------------------- //

    .option(`--no-heuristic-oracle`, `Disable heuristic oracle`)
    .option(`--no-property-oracle`, `Disable property oracle`)
    .option(`--no-example-oracle`, `Disable example oracle`)

    // --------------------------------- Measures -------------------------------- //

    .option(`--no-coverage-measure`, `Don't measure code coverage`)
    .option(
      `--coverage-scope <tokens>`,
      `Combine: project, directimports, static`,
      parseCoverageScopeOption,
      "project static"
    )
    .option(`--no-failed-test-measure`, `Don't measure test failures`)

    // ----------------------------- Input Generators ---------------------------- //

    .option(`--no-ai-input-generator`, `Disable AI generator`)
    .option(`--no-mutation-input-generator`, `Disable mutation generator`)
    .option(`--no-random-input-generator`, `Disable random generator`)
    .option(`--no-user-input-generator`, `Disable user generator`)
    .option(`--no-seed-input-generator`, `Disable seed generator (saved tests)`)

    .option(`--model-provider <string>`, `AI provider (e.g. openai, copilot)`)
    .option(`--model-name <string>`, `AI model name`)
    .option(`--model-key <string>`, `AI model API key`)
    .option(`--model-endpoint <string>`, `AI model endpoint base URL`)
    .option(
      `--model-timeout <integer>`,
      `AI model request timeout in ms`,
      parseIntArgGeOne
    )
    .option(
      `--ai-cache-mode <mode>`,
      `AI cache mode: record, replay-*, passthrough`,
      parseAiCacheMode
    )
    .option(`--ai-cache-file <path>`, `AI cache file`)
    .option(
      `--ai-cache-delay <spec>`,
      `Alter AI replay latency (e.g. '500ms', '0.5x ~20% [50..500ms]')`,
      parseAiCacheDelay
    )
    .option(
      `--no-ai-input-backfeed`,
      `Don't send prior inputs to AI input generator`
    )
    .option(
      `--no-ai-coverage-guidance`,
      `Don't send uncovered code data to AI model`
    )
    .option(
      `--ai-policy <policy>`,
      `AI input policy: eager, seed`,
      parseAiPolicy,
      "eager"
    )

    // ------------------------ Composite Input Generator ------------------------ //

    .option(
      `--cig-scheduler <algo>`,
      `Scheduler: mab, ucb1, thompson, ewma, mopt, random, round-robin`,
      parseCigScheduler,
      "mab"
    )
    .option(
      `--cig-scheduler-ucb1-exploration <float>`,
      `UCB1 exploration constant (c)`,
      parseFloatArgGeZero,
      1.414
    )
    .option(
      `--cig-scheduler-thompson-prior-variance <float>`,
      `Thompson Sampling prior variance`,
      parseFloatArgGeZero,
      1.0
    )
    .option(
      `--cig-scheduler-ewma-alpha <float>`,
      `EWMA smoothing factor (alpha)`,
      parseFloatArgZeroToOne,
      0.2
    )
    .option(
      `--cig-scheduler-ewma-exploration <float>`,
      `EWMA exploration rate (epsilon)`,
      parseFloatArgZeroToOne,
      0.1
    )
    .option(
      `--cig-scheduler-mopt-swarm-size <integer>`,
      `MOpt particle swarm size`,
      parseIntArgGeOne,
      5
    )
    .option(
      `--cig-scheduler-mopt-period <integer>`,
      `MOpt pilot evaluation period`,
      parseIntArgGeOne,
      50
    )
    .option(
      `--cig-scheduler-mopt-inertia <float>`,
      `MOpt inertia weight (w)`,
      parseFloatArgZeroToOne,
      0.7
    )
    .option(
      `--cig-scheduler-mopt-exploration <float>`,
      `MOpt minimum generator probability`,
      parseFloatArgZeroToOne,
      0.05
    )
    .option(
      `--cig-scheduler-mab-lookback <integer>`,
      `MAB reward lookback window`,
      parseIntArgGeOne,
      500
    )
    .option(
      `--cig-scheduler-mab-exploration <float>`,
      `MAB random exploration rate`,
      parseFloatArgZeroToOne,
      0.1
    )
    .option(
      `--cig-input-chunk-size <integer>`,
      `Inputs generated per scheduler interrupt`,
      parseIntArgGeOne,
      20
    )
    .option(
      `--cig-input-focus <integer>`,
      `Bonus for newly interesting inputs`,
      parseIntArgGeOne,
      200
    )
    .option(
      `--cig-input-focus-decay <integer>`,
      `Decay rate for interesting input bonus`,
      parseIntArgGeZero,
      1
    )
    .option(`--cig-stats-checkpoints`, `Track generator selection statistics`)

    // -------------------------------- Language --------------------------------- //

    .option(
      `--rust-sanitizer <none|borrow|address>`,
      `Rust sanitizer: none, borrow, address`,
      parseRustSanitizer,
      "none"
    )

    // ------------------------------ System Cleanup ----------------------------- //

    .option(`--debug [scope]`, `Debug logging: *, runners, ai (default: *)`)
    .option(`--clear-compile-cache`, `Clear compiler cache before run`)
    .addHelpText(
      "after",
      "\nCommands:\n  mcp [options]                                    Start the NaNofuzz Model Context Protocol (MCP) server\n"
    );

  return program;
} // fn: createProgram

/**
 * Creates and configures the Commander Command instance for the `mcp` subcommand.
 *
 * @returns Configured Commander.Command instance for the MCP server CLI
 */
function createMcpProgram(): Commander.Command {
  const program = new Commander.Command();
  program
    .name("nanofuzz mcp")
    .description("Start the NaNofuzz Model Context Protocol (MCP) server")
    .option(
      "-w, --workspace <path>",
      "Root workspace directory for file resolution"
    )
    .option(
      "--transport <stdio|sse>",
      "MCP transport protocol: stdio, sse",
      parseMcpTransport,
      "stdio"
    )
    .option(
      "--port <integer>",
      "Port for SSE transport",
      parseIntArgGeOne,
      3000
    )
    .option(
      "--model-provider <string>",
      "AI provider (e.g. anthropic, openai, gemini, openrouter)"
    )
    .option("--model-name <string>", "AI model name")
    .option("--model-key <string>", "AI model API key")
    .option("--model-endpoint <string>", "AI model endpoint base URL")
    .option(
      "--model-timeout <integer>",
      "AI model request timeout in ms",
      parseIntArgGeOne
    )
    .option(
      "--workers <integer|auto>",
      "Number of worker processes",
      parseWorkersOption,
      "auto"
    )
    .option("--no-config-file", "Ignore .nano.json5 config")
    .option("--debug [scope]", "Debug logging: *, runners, ai (default: *)")
    .option("--log-file <path>", "Redirect debug logs to a file")
    .option("--clear-compile-cache", "Clear compiler cache before run");

  return program;
} // fn: createMcpProgram

export async function runCliInProcess(
  args: string[] = process.argv.slice(2)
): Promise<number> {
  let restoreCursor: (() => void) | undefined;
  let sigintListener: (() => void) | undefined;

  LlmAdapter.resetAbandoned();

  const isolator = ConsoleIsolator.activate({ isDebug: isDebugConfigured });

  try {
    if (args.length > 0 && args[0] === "mcp") {
      const mcpProgram = createMcpProgram();
      mcpProgram.exitOverride((_err: Commander.CommanderError) => {
        throw _err;
      });

      try {
        isolator.asCli(() => {
          mcpProgram.parse(args.slice(1), { from: "user" });
        });
      } catch (_e: unknown) {
        if (_e instanceof Commander.CommanderError && _e.exitCode === 0) {
          return EXIT_OK;
        }
        return ERROR_USAGE;
      }

      isolator.restore();
      const mcpOpts = mcpProgram.opts<McpServerOptions>();
      await runMcpServer(mcpOpts);
      return EXIT_OK;
    }

    const program = createProgram();

    program.exitOverride((_err: Commander.CommanderError) => {
      throw _err;
    });

    try {
      isolator.asCli(() => {
        program.parse(args, { from: "user" });
      });
    } catch (_e: unknown) {
      // Commander throws a CommanderError with exitCode = 0 when handling --help or --version.
      // In exitOverride() mode, catch this and return EXIT_OK (0) instead of treating it as a usage error.
      if (_e instanceof Commander.CommanderError && _e.exitCode === 0) {
        return EXIT_OK;
      }
      return ERROR_USAGE; // command line usage error
    }

    isolator.info(`NaNofuzz v${nanofuzzVersion}`);

    let filenameIn: string;
    let fnname: string;

    if (program.args.length >= 1 && program.args[0].includes("::")) {
      const delimIdx = program.args[0].indexOf("::");
      filenameIn = program.args[0].slice(0, delimIdx);
      fnname = program.args[0].slice(delimIdx + 2);
      if (!filenameIn || !fnname) {
        isolator.error(
          "Error: missing required arguments <filename> <function>"
        );
        return ERROR_USAGE;
      }
    } else if (program.args.length >= 2) {
      filenameIn = program.args[0];
      fnname = program.args[1];
    } else {
      isolator.error("Error: missing required arguments <filename> <function>");
      return ERROR_USAGE;
    }

    // Resolve the filename
    let filename: string;
    try {
      filename = require.resolve(filenameIn);
    } catch (_e: unknown) {
      const resolved = path.resolve(filenameIn);
      if (fs.existsSync(resolved)) {
        filename = resolved;
      } else {
        isolator.error(`Error: file not found: ${filenameIn}`);
        return ERROR_USAGE; // command line usage error
      }
    }

    if (fs.existsSync(filename) && fs.statSync(filename).isDirectory()) {
      isolator.error(`Error: '${filenameIn}' is a directory, not a file.`);
      return ERROR_USAGE;
    }

    const options = program.opts();

    // Resolve the output file
    const outfile = options["outputFile"]
      ? path.resolve(options["outputFile"])
      : undefined;

    const useDashboard = Boolean(options["dashboard"]);
    const showProgressBar = options["progressBar"] !== false && !useDashboard;

    // Setup update message handler & the progress bar
    const cpuSampler = new CpuSampler();
    let isCancelled = false;
    let isHeaderFlushed = false;
    let flushHeader = () => {};
    let lastWasMilestone = true;
    let lastStats: CurrentRunStats | undefined;
    let dashboard: CliDashboard | undefined;
    let multiBar: MultiBar | undefined;
    let progressBar: SingleBar | undefined;
    let resultsBar: SingleBar | undefined;
    const barSize = 20;
    let barBlocks: ("pass" | "fail")[] = [];
    let lastFailErrorCount = 0;

    restoreCursor = () => {
      if (dashboard) {
        dashboard.stop();
        dashboard = undefined;
      }
      isolator.asCli(() => {
        if (process.stderr.isTTY) process.stderr.write("\x1B[0m\x1B[?25h");
        if (process.stdout.isTTY) process.stdout.write("\x1B[0m\x1B[?25h");
      });
    }; // fn: restoreCursor
    process.on("exit", restoreCursor);

    const stopBars = () => {
      if (dashboard) {
        dashboard.stop();
        dashboard = undefined;
      }
      if (!lastWasMilestone && multiBar) {
        isolator.asCli(() => {
          multiBar?.stop();
          multiBar = undefined;
          progressBar = undefined;
          resultsBar = undefined;
          barBlocks = [];
          lastFailErrorCount = 0;
          lastWasMilestone = true;
          if (process.stderr.isTTY) process.stderr.write("\x1B[0m");
          if (process.stdout.isTTY) process.stdout.write("\x1B[0m");
          if (restoreCursor) restoreCursor();
        });
      }
    }; // fn: stopBars

    sigintListener = () => {
      if (isCancelled) {
        // ignore
      } else {
        isCancelled = true;
        if (dashboard) {
          dashboard.stop();
          dashboard = undefined;
        }
        stopBars();
        flushHeader();
        isolator.log("Cancellation requested. Stopping NaNofuzz...");

        // Upon SIGINT, abandon any in-flight AI requests or retries.
        LlmAdapter.abandon();
      }
    }; // fn: sigintListener

    process.on("SIGINT", sigintListener);

    const updateFn = (payload: FuzzBusyStatusMessage) => {
      if (isCancelled) return;
      if (dashboard) {
        dashboard.update(payload);
        if (payload.type === "testing-complete") {
          dashboard.stop();
          dashboard = undefined;
        }
        return;
      }
      switch (payload.type) {
        case "compiling": {
          stopBars();
          let displayFile = getDisplayPath(payload.file);
          if (displayFile.endsWith(".js")) {
            displayFile = displayFile.slice(0, -3) + ".ts";
          }
          isolator.log(
            formatCompilingStatus({ ...payload, file: displayFile })
          );
          break;
        }
        case "instrumenting": {
          stopBars();
          let displayFile = getDisplayPath(payload.file);
          if (displayFile.endsWith(".js")) {
            displayFile = displayFile.slice(0, -3) + ".ts";
          }
          isolator.log(
            formatInstrumentingStatus({ ...payload, file: displayFile })
          );
          break;
        }
        case "testing":
        case "waiting-for-generator":
        case "progress-tick": {
          flushHeader();
          if ("stats" in payload && payload.stats) {
            lastStats = payload.stats;
          }
          if (!showProgressBar) {
            break;
          }
          const elapsedSec =
            lastStats?.timers.startTime && lastStats.timers.startTime > 0
              ? (performance.now() - lastStats.timers.startTime) / 1000
              : 0;
          const totalExecuted =
            (lastStats?.counters.passedTests ?? 0) +
            (lastStats?.counters.failedTests ?? 0) +
            (lastStats?.counters.erroredTests ?? 0);
          const totalInputs =
            (lastStats?.counters.inputsInjected ?? 0) +
            (lastStats?.counters.inputsGenerated ?? 0);
          const inputsRate = formatThroughput(
            totalInputs,
            elapsedSec,
            "inputs"
          );
          const execsRate = formatThroughput(
            totalExecuted,
            elapsedSec,
            "execs"
          );
          const testResults = formatTestResults(lastStats);

          if (lastWasMilestone) {
            barBlocks = [];
            lastFailErrorCount = 0;
            isolator.asCli(() => {
              if (process.stderr.isTTY) process.stderr.write("\x1B[?25l");
              if (process.stdout.isTTY) process.stdout.write("\x1B[?25l");
              const isTty = Boolean(
                process.stderr.isTTY && !process.env.NO_COLOR
              );
              multiBar = new MultiBar(
                {
                  clearOnComplete: true,
                  linewrap: false,
                  barsize: barSize,
                  hideCursor: true,
                  gracefulExit: true,
                },
                Presets.shades_classic
              );
              const cpuToken = `${cpuSampler.getCpu()}% sys cpu`;
              progressBar = multiBar.create(
                100,
                0,
                {
                  runtime: formatDuration(elapsedSec),
                  inputsRate: inputsRate,
                  execsRate: execsRate,
                  rate: execsRate,
                  cpu: cpuToken,
                  coloredBar: "░".repeat(barSize),
                },
                {
                  format: isTty
                    ? " - Testing [{coloredBar}] {percentage}% @ {runtime}, {inputsRate}, {execsRate}, {cpu}"
                    : " - Testing [{bar}] {percentage}% @ {runtime}, {inputsRate}, {execsRate}, {cpu}",
                }
              );
              resultsBar = multiBar.create(
                100,
                0,
                {
                  results: testResults,
                },
                {
                  format: " - Results [{results}]",
                }
              );
              multiBar.update();
              lastWasMilestone = false;
            });
          }
          if (
            typeof payload.pct === "number" &&
            progressBar &&
            resultsBar &&
            multiBar
          ) {
            const pct = payload.pct;
            const pb = progressBar;
            const rb = resultsBar;
            const mb = multiBar;
            isolator.asCli(() => {
              const isTty = Boolean(
                process.stderr.isTTY && !process.env.NO_COLOR
              );
              const cpuToken = `${cpuSampler.getCpu()}% sys cpu`;
              const updateTokens: Record<string, string> = {
                runtime: formatDuration(elapsedSec),
                inputsRate: inputsRate,
                execsRate: execsRate,
                rate: execsRate,
                cpu: cpuToken,
              };
              if (isTty) {
                const targetBlocks = Math.max(
                  0,
                  Math.min(barSize, Math.floor((pct / 100) * barSize))
                );
                if (targetBlocks > barBlocks.length) {
                  const currentFailErrorCount =
                    (lastStats?.counters.failedTests ?? 0) +
                    (lastStats?.counters.erroredTests ?? 0);
                  const hasFailures =
                    currentFailErrorCount > lastFailErrorCount;
                  while (barBlocks.length < targetBlocks) {
                    barBlocks.push(hasFailures ? "fail" : "pass");
                  }
                  lastFailErrorCount = currentFailErrorCount;
                }
                updateTokens.coloredBar =
                  barBlocks
                    .map((b) =>
                      b === "fail" ? "\x1b[31m█\x1b[0m" : "\x1b[32m█\x1b[0m"
                    )
                    .join("") +
                  "░".repeat(Math.max(0, barSize - barBlocks.length)) +
                  "\x1b[0m";
              }
              pb.update(Math.max(0, Math.min(pct, 100)), updateTokens);
              rb.update(0, {
                results: testResults,
              });
              mb.update();
            });
          }
          break;
        }
        case "testing-complete": {
          stopBars();
          break;
        }
      }
    };

    // infrastructure options
    Config.override(
      "nanofuzz.fuzzer.hostStartupTimeout",
      options["hostStartupTimeout"]
    );
    if (options["rustSanitizer"] !== undefined) {
      Config.override("nanofuzz.rust.sanitizer", options["rustSanitizer"]);
    }
    if (options["maxRunnerMemory"] !== undefined) {
      Config.override(
        "nanofuzz.fuzzer.maxRunnerMemory",
        options["maxRunnerMemory"]
      );
    }

    if (options["shrink"] !== undefined) {
      Config.override("nanofuzz.fuzzer.shrinkFailures", options["shrink"]);
    }
    if (options["maxShrinkTime"] !== undefined) {
      Config.override(
        "nanofuzz.fuzzer.maxShrinkTime",
        options["maxShrinkTime"]
      );
    }

    // measure options
    if (options["coverageScope"] !== undefined) {
      Config.override(
        "nanofuzz.fuzzer.coverageScope",
        options["coverageScope"]
      );
    }

    // ai config options
    if (options["modelProvider"] !== undefined) {
      Config.override("nanofuzz.ai.provider", options["modelProvider"]);
    }
    if (options["modelName"] !== undefined) {
      Config.override("nanofuzz.ai.model", options["modelName"]);
    }
    if (options["modelKey"] !== undefined) {
      Config.override("nanofuzz.ai.apiKey", options["modelKey"]);
    }
    if (options["modelEndpoint"] !== undefined) {
      Config.override("nanofuzz.ai.endpoint", options["modelEndpoint"]);
    }
    if (options["modelTimeout"] !== undefined) {
      Config.override("nanofuzz.ai.requestTimeout", options["modelTimeout"]);
    }
    if (options["aiCacheMode"] !== undefined) {
      Config.override("nanofuzz.ai.cacheMode", options["aiCacheMode"]);
    }
    if (options["aiCacheFile"] !== undefined) {
      Config.override("nanofuzz.ai.cacheFile", options["aiCacheFile"]);
    }
    if (options["aiCacheDelay"] !== undefined) {
      Config.override("nanofuzz.ai.cacheDelay", options["aiCacheDelay"]);
    }
    if (options["aiInputBackfeed"] !== undefined) {
      Config.override(
        "nanofuzz.ai.backfeedPriorInputs",
        options["aiInputBackfeed"]
      );
    }
    if (options["aiCoverageGuidance"] !== undefined) {
      Config.override(
        "nanofuzz.ai.coverageGuidance",
        options["aiCoverageGuidance"]
      );
    }
    if (options["aiPolicy"] !== undefined) {
      Config.override("nanofuzz.ai.policy", options["aiPolicy"]);
    }

    // composite input generator config options
    if (options["cigScheduler"] !== undefined) {
      Config.override(
        "nanofuzz.generators.scheduler.impl",
        options["cigScheduler"]
      );
    }
    if (options["cigSchedulerUcb1Exploration"] !== undefined) {
      Config.override(
        "nanofuzz.generators.scheduler.ucb1.exploration",
        options["cigSchedulerUcb1Exploration"]
      );
    }
    if (options["cigSchedulerThompsonPriorVariance"] !== undefined) {
      Config.override(
        "nanofuzz.generators.scheduler.thompson.priorVariance",
        options["cigSchedulerThompsonPriorVariance"]
      );
    }
    if (options["cigSchedulerEwmaAlpha"] !== undefined) {
      Config.override(
        "nanofuzz.generators.scheduler.ewma.alpha",
        options["cigSchedulerEwmaAlpha"]
      );
    }
    if (options["cigSchedulerEwmaExploration"] !== undefined) {
      Config.override(
        "nanofuzz.generators.scheduler.ewma.exploration",
        options["cigSchedulerEwmaExploration"]
      );
    }
    if (options["cigSchedulerMoptSwarmSize"] !== undefined) {
      Config.override(
        "nanofuzz.generators.scheduler.mopt.swarmSize",
        options["cigSchedulerMoptSwarmSize"]
      );
    }
    if (options["cigSchedulerMoptPeriod"] !== undefined) {
      Config.override(
        "nanofuzz.generators.scheduler.mopt.period",
        options["cigSchedulerMoptPeriod"]
      );
    }
    if (options["cigSchedulerMoptInertia"] !== undefined) {
      Config.override(
        "nanofuzz.generators.scheduler.mopt.inertia",
        options["cigSchedulerMoptInertia"]
      );
    }
    if (options["cigSchedulerMoptExploration"] !== undefined) {
      Config.override(
        "nanofuzz.generators.scheduler.mopt.exploration",
        options["cigSchedulerMoptExploration"]
      );
    }
    if (options["cigSchedulerMabLookback"] !== undefined) {
      Config.override(
        "nanofuzz.generators.scheduler.mab.lookback",
        options["cigSchedulerMabLookback"]
      );
    }
    if (options["cigSchedulerMabExploration"] !== undefined) {
      Config.override(
        "nanofuzz.generators.scheduler.mab.exploration",
        options["cigSchedulerMabExploration"]
      );
    }
    Config.override(
      "nanofuzz.generators.compositeChunkSize",
      options["cigInputChunkSize"]
    );
    Config.override(
      "nanofuzz.generators.leaderboardInitialFocus",
      options["cigInputFocus"]
    );
    Config.override(
      "nanofuzz.generators.leaderboardFocusDecay",
      options["cigInputFocusDecay"]
    );
    Config.override(
      "nanofuzz.generators.compositeTrackCheckpoints",
      Boolean(options["cigStatsCheckpoints"])
    );

    // debug options
    const debugVal = options["debug"];
    if (debugVal !== false && debugVal !== undefined) {
      const scope =
        typeof debugVal === "string" ? debugVal.toLowerCase().trim() : "*";
      const scopes = scope.split(",").map((s) => s.trim());
      Config.override(
        "nanofuzz.debug.runners",
        scopes.includes("*") || scopes.includes("runners")
      );
      Config.override(
        "nanofuzz.ai.debug",
        scopes.includes("*") || scopes.includes("ai")
      );
    } else {
      Config.override("nanofuzz.debug.runners", false);
      Config.override("nanofuzz.ai.debug", false);
    }

    // Clear compiler cache if requested
    if (options["clearCompileCache"]) {
      CompilerFactory.clean();
    }

    try {
      await ParserAdapter.init();

      const programObj = ProgramFactory.fromFile(filename);
      const targetFnDef = programObj.functions[fnname];
      if (!targetFnDef) {
        if (fnname in programObj.functionsNotSupported) {
          const info = programObj.functionsNotSupported[fnname];
          isolator.error(
            `Error: Function '${fnname}' in ${filename} is not supported.`
          );
          if (info.argument) {
            isolator.error(`  - Argument: ${info.argument}`);
          }
          if (info.reason) {
            isolator.error(`  - Reason: ${info.reason}`);
          }
          return ERROR_USAGE;
        }
        isolator.error(`Error: Function '${fnname}' not found in ${filename}`);
        return ERROR_USAGE;
      }
      const fnRef = targetFnDef.getRef();
      const fnFuzzOptions = fnRef?.fuzzOptions;

      // Load companion .nano.json5 configuration and pinned tests (with version upgrade and migration)
      const useConfigFile = options["configFile"] !== false;
      const explicitConfigFile =
        typeof options["configFile"] === "string"
          ? options["configFile"]
          : undefined;
      const fnConfig = useConfigFile
        ? FuzzConfigStore.loadForFunction(
            filename,
            fnname,
            undefined,
            false,
            explicitConfigFile
          )
        : FuzzConfigStore.createDefaultFunctionConfig(fnname);
      const allowSeedInputs = options["seedInputGenerator"] !== false;
      const injectTests: FuzzPinnedTest[] = allowSeedInputs
        ? Object.values(fnConfig.tests ?? {})
        : [];

      function getEffectiveOption<K extends keyof FuzzOptions>(
        cliOptionName: string,
        fuzzOptKey: K,
        cliValue: FuzzOptions[K]
      ): FuzzOptions[K] {
        const isDefault =
          program.getOptionValueSource(cliOptionName) === "default";
        // Options explicitly saved in companion .nano.json5 file override in-source annotations and CLI defaults
        if (
          useConfigFile &&
          isDefault &&
          fnConfig.options &&
          fnConfig.options[fuzzOptKey] !== undefined
        ) {
          return fnConfig.options[fuzzOptKey]!;
        }
        // In-source options (e.g. annotations) override CLI defaults
        if (
          isDefault &&
          fnFuzzOptions &&
          fnFuzzOptions[fuzzOptKey] !== undefined
        ) {
          return fnFuzzOptions[fuzzOptKey]!;
        }
        // CLI default value
        return cliValue;
      } // fn: getEffectiveOption

      const executionOptions: FuzzExecutionOptions = {
        engine: options["engine"],
        workers: options["workers"],
        outputResults: options["outputResults"],
        precompile: false,
      };

      const effectiveMaxTests = getEffectiveOption(
        "maxTests",
        "maxTests",
        options["maxTests"]
      );

      const fuzzer = FuzzerFactory(
        filename,
        fnname,
        {
          argDefaults: ArgDef.getDefaultOptions(),
          maxTests:
            effectiveMaxTests === 0
              ? Number.MAX_SAFE_INTEGER
              : effectiveMaxTests,
          fnTimeout: getEffectiveOption(
            "fnTimeout",
            "fnTimeout",
            options["fnTimeout"]
          ),
          suiteTimeout: getEffectiveOption(
            "maxRuntime",
            "suiteTimeout",
            options["maxRuntime"]
          ),
          seed: options["seed"],
          maxDupeInputs: getEffectiveOption(
            "maxDupeInputs",
            "maxDupeInputs",
            options["maxDupeInputs"]
          ),
          maxFailures: getEffectiveOption(
            "maxFailures",
            "maxFailures",
            options["maxFailures"]
          ),
          useTransformer: options["transformer"],
          useImplicit: options["heuristicOracle"],
          useHuman: options["exampleOracle"],
          useProperty: options["propertyOracle"],
          outputFile: outfile,
          measures: {
            CoverageMeasure: {
              enabled: options["coverageMeasure"],
              weight: 1,
            },
            FailedTestMeasure: {
              enabled: options["failedTestMeasure"],
              weight: 1,
            },
          },
          generators: {
            AiInputGenerator: { enabled: options["aiInputGenerator"] },
            MutationInputGenerator: {
              enabled: options["mutationInputGenerator"],
            },
            RandomInputGenerator: {
              enabled: options["randomInputGenerator"],
            },
            UserInputGenerator: {
              enabled: options["userInputGenerator"] ?? true,
            },
          },
        },
        executionOptions
      );

      // Apply custom argument overrides from companion .nano.json5
      if (useConfigFile && fnConfig.argOverrides?.length) {
        FuzzConfigStore.applyArgOverrides(
          fuzzer.env.function,
          fnConfig.argOverrides,
          fuzzer.env.options.argDefaults
        );
      }

      const engine = fuzzer.engine;
      const scheduler = options["cigScheduler"] ?? "mab";
      const workersCount = fuzzer.workerCount;
      const workerWord =
        workersCount === 1 ? "1 worker" : `${workersCount} workers`;

      const displayPath = getDisplayPath(filename);

      const activeGenerators: string[] = [];
      if (injectTests.length > 0) {
        activeGenerators.push("Seed");
      }
      if (fuzzer.env.options.generators.RandomInputGenerator?.enabled) {
        activeGenerators.push("Random");
      }
      if (fuzzer.env.options.generators.MutationInputGenerator?.enabled) {
        activeGenerators.push("Mutation");
      }
      if (
        fuzzer.env.options.generators.AiInputGenerator?.enabled &&
        LlmAdapter.isConfigured()
      ) {
        const modelConfig = LlmAdapter.getConfig();
        const modelName =
          modelConfig.modelName ||
          (modelConfig.provider === "copilot" ? "copilot" : "");
        activeGenerators.push(modelName ? `AI (${modelName})` : "AI");
      }
      if (
        fuzzer.env.options.generators.UserInputGenerator?.enabled &&
        fuzzer.env.userGenerators.length > 0
      ) {
        activeGenerators.push(`User (${fuzzer.env.userGenerators[0].name})`);
      }

      isolator.log(`Target: ${displayPath}::${fnname}`);
      if (options["clearCompileCache"]) {
        isolator.log(" - Compile cache cleared");
      }

      // Bounce to allow waiting status updates to process
      await new Promise((resolve) => setImmediate(resolve));

      isHeaderFlushed = false;
      flushHeader = () => {
        if (isHeaderFlushed) return;
        isHeaderFlushed = true;
        isolator.log(`Inputs: ${activeGenerators.join(", ")}`);
        isolator.log(
          `Online: ${workerWord}, ${engine} engine, ${scheduler} scheduler`
        );
      }; // fn: flushHeader

      if (useDashboard) {
        const toolName = Config.get<string>("nanofuzz.name", "NaNofuzz");
        dashboard = new CliDashboard(
          [
            new HeaderCard({
              target: `${displayPath}::${fnname}`,
              toolName,
              toolVersion: nanofuzzVersion,
              engine,
              scheduler,
              options: fuzzer.env.options,
              cpuSampler,
            }),
            new CoverageCard(fuzzer.env.options),
          ],
          {
            asCli: (fn) => isolator.asCli(fn),
          }
        );
        dashboard.start();
      }

      let results: FuzzTestResults | undefined;
      try {
        results = await fuzzer
          .test(
            injectTests,
            undefined,
            { update: updateFn, granularity: 100, heartbeat: true },
            () => isCancelled
          )
          .catch((e: unknown) => {
            if (isCancelled || LlmAdapter.isAbandoned) {
              return undefined;
            }
            throw e;
          });
      } finally {
        if (dashboard) {
          dashboard.stop();
          dashboard = undefined;
        }
        flushHeader();
      }

      process.removeListener("SIGINT", sigintListener);
      process.removeListener("exit", restoreCursor);

      if (!results) {
        stopBars();
        return USER_CANCELLED;
      }

      if (outfile) {
        const covStats =
          typeof results.stats.measures.CodeCoverageMeasure === "function"
            ? await results.stats.measures.CodeCoverageMeasure()
            : undefined;
        JSONN.toFile(outfile, results, (k: string, v: unknown) =>
          k === "CodeCoverageMeasure"
            ? covStats
            : k === "coverageMeasure" && isKeyedObject(v)
              ? { globalDelta: v.globalDelta, accumDelta: v.accumDelta }
              : v
        );
      }

      stopBars();

      const diagnostics = fuzzer.getInputGeneratorDiagnostics();
      isolator.log(formatRunSummary(results, diagnostics, isCancelled));

      if (isCancelled) {
        return USER_CANCELLED;
      }

      const totalTestsRan =
        results.stats.counters.passedTests +
        results.stats.counters.failedTests +
        results.stats.counters.erroredTests;
      const totalTestsFailed =
        results.stats.counters.failedTests +
        results.stats.counters.erroredTests;

      if (totalTestsRan > 0) {
        if (totalTestsFailed > 0) {
          return ERROR_TEST_FAILURE; // tests ran and some failed
        } else {
          return EXIT_OK; // tests ran and none failed
        }
      } else {
        return ERROR_INTERNAL; // internal error (0 tests ran)
      }
    } catch (e: unknown) {
      stopBars();
      process.removeListener("SIGINT", sigintListener);
      process.removeListener("exit", restoreCursor);
      if (!isCancelled && !LlmAdapter.isAbandoned) {
        await LlmAdapter.flushCache(5000);
      }
      if (isError(e)) {
        if (e.stack) {
          isolator.error(e.stack);
        } else {
          isolator.error(`${e.name}: ${e.message}`);
        }
      } else {
        isolator.error("Unknown internal error");
      }
      return ERROR_INTERNAL; // internal error
    }
  } finally {
    if (sigintListener) process.removeListener("SIGINT", sigintListener);
    if (restoreCursor) process.removeListener("exit", restoreCursor);
    isolator.restore();
  }
} // fn: runCliInProcess

if (require.main === module) {
  runCliInProcess().then((code) => process.exit(code));
}

// ---------------------------- Parameter Validators --------------------------- //

function parseFloatArgGeZero(value: string, _previous: number): number {
  const parsedValue = parseFloat(value);
  if (isNaN(parsedValue)) {
    throw new Commander.InvalidArgumentError("Not a number");
  }
  if (parsedValue < 0) {
    throw new Commander.InvalidArgumentError("Negative number not allowed");
  }
  return parsedValue;
} // fn: parseFloatArgGeZero

function isInputSchedulerType(val: string): val is InputSchedulerType {
  return (
    val === "mab" ||
    val === "random" ||
    val === "round-robin" ||
    val === "ucb1" ||
    val === "thompson" ||
    val === "ewma" ||
    val === "mopt"
  );
}

function parseCigScheduler(
  value: string,
  _previous: string
): InputSchedulerType {
  if (isInputSchedulerType(value)) {
    return value;
  }
  throw new Commander.InvalidArgumentError(
    `Invalid cig scheduler '${value}'. Allowed: mab, random, round-robin, ucb1, thompson, ewma, mopt`
  );
} // fn: parseCigScheduler

function parseOutputResults(value: string, _previous: string): string {
  const allowed = ["all", "interesting", "failures", "none"];
  if (!allowed.includes(value)) {
    throw new Commander.InvalidArgumentError(
      `Invalid output results mode '${value}'. Allowed: ${allowed.join(", ")}`
    );
  }
  return value;
} // fn: parseOutputResults

function parseAiCacheMode(value: string, _previous: string): string {
  const allowed = [
    "passthrough",
    "record",
    "replay-record",
    "replay-error",
    "replay-passthrough",
  ];
  if (!allowed.includes(value)) {
    throw new Commander.InvalidArgumentError(
      `Invalid ai cache mode '${value}'. Allowed: ${allowed.join(", ")}`
    );
  }
  return value;
} // fn: parseAiCacheMode

function parseAiCacheDelay(value: string, _previous: string): string {
  try {
    LlmDelayCalculator.parse(value);
    return value;
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new Commander.InvalidArgumentError(
      `Invalid ai cache delay '${value}': ${msg}`
    );
  }
} // fn: parseAiCacheDelay

function parseCoverageScopeOption(value: string, _previous: string): string {
  try {
    parseCoverageScope(value);
    return value;
  } catch (_e) {
    throw new Commander.InvalidArgumentError(
      `Invalid coverage scope '${value}'. Allowed tokens: 'project', 'directimports', 'static'`
    );
  }
} // fn: parseCoverageScopeOption

function parseAiPolicy(value: string, _previous: string): string {
  const normalized = value.toLowerCase().trim();
  if (normalized === "eager" || normalized === "seed") {
    return normalized;
  }
  throw new Commander.InvalidArgumentError(
    `Invalid ai policy '${value}'. Allowed: eager, seed`
  );
} // fn: parseAiPolicy

function parseFloatArgZeroToOne(value: string, _previous: number): number {
  const parsedValue = parseFloatArgGeZero(value, _previous);
  if (parsedValue > 1) {
    throw new Commander.InvalidArgumentError("Number > 1 not allowed");
  }
  return parsedValue;
} // fn: parseFloatArgZeroToOne

function parseIntArgGeZero(value: string, _previous: number): number {
  const parsedValue = parseInt(value);
  if (isNaN(parsedValue)) {
    throw new Commander.InvalidArgumentError("Not a number");
  }
  if (parsedValue < 0) {
    throw new Commander.InvalidArgumentError("Negative number not allowed");
  }
  return parsedValue;
} // fn: parseNonNegIntArg

function parseIntArgGeOne(value: string, _previous: number): number {
  const parsedValue = parseIntArgGeZero(value, _previous);
  if (parsedValue < 1) {
    throw new Commander.InvalidArgumentError("Zero not allowed");
  }
  return parsedValue;
} // fn: parseGeOneIntArg

function parseWorkersOption(
  value: string,
  _previous: number | "auto"
): number | "auto" {
  if (value.toLowerCase() === "auto") {
    return "auto";
  }
  return parseIntArgGeOne(value, 1);
} // fn: parseWorkersOption

function parseEngineOption(
  value: string,
  _previous: FuzzerEngineVersion
): FuzzerEngineVersion {
  const normalized = value.toLowerCase();
  if (
    normalized === "v1" ||
    normalized === "v2" ||
    normalized === "v3" ||
    normalized === "auto"
  ) {
    return normalized;
  }
  throw new Commander.InvalidArgumentError(
    `Invalid engine '${value}'. Allowed: v1, v2, v3, auto`
  );
} // fn: parseEngineOption

function parseRustSanitizer(value: string, _previous: string): string {
  const allowed = ["none", "borrow", "address"];
  const normalized = value.toLowerCase();
  if (allowed.includes(normalized)) {
    return normalized;
  }
  throw new Commander.InvalidArgumentError(
    `Invalid rust sanitizer '${value}'. Allowed: ${allowed.join(", ")}`
  );
} // fn: parseRustSanitizer

function parseMcpTransport(value: string, _previous: string): "stdio" | "sse" {
  const normalized = value.toLowerCase();
  if (normalized === "stdio" || normalized === "sse") {
    return normalized;
  }
  throw new Commander.InvalidArgumentError(
    `Invalid transport '${value}'. Allowed: stdio, sse`
  );
} // fn: parseMcpTransport

// ------------------------------ Format Helpers ----------------------------- //

export { formatDuration };

export function formatThroughput(
  total: number,
  elapsedSec: number,
  unit: "execs" | "inputs" = "execs"
): string {
  const perSecUnit = unit === "inputs" ? "inputs/s" : "execs/s";
  const perMinUnit = unit === "inputs" ? "inputs/min" : "execs/min";
  const perHourUnit = unit === "inputs" ? "inputs/hr" : "execs/hr";
  if (elapsedSec <= 0 || isNaN(elapsedSec)) {
    return `0 ${perSecUnit}`;
  }
  if (total === 0) {
    if (elapsedSec < 60) {
      return `0 ${perSecUnit}`;
    }
    if (elapsedSec < 3600) {
      return `0 ${perMinUnit}`;
    }
    return `0 ${perHourUnit}`;
  }

  const ratePerSec = total / elapsedSec;
  if (ratePerSec >= 1) {
    return `${Math.round(ratePerSec)} ${perSecUnit}`;
  }

  const ratePerMin = ratePerSec * 60;
  if (ratePerMin >= 1) {
    return `${Math.round(ratePerMin)} ${perMinUnit}`;
  }

  const ratePerHour = ratePerSec * 3600;
  return `${Math.round(ratePerHour)} ${perHourUnit}`;
} // fn: formatThroughput

export const formatRate = formatThroughput;

export type TestCounters = {
  failedTests?: number;
  passedTests?: number;
  inputsSkipped?: number;
  dupesGenerated?: number;
  erroredTests?: number;
};

export function formatTestResults(
  countersOrStats?: CurrentRunStats | TestCounters
): string {
  if (!countersOrStats) return "";
  const c: TestCounters =
    "counters" in countersOrStats ? countersOrStats.counters : countersOrStats;
  const parts: string[] = [];
  if ((c.failedTests ?? 0) > 0) {
    parts.push(`Failed: ${c.failedTests}`);
  }
  if ((c.passedTests ?? 0) > 0) {
    parts.push(`Passed: ${c.passedTests}`);
  }
  if ((c.inputsSkipped ?? 0) > 0) {
    parts.push(`Skipped: ${c.inputsSkipped}`);
  }
  if ((c.dupesGenerated ?? 0) > 0) {
    parts.push(`Dupes: ${c.dupesGenerated}`);
  }
  if ((c.erroredTests ?? 0) > 0) {
    parts.push(`Errored: ${c.erroredTests}`);
  }
  return parts.join(", ");
} // fn: formatTestResults

export function formatTestCounts(
  countersOrStats?: CurrentRunStats | TestCounters
): string {
  if (!countersOrStats) return "";
  const c: TestCounters =
    "counters" in countersOrStats ? countersOrStats.counters : countersOrStats;
  const parts: string[] = [];
  if ((c.failedTests ?? 0) > 0) {
    parts.push(`Fail: ${c.failedTests}`);
  }
  if ((c.passedTests ?? 0) > 0) {
    parts.push(`Pass: ${c.passedTests}`);
  }
  if ((c.inputsSkipped ?? 0) > 0) {
    parts.push(`Skip: ${c.inputsSkipped}`);
  }
  if ((c.dupesGenerated ?? 0) > 0) {
    parts.push(`Dupe: ${c.dupesGenerated}`);
  }
  if ((c.erroredTests ?? 0) > 0) {
    parts.push(`Err: ${c.erroredTests}`);
  }
  if (parts.length === 0) {
    return "";
  }
  return ` [${parts.join(", ")}]`;
} // fn: formatTestCounts

// ------------------------------ Helper Functions ----------------------------- //

function isDebugConfigured(): boolean {
  return (
    Config.get<boolean>("nanofuzz.ai.debug", false) ||
    Config.get<boolean>("nanofuzz.debug.runners", false)
  );
} // fn: isDebugConfigured
