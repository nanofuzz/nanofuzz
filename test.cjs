// Enable Node.js compile cache if supported by Node runtime (Node 22.8+)
const moduleApi = require("node:module");
if (
  "enableCompileCache" in moduleApi &&
  typeof moduleApi.enableCompileCache === "function"
) {
  moduleApi.enableCompileCache();
}
const fs = require("fs");
const path = require("path");
const os = require("os");
const { spawn } = require("child_process");

const isVerbose = process.argv.includes("--verbose");

// Determine test files to run
function getTestFiles() {
  const fileArgs = [];
  for (let i = 2; i < process.argv.length; i++) {
    const arg = process.argv[i];
    if (arg === "--verbose") continue;
    if (arg === "-j" || arg === "--jobs") {
      i++;
      continue;
    }
    if (arg.startsWith("-j=") || arg.startsWith("--jobs=")) continue;
    fileArgs.push(arg);
  }

  // If specific files or filter keywords were passed via CLI args
  if (fileArgs.length > 0) {
    const allFiles = findTestFiles("src");
    return allFiles.filter((file) =>
      fileArgs.some((arg) => file.includes(arg) || path.basename(file) === arg)
    );
  }

  return findTestFiles("src");
} // fn: getTestFiles

// Find all test/spec files under a directory
function findTestFiles(dir) {
  const jsTestPattern = /\.(test|spec)\.[tm]?[js]$/;
  const relativeFiles = fs.readdirSync(dir, { recursive: true });
  return relativeFiles
    .filter((f) => {
      const relPath = f.replace(/\\/g, "/");
      const base = path.basename(relPath);
      const isJsTest = jsTestPattern.test(base);
      const isPyTest =
        !relPath.includes("test_fixtures/") &&
        (base.endsWith("_test.py") || base.startsWith("test_")) &&
        base.endsWith(".py");
      return isJsTest || isPyTest;
    })
    .map((f) => path.join(dir, f).replace(/\\/g, "/"));
} // fn: findTestFiles

// Prioritize known longer running test files to run early in the queue.
// Interleave heavy suites across distinct disaffinity domains (CLI/TS, OCaml, Python, Rust, Java, Go)
// so initial workers start long-running tasks immediately without blocking each other.
function sortTestFiles(files) {
  const priority = [
    // Phase 1: Heavy language runner suites (one per disaffinity domain)
    "CommandLine.test.ts",
    "OxcamlRunner.test.ts",
    "PythonRunner.test.ts",
    "RustRunner.test.ts",
    "JavaRunner.test.ts",
    "GoRunner.test.ts",
    "VirgilRunner.test.ts",

    // Phase 2: Heavy fuzzer execution suites (interleaved across domains)
    "Fuzzer.test.ts",
    "FuzzerOxcaml.test.ts",
    "FuzzerPython.test.ts",
    "FuzzerRust.test.ts",
    "FuzzerJava.test.ts",
    "FuzzerGo.test.ts",
    "FuzzerVirgil.test.ts",

    // Phase 3: Coverage measures & multi-worker campaigns
    "FuzzerExamples1.test.ts",
    "CoverageMeasureOxcaml.test.ts",
    "CoverageMeasureRust.test.ts",
    "CoverageMeasureJava.test.ts",
    "CoverageMeasureGo.test.ts",
    "CoverageMeasureVirgil.test.ts",
    "FuzzerCoverageOneFile.test.ts",
    "FuzzerExamples2.test.ts",
    "FuzzerTypescript.test.ts",

    // Phase 4: Compilers, adapters, and harnesses
    "CargoTestAdapter.test.ts",
    "RustCompiler.test.ts",
    "VirgilCompiler.test.ts",
    "VirgilTestAdapter.test.ts",
    "JUnitTestAdapter.test.ts",
    "JavaCompiler.test.ts",
    "DuneTestAdapter.test.ts",
    "OxcamlCompiler.test.ts",
    "OxcamlHarness.test.ts",
    "PytestAdapter.test.ts",
    "GoTestAdapter.test.ts",
    "GoCompiler.test.ts",
    "JavascriptRunner.test.ts",
    "TypescriptCompiler.test.ts",
    "Agent.test.ts",
    "CommandLineAiCache.test.ts",
    "VscodeLmAdapter.test.ts",
    "FuzzerCoverageMultiFile.test.ts",
  ];

  return [...files].sort((a, b) => {
    const pA = priority.findIndex((p) => a.includes(p));
    const pB = priority.findIndex((p) => b.includes(p));
    if (pA !== -1 && pB !== -1) return pA - pB;
    if (pA !== -1) return -1;
    if (pB !== -1) return 1;
    return a.localeCompare(b);
  });
} // fn: sortTestFiles

// Disaffinity groups: suites within the same group must not execute concurrently.
// Partitioned by runtime domain to prevent resource/compiler thrashing and timeout starvation
// within a single runtime while allowing concurrent execution across different runtimes.
const disaffinityGroups = [
  // Heavy general fuzzing engine & multi-worker campaigns
  [
    "CommandLine.test.ts",
    "Fuzzer.test.ts",
    "FuzzerCoverageOneFile.test.ts",
    "FuzzerCoverageMultiFile.test.ts",
  ],
  // Subprocess-heavy Python runner & fuzzer suites
  ["PythonRunner.test.ts", "FuzzerPython.test.ts"],
  // Subprocess-heavy Rust runner & fuzzer suites
  ["RustRunner.test.ts", "FuzzerRust.test.ts"],
  // Subprocess-heavy Java runner & fuzzer suites
  ["JavaRunner.test.ts", "FuzzerJava.test.ts"],
  // Subprocess-heavy OCaml/OxCaml runner & fuzzer suites
  ["OxcamlRunner.test.ts", "FuzzerOxcaml.test.ts"],
  // Subprocess-heavy Go runner & fuzzer suites
  ["GoRunner.test.ts", "FuzzerGo.test.ts"],
  // Subprocess-heavy Virgil runner & fuzzer suites
  ["VirgilRunner.test.ts", "FuzzerVirgil.test.ts"],
];

function hasConflict(fileA, fileB) {
  const baseA = path.basename(fileA);
  const baseB = path.basename(fileB);
  for (const group of disaffinityGroups) {
    const hasA = group.some((g) => baseA === g || fileA.includes(g));
    const hasB = group.some((g) => baseB === g || fileB.includes(g));
    if (hasA && hasB) return true;
  }
  return false;
} // fn: hasConflict

function canRunFile(candidateFile, currentlyRunningFiles) {
  for (const running of currentlyRunningFiles) {
    if (hasConflict(candidateFile, running)) {
      return false;
    }
  }
  return true;
} // fn: canRunFile

// Run a single test file in a spawned Node or pytest process
function runTestFile(file) {
  return new Promise((resolve) => {
    const startTime = Date.now();
    const isPython = file.endsWith(".py");
    const jasmineBin = path.resolve("./node_modules/jasmine/bin/jasmine.js");

    const cmd = isPython ? "pytest" : process.execPath;
    const args = isPython
      ? [file]
      : ["--no-experimental-strip-types", jasmineBin, file];

    // Resolve workspace .venv binary path if it exists
    const venvDir = path.resolve(process.cwd(), ".venv");
    const venvBin = path.join(
      venvDir,
      process.platform === "win32" ? "Scripts" : "bin"
    );
    const hasVenv = fs.existsSync(venvBin);

    const pathEnvKey =
      Object.keys(process.env).find((k) => k.toLowerCase() === "path") ||
      "PATH";
    const pathDelimiter = process.platform === "win32" ? ";" : ":";
    const envPath = hasVenv
      ? `${venvBin}${pathDelimiter}${process.env[pathEnvKey] || ""}`
      : process.env[pathEnvKey] || "";

    const testEnv = {
      ...process.env,
      FORCE_COLOR: "1",
      [pathEnvKey]: envPath,
    };

    const child = spawn(cmd, args, {
      cwd: process.cwd(),
      env: testEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let hasResolved = false;

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    function finish(code, err) {
      if (hasResolved) return;
      hasResolved = true;

      const durationMs = Date.now() - startTime;
      const durationSec = (durationMs / 1000).toFixed(2);

      if (err) {
        stderr += `\nProcess execution error: ${err.message}\n`;
        code = code ?? 1;
      }

      let specs = 0;
      let failures = 0;

      if (isPython) {
        const passedMatch = stdout.match(/(\d+)\s+passed/i);
        const failedMatch = stdout.match(/(\d+)\s+failed/i);
        const passed = passedMatch ? parseInt(passedMatch[1], 10) : 0;
        const failed = failedMatch ? parseInt(failedMatch[1], 10) : 0;
        specs = passed + failed;
        failures = failed;
        if (specs === 0 && (code ?? 1) !== 0) {
          failures = 1;
          specs = 1;
        } else if (specs === 0 && (code ?? 0) === 0) {
          specs = 1;
        }
      } else {
        // Parse spec count if present in Jasmine output
        const specsMatch = stdout.match(/(\d+)\s+specs?,\s+(\d+)\s+failures?/i);
        specs = specsMatch ? parseInt(specsMatch[1], 10) : 0;
        failures = specsMatch
          ? parseInt(specsMatch[2], 10)
          : (code ?? 1) !== 0
            ? 1
            : 0;
      }

      resolve({
        file,
        code: code ?? 1,
        durationMs,
        durationSec,
        specs,
        failures,
        stdout,
        stderr,
      });
    }

    child.on("error", (err) => {
      finish(1, err);
    });

    child.on("exit", (code) => {
      finish(code);
    });

    child.on("close", (code) => {
      finish(code);
    });
  });
}

async function main() {
  const rawFiles = getTestFiles();
  if (rawFiles.length === 0) {
    console.log("No test files found matching criteria.");
    process.exit(0);
  }

  const testFiles = sortTestFiles(rawFiles);
  const totalFiles = testFiles.length;

  let jobsOverride = process.env.JOBS
    ? parseInt(process.env.JOBS, 10)
    : undefined;
  for (let i = 2; i < process.argv.length; i++) {
    if (process.argv[i] === "-j" || process.argv[i] === "--jobs") {
      if (i + 1 < process.argv.length) {
        jobsOverride = parseInt(process.argv[i + 1], 10);
      }
    } else if (process.argv[i].startsWith("-j=")) {
      jobsOverride = parseInt(process.argv[i].slice(3), 10);
    } else if (process.argv[i].startsWith("--jobs=")) {
      jobsOverride = parseInt(process.argv[i].slice(7), 10);
    }
  }

  const cpus = os.availableParallelism
    ? os.availableParallelism()
    : os.cpus().length;
  const innerWorkers = 2;

  // Allocate outer workers assuming 2 inner fuzzer workers per test file (floor(cpus / 2))
  const maxConcurrency = Math.min(
    jobsOverride && !isNaN(jobsOverride) && jobsOverride >= 1
      ? jobsOverride
      : Math.max(1, Math.floor(cpus / innerWorkers)),
    totalFiles
  );

  console.log(
    `Running ${totalFiles} test file${totalFiles > 1 ? "s" : ""} across ${maxConcurrency} test worker${maxConcurrency > 1 ? "s" : ""} (${innerWorkers} NaNofuzz workers per test)...\n`
  );

  const overallStartTime = Date.now();
  const results = [];
  let completedCount = 0;
  let totalSpecsRun = 0;
  let totalFailures = 0;

  const queue = [...testFiles];
  const runningFiles = new Set();
  let waiters = [];

  // Phase 0: If CommandLineClearCache test is present, run it first in isolation
  // before all other tests to both test --clear-compile-cache and ensure a clean compiler cache.
  const clearCacheIdx = queue.findIndex((f) =>
    f.includes("CommandLineClearCache.test.ts")
  );
  if (clearCacheIdx !== -1) {
    const clearCacheFile = queue.splice(clearCacheIdx, 1)[0];
    const res = await runTestFile(clearCacheFile);
    results.push(res);
    completedCount++;
    totalSpecsRun += res.specs;
    totalFailures += res.failures;
    const statusTag = res.code === 0 ? "✓ PASS" : "❌ FAIL";
    const progress = `[${completedCount}/${totalFiles}]`;
    console.log(
      `${progress.padStart(7)} ${statusTag} ${clearCacheFile} (${res.durationSec}s)`
    );
    if (res.code !== 0) {
      console.log(
        `\n--- FAILURE OUTPUT: ${clearCacheFile} ---\n${res.stdout}\n${res.stderr}\n--- END FAILURE OUTPUT ---\n`
      );
    }
  }

  function notifyWaiters() {
    const list = waiters;
    waiters = [];
    for (const resolve of list) {
      resolve();
    }
  }

  function waitForChange() {
    return new Promise((resolve) => {
      waiters.push(resolve);
    });
  }

  function pickNextFile() {
    for (let i = 0; i < queue.length; i++) {
      const candidate = queue[i];
      if (canRunFile(candidate, runningFiles)) {
        queue.splice(i, 1);
        runningFiles.add(candidate);
        return candidate;
      }
    }
    return null;
  }

  // Work queue worker pool with disaffinity scheduling
  async function worker() {
    while (true) {
      const file = pickNextFile();
      if (!file) {
        if (queue.length === 0) {
          break;
        }
        await waitForChange();
        continue;
      }

      try {
        const res = await runTestFile(file);
        results.push(res);
        completedCount++;
        totalSpecsRun += res.specs;
        totalFailures += res.failures;

        const statusTag = res.code === 0 ? "✓ PASS" : "❌ FAIL";
        const progress = `[${completedCount}/${totalFiles}]`;
        console.log(
          `${progress.padStart(7)} ${statusTag} ${res.file} (${res.durationSec}s)`
        );

        if (isVerbose && res.stdout) {
          process.stdout.write(res.stdout);
        }

        // Print output inline if test failed
        if (res.code !== 0) {
          console.error(`\n--- FAILURE OUTPUT: ${res.file} ---`);
          if (res.stdout && !isVerbose) console.error(res.stdout);
          if (res.stderr) console.error(res.stderr);
          console.error(`--- END FAILURE OUTPUT ---\n`);
        }
      } finally {
        runningFiles.delete(file);
        notifyWaiters();
      }
    }
  }

  // Spawn initial set of worker loops
  const workers = Array.from(
    { length: Math.min(maxConcurrency, totalFiles) },
    () => worker()
  );

  await Promise.all(workers);

  const totalTimeSec = ((Date.now() - overallStartTime) / 1000).toFixed(2);
  const failedResults = results.filter((r) => r.code !== 0);

  console.log("\n" + "=".repeat(60));
  if (failedResults.length > 0) {
    console.error(
      `❌ TEST RUN FAILED: ${failedResults.length}/${totalFiles} file${totalFiles > 1 ? "s" : ""} failed.`
    );
    console.error(
      `Summary: ${totalSpecsRun} specs total, ${totalFailures} failed across ${totalFiles} file${totalFiles > 1 ? "s" : ""} in ${totalTimeSec}s.\n`
    );
    process.exit(1);
  } else {
    console.log(`✅ ALL TESTS PASSED!`);
    console.log(
      `Summary: ${totalSpecsRun} specs total across ${totalFiles} file${totalFiles > 1 ? "s" : ""} in ${totalTimeSec}s.\n`
    );
    process.exit(0);
  }
}

main().catch((err) => {
  console.error("Fatal error running parallel tests:", err);
  process.exit(1);
});
