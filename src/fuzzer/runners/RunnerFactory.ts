import * as ProgramFactory from "../analysis/ProgramFactory";
import { FuzzEnv } from "../Types";
import { AbstractRunner } from "./AbstractRunner";
import { RunnerOverrides } from "./Types";
import { JavascriptRunner } from "./javascript/JavascriptRunner";
import { PythonRunner } from "./python/PythonRunner";
import { RustRunner } from "./rust/RustRunner";
import { OxcamlRunner } from "./oxcaml/OxcamlRunner";
import { JavaRunner } from "./java/JavaRunner";
import { GoRunner } from "./go/GoRunner";
import { VirgilRunner } from "./virgil/VirgilRunner";
import { RustCompiler } from "../compilers/rust/RustCompiler";

/**
 * Returns an AbstractRunner appropriate to the input environment, module,
 * and function.
 *
 * @param `env` fuzzer environment with configuration details
 * @param `module` loaded module
 * @param `fn` function to run
 * @param `overrides` optional runner configuration overrides
 * @returns an appropriate AbstractRunner instance
 */
export function RunnerFactory(
  env: FuzzEnv,
  module: string,
  fn: string,
  overrides: RunnerOverrides = {}
): AbstractRunner {
  if (
    module.endsWith(".js") ||
    module.endsWith(".mjs") ||
    module.endsWith(".cjs")
  ) {
    return new JavascriptRunner(module, fn, env, overrides);
  }

  const lang = ProgramFactory.getLanguage({ filename: module });
  switch (lang) {
    case "python":
      return new PythonRunner(module, fn, env, overrides);
    case "rust":
      return new RustRunner(
        module,
        fn,
        env,
        overrides,
        RustCompiler.getRuntimeCratePath()
      );
    case "oxcaml":
      return new OxcamlRunner(module, fn, env, overrides);
    case "java":
      return new JavaRunner(module, fn, env, overrides);
    case "go":
      return new GoRunner(module, fn, env, overrides);
    case "virgil":
      return new VirgilRunner(module, fn, env, overrides);
    case "typescript":
    case "*":
    default:
      throw new Error(`Support not yet implemented for program in: ${module}`);
  }
} // fn: RunnerFactory
