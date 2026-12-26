// Enable Node.js compile cache if supported by Node runtime (Node 22.8+)
import moduleApi from "node:module";
if (
  "enableCompileCache" in moduleApi &&
  typeof moduleApi.enableCompileCache === "function"
) {
  moduleApi.enableCompileCache();
}
import { parentPort } from "worker_threads";
import type {
  CompilerMessageToWorker,
  CompilerMessageFromWorker,
} from "./Types";
import * as CompilerFactory from "./CompilerFactory";
import * as InstrumenterFactory from "./InstrumenterFactory";
import { isError } from "../Util";
import { CompilerError } from "./Types";
import { FuzzStatusUpdater } from "../Types";

console.debug("CompilerWorker started");

// Process messages from the main thread
parentPort?.on("message", processMessage);

function processMessage(message: CompilerMessageToWorker): void {
  switch (message.command) {
    case "prepare": {
      try {
        const compiler = CompilerFactory.fromSourcefile(message.module);
        if (!compiler) {
          throw new Error(`No compiler found for module: ${message.module}`);
        }
        const updateFn: FuzzStatusUpdater = (status) => {
          if (status.type === "compiling") {
            console.log(` - Compile...: ${status.file}`);
          } else if (status.type === "instrumenting") {
            console.log(` - Instrument: ${status.file}`);
          }
        };
        const compiledModule = compiler.compileSync(updateFn);
        const instrument = InstrumenterFactory.fromCompiler(compiler);
        instrument?.(compiledModule, updateFn);

        const reply: CompilerMessageFromWorker = {
          command: "prepare.result",
          success: true,
          id: message.id,
        };
        parentPort?.postMessage(reply);
      } catch (error: unknown) {
        const reply: CompilerMessageFromWorker = {
          command: "prepare.result",
          success: false,
          id: message.id,
          errorName: isError(error) ? error.name : "Error",
          errorMessage: isError(error) ? error.message : String(error),
          ...(isError(error) && error.stack ? { errorStack: error.stack } : {}),
          ...(error instanceof CompilerError ? { details: error.details } : {}),
        };
        parentPort?.postMessage(reply);
      }
      break;
    }
    case "exit": {
      console.debug("CompilerWorker exiting");
      parentPort?.close();
    }
  }
} // fn: processMessage
