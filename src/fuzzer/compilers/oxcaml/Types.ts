import { CompilerError, CompilerErrorDetails } from "../Types";

/**
 * Diagnostic source span reported by the OCaml / OxCaml compiler
 */
export type OxcamlCompilerDiagnosticSpan = {
  file: string;
  lineStart: number;
  lineEnd: number;
  colStart: number;
  colEnd: number;
};

/**
 * OCaml / OxCaml compiler error details
 */
export type OxcamlCompilerErrorDetails = CompilerErrorDetails & {
  duneProjectPath?: string;
  commandCli?: string;
  diagnostics?: Array<{
    message: string;
    level?: string;
    span?: OxcamlCompilerDiagnosticSpan;
    rendered?: string;
  }>;
};

/**
 * Exception class for OCaml / OxCaml compiler errors.
 */
export class OxcamlCompilerError extends CompilerError<OxcamlCompilerErrorDetails> {
  constructor(message: string, details: OxcamlCompilerErrorDetails) {
    if (!details.cli && details.commandCli) details.cli = details.commandCli;
    if (!details.configFilename && details.duneProjectPath) {
      details.configFilename = details.duneProjectPath;
    }
    super(message, details);
    this.name = "OxcamlCompilerError";
  }
}
