import { AbstractProgram } from "./AbstractProgram";
import { ArgOptions, ProgramLanguage } from "./Types";
import * as fs from "fs";
import * as path from "path";
import { TypescriptProgram } from "./typescript/TypescriptProgram";
import { PythonProgram } from "./python/PythonProgram";
import { RustProgram } from "./rust/RustProgram";
import { OxcamlProgram } from "./oxcaml/OxcamlProgram";
import { JavaProgram } from "./java/JavaProgram";
import { GoProgram } from "./go/GoProgram";
import { VirgilProgram } from "./virgil/VirgilProgram";

/**
 * Returns an AbstractProgram object for the given filename.
 * Note: Uses a caching strategy
 *
 * @param filename Path of the source file to load
 * @param options Argument options
 * @param parent Parent AbstractProgram parent object
 * @returns An AbstractProgram object
 */
export function fromFile(
  filename: string,
  lang?: ProgramLanguage,
  options?: ArgOptions,
  parent?: AbstractProgram
): AbstractProgram {
  if (filename !== "") {
    filename = resolvePath(filename);
  }
  const getSource = () => fs.readFileSync(filename).toString();
  return factory(filename, getSource, lang, options, parent);
} // fn: fromFile

/**
 * Returns an AbstractProgram object for the given source file.
 * Note: Uses a caching strategy
 *
 * @param getSource Function that returns program source code
 * @param lang Language of source code
 * @param filename Path of the source file to load
 * @param options Argument options
 * @param parent Parent AbstractProgram parent object
 * @returns An AbstractProgram object
 */
export function fromSource(
  getSource: () => string,
  lang: ProgramLanguage,
  filename?: string,
  options?: ArgOptions,
  parent?: AbstractProgram
): AbstractProgram {
  return factory(filename ?? "", getSource, lang, options, parent);
} // fn: fromSource

/**
 *
 * @param filename Path of the source file to load
 * @param getSource Function that returns program source code
 * @param lang Language of source code
 * @param options Argument options
 * @param parent Parent AbstractProgram parent object
 * @returns An AbstractProgram object
 */
export function fromFileAndSource(
  filename: string,
  getSource: () => string,
  lang?: ProgramLanguage,
  options?: ArgOptions,
  parent?: AbstractProgram
): AbstractProgram {
  if (filename !== "") {
    filename = resolvePath(filename);
  }
  return factory(filename, getSource, lang, options, parent);
} // fn: fromFileAndSource

/**
 * Uses an existing program with the same filename within the parent.
 * If not found then a new program is created.
 *
 * @param filename Path of the source file to load
 * @param getSource getSource Function that returns program source code
 * @param lang Language of source code
 * @param options Argument options
 * @param parent Parent AbstractProgram parent object
 * @returns an AbstractProgram represnting the program
 */
function factory(
  filename: string,
  getSource: () => string,
  lang?: ProgramLanguage,
  options?: ArgOptions,
  parent?: AbstractProgram
): AbstractProgram {
  if (parent !== undefined && filename !== "") {
    const pgm = parent.find(filename);
    if (pgm) {
      return pgm;
    }
  }

  const detectedLang = getLanguage({ filename, lang });
  switch (detectedLang) {
    case "python":
      return new PythonProgram(getSource, filename, options, parent);
    case "rust":
      return new RustProgram(getSource, filename, options, parent);
    case "oxcaml":
      return new OxcamlProgram(getSource, filename, options, parent);
    case "java":
      return new JavaProgram(getSource, filename, options, parent);
    case "go":
      return new GoProgram(getSource, filename, options, parent);
    case "virgil":
      return new VirgilProgram(getSource, filename, options, parent);
    case "typescript":
    case "*":
    default:
      return new TypescriptProgram(getSource, filename, options, parent);
  }
} // fn: factory

/**
 * Determines the programming language of a source file based on its filename or language hint.
 *
 * @param details Object containing filename and/or optional language hint
 * @returns Detected ProgramLanguage
 */
export function getLanguage(details: {
  filename?: string;
  lang?: ProgramLanguage;
}): ProgramLanguage {
  if (PythonProgram.understands(details)) {
    return "python";
  }
  if (RustProgram.understands(details)) {
    return "rust";
  }
  if (OxcamlProgram.understands(details)) {
    return "oxcaml";
  }
  if (JavaProgram.understands(details)) {
    return "java";
  }
  if (GoProgram.understands(details)) {
    return "go";
  }
  if (VirgilProgram.understands(details)) {
    return "virgil";
  }
  if (TypescriptProgram.understands(details)) {
    return "typescript";
  }
  return "*";
} // fn: getLanguage

/**
 * Resolves a file path using CommonJS/TS resolution first, falling back to path.resolve.
 *
 * @param filename Path of the source file to resolve
 * @returns Resolved absolute path
 */
function resolvePath(filename: string): string {
  try {
    return require.resolve(filename);
  } catch {
    return path.resolve(filename);
  }
} // fn: resolvePath
