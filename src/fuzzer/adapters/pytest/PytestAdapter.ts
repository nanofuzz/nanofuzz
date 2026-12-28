import * as Config from "../../../Config";
import { getToolVersionNumber } from "../../../ToolVersion";
import { FuzzTests } from "../../Types";
import * as ValueMapper from "../../mappers/ValueMapper";
import * as fs from "node:fs";
import * as os from "os";
import * as path from "path";
import { AbstractTestAdapter } from "../AbstractTestAdapter";
import { pythonModuleFor } from "../../runners/python/PythonModule";

export class PytestAdapter extends AbstractTestAdapter {
  protected _testSet;
  protected _module;
  protected _implicitOracle: string | undefined;

  constructor(testSet: FuzzTests, module: string) {
    super();
    this._testSet = testSet;
    this._module = module;
  }

  /**
   * Returns the name of the tool that uses the generated tests
   */
  public get toolname(): string {
    return "Pytest";
  }

  /**
   * Converts a set of NaNofuzz saved tests into a Jest test suite
   *
   * @param testSet list of saved NaNofuzz tests for the module under test
   * @param module path to module under test
   * @param timeout timeout for each test in ms
   * @returns string containing the Jest test suite for this module
   */
  public toString(): string {
    const pytestData: string[] = [];
    const moduleName = pythonModuleFor(this._module).name;

    // Auto-generated warning comment
    pytestData.push(
      `#`,
      `#              * * * DO NOT MODIFY * * *`,
      `#`,
      `# This file is auto-generated and maintained by ${nanofuzzName}.`,
      `# ${nanofuzzName} will overwrite changes made to this file.`,
      `#`,
      `# ${nanofuzzName} test file version: ${getToolVersionNumber()}`,
      `#`,
      `import ${moduleName} as themodule`, //  <-- module under test
      `import pytest`,
      `import pytest_timeout`,
      `import time`,
      `import asyncio`,
      `import inspect`,
      `import traceback`,
      `${this.implicitOracle};`,
      ``,
      `def run_property_validator(input, testFn, validFn, timeout):`,
      `  result = { 'timeout': False, 'exception': False, 'in': input }`,
      `  result['in'] = input`,
      `  result['out'] = None`,
      `  startElapsedTime = time.time() # start timer`,
      `  try:`,
      `    out = testFn()`,
      `    if inspect.iscoroutine(out):`,
      `      out = asyncio.run(out)`,
      `    result['out'] = out`,
      `    result['exception'] = False`,
      `  except Exception as e:`,
      `    if e.__class__.__name__ == 'UnsatisfiedAssumption':`,
      `      pytest.skip(f"Unsatisfied assumption: {e}")`,
      `    result['exception'] = True`,
      `    result['exception_details'] = {`,
      `      'name': e.__class__.__name__,`,
      `      'message': str(e),`,
      `      'stack': traceback.format_exc(),`,
      `    }`,
      `  elapsedTime = time.time() - startElapsedTime # stop timer`,
      `  result['timeout'] = elapsedTime > timeout`,
      `  try:`,
      `    res = validFn(result)`,
      `    if inspect.iscoroutine(res):`,
      `      res = asyncio.run(res)`,
      `    if not isinstance(res, str) or res not in ("pass", "fail", "unknown"):`,
      `      raise ValueError(f"Property validator returned unsupported value: {res!r}")`,
      `    return res`,
      `  except Exception as e:`,
      `    if e.__class__.__name__ == 'UnsatisfiedAssumption':`,
      `      pytest.skip(f"Unsatisfied assumption: {e}")`,
      `    raise e`,
      ``
    );

    // Emit a test for each saved example
    for (const fn in this._testSet.functions) {
      const thisFn = this._testSet.functions[fn];
      const timeout = thisFn.options.fnTimeout;
      const isAsync = thisFn.isAsync === true;
      let i = -1;
      for (const testId in thisFn.tests) {
        const thisTest = thisFn.tests[testId];
        if (!thisTest.pinned) {
          continue; // Don't generate unit tests for examples that aren't pinned
        }
        i++;
        const inputArrStr = `[${thisTest.input
          .map((e) => ValueMapper.toLang("python", e.value))
          .join(",")}]`;

        const callStr = isAsync
          ? `asyncio.run(themodule.${fn}(*${inputArrStr}))`
          : `themodule.${fn}(*${inputArrStr})`;

        // Human-annotated expected output - if human validation is turned on
        const expectedOutput = thisTest.expectedOutput;
        if (
          thisFn.options.useHuman &&
          expectedOutput &&
          expectedOutput.length
        ) {
          if (expectedOutput[0].isTimeout) {
            console.error(
              `Expected timeouts not currently supported in ${this.toolname} format`
            );
          } else if (expectedOutput[0].isException) {
            pytestData.push(
              `@pytest.mark.timeout(${timeout} / 1000)`,
              `def test_${fn}_${i}_expect():`,
              `  # Expect raised exception`,
              `  with pytest.raises(Exception):`,
              `     ${callStr}`,
              ``
            );
          } else {
            pytestData.push(
              `@pytest.mark.timeout(${timeout} / 1000)`,
              `def test_${fn}_${i}_expect():`,
              `  # Expect output value`,
              `  assert ${callStr} == ${ValueMapper.toLang("python", expectedOutput[0].value)}`,
              ``
            );
          }
        }
        // Property validators
        if (thisFn.options.useProperty) {
          for (const validator of thisFn.validators) {
            const validatorSuffix = (
              validator.startsWith(fn) ? validator.slice(fn.length) : validator
            ).replace(/^_+/, "");
            pytestData.push(
              `@pytest.mark.timeout(${timeout} / 1000)`,
              `def test_${fn}_${i}_prop_${validatorSuffix}():`,
              `  # Expect property validator to return "pass" or "unknown"`,
              `  input = ${inputArrStr}`,
              `  assert run_property_validator(input, lambda: themodule.${fn}(*input), themodule.${validator}, ${thisFn.options.fnTimeout}) in ("pass", "unknown")`,
              ``
            );
          }
        }

        // Heuristic oracle - run only if it is turned on AND no other oracle is present
        if (
          thisFn.options.useImplicit &&
          !(thisFn.options.useProperty && thisFn.validators.length) &&
          !(thisFn.options.useHuman && expectedOutput)
        ) {
          if (thisFn.isVoid) {
            pytestData.push(
              `@pytest.mark.timeout(${timeout} / 1000)`,
              `def test_${fn}_${i}_heuristic():`,
              `  # As a void function, expect only None and no timeout or exception`,
              `  assert ${callStr} == None`,
              ``
            );
          } else {
            pytestData.push(
              `@pytest.mark.timeout(${timeout} / 1000)`,
              `def test_${fn}_${i}_heuristic():`,
              `  # Expect no timeout, exception, NaN, None, or infinity`,
              `  assert implicit_oracle(${callStr}) != "fail"`,
              ``
            );
          }
        }
      }
    }
    pytestData.push(``);

    return pytestData.join(os.EOL);
  } // fn: toString()

  /**
   * Returns the filename where jest tests are persisted.
   *
   * @returns filename of jest tests
   */
  public get filename(): string {
    return (
      (this._module.split(".").slice(0, -1).join(".") || module) +
      "_nano_test.py"
    );
  } // fn: getFilename()

  protected get implicitOracle(): string {
    if (this._implicitOracle !== undefined) {
      return this._implicitOracle;
    }
    const oracleSource: string = module.filename.endsWith("extension.js")
      ? path.resolve(
          path.join(path.dirname(module.filename), "ImplicitOracle.py")
        ) // Running from build folder
      : path.resolve(
          path.join(
            path.dirname(module.filename),
            "..",
            "..",
            "oracles",
            "ImplicitOracle.py"
          )
        ); // Running from source (Jasmine)
    if (fs.existsSync(oracleSource)) {
      this._implicitOracle = fs.readFileSync(oracleSource).toString();
      return this._implicitOracle;
    } else {
      throw new Error(`Unable to locate ImplicitOracle.py: ${oracleSource}`);
    }
  }
} // class: JestTestAdapter

/**
 * The tool's current name (used for studies)
 */
const nanofuzzName = Config.get("nanofuzz.name", "NaNofuzz");
