import { isRecord } from "../../Util";
import { RunnerResult, RunnerResultItem, ValidatorResult } from "./Types";

/**
 * Type guard for RunnerResultItem.
 *
 * @param item - Candidate value to test.
 * @returns True if item matches the RunnerResultItem schema.
 */
export function isRunnerResultItem(item: unknown): item is RunnerResultItem {
  if (!isRecord(item)) return false;
  switch (item.tag) {
    case "value":
      return "value" in item;
    case "error":
      return typeof item.name === "string" && typeof item.message === "string";
    case "skip":
      return typeof item.message === "string";
    case "timeout":
      return true;
    default:
      return false;
  }
} // fn: isRunnerResultItem

/**
 * Type guard for the raw result envelope returned by a runner host.
 *
 * @param payload - Candidate value to test.
 * @returns True if payload matches the expected runner result schema.
 **/
export function isRunnerResult(payload: unknown): payload is RunnerResult {
  return (
    isRecord(payload) &&
    Array.isArray(payload.results) &&
    typeof payload.seq === "number" &&
    typeof payload.runTime === "number" &&
    payload.results.every(isRunnerResultItem)
  );
} // fn: isRunnerResult

/**
 * Normalizes an in-host validator execution outcome into a canonical ValidatorResult.
 *
 * @param raw - Raw validator result payload or returned value from host process.
 * @returns Canonical ValidatorResult with strongly-typed judgment.
 */
export function normalizeValidatorResult(raw: unknown): ValidatorResult {
  if (isRecord(raw) && "tag" in raw) {
    const tag = raw.tag;

    if (tag === "timeout") {
      return { tag: "timeout" };
    }

    if (tag === "skip") {
      return {
        tag: "skip",
        message: typeof raw.message === "string" ? raw.message : undefined,
      };
    }

    if (tag === "error") {
      const msg = typeof raw.message === "string" ? raw.message : "";
      if (msg.toLowerCase().startsWith("unsatisfied assumption")) {
        const clean = msg.replace(/^unsatisfied assumption:\s*/i, "");
        return { tag: "skip", message: clean };
      }
      return {
        tag: "error",
        name: typeof raw.name === "string" ? raw.name : undefined,
        message: typeof raw.message === "string" ? raw.message : undefined,
        stack: typeof raw.stack === "string" ? raw.stack : undefined,
      };
    }

    if (tag === "value") {
      return normalizeValidatorValue(raw.value);
    }
  }

  return normalizeValidatorValue(raw);
} // fn: normalizeValidatorResult

/**
 * Normalizes a map of in-host validator results into canonical ValidatorResults.
 *
 * @param raw - Raw validator results map from host process.
 * @returns Normalized mapping of validator names to ValidatorResult.
 * @throws {TypeError} If raw is not an object/record.
 */
export function normalizeValidatorsMap(
  raw: unknown
): Record<string, ValidatorResult> {
  if (!isRecord(raw)) {
    throw new TypeError(
      `Validator result must be a map object, received: ${typeof raw}`
    );
  }
  const norm: Record<string, ValidatorResult> = {};
  for (const [k, v] of Object.entries(raw)) {
    norm[k] = normalizeValidatorResult(v);
  }
  return norm;
} // fn: normalizeValidatorsMap

/**
 * Normalizes a raw returned value from a validator function into a canonical ValidatorResult.
 *
 * @param val - Raw returned value (boolean, string verdict, verdict tuple, or unknown).
 * @returns Canonical ValidatorResult with strongly-typed ValidatorJudgment or PropertyValidatorReturnValueError.
 */
function normalizeValidatorValue(val: unknown): ValidatorResult {
  if (val === true || val === "pass") {
    return { tag: "value", value: ["pass"] };
  }
  if (val === false || val === "fail") {
    return { tag: "value", value: ["fail"] };
  }
  if (val === undefined || val === "unknown") {
    return { tag: "value", value: ["unknown"] };
  }
  if (Array.isArray(val) && val.length > 0) {
    const verdict = val[0];
    const customMsg = typeof val[1] === "string" ? val[1] : undefined;
    if (verdict === true || verdict === "pass") {
      return {
        tag: "value",
        value: customMsg !== undefined ? ["pass", customMsg] : ["pass"],
      };
    }
    if (verdict === false || verdict === "fail") {
      return {
        tag: "value",
        value: customMsg !== undefined ? ["fail", customMsg] : ["fail"],
      };
    }
    if (verdict === undefined || verdict === "unknown") {
      return {
        tag: "value",
        value: customMsg !== undefined ? ["unknown", customMsg] : ["unknown"],
      };
    }
  }

  let displayVal: string;
  try {
    displayVal =
      typeof val === "object" && val !== null
        ? JSON.stringify(val)
        : String(val);
  } catch {
    displayVal = String(val);
  }
  return {
    tag: "error",
    name: "PropertyValidatorReturnValueError",
    message: `Property validator did not return: "pass" | "fail" | "unknown" (returned ${displayVal})`,
  };
} // fn: normalizeValidatorValue
