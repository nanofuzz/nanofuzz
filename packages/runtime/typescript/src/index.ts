import { version } from "./version";

/**
 * Fuzzer Runtime version
 */
export { version };

/**
 * Shallow underlying cause of an exception.
 */
export type ExceptionCause = {
  name: string;
  message: string;
  stack?: string;
  isPanic?: true;
};

/**
 * Structured details for an uncaught exception or panic.
 */
export type ExceptionDetails = {
  name: string;
  message: string;
  stack?: string;
  isPanic?: true;
  cause?: ExceptionCause;
};

/**
 * Simplified single Fuzzer Test Result represented as a discriminated union on exception.
 */
export type FuzzTestResult = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  in: any[]; // function input
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  out: any; // function output
  timeout: boolean; // true if the fn call timed out
} & (
  | {
      exception: true;
      exceptionDetails: ExceptionDetails;
    }
  | {
      exception: false;
      exceptionDetails?: undefined;
    }
);

/**
 * Throw to skip a test input due to an unsatisfied assumption.
 */
export class UnsatisfiedAssumption extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsatisfiedAssumption";
  }
}

/**
 * Evaluates condition for truthiness. If condition is truthy, returns true.
 * If condition is falsy, throws UnsatisfiedAssumption to skip the test input.
 *
 * Optional message parameter provides an explanation for why the condition failed.
 */
export function assume(condition: unknown, message?: string): true {
  if (!condition) {
    throw new UnsatisfiedAssumption(message ?? "Unsatisfied assumption");
  }
  return true;
}

/**
 * Evaluates condition for truthiness. If condition is truthy, returns true.
 * If condition is falsy, throws AssertionError.
 */
export function assert(
  condition: unknown,
  message?: string
): asserts condition {
  if (!condition) {
    const err = new Error(message ?? "assertion failed");
    err.name = "AssertionError";
    throw err;
  }
}

/**
 * Decorator specifying the Program Under Test (PUT) target(s) for a harness function.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function put(..._targets: any[]): (target: any, ...args: any[]) => any {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (target: any) => target;
}
