import type { FuzzStatusUpdater } from "../Types";
import type { Compiler } from "./CompilerFactory";
import { TypescriptCompiler } from "./typescript/TypescriptCompiler";
import { Instrumenter } from "./Instrumenter";
import { MeasureFactory } from "../measures/MeasureFactory";

/**
 * Returns the source instrumenter supported by a compiler, if any.
 *
 * @param compiler Compiler selected for the target source file.
 * @returns A TypeScript instrumenter, or undefined for compilers without source instrumentation.
 */
export function fromCompiler(
  compiler: Compiler
): CompilerInstrumenter | undefined {
  if (!(compiler instanceof TypescriptCompiler)) return undefined;

  return (compiledModule, updateFn) =>
    Instrumenter.prepareInstrumentedTree(
      compiledModule,
      compiler.getCompiledDependencies(),
      MeasureFactory("typescript"),
      compiler.options.tmpDir,
      updateFn
    );
} // fn: fromCompiler

export type CompilerInstrumenter = (
  compiledModule: string,
  updateFn: FuzzStatusUpdater
) => string;
