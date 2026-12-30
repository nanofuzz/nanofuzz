import path from "node:path";
import * as Config from "../../../Config";
import { getToolVersionNumber } from "../../../ToolVersion";
import { FuzzIoElement, FuzzTests } from "../../Types";
import * as ValueMapper from "../../mappers/ValueMapper";
import * as ProgramFactory from "../../analysis/ProgramFactory";
import { AbstractProgram } from "../../analysis/AbstractProgram";
import { VirgilProgram } from "../../analysis/virgil/VirgilProgram";
import { AbstractTestAdapter } from "../AbstractTestAdapter";

/**
 * Converts a set of NaNofuzz saved tests into an executable Virgil regression test suite using UnitTests.
 */
export class VirgilTestAdapter extends AbstractTestAdapter {
  protected _testSet: FuzzTests;
  protected _module: string;

  constructor(testSet: FuzzTests, module: string) {
    super();
    this._testSet = testSet;
    this._module = module;
  }

  public get toolname(): string {
    return "UnitTests";
  }

  public get filename(): string {
    const ext = path.extname(this._module);
    const base = ext ? this._module.slice(0, -ext.length) : this._module;
    return `${base}_nano_test.v3`;
  }

  public toString(): string {
    const out: string[] = [];
    const nanofuzzName = Config.get("nanofuzz.name", "NaNofuzz");
    out.push(
      "//",
      "//              * * * DO NOT MODIFY * * *",
      "//",
      `// This file is auto-generated and maintained by ${nanofuzzName}.`,
      `// ${nanofuzzName} will overwrite changes made to this file.`,
      "//",
      `// ${nanofuzzName} test file version: ${getToolVersionNumber()}`,
      "//",
      ""
    );

    const pgm: AbstractProgram = ProgramFactory.fromFile(
      this._module,
      "virgil"
    );

    const registrations: string[] = [];
    let testIdx = 0;

    for (const [fnName, fnData] of Object.entries(this._testSet.functions)) {
      const fnDef = pgm.functions[fnName];
      const argDefs = fnDef?.getArgDefs() ?? [];
      const returnArg = fnDef?.getReturnArg();
      const retType = returnArg
        ? VirgilProgram.getTypeAnnotation(returnArg)
        : "void";

      for (const [, testCase] of Object.entries(fnData.tests)) {
        if (!testCase.pinned) continue;

        const mappedArgs: string[] = [];
        testCase.input.forEach((argVal: FuzzIoElement, idx: number) => {
          const argDef = argDefs[idx];
          mappedArgs.push(ValueMapper.toLang("virgil", argVal.value, argDef));
        });

        const callStr = `${fnName}(${mappedArgs.join(", ")})`;

        // 1. Example Oracle (useHuman)
        const expectedOutput =
          testCase.expectedOutput && testCase.expectedOutput.length > 0
            ? testCase.expectedOutput
            : testCase.output;

        if (
          fnData.options.useHuman &&
          (fnData.isVoid || (expectedOutput && expectedOutput.length > 0))
        ) {
          const testFnName = `test_${fnName}_${testIdx}`;
          out.push(`def ${testFnName}(t: Tester) {`);
          if (
            expectedOutput &&
            expectedOutput.length > 0 &&
            expectedOutput[0].isException
          ) {
            out.push(`    // Expected exception test`);
            out.push(`    ${callStr};`);
          } else if (fnData.isVoid) {
            out.push(`    ${callStr};`);
          } else {
            const outVal = expectedOutput[0].value;
            if (outVal !== undefined) {
              const expectedStr = ValueMapper.toLang(
                "virgil",
                outVal,
                returnArg
              );
              out.push(`    var res = ${callStr};`);
              if (retType === "string") {
                out.push(`    t.assert_string(${expectedStr}, res);`);
              } else if (retType.startsWith("Array<byte>")) {
                out.push(`    t.assertb(${expectedStr}, res);`);
              } else {
                out.push(`    t.assert_eq(${expectedStr}, res);`);
              }
            } else {
              out.push(`    ${callStr};`);
            }
          }
          out.push(`}`);
          out.push(``);
          registrations.push(
            `def reg_${testIdx} = UnitTests.register("${testFnName}", ${testFnName});`
          );
          testIdx++;
        }

        // 2. Property Oracle (useProperty)
        if (
          fnData.options.useProperty &&
          fnData.validators &&
          fnData.validators.length > 0
        ) {
          for (const validator of fnData.validators) {
            const testFnName = `test_${fnName}_${testIdx}_prop_${validator}`;
            out.push(`def ${testFnName}(t: Tester) {`);
            out.push(
              `    var inStrings = Array<string>.new(${argDefs.length});`
            );
            argDefs.forEach((a, i) => {
              const t = VirgilProgram.getTypeAnnotation(a);
              if (t === "string") {
                out.push(`    inStrings[${i}] = ${mappedArgs[i]};`);
              } else {
                out.push(`    inStrings[${i}] = "";`);
              }
            });
            out.push(
              `    var inBytesList = Array<Array<byte>>.new(${argDefs.length});`
            );
            argDefs.forEach((a, i) => {
              const t = VirgilProgram.getTypeAnnotation(a);
              if (t.startsWith("Array<byte>")) {
                out.push(`    inBytesList[${i}] = ${mappedArgs[i]};`);
              } else {
                out.push(`    inBytesList[${i}] = Array<byte>.new(0);`);
              }
            });
            if (fnData.isVoid) {
              out.push(`    ${callStr};`);
              out.push(
                `    var ftr = FuzzTestResult.new(inStrings, "", false, false);`
              );
            } else {
              out.push(`    var res = ${callStr};`);
              const outStrExpr = retType === "string" ? "res" : '""';
              out.push(
                `    var ftr = FuzzTestResult.new(inStrings, ${outStrExpr}, false, false);`
              );
              if (retType.startsWith("Array<byte>")) {
                out.push(`    ftr.set_out_bytes(res);`);
              }
            }
            out.push(`    ftr.set_in_bytes(inBytesList);`);
            out.push(
              `    t.assert(${validator}(ftr) == ValidatorResult.Pass, "Property validator ${validator} failed");`
            );
            out.push(`}`);
            out.push(``);
            registrations.push(
              `def reg_${testIdx} = UnitTests.register("${testFnName}", ${testFnName});`
            );
            testIdx++;
          }
        }

        // 3. Heuristic / Implicit Oracle (useImplicit)
        if (
          fnData.options.useImplicit &&
          !(fnData.options.useProperty && fnData.validators?.length) &&
          !(fnData.options.useHuman && expectedOutput?.length)
        ) {
          const testFnName = `test_${fnName}_${testIdx}_heuristic`;
          out.push(`def ${testFnName}(t: Tester) {`);
          out.push(`    // Expect execution without uncaught exception`);
          out.push(`    ${callStr};`);
          out.push(`}`);
          out.push(``);
          registrations.push(
            `def reg_${testIdx} = UnitTests.register("${testFnName}", ${testFnName});`
          );
          testIdx++;
        }
      }
    }

    if (registrations.length > 0) {
      out.push(registrations.join("\n"));
      out.push("");
    }

    out.push("def main(args: Array<string>) -> int {");
    out.push("    return UnitTests.run(args);");
    out.push("}");
    out.push("");

    return out.join("\n");
  } // fn: toString
} // class: VirgilTestAdapter
