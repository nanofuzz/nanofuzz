import { FuzzCoverageHits, FuzzCoverageHitsMap } from "../../runners/Types";

/**
 * Coverage fixtures for `CoverageMeasure.test.ts` and `CoverageMeasurePython.test.ts`.
 *
 * `CoverageMeasure` does not instrument Python itself: it reads
 * `runner.coverageInfo`, which the Python host fills in from coverage.py.
 * The static half (source maps) is sent once when the host starts; the
 * dynamic half (`s`, `f`, `b`) is replaced after every
 * call. These fixtures are therefore what the *runner* would report, so the
 * tests can drive `measure()` without spawning Python.
 *
 * Each fixture pairs a static structure with the dynamic data for individual
 * calls. The Python source each one describes is given above it, with line
 * numbers, because the tests assert `statementMap`, `fnMap` and `branchMap`
 * locations verbatim and those refer to lines of that source.
 *
 * Most fixtures below are verbatim host output for the source shown above
 * them, checked against `static_coverage` in `PythonRunnerHost.py`. The
 * canonical static maps describe source locations, and dynamic hit
 * dictionaries report counters by slot. Every location spans a whole line.
 */

/** The dynamic half of a coverage report: what one call reached */
export type PythonRun = FuzzCoverageHits[string];

/** The file every fixture reports coverage for */
export const pyFileName = "/tmp/abs_value.py";

/**
 * One `if` with an early return:
 *
 * ```python
 * 1  def abs_value(n):
 * 2      if n < 0:
 * 3          return -n
 * 4      return n
 * ```
 *
 * Line 1 is executable but only runs at import, so it stays uncovered for
 * every call below.
 */
export const twoPathStatic: FuzzCoverageHitsMap[string] = {
  path: pyFileName,
  statementMap: {
    0: wholeLine(1),
    1: wholeLine(2),
    2: wholeLine(3),
    3: wholeLine(4),
  },
  fnMap: {
    0: {
      name: "abs_value",
      decl: wholeLine(1),
      loc: {
        start: { line: 2, column: 0 },
        end: { line: 4, column: Number.MAX_SAFE_INTEGER },
      },
      line: 1,
    },
  },
  branchMap: {
    0: {
      type: "branch",
      line: 2,
      loc: wholeLine(2),
      locations: [wholeLine(3), wholeLine(4)],
    },
  },
  s: { 0: 0, 1: 0, 2: 0, 3: 0 },
  f: { 0: 0 },
  b: { 0: [0, 0] },
};

/** `abs_value(-3)`: takes the `if` and returns early */
export const twoPathNegative: PythonRun = {
  s: { 1: 1, 2: 1 },
  f: { 0: 1 },
  b: { 0: [1, 0] },
};

/** `abs_value(7)`: skips the `if` and falls through */
export const twoPathPositive: PythonRun = {
  s: { 1: 1, 3: 1 },
  f: { 0: 1 },
  b: { 0: [0, 1] },
};

/**
 * Three distinct paths, so a lineage of inputs can cover genuinely different
 * things at each generation:
 *
 * ```python
 * 1  def abs_value(n):
 * 2      if n < 0:
 * 3          return -n
 * 4      if n == 0:
 * 5          return 0
 * 6      return n
 * ```
 *
 * The three calls below cover 10 distinct items between them: one function,
 * five of the six statements, and two two-armed branches.
 */
export const threePathStatic: FuzzCoverageHitsMap[string] = {
  path: pyFileName,
  statementMap: {
    0: wholeLine(1),
    1: wholeLine(2),
    2: wholeLine(3),
    3: wholeLine(4),
    4: wholeLine(5),
    5: wholeLine(6),
  },
  fnMap: {
    0: {
      name: "abs_value",
      decl: wholeLine(1),
      loc: {
        start: { line: 2, column: 0 },
        end: { line: 6, column: Number.MAX_SAFE_INTEGER },
      },
      line: 1,
    },
  },
  branchMap: {
    0: {
      type: "branch",
      line: 2,
      loc: wholeLine(2),
      locations: [wholeLine(3), wholeLine(4)],
    },
    1: {
      type: "branch",
      line: 4,
      loc: wholeLine(4),
      locations: [wholeLine(5), wholeLine(6)],
    },
  },
  s: { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 },
  f: { 0: 0 },
  b: { 0: [0, 0], 1: [0, 0] },
};

/** `abs_value(-3)` */
export const threePathNegative: PythonRun = {
  s: { 1: 1, 2: 1 },
  f: { 0: 1 },
  b: { 0: [1, 0], 1: [0, 0] },
};

/** `abs_value(0)` */
export const threePathZero: PythonRun = {
  s: { 1: 1, 3: 1, 4: 1 },
  f: { 0: 1 },
  b: { 0: [0, 1], 1: [1, 0] },
};

/** `abs_value(7)` */
export const threePathPositive: PythonRun = {
  s: { 1: 1, 3: 1, 5: 1 },
  f: { 0: 1 },
  b: { 0: [0, 1], 1: [0, 1] },
};

/**
 * No branches at all:
 *
 * ```python
 * 1  def abs_value(n):
 * 2      doubled = n * 2
 * 3      return doubled
 * ```
 */
export const linearStatic: FuzzCoverageHitsMap[string] = {
  path: pyFileName,
  statementMap: { 0: wholeLine(1), 1: wholeLine(2), 2: wholeLine(3) },
  fnMap: {
    0: {
      name: "abs_value",
      decl: wholeLine(1),
      loc: {
        start: { line: 2, column: 0 },
        end: { line: 3, column: Number.MAX_SAFE_INTEGER },
      },
      line: 1,
    },
  },
  branchMap: {},
  s: { 0: 0, 1: 0, 2: 0 },
  f: { 0: 0 },
  b: {},
};

/** `abs_value(5)` */
export const linearRun: PythonRun = { s: { 1: 1, 2: 1 }, f: { 0: 1 }, b: {} };

/**
 * Three functions, one of which is never called:
 *
 * ```python
 * 1  def abs_value(n):
 * 2      return helper(n)
 * 3
 * 4  def helper(n):
 * 5      return -n if n < 0 else n
 * 6
 * 7  def never_called():
 * 8      return 0
 * ```
 *
 * The conditional expression on line 5 is not a branch point for
 * coverage.py: it cannot leave the line, so there is only one arc out of it.
 */
export const multiFunctionStatic: FuzzCoverageHitsMap[string] = {
  path: pyFileName,
  statementMap: {
    0: wholeLine(1),
    1: wholeLine(2),
    2: wholeLine(4),
    3: wholeLine(5),
    4: wholeLine(7),
    5: wholeLine(8),
  },
  fnMap: {
    0: {
      name: "abs_value",
      decl: wholeLine(1),
      loc: {
        start: { line: 2, column: 0 },
        end: { line: 2, column: Number.MAX_SAFE_INTEGER },
      },
      line: 1,
    },
    1: {
      name: "helper",
      decl: wholeLine(4),
      loc: {
        start: { line: 5, column: 0 },
        end: { line: 5, column: Number.MAX_SAFE_INTEGER },
      },
      line: 4,
    },
    2: {
      name: "never_called",
      decl: wholeLine(7),
      loc: {
        start: { line: 8, column: 0 },
        end: { line: 8, column: Number.MAX_SAFE_INTEGER },
      },
      line: 7,
    },
  },
  branchMap: {},
  s: { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 },
  f: { 0: 0, 1: 0, 2: 0 },
  b: {},
};

/** `abs_value(-4)`: enters `abs_value` and `helper`, never `never_called` */
export const multiFunctionRun: PythonRun = {
  s: { 1: 1, 3: 1 },
  f: { 0: 1, 1: 1 },
  b: {},
};

/**
 * A branch whose second exit leaves the function:
 *
 * ```python
 * 1  def report(n):
 * 2      if n < 0:
 * 3          print(n)
 * ```
 *
 * coverage.py records leaving a function as an arc to the negative of the
 * function's `def` line, so the `if`-not-taken exit here has `dest: -1`. The
 * host gives such an exit the branching line as its display `line`, since
 * there is no line of source to point at: `dest` says which arc to look for,
 * `line` says where to show it, and only for this kind of exit do the two
 * differ. See `static_branches` in `PythonRunnerHost.py`.
 *
 * The runner reports the branch exits in this order, and the canonical hit
 * dictionary retains those arm indices.
 */
export const earlyExitStatic: FuzzCoverageHitsMap[string] = {
  path: pyFileName,
  statementMap: { 0: wholeLine(1), 1: wholeLine(2), 2: wholeLine(3) },
  fnMap: {
    0: {
      name: "report",
      decl: wholeLine(1),
      loc: {
        start: { line: 2, column: 0 },
        end: { line: 3, column: Number.MAX_SAFE_INTEGER },
      },
      line: 1,
    },
  },
  branchMap: {
    0: {
      type: "branch",
      line: 2,
      loc: wholeLine(2),
      locations: [wholeLine(2), wholeLine(3)],
    },
  },
  s: { 0: 0, 1: 0, 2: 0 },
  f: { 0: 0 },
  b: { 0: [0, 0] },
};

/** `report(-3)`: takes the `if`, then leaves the function from line 3 */
export const earlyExitTaken: PythonRun = {
  s: { 1: 1, 2: 1 },
  f: { 0: 1 },
  b: { 0: [0, 1] },
};

/** `report(7)`: skips the `if`, leaving the function from the branch line */
export const earlyExitSkipped: PythonRun = {
  s: { 1: 1 },
  f: { 0: 1 },
  b: { 0: [1, 0] },
};

/**
 * `report(-3)` again. The dynamic report is identical because non-branch
 * transitions do not appear in canonical hit dictionaries.
 */
export const earlyExitNoisyArcs: PythonRun = {
  s: { 1: 1, 2: 1 },
  f: { 0: 1 },
  b: { 0: [0, 1] },
};

/**
 * Branches with fewer than two arms.
 *
 * NOT host output: neither branch below is a shape the host can emit. A
 * branch reaches `static_branches` only through `report_branch_arcs`, which
 * returns coverage.py's branch arcs -- and coverage.py counts a line as a
 * branch only when it has more than one exit. So a one-arm branch cannot
 * arrive, and an armless one cannot either, since every line `static_branches`
 * knows about got there by having an arc appended to it.
 *
 * The source below is what a one-arm branch would describe if it could be
 * reported. `while True:` can only ever exit one way, so coverage.py reports
 * no branch on line 2 at all:
 *
 * ```python
 * 1  def spin(n):
 * 2      while True:
 * 3          return n
 * ```
 *
 * Both shapes are here as robustness inputs, to pin that a branch with fewer
 * than two arms is translated and summarized rather than crashing: nothing
 * downstream may divide by, or summarize, an empty set of arms.
 */
export const degenerateBranchStatic: FuzzCoverageHitsMap[string] = {
  path: pyFileName,
  statementMap: { 0: wholeLine(1), 1: wholeLine(2), 2: wholeLine(3) },
  fnMap: {
    0: {
      name: "spin",
      decl: wholeLine(1),
      loc: {
        start: { line: 2, column: 0 },
        end: { line: 3, column: Number.MAX_SAFE_INTEGER },
      },
      line: 1,
    },
  },
  branchMap: {
    0: {
      type: "branch",
      line: 2,
      loc: wholeLine(2),
      locations: [wholeLine(3)],
    },
    1: { type: "branch", line: 3, loc: wholeLine(3), locations: [] },
  },
  s: { 0: 0, 1: 0, 2: 0 },
  f: { 0: 0 },
  b: { 0: [0], 1: [] },
};

/** `spin(5)` */
export const degenerateBranchRun: PythonRun = {
  s: { 1: 1, 2: 1 },
  f: { 0: 1 },
  b: { 0: [1], 1: [] },
};

/**
 * A module with nothing in it. The host reports this shape when coverage.py's
 * JSON report has no entry for the file.
 */
export const emptyStatic: FuzzCoverageHitsMap[string] = {
  path: pyFileName,
  statementMap: {},
  fnMap: {},
  branchMap: {},
  s: {},
  f: {},
  b: {},
};

/**
 * A nested function, and one with no executable body:
 *
 * ```python
 * 1  def outer(n):
 * 2      def inner(m):
 * 3          return m * 2
 * 4      return n
 * 5
 * 6  def documented():
 * 7      """No executable body."""
 * ```
 *
 * coverage.py attributes lines to the function they are written in, so line 3
 * belongs to `inner` and not to `outer`, while line 2 -- the `def` statement
 * that creates `inner` -- is one of `outer`'s own lines. Those two functions,
 * and the `executable` list below, are verbatim host output for this source.
 *
 * The third entry is not. A docstring is not executable, so `documented` has
 * no lines of its own, and coverage.py's per-function report therefore has no
 * entry for it -- the host emits two functions here, not three. It is added
 * as a robustness input, because "covered when one of its own lines ran" has
 * to answer something rather than divide by zero when there are no such
 * lines. Line 6 is genuinely executable, though: the `def` itself runs at
 * import, which is why it appears in `executable` and in `nestedImportOnly`.
 */
export const nestedStatic: FuzzCoverageHitsMap[string] = {
  path: pyFileName,
  statementMap: {
    0: wholeLine(1),
    1: wholeLine(2),
    2: wholeLine(3),
    3: wholeLine(4),
    4: wholeLine(6),
  },
  fnMap: {
    0: {
      name: "outer",
      decl: wholeLine(1),
      loc: {
        start: { line: 2, column: 0 },
        end: { line: 4, column: Number.MAX_SAFE_INTEGER },
      },
      line: 1,
    },
    1: {
      name: "outer.inner",
      decl: wholeLine(2),
      loc: {
        start: { line: 3, column: 0 },
        end: { line: 3, column: Number.MAX_SAFE_INTEGER },
      },
      line: 2,
    },
    2: {
      name: "documented",
      decl: wholeLine(6),
      loc: {
        start: { line: 6, column: 0 },
        end: { line: 6, column: Number.MAX_SAFE_INTEGER },
      },
      line: 6,
    },
  },
  branchMap: {},
  s: { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0 },
  f: { 0: 0, 1: 0, 2: 0 },
  b: {},
};

/** `outer(5)`: defines `inner` without calling it */
export const nestedOuterOnly: PythonRun = {
  s: { 1: 1, 3: 1 },
  f: { 0: 1, 1: 0, 2: 0 },
  b: {},
};

/** Importing the module: the `def` lines run, and nothing else */
export const nestedImportOnly: PythonRun = {
  s: { 0: 1, 4: 1 },
  f: { 0: 0, 1: 0, 2: 0 },
  b: {},
};

function wholeLine(line: number) {
  return {
    start: { line, column: 0 },
    end: { line, column: Number.MAX_SAFE_INTEGER },
  };
} // fn: wholeLine
