import {
  CoverageMap,
  CoverageMapData,
  createCoverageMap,
  createFileCoverage,
  FileCoverageData,
} from "istanbul-lib-coverage";
import { createInstrumenter } from "istanbul-lib-instrument";
import { createSourceMapStore, MapStore } from "istanbul-lib-source-maps";
import { RawSourceMap } from "source-map";
import * as fs from "node:fs";
import * as path from "node:path";
import { isRecord } from "../../Util";
import {
  FuzzEnv,
  FuzzTestResult,
  FuzzTestResults,
  InputAndSource,
  VmGlobals,
} from "../Types";
import { normalizePathForKey } from "../Util";
import { AbstractRunner } from "../runners/AbstractRunner";
import { CoverageHits, CoverageHitsMap } from "../runners/Types";
import { AbstractMeasure, BaseMeasurement } from "./AbstractMeasure";

/**
 * Unified, high-performance code coverage measure for NaNofuzz.
 * Tracks statement, function, and branch exit coverage across TypeScript
 * and Python programs using pre-indexed flat array slots for zero-allocation
 * hot-loop delta evaluation and on-demand coverage map synthesis.
 */
export class CoverageMeasure extends AbstractMeasure {
  protected _runners: AbstractRunner[] = [];
  protected _globalCoverageMap = createCoverageMap({});
  protected _coverageData?: CoverageMapData = undefined;
  protected _history = new Map<number, CoverageMeasurementNode>();
  protected _lastNode: CoverageMeasurementNode | undefined = undefined;
  protected _sourceMapStore: MapStore = createSourceMapStore();
  protected _hasSourceMaps = false;
  protected _requireRunner = false;

  // Flat Schema and Slot Mapping State
  protected _files = new Map<string, FileSchemaEntry>();
  protected _slots: CoverageSlot[] = [];
  protected _globalHitCounts = new Uint32Array(8192);
  protected _currentTestHitSlots: number[] = [];
  protected _branchesTotal = 0;
  protected _branchesCovered = 0;
  protected _coverageMap?: CoverageHitsMap;

  /**
   * Returns the measure's persistent options identifier.
   */
  public override get name(): string {
    return "CoverageMeasure";
  } // property: get name

  /**
   * Lifecycle hook called at the start of a fuzz test campaign.
   * Initializes runner bindings, schema, and reset counters.
   *
   * @param runners array of runner instances
   * @param env optional fuzzer environment
   */
  public override onRunStart(
    runners: AbstractRunner[] | AbstractRunner,
    env?: FuzzEnv
  ): void {
    super.onRunStart(runners, env);
    this._globalCoverageMap = createCoverageMap({});
    this._history.clear();
    this._lastNode = undefined;
    this._files.clear();
    this._slots = [];
    this._globalHitCounts = new Uint32Array(8192);
    this._currentTestHitSlots = [];
    this._branchesTotal = 0;
    this._branchesCovered = 0;
    this._coverageMap = undefined;

    const runnerList = Array.isArray(runners) ? runners : [runners];
    this._runners = runnerList;

    runnerList.forEach((r) => {
      const initialCov = r.coverageInfo;
      if (initialCov) {
        if (isCoverageMapData(initialCov)) {
          this._registerIstanbulStaticCoverage(initialCov, true);
        }
      }
    });
  } // fn: onRunStart

  /**
   * Instruments source code prior to load to capture code coverage.
   *
   * @param jsSrc input javascript source code
   * @param jsFileName javascript source filename
   * @returns instrumented code
   */
  public override onAfterCompile(jsSrc: string, jsFileName: string): string {
    if (jsSrc.includes("__coverage__") || jsSrc.includes("cov_")) {
      return jsSrc;
    }

    const mapPath = jsFileName + ".map";
    let sourceMap: RawSourceMap | undefined;

    if (fs.existsSync(mapPath)) {
      sourceMap = JSON.parse(fs.readFileSync(mapPath, "utf8"));
      if (sourceMap && Array.isArray(sourceMap.sources)) {
        const cleanDir = path.dirname(
          jsFileName.replace(/([/\\])inst-[^/\\]+\1/, "$1")
        );
        sourceMap.sources = sourceMap.sources.map((s) =>
          path.isAbsolute(s) ? s : path.resolve(cleanDir, s)
        );
      }
    }

    const instrumenter = createInstrumenter({
      produceSourceMap: true,
      coverageGlobalScope: "global",
    });

    const instrumented = instrumenter.instrumentSync(
      jsSrc,
      jsFileName,
      sourceMap
    );

    const combinedSourceMap = instrumenter.lastSourceMap();
    this._sourceMapStore.registerMap(jsFileName, combinedSourceMap);
    const normJsFileName = normalizePathForKey(jsFileName);
    if (normJsFileName !== jsFileName) {
      this._sourceMapStore.registerMap(normJsFileName, combinedSourceMap);
    }
    this._hasSourceMaps = true;

    fs.writeFileSync(
      jsFileName + ".map",
      JSON.stringify(combinedSourceMap),
      "utf8"
    );

    return instrumented;
  } // fn: onAfterCompile

  /**
   * Connects in-process global coverage data after module load.
   *
   * @param context global environment context
   */
  public override onAfterLoad(context: VmGlobals): void {
    if (
      typeof context.global === "object" &&
      context.global &&
      "__coverage__" in context.global &&
      isCoverageMapData(context.global.__coverage__)
    ) {
      this._coverageData = context.global.__coverage__;
      this._registerIstanbulStaticCoverage(this._coverageData);
    } else {
      throw new Error(
        "global.__coverage__ does not contain a valid CoverageMapData object"
      );
    }
  } // fn: onAfterLoad

  /**
   * Resets active per-test coverage hits before executing the next candidate.
   */
  public override onBeforeNextTestExecution(): void {
    this._currentTestHitSlots = [];
    if (this._coverageData && isCoverageMapData(this._coverageData)) {
      for (const fileKey of Object.keys(this._coverageData)) {
        const fc = this._coverageData[fileKey];
        if (fc.s) {
          for (const k of Object.keys(fc.s)) fc.s[k] = 0;
        }
        if (fc.f) {
          for (const k of Object.keys(fc.f)) fc.f[k] = 0;
        }
        if (fc.b) {
          for (const k of Object.keys(fc.b)) {
            const arr = fc.b[k];
            if (Array.isArray(arr)) {
              for (let i = 0; i < arr.length; i++) arr[i] = 0;
            }
          }
        }
      }
    }
  } // fn: onBeforeNextTestExecution

  /**
   * Ingests coverage execution hits produced by runner workers.
   *
   * @param coverageData raw runner coverage payload
   */
  public recordHits(coverageData: unknown): void {
    if (!isCoverageHits(coverageData)) {
      throw new TypeError(
        "Coverage data must be a record of statement, function, and branch hits"
      );
    }
    this._ingestIstanbulCoverage(coverageData);
  } // fn: recordHits

  /**
   * Computes code coverage progress for the most recent test execution.
   *
   * @param input test candidate input and metadata
   * @param result fuzz test result
   * @param telemetry optional runner telemetry bag
   * @returns coverage measurement with lazy coverage maps
   */
  public override measure(
    input: InputAndSource,
    result: FuzzTestResult,
    telemetry?: { coverageHits?: CoverageHits[] }
  ): CoverageMeasurement {
    const measure = super.measure(input, result);

    if (this._requireRunner && this._runners.length === 0) {
      throw new Error("Coverage measure not connected to runner");
    }

    if (telemetry?.coverageHits) {
      for (const hits of telemetry.coverageHits) {
        this.recordHits(hits);
      }
    } else if (
      this._currentTestHitSlots.length === 0 &&
      this._coverageData &&
      isCoverageMapData(this._coverageData)
    ) {
      this._ingestIstanbulCoverage(this._coverageData);
    }

    // Deduplicate hit slot indices for this test
    const hitSlots =
      this._currentTestHitSlots.length <= 16
        ? this._dedupeSmall(this._currentTestHitSlots)
        : Array.from(new Set(this._currentTestHitSlots));
    this._currentTestHitSlots = [];

    // Calculate globalDelta & update run-wide cumulative hit counts
    let globalDelta = 0;
    for (let i = 0; i < hitSlots.length; i++) {
      const slot = hitSlots[i];
      if (this._globalHitCounts[slot] === 0) {
        globalDelta++;
        if (this._slots[slot]?.type === "b") {
          this._branchesCovered++;
        }
      }
      this._globalHitCounts[slot]++;
    }

    // Lineage resolution for mutation accumDelta
    const pred =
      "tick" in input.source && input.source.tick !== undefined
        ? this._history.get(input.source.tick)
        : undefined;
    if (pred) {
      pred.refCount++;
    }

    let rootNode: CoverageMeasurementNode | undefined = pred;
    while (rootNode && rootNode.pred) {
      rootNode = rootNode.pred;
    }

    let accumDelta = 0;
    if (rootNode) {
      let lineage = rootNode.lineageHitCounts;
      if (!lineage) {
        lineage = new Uint32Array(Math.max(this._slots.length, 4096));
        rootNode.lineageHitCounts = lineage;
      } else if (lineage.length < this._slots.length) {
        const grown = new Uint32Array(Math.max(this._slots.length * 2, 4096));
        grown.set(lineage);
        lineage = grown;
        rootNode.lineageHitCounts = lineage;
      }

      for (let i = 0; i < hitSlots.length; i++) {
        const slot = hitSlots[i];
        if (lineage[slot] === 0) {
          accumDelta++;
        }
        lineage[slot]++;
      }
    }

    let nodeLineage: Uint32Array | undefined;
    if (!pred) {
      nodeLineage = new Uint32Array(Math.max(this._slots.length, 4096));
      for (let i = 0; i < hitSlots.length; i++) {
        nodeLineage[hitSlots[i]]++;
      }
    }

    // Construct measurement with lazy on-demand hit synthesis
    let cachedCurrent: CoverageHits | undefined;
    let cachedAccum: CoverageHitsMap | undefined;
    const synthesizeCurrent = (): CoverageHits =>
      this._synthesizeHitsFromSlots(hitSlots);
    const synthesizeAccum = (): CoverageHitsMap => {
      const activeLineage = rootNode ? rootNode.lineageHitCounts : nodeLineage;
      return this._synthesizeMapFromLineage(activeLineage, hitSlots);
    };

    const meas: CoverageMeasurement = {
      ...measure,
      name: this.name,
      coverageMeasure: {
        globalDelta,
        accumDelta,
        get current(): CoverageHits {
          if (!cachedCurrent) {
            cachedCurrent = synthesizeCurrent();
          }
          return cachedCurrent;
        },
        get accum(): CoverageHitsMap {
          if (!cachedAccum) {
            cachedAccum = synthesizeAccum();
          }
          return cachedAccum;
        },
      },
    };

    // Update history graph & prune dead-end mutation leaves
    const node: CoverageMeasurementNode = {
      input,
      pred,
      meas,
      hitSlots,
      refCount: 0,
      lineageHitCounts: !pred ? nodeLineage : undefined,
    };

    if (this._lastNode) {
      if (
        this._lastNode.refCount === 0 &&
        this._lastNode.meas.coverageMeasure.globalDelta === 0 &&
        this._lastNode.meas.coverageMeasure.accumDelta === 0
      ) {
        if (this._lastNode.pred) {
          this._lastNode.pred.refCount--;
        }
        this._history.delete(this._lastNode.input.tick);
      }
    }

    this._history.set(input.tick, node);
    this._lastNode = node;

    return meas;
  } // fn: measure

  /**
   * Calculates progress score from global and lineage coverage deltas.
   *
   * @param a coverage measurement
   * @returns progress score
   */
  public override delta(a: CoverageMeasurement): number {
    return Math.max(
      0,
      a.coverageMeasure.globalDelta * 100 + a.coverageMeasure.accumDelta
    );
  } // fn: delta

  /**
   * Checks if coverage data exists for a given input tick.
   *
   * @param tick test input tick
   * @returns true if recorded in history, false otherwise
   */
  public hasCoverage(tick: number): boolean {
    return this._history.has(tick);
  } // fn: hasCoverage

  /**
   * Retrieves recorded coverage measurement for a given input tick.
   *
   * @param tick test input tick
   * @returns coverage measurement
   */
  public getCoverage(tick: number): CoverageMeasurement {
    const node = this._history.get(tick);
    if (node) {
      return node.meas;
    }
    throw new Error(`No coverage data for "${tick}"`);
  } // fn: getCoverage

  /**
   * Returns current branch coverage summary in O(1) time without building full CoverageMap.
   *
   * @returns number of branches covered and total branches
   */
  public getBranchCoverageSummary(): {
    branchesCovered: number;
    branchesTotal: number;
  } {
    return {
      branchesCovered: this._branchesCovered,
      branchesTotal: this._branchesTotal,
    };
  } // fn: getBranchCoverageSummary

  /**
   * Retrieves the deduplicated slot IDs reached by one test.
   *
   * @param tick test input tick
   * @returns immutable view of the measurement's hit slots
   */
  public getCoverageHitSlots(tick: number): readonly number[] {
    const node = this._history.get(tick);
    if (node) {
      return node.hitSlots;
    }
    throw new Error(`No coverage data for "${tick}"`);
  } // fn: getCoverageHitSlots

  /**
   * Retrieves the cached static Istanbul layout for registered files.
   *
   * @returns static file and source-location metadata with zeroed counters
   */
  public getCoverageMap(): CoverageHitsMap {
    if (!this._coverageMap) {
      this._coverageMap = this._snapshotZero();
    }
    return this._coverageMap;
  } // fn: getCoverageMap

  /**
   * Builds run-wide coverage statistics from registered slots and hit counts.
   * Applies available source maps before producing per-file and aggregate
   * counters.
   *
   * @returns final-style coverage statistics for the current run state
   */
  public async getCoverageStats(): Promise<CodeCoverageMeasureStats> {
    if (this._files.size === 0) {
      return {
        counters: {
          functionsTotal: 0,
          functionsCovered: 0,
          statementsTotal: 0,
          statementsCovered: 0,
          branchesTotal: 0,
          branchesCovered: 0,
        },
        files: [],
      };
    }

    // Build cumulative CoverageMap from _globalHitCounts
    const fullCoverageMapData: CoverageMapData = {};
    for (const fileEntry of this._files.values()) {
      const fileData: FileCoverageData = {
        ...fileEntry.template,
        path: fileEntry.path,
        statementMap: fileEntry.template.statementMap,
        fnMap: fileEntry.template.fnMap,
        branchMap: fileEntry.template.branchMap,
        s: {},
        f: {},
        b: {},
      };

      for (const k of Object.keys(fileEntry.template.statementMap)) {
        const slot = fileEntry.stmtSlots.get(k);
        fileData.s[k] = slot !== undefined ? this._globalHitCounts[slot] : 0;
      }
      for (const k of Object.keys(fileEntry.template.fnMap)) {
        const slot = fileEntry.fnSlots.get(k);
        fileData.f[k] = slot !== undefined ? this._globalHitCounts[slot] : 0;
      }
      for (const k of Object.keys(fileEntry.template.branchMap)) {
        const len = fileEntry.template.branchMap[k].locations.length;
        const arms: number[] = [];
        for (let j = 0; j < len; j++) {
          const slot = fileEntry.branchSlots.get(`${k}.${j}`);
          arms.push(slot !== undefined ? this._globalHitCounts[slot] : 0);
        }
        fileData.b[k] = arms;
      }

      fullCoverageMapData[fileEntry.path] = fileData;
    }

    const rawGlobalMap = createCoverageMap(fullCoverageMapData);

    // If TypeScript source maps are present on disk or registered, transform back to original TS source
    for (const fileKey of rawGlobalMap.files()) {
      const normKey = normalizePathForKey(fileKey);
      const mapPaths = Array.from(
        new Set([fileKey + ".map", normKey + ".map"])
      );
      const mapPath = mapPaths.find((p) => fs.existsSync(p));
      if (mapPath) {
        const mapData = JSON.parse(fs.readFileSync(mapPath, "utf8"));
        if (mapData && Array.isArray(mapData.sources)) {
          const cleanDir = path.dirname(
            fileKey.replace(/([/\\])inst-[^/\\]+\1/, "$1")
          );
          mapData.sources = mapData.sources.map((s: string) =>
            path.isAbsolute(s) ? s : path.resolve(cleanDir, s)
          );
        }
        this._sourceMapStore.registerMap(fileKey, mapData);
        if (normKey !== fileKey) {
          this._sourceMapStore.registerMap(normKey, mapData);
        }
      }
    }
    const finalMap = await this._sourceMapStore.transformCoverage(rawGlobalMap);

    // Format per-file stats and summary totals
    const coverageSummary = finalMap.getCoverageSummary();
    const files: CodeCoverageFileStats[] = finalMap.files().map((filePath) => {
      const fileCov = finalMap.fileCoverageFor(filePath);
      const fileSummary = fileCov.toSummary();
      const raw = fileCov.data;
      const data: FileCoverageData =
        typeof raw === "object" &&
        raw !== null &&
        "data" in raw &&
        isFileCoverageData(raw.data)
          ? raw.data
          : isFileCoverageData(raw)
            ? raw
            : createFileCoverage(filePath).data;

      // Shallow copy the maps so deleting unhit entries doesn't mutate shared template,
      // while all Range objects ({start, end, line, col}) are preserved BY REFERENCE without structuredClone!
      const fileMap: CoverageHitsMap[string] = {
        path: filePath,
        statementMap: Object.assign({}, data.statementMap),
        fnMap: Object.assign({}, data.fnMap),
        branchMap: Object.assign({}, data.branchMap),
        s: Object.assign({}, data.s),
        f: Object.assign({}, data.f),
        b: Object.assign({}, data.b),
      };

      // Omit functions and branches with no hits
      for (const k of Object.keys(fileMap.f)) {
        if (fileMap.f[k] === 0) delete fileMap.f[k];
      }
      for (const k of Object.keys(fileMap.b)) {
        if (Math.max(...fileMap.b[k]) === 0) delete fileMap.b[k];
      }
      for (const k of Object.keys(fileMap.statementMap)) {
        if (!(k in fileMap.s)) delete fileMap.statementMap[k];
      }
      for (const k of Object.keys(fileMap.branchMap)) {
        if (!(k in fileMap.b)) delete fileMap.branchMap[k];
      }

      return {
        path: normalizePathForKey(filePath),
        counters: {
          functionsTotal: fileSummary.functions.total,
          functionsCovered: fileSummary.functions.covered,
          statementsTotal: fileSummary.statements.total,
          statementsCovered: fileSummary.statements.covered,
          branchesTotal: fileSummary.branches.total,
          branchesCovered: fileSummary.branches.covered,
        },
        fileMap,
      };
    });

    return {
      counters: {
        functionsTotal: coverageSummary.functions.total,
        functionsCovered: coverageSummary.functions.covered,
        statementsTotal: coverageSummary.statements.total,
        statementsCovered: coverageSummary.statements.covered,
        branchesTotal: coverageSummary.branches.total,
        branchesCovered: coverageSummary.branches.covered,
      },
      files,
    };
  } // fn: getCoverageStats

  /**
   * Returns uncovered and partially covered line numbers grouped by normalized file path.
   */
  public async getUncoveredLines(): Promise<UncoveredCoverageInfo> {
    const stats = await this.getCoverageStats();
    return extractUncoveredLines(stats);
  } // fn: getUncoveredLines

  /**
   * Fills in final run-wide coverage statistics at campaign completion.
   *
   * @param results finalized test results collection
   */
  public override onRunEnd(results: FuzzTestResults): void {
    results.stats.measures.CodeCoverageMeasure =
      async (): Promise<CodeCoverageMeasureStats> => {
        return this.getCoverageStats();
      };
  } // fn: onRunEnd

  // ---------------------------------------------------------------------------
  // Static Compatibility & Helper Utilities
  // ---------------------------------------------------------------------------

  /**
   * Creates an independent snapshot of a file coverage record.
   *
   * @param data source coverage record
   * @returns copied maps and counters, including independent branch arrays
   */
  protected static _fileSnapshot(
    data: CoverageHitsMap[string]
  ): CoverageHitsMap[string] {
    const fileData = createFileCoverage(data).data;
    const b: FileCoverageData["b"] = {};
    for (const bKey of Object.keys(fileData.b)) {
      b[bKey] = [...fileData.b[bKey]];
    }
    return { ...fileData, s: { ...fileData.s }, f: { ...fileData.f }, b };
  } // fn: _fileSnapshot

  /**
   * Merges positive hit counters from another map into an accumulated map.
   *
   * @param accum destination coverage map, updated in place
   * @param new_cov source coverage map
   * @param activeFiles optional subset of source paths to merge
   * @returns number of previously uncovered slots added to the destination
   */
  public static merge(
    accum: CoverageHitsMap,
    new_cov: CoverageHitsMap,
    activeFiles?: Set<string> | string[]
  ): number {
    const other = new_cov;
    let delta = 0;

    const normPathsHolder: { map: Map<string, string> | null } = { map: null };
    const getExistingNormPaths = (): Map<string, string> => {
      if (normPathsHolder.map === null) {
        const map = new Map<string, string>();
        for (const file of Object.keys(accum)) {
          map.set(normalizePathForKey(file), file);
        }
        normPathsHolder.map = map;
      }
      return normPathsHolder.map;
    };

    const filesToMerge = activeFiles
      ? Array.from(activeFiles)
      : Object.keys(other);
    const availableFiles = Object.keys(other);

    for (const filePath of filesToMerge) {
      if (!availableFiles.includes(filePath)) continue;
      const fc = other[filePath];

      let existingPath: string | undefined;
      if (accum[fc.path]) {
        existingPath = fc.path;
      } else if (accum[filePath]) {
        existingPath = filePath;
      } else {
        const normPath = normalizePathForKey(fc.path);
        existingPath = getExistingNormPaths().get(normPath);
      }

      if (existingPath) {
        const targetFc = accum[existingPath];
        if (fc.s && targetFc.s) {
          for (const k of Object.keys(fc.s)) {
            const val = fc.s[k];
            if (val > 0) {
              if (!targetFc.s[k]) {
                targetFc.s[k] = val;
                delta++;
              } else {
                targetFc.s[k] += val;
              }
            }
          }
        }
        if (fc.f && targetFc.f) {
          for (const k of Object.keys(fc.f)) {
            const val = fc.f[k];
            if (val > 0) {
              if (!targetFc.f[k]) {
                targetFc.f[k] = val;
                delta++;
              } else {
                targetFc.f[k] += val;
              }
            }
          }
        }
        if (fc.b && targetFc.b) {
          for (const k of Object.keys(fc.b)) {
            const srcArr = fc.b[k];
            const targetArr = targetFc.b[k];
            if (srcArr && targetArr) {
              for (let j = 0; j < srcArr.length; j++) {
                const val = srcArr[j];
                if (val > 0) {
                  if (!targetArr[j]) {
                    targetArr[j] = val;
                    delta++;
                  } else {
                    targetArr[j] += val;
                  }
                }
              }
            }
          }
        }
      } else {
        const snapshot = CoverageMeasure._fileSnapshot(fc);
        accum[snapshot.path] = snapshot;
        if (normPathsHolder.map !== null) {
          const normPath = normalizePathForKey(fc.path);
          normPathsHolder.map.set(normPath, fc.path);
        }

        if (fc.s) {
          for (const k of Object.keys(fc.s)) {
            if (fc.s[k] > 0) delta++;
          }
        }
        if (fc.f) {
          for (const k of Object.keys(fc.f)) {
            if (fc.f[k] > 0) delta++;
          }
        }
        if (fc.b) {
          for (const k of Object.keys(fc.b)) {
            if (fc.b[k]) {
              for (let j = 0; j < fc.b[k].length; j++) {
                if (fc.b[k][j] > 0) delta++;
              }
            }
          }
        }
      }
    }

    return delta;
  } // fn: merge

  // ---------------------------------------------------------------------------
  // Internal Schema & Synthesis Helpers
  // ---------------------------------------------------------------------------

  /**
   * Allocates a stable slot for a statement, function, or branch arm.
   *
   * @param entry owning file schema
   * @param type coverage counter category
   * @param id Istanbul counter key
   * @returns allocated slot index
   */
  protected _allocateSlot(
    entry: FileSchemaEntry,
    type: "s" | "f" | "b",
    id: string
  ): number {
    const slot = this._slots.length;
    this._slots.push({ entry, type, id });
    if (type === "b") {
      this._branchesTotal++;
    }
    if (slot >= this._globalHitCounts.length) {
      const nextCap = Math.max(this._globalHitCounts.length * 2, slot + 1);
      const newCounts = new Uint32Array(nextCap);
      newCounts.set(this._globalHitCounts);
      this._globalHitCounts = newCounts;
    }
    return slot;
  } // fn: _allocateSlot

  /**
   * Registers static Istanbul layouts and optionally seeds run-wide counters.
   *
   * @param covData file layouts keyed by source path
   * @param recordHitsToGlobal whether positive static counters seed global hits
   */
  protected _registerIstanbulStaticCoverage(
    covData: CoverageMapData | Record<string, FileCoverageData>,
    recordHitsToGlobal: boolean = false
  ): void {
    for (const [fileKey, fileCov] of Object.entries(covData)) {
      const entry = this._getOrRegisterIstanbulFile(fileKey, fileCov);
      if (recordHitsToGlobal) {
        if (fileCov.s) {
          for (const k of Object.keys(fileCov.s)) {
            const slot = entry.stmtSlots.get(k);
            if (slot !== undefined && fileCov.s[k] > 0) {
              this._globalHitCounts[slot] = Math.max(
                this._globalHitCounts[slot],
                fileCov.s[k]
              );
            }
          }
        }
        if (fileCov.f) {
          for (const k of Object.keys(fileCov.f)) {
            const slot = entry.fnSlots.get(k);
            if (slot !== undefined && fileCov.f[k] > 0) {
              this._globalHitCounts[slot] = Math.max(
                this._globalHitCounts[slot],
                fileCov.f[k]
              );
            }
          }
        }
        if (fileCov.b) {
          for (const k of Object.keys(fileCov.b)) {
            const arms = fileCov.b[k];
            if (Array.isArray(arms)) {
              for (let j = 0; j < arms.length; j++) {
                const slot = entry.branchSlots.get(`${k}.${j}`);
                if (slot !== undefined && arms[j] > 0) {
                  this._globalHitCounts[slot] = Math.max(
                    this._globalHitCounts[slot],
                    arms[j]
                  );
                }
              }
            }
          }
        }
      }
    }
  } // fn: _registerIstanbulStaticCoverage

  /**
   * Finds or creates the slot schema for a file's static coverage layout.
   *
   * @param fileKey path used by the runner
   * @param fileCov static Istanbul file layout
   * @returns registered schema entry for the normalized path
   */
  protected _getOrRegisterIstanbulFile(
    fileKey: string,
    fileCov: FileCoverageData
  ): FileSchemaEntry {
    const normKey = normalizePathForKey(fileKey);
    let entry = this._files.get(normKey);
    if (!entry) {
      this._coverageMap = undefined;
      entry = {
        path: fileCov.path ?? fileKey,
        template: {
          ...fileCov,
          path: fileCov.path ?? fileKey,
          statementMap: { ...(fileCov.statementMap ?? {}) },
          fnMap: { ...(fileCov.fnMap ?? {}) },
          branchMap: { ...(fileCov.branchMap ?? {}) },
          s: {},
          f: {},
          b: {},
        },
        hasStaticCoverage: true,
        stmtSlots: new Map(),
        fnSlots: new Map(),
        branchSlots: new Map(),
        lineStmtSlots: new Map(),
        fnLinesSlots: [],
        arcSlots: new Map(),
      };

      if (fileCov.statementMap) {
        for (const k of Object.keys(fileCov.statementMap)) {
          const slot = this._allocateSlot(entry, "s", k);
          entry.stmtSlots.set(k, slot);
          const loc = fileCov.statementMap[k];
          if (loc?.start?.line) entry.lineStmtSlots.set(loc.start.line, slot);
        }
      }

      if (fileCov.fnMap) {
        for (const k of Object.keys(fileCov.fnMap)) {
          const slot = this._allocateSlot(entry, "f", k);
          entry.fnSlots.set(k, slot);
        }
      }

      if (fileCov.branchMap) {
        for (const k of Object.keys(fileCov.branchMap)) {
          const locs = fileCov.branchMap[k]?.locations ?? [];
          for (let j = 0; j < locs.length; j++) {
            const slot = this._allocateSlot(entry, "b", `${k}.${j}`);
            entry.branchSlots.set(`${k}.${j}`, slot);
          }
        }
      }

      this._files.set(normKey, entry);
    }
    return entry;
  } // fn: _getOrRegisterIstanbulFile

  /**
   * Adds positive dynamic counters to the current test's registered slots.
   *
   * @param coverageData hit counters keyed by source file
   * @throws Error if a file has no registered static layout and provides no map
   */
  protected _ingestIstanbulCoverage(coverageData: CoverageHits): void {
    for (const [fileKey, fileCov] of Object.entries(coverageData)) {
      let entry = this._files.get(normalizePathForKey(fileKey));
      if (!entry && isFileCoverageData(fileCov)) {
        entry = this._getOrRegisterIstanbulFile(fileKey, fileCov);
      }
      if (!entry) {
        throw new Error(`No static coverage map registered for "${fileKey}"`);
      }
      if (fileCov.s) {
        for (const k of Object.keys(fileCov.s)) {
          if (fileCov.s[k] > 0) {
            const slot = entry.stmtSlots.get(k);
            if (slot !== undefined) this._currentTestHitSlots.push(slot);
          }
        }
      }
      if (fileCov.f) {
        for (const k of Object.keys(fileCov.f)) {
          if (fileCov.f[k] > 0) {
            const slot = entry.fnSlots.get(k);
            if (slot !== undefined) this._currentTestHitSlots.push(slot);
          }
        }
      }
      if (fileCov.b) {
        for (const k of Object.keys(fileCov.b)) {
          const arms = fileCov.b[k];
          if (Array.isArray(arms)) {
            for (let j = 0; j < arms.length; j++) {
              if (arms[j] > 0) {
                const slot = entry.branchSlots.get(`${k}.${j}`);
                if (slot !== undefined) this._currentTestHitSlots.push(slot);
              }
            }
          }
        }
      }
    }
  } // fn: _ingestIstanbulCoverage

  /**
   * Synthesizes an Istanbul map containing only the supplied hit slots.
   *
   * @param hitSlots deduplicated slot indices reached by one test
   * @returns synthesized coverage map with static layouts and hit counters
   */
  protected _synthesizeMapFromSlots(hitSlots: number[]): CoverageHitsMap {
    const data: CoverageHitsMap = {};
    const fcByEntry = new Map<FileSchemaEntry, FileCoverageData>();
    for (const entry of this._files.values()) {
      const emptyFc = this._createEmptyFileCoverage(entry);
      data[entry.path] = emptyFc;
      fcByEntry.set(entry, emptyFc);
    }

    for (let i = 0; i < hitSlots.length; i++) {
      const slot = hitSlots[i];
      const info = this._slots[slot];
      if (!info) continue;
      const fc = fcByEntry.get(info.entry);
      if (!fc) continue;

      if (info.type === "s") {
        fc.s[info.id] = (fc.s[info.id] ?? 0) + 1;
      } else if (info.type === "f") {
        fc.f[info.id] = (fc.f[info.id] ?? 0) + 1;
      } else if (info.type === "b") {
        const dot = info.id.indexOf(".");
        const bIdx = info.id.substring(0, dot);
        const arm = Number(info.id.substring(dot + 1));
        if (fc.b[bIdx]) {
          fc.b[bIdx][arm] = (fc.b[bIdx][arm] ?? 0) + 1;
        }
      }
    }

    return data;
  } // fn: _synthesizeMapFromSlots

  /**
   * Synthesizes sparse Istanbul hit counters from the supplied slots.
   *
   * @param hitSlots deduplicated slot indices reached by one test
   * @returns per-file hit counters without static map metadata
   */
  protected _synthesizeHitsFromSlots(hitSlots: number[]): CoverageHits {
    const data: CoverageHits = {};

    for (const slot of hitSlots) {
      const info = this._slots[slot];
      if (!info) continue;

      let fileHits = data[info.entry.path];
      if (!fileHits) {
        fileHits = { s: {}, f: {}, b: {} };
        data[info.entry.path] = fileHits;
      }

      if (info.type === "s") {
        fileHits.s[info.id] = 1;
      } else if (info.type === "f") {
        fileHits.f[info.id] = 1;
      } else if (info.type === "b") {
        const dot = info.id.indexOf(".");
        const branchId = info.id.substring(0, dot);
        const arm = Number(info.id.substring(dot + 1));
        const branch = info.entry.template.branchMap[branchId];
        if (!fileHits.b[branchId]) {
          fileHits.b[branchId] = Array(branch.locations.length).fill(0);
        }
        fileHits.b[branchId][arm] = 1;
      }
    }

    return data;
  } // fn: _synthesizeHitsFromSlots

  /**
   * Synthesizes coverage from a lineage counter vector, or falls back to one run.
   *
   * @param lineage accumulated lineage hit counts, if available
   * @param fallbackHits current test slots used when no lineage exists
   * @returns synthesized coverage map for the requested accumulation
   */
  protected _synthesizeMapFromLineage(
    lineage: Uint32Array | undefined,
    fallbackHits: number[]
  ): CoverageHitsMap {
    if (!lineage) {
      return this._synthesizeMapFromSlots(fallbackHits);
    }

    const data: CoverageHitsMap = {};
    const fcByEntry = new Map<FileSchemaEntry, FileCoverageData>();
    for (const entry of this._files.values()) {
      const emptyFc = this._createEmptyFileCoverage(entry);
      data[entry.path] = emptyFc;
      fcByEntry.set(entry, emptyFc);
    }

    for (let slot = 0; slot < this._slots.length; slot++) {
      const hits = lineage[slot];
      if (hits > 0) {
        const info = this._slots[slot];
        if (!info) continue;
        const fc = fcByEntry.get(info.entry);
        if (!fc) continue;

        if (info.type === "s") {
          fc.s[info.id] = hits;
        } else if (info.type === "f") {
          fc.f[info.id] = hits;
        } else if (info.type === "b") {
          const dot = info.id.indexOf(".");
          const bIdx = info.id.substring(0, dot);
          const arm = Number(info.id.substring(dot + 1));
          if (fc.b[bIdx]) {
            fc.b[bIdx][arm] = hits;
          }
        }
      }
    }

    return data;
  } // fn: _synthesizeMapFromLineage

  /**
   * Creates a zero-counter Istanbul record from a registered file schema.
   *
   * @param entry registered static file schema
   * @returns fresh coverage record with all known slots initialized to zero
   */
  protected _createEmptyFileCoverage(entry: FileSchemaEntry): FileCoverageData {
    const s: Record<string, number> = {};
    for (const k of Object.keys(entry.template.statementMap)) s[k] = 0;
    const f: Record<string, number> = {};
    for (const k of Object.keys(entry.template.fnMap)) f[k] = 0;
    const b: Record<string, number[]> = {};
    for (const k of Object.keys(entry.template.branchMap)) {
      b[k] = Array(entry.template.branchMap[k].locations.length).fill(0);
    }
    return {
      path: entry.path,
      statementMap: entry.template.statementMap,
      fnMap: entry.template.fnMap,
      branchMap: entry.template.branchMap,
      s,
      f,
      b,
    };
  } // fn: _createEmptyFileCoverage

  /**
   * Removes duplicate slot indices while preserving their first-seen order.
   *
   * @param arr slot indices to deduplicate
   * @returns unique slot indices in input order
   */
  protected _dedupeSmall(arr: number[]): number[] {
    const res: number[] = [];
    for (let i = 0; i < arr.length; i++) {
      if (res.indexOf(arr[i]) === -1) {
        res.push(arr[i]);
      }
    }
    return res;
  } // fn: _dedupeSmall

  /**
   * Snapshots static coverage or creates a zeroed map from registered schemas.
   *
   * @returns independent coverage-map data for the current schema
   */
  protected _snapshot(): CoverageMapData {
    if (this._coverageData) {
      const snapshot: CoverageMapData = {};
      for (const [k, v] of Object.entries(this._coverageData)) {
        snapshot[k] = CoverageMeasure._fileSnapshot(v);
      }
      return snapshot;
    }
    const snapshot: CoverageMapData = {};
    for (const entry of this._files.values()) {
      snapshot[entry.path] = this._createEmptyFileCoverage(entry);
    }
    return snapshot;
  } // fn: _snapshot

  /**
   * Creates a zero-counter snapshot for every registered file schema.
   *
   * @returns zeroed coverage-map data
   */
  protected _snapshotZero(): CoverageHitsMap {
    const snapshot: CoverageHitsMap = {};
    for (const entry of this._files.values()) {
      snapshot[entry.path] = this._createEmptyFileCoverage(entry);
    }
    return snapshot;
  } // fn: _snapshotZero

  /**
   * Counts covered statements, functions, and branch arms in a coverage map.
   *
   * @param m coverage map to summarize
   * @returns total number of covered slots
   */
  protected _toNumber(m: CoverageMap): number {
    const summ = m.getCoverageSummary();
    return (
      summ.branches.covered + summ.statements.covered + summ.functions.covered
    );
  } // fn: _toNumber
} // class: CoverageMeasure

/**
 * Checks that each file entry contains only the required hit-counter groups.
 * Extra fields are accepted for runners that also return static map data.
 *
 * @param value value received from a runner
 * @returns whether the value can be ingested as coverage hits
 */
export function isCoverageHits(value: unknown): value is CoverageHits {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  for (const file of Object.values(value)) {
    if (typeof file !== "object" || file === null || Array.isArray(file)) {
      return false;
    }
    if (!("s" in file) || !("f" in file) || !("b" in file)) return false;
    for (const counterMap of [file.s, file.f]) {
      if (
        typeof counterMap !== "object" ||
        counterMap === null ||
        Array.isArray(counterMap)
      ) {
        return false;
      }
      for (const count of Object.values(counterMap)) {
        if (typeof count !== "number" || !Number.isFinite(count)) return false;
      }
    }
    if (
      typeof file.b !== "object" ||
      file.b === null ||
      Array.isArray(file.b)
    ) {
      return false;
    }
    for (const arms of Object.values(file.b)) {
      if (!Array.isArray(arms)) return false;
      for (const count of arms) {
        if (typeof count !== "number" || !Number.isFinite(count)) return false;
      }
    }
  }
  return true;
} // fn: isCoverageHits

/**
 * Checks coverage hits and their associated source mappings.
 *
 * @param value value received from a runner
 * @returns whether the value is a coverage hits map
 */
export function isCoverageHitsMap(value: unknown): value is CoverageHitsMap {
  if (!isCoverageHits(value)) return false;

  return Object.values(value).every(
    (file) =>
      "path" in file &&
      typeof file.path === "string" &&
      "statementMap" in file &&
      isRecord(file.statementMap) &&
      "fnMap" in file &&
      isRecord(file.fnMap) &&
      "branchMap" in file &&
      isRecord(file.branchMap)
  );
} // fn: isCoverageHitsMap

// ---------------------------------------------------------------------------
// Exported Types & Type Guards
// ---------------------------------------------------------------------------

interface CoverageSlot {
  entry: FileSchemaEntry;
  type: "s" | "f" | "b";
  id: string;
}

interface FileSchemaEntry {
  path: string;
  template: FileCoverageData;
  hasStaticCoverage: boolean;
  stmtSlots: Map<string, number>;
  fnSlots: Map<string, number>;
  branchSlots: Map<string, number>;
  lineStmtSlots: Map<number, number>;
  fnLinesSlots: { slot: number; lines: Set<number> }[];
  arcSlots: Map<string, number>;
}

export type CoverageMeasurement = BaseMeasurement & {
  name: string;
  coverageMeasure: {
    current: CoverageHits;
    accum: CoverageHitsMap;
    accumDelta: number;
    globalDelta: number;
  };
};

export type CoverageMeasurementNode = {
  input: InputAndSource;
  pred: CoverageMeasurementNode | undefined;
  meas: CoverageMeasurement;
  hitSlots: readonly number[];
  refCount: number;
  lineageHitCounts?: Uint32Array;
};

export type CodeCoverageCounters = {
  functionsTotal: number;
  functionsCovered: number;
  statementsTotal: number;
  statementsCovered: number;
  branchesTotal: number;
  branchesCovered: number;
};

export type CodeCoverageFileStats = {
  path: string;
  counters: CodeCoverageCounters;
  fileMap: CoverageHitsMap[string];
};

export type CodeCoverageMeasureStats = {
  counters: CodeCoverageCounters;
  files: CodeCoverageFileStats[];
};

/**
 * Checks if the given value is coverage map data.
 *
 * @param obj The value to check.
 * @returns True if the value is coverage map data, false otherwise.
 */
function isCoverageMapData(obj: unknown): obj is CoverageMapData {
  return (
    obj !== undefined &&
    obj !== null &&
    typeof obj === "object" &&
    !Array.isArray(obj) &&
    Object.values(obj).every(
      (e) =>
        e &&
        e.path &&
        e.statementMap &&
        e.fnMap &&
        e.branchMap &&
        e.s &&
        e.f &&
        e.b
    )
  );
} // fn: isCoverageMapData

/**
 * Creates empty Istanbul file records for the given paths.
 *
 * @param files source paths to include
 * @returns empty coverage-map data keyed by path
 */
export function emptyCoverageMapData(files: string[]): CoverageHitsMap {
  const cov: CoverageHitsMap = {};
  files.forEach((file) => {
    cov[file] = {
      path: file,
      statementMap: {},
      fnMap: {},
      branchMap: {},
      s: {},
      f: {},
      b: {},
    };
  });
  return cov;
} // fn: emptyCoverageMapData

/**
 * Checks if the given value is file coverage data.
 *
 * @param obj The value to check.
 * @returns True if the value is file coverage data, false otherwise.
 */
function isFileCoverageData(obj: unknown): obj is FileCoverageData {
  return (
    typeof obj === "object" &&
    obj !== null &&
    !Array.isArray(obj) &&
    ("s" in obj || "f" in obj || "b" in obj || "statementMap" in obj)
  );
} // fn: isFileCoverageData

/**
 * Summary of uncovered and partially covered lines across files.
 */
export type UncoveredCoverageInfo = {
  uncoveredLinesByFile: Record<string, number[]>;
  partiallyCoveredLinesByFile: Record<string, number[]>;
};

/**
 * Extracts uncovered and partially covered lines from CodeCoverageMeasureStats.
 *
 * @param covStats The coverage statistics to analyze.
 * @returns An object containing uncovered and partially covered lines by file.
 */
export function extractUncoveredLines(
  covStats: CodeCoverageMeasureStats
): UncoveredCoverageInfo {
  const uncoveredLinesByFile: Record<string, number[]> = {};
  const partiallyCoveredLinesByFile: Record<string, number[]> = {};

  if (covStats.files) {
    for (const file of covStats.files) {
      const fileMap = file.fileMap;
      if (fileMap) {
        const lineStats: Record<
          number,
          { hitCount: number; zeroCount: number }
        > = {};

        if (fileMap.s && fileMap.statementMap) {
          for (const [key, hits] of Object.entries(fileMap.s)) {
            if (fileMap.statementMap[key]) {
              const startLine = fileMap.statementMap[key].start.line;
              if (!lineStats[startLine]) {
                lineStats[startLine] = { hitCount: 0, zeroCount: 0 };
              }
              if (hits > 0) {
                lineStats[startLine].hitCount++;
              } else {
                lineStats[startLine].zeroCount++;
              }
            }
          }
        }

        if (fileMap.b && fileMap.branchMap) {
          for (const [bKey, hitsArr] of Object.entries(fileMap.b)) {
            const bDef = fileMap.branchMap[bKey];
            if (bDef && bDef.locations && Array.isArray(hitsArr)) {
              for (let i = 0; i < bDef.locations.length; i++) {
                const loc = bDef.locations[i];
                if (loc && loc.start && typeof loc.start.line === "number") {
                  const startLine = loc.start.line;
                  if (!lineStats[startLine]) {
                    lineStats[startLine] = { hitCount: 0, zeroCount: 0 };
                  }
                  const armHits = hitsArr[i];
                  if (typeof armHits === "number" && armHits > 0) {
                    lineStats[startLine].hitCount++;
                  } else if (armHits === 0) {
                    lineStats[startLine].zeroCount++;
                  }
                }
              }
            }
          }
        }

        const uncoveredLines: number[] = [];
        const partiallyCoveredLines: number[] = [];

        for (const [lineStr, stats] of Object.entries(lineStats)) {
          const line = Number(lineStr);
          if (stats.zeroCount > 0) {
            if (stats.hitCount === 0) {
              uncoveredLines.push(line);
            } else {
              partiallyCoveredLines.push(line);
            }
          }
        }

        uncoveredLines.sort((a, b) => a - b);
        partiallyCoveredLines.sort((a, b) => a - b);

        const fileKey = normalizePathForKey(file.path);
        if (uncoveredLines.length > 0) {
          uncoveredLinesByFile[fileKey] = uncoveredLines;
        }
        if (partiallyCoveredLines.length > 0) {
          partiallyCoveredLinesByFile[fileKey] = partiallyCoveredLines;
        }
      }
    }
  }

  return { uncoveredLinesByFile, partiallyCoveredLinesByFile };
} // fn: extractUncoveredLines

/**
 * Formats an array of line numbers into concise range strings (e.g. "1-3, 5, 8-10").
 */
export function formatLineRanges(lines: number[]): string {
  if (!lines || lines.length === 0) return "";
  const sorted = Array.from(new Set(lines)).sort((a, b) => a - b);
  const ranges: string[] = [];
  let start = sorted[0];
  let prev = sorted[0];

  for (let i = 1; i < sorted.length; i++) {
    const curr = sorted[i];
    if (curr === prev + 1) {
      prev = curr;
    } else {
      ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
      start = curr;
      prev = curr;
    }
  }
  ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
  return ranges.join(", ");
} // fn: formatLineRanges
