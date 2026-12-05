import { CompilerError, CompilerErrorDetails } from "../Types";

/**
 * Diagnostic source span reported by the Rust compiler
 */
export type RustCompilerDiagnosticSpan = {
  file: string;
  lineStart: number;
  lineEnd: number;
  colStart: number;
  colEnd: number;
};

/**
 * Rust compiler error details
 */
export type RustCompilerErrorDetails = CompilerErrorDetails & {
  cargoTomlPath?: string;
  commandCli?: string;
  diagnostics?: Array<{
    message: string;
    level: string;
    code?: string;
    span?: RustCompilerDiagnosticSpan;
    rendered?: string;
  }>;
};

/**
 * Exception class for Rust compiler errors.
 */
export class RustCompilerError extends CompilerError<RustCompilerErrorDetails> {
  constructor(message: string, details: RustCompilerErrorDetails) {
    if (!details.cli && details.commandCli) details.cli = details.commandCli;
    if (!details.configFilename && details.cargoTomlPath) {
      details.configFilename = details.cargoTomlPath;
    }
    super(message, details);
    this.name = "RustCompilerError";
  }
}
