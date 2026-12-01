import { CompilerError, CompilerErrorDetails } from "../Types";

/**
 * Diagnostic source location reported by the Go compiler
 */
export type GoCompilerDiagnosticSpan = {
  file: string;
  line: number;
  col: number;
};

/**
 * Go compiler error details
 */
export type GoCompilerErrorDetails = CompilerErrorDetails & {
  goModPath?: string;
  commandCli?: string;
  diagnostics?: Array<{
    message: string;
    level?: string;
    span?: GoCompilerDiagnosticSpan;
    rendered?: string;
  }>;
};

/**
 * Exception class for Go compiler errors.
 */
export class GoCompilerError extends CompilerError<GoCompilerErrorDetails> {
  constructor(message: string, details: GoCompilerErrorDetails) {
    if (!details.cli && details.commandCli) details.cli = details.commandCli;
    if (!details.configFilename && details.goModPath) {
      details.configFilename = details.goModPath;
    }
    super(message, details);
    this.name = "GoCompilerError";
  }
}
