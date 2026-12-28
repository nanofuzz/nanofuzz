import { Judgment, ValidatorJudgment } from "./Types";
import { HarnessError, Result } from "../Types";
import { isError } from "../Util";
import { AbstractRunner } from "../runners/AbstractRunner";
import { normalizeValidatorsMap } from "../runners/Util";

export class PropertyOracle {
  protected _propRunners: AbstractRunner[] = [];

  constructor(propRunners: AbstractRunner[] = []) {
    this._propRunners = [...propRunners];
  }

  /**
   * Translates in-host validator results into judgments and harness errors.
   *
   * @param validatorResults Map of validator function names to their execution results
   * @param validators List of validator function references expected
   * @param fnTimeout Configured per-function timeout in milliseconds
   * @returns Array of judgments and any harness errors encountered
   */
  public static mapJudgments(
    validatorResults: Record<string, unknown> = {},
    validators: { name: string }[],
    fnTimeout: number
  ): { judgments: ValidatorJudgment[]; harnessErrors: HarnessError[] } {
    const judgments: ValidatorJudgment[] = [];
    const harnessErrors: HarnessError[] = [];
    const normalizedMap = normalizeValidatorsMap(validatorResults);

    validators.forEach((vRef, i) => {
      const fnName = vRef.name || `validator_${i}`;
      const vOut = normalizedMap[fnName];

      if (!vOut) {
        judgments.push(["unknown"]);
        return;
      }

      switch (vOut.tag) {
        case "value": {
          judgments.push(vOut.value);
          break;
        }

        case "timeout":
          judgments.push(["unknown"]);
          harnessErrors.push({
            kind: "timeout",
            stage: "validator",
            fnName,
            message: `Timeout exceeding ${fnTimeout} ms`,
            display: `(${fnName} timeout)`,
          });
          break;

        case "skip":
          judgments.push(["unknown"]);
          harnessErrors.push({
            kind: "exception",
            stage: "validator",
            fnName,
            message:
              vOut.message ??
              `property validator "${fnName}" assumption unsatisfied`,
            display: `(${fnName} UnsatisfiedAssumption) ${
              vOut.message ?? "assumption unsatisfied"
            }`,
            stack: "<no stack>",
          });
          break;

        case "error":
          judgments.push(["unknown"]);
          harnessErrors.push({
            kind: "exception",
            stage: "validator",
            fnName,
            message: vOut.message ?? "Property validator error",
            display: `(${fnName} ${vOut.name ?? "PropertyValidatorError"}) ${
              vOut.message ?? "error"
            }`,
            stack: vOut.stack ?? "<no stack>",
          });
          break;
      }
    });

    return { judgments, harnessErrors };
  } // fn: mapJudgments

  /**
   * Judge an execution result of a program using property validators
   *
   * @param `result` result of executing the program
   * @param `timeout` time in ms before cancelling a property validator
   * @returns one judgment or one exception for each property validator
   */
  public async judge(
    result: Result,
    timeout: number | undefined = 0,
    remainingSuiteTime: number = Infinity,
    cancelFn?: () => boolean
  ): Promise<(ValidatorJudgment | Error)[]> {
    return (
      await Promise.allSettled(
        this._propRunners.map((r) =>
          r.runWithInterrupt(
            () => r.run([result], timeout),
            remainingSuiteTime,
            cancelFn
          )
        )
      )
    ).map((result, runnerId) => {
      const runner = this._propRunners[runnerId];
      if (result.status === "fulfilled") {
        const vOut = result.value;
        const primary = vOut.results[0];
        switch (primary.tag) {
          case "error": {
            const err = new Error(
              primary.message ?? "Property validator error"
            );
            err.name = primary.name ?? "PropertyValidatorError";
            if (primary.stack) {
              err.stack = primary.stack;
            }
            return err;
          }
          case "timeout": {
            const err = new Error(
              `property validator "${runner.name}" timed out`
            );
            err.name = "PropertyValidatorTimeout";
            return err;
          }
          case "skip": {
            const err = new Error(
              `property validator "${runner.name}" assumption unsatisfied`
            );
            err.name = "UnsatisfiedAssumption";
            return err;
          }
          case "value": {
            const { judgments, harnessErrors } = PropertyOracle.mapJudgments(
              { [runner.name]: primary },
              [{ name: runner.name }],
              timeout ?? 0
            );
            if (harnessErrors.length > 0) {
              const he = harnessErrors[0];
              const err = new Error(he.message);
              err.name = "PropertyValidatorError";
              if ("stack" in he && he.stack) {
                err.stack = he.stack;
              }
              return err;
            }
            return judgments[0];
          }
        }
      } else {
        if (
          isError(result.reason) &&
          result.reason.message === "runnerInterrupted"
        ) {
          throw result.reason;
        }
        return isError(result.reason)
          ? result.reason
          : new Error(
              `Property validator threw exception that is not an Error`,
              { cause: result.reason }
            );
      }
    });
  } // fn: judge

  /**
   * Summarizes a judgment from multiple propert-based judgments.
   *
   * Ignore "unknown" judgements. Return:
   *  --> "pass" if there is at least one "pass" and no "fail"s
   *  --> "fail" if there are any fails
   *  --> "unknown" otherwise
   *
   * @param `judgments` array of individual property-based judgments
   * @returns summarized judgment
   */
  public static summarize(
    judgments: (ValidatorJudgment | Judgment)[]
  ): Judgment {
    let summary: Judgment = "unknown";
    for (const item of judgments) {
      const j: Judgment = Array.isArray(item) ? item[0] : item;
      if (summary === "unknown" && j === "pass") {
        summary = "pass";
      } else if (j === "fail") {
        return "fail";
      }
    }
    return summary;
  } // fn: summarize
}

/**
 * Error thrown when a property validator returns an invalid value.
 */
export class PropertyValidatorReturnValueError extends Error {
  public readonly rawValue: unknown;
  constructor(rawValue: unknown) {
    let displayVal: string;
    try {
      displayVal =
        typeof rawValue === "object"
          ? JSON.stringify(rawValue)
          : String(rawValue);
    } catch {
      displayVal = String(rawValue);
    }
    super(
      `Property validator did not return: "pass" | "fail" | "unknown" (returned ${displayVal})`
    );
    this.name = "PropertyValidatorReturnValueError";
    this.rawValue = rawValue;
  }
} // class: PropertyValidatorReturnValueError
