import { FunctionDef } from "../analysis/FunctionDef";
import { TypescriptProgram } from "../analysis/typescript/TypescriptProgram";
import { PythonProgram } from "../analysis/python/PythonProgram";
import { RustProgram } from "../analysis/rust/RustProgram";
import { OxcamlProgram } from "../analysis/oxcaml/OxcamlProgram";
import { JavaProgram } from "../analysis/java/JavaProgram";
import { GoProgram } from "../analysis/go/GoProgram";
import { VirgilProgram } from "../analysis/virgil/VirgilProgram";
import { ProgramLanguage } from "../analysis/Types";
import { CompanionManager } from "../analysis/CompanionManager";
import { FuzzerCodeSnippet } from "./Types";
import { getIdentifierNameAvoidingConflicts } from "./Util";

// Candidate names for the validator result argument to avoid parameter name clashes
const resultArgCandidateNames = ["r", "result", "_r", "_result"];
const maxResultArgSuffix = 1000;

// Candidate names for the validator out variable to avoid parameter name clashes
const outVarCandidateNames = ["out", "output", "_out", "_output"];
const maxOutVarSuffix = 1000;

/**
 * Returns formatted validator argument declaration and the chosen result argument name.
 *
 * @param inArgs Input argument definitions
 * @returns Object with formatted argument string and result argument identifier name
 */
export function getValidatorArgs(
  inArgs: FunctionDef["getArgDefs"] extends () => infer R ? R : never
): {
  str: string;
  resultArgName: string;
} {
  const resultArgName = getIdentifierNameAvoidingConflicts(
    inArgs,
    resultArgCandidateNames,
    maxResultArgSuffix
  );
  const resultArgString = `${resultArgName.name}: FuzzTestResult`;
  return {
    str: `(${resultArgString})`,
    resultArgName: resultArgName.name,
  };
} // fn: getValidatorArgs

/**
 * Synthesizes a complete property validator code skeleton for a function definition.
 *
 * @param fn Target FunctionDef to synthesize a property validator for
 * @param lang Target language (TypeScript or Python). Defaults to fn.getLang()
 * @param existingFnNames Optional list of existing function names in the source module to avoid name collision
 * @param validatorNameOverride Optional explicit validator function name
 * @returns FuzzerCodeSnippet containing function name, skeleton code, required imports, and full combined template
 */
export function synthesizeValidator(
  fn: FunctionDef,
  lang?: ProgramLanguage,
  existingFnNames?: string[],
  validatorNameOverride?: string
): FuzzerCodeSnippet {
  const targetLang = lang ?? fn.getLang();
  const validatorName =
    validatorNameOverride ??
    CompanionManager.getNextAvailableName(
      existingFnNames ?? [],
      fn.getName(),
      "validator",
      targetLang
    );

  const inArgs = fn.getArgDefs();
  const validatorArgs = getValidatorArgs(inArgs);

  if (targetLang === "python") {
    const inArgLines = inArgs.map(
      (argDef, i) =>
        `  ${argDef.getName()}: ${PythonProgram.getTypeAnnotation(argDef)} = ${
          validatorArgs.resultArgName
        }['in'][${i}]`
    );
    const outTypeAsArg = fn.getReturnArg();
    const returnTypeStr = outTypeAsArg
      ? PythonProgram.getTypeAnnotation(outTypeAsArg)
      : undefined;
    const outVarName = getIdentifierNameAvoidingConflicts(
      inArgs,
      outVarCandidateNames,
      maxOutVarSuffix
    );
    const outArgLine = `  ${outVarName.name}${
      returnTypeStr ? ": " + returnTypeStr : ""
    } = ${validatorArgs.resultArgName}['out']`;

    const imports = [
      {
        name: "FuzzTestResult",
        stmt: `from nanofuzz_runtime import FuzzTestResult\n`,
      },
      {
        name: "Literal",
        stmt: `from typing import Literal\n`,
      },
    ];

    const bodyLines: string[] = [];
    bodyLines.push(
      `  if ${validatorArgs.resultArgName}['timeout'] or ${validatorArgs.resultArgName}['exception']:\n    return "fail"`
    );
    if (inArgLines.length > 0) {
      bodyLines.push(...inArgLines);
    }
    bodyLines.push(outArgLine);
    bodyLines.push(
      `\n  # Assert properties\n  # assert ${outVarName.name} == expected, "Unexpected output"`
    );
    bodyLines.push(`\n  return "pass"\n`);

    const skeleton = `\n\ndef ${validatorName}${validatorArgs.str} -> Literal["pass", "fail", "unknown"]:\n${bodyLines.join("\n")}`;
    const importData = imports.map((i) => i.stmt).join("");
    const fullTemplate = `${importData}${skeleton.trimStart()}`;

    return {
      name: validatorName,
      skeleton,
      imports,
      fullTemplate,
    };
  } else if (targetLang === "rust") {
    const inArgLines = inArgs.map((argDef, i) => {
      const typeAnnot = RustProgram.getTypeAnnotation(argDef);
      const ownedType = RustProgram.toOwnedType(typeAnnot);
      return `  let ${argDef.getName()}: ${ownedType} = ${
        validatorArgs.resultArgName
      }.get_in(${i}).unwrap();`;
    });
    const outTypeAsArg = fn.getReturnArg();
    const returnTypeStr = outTypeAsArg
      ? RustProgram.toOwnedType(RustProgram.getTypeAnnotation(outTypeAsArg))
      : undefined;
    const outVarName = getIdentifierNameAvoidingConflicts(
      inArgs,
      outVarCandidateNames,
      maxOutVarSuffix
    );
    const outArgLine =
      !fn.isVoid() && returnTypeStr && returnTypeStr !== "()"
        ? `  let ${outVarName.name}: ${returnTypeStr} = ${validatorArgs.resultArgName}.get_out().unwrap();`
        : `  let ${outVarName.name}: () = ${validatorArgs.resultArgName}.get_out().unwrap_or(());`;

    const imports = [
      {
        name: "FuzzTestResult",
        stmt: `use nanofuzz_runtime::FuzzTestResult;\n`,
      },
      {
        name: "ValidatorResult",
        stmt: `use nanofuzz_runtime::ValidatorResult;\n`,
      },
    ];

    const bodyLines: string[] = [];
    bodyLines.push(
      `  if ${validatorArgs.resultArgName}.timeout || ${validatorArgs.resultArgName}.exception { return ValidatorResult::Fail; }`
    );
    if (inArgLines.length > 0) {
      bodyLines.push(...inArgLines);
    }
    bodyLines.push(outArgLine);
    bodyLines.push(
      `\n  // Assert properties\n  // nanofuzz_runtime::assert!(${outVarName.name} == expected, "Unexpected output");`
    );
    bodyLines.push(`\n  ValidatorResult::Pass\n}`);

    const skeleton = `\n\npub fn ${validatorName}(${validatorArgs.resultArgName}: &FuzzTestResult) -> ValidatorResult {\n${bodyLines.join("\n")}`;
    const importData = imports.map((i) => i.stmt).join("");
    const fullTemplate = `${importData}${skeleton.trimStart()}`;

    return {
      name: validatorName,
      skeleton,
      imports,
      fullTemplate,
    };
  } else if (targetLang === "oxcaml") {
    const inArgLines = inArgs.map((argDef, i) => {
      const typeAnnot = OxcamlProgram.getTypeAnnotation(argDef);
      return `  (* let ${argDef.getName()} : ${typeAnnot} = Nanofuzz_runtime.get_in ${i} ${validatorArgs.resultArgName} in *)`;
    });
    const outVarName = getIdentifierNameAvoidingConflicts(
      inArgs,
      outVarCandidateNames,
      maxOutVarSuffix
    );
    const outArgLine = `  (* let ${outVarName.name} = Nanofuzz_runtime.get_out ${validatorArgs.resultArgName} in *)`;

    const imports = [
      {
        name: "Nanofuzz_runtime",
        stmt: `open Nanofuzz_runtime\n`,
      },
    ];

    const bodyLines: string[] = [];
    bodyLines.push(
      `  if ${validatorArgs.resultArgName}.timeout || ${validatorArgs.resultArgName}.exception_ then Nanofuzz_runtime.Fail else`
    );
    if (inArgLines.length > 0) {
      bodyLines.push(...inArgLines);
    }
    bodyLines.push(outArgLine);
    bodyLines.push(
      `\n  (* Assert properties *)\n  (* assert (${outVarName.name} = expected) *)`
    );
    bodyLines.push(`\n  Nanofuzz_runtime.Pass`);

    const skeleton = `\n\nlet ${validatorName} (${validatorArgs.resultArgName} : Nanofuzz_runtime.fuzz_test_result) : Nanofuzz_runtime.validator_result =\n${bodyLines.join("\n")}\n`;
    const importData = imports.map((i) => i.stmt).join("");
    const fullTemplate = `${importData}${skeleton.trimStart()}`;

    return {
      name: validatorName,
      skeleton,
      imports,
      fullTemplate,
    };
  } else if (targetLang === "java") {
    const inArgLines = inArgs.map((argDef, i) => {
      const typeAnnot = JavaProgram.getTypeAnnotation(argDef, {
        useTypeRefs: true,
      });
      return `  ${typeAnnot} ${argDef.getName()} = ${
        validatorArgs.resultArgName
      }.getIn(${i});`;
    });
    const outTypeAsArg = fn.getReturnArg();
    const returnTypeStr = outTypeAsArg
      ? JavaProgram.getTypeAnnotation(outTypeAsArg, { useTypeRefs: true })
      : undefined;
    const outVarName = getIdentifierNameAvoidingConflicts(
      inArgs,
      outVarCandidateNames,
      maxOutVarSuffix
    );
    const outArgLine =
      !fn.isVoid() && returnTypeStr && returnTypeStr !== "void"
        ? `  ${returnTypeStr} ${outVarName.name} = ${validatorArgs.resultArgName}.getOut();`
        : `  Object ${outVarName.name} = ${validatorArgs.resultArgName}.getOut();`;
    const imports = [
      {
        name: "FuzzTestResult",
        stmt: `import com.nanofuzz.runtime.FuzzTestResult;\n`,
      },
      {
        name: "ValidatorResult",
        stmt: `import com.nanofuzz.runtime.ValidatorResult;\n`,
      },
    ];
    const bodyLines: string[] = [];
    bodyLines.push(
      `  if (${validatorArgs.resultArgName}.isTimeout() || ${validatorArgs.resultArgName}.isException()) return ValidatorResult.FAIL;`
    );
    if (inArgLines.length > 0) {
      bodyLines.push(...inArgLines);
    }
    bodyLines.push(outArgLine);
    bodyLines.push(
      `\n  // Assert properties\n  // assert ${outVarName.name} == expected : "Unexpected output";`
    );
    bodyLines.push(`\n  return ValidatorResult.PASS;\n}`);
    const skeleton = `\n\npublic static ValidatorResult ${validatorName}(FuzzTestResult ${validatorArgs.resultArgName}) {\n${bodyLines.join("\n")}`;
    const importData = imports.map((i) => i.stmt).join("");
    const fullTemplate = `${importData}${skeleton.trimStart()}`;
    return {
      name: validatorName,
      skeleton,
      imports,
      fullTemplate,
    };
  } else if (targetLang === "go") {
    const inArgLines = inArgs.map((argDef, i) => {
      const typeAnnot = GoProgram.getTypeAnnotation(argDef);
      return `\t${argDef.getName()} := ${validatorArgs.resultArgName}.In[${i}].(${typeAnnot})`;
    });
    const outTypeAsArg = fn.getReturnArg();
    const returnTypeStr = outTypeAsArg
      ? GoProgram.getTypeAnnotation(outTypeAsArg)
      : undefined;
    const outVarName = getIdentifierNameAvoidingConflicts(
      inArgs,
      outVarCandidateNames,
      maxOutVarSuffix
    );
    const outArgLine =
      !fn.isVoid() && returnTypeStr && returnTypeStr !== "void"
        ? `\t${outVarName.name} := ${validatorArgs.resultArgName}.Out.(${returnTypeStr})`
        : `\t_ = ${validatorArgs.resultArgName}.Out`;

    const imports = [
      {
        name: "runtime",
        stmt: `import "github.com/nanofuzz/runtime"\n`,
      },
    ];

    const bodyLines: string[] = [];
    bodyLines.push(
      `\tif ${validatorArgs.resultArgName}.Timeout || ${validatorArgs.resultArgName}.Exception { return runtime.Fail }`
    );
    if (inArgLines.length > 0) {
      bodyLines.push(...inArgLines);
    }
    bodyLines.push(outArgLine);
    bodyLines.push(
      `\n\t// Assert properties\n\t// runtime.Assert(${outVarName.name} == expected, "Unexpected output")`
    );
    bodyLines.push(`\n\treturn runtime.Pass\n}`);

    const skeleton = `\n\nfunc ${validatorName}(${validatorArgs.resultArgName} runtime.FuzzTestResult) runtime.ValidatorResult {\n${bodyLines.join("\n")}`;
    const importData = imports.map((i) => i.stmt).join("");
    const fullTemplate = `${importData}${skeleton.trimStart()}`;

    return {
      name: validatorName,
      skeleton,
      imports,
      fullTemplate,
    };
  } else if (targetLang === "virgil") {
    const inArgLines = inArgs.map((argDef, i) => {
      const typeAnnot = VirgilProgram.getTypeAnnotation(argDef);
      return `  var ${argDef.getName()}: ${typeAnnot} = ${
        validatorArgs.resultArgName
      }.get_in_string(${i});`;
    });
    const outTypeAsArg = fn.getReturnArg();
    const returnTypeStr = outTypeAsArg
      ? VirgilProgram.getTypeAnnotation(outTypeAsArg)
      : undefined;
    const outVarName = getIdentifierNameAvoidingConflicts(
      inArgs,
      outVarCandidateNames,
      maxOutVarSuffix
    );
    const outArgLine =
      !fn.isVoid() && returnTypeStr && returnTypeStr !== "void"
        ? `  var ${outVarName.name}: ${returnTypeStr} = ${validatorArgs.resultArgName}.get_out_string();`
        : `  var ${outVarName.name}: string = ${validatorArgs.resultArgName}.get_out_string();`;

    const imports: { name: string; stmt: string }[] = [];
    const bodyLines: string[] = [];
    bodyLines.push(
      `  if (${validatorArgs.resultArgName}.is_timeout() || ${validatorArgs.resultArgName}.is_exception()) { return ValidatorResult.Fail; }`
    );
    if (inArgLines.length > 0) {
      bodyLines.push(...inArgLines);
    }
    bodyLines.push(outArgLine);
    bodyLines.push(
      `\n  return ValidatorResult.Pass;\n} // fn: ${validatorName}`
    );

    const skeleton = `\n\ndef ${validatorName}(${validatorArgs.resultArgName}: FuzzTestResult) -> ValidatorResult {\n${bodyLines.join("\n")}`;
    const fullTemplate = skeleton.trimStart();

    return {
      name: validatorName,
      skeleton,
      imports,
      fullTemplate,
    };
  } else {
    // TypeScript
    const inArgLines = inArgs.map(
      (argDef, i) =>
        `  const ${argDef.getName()}: ${TypescriptProgram.getTypeAnnotation(
          argDef
        )} = ${validatorArgs.resultArgName}.in[${i}];`
    );
    const outTypeAsArg = fn.getReturnArg();
    const returnTypeStr = outTypeAsArg
      ? TypescriptProgram.getTypeAnnotation(outTypeAsArg)
      : undefined;
    const outVarName = getIdentifierNameAvoidingConflicts(
      inArgs,
      outVarCandidateNames,
      maxOutVarSuffix
    );
    const outArgLine = `  const ${outVarName.name}${
      returnTypeStr ? ": " + returnTypeStr : ""
    } = ${validatorArgs.resultArgName}.out;`;

    const imports = [
      {
        name: `FuzzTestResult`,
        stmt: `import { assert, FuzzTestResult } from "@nanofuzz/runtime";\n`,
      },
    ];

    const bodyLines: string[] = [];
    bodyLines.push(
      `  if (${validatorArgs.resultArgName}.timeout || ${validatorArgs.resultArgName}.exception) return "fail";`
    );
    if (inArgLines.length > 0) {
      bodyLines.push(...inArgLines);
    }
    bodyLines.push(outArgLine);
    bodyLines.push(
      `\n  // Assert properties\n  // assert(${outVarName.name} === expected, "Unexpected output");`
    );
    bodyLines.push(`\n  return "pass";\n}`);

    const skeleton = `\n\nexport function ${validatorName}${validatorArgs.str}: "pass" | "fail" | "unknown" {\n${bodyLines.join("\n")}`;
    const importData = imports.map((i) => i.stmt).join("");
    const fullTemplate = `${importData}${skeleton.trimStart()}`;

    return {
      name: validatorName,
      skeleton,
      imports,
      fullTemplate,
    };
  }
} // fn: synthesizeValidator
