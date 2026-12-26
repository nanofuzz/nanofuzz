import path from "node:path";
import { Worker } from "node:worker_threads";
import { findInAncestor } from "../Util";
import type {
  CompilerMessageFromWorker,
  CompilerMessageToWorker,
} from "./Types";

type CompileFailure = Extract<
  CompilerMessageFromWorker,
  { command: "prepare.result"; success: false }
>;

type PendingWorkerTask = {
  resolve: () => void;
  reject: (reason?: unknown) => void;
  createError: (message: CompileFailure) => Error;
};

let compilerWorker: Worker | undefined;
let requestId = 0;
const pendingRequests: Record<number, PendingWorkerTask> = {};

/**
 * Compiles a module on the shared worker. TypeScript instrumentation is selected
 * by the worker's instrumenter factory.
 *
 * @param modulePath Absolute path to the source module to compile.
 * @param createError Reconstructs the language-specific error from the worker response.
 * @returns A promise that resolves after compilation or rejects with the compiler error.
 */
export function compileInWorker(
  modulePath: string,
  createError: (message: CompileFailure) => Error
): Promise<void> {
  const worker = getCompilerWorker();
  return new Promise<void>((resolve, reject) => {
    const id = requestId++;
    const message: CompilerMessageToWorker = {
      command: "prepare",
      id,
      module: modulePath,
    };
    pendingRequests[id] = { resolve, reject, createError };
    try {
      worker.postMessage(message);
    } catch (error: unknown) {
      delete pendingRequests[id];
      reject(error);
    }
  });
} // fn: compileInWorker

/**
 * Creates the shared compiler worker on first use and installs response handlers.
 *
 * @returns The shared compiler worker instance.
 */
function getCompilerWorker(): Worker {
  if (compilerWorker) return compilerWorker;

  const currentDir = path.dirname(path.resolve(module.filename));
  const packageJsonPath = findInAncestor(currentDir, "package.json");
  const projectRoot = packageJsonPath
    ? path.dirname(packageJsonPath)
    : path.resolve(currentDir, "..", "..");
  const workerPath = path.resolve(
    path.join(projectRoot, "build", "workers", "CompilerWorker.js")
  );
  compilerWorker = new Worker(workerPath, { name: "CompilerWorker" });
  compilerWorker.on("message", handleWorkerMessage);
  compilerWorker.on("exit", (code) => {
    compilerWorker = undefined;
    Object.keys(pendingRequests).forEach((key) => {
      pendingRequests[Number(key)].reject(
        new Error(`CompilerWorker exited with code ${code}`)
      );
      delete pendingRequests[Number(key)];
    });
  });
  return compilerWorker;
} // fn: getCompilerWorker

/**
 * Settles the pending request associated with a worker response.
 *
 * @param message Result returned by the compiler worker.
 */
function handleWorkerMessage(message: CompilerMessageFromWorker): void {
  const pending = pendingRequests[message.id];
  if (!pending) {
    throw new Error(`No background compilation pending for ${message.id}`);
  }
  delete pendingRequests[message.id];

  if (message.success) {
    pending.resolve();
  } else {
    const error = pending.createError(message);
    if (message.errorStack) error.stack = message.errorStack;
    pending.reject(error);
  }
  console.info(
    `Background compilation# ${message.id} ${message.success ? "succeeded" : "failed"}`
  );
} // fn: handleWorkerMessage
