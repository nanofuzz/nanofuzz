// Enable Node.js compile cache if supported by Node runtime (Node 22.8+)
import * as moduleApi from "node:module";
if (
  "enableCompileCache" in moduleApi &&
  typeof moduleApi.enableCompileCache === "function"
) {
  moduleApi.enableCompileCache();
}
import * as JSONN from "../../../Jsonn";
import * as path from "node:path";
import * as fs from "node:fs";
import vm from "node:vm";
import seedrandom from "seedrandom";
import { Worker } from "node:worker_threads";
import { serialize, deserialize } from "node:v8";
import { RunnerInput, TypeHint, ValidatorResult } from "../Types";
import { isError } from "../../Util";
import { isRecord } from "../../../Util";

const realStdoutWrite = process.stdout.write.bind(process.stdout);
let stdinBuffer = Buffer.alloc(0);

setup();

main().catch((err) => {
  console.error("JavascriptRunnerHost fatal error:", err);
  process.exit(1);
});

function isStringArray(val: unknown): val is string[] {
  return Array.isArray(val) && val.every((item) => typeof item === "string");
}

function isPromiseLike(val: unknown): val is PromiseLike<unknown> {
  return (
    val !== null &&
    (typeof val === "object" || typeof val === "function") &&
    "then" in val &&
    typeof Reflect.get(val, "then") === "function"
  );
}

function getGlobalPaths(): string[] {
  const paths = Reflect.get(moduleApi, "globalPaths");
  return isStringArray(paths) ? paths : [];
}

/**
 * Main entry point for the JavascriptRunnerHost process.
 * This function reads RunnerInput messages from stdin, executes
 * the target function, and writes RunnerResult messages to stdout.
 */
async function main() {
  const initialFilename = process.argv[2];
  const initialFnName = process.argv[3];
  const coverageScope = process.argv[4] || "project";
  const directPkgs: string[] = process.argv[5]
    ? JSON.parse(process.argv[5])
    : [];
  const collectStaticArg = process.argv[6];
  const isRespawn = collectStaticArg === "respawn";
  const collectStatic =
    collectStaticArg !== undefined ? collectStaticArg === "true" : true;

  if (
    coverageScope.includes("directimports") &&
    Array.isArray(directPkgs) &&
    directPkgs.length > 0
  ) {
    setupDirectImportsHook(directPkgs);
  }

  const loadedModules: Record<string, unknown> = {};

  const getTargetFunction = (
    filenameToLoad: string,
    fnNameToLoad: string
  ): ((...args: unknown[]) => unknown) => {
    let resolvedPath = path.resolve(filenameToLoad);
    try {
      if (fs.existsSync(resolvedPath)) {
        resolvedPath = fs.realpathSync(resolvedPath);
      }
    } catch {
      // ignore
    }
    addOriginalNodeModulePaths(resolvedPath);
    if (!(resolvedPath in loadedModules) || !require.cache[resolvedPath]) {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      loadedModules[resolvedPath] = require(resolvedPath);
    }
    const mod = loadedModules[resolvedPath];
    let fnToExec: unknown;
    if (isRecord(mod)) {
      // Check exported function
      fnToExec = mod[fnNameToLoad];

      // Use __nanofuzz_get__ accessor for unexported functions)
      if (
        typeof fnToExec !== "function" &&
        typeof mod.__nanofuzz_get__ === "function"
      ) {
        try {
          fnToExec = Reflect.apply(mod.__nanofuzz_get__, mod, [fnNameToLoad]);
        } catch {
          // Identifier not found or evaluation failed
        }
      }
    } else if (typeof mod === "function") {
      fnToExec = mod;
    }

    if (typeof fnToExec !== "function") {
      throw new Error(
        `Could not find function '${fnNameToLoad}' in ${resolvedPath}`
      );
    }

    const fn = fnToExec;
    return (...args: unknown[]) => fn(...args);
  };

  startHeartbeat(250);
  try {
    if (initialFilename && initialFnName) {
      getTargetFunction(initialFilename, initialFnName);
    }
  } catch (err: unknown) {
    stopHeartbeat();
    sendMsg({
      tag: "error",
      name: isError(err) ? err.name : "ModuleLoadError",
      message: isError(err) ? err.message : String(err),
      stack: isError(err) ? err.stack : undefined,
      source: "host",
      seq: -1,
    });
    // Park until parent process reads error and kills the host (Option A)
    await new Promise<void>(() => {});
  } finally {
    stopHeartbeat();
  }

  // Send READY message
  sendMsg("READY");

  // Send initial coverage info
  if (isRespawn) {
    sendMsg({});
  } else {
    const rawCoverage = getGlobalCoverageData() ?? {};
    if (!collectStatic) {
      resetCoverageCounters(rawCoverage);
    }
    sendMsg(rawCoverage);
  }

  // Main loop
  while (true) {
    let header: Buffer;
    try {
      header = await readBytes(4);
    } catch {
      break; // stdin closed or EOF
    }

    const length = header.readUInt32BE(0);
    const payloadBuf = await readBytes(length);
    const input: RunnerInput & { timeout?: number } = deserialize(payloadBuf);

    // Propagate dynamic environment variables (e.g. NANOFUZZ_PROVENANCE)
    if (input.env && typeof input.env === "object") {
      Object.assign(process.env, input.env);
    }

    resetCoverageCounters(Reflect.get(globalThis, "__coverage__"));

    const targetFilename = initialFilename;
    const targetFnName = initialFnName;

    if (!targetFilename || !targetFnName) {
      throw new Error("Target filename or function name missing");
    }

    const fnToExec = getTargetFunction(targetFilename, targetFnName);
    const typeHints = input.typeHints ?? [];
    let hydratedArgs: unknown[];
    try {
      hydratedArgs = input.args.map((arg, i) =>
        transformArg(arg, i < typeHints.length ? typeHints[i] : undefined, i)
      );
    } catch (e: unknown) {
      sendMsg({
        tag: "error",
        name: "ArgumentError",
        message: isError(e) ? e.message : String(e),
        source: "put",
        seq: input.seq,
      });
      continue;
    }

    const repetitions = Math.max(1, input.repetitions);

    const results: Array<{
      tag: "value" | "timeout" | "skip" | "error";
      value?: unknown;
      name?: string;
      message?: string;
      stack?: string;
      source?: "put" | "host";
      coverageData?: unknown;
      validators?: Record<string, ValidatorResult>;
    }> = [];

    // Batch invoke generator batchsize times to avoid duplicative IPC bridge traversals
    if (repetitions > 1) {
      for (let b = 0; b < repetitions; b++) {
        const exec = await invokeWithTimeout(
          fnToExec,
          hydratedArgs,
          input.timeout
        );
        if (exec.tag === "timeout") {
          results.push({ tag: "timeout", validators: {} });
        } else if (exec.tag === "skip") {
          results.push({
            tag: "skip",
            message: exec.errMsg ?? "",
            validators: {},
          });
        } else if (exec.tag === "error") {
          results.push({
            tag: "error",
            name: exec.errName ?? "Error",
            message: exec.errMsg ?? "",
            stack: exec.errStack,
            source: "put",
            validators: {},
          });
        } else {
          results.push({
            tag: "value",
            value:
              exec.value !== undefined ? sanitizeOutput(exec.value) : undefined,
            validators: {},
          });
        }
      }
    } else {
      const exec = await invokeWithTimeout(
        fnToExec,
        hydratedArgs,
        input.timeout
      );

      const validatorResults: Record<string, ValidatorResult> = {};
      if (
        exec.tag !== "skip" &&
        input.validators &&
        input.validators.length > 0
      ) {
        const fuzzResultObj =
          exec.tag === "error"
            ? {
                in: hydratedArgs,
                out: undefined,
                exception: true as const,
                timeout: false,
                exceptionDetails: {
                  name: exec.errName ?? "Error",
                  message: exec.errMsg ?? "",
                  stack: exec.errStack,
                  cause: exec.errCause,
                },
              }
            : {
                in: hydratedArgs,
                out:
                  exec.tag === "value" ? sanitizeOutput(exec.value) : undefined,
                exception: false as const,
                timeout: exec.tag === "timeout",
              };

        for (const vName of input.validators) {
          try {
            const vFn = getTargetFunction(targetFilename, vName);
            const vExec = await invokeWithTimeout(
              vFn,
              [fuzzResultObj],
              input.timeout
            );
            if (vExec.tag === "value") {
              let normVal = sanitizeOutput(vExec.value);
              // Normalize legacy boolean | undefined returns to standard verdicts
              if (normVal === true) {
                normVal = "pass";
              } else if (normVal === false) {
                normVal = "fail";
              } else if (normVal === undefined) {
                normVal = "unknown";
              }
              validatorResults[vName] = {
                tag: "value",
                value: normVal,
              };
            } else if (vExec.tag === "timeout") {
              validatorResults[vName] = { tag: "timeout" };
            } else if (vExec.tag === "skip") {
              validatorResults[vName] = {
                tag: "skip",
                message: vExec.errMsg ?? "",
              };
            } else if (vExec.errName === "AssertionError") {
              validatorResults[vName] = {
                tag: "value",
                value: ["fail", vExec.errMsg ?? "assertion failed"],
              };
            } else {
              validatorResults[vName] = {
                tag: "error",
                name: vExec.errName ?? "PropertyValidatorError",
                message: vExec.errMsg ?? "Property validator error",
                stack: vExec.errStack,
              };
            }
          } catch (e: unknown) {
            validatorResults[vName] = {
              tag: "error",
              name: isError(e) ? e.name : "ValidatorNotFoundError",
              message: isError(e) ? e.message : String(e),
              stack: isError(e) ? e.stack : undefined,
            };
          }
        }
      }

      if (exec.tag === "timeout") {
        results.push({
          tag: "timeout",
          validators: validatorResults,
        });
      } else if (exec.tag === "skip") {
        results.push({
          tag: "skip",
          message: exec.errMsg ?? "",
          validators: validatorResults,
        });
      } else if (exec.tag === "error") {
        results.push({
          tag: "error",
          name: exec.errName ?? "Error",
          message: exec.errMsg ?? "",
          stack: exec.errStack,
          source: "put",
          validators: validatorResults,
        });
      } else {
        results.push({
          tag: "value",
          value: sanitizeOutput(exec.value),
          validators: validatorResults,
        });
      }
    }

    const currentCoverage = input.collect?.coverageData
      ? extractDynamicCoverage(getGlobalCoverageData() ?? {})
      : undefined;

    if (results.length > 0 && currentCoverage) {
      results[0].coverageData = currentCoverage;
    }

    sendMsg({
      results,
      seq: input.seq,
      coverageData: currentCoverage,
    });
  }
} // fn: main

async function invokeWithTimeout(
  fnToExec: (...args: unknown[]) => unknown,
  args: unknown[],
  timeout?: number
): Promise<{
  tag: "value" | "timeout" | "skip" | "error";
  value?: unknown;
  errName?: string;
  errMsg?: string;
  errStack?: string;
  errCause?: { name: string; message: string; stack?: string };
}> {
  try {
    const startExecTime = performance.now();
    let value: unknown;
    if (timeout && timeout > 0) {
      value = functionTimeout(fnToExec)(timeout, ...args);
    } else {
      value = fnToExec(...args);
    }

    if (isPromiseLike(value)) {
      if (timeout && timeout > 0) {
        const elapsed = performance.now() - startExecTime;
        const remainingTimeout = Math.max(1, timeout - elapsed);
        let timer: NodeJS.Timeout | undefined;
        const timeoutPromise = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            const err = new Error("Script execution timed out");
            Reflect.set(err, "code", "ERR_SCRIPT_EXECUTION_TIMEOUT");
            reject(err);
          }, remainingTimeout);
          if (typeof timer.unref === "function") {
            timer.unref();
          }
        });

        try {
          value = await Promise.race([value, timeoutPromise]);
        } finally {
          if (timer !== undefined) {
            clearTimeout(timer);
          }
        }
      } else {
        value = await value;
      }
    }
    return { tag: "value", value };
  } catch (e: unknown) {
    const isTimeout =
      isError(e) &&
      (("code" in e && e.code === "ERR_SCRIPT_EXECUTION_TIMEOUT") ||
        e.message.includes("Script execution timed out"));
    if (isTimeout) {
      return { tag: "timeout" };
    } else if (isError(e) && e.name === "UnsatisfiedAssumption") {
      return { tag: "skip", errMsg: e.message };
    } else if (isError(e)) {
      let causeObj:
        | { name: string; message: string; stack?: string }
        | undefined;
      const rawCause = Reflect.get(e, "cause");
      if (isError(rawCause)) {
        causeObj = {
          name: rawCause.name,
          message: rawCause.message,
          stack: rawCause.stack,
        };
      } else if (rawCause !== undefined && rawCause !== null) {
        causeObj = {
          name: typeof rawCause === "object" ? "Object" : "Error",
          message: String(rawCause),
        };
      }
      return {
        tag: "error",
        errName: e.name,
        errMsg: e.message,
        errStack: e.stack ?? "",
        errCause: causeObj,
      };
    } else {
      return {
        tag: "error",
        errName: "UnknownJavascriptRunnerError",
        errMsg: "unknown",
        errStack: "<no stack>",
      };
    }
  }
} // fn: invokeWithTimeout

function setupNodePath() {
  const globalPaths = getGlobalPaths();
  const nodePath = process.env.NODE_PATH;
  if (nodePath) {
    const extraPaths = nodePath.split(path.delimiter).filter(Boolean);
    for (const p of extraPaths) {
      if (!globalPaths.includes(p)) {
        globalPaths.push(p);
      }
    }
  }
}

/**
 * Sets up the environment for the JavascriptRunnerHost process, including
 * setting up NODE_PATH and redirecting console output to stderr.
 */
function setup() {
  setupNodePath();

  // Redirect all console output away from stdout so IPC stdout is 100% clean
  const toStderr = (...args: unknown[]) => {
    process.stderr.write(
      args
        .map((a) => (typeof a === "string" ? a : JSONN.stringify(a)))
        .join(" ") + "\n"
    );
  };
  console.log = toStderr;
  console.debug = toStderr;
  console.info = toStderr;
  console.warn = toStderr;
  console.error = toStderr;

  process.stdout.write = (
    chunk: string | Uint8Array,
    encoding?: BufferEncoding | ((err?: Error | null) => void),
    callback?: (err?: Error | null) => void
  ): boolean => {
    if (typeof encoding === "function") {
      return process.stderr.write(chunk, encoding);
    }
    return process.stderr.write(chunk, encoding, callback);
  };

  process.stdin.on("data", (chunk: Buffer) => {
    stdinBuffer = Buffer.concat([stdinBuffer, chunk]);
  });

  // Ignore SIGINT in runner host; lifecycle is managed exclusively by the parent process
  process.on("SIGINT", () => {});

  process.on("unhandledRejection", (reason) => {
    // Prevent unhandled promise rejections in background tasks from crashing the host
    console.error("Unhandled promise rejection:", reason);
  });
} // fn: setup

let heartbeatWorker: Worker | undefined;

/**
 * Start the heartbeat worker thread, sending heartbeat messages at the specified interval.
 *
 * @param intervalMs The interval in milliseconds between heartbeat messages.
 */
function startHeartbeat(intervalMs = 250): void {
  stopHeartbeat();
  try {
    const workerCode = `
      const fs = require("node:fs");
      const v8 = require("node:v8");

      const interval = ${intervalMs};

      const timer = setInterval(() => {
        try {
          const payload = v8.serialize("HEART");
          const msg = Buffer.alloc(4 + payload.length);
          msg.writeUInt32BE(payload.length, 0);
          payload.copy(msg, 4);
          fs.writeSync(1, msg);
        } catch {
          clearInterval(timer);
        }
      }, interval);
    `;

    heartbeatWorker = new Worker(workerCode, { eval: true });
    if (heartbeatWorker.unref) {
      heartbeatWorker.unref();
    }
  } catch {
    // Ignore worker creation errors if worker_threads unavailable
  }
} // fn: startHeartbeat

/**
 * Stops the heartbeat worker thread, if it is running.
 */
function stopHeartbeat(): void {
  if (heartbeatWorker) {
    try {
      heartbeatWorker.terminate();
    } catch {
      // Ignore
    }
    heartbeatWorker = undefined;
  }
} // fn: stopHeartbeat

/**
 * Wraps a function with a timeout.
 *
 * @param fnToCall The function to wrap.
 * @returns A new function that accepts a timeout and the original function's arguments.
 */
function functionTimeout(
  fnToCall: (...args: unknown[]) => unknown
): (timeout: number | undefined, ...args: unknown[]) => unknown {
  const script = new vm.Script(`returnValue = function_();`);

  return (timeout: number | undefined, ...args: unknown[]): unknown => {
    const context: Record<string, unknown> = {
      global: globalThis,
      globalThis,
      returnValue: undefined,
      function_: () => fnToCall(...args),
    };
    Object.defineProperty(context, "__coverage__", {
      get() {
        return Reflect.get(globalThis, "__coverage__");
      },
      set(v) {
        Reflect.set(globalThis, "__coverage__", v);
      },
      configurable: true,
      enumerable: true,
    });

    script.runInNewContext(context, timeout ? { timeout } : {});
    return context.returnValue;
  };
} // fn: functionTimeout

/**
 * Transforms an argument based on the provided type hint.
 *
 * @param val The value to transform.
 * @param hint The type hint guiding the transformation.
 * @returns The transformed value.
 */
function transformArg(
  val: unknown,
  hint: TypeHint | undefined,
  argIndex: number = 0
): unknown {
  if (isRecord(val) && val["__nanofuzz_type"] === "prng") {
    const rawSeed = val["seed"];
    if (
      rawSeed !== undefined &&
      rawSeed !== null &&
      (typeof rawSeed !== "string" || rawSeed.length > 0)
    ) {
      return seedrandom(String(rawSeed));
    }
    return Math.random;
  }

  if (val === null || val === undefined || hint === undefined) {
    return val;
  }

  if (hint === "bytes") {
    if (val instanceof Uint8Array) return val;
    if (Array.isArray(val) && isNumberArray(val)) return new Uint8Array(val);
    if (typeof val === "string") return new TextEncoder().encode(val);
    return val;
  }

  if (typeof hint === "object") {
    if (hint.kind === "array" && Array.isArray(val)) {
      return val.map((item) => transformArg(item, hint.element, argIndex));
    }

    if (hint.kind === "set") {
      if (val instanceof Set) {
        const set = new Set<unknown>();
        for (const item of val) {
          set.add(transformArg(item, hint.element));
        }
        return set;
      }
      if (Array.isArray(val)) {
        const items = val.map((item) => transformArg(item, hint.element));
        return new Set(items);
      }
    }

    if (hint.kind === "dictionary") {
      if (val instanceof Map) {
        const map = new Map<unknown, unknown>();
        for (const [k, v] of val.entries()) {
          map.set(transformArg(k, hint.key), transformArg(v, hint.value));
        }
        return map;
      }
      if (Array.isArray(val)) {
        const entries: [unknown, unknown][] = [];
        for (const item of val) {
          if (isEntryPair(item)) {
            entries.push([
              transformArg(item[0], hint.key),
              transformArg(item[1], hint.value),
            ]);
          }
        }
        return new Map(entries);
      }
      if (isRecord(val)) {
        const map = new Map<unknown, unknown>();
        for (const [k, v] of Object.entries(val)) {
          map.set(transformArg(k, hint.key), transformArg(v, hint.value));
        }
        return map;
      }
    }

    if (hint.kind === "tuple" && (Array.isArray(val) || isRecord(val))) {
      if (Array.isArray(val)) {
        return val.map((item, i) =>
          i < hint.elements.length ? transformArg(item, hint.elements[i]) : item
        );
      }
    }

    if (hint.kind === "object" && isRecord(val)) {
      const res: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val)) {
        res[k] = k in hint.fields ? transformArg(v, hint.fields[k]) : v;
      }
      return res;
    }

    if (hint.kind === "union") {
      for (const arm of hint.arms) {
        const transformed = transformArg(val, arm);
        if (transformed !== val) {
          return transformed;
        }
      }
      return val;
    }
  }

  return val;
} // fn: transformArg

/**
 * Sanitizes the output object by converting complex data structures into
 * plain JavaScript objects for serialization back to the fuzzer. This
 * includes converting Uint8Arrays to arrays, Sets to arrays, & Maps to objects.
 *
 * @param obj The object to sanitize.
 * @returns The sanitized object.
 */
function sanitizeOutput(obj: unknown): unknown {
  if (typeof obj === "function" || typeof obj === "symbol") {
    return String(obj);
  }
  return obj;
} // fn: sanitizeOutput

/**
 * Reads the specified number of bytes from stdin.
 *
 * @param bytes The number of bytes to read.
 * @returns A promise that resolves to a Buffer containing the read bytes.
 */
async function readBytes(bytes: number): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    if (stdinBuffer.length >= bytes) {
      const res = stdinBuffer.subarray(0, bytes);
      stdinBuffer = stdinBuffer.subarray(bytes);
      resolve(res);
      return;
    }

    const onData = () => {
      if (stdinBuffer.length >= bytes) {
        cleanup();
        const res = stdinBuffer.subarray(0, bytes);
        stdinBuffer = stdinBuffer.subarray(bytes);
        resolve(res);
      }
    };

    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };

    const onClose = () => {
      cleanup();
      reject(new Error("EOF on stdin"));
    };

    const cleanup = () => {
      process.stdin.removeListener("data", onData);
      process.stdin.removeListener("error", onError);
      process.stdin.removeListener("close", onClose);
    };

    process.stdin.on("data", onData);
    process.stdin.on("error", onError);
    process.stdin.on("close", onClose);
  });
} // fn: readBytes

/**
 * Sends a message to the fuzzer.
 *
 * @param data The data to send.
 */
function sendMsg(data: unknown): void {
  try {
    const payload = serialize(data);
    const message = Buffer.alloc(4 + payload.length);
    message.writeUInt32BE(payload.length, 0);
    payload.copy(message, 4);
    realStdoutWrite(message);
  } catch (err: unknown) {
    process.stderr.write(
      `HOST SENDMSG ERROR: ${isError(err) ? (err.stack ?? err.message) : String(err)}\n`
    );
  }
} // fn: sendMsg

/**
 * Resets the coverage counters in the given coverage data.
 *
 * @param covData The coverage data object whose counters should be reset.
 */
function resetCoverageCounters(covData: unknown): void {
  if (isCoverageMap(covData)) {
    for (const fileKey of Object.keys(covData)) {
      const fileCoverage = covData[fileKey];
      if (fileCoverage) {
        if (fileCoverage.b) {
          for (const bKey of Object.keys(fileCoverage.b)) {
            const arr = fileCoverage.b[bKey];
            if (Array.isArray(arr)) {
              arr.fill(0);
            }
          }
        }
        if (fileCoverage.s) {
          for (const sKey of Object.keys(fileCoverage.s)) {
            fileCoverage.s[sKey] = 0;
          }
        }
        if (fileCoverage.f) {
          for (const fKey of Object.keys(fileCoverage.f)) {
            fileCoverage.f[fKey] = 0;
          }
        }
      }
    }
  }
} // fn: resetCoverageCounters

/**
 * Extracts the dynamic coverage data from the given coverage map.
 *
 * @param covData The coverage data object to extract from.
 * @returns A record mapping file paths to their coverage data.
 */
function extractDynamicCoverage(
  covData: unknown
): Record<string, FileCoverageData> {
  const result: Record<string, FileCoverageData> = {};

  if (isCoverageMap(covData)) {
    for (const fileKey of Object.keys(covData)) {
      const fileCoverage = covData[fileKey];
      if (fileCoverage) {
        result[fileKey] = {
          path: fileCoverage.path || fileKey,
          s: fileCoverage.s,
          f: fileCoverage.f,
          b: fileCoverage.b,
        };
      }
    }
  }

  return result;
} // fn: extractDynamicCoverage

/**
 * Adds original project node_modules search paths to moduleApi.globalPaths
 * so dependencies (e.g. json5) installed in the target project workspace
 * can be resolved even when code is executed from a temp instrumentation directory.
 */
function addOriginalNodeModulePaths(filename: string): void {
  if (!filename) return;

  let realPath = path.resolve(filename);

  // Strip nanofuzz temp directory prefix if present
  // Matches e.g. .../inst-<hash>/Users/... or .../tsc/<id>/Users/...
  const match = realPath.match(/(?:inst-[a-f0-9]+|tsc[/\\]\d+)[/\\](.+)$/i);
  if (match && match[1]) {
    let candidate = match[1];
    if (!path.isAbsolute(candidate)) {
      if (process.platform === "win32" && candidate.match(/^[a-z][/\\]/i)) {
        candidate = candidate.charAt(0) + ":" + candidate.substring(1);
      } else {
        candidate = "/" + candidate;
      }
    }
    realPath = candidate;
  }

  const origDir = path.dirname(realPath);
  const nodePaths = getNodeModulePaths(origDir);
  const globalPaths = getGlobalPaths();

  for (const p of nodePaths) {
    if (!globalPaths.includes(p)) {
      globalPaths.push(p);
    }
    if (!module.paths.includes(p)) {
      module.paths.push(p);
    }
  }
} // fn: addOriginalNodeModulePaths

/**
 * Returns node_modules directory paths from a starting directory up to root.
 */
function getNodeModulePaths(dir: string): string[] {
  const paths: string[] = [];
  let curr = path.resolve(dir);
  while (true) {
    paths.push(path.join(curr, "node_modules"));
    const parent = path.dirname(curr);
    if (parent === curr) break;
    curr = parent;
  }
  return paths;
}

function isNumberArray(val: unknown[]): val is number[] {
  return val.every((x) => typeof x === "number");
}

function isEntryPair(val: unknown): val is [unknown, unknown] {
  return Array.isArray(val) && val.length >= 2;
}

function isCoverageMap(
  val: unknown
): val is Record<string, FileCoverageData | undefined> {
  return typeof val === "object" && val !== null;
}

function getGlobalCoverageData(): unknown {
  return Reflect.get(globalThis, "__coverage__");
}

/**
 * Resolves the top-level package name for a file inside node_modules.
 */
function getPackageNameFromPath(filePath: string): string | undefined {
  const norm = path.resolve(filePath).replace(/\\/g, "/");
  const idx = norm.lastIndexOf("/node_modules/");
  if (idx === -1) return undefined;

  const sub = norm.substring(idx + "/node_modules/".length);
  const parts = sub.split("/");
  if (parts.length === 0 || !parts[0]) return undefined;

  if (parts[0].startsWith("@") && parts.length > 1) {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0];
} // fn: getPackageNameFromPath

/**
 * Sets up istanbul-lib-hook to instrument directly imported 3rd-party packages on require.
 */
function setupDirectImportsHook(directPkgs: string[]): void {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { hookRequire } = require("istanbul-lib-hook");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { createInstrumenter } = require("istanbul-lib-instrument");

  const directSet = new Set(directPkgs.map((p) => p.toLowerCase()));
  const instrumenter = createInstrumenter({
    produceSourceMap: true,
    coverageGlobalScope: "global",
  });
  let isInstrumenting = false;

  hookRequire(
    (filePath: string) => {
      const pkg = getPackageNameFromPath(filePath);
      return pkg !== undefined && directSet.has(pkg.toLowerCase());
    },
    (code: string, opts: unknown) => {
      if (isInstrumenting) return code;
      if (code.includes("__coverage__") || code.includes("cov_")) {
        return code;
      }
      const filename =
        isRecord(opts) && "filename" in opts ? String(opts.filename) : "";
      isInstrumenting = true;
      try {
        return instrumenter.instrumentSync(code, filename);
      } finally {
        isInstrumenting = false;
      }
    },
    { extensions: [".js", ".cjs"] }
  );
} // fn: setupDirectImportsHook

type FileCoverageData = {
  path?: string;
  statementMap?: Record<string, unknown>;
  fnMap?: Record<string, unknown>;
  branchMap?: Record<string, unknown>;
  s?: Record<string, number>;
  f?: Record<string, number>;
  b?: Record<string, number[]>;
};
