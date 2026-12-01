import { CompilerError, CompilerErrorDetails } from "../Types";

/**
 * TypeScript compiler error details
 */
export type TypescriptCompilerErrorDetails = CompilerErrorDetails & {
  outputFile: string;
  tscConfigFilename?: string;
  tscCli?: string;
};

/**
 * Exception class for TypeScript compiler errors.
 */
export class TypescriptCompilerError extends CompilerError<TypescriptCompilerErrorDetails> {
  constructor(message: string, details: TypescriptCompilerErrorDetails) {
    if (!details.cli && details.tscCli) details.cli = details.tscCli;
    if (!details.configFilename && details.tscConfigFilename) {
      details.configFilename = details.tscConfigFilename;
    }
    super(message, details);
    this.name = "TypescriptCompilerError";
  }
}
