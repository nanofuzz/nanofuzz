import { FileCoverageData } from "istanbul-lib-coverage";
import { ExceptionDetails, ValidatorJudgment, VmGlobals } from "../Types";

/**
 * Coverage hits for statements, branches, and functions plus mapping to source
 */
export type FuzzCoverageHitsMap = Record<string, Required<FileCoverageData>>;

/**
 * Coverage hits for statements, branches, and functions (no map data).
 */
export type FuzzCoverageHits = Record<
  string,
  Required<Pick<FileCoverageData, "s" | "f" | "b">>
>;

/**
 * Overrides for configuring runner instances.
 */
export interface RunnerOverrides {
  acceptsStaticCoverage?: true;
}

/**
 * A function in the program under test. `lines` holds only the function's own
 * executable lines: coverage.py attributes lines per function, so lines inside
 * a nested function are not charged to its parent.
 */
export type FunctionInfo = {
  name: string; // e.g. "fn" or "Class.method"
  declLine: number; // the `def` line
  startLine: number; // first executable line of the body
  endLine: number; // last executable line of the body
  lines: number[]; // the function's own executable lines
};

/**
 * Result of evaluating a property validator in-host.
 */
export type ValidatorResult =
  | {
      tag: "value";
      value: ValidatorJudgment;
    }
  | {
      tag: "error";
      name?: string;
      message?: string;
      stack?: string;
    }
  | {
      tag: "timeout";
    }
  | {
      tag: "skip";
      message?: string;
    };

export type RunnerResultItem =
  | {
      tag: "timeout";
      coverageData?: FuzzCoverageHits;
      validators?: Record<string, ValidatorResult>;
    }
  | ({
      tag: "error";
      source?: "put" | "host"; // if the error originated within the put
      coverageData?: FuzzCoverageHits;
      validators?: Record<string, ValidatorResult>;
    } & ExceptionDetails)
  | {
      tag: "skip";
      message: string;
      coverageData?: FuzzCoverageHits;
      validators?: Record<string, ValidatorResult>;
    }
  | {
      tag: "value";
      value: unknown;
      coverageData?: FuzzCoverageHits;
      validators?: Record<string, ValidatorResult>;
    };

export type RunnerResult = {
  results: RunnerResultItem[]; // array of `repetitions` results
  seq: number;
  env: VmGlobals;
};

export type TypeHint =
  | "uuid"
  | "bytes"
  | "number"
  | "float"
  | "int"
  | "default"
  | { kind: "array"; element: TypeHint }
  | { kind: "set"; element: TypeHint; frozenset?: boolean }
  | { kind: "tuple"; elements: TypeHint[] }
  | { kind: "dictionary"; key: TypeHint; value: TypeHint }
  | { kind: "object"; fields: Record<string, TypeHint> }
  | { kind: "union"; arms: TypeHint[] };

export type RunnerInput = {
  args: unknown[];
  seq: number;
  repetitions: number;
  timeout: number;
  validators: string[];
  env: Record<string, string>;
  typeHints?: TypeHint[];
  collect?: {
    coverageData?: true;
    debugData?: true;
  };
};
