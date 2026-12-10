import { ArgDef } from "./analysis/ArgDef";
import { FuzzOptions } from "./Types";
import * as Parser from "./adapters/ParserAdapter";

/**
 * Fuzzer option for enabling all Measures
 */
export const allMeasures = {
  FailedTestMeasure: {
    enabled: true,
    weight: 1,
  },
  CoverageMeasure: {
    enabled: true,
    weight: 1,
  },
};

/**
 * Fuzzer option for enabling all Generators
 */
export const allGenerators = {
  RandomInputGenerator: {
    enabled: true,
  },
  MutationInputGenerator: {
    enabled: true,
  },
  AiInputGenerator: {
    enabled: true,
  },
  UserInputGenerator: {
    enabled: true,
  },
};

/**
 * Fuzzer option for integer arguments and a seed for deterministic test execution.
 */
export const intOptions: FuzzOptions = {
  argDefaults: ArgDef.getDefaultOptions(),
  maxTests: 1000,
  fnTimeout: 500,
  suiteTimeout: 0,
  seed: "qwertyuiop",
  maxDupeInputs: 500,
  maxFailures: 0,
  useImplicit: true,
  useTransformer: true,
  useHuman: true,
  useProperty: false,
  measures: allMeasures,
  generators: allGenerators,
};

/**
 * Fuzzer option for float arguments and a seed for deterministic test execution.
 */
export const floatOptions: FuzzOptions = {
  ...intOptions,
  argDefaults: {
    ...ArgDef.getDefaultOptions(),
    numInteger: false,
  },
};

export async function initParser(): Promise<void> {
  await Parser.init();
} // fn: initParser

import { FuzzerEngineVersion } from "./FuzzerFactory";

export const FUZZER_ENGINES: FuzzerEngineVersion[] = ["v1", "v2", "v3"];

export function forEachEngine(
  fn: (engine: FuzzerEngineVersion) => void,
  engines: FuzzerEngineVersion[] = FUZZER_ENGINES
): void {
  engines.forEach((engine) => {
    describe(`[engine: ${engine}]`, () => {
      fn(engine);
    });
  });
} // fn: forEachEngine
