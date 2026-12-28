/**
 * Common compiler error details
 */
export type CompilerErrorDetails = {
  inputFile: string;
  outputFile?: string;
  output?: string[];
  configFilename?: string;
  cli?: string;
};

export type CompilerStaleness =
  | false
  | "notcompiled"
  | "sourcechanged"
  | "compilerchanged"
  | "configchanged";

/**
 * Base exception class for compiler errors.
 */
export class CompilerError<
  T extends CompilerErrorDetails = CompilerErrorDetails,
> extends Error {
  public details: T;
  constructor(message: string, details: T) {
    super(message);
    this.name = "CompilerError";
    this.details = details;
  }
}

/**
 * Messages from the Compiler to its worker
 */
export type CompilerMessageToWorker =
  | {
      command: "prepare";
      id: number;
      module: string;
    }
  | {
      command: "exit";
    };

/**
 * Messages from the worker to the Compiler
 */
export type CompilerMessageFromWorker =
  | {
      command: "prepare.result";
      id: number;
      success: true;
    }
  | {
      command: "prepare.result";
      id: number;
      success: false;
      errorName: string;
      errorMessage: string;
      errorStack?: string;
      details?: CompilerErrorDetails;
    };
