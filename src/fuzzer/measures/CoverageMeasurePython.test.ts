import { CoverageMeasure } from "./CoverageMeasure";
import { PythonRunner } from "../runners/python/PythonRunner";
import { CoverageHits, CoverageHitsMap } from "../runners/Types";
import { InputAndSource } from "../Types";
import { normalizePathForKey } from "../Util";
import {
  inputAt,
  anyResult,
  coveredKeys,
  coverageSummary,
  statsOf,
} from "./CoverageMeasureTestHelper";
import {
  degenerateBranchRun,
  degenerateBranchStatic,
  earlyExitNoisyArcs,
  earlyExitSkipped,
  earlyExitStatic,
  earlyExitTaken,
  emptyStatic,
  linearRun,
  linearStatic,
  multiFunctionRun,
  multiFunctionStatic,
  nestedImportOnly,
  nestedOuterOnly,
  nestedStatic,
  PythonRun,
  pyFileName,
  threePathNegative,
  threePathPositive,
  threePathStatic,
  threePathZero,
  twoPathNegative,
  twoPathPositive,
  twoPathStatic,
} from "./test_fixtures/PythonCoverageMeasure.testfixture1";

/**
 * A `PythonRunner` that reports fixed in-memory coverage.
 */
class StubPythonRunner extends PythonRunner {
  public constructor(coverage: CoverageHitsMap) {
    super(Object.keys(coverage)[0] ?? pyFileName, "anyFn");
    this._coverageInfo = coverage;
  }
} // class: StubPythonRunner

class TestPythonCoverageMeasure extends CoverageMeasure {
  private readonly _info: CoverageHitsMap[string];
  private readonly _coverage: CoverageHitsMap;

  public constructor(
    staticInfo: CoverageHitsMap[string],
    file: string = pyFileName
  ) {
    super();
    this._requireRunner = true;
    this._info = { ...staticInfo };
    this._coverage = { [file]: this._info };
    const stubRunner = new StubPythonRunner(this._coverage);
    this.onRunStart([stubRunner]);
  }

  public record(run: PythonRun): void {
    this.onBeforeNextTestExecution();
    this.recordHits({ [this._info.path]: run });
  }

  public get info(): CoverageHitsMap[string] {
    return this._info;
  }
} // class: TestPythonCoverageMeasure

describe("fuzzer/measures/CoverageMeasure: Python", () => {
  const endOfLine = Number.MAX_SAFE_INTEGER;
  const wholeLine = (line: number) => ({
    start: { line, column: 0 },
    end: { line, column: endOfLine },
  });

  const runTest = (
    measure: TestPythonCoverageMeasure,
    run: PythonRun,
    input: InputAndSource = inputAt(0)
  ) => {
    measure.record(run);
    return measure.measure(input, anyResult);
  }; // fn: runTest

  const coverageOfCall = (
    staticInfo: CoverageHitsMap[string],
    run: PythonRun
  ) => {
    const measure = new TestPythonCoverageMeasure(staticInfo);
    const hits = runTest(measure, run, inputAt(0)).coverageMeasure.current[
      pyFileName
    ] ?? { s: {}, f: {}, b: {} };
    const fileMap = measure.getCoverageMap()[pyFileName];
    return {
      ...fileMap,
      s: { ...fileMap.s, ...hits.s },
      f: { ...fileMap.f, ...hits.f },
      b: { ...fileMap.b, ...hits.b },
    };
  };

  // ------------------------------------------------------------------
  // Runner IPC and State Isolation
  // ------------------------------------------------------------------
  describe("runner connection and isolation", () => {
    it("onBeforeNextTestExecution does not disturb the runner's coverage report", () => {
      const measure = new TestPythonCoverageMeasure(twoPathStatic);
      measure.record(twoPathNegative);
      const before = structuredClone(measure.info);

      measure.onBeforeNextTestExecution();

      expect(structuredClone(measure.info)).toEqual(before);
      expect(measure.info.s).toEqual({ 0: 0, 1: 0, 2: 0, 3: 0 });
      expect(measure.info.f).toEqual({ 0: 0 });
      expect(measure.info.b).toEqual({ 0: [0, 0] });
    });

    it("onBeforeNextTestExecution leaves each call measured on its own", () => {
      const measure = new TestPythonCoverageMeasure(twoPathStatic);

      measure.onBeforeNextTestExecution();
      const first = runTest(measure, twoPathNegative, inputAt(0))
        .coverageMeasure.current[pyFileName];
      expect(first.s).toEqual({ 1: 1, 2: 1 });
      expect(first.b).toEqual({ 0: [1, 0] });
      const firstKeys = coveredKeys(
        measure.getCoverage(0).coverageMeasure.current
      );

      measure.onBeforeNextTestExecution();
      const second = runTest(measure, twoPathPositive, inputAt(1))
        .coverageMeasure.current[pyFileName];
      expect(second.s).toEqual({ 1: 1, 3: 1 });
      expect(second.b).toEqual({ 0: [0, 1] });
      const secondKeys = coveredKeys(
        measure.getCoverage(1).coverageMeasure.current
      );

      const unreset = new TestPythonCoverageMeasure(twoPathStatic);
      const withoutReset = [twoPathNegative, twoPathPositive].map((run, tick) =>
        coveredKeys(
          runTest(unreset, run, inputAt(tick)).coverageMeasure.current
        )
      );
      expect(withoutReset).toEqual([firstKeys, secondKeys]);
    });

    it("measure throws when it has not been connected to a runner", () => {
      class UnconnectedPythonMeasure extends CoverageMeasure {
        public constructor() {
          super();
          this._requireRunner = true;
        } // fn: constructor
      } // class: UnconnectedPythonMeasure

      const measure = new UnconnectedPythonMeasure();
      expect(() => measure.measure(inputAt(0), anyResult)).toThrowError(
        "Coverage measure not connected to runner"
      );
    });
  });

  // ------------------------------------------------------------------
  // Canonical static maps and dynamic hits
  // ------------------------------------------------------------------
  describe("canonical hit ingestion", () => {
    const dataFor = (
      staticInfo: CoverageHitsMap[string],
      hits: CoverageHits[string] = { s: {}, f: {}, b: {} }
    ) => {
      const measure = new TestPythonCoverageMeasure(staticInfo);
      const current = runTest(measure, hits).coverageMeasure.current;
      const fileHits = current[pyFileName] ?? { s: {}, f: {}, b: {} };
      const staticFile = measure.getCoverageMap()[pyFileName];
      return {
        ...staticFile,
        s: { ...staticFile.s, ...fileHits.s },
        f: { ...staticFile.f, ...fileHits.f },
        b: { ...staticFile.b, ...fileHits.b },
      };
    };

    it("preserves canonical branch hit positions for early exits", () => {
      const taken = dataFor(earlyExitStatic, earlyExitTaken);

      expect(taken.branchMap[0].locations).toEqual([
        wholeLine(2),
        wholeLine(3),
      ]);
      expect(taken.branchMap[0].loc).toEqual(wholeLine(2));
      expect(taken.b).toEqual({ 0: [0, 1] });

      const skipped = dataFor(earlyExitStatic, earlyExitSkipped);
      expect(skipped.b).toEqual({ 0: [1, 0] });
      expect(skipped.branchMap).toEqual(taken.branchMap);
    });

    it("keeps canonical branch hits independent of unrelated transitions", () => {
      const fileCoverage = dataFor(earlyExitStatic, earlyExitNoisyArcs);

      expect(fileCoverage.b).toEqual({ 0: [0, 1] });
      expect(Object.keys(fileCoverage.branchMap)).toEqual(["0"]);
      expect(Object.keys(fileCoverage.b)).toEqual(["0"]);
      expect(Object.keys(fileCoverage.statementMap)).toEqual(["0", "1", "2"]);
    });

    it("ingests fresh branch counter arrays", () => {
      const fileCoverage = dataFor(earlyExitStatic, {
        ...earlyExitTaken,
        b: { 0: [...earlyExitTaken.b[0]] },
      });

      expect(fileCoverage.b).toEqual({ 0: [0, 1] });
    });

    it("reports the full structure with zero counters for a call that reported nothing", () => {
      const fileCoverage = dataFor(twoPathStatic);

      expect(Object.keys(fileCoverage.statementMap)).toEqual([
        "0",
        "1",
        "2",
        "3",
      ]);
      expect(fileCoverage.statementMap[1]).toEqual(wholeLine(2));
      expect(Object.keys(fileCoverage.fnMap)).toEqual(["0"]);
      expect(fileCoverage.branchMap[0].locations).toEqual([
        wholeLine(3),
        wholeLine(4),
      ]);
      expect(fileCoverage.s).toEqual({ 0: 0, 1: 0, 2: 0, 3: 0 });
      expect(fileCoverage.f).toEqual({ 0: 0 });
      expect(fileCoverage.b).toEqual({ 0: [0, 0] });
    });

    it("reports a branch with fewer than two exits without corrupting the summary", () => {
      const fileCoverage = dataFor(degenerateBranchStatic, degenerateBranchRun);

      expect(fileCoverage.b).toEqual({ 0: [1], 1: [] });
      expect(fileCoverage.branchMap[0].locations).toEqual([wholeLine(3)]);
      expect(fileCoverage.branchMap[1].locations).toEqual([]);

      const summary = coverageSummary({ [pyFileName]: fileCoverage });
      expect(summary.branches.total).toEqual(1);
      expect(summary.branches.covered).toEqual(1);
      expect(summary.branches.pct).toEqual(100);
    });

    it("preserves empty static maps", () => {
      const fileCoverage = dataFor(emptyStatic);

      expect(fileCoverage).toEqual({
        path: pyFileName,
        statementMap: {},
        fnMap: {},
        branchMap: {},
        s: {},
        f: {},
        b: {},
      });
      expect(
        coverageSummary({ [pyFileName]: fileCoverage }).statements
      ).toEqual({ total: 0, covered: 0, pct: 100 });
    });

    it("marks exactly the statement slots reported by the call", () => {
      const zero = dataFor(threePathStatic, threePathZero);
      expect(zero.s).toEqual({
        0: 0,
        1: 1,
        2: 0,
        3: 1,
        4: 1,
        5: 0,
      });
      expect(zero.statementMap[4]).toEqual(wholeLine(5));

      const stray = dataFor(threePathStatic, {
        ...threePathZero,
        s: { ...threePathZero.s, 99: 1 },
      });
      expect(stray.s).toEqual(zero.s);
      expect(Object.keys(stray.statementMap)).toEqual([
        "0",
        "1",
        "2",
        "3",
        "4",
        "5",
      ]);
    });

    it("credits a function only for its own lines", () => {
      const outerOnly = dataFor(nestedStatic, nestedOuterOnly);
      expect(outerOnly.f).toEqual({
        0: 1,
        1: 0,
        2: 0,
      });
      expect(
        Object.values(outerOnly.fnMap).map((fn) => [fn.name, fn.line])
      ).toEqual([
        ["outer", 1],
        ["outer.inner", 2],
        ["documented", 6],
      ]);

      const importOnly = dataFor(nestedStatic, nestedImportOnly);
      expect(importOnly.s).toEqual({ 0: 1, 1: 0, 2: 0, 3: 0, 4: 1 });
      expect(importOnly.f).toEqual({ 0: 0, 1: 0, 2: 0 });
    });
  });

  // ------------------------------------------------------------------
  // Location Synthesis & Arc Mapping
  // ------------------------------------------------------------------
  describe("location synthesis and arc mapping", () => {
    it("measure synthesizes whole-line locations from the runner's report", () => {
      const fileCoverage = coverageOfCall(twoPathStatic, twoPathNegative);

      expect(Object.keys(fileCoverage.statementMap)).toEqual([
        "0",
        "1",
        "2",
        "3",
      ]);
      expect(fileCoverage.statementMap[0]).toEqual(wholeLine(1));
      expect(fileCoverage.statementMap[1]).toEqual(wholeLine(2));
      expect(fileCoverage.statementMap[2]).toEqual(wholeLine(3));
      expect(fileCoverage.statementMap[3]).toEqual(wholeLine(4));

      expect(fileCoverage.fnMap).toEqual({
        0: {
          name: "abs_value",
          decl: wholeLine(1),
          loc: {
            start: { line: 2, column: 0 },
            end: { line: 4, column: endOfLine },
          },
          line: 1,
        },
      });

      expect(Object.keys(fileCoverage.branchMap)).toEqual(["0"]);
      expect(fileCoverage.branchMap[0].type).toEqual("branch");
      expect(fileCoverage.branchMap[0].line).toEqual(2);
      expect(fileCoverage.branchMap[0].loc).toEqual(wholeLine(2));
      expect(fileCoverage.branchMap[0].locations).toEqual([
        wholeLine(3),
        wholeLine(4),
      ]);
    });

    it("measure reports no branch entries when the runner reports no branches", () => {
      const fileCoverage = coverageOfCall(linearStatic, linearRun);

      expect(Object.keys(fileCoverage.statementMap)).toEqual(["0", "1", "2"]);
      expect(fileCoverage.s).toEqual({ 0: 0, 1: 1, 2: 1 });
      expect(fileCoverage.f).toEqual({ 0: 1 });
      expect(fileCoverage.branchMap).toEqual({});
      expect(fileCoverage.b).toEqual({});
    });

    it("measure reports every function the runner knows about, called or not", () => {
      const fileCoverage = coverageOfCall(
        multiFunctionStatic,
        multiFunctionRun
      );

      expect(Object.keys(fileCoverage.fnMap)).toEqual(["0", "1", "2"]);
      expect(
        Object.values(fileCoverage.fnMap).map((fn) => [fn.name, fn.line])
      ).toEqual([
        ["abs_value", 1],
        ["helper", 4],
        ["never_called", 7],
      ]);
      expect(fileCoverage.fnMap[1].decl).toEqual(wholeLine(4));
      expect(fileCoverage.f).toEqual({ 0: 1, 1: 1, 2: 0 });
      expect(fileCoverage.s).toEqual({ 0: 0, 1: 1, 2: 0, 3: 1, 4: 0, 5: 0 });
    });

    it("maps taken branch arcs to exact branch arm indices without arm inversion", () => {
      const measure = new TestPythonCoverageMeasure(threePathStatic);

      const mNeg = runTest(measure, threePathNegative, inputAt(0))
        .coverageMeasure.current[pyFileName];
      expect(mNeg.b[0]).toEqual([1, 0]);
      expect(mNeg.b[1]).toBeUndefined();

      const mZero = runTest(measure, threePathZero, inputAt(1)).coverageMeasure
        .current[pyFileName];
      expect(mZero.b[0]).toEqual([0, 1]);
      expect(mZero.b[1]).toEqual([1, 0]);

      const mPos = runTest(measure, threePathPositive, inputAt(2))
        .coverageMeasure.current[pyFileName];
      expect(mPos.b[0]).toEqual([0, 1]);
      expect(mPos.b[1]).toEqual([0, 1]);
    });
  });

  // ------------------------------------------------------------------
  // Dynamic Coverage Without Static Scope
  // ------------------------------------------------------------------
  describe("dynamic coverage without static scope", () => {
    const dynFileA = "/tmp/dynamic_a.py";
    const dynFileB = "/tmp/dynamic_b.py";

    const staticCoverage = (
      file: string,
      lines: number[]
    ): CoverageHitsMap[string] => {
      const statementMap: CoverageHitsMap[string]["statementMap"] = {};
      const s: CoverageHitsMap[string]["s"] = {};
      for (let index = 0; index < lines.length; index++) {
        statementMap[index] = wholeLine(lines[index]);
        s[index] = 0;
      }
      return {
        path: file,
        statementMap,
        fnMap: {},
        branchMap: {},
        s,
        f: {},
        b: {},
      };
    };

    class DynamicCoverageMeasure extends CoverageMeasure {
      private readonly _coverage: CoverageHitsMap = {};

      public constructor(initialFiles: string[] = []) {
        super();
        this._requireRunner = true;
        for (const file of initialFiles) {
          this._coverage[file] = staticCoverage(file, [10, 20, 30]);
        }
        this._runners = [new StubPythonRunner(this._coverage)];
        this.onRunStart(this._runners);
      } // fn: constructor

      public registerStaticFile(file: string, lines: number[]): void {
        const staticInfo = staticCoverage(file, lines);
        this._coverage[file] = staticInfo;
        this._registerIstanbulStaticCoverage({ [file]: staticInfo });
      } // fn: registerStaticFile

      public record(runs: CoverageHits): void {
        this.onBeforeNextTestExecution();
        this.recordHits(runs);
      } // fn: record
    } // class: DynamicCoverageMeasure

    it("dynamically registers statements and computes positive delta when static coverage is empty", () => {
      const measure = new DynamicCoverageMeasure([dynFileA]);

      measure.record({ [dynFileA]: { s: { 0: 1, 1: 1 }, f: {}, b: {} } });
      const m1 = measure.measure(inputAt(0), anyResult);

      expect(m1.coverageMeasure.globalDelta).toEqual(2);
      expect(m1.coverageMeasure.accumDelta).toEqual(0);
      const fcA = m1.coverageMeasure.current[dynFileA];
      expect(
        Object.keys(measure.getCoverageMap()[dynFileA].statementMap).length
      ).toEqual(3);
      expect(fcA.s).toEqual({ 0: 1, 1: 1 });

      measure.record({ [dynFileA]: { s: { 0: 1, 1: 1 }, f: {}, b: {} } });
      const m2 = measure.measure(inputAt(1), anyResult);
      expect(m2.coverageMeasure.globalDelta).toEqual(0);

      measure.record({ [dynFileA]: { s: { 0: 1, 2: 1 }, f: {}, b: {} } });
      const m3 = measure.measure(inputAt(2), anyResult);
      expect(m3.coverageMeasure.globalDelta).toEqual(1);
    });

    it("dynamically discovers and measures a new file appearing mid-run", () => {
      const measure = new DynamicCoverageMeasure([dynFileA]);

      measure.record({ [dynFileA]: { s: { 0: 1, 1: 1 }, f: {}, b: {} } });
      const m1 = measure.measure(inputAt(0), anyResult);
      expect(m1.coverageMeasure.globalDelta).toEqual(2);
      expect(Object.keys(m1.coverageMeasure.current)).toEqual([dynFileA]);

      measure.registerStaticFile(dynFileB, [100, 101, 102]);
      measure.record({
        [dynFileA]: { s: { 0: 1, 1: 1 }, f: {}, b: {} },
        [dynFileB]: { s: { 0: 1, 1: 1, 2: 1 }, f: {}, b: {} },
      });
      const m2 = measure.measure(inputAt(1), anyResult);
      expect(m2.coverageMeasure.globalDelta).toEqual(3);
      expect(Object.keys(m2.coverageMeasure.current).sort()).toEqual(
        [dynFileA, dynFileB].sort()
      );
      const fcB = m2.coverageMeasure.current[dynFileB];
      expect(
        Object.keys(measure.getCoverageMap()[dynFileB].statementMap).length
      ).toEqual(3);
      expect(fcB.s).toEqual({ 0: 1, 1: 1, 2: 1 });
    });

    it("synthesizes accurate final statistics for registered dynamic slots", async () => {
      const measure = new DynamicCoverageMeasure();
      measure.registerStaticFile(dynFileA, [5, 6, 7]);
      measure.record({
        [dynFileA]: { s: { 0: 1, 1: 1, 2: 1 }, f: {}, b: {} },
      });
      measure.measure(inputAt(0), anyResult);

      const stats = await statsOf(measure);
      expect(stats.files.length).toEqual(1);
      const fileStats = stats.files[0];
      expect(fileStats.path).toEqual(normalizePathForKey(dynFileA));
      expect(fileStats.counters.statementsCovered).toEqual(3);
      expect(fileStats.counters.statementsTotal).toEqual(3);
    });
  });

  // ------------------------------------------------------------------
  // Python Statistics in onRunEnd
  // ------------------------------------------------------------------
  describe("Python statistics reporting", () => {
    it("static coverage: reports total static statements, functions, and branches before and after test executions", async () => {
      const measure = new TestPythonCoverageMeasure(multiFunctionStatic);

      let stats = await statsOf(measure);
      expect(stats.counters.functionsTotal).toEqual(3);
      expect(stats.counters.statementsTotal).toEqual(6);
      expect(stats.counters.functionsCovered).toEqual(0);
      expect(stats.counters.statementsCovered).toEqual(0);

      runTest(measure, multiFunctionRun, inputAt(0));

      stats = await statsOf(measure);
      expect(stats.counters.functionsTotal).toEqual(3);
      expect(stats.counters.statementsTotal).toEqual(6);
      expect(stats.counters.functionsCovered).toEqual(2);
      expect(stats.counters.statementsCovered).toEqual(2);
    });

    it("the stats report whole-line Python locations from the runner's report", async () => {
      const measure = new TestPythonCoverageMeasure(twoPathStatic);
      runTest(measure, twoPathNegative, inputAt(0));

      const stats = await statsOf(measure);
      expect(stats.files.length).toEqual(1);
      const file = stats.files[0];

      expect(file.path).toEqual(normalizePathForKey(pyFileName));
      expect(file.fileMap.statementMap).toEqual({
        0: wholeLine(1),
        1: wholeLine(2),
        2: wholeLine(3),
        3: wholeLine(4),
      });
      expect(file.fileMap.fnMap).toEqual({
        0: {
          name: "abs_value",
          decl: wholeLine(1),
          loc: {
            start: { line: 2, column: 0 },
            end: { line: 4, column: endOfLine },
          },
          line: 1,
        },
      });
      expect(file.fileMap.s).toEqual({ 0: 0, 1: 1, 2: 1, 3: 0 });
      expect(file.fileMap.f).toEqual({ 0: 1 });
      expect(file.fileMap.b).toEqual({ 0: [1, 0] });
    });

    it("the stats report exact counters for a run that left code uncovered", async () => {
      const measure = new TestPythonCoverageMeasure(multiFunctionStatic);
      runTest(measure, multiFunctionRun, inputAt(0));

      const stats = await statsOf(measure);
      expect(stats.files.length).toEqual(1);
      const file = stats.files[0];

      expect(file.path).toEqual(normalizePathForKey(pyFileName));
      expect(file.counters).toEqual({
        functionsTotal: 3,
        functionsCovered: 2,
        statementsTotal: 6,
        statementsCovered: 2,
        branchesTotal: 0,
        branchesCovered: 0,
      });

      expect(file.fileMap.f).toEqual({ 0: 1, 1: 1 });
      expect(
        Object.values(file.fileMap.fnMap).map((fn) => [fn.name, fn.line])
      ).toEqual([
        ["abs_value", 1],
        ["helper", 4],
        ["never_called", 7],
      ]);
      expect(file.fileMap.s).toEqual({ 0: 0, 1: 1, 2: 0, 3: 1, 4: 0, 5: 0 });
      expect(file.fileMap.b).toEqual({});
      expect(file.fileMap.branchMap).toEqual({});
    });
  });
});
