import { CompilerError, CompilerErrorDetails } from "../Types";

/**
 * Diagnostic source location reported by the Java compiler
 */
export type JavaCompilerDiagnosticSpan = {
  file: string;
  line: number;
  col: number;
};

/**
 * Java compiler error details
 */
export type JavaCompilerErrorDetails = CompilerErrorDetails & {
  projectConfigPath?: string;
  javacCli?: string;
  diagnostics?: Array<{
    message: string;
    level: string;
    span?: JavaCompilerDiagnosticSpan;
    rendered?: string;
  }>;
};

/**
 * Exception class for Java compiler errors.
 */
export class JavaCompilerError extends CompilerError<JavaCompilerErrorDetails> {
  constructor(message: string, details: JavaCompilerErrorDetails) {
    if (!details.cli && details.javacCli) details.cli = details.javacCli;
    if (!details.configFilename && details.projectConfigPath) {
      details.configFilename = details.projectConfigPath;
    }
    super(message, details);
    this.name = "JavaCompilerError";
  }
}
