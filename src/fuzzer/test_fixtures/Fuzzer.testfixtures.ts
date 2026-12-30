import assert from "node:assert";
import {
  importedLiteralDim2Type,
  testCoverageMultiFile2,
} from "./Fuzzer.textfixturees2";
import { UnsatisfiedAssumption } from "@nanofuzz/runtime";

/**
 * Fuzz target that alters its input - used to verify
 * that recorded fuzzer input is not altered by the target
 */
export function testChangeInput(obj: { a: number }) {
  Reflect.set(obj, "b", 1);
}

/**
 * Fuzz targets with return type `void` that returns undefined
 */
export function testStandardVoidReturnUndefined(_x: number): void {
  return;
}
export const testArrowVoidReturnUndefined = (_x: number): void => {
  return;
};

/**
 * Fuzz targets with return type `void` that returns number
 */
export function testStandardVoidReturnNumber(x: number): void {
  // @ts-expect-error - testing runtime return from void function
  return x;
}
export const testArrowVoidReturnNumber = (x: number): void => {
  // @ts-expect-error - testing runtime return from void function
  return x;
};

/**
 * Fuzz targets with return type `void` that throw an exception
 */
export function testStandardVoidReturnException(_x: number): void {
  throw new Error("Random error");
}
export const testArrowVoidReturnException = (_x: number): void => {
  throw new Error("Random error");
};

/**
 * Fuzz targets with literal arguments
 */
export function testStandardVoidLiteralArgs(_n: 5, _n2: 5[]): void {
  return;
}
export const testArrowVoidLiteralArgs = (_n: 5, _n2: 5[]): void => {
  return;
};

/**
 * Fuzz targets with union arguments
 */
//type hellos = "hello" | "bonjour" | "olá" | "ciao" | "hej";
type stringOrNumber = string | number;
type maybeBool = boolean | undefined;
export function testStandardUnionArgs(
  _a: stringOrNumber,
  _b: maybeBool[]
): boolean | undefined {
  return;
}
export const testArrowUnionArgs = (
  _a: stringOrNumber,
  _b: maybeBool[]
): boolean | undefined => {
  return;
};
export function testBoolean(_a?: boolean): boolean {
  return true;
}

/**
 * Tests coverage guidance. Adapted from lecture:
 * https://swen90006.github.io/Coverage-Guided-Fuzzing.html
 *
 * @param s is a string of length 4 of 256 1-byte characters
 * @returns `true` if `s` begins with 'z '
 *          `true` if `s` in {"bug!" ,"moth"}
 *          `false` otherwise
 **/
export function testCoverageOneFile(s: string): boolean {
  if (s.length !== 4) return false;
  if (s[0] === "z") return true;
  let count: number = 0;
  if (s[0] === "b") count++;
  if (s[1] === "u") count++;
  if (s[2] === "g") count++;
  if (s[3] === "s") count++;
  if (count > 3) return true;
  if (s === "moths") return true;
  return false;
}
export function testCoverageOneFileValidator(
  r: FuzzTestResult
): boolean | undefined {
  const s = String(r.in[0]); // the PUT's input
  const out = Boolean(r.out); // the PUT's output

  if ((s.length === 4 && s[0] === "z") || s === "bug!" || s === "moth") {
    if (!out) console.debug(` - Property test failed input: ${s}`);
    return !!out; // expected : out === true
  } else {
    if (out) console.debug(` - Property test failed input: ${s}`);
    return !out; // expected : out === false
  }
}

/**
 * Function for testing code coverage across two source files.
 *
 * @param `str` input string of length 3 characters A-Z,a-z
 * @returns `true` if `str`===`NaN`, `false` otherwise
 */
export function testCoverageMultiFile(str: string): boolean {
  return testCoverageMultiFile2(str);
}

/**
 * For testing dimensions across a chain of local & imported types
 *
 * @param _lit local chain of dimensioned typerefs
 * @param _lit2 imported chain of dimensioned typerefs
 */
export function testDimensionedTypeRefs(
  _lit: literalDim2Type[],
  _lit2: importedLiteralDim2Type[]
): void {
  return;
}
type literalDim2Type = literalDim1Type[];
type literalDim1Type = "hello"[];

export type FuzzTestResult = {
  in: (number | string | boolean | bigint)[];
  out: number | string | boolean | bigint | null | undefined;
  exception: boolean;
  timeout: boolean;
};

export function issue301(r: number): { a: number | undefined } {
  if (r === 6) {
    return { a: undefined };
  }
  return { a: r };
}

/**
 * Transformer target and transformer functions for testing transformer features
 */
export function targetTransformed(n: number): number {
  return n + 1;
}
export function targetTransformedTransformer(n: number): [number] {
  if (n < 50) throw new UnsatisfiedAssumption("skip negative inputs");
  return [n * 2]; // Transform n to n * 2
}

export function targetTransformedException(n: number): number {
  return n;
}
export function targetTransformedExceptionTransformer(
  _n: number
): [number] | null {
  throw new Error("Transformer error message");
}

export function targetTransformedTimeout(n: number): number {
  return n;
}
export function targetTransformedTimeoutTransformer(
  _n: number
): [number] | null {
  while (true) {
    /* noop */
  }
}

let transformedDupeCallCount = 0;
export function targetTransformedDupeCheck(b: boolean): boolean {
  return b;
}
export function targetTransformedDupeCheckTransformer(b: boolean): [boolean] {
  transformedDupeCallCount++;
  if (transformedDupeCallCount > 2) {
    throw new Error(
      `Transformer called too many times: ${transformedDupeCallCount}`
    );
  }
  return [b];
}

export function targetTransformedCollapsing(n: number): number {
  return n;
}
export function targetTransformedCollapsingTransformer(_n: number): [number] {
  return [42];
}

/**
 * User generator target and user generator functions for testing user generator features
 */
export function targetUserGen(n: number, s: string): string {
  return `${s}:${n}`;
}
export function targetUserGenGenerator(
  prng: () => number
): [number, string] | undefined {
  const n = Math.floor(prng() * 100);
  return [n, "custom"];
}

/**
 * Target with both a companion transformer and user generator
 */
export function targetCombo(n: number, s: string): string {
  if (n === 42 && s === "secret") {
    return "hit!";
  }
  return `${s}:${n}`;
}
export function targetComboTransformer(n: number, s: string): [number, string] {
  return [Math.floor(n) % 100, s];
}
export function targetComboGenerator(
  prng: () => number
): [number, string] | undefined {
  const n = prng() < 0.2 ? 42 : Math.floor(prng() * 100);
  const s = prng() < 0.2 ? "secret" : "custom";
  return [n, s];
}

let userGenFiniteCount = 0;
export function targetUserGenFinite(n: number): number {
  return n * 2;
}
export function targetUserGenFiniteGenerator(
  _prng: () => number
): [number] | undefined {
  userGenFiniteCount++;
  if (userGenFiniteCount > 3) {
    return undefined; // Exhausted
  }
  return [userGenFiniteCount * 10];
}

export function targetUserGenException(n: number): number {
  return n;
}
export function targetUserGenExceptionGenerator(
  _prng: () => number
): [number] | undefined {
  throw new Error("User generator error message");
}

export function targetUserGenAssumption(n: number): number {
  return n;
}
export function targetUserGenAssumptionGenerator(
  _prng: () => number
): [number] | undefined {
  throw new UnsatisfiedAssumption("Illegal assumption in generator");
}

/**
 * Unexported (module-private) fuzz targets
 */
function testUnexportedFunction(x: number, y: number): number {
  if (x === 42 && y === 42) {
    throw new Error("unexported secret hit");
  }
  return x + y;
}

const testUnexportedArrowFunction = (s: string): string => {
  if (s === "private") {
    throw new Error("unexported arrow hit");
  }
  return `hello ${s}`;
};

export const _unexportedReferenceSink = [
  testUnexportedFunction,
  testUnexportedArrowFunction,
];

export function targetValidatorTimeout(n: number): number {
  return n;
}
export function targetValidatorTimeoutValidator(
  _r: FuzzTestResult
): "pass" | "fail" | "unknown" {
  while (true) {
    /* noop */
  }
}

export function targetValidatorException(n: number): number {
  return n;
}
export function targetValidatorExceptionValidator(
  _r: FuzzTestResult
): "pass" | "fail" | "unknown" {
  throw new Error("Validator error message");
}

export function testValidatorExceptionOnPutException(_n: number): number {
  throw new Error("Division by zero");
}
export function testValidatorExceptionOnPutExceptionValidator(
  _r: FuzzTestResult
): "pass" | "fail" | "unknown" {
  throw new Error("Validator crashed when evaluating exception result");
}

export function testValidatorExceptionOnPutTimeout(_n: number): number {
  while (true) {
    /* noop */
  }
}
export function testValidatorExceptionOnPutTimeoutValidator(
  _r: FuzzTestResult
): "pass" | "fail" | "unknown" {
  throw new Error("Validator crashed when evaluating timeout result");
}

/**
 * Async fuzz targets
 */
export async function testAsyncGreeting(name: string): Promise<string> {
  await new Promise((r) => setTimeout(r, 5));
  if (name === "boom") {
    throw new Error("async error");
  }
  return "Hello " + name;
}
export async function testAsyncGreetingValidator(
  r: FuzzTestResult
): Promise<"pass" | "fail" | "unknown"> {
  await new Promise((r) => setTimeout(r, 2));
  if (r.exception) return "pass";
  return typeof r.out === "string" && r.out.startsWith("Hello ")
    ? "pass"
    : "fail";
}

/**
 * BigInt fuzz target and validator
 */
export function testBigIntTarget(n: bigint): bigint {
  if (n === 42n) {
    throw new Error("Target crashed on 42n");
  }
  return n * 2n;
}
export function testBigIntTargetValidator(
  r: FuzzTestResult
): "pass" | "fail" | "unknown" {
  if (r.exception) return "pass";
  if (typeof r.out === "bigint" && typeof r.in[0] === "bigint") {
    return r.out === r.in[0] * 2n ? "pass" : "fail";
  }
  return "fail";
}

/**
 * Test fixtures for CLI shrinking and failure tests
 */
export function testAlwaysFailValidator(x: number): number {
  return x;
} // fn: testAlwaysFailValidator

export function testAlwaysFailValidatorValidator(
  _r: FuzzTestResult
): "pass" | "fail" | "unknown" {
  return "fail";
} // fn: testAlwaysFailValidatorValidator

export function testAssertionFailureTarget(x: number): number {
  return x;
} // fn: testAssertionFailureTarget

export function testAssertionFailureTargetValidator(
  r: FuzzTestResult
): "pass" | "fail" | "unknown" {
  assert(typeof r.out === "number" && r.out < 10, "out must be less than 10");
  return "pass";
} // fn: testAssertionFailureTargetValidator

export function testPositiveInput(x: number): number {
  return x;
} // fn: testPositiveInput

export function testPositiveInputValidator(
  r: FuzzTestResult
): "pass" | "fail" | "unknown" {
  return typeof r.in[0] === "number" && r.in[0] > 0 ? "pass" : "fail";
} // fn: testPositiveInputValidator

export function testAgentZeroArg(): number {
  throw new Error("zero-argument target should not execute");
} // fn: testAgentZeroArg

export function testAgentShrinkHarnessError(x: number): number {
  return x;
} // fn: testAgentShrinkHarnessError

export function testAgentShrinkHarnessErrorValidator(
  _r: FuzzTestResult
): "pass" | "fail" | "unknown" {
  throw new Error("shrink validator crashed");
} // fn: testAgentShrinkHarnessErrorValidator

export function testAgentShrinkSkip(x: number): number {
  if (x >= 0) throw new UnsatisfiedAssumption("skip shrink input");
  return x;
} // fn: testAgentShrinkSkip

export function testReturnNaN(_x: number): number {
  return NaN;
} // fn: testReturnNaN

export function testTimeoutPut(x: number): number {
  if (x > 0)
    while (true) {
      /* infinite loop */
    }
  return x;
} // fn: testTimeoutPut
