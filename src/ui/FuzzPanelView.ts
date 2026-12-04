import * as JSONN from "../Jsonn";
import * as ValueMapper from "../fuzzer/mappers/ValueMapper";
import { getElementByIdOrThrow, getElementByIdWithTypeOrThrow } from "./Util";
import {
  formatTestingStatus,
  formatWaitingStatus,
  formatTestingCompleteStatus,
} from "./FuzzTextFormatter";
import {
  CurrentRunStats,
  FuzzArgOverride,
  FuzzIoElement,
  FuzzPinnedTest,
  FuzzResultCategory,
  FuzzSortColumns,
  FuzzSortOrder,
  FuzzTestResults,
  FuzzValueOrigin,
  isFuzzResultCategory,
  isFuzzResultTab,
  Judgment,
} from "../fuzzer/Types";
import { getBaseOrigin } from "../Util";
import * as Parser from "../fuzzer/adapters/ParserAdapter";
import {
  ArgValueType,
  ArgValueTypeWrapped,
  ProgramLanguage,
} from "../fuzzer/analysis/Types";
import {
  FuzzPanelFuzzRunMessage,
  FuzzPanelActiveButtons,
  FuzzPanelMessageToWebView,
  FuzzPanelMessageFromWebView,
  FuzzPanelPinMessage,
  FuzzPanelViewState,
} from "./FuzzPanelController";
import { renderArgDefForms } from "./FuzzPanelArgForm";

const vscode = acquireVsCodeApi();

// Global view state
let viewState: FuzzPanelViewState;

// Attach main to the window onLoad() event
window.addEventListener("load", main);

// List of output grids that store fuzzer results
const gridTypes = [
  "failure",
  "disagree",
  "exception",
  "timeout",
  "badValue",
  "ok",
  "skip",
] as const;

// Column name labels
const pinnedLabel = "pinned";
const idLabel = "id";
const srcLabel = "src";
const correctLabel = "correct output?";
const expectedLabel = "expectedOutput";
const validatorLabel = "validator";
const allValidatorsLabel = "allValidators";
const implicitLabel = "implicit";
const expandLabel = "expandColumn";
const collapseLabel = "collapseColumn";

// List of hidden columns
const hiddenColumns = [expectedLabel, allValidatorsLabel];

// Pin button states
const pinState = {
  htmlPinned: `<span class="codicon codicon-pinned" title="pinned"></span>`,
  htmlPin: `<span class="codicon codicon-pin" title="not pinned"></span>`,
  classPinned: "fuzzGridCellPinned",
  classPin: "fuzzGridCellPin",
};

// Correct icon states
const correctState = {
  htmlCheck: `<span class="codicon codicon-pass" title="passed"></span>`, // check in circle
  htmlError: `<span class="codicon codicon-error" title="failed"></span>`, // X in circle
  classCheckOn: "classCheckOn",
  classCheckOff: "classCheckOff",
  classErrorOn: "classErrorOn",
  classErrorOff: "classErrorOff",
};

// Sort order for each grid and column
function getDefaultColumnSortOrder(): Record<string, FuzzSortOrder> {
  return {
    [pinnedLabel]: FuzzSortOrder.desc,
    [correctLabel]: FuzzSortOrder.desc,
  };
}
const defaultColumnSortOrders: FuzzSortColumns = {
  failure: {}, // no pinned column
  timeout: getDefaultColumnSortOrder(),
  exception: getDefaultColumnSortOrder(),
  badValue: getDefaultColumnSortOrder(),
  ok: getDefaultColumnSortOrder(),
  disagree: getDefaultColumnSortOrder(),
  skip: {}, // no pinned column
};

// Column sort orders (filled by main or handleColumnSort())
let columnSortOrders: FuzzSortColumns;
// Fuzzer Results (filled by main during load event)
let resultsData: FuzzTestResults;
// Fuzzer Language (filled by main during load event)
let lang: ProgramLanguage;
// PUT input column names (filled by main during load event)
let putInputCols: string[] = [];
export type FuzzPanelViewRow = {
  id?: number;
  src?: string;
  pinned?: boolean;
  expectedOutput?: FuzzIoElement[];
  [key: string]: unknown;
};

// Results grouped by type (filled by main during load event)
const data: Record<FuzzResultCategory, FuzzPanelViewRow[]> = {
  ok: [],
  badValue: [],
  timeout: [],
  exception: [],
  disagree: [],
  failure: [],
  skip: [],
};
// Validator functions (filled by main during load event)
let validators: string[];

// Tab scroll positions by tab
const tabScrollPosition: Record<string, number> = {};

// Last results tab & clicked
let lastResultsTabClicked: Element | undefined = undefined;
let lastResultsTableShown: Element | undefined = undefined;

// Coverage Heatmap Status
let coverageHeatmapIsStale = false;

// Busy status bar error dots & stats stored as normalized Uint16 coordinates (0..65535)
let busyDotBuffer = new Uint16Array(2048); // [x0, y0, r0, x1, y1, r1, ...]
let busyDotCount = 0;
let busyLastFailErrorCount = 0;
let busyLastTotalExecuted = 0;
let busyLastXNorm = 0;
let busyFailRateEMA = 0;
let busyHasEma = false;
let busyBurstFailures = 0;
let busyLastStats: CurrentRunStats | undefined;
let busyCanvasCached: HTMLCanvasElement | null = null;
let busyCtxCached: CanvasRenderingContext2D | null = null;
let busyCanvasWidth = 0;
let busyCanvasHeight = 0;

/**
 * Sets up the UI when the page is loaded, including setting up
 * event handlers and filling the output grids if data is available.
 */
async function main() {
  // Initialize the parser
  const parserPromise = Parser.init();

  // ----------------------- Data Loads ----------------------- //

  // Load unified view state from the packed HTML script element
  const viewStateElem = getElementByIdOrThrow("fuzzViewState");
  const rawB64 = viewStateElem.textContent?.trim() ?? "";
  const packedBytes = Uint8Array.from(atob(rawB64), (c) => c.charCodeAt(0));
  viewState = JSONN.unpack<FuzzPanelViewState>(packedBytes);

  // Render argument form into #argDefs if provided
  if (viewState.argDefs) {
    const argDefsContainer = document.getElementById("argDefs");
    if (argDefsContainer) {
      argDefsContainer.innerHTML = renderArgDefForms(
        viewState.argDefs,
        viewState.lang,
        Boolean(viewState.disabled)
      );
    }
  }

  // --------------------- Event Handlers --------------------- //

  // Add event listener for the fuzz.run button
  getElementByIdOrThrow("fuzz.run").addEventListener("click", () => {
    handleFuzzRun();
  });

  // Add event listener for the fuzz.continue button
  getElementByIdOrThrow("fuzz.continue").addEventListener("click", () => {
    handleFuzzContinue();
  });

  // Add event listener for the fuzz.retest button
  getElementByIdOrThrow("fuzz.retest").addEventListener("click", () => {
    handleFuzzRetest();
  });

  // Add event listener for the fuzz.clear button
  getElementByIdOrThrow("fuzz.clear").addEventListener("click", () => {
    handleFuzzClear();
  });

  // Add event listener for the fuzz.options buttons
  getElementByIdOrThrow("fuzz.options.open").addEventListener(
    "click",
    toggleFuzzOptions
  );
  getElementByIdOrThrow("fuzz.options.close").addEventListener(
    "click",
    toggleFuzzOptions
  );
  getElementByIdOrThrow("fuzzOptions-close").addEventListener(
    "click",
    toggleFuzzOptions
  );

  // Add event listeners for the fuzz.addTestInputOptions controls
  getElementByIdOrThrow("fuzz.addTestInputOptions.open").addEventListener(
    "click",
    toggleAddTestInputOptions
  );
  getElementByIdOrThrow("fuzz.addTestInputOptions.close").addEventListener(
    "click",
    toggleAddTestInputOptions
  );
  getElementByIdOrThrow("fuzzAddTestInputOptions-close").addEventListener(
    "click",
    toggleAddTestInputOptions
  );
  // Add event listener for the fuzz.addTestInput button
  getElementByIdOrThrow("fuzz.addTestInput").addEventListener(
    "click",
    handleAddTestInput
  );

  for (let i = 0; document.getElementById(`addInputArg-${i}-value`); i++) {
    const inputField = getElementByIdOrThrow(`addInputArg-${i}-value`);
    inputField.addEventListener("change", () => {
      getInputValues();
    });
    inputField.addEventListener("keydown", (e) => {
      if (e instanceof KeyboardEvent && e.key === "Enter") {
        e.preventDefault();
        handleAddTestInput();
      }
    });
  }

  // Add event listeners for the fuzz.coverage buttons
  getElementByIdOrThrow("fuzz.coverage.show").addEventListener(
    "click",
    handleToggleCoverageHeatmap
  );
  getElementByIdOrThrow("fuzz.coverage.hide").addEventListener(
    "click",
    handleToggleCoverageHeatmap
  );

  // Add event listener for opening the function source code
  getElementByIdOrThrow("openSourceLink").addEventListener(
    "click",
    handleOpenSource
  );

  // Event listener for interesting inputs show/hide in Run Info tab via delegation
  document.addEventListener("click", (e) => {
    const target = e.target;
    if (target instanceof Element) {
      const btn = target.closest(
        "#fuzz\\.options\\.interesting\\.inputs\\.button"
      );
      if (btn) {
        e.preventDefault();
        toggleInterestingInputs(e);
      }
    }
  });

  // Add event listeners for all the union generate checkboxes
  document.querySelectorAll(".isNoInput vscode-checkbox").forEach((element) => {
    element.addEventListener("click", (e) => {
      const target = e.target;
      if (!target) {
        throw new Error("no target");
      }
      if (!(target instanceof HTMLElement)) {
        throw new Error("target not HTMLElement");
      }
      setIsNoInput(
        target,
        (target.getAttribute("value") ??
          target.getAttribute("current-checked")) !== "true" // changing state
      );
    });
    // Set the UI state
    setIsNoInput(
      element,
      (element.getAttribute("value") ??
        element.getAttribute("current-checked")) === "true" // steady state
    );
  });

  // Add event listener for LLM configuration button
  getElementByIdOrThrow("open.settings.ai").addEventListener("click", () => {
    // Send the message to open the ai settings
    const message: FuzzPanelMessageFromWebView = {
      command: "open.settings.ai",
    };
    postToController(message);

    // Undo the the parent checkbox click
    getElementByIdOrThrow("fuzz-gen-AiInputGenerator-enabled").click();
  });

  // Add event listener for the validator buttons
  getElementByIdOrThrow("validator.add").addEventListener(
    "click",
    handleAddValidator
  );
  getElementByIdOrThrow(`validator.getList`).addEventListener(
    "click",
    handleGetListOfValidators
  );

  // Add event listener for the transformer buttons
  const transformerAddBtn = document.getElementById("transformer.add");
  if (transformerAddBtn) {
    transformerAddBtn.addEventListener("click", handleAddTransformer);
  }
  const transformerShowBtn = document.getElementById("transformer.show");
  if (transformerShowBtn) {
    transformerShowBtn.addEventListener("click", handleShowTransformer);
  }
  const transformerRefreshBtn = document.getElementById("transformer.getList");
  if (transformerRefreshBtn) {
    transformerRefreshBtn.addEventListener(
      "click",
      handleGetListOfTransformers
    );
  }

  // Add event listener for the user generator button
  const userGenAddBtn = document.getElementById("userGenerator.add");
  if (userGenAddBtn) {
    userGenAddBtn.addEventListener("click", handleAddUserGenerator);
  }
  const userGenShowBtn = document.getElementById("userGenerator.show");
  if (userGenShowBtn) {
    userGenShowBtn.addEventListener("click", handleShowUserGenerator);
  }
  const userGenRefreshBtn = document.getElementById("userGenerator.getList");
  if (userGenRefreshBtn) {
    userGenRefreshBtn.addEventListener("click", handleGetListOfUserGenerators);
  }

  // Add event listeners for the pause button
  getElementByIdOrThrow("fuzz.pause").addEventListener("click", () => {
    const message: FuzzPanelMessageFromWebView = { command: "fuzz.pause" };
    postToController(message);
    getElementByIdOrThrow("fuzz.pause").setAttribute("disabled", "true");
  });

  // Add event listeners for results tabs
  //
  // Note: we don't use the vscode ui toolkit's tab panes necause
  // we want sticky scroll and more control over rendering.
  const resultsTabStrip = document.querySelector("#fuzzResultsTabStrip");
  if (resultsTabStrip) {
    // Tab style override
    resultsTabStrip.shadowRoot
      ?.querySelector(".tablist")
      ?.setAttribute(
        "style",
        "column-gap: calc(var(--design-unit) * 4px); padding-left: 0; padding-right: 0;"
      );

    resultsTabStrip.addEventListener("click", (e) => {
      const target = e.target;
      if (target instanceof Element) {
        const tab = target.closest("vscode-panel-tab");
        if (tab && resultsTabStrip.contains(tab)) {
          onResultsTabClicked(resultsTabStrip, tab);
        }
      }
    });

    // Event listener for window resize
    let resizeEvent: NodeJS.Timeout | undefined = undefined;
    window.addEventListener("resize", () => {
      clearTimeout(resizeEvent);
      resizeEvent = setTimeout(() => {
        if (lastResultsTableShown) {
          syncTabStripWidth(resultsTabStrip, lastResultsTableShown);
        }
        redrawBusyDots();
      }, 100);
    }); // onResize event handler

    // Event listener for scroll
    let scrollEvent: NodeJS.Timeout | undefined = undefined;
    const scrollButton = getElementByIdOrThrow("scroll-to-top");
    window.addEventListener("scroll", () => {
      clearTimeout(scrollEvent);
      scrollEvent = setTimeout(() => {
        if (resultsTabStrip.getBoundingClientRect().top < 2) {
          scrollButton.classList.add("revealed");
        } else {
          scrollButton.classList.remove("revealed");
        }
      }, 100);
    }); // onScroll event handler
  } // if: tabstrip found

  // Listen for messages from the extension
  window.addEventListener("message", async (event) => {
    const rawData: unknown = event.data;
    if (!isMessagePackEnvelope(rawData)) {
      throw new Error("Unsupported extension message envelope");
    }
    const data = JSONN.unpack<FuzzPanelMessageToWebView>(rawData.msgpack);
    switch (data.command) {
      case "state.update":
        applyStateUpdate(data.viewState);
        break;
      case "validator.list":
        refreshValidators(data.validators);
        break;
      case "transformer.list":
        refreshTransformers(data.transformers);
        break;
      case "userGenerator.list":
        refreshUserGenerators(data.userGenerators);
        break;
      case "config.updated": {
        getElementByIdOrThrow("llm-model").innerText =
          data.config.ai.provider === "disabled" || !data.config.ai.model
            ? "disabled"
            : data.config.ai.model;
        break;
      }
      case "busy.message": {
        const msg = data.message;
        const nonMilestone = getElementByIdOrThrow(
          "fuzzBusyMessageNonMilestone"
        );
        let displayText: string | undefined = undefined;

        switch (msg.type) {
          case "compiling":
            clearBusyDots();
            displayText = `${htmlEscape("Compiling: " + msg.file)}<span class="loading-dots">............</span>`;
            break;
          case "instrumenting":
            clearBusyDots();
            displayText = `${htmlEscape("Instrumenting: " + msg.file)}<span class="loading-dots">............</span>`;
            break;
          case "testing":
            if ("stats" in msg && msg.stats) {
              busyLastStats = msg.stats;
            }
            displayText = htmlEscape(formatTestingStatus(msg));
            break;
          case "waiting-for-generator":
            if ("stats" in msg && msg.stats) {
              busyLastStats = msg.stats;
            }
            displayText = htmlEscape(formatWaitingStatus(msg)).replace(
              /(input generator(?:s)?)\.\.\./,
              `$1<span class="loading-dots">............</span>`
            );
            break;
          case "testing-complete":
            if ("stats" in msg && msg.stats) {
              busyLastStats = msg.stats;
            }
            displayText = htmlEscape(formatTestingCompleteStatus(msg));
            break;
          case "progress-tick":
            break;
        }

        if (displayText !== undefined) {
          nonMilestone.innerHTML = displayText;
        }

        if ("pct" in msg && typeof msg.pct === "number") {
          const pct = Math.max(0.1, Math.min(msg.pct, 100));
          const progressBar = getElementByIdOrThrow("fuzzBusyStatusBar");
          const percentLabel = document.getElementById("fuzzBusyPercent");
          progressBar.style.width = pct + "%";
          if (percentLabel) {
            percentLabel.textContent = pct > 0 ? `${Math.floor(pct)}%` : "";
          } else if (pct > 0) {
            progressBar.textContent = `${Math.floor(pct)}%`;
          } else {
            progressBar.textContent = "";
          }

          if (pct < 5 && busyDotCount > 5) {
            clearBusyDots();
          }

          const currentTotalExecuted =
            (busyLastStats?.counters.passedTests ?? 0) +
            (busyLastStats?.counters.failedTests ?? 0) +
            (busyLastStats?.counters.erroredTests ?? 0);
          const currentFailErrorCount =
            (busyLastStats?.counters.failedTests ?? 0) +
            (busyLastStats?.counters.erroredTests ?? 0);

          const dExec = currentTotalExecuted - busyLastTotalExecuted;
          const failDelta = currentFailErrorCount - busyLastFailErrorCount;

          if (dExec > 0) {
            const instantRate = Math.min(1.0, Math.max(0.0, failDelta / dExec));
            if (!busyHasEma) {
              busyFailRateEMA = instantRate;
              busyHasEma = true;
            } else {
              const weight = Math.min(1.0, dExec / 40);
              busyFailRateEMA =
                busyFailRateEMA * (1 - weight) + instantRate * weight;
            }
          }

          if (failDelta > 0) {
            // Track consecutive failure burst across updates for logarithmic scaling
            busyBurstFailures += failDelta;

            // Approximate dot count: <10% -> 1, 10-25% -> 2, 26-50% -> 3-4, 51-75% -> 5-6, >75% -> 7-8
            const numDots = Math.min(
              8,
              Math.max(1, Math.round(1 + 7 * busyFailRateEMA))
            );

            // Log-scale radius based on burst volume: 1 -> 2.0px, 10 -> 3.25px, 100 -> 4.5px, 1000 -> 5.75px
            const dotRadius = Math.min(
              6.5,
              Math.max(2.0, 2.0 + 1.25 * Math.log10(busyBurstFailures))
            );
            const uR = Math.round(dotRadius * 100);

            const currentXNorm = Math.max(0, Math.min(1, pct / 100));
            const priorXNorm =
              busyLastXNorm > 0
                ? Math.max(0, Math.min(currentXNorm, busyLastXNorm))
                : currentXNorm;
            const spanX = currentXNorm - priorXNorm;
            const defaultJitter = 0.015;

            const spanMultiplier =
              spanX > defaultJitter
                ? Math.max(1, Math.round(spanX / defaultJitter))
                : 1;
            const totalDotsToDraw = Math.min(120, numDots * spanMultiplier);

            const neededLen = (busyDotCount + totalDotsToDraw) * 3;
            if (neededLen > busyDotBuffer.length) {
              const nextLen = Math.max(neededLen, busyDotBuffer.length * 2);
              const nextBuf = new Uint16Array(nextLen);
              nextBuf.set(busyDotBuffer);
              busyDotBuffer = nextBuf;
            }

            const canvas =
              busyCanvasCached ?? document.getElementById("fuzzBusyDotCanvas");
            let ctx: CanvasRenderingContext2D | null = null;
            if (canvas instanceof HTMLCanvasElement) {
              busyCanvasCached = canvas;
              ctx = busyCtxCached ?? canvas.getContext("2d");
              if (ctx) busyCtxCached = ctx;
              if (busyCanvasWidth <= 0 || busyCanvasHeight <= 0) {
                const rect = canvas.getBoundingClientRect();
                busyCanvasWidth = Math.floor(rect.width);
                busyCanvasHeight = Math.floor(rect.height);
                if (
                  canvas.width !== busyCanvasWidth ||
                  canvas.height !== busyCanvasHeight
                ) {
                  canvas.width = busyCanvasWidth;
                  canvas.height = busyCanvasHeight;
                }
              }
              if (ctx) {
                ctx.fillStyle = "#e51400";
                ctx.strokeStyle = "#5a0000";
                ctx.lineWidth = 1;
              }
            }

            const w = busyCanvasWidth;
            const h = busyCanvasHeight;

            for (let d = 0; d < totalDotsToDraw; d++) {
              let dotXNorm: number;
              if (spanX > defaultJitter) {
                // Randomize across the freeze / lag span [priorX, currentX]
                dotXNorm = priorXNorm + Math.random() * spanX;
              } else {
                // Symmetrical jitter around current progress extent; center reaches right at current extent
                const jitter = (Math.random() - 0.5) * defaultJitter;
                dotXNorm = currentXNorm + jitter;
              }
              // Maximum x position is bounded by 1.0 (the maximum of the progress bar)
              dotXNorm = Math.max(0, Math.min(1.0, dotXNorm));
              const dotYNorm = Math.random(); // Full vertical range 0..1
              const uX = Math.round(dotXNorm * 65535);
              const uY = Math.round(dotYNorm * 65535);

              const offset = busyDotCount * 3;
              busyDotBuffer[offset] = uX;
              busyDotBuffer[offset + 1] = uY;
              busyDotBuffer[offset + 2] = uR;
              busyDotCount++;

              if (ctx && w > 0 && h > 0) {
                const px = Math.round(dotXNorm * w);
                const py = Math.round(dotYNorm * h);
                ctx.beginPath();
                ctx.arc(px, py, dotRadius, 0, 2 * Math.PI);
                ctx.fill();
                ctx.stroke();
              }
            }

            busyLastFailErrorCount = currentFailErrorCount;
            busyLastTotalExecuted = currentTotalExecuted;
            busyLastXNorm = currentXNorm;
          } else {
            // Decay consecutive failure burst if we had a purely passing execution batch
            if (dExec > 0) {
              busyBurstFailures = Math.max(
                0,
                Math.floor(busyBurstFailures * 0.5)
              );
              busyLastTotalExecuted = currentTotalExecuted;
            }
          }
        }
        break;
      }
      case "busy.ending":
        getElementByIdOrThrow("fuzz.pause").setAttribute("disabled", "true");
        break;
      case "coverage.hidden":
        show(getElementByIdOrThrow("fuzz.coverage.show"));
        hide(getElementByIdOrThrow("fuzz.coverage.hide"));
        hide(getElementByIdOrThrow("fuzzWarnings.coverage.stale"));
        break;
      case "coverage.stale":
        coverageHeatmapIsStale = true;
        if (isHidden(getElementByIdOrThrow("fuzz.coverage.show"))) {
          show(getElementByIdOrThrow("fuzzWarnings.coverage.stale"));
        }
        break;
    }
  });

  // Apply initial view state immediately
  applyStateUpdate(viewState);

  // Load the coverage heatmap state from the view state if needed
  if (viewState.showCoverageHeatmap) {
    handleToggleCoverageHeatmap();
  }

  // Await parser init before signaling ready
  await parserPromise;

  // Notify extension host that webview client is ready
  postToController({ command: "fuzz.ready" });
} // fn: main()

/**
 * Resets the busy status bar and message back to 0% and Initializing.
 */
function resetBusyStatus(): void {
  const progressBar = document.getElementById("fuzzBusyStatusBar");
  if (progressBar) {
    progressBar.style.width = "0%";
    progressBar.innerHTML = "0%";
  }
  const nonMilestone = document.getElementById("fuzzBusyMessageNonMilestone");
  if (nonMilestone) {
    nonMilestone.innerHTML = "Initializing...";
  }
} // fn: resetBusyStatus()

/**
 * Enables or disables controls while testing is active.
 *
 * @param disabled True to disable controls, false to enable
 */
function setControlsDisabled(disabled: boolean): void {
  const ids = ["fuzz-useImplicit", "fuzz-useProperty", "fuzz-useTransformer"];
  ids.forEach((id) => {
    const el = document.getElementById(id);
    if (el) {
      if (disabled) el.setAttribute("disabled", "true");
      else el.removeAttribute("disabled");
    }
  });

  const iconIds = [
    "validator.add",
    "validator.getList",
    "transformer.add",
    "transformer.show",
    "transformer.getList",
    "userGenerator.add",
    "userGenerator.show",
    "userGenerator.getList",
  ];
  iconIds.forEach((id) => {
    const el = document.getElementById(id);
    if (el) {
      if (disabled) {
        el.setAttribute("disabled", "true");
        if (el instanceof HTMLElement) {
          el.style.pointerEvents = "none";
          el.style.opacity = "0.5";
        }
      } else {
        el.removeAttribute("disabled");
        if (el instanceof HTMLElement) {
          el.style.pointerEvents = "";
          el.style.opacity = "";
        }
      }
    }
  });

  document
    .querySelectorAll(
      "#argDefs vscode-text-field, #argDefs vscode-checkbox, #argDefs vscode-radio, #fuzzOptions vscode-text-field, #fuzzOptions vscode-checkbox, #fuzzOptions vscode-radio"
    )
    .forEach((el) => {
      if (disabled) el.setAttribute("disabled", "true");
      else el.removeAttribute("disabled");
    });
} // fn: setControlsDisabled()

/**
 * Updates the UI based on a new FuzzPanelViewState payload.
 *
 * @param newViewState The new view state
 */
function applyStateUpdate(newViewState: FuzzPanelViewState): void {
  viewState = newViewState;
  resultsData = newViewState.results
    ? newViewState.results
    : cast<FuzzTestResults>({});
  lang = newViewState.lang;
  putInputCols = newViewState.inputCols;
  validators = newViewState.validators ?? [];

  if (Array.isArray(newViewState.hiddenColumns)) {
    hiddenColumns.length = 0;
    hiddenColumns.push(
      expectedLabel,
      allValidatorsLabel,
      ...newViewState.hiddenColumns
    );
  }

  // Update argument form if provided (only if not already rendered)
  if (newViewState.argDefs) {
    const argDefsContainer = document.getElementById("argDefs");
    if (argDefsContainer && argDefsContainer.children.length === 0) {
      argDefsContainer.innerHTML = renderArgDefForms(
        newViewState.argDefs,
        newViewState.lang,
        Boolean(newViewState.disabled)
      );
    }
  }

  // Update button states
  updateButtonStates(
    newViewState.activeButtons,
    Boolean(newViewState.disabled)
  );

  // Disable controls while running
  setControlsDisabled(Boolean(newViewState.disabled));

  // Heading label
  const headingLabel = document.getElementById("fuzzPanelHeadingLabel");
  if (headingLabel) {
    headingLabel.textContent =
      newViewState.fuzzState === "busyTesting" ? "Testing:" : "Test:";
  }

  // Busy status
  const busyStatus = document.getElementById("fuzzBusyStatus");
  if (busyStatus) {
    if (newViewState.fuzzState === "busyTesting") {
      show(busyStatus);
      resetBusyStatus();
    } else {
      hide(busyStatus);
    }
    const retestDiv = document.getElementById("fuzzRetestingReason");
    const retestText = document.getElementById("fuzzRetestingReasonText");
    if (newViewState.retestingReason && retestDiv && retestText) {
      let retestExpl = String(newViewState.retestingReason);
      switch (newViewState.retestingReason) {
        case "user":
          retestExpl = "you pressed the retest button.";
          break;
        case "compilerchanged":
        case "configchanged":
          retestExpl = "the compiler configuration changed.";
          break;
        case "notcompiled":
          retestExpl = "the program needed to be compiled.";
          break;
        case "crashed":
          retestExpl = "the testing back-end needed to restart.";
          break;
        case "optionschanged":
          retestExpl = "the validator or measure options changed.";
          break;
        case "sourcechanged":
          retestExpl = "the program's source code changed.";
          break;
      }
      retestText.textContent = `Retesting because ${retestExpl}`;
      show(retestDiv);
    } else if (retestDiv) {
      hide(retestDiv);
    }
  }

  // Errors
  const errorsDiv = document.getElementById("fuzzErrors");
  if (errorsDiv) {
    if (newViewState.fuzzState === "error") {
      show(errorsDiv);
      const msgElem = document.getElementById("fuzzErrorsMessage");
      if (msgElem) {
        msgElem.textContent = newViewState.errorMessage ?? "Unknown error";
      }
      const stackElem = document.getElementById("fuzzErrorsStack");
      if (stackElem) {
        stackElem.innerHTML = newViewState.errorStack
          ? `<vscode-divider></vscode-divider><small><pre>${htmlEscape(
              newViewState.errorStack
            )}</pre></small>`
          : "";
      }
    } else {
      hide(errorsDiv);
    }
  }

  // Warnings
  const warnNoValidators = document.getElementById("fuzzWarningsNoValidators");
  if (warnNoValidators) {
    const showWarn =
      newViewState.fuzzState === "done" &&
      !newViewState.panelState?.options?.useHuman &&
      !newViewState.panelState?.options?.useImplicit &&
      (!newViewState.panelState?.options?.useProperty ||
        !newViewState.validators?.length);
    (showWarn ? show : hide)(warnNoValidators);
  }
  const warnNoProp = document.getElementById("fuzzWarningsNoProperty");
  if (warnNoProp) {
    const showWarn =
      newViewState.fuzzState === "done" &&
      Boolean(newViewState.panelState?.options?.useProperty) &&
      !newViewState.validators?.length;
    (showWarn ? show : hide)(warnNoProp);
  }
  const warnDiag = document.getElementById("fuzzWarningsDiagnostics");
  if (warnDiag) {
    if (
      newViewState.fuzzState === "done" &&
      newViewState.generatorDiagnostics?.length
    ) {
      warnDiag.innerHTML = newViewState.generatorDiagnostics
        .map(
          (d) =>
            `<div class="fuzzWarnings"><p><span class="editorFont">${htmlEscape(
              d
            )}</span></p></div>`
        )
        .join("");
      show(warnDiag);
    } else {
      hide(warnDiag);
    }
  }

  // Results & Grids
  const resultsDiv = document.getElementById("fuzzResults");
  if (resultsDiv) {
    if (newViewState.fuzzState === "done" && newViewState.results) {
      show(resultsDiv);
      fillGrids();
    } else {
      hide(resultsDiv);
      if (newViewState.fuzzState === "init") {
        clearGrids();
      }
    }
  }

  // Run Info Description
  const runInfoDesc = document.getElementById("runInfoDescription");
  if (runInfoDesc && newViewState.runInfoHtml) {
    runInfoDesc.innerHTML = newViewState.runInfoHtml;
  }

  // Lists
  if (newViewState.validators) refreshValidators(newViewState.validators);
  if (newViewState.transformers) refreshTransformers(newViewState.transformers);
  if (newViewState.userGenerators)
    refreshUserGenerators(newViewState.userGenerators);

  // Column sort orders
  columnSortOrders = newViewState.sortColumns ?? defaultColumnSortOrders;
  if (Object.keys(columnSortOrders).length === 0) {
    columnSortOrders = defaultColumnSortOrders;
  }
  gridTypes.forEach((type) => {
    if (columnSortOrders[type] === undefined) {
      columnSortOrders[type] = { ...defaultColumnSortOrders[type] };
    }
  });

  // Persist state
  if (newViewState.panelState) {
    vscode.setState(newViewState.panelState);
  }
} // fn: applyStateUpdate()

/**
 * Updates button display and disabled states based on activeButtons.
 *
 * @param activeButtons Button configuration
 * @param disabled Whether buttons should be disabled
 */
function updateButtonStates(
  activeButtons: FuzzPanelActiveButtons | undefined,
  disabled = false
): void {
  if (!activeButtons) return;
  const runBtn = document.getElementById("fuzz.run");
  if (runBtn) {
    (activeButtons.run ? show : hide)(runBtn);
    if (disabled) {
      runBtn.setAttribute("disabled", "true");
    } else {
      runBtn.removeAttribute("disabled");
    }
    const hasResults =
      resultsData !== undefined &&
      resultsData.results !== undefined &&
      resultsData.results.length > 0;
    runBtn.innerHTML = hasResults
      ? '<span class="codicon codicon-debug-rerun"></span>'
      : '<span class="codicon codicon-play"></span>';
    runBtn.setAttribute(
      "aria-label",
      hasResults ? "Test again" : "Start testing"
    );
  }

  const pauseWrapper = document.getElementById("fuzzPauseWrapper");
  if (pauseWrapper) {
    (activeButtons.pause ? show : hide)(pauseWrapper);
  }
  const pauseBtn = document.getElementById("fuzz.pause");
  if (pauseBtn) {
    (activeButtons.pause ? show : hide)(pauseBtn);
    if (disabled) {
      pauseBtn.removeAttribute("disabled");
    }
  }

  const retestWrapper = document.getElementById("fuzzRetestWrapper");
  if (retestWrapper) {
    (activeButtons.retest ? show : hide)(retestWrapper);
  }
  const retestBtn = document.getElementById("fuzz.retest");
  if (retestBtn) {
    (activeButtons.retest ? show : hide)(retestBtn);
    if (disabled) {
      retestBtn.setAttribute("disabled", "true");
    } else {
      retestBtn.removeAttribute("disabled");
    }
  }

  const continueWrapper = document.getElementById("fuzzContinueWrapper");
  if (continueWrapper) {
    (activeButtons.continue ? show : hide)(continueWrapper);
  }
  const continueBtn = document.getElementById("fuzz.continue");
  if (continueBtn) {
    (activeButtons.continue ? show : hide)(continueBtn);
    if (disabled) {
      continueBtn.setAttribute("disabled", "true");
    } else {
      continueBtn.removeAttribute("disabled");
    }
  }

  const clearWrapper = document.getElementById("fuzzClearWrapper");
  if (clearWrapper) {
    (activeButtons.clear ? show : hide)(clearWrapper);
  }

  const addWrapper = document.getElementById("fuzzAddWrapper");
  if (addWrapper) {
    (activeButtons.add ? show : hide)(addWrapper);
  }

  const coverageWrapper = document.getElementById("fuzzCoverageWrapper");
  if (coverageWrapper) {
    (activeButtons.coverage ? show : hide)(coverageWrapper);
  }

  const optionsWrapper = document.getElementById("fuzzOptionsWrapper");
  if (optionsWrapper) {
    (activeButtons.options ? show : hide)(optionsWrapper);
  }
} // fn: updateButtonStates()

/**
 * Clears all table bodies, headers, and badges.
 */
function clearGrids(): void {
  gridTypes.forEach((type) => {
    data[type] = [];
    const thead = document.getElementById(`fuzzResultsGrid-${type}-thead`);
    const tbody = document.getElementById(`fuzzResultsGrid-${type}-tbody`);
    if (thead) thead.innerHTML = "";
    if (tbody) tbody.innerHTML = "";
    const tab = document.getElementById(`tab-${type}`);
    if (tab) {
      hide(tab);
      const badge = tab.querySelector("vscode-badge");
      if (badge) badge.textContent = "0";
    }
    const view = document.getElementById(`view-${type}`);
    if (view) hide(view);
  });
  const tabStrip = document.getElementById("fuzzResultsTabStrip");
  if (tabStrip) {
    tabStrip.innerHTML = "";
  }
} // fn: clearGrids()

/**
 * Fills the result grids and tab views from resultsData.
 */
function fillGrids(): void {
  // Clear any existing grid rows
  gridTypes.forEach((type) => {
    data[type] = [];
    const thead = document.getElementById(`fuzzResultsGrid-${type}-thead`);
    const tbody = document.getElementById(`fuzzResultsGrid-${type}-tbody`);
    if (thead) thead.innerHTML = "";
    if (tbody) tbody.innerHTML = "";
  });

  if (!resultsData || !resultsData.results || !resultsData.results.length) {
    return;
  }

  // Calculate maximum number of arguments present in the data
  let dataInputColCount = 0;
  for (const e of resultsData.results) {
    if (e.input.length > dataInputColCount) {
      dataInputColCount = e.input.length;
    }
  }

  // An empty input set containing the maximum number
  // of arguments present in the data.
  const emptyInputs: Record<string, string> = {};
  for (let i = 0; i < dataInputColCount; i++) {
    emptyInputs[
      `input: ${putInputCols[i] ?? "?".repeat(i - putInputCols.length + 1)}`
    ] = "(no input)";
  }

  // Loop over each result
  let idx = 0;
  for (const e of resultsData.results) {
    // Indicate which tests are pinned
    const pinned = { [pinnedLabel]: !!e.pinned };
    const id = { [idLabel]: idx++ };

    // Input Source
    const inputSrc: Exclude<FuzzValueOrigin, { type: "transformer" }> =
      getBaseOrigin(e.input.length ? e.input[0].origin : { type: "unknown" });
    let src: { [srcLabel]: string };
    switch (inputSrc.type) {
      case "unknown":
        src = { [srcLabel]: "n/a" };
        break;
      case "user":
        src = { [srcLabel]: "usr" };
        break;
      case "put":
        src = { [srcLabel]: "pgm" };
        break;
      case "generator":
        switch (inputSrc.generator) {
          case "AiInputGenerator":
            src = { [srcLabel]: "ai" };
            break;
          case "MutationInputGenerator":
            src = { [srcLabel]: "mut" };
            break;
          case "RandomInputGenerator":
            src = { [srcLabel]: "rnd" };
            break;
          case "UserInputGenerator":
            src = { [srcLabel]: "usr" };
            break;
          default:
            throw new Error(
              `Unexpected FuzzValueOrigin generator at input# ${idx}: ${JSONN.stringify(
                inputSrc
              )}`
            );
        }
        break;
      default:
        throw new Error(
          `Unexpected FuzzValueOrigin at input# ${idx}: ${JSONN.stringify(
            inputSrc
          )}`
        );
    }

    // Implicit validation result
    const passedImplicit = resultsData.env.options.useImplicit
      ? { [implicitLabel]: e.passedImplicit }
      : {};

    // Human validation expectation and result
    const passedHuman = resultsData.env.options.useHuman
      ? { [correctLabel]: e.passedHuman }
      : {};
    const expectedOutput = resultsData.env.options.useHuman
      ? { [expectedLabel]: e.expectedOutput }
      : {};

    // Property validator summary ("pass" if passed all validator functions)
    const passedValidator = resultsData.env.options.useProperty
      ? { [validatorLabel]: e.passedValidator }
      : {};

    // Result for each property validator ("pass" if passed)
    const validatorFns: Record<string, Judgment> = {};
    e.passedValidators.forEach((j, i) => {
      validatorFns[validators[i]] = j;
    });

    // Name each input argument and make it clear which inputs were not provided
    // (i.e., it was optional). Otherwise, translate & display the value.
    const inputs: Record<string, string> = { ...emptyInputs };
    e.input.forEach((input, i) => {
      inputs[
        `input: ${putInputCols[i] ?? "?".repeat(i - putInputCols.length + 1)}`
      ] =
        input.value === undefined
          ? "(no input)"
          : ValueMapper.toLang(lang, input.value);
    });

    // There are 0-1 outputs: if an output is present, just name it `output`
    // and make it clear which outputs are undefined. Otherwise, stringify
    // the value for display.
    const outputs: Record<string, string> = {};
    e.output.forEach((o) => {
      outputs[`output`] =
        o.value === undefined ? "undefined" : ValueMapper.toLang(lang, o.value);
    });
    if (e.harnessErrors && e.harnessErrors.length > 0) {
      const err = e.harnessErrors[0];
      outputs[`output`] =
        err.display ?? `(${err.fnName} ${err.kind}) ${err.message}`;
    } else if (e.exception) {
      outputs[`output`] =
        e.exceptionDisplay ?? "(exception) " + e.exceptionMessage;
    }
    if (e.timeout) {
      outputs[`output`] = "(timeout)";
    }
    if (e.skipped) {
      outputs[`output`] = e.skipReason ?? "(none provided)";
    }

    // Toss each result into the appropriate grid
    if (e.category === "failure" || e.category === "skip") {
      data[e.category].push({
        ...id,
        ...src,
        ...inputs,
        ...outputs,
      });
    } else {
      data[e.category].push({
        ...id,
        ...src,
        ...inputs,
        ...outputs,
        ...passedImplicit,
        ...passedValidator,
        ...validatorFns,
        ...passedHuman,
        ...pinned,
        ...expectedOutput,
      });
    }
  } // for each result

  // Update badges on tabs and tab visibility
  const resultSummary: Record<string, number> =
    viewState?.resultSummary ?? cast<Record<string, number>>({});

  gridTypes.forEach((type) => {
    const count = resultSummary[type] ?? data[type].length;
    resultSummary[type] = count;
  });

  renderResultTabs(resultSummary);

  // Fill the grids with data
  gridTypes.forEach((type) => {
    if (data[type].length) {
      const thead = getElementByIdOrThrow(`fuzzResultsGrid-${type}-thead`);
      const tbody = getElementByIdWithTypeOrThrow(
        `fuzzResultsGrid-${type}-tbody`,
        HTMLTableSectionElement
      );

      // Render the header row
      const hRow = thead.appendChild(document.createElement("tr"));
      Object.keys(data[type][0]).forEach((k) => {
        if (hiddenColumns.indexOf(k) !== -1) {
          // noop (hidden)
        } else if (k === pinnedLabel) {
          const cell = hRow.appendChild(document.createElement("th"));
          cell.classList.add("colorColumn", "fuzzGridCellPinned", "clickable");
          cell.id = type + "-" + pinnedLabel;
          cell.innerHTML = /* html */ `
            <span class="tooltipped tooltipped-sw" aria-label="Include in persistent test suite?">
              <span class="codicon codicon-pinned"></span>
            </span>`;
          cell.addEventListener("click", () => {
            handleColumnSort(type, k, tbody, true);
          });
        } else if (k === implicitLabel) {
          if (resultsData.env.options.useImplicit) {
            const heuristicValidatorDescription =
              getElementByIdOrThrow("fuzz-useImplicit").parentElement
                ?.ariaLabel;
            const cell = hRow.appendChild(document.createElement("th"));
            cell.id = type + "-" + implicitLabel;
            cell.classList.add("colorColumn", "clickable");
            cell.innerHTML = /* html */ `
            <span class="tooltipped tooltipped-s" aria-label="${heuristicValidatorDescription}">
              <span class="codicon codicon-debug"></span>
            </span>`;
            cell.addEventListener("click", () => {
              handleColumnSort(type, k, tbody, true);
            });
          }
        } else if (k === validatorLabel) {
          if (resultsData.env.options.useProperty) {
            const cell = hRow.appendChild(document.createElement("th"));
            cell.id = type + "-" + validatorLabel;
            cell.classList.add("colorColumn", "clickable");
            if (validators.length > 1) {
              cell.style.paddingRight = "3px";
            }
            cell.innerHTML = /* html */ `
              <span class="tooltipped tooltipped-sw" aria-label="${
                validators.length < 2
                  ? "Property validator"
                  : "Property validator summary"
              }">
                <span class="codicon codicon-hubot"></span>
              </span>`;
            cell.id = type + "-" + k;
            cell.addEventListener("click", () => {
              handleColumnSort(type, k, tbody, true);
            });
          }
        } else if (validators.indexOf(k) !== -1) {
          if (resultsData.env.options.useProperty && validators.length > 1) {
            if (validators.indexOf(k) === 0) {
              const expandCell = hRow.appendChild(document.createElement("th"));
              expandCell.innerHTML = /* html */ `
              <span class="tooltipped tooltipped-sw" aria-label="Expand">
                <span class="codicon codicon-chevron-right"></span>
              </span>`;
              expandCell.id = type + "-" + expandLabel;
              expandCell.classList.add("expandCollapseColumn", "clickable");
              if (columnSortOrders[type][expandLabel] !== "asc") {
                expandCell.classList.add("hidden");
              }
              expandCell.addEventListener("click", () => {
                toggleExpandColumn(type);
              });
            }
            const cell = hRow.appendChild(document.createElement("th"));
            cell.classList.add("colorColumn", "clickable");
            cell.innerHTML = /* html */ `
              <span class="tooltipped tooltipped-sw" aria-label="${k}">
                <span class="codicon codicon-hubot" style="font-size: 1em;"></span>
              </span>`;
            cell.id = type + "-" + k;
            cell.style.paddingLeft = "0px";
            cell.style.paddingRight = "0px";
            if (validators.indexOf(k) === 0) {
              cell.style.paddingLeft = "16px";
              cell.style.paddingRight = "6px";
            }
            if (columnSortOrders[type][expandLabel] === "asc") {
              cell.classList.add("hidden");
            }
            cell.addEventListener("click", () => {
              handleColumnSort(type, k, tbody, true);
            });
            if (validators.indexOf(k) === validators.length - 1) {
              const collapseCell = hRow.appendChild(
                document.createElement("th")
              );
              collapseCell.innerHTML = /* html */ `
              <span class="tooltipped tooltipped-sw" aria-label="Collapse">
                <span class="codicon codicon-chevron-left" style=""></span>
              </span>`;
              if (columnSortOrders[type][expandLabel] === "asc") {
                collapseCell.classList.add("hidden");
              }
              collapseCell.id = type + "-" + collapseLabel;
              collapseCell.classList.add("expandCollapseColumn", "clickable");
              collapseCell.addEventListener("click", () => {
                toggleExpandColumn(type);
              });
            }
          }
        } else if (k === correctLabel) {
          const cell = hRow.appendChild(document.createElement("th"));
          cell.classList.add("colorColumn", "clickable");
          cell.id = type + "-" + correctLabel;
          cell.innerHTML = /* html */ `
            <span class="tooltipped tooltipped-sw" aria-label="Human validator">
              <span class="codicon codicon-person" id="humanIndicator"></span>
            </span>`;
          cell.colSpan = 2;
          cell.addEventListener("click", () => {
            handleColumnSort(type, k, tbody, true);
          });
        } else if (k === srcLabel) {
          const cell = hRow.appendChild(document.createElement("th"));
          const label = k;
          cell.id = type + "-" + k;
          cell.classList.add("clickable", `tableCol-${k.replace(" ", "")}`);
          cell.innerHTML = /*html*/ `
            <span class="tooltipped tooltipped-se" aria-label="Input source: Random, Mutation, AI, User">
              <strong>${htmlEscape(label)}</strong>
            </span>`;
          cell.addEventListener("click", () => {
            handleColumnSort(type, k, tbody, true);
          });
        } else {
          const cell = hRow.appendChild(document.createElement("th"));
          const label =
            type === "failure" && k === "output"
              ? "exception"
              : type === "skip" && k === "output"
                ? "reason"
                : k;
          cell.id = type + "-" + k;
          cell.classList.add("clickable", `tableCol-${k.replace(" ", "")}`);
          cell.innerHTML = `<strong>${htmlEscape(label)}</strong>`;
          cell.addEventListener("click", () => {
            handleColumnSort(type, k, tbody, true);
          });
        }
      });

      // Initial sort, according to columnSortOrders
      const cols = Object.keys(data[type][0]);
      for (let i = 0; i < Object.keys(data[type][0]).length; ++i) {
        const col = cols[i];
        const cell = document.getElementById(type + "-" + col);
        if (!(col in hiddenColumns) && cell !== null) {
          if (!(cell instanceof HTMLTableCellElement)) {
            throw new Error("cell not HTMLTableCellElement");
          }
          const sortOrder = columnSortOrders[type][col];
          if (
            sortOrder === FuzzSortOrder.asc ||
            sortOrder === FuzzSortOrder.desc
          ) {
            handleColumnSort(type, col, tbody, false);
          }
        }
      }

      drawTableBody({ type, tbody, isClicking: false });
    }
  });

  // Activate appropriate tab
  const tabStrip = document.querySelector("#fuzzResultsTabStrip");
  const allTabs = document.querySelectorAll(
    `.fuzzResults #fuzzResultsTabStrip vscode-panel-tab`
  );
  if (tabStrip && allTabs.length > 0) {
    let activeTab: Element | null = null;
    if (viewState.focusInput) {
      activeTab = document.getElementById(`tab-${viewState.focusInput[0]}`);
    }
    if (
      !activeTab &&
      lastResultsTabClicked &&
      document.getElementById(lastResultsTabClicked.id)
    ) {
      activeTab = document.getElementById(lastResultsTabClicked.id);
    }
    if (!activeTab) {
      for (const t of gridTypes) {
        if ((resultSummary[t] ?? data[t].length) > 0) {
          activeTab = document.getElementById(`tab-${t}`);
          break;
        }
      }
    }
    if (!activeTab) {
      activeTab = document.getElementById("tab-runInfo");
    }
    if (activeTab) {
      syncResultsTabsAndPanels(tabStrip, allTabs, activeTab);
    }
  }

  // Toast if needed
  if (viewState.focusInput) {
    const toastResult = viewState.focusInput;
    if (
      Array.isArray(toastResult) &&
      toastResult.length === 2 &&
      typeof toastResult[0] === "string" &&
      typeof toastResult[1] === "number"
    ) {
      scrollAndToastResult(
        toastResult[1].toString(),
        `tab-${toastResult[0]}`,
        "Input added and tested"
      );
    }
  }
} // fn: fillGrids()

/**
 * Toggles whether more fuzzer options are shown.
 */
function toggleFuzzOptions() {
  toggleHidden(getElementByIdOrThrow("fuzzOptions"));
  toggleHidden(getElementByIdOrThrow("fuzz.options.open"));
  toggleHidden(getElementByIdOrThrow("fuzz.options.close"));

  // Refresh the list of validators
  handleGetListOfValidators();
} // fn: toggleFuzzOptions()

/**
 * Toggles whether add test case options are shown.
 */
function toggleAddTestInputOptions() {
  toggleHidden(getElementByIdOrThrow("fuzz.addTestInputOptions.open"));
  toggleHidden(getElementByIdOrThrow("fuzz.addTestInputOptions.close"));

  const fuzzAddTestInputOptionsPane = getElementByIdOrThrow(
    "fuzzAddTestInputOptions-pane"
  );
  if (isHidden(fuzzAddTestInputOptionsPane)) {
    toggleHidden(fuzzAddTestInputOptionsPane);
    getElementByIdOrThrow("addInputArg-0-value").focus();
  } else {
    toggleHidden(fuzzAddTestInputOptionsPane);
  }
} // fn: toggleAddTestInputOptions

/**
 * Add custom test input to the test results table.
 */
function handleAddTestInput() {
  const overrides = getConfigFromUi();
  overrides.input = getInputValues();

  // Return if the inputs are unavaiable
  if (!overrides.input) {
    return;
  }

  // Only call the fuzzer if the input is not already in the grid
  const tick = resultsData.results.findIndex(
    (r) =>
      JSONN.stringify(r.input.map((i) => i.value)) ===
      JSONN.stringify(overrides.input?.map((i) => i.value))
  );
  if (tick === -1) {
    // Call the extension to test this one input
    const message: FuzzPanelMessageFromWebView = {
      command: "fuzz.addTestInput",
      json: JSONN.stringify(overrides),
    };
    postToController(message);
  } else {
    // Input already in the grid. Hide the add input pane.
    toggleAddTestInputOptions();

    // Switch to the tab containing the value, scroll, and toast
    scrollAndToastResult(
      tick.toString(),
      `tab-${resultsData.results[tick].category}`,
      "Input previously added &amp; tested"
    );
  }
} // fn: handleAddTestInputCase

/**
 * Toggle the display of the code coverage heatmap
 */
function handleToggleCoverageHeatmap() {
  toggleHidden(getElementByIdOrThrow("fuzz.coverage.show"));
  toggleHidden(getElementByIdOrThrow("fuzz.coverage.hide"));
  const showingCoverage = isHidden(getElementByIdOrThrow("fuzz.coverage.show"));

  // Show or hide the coverage stale warning
  (coverageHeatmapIsStale && showingCoverage ? show : hide)(
    getElementByIdOrThrow("fuzzWarnings.coverage.stale")
  );

  // Show or hide the coverage decorations
  const message: FuzzPanelMessageFromWebView = {
    command: `fuzz.coverage.${showingCoverage ? "show" : "hide"}`,
  };
  postToController(message);
} // fn: handleToggleCoverageHeatmap

/**
 * Gets a single input value.
 *
 * Note: Also maintains the error state of the input fields.
 *
 * @returns an `ArgValueTypeWrapped` if successful, undefined otherwise
 */
function getInputValues(): ArgValueTypeWrapped[] | undefined {
  const inputs: ArgValueTypeWrapped[] = [];
  let errors = false;

  for (let i = 0; document.getElementById(`addInputArg-${i}-value`); i++) {
    const e = getElementByIdOrThrow(`addInputArg-${i}-value`);
    const message = getElementByIdOrThrow(`addInputArg-${i}-message`);
    const unparsedValue = getControlStringValue(e);
    try {
      e.classList.remove("classErrorCell");
      message.classList.remove("expectedOutputErrorMessage");
      message.innerHTML = "";
      // Attempt to parse & add the input value
      inputs.push({
        tag: "ArgValueTypeWrapped",
        value:
          unparsedValue === null ||
          //unparsedValue === "undefined" ||
          unparsedValue === ""
            ? undefined
            : ValueMapper.fromLang(lang, unparsedValue),
      });
    } catch (_err) {
      // Error feedback
      e.classList.add("classErrorCell");
      message.classList.add("expectedOutputErrorMessage");
      message.innerHTML = " (invalid value)";
      errors = true;
    }
  }

  const testButton = getElementByIdOrThrow("fuzz.addTestInput");
  if (errors) {
    testButton.setAttribute("disabled", "true");
    return undefined;
  } else {
    testButton.removeAttribute("disabled");
    return inputs;
  }
} // fn: getInputValue

/**
 * Scrolls to a particular id and switches tabs if needed.
 *
 * @param `id` element id to scroll to
 * @param `tab` optional tab id to switch to
 */
function scrollAndToastResult(
  id: string,
  tabId?: string,
  message?: string
): void {
  setTimeout(async () => {
    // click the tab if needed
    if (tabId) {
      getElementByIdOrThrow(tabId).click();
    }
    setTimeout(async () => {
      const focusRow = getElementByIdOrThrow(id);

      // Scroll to the row
      focusRow.scrollIntoView({
        behavior: "smooth",
        block: "center",
      });

      setTimeout(async () => {
        // Throb the row
        focusRow.classList.add("focus");
        setTimeout(async () => {
          focusRow.classList.remove("focus");
        }, 4000);

        // If we have a message, show it on a snackbar
        if (message) {
          setTimeout(async () => {
            // Create the snackbar
            const snackbarRoot = getElementByIdOrThrow("snackbarRoot");
            const snackbar = document.createElement("div");
            snackbar.classList.add("snackbar");
            snackbarRoot.parentElement?.append(snackbar);

            // Add the message
            snackbar.innerHTML = `<big>${message}</big>`;

            // Position the snackbar above the row & display it
            const focusRowTop =
              focusRow.getBoundingClientRect().top + window.scrollY;
            snackbar.style.top = `${focusRowTop - snackbar.clientHeight - 5}px`;
            snackbar.classList.add("snackbarShow");

            // Remove the snackbar after 4s
            setTimeout(async () => {
              snackbar.remove();
            }, 4000);
          });
        }
      });
    });
  });
} // scrollAndToast

/**
 * Toggles whether interesting inputs are shown
 */
function toggleInterestingInputs(e?: Event): void {
  if (e) {
    e.preventDefault();
  }
  const showSpan = document.getElementById(
    "fuzz.options.interesting.inputs.show"
  );
  const hideSpan = document.getElementById(
    "fuzz.options.interesting.inputs.hide"
  );
  const table = document.getElementById("fuzz.options.interesting.inputs");
  if (showSpan) toggleHidden(showSpan);
  if (hideSpan) toggleHidden(hideSpan);
  if (table) toggleHidden(table);
} // fn: toggleInterestingInputs

/**
 * Sets whether the argument should generate inputs
 *
 * @param vsCodeCheckbox the checkbox that was clicked
 * @param isChecked whether the checkbox is checked
 */
function setIsNoInput(vsCodeCheckbox: Element, isChecked: boolean) {
  const checkboxWrapper = vsCodeCheckbox.parentElement;
  if (!checkboxWrapper || !(checkboxWrapper instanceof HTMLDivElement)) {
    throw new Error("invalid checkboxWrapper");
  }
  const thisArg = vsCodeCheckbox.parentElement.parentElement;
  if (!thisArg) {
    throw new Error("invalid thisArg");
  }

  // Fade/un-fade the arg (except the checkbox wrapper)
  thisArg.querySelectorAll(":scope > div").forEach((child: Element) => {
    if (child !== checkboxWrapper) {
      if (isChecked) {
        child.classList.remove("faded");
      } else {
        child.classList.add("faded");
      }
    }
  });
  // Hide/Show the arg settings
  thisArg
    .querySelectorAll(
      ":scope > .argDef-type, :scope > .argDef-array, :scope > .argDef-preClose"
    )
    .forEach((child: Element) => {
      (isChecked ? show : hide)(child);
    });
  // Hide/Show the ellipsis
  thisArg
    .querySelectorAll(":scope > .argDef-name > .argDef-ellipsis")
    .forEach((child: Element) => {
      (isChecked ? hide : show)(child);
    });
} // fn: setIsNoInput()

/**
 * Toggles whether a test is pinned for CI and the next test run.
 *
 * @param id offset of test in resultsData
 * @param type grid type (e.g., passed, invalid)
 * @param data the back-end data structure
 */
function handlePinToggle(id: number, type: FuzzResultCategory) {
  const index = data[type].findIndex((element) => element.id === id);
  if (index <= -1) throw new Error("invalid id");

  // Get the control that was clicked
  const button = getElementByIdWithTypeOrThrow(
    `fuzzSaveToggle-${id}`,
    HTMLTableCellElement
  );

  // Are we pinning or unpinning the test?
  const pinning = button.innerHTML === pinState.htmlPin;
  data[type][index][pinnedLabel] = pinning;

  // Get the test data for the test case
  const testCase: FuzzPinnedTest = {
    input: resultsData.results[id].input,
    output: resultsData.results[id].output,
    pinned: Boolean(data[type][index].pinned),
  };
  if (data[type][index].expectedOutput) {
    testCase.expectedOutput = data[type][index].expectedOutput;
  }

  // Send the request to the extension
  const msg: FuzzPanelPinMessage = {
    id,
    test: testCase,
  };
  window.setTimeout(() => {
    const message: FuzzPanelMessageFromWebView = {
      command: pinning ? "test.pin" : "test.unpin",
      json: JSONN.stringify(msg),
    };
    postToController(message);

    // Update the control state
    if (pinning) {
      button.innerHTML = pinState.htmlPinned;
      button.className = pinState.classPinned;
      button.setAttribute("aria-label", "pinned");
    } else {
      button.innerHTML = pinState.htmlPin;
      button.className = pinState.classPin;
      button.setAttribute("aria-label", "pin");
    }
  });
} // fn: handlePinToggle()

/**
 * Toggles the correct icons on or off (check mark, X mark, question mark).
 *
 * @param button icon that was clicked
 * @param row current row
 * @param type e.g. bad output, passed
 * @param tbody table body for 'type'
 * @param cell1 check icon
 * @param cell2 error icon
 */
function handleCorrectToggle(
  button: HTMLTableCellElement,
  row: HTMLTableRowElement,
  type: FuzzResultCategory,
  tbody: HTMLTableSectionElement,
  cell1: HTMLTableCellElement,
  cell2: HTMLTableCellElement
) {
  const idStr = row.getAttribute("id");
  if (idStr === null) {
    throw new Error("no id");
  }
  const id = parseInt(idStr, 10);
  const index = data[type].findIndex((element) => element.id === id);
  if (index <= -1) throw new Error("invalid id");

  // Change the state of the correct icon that was clicked
  // Only one icon should be selected at a time; if an icon is turned on, all
  // others should be turned off
  if (button.classList.contains(correctState.classCheckOn)) {
    // clicking check off
    button.className = correctState.classCheckOff;
    button.setAttribute("onOff", "false");
    data[type][index][correctLabel] = "unknown";
    // delete saved expected value
    delete data[type][index][expectedLabel];
  } else if (button.classList.contains(correctState.classErrorOn)) {
    // clicking error off
    button.className = correctState.classErrorOff;
    button.setAttribute("onOff", "false");
    data[type][index][correctLabel] = "unknown";
    // delete saved expected value
    delete data[type][index][expectedLabel];
  } else if (button.classList.contains(correctState.classCheckOff)) {
    // clicking check on
    button.className = correctState.classCheckOn;
    button.setAttribute("onOff", "true");
    data[type][index][correctLabel] = "pass";
    // turn others off
    cell2.className = correctState.classErrorOff;
    cell2.setAttribute("onOff", "false");
    //save expected output value
    if (resultsData.results[id].timeout) {
      data[type][index].expectedOutput = [
        {
          name: "0",
          offset: 0,
          isTimeout: true,
          value: undefined,
          origin: { type: "user" },
        },
      ];
    } else if (resultsData.results[id].exception) {
      data[type][index].expectedOutput = [
        {
          name: "0",
          offset: 0,
          isException: true,
          value: undefined,
          origin: { type: "user" },
        },
      ];
    } else {
      data[type][index][expectedLabel] = resultsData.results[id].output;
    }
  } else if (button.classList.contains(correctState.classErrorOff)) {
    // clicking error on
    button.className = correctState.classErrorOn;
    button.setAttribute("onOff", "true");
    data[type][index][correctLabel] = "fail";
    // turn others off
    cell1.className = correctState.classCheckOff;
    cell1.setAttribute("onOff", "false");
    // save expected output value
    data[type][index][expectedLabel] = resultsData.results[id].output;
  }

  // Remove any existing expected output row below this row
  const nextRow = row.nextElementSibling;
  if (
    nextRow &&
    (nextRow.classList.contains("classGetExpectedOutputRow") ||
      nextRow.classList.contains("classErrorExpectedOutputRow"))
  ) {
    nextRow.remove();
  }

  // If fail was clicked, show the expected output collection row
  if (data[type][index][correctLabel] === "fail") {
    handleExpectedOutput({
      type,
      row,
      tbody,
      isClicking: true,
      button,
    });
  }

  // Update overridden styling for implicit oracle in this row
  const isOverridden =
    (data[type][index][correctLabel] ?? "unknown") !== "unknown";
  row
    .querySelectorAll(
      "td span.codicon-circle-large, td span.codicon-pass, td span.codicon-error"
    )
    .forEach((sp) => {
      if (
        sp.parentElement &&
        !sp.parentElement.classList.contains("fuzzGridCellPinned")
      ) {
        if (isOverridden) {
          sp.classList.add("overridden");
        } else {
          sp.classList.remove("overridden");
        }
      }
    });

  cell1.classList.add("colGroupStart", "clickable");
  cell2.classList.add("colGroupEnd", "clickable");

  // Get the pinned state
  const isPinned = getElementByIdWithTypeOrThrow(
    `fuzzSaveToggle-${id}`,
    HTMLTableCellElement
  ).classList.contains(pinState.classPinned);

  // Build the test case for the back-end
  const msg: FuzzPanelPinMessage = {
    id,
    test: {
      input: resultsData.results[id].input,
      output: resultsData.results[id].output,
      pinned: isPinned,
      expectedOutput: data[type][index].expectedOutput,
    },
  };

  // Send the request to the extension
  window.setTimeout(() => {
    const message: FuzzPanelMessageFromWebView = {
      command: isPinned ? "test.pin" : "test.unpin",
      json: JSONN.stringify(msg),
    };
    postToController(message);
  });
} // fn: handleCorrectToggle

/**
 * Toggles the property validator expand and collapse options
 *
 * @param `type` grid type (`FuzzResultcategory`)
 */
function toggleExpandColumn(type: FuzzResultCategory) {
  const thead = getElementByIdWithTypeOrThrow(
    `fuzzResultsGrid-${type}-thead`,
    HTMLTableSectionElement
  );
  const tbody = getElementByIdWithTypeOrThrow(
    `fuzzResultsGrid-${type}-tbody`,
    HTMLTableSectionElement
  );

  const valIdx = getIdxInTableHeader(type + "-" + validators[0], thead.rows[0]); // idx of first custom validator in table header

  // Show or hide custom validator fn header
  for (const valName of validators) {
    toggleHidden(getElementByIdOrThrow(type + "-" + valName));
  }
  // Show or hide custom validator table cells
  for (const row of Array.from(tbody.rows)) {
    if (row.getAttribute("class") === "classErrorExpectedOutputRow") continue;
    for (let i = valIdx; i < valIdx + validators.length; ++i) {
      toggleHidden(row.cells[i]); // custom validator cell
    }
    toggleHidden(row.cells[valIdx - 1]); // expand column cell
    toggleHidden(row.cells[valIdx + validators.length]); // collapse column cell
  }

  // Show or hide twistie column headers (expand, collapse)
  toggleHidden(getElementByIdOrThrow(type + "-" + expandLabel));
  toggleHidden(getElementByIdOrThrow(type + "-" + collapseLabel));

  // Send message to extension to retain whether columns are expanded or hidden
  columnSortOrders[type][expandLabel] =
    columnSortOrders[type][expandLabel] === "desc"
      ? FuzzSortOrder.asc
      : FuzzSortOrder.desc;
  const message: FuzzPanelMessageFromWebView = {
    command: "columns.sorted",
    json: JSONN.stringify(columnSortOrders),
  };
  postToController(message);
} // fn: toggleExpandColumn

/**
 * Handles clicks on result tabs.
 *
 * @param resultsTabStrip Tabstrip container element
 * @param tab The clicked tab element
 */
function onResultsTabClicked(resultsTabStrip: Element, tab: Element): void {
  const htmlElement = document.querySelector("html");
  if (!htmlElement) {
    throw new Error("Cannot find html element");
  }
  const tabs = resultsTabStrip.querySelectorAll("vscode-panel-tab");
  if (!lastResultsTabClicked) {
    lastResultsTabClicked = tab;
  }
  const lastTabId = lastResultsTabClicked.id.replace("tab-", "");
  const lastGridId = lastResultsTabClicked.id.replace(
    "tab-",
    "fuzzResultsGrid-"
  );
  const lastGridElement = document.querySelector(`#${lastGridId}`);

  const headingCollapsed = lastGridElement
    ? lastGridElement.getBoundingClientRect().top <
      resultsTabStrip.getBoundingClientRect().bottom
    : resultsTabStrip.getBoundingClientRect().top < 0;

  if (headingCollapsed) {
    tabScrollPosition[lastTabId] = htmlElement.scrollTop;
  } else {
    delete tabScrollPosition[lastTabId];
  }

  syncResultsTabsAndPanels(resultsTabStrip, tabs, tab);

  const tabId = tab.id.replace("tab-", "");
  const gridId = tab.id.replace("tab-", "fuzzResultsGrid-");
  const viewId = tab.id.replace("tab-", "view-");
  const pos = tabScrollPosition[tabId];
  const gridElement = document.querySelector(`#${gridId}`);
  const gridHeadElement = document.querySelector(`#${gridId}-thead`);
  const viewElement = document.querySelector(`#${viewId}`);

  if (headingCollapsed) {
    if (pos) {
      htmlElement.scrollTo({ top: pos });
    } else if (gridElement && gridHeadElement) {
      htmlElement.scrollTo({
        top:
          gridElement.getBoundingClientRect().top -
          gridHeadElement.getBoundingClientRect().height -
          htmlElement.getBoundingClientRect().top +
          resultsTabStrip.getBoundingClientRect().top,
      });
    } else if (viewElement) {
      htmlElement.scrollTo({
        top:
          viewElement.getBoundingClientRect().top -
          htmlElement.getBoundingClientRect().top -
          resultsTabStrip.getBoundingClientRect().height,
      });
    }
  }
} // fn: onResultsTabClicked()

/**
 * Renders only the tabs that have results plus the Run Info tab.
 *
 * @param resultSummary Summary of counts per result category
 */
function renderResultTabs(resultSummary: Record<string, number>): void {
  const tabStrip = document.getElementById("fuzzResultsTabStrip");
  if (!tabStrip) return;

  const tabDefs: Array<{ id: string; name: string; hasGrid: boolean }> = [
    { id: "failure", name: "Testing Error", hasGrid: true },
    { id: "disagree", name: "Disagree", hasGrid: true },
    { id: "timeout", name: "Timeouts", hasGrid: true },
    { id: "exception", name: "Exceptions", hasGrid: true },
    { id: "badValue", name: "Failed", hasGrid: true },
    { id: "ok", name: "Passed", hasGrid: true },
    { id: "skip", name: "Skipped", hasGrid: true },
    { id: "runInfo", name: "Run Info", hasGrid: false },
  ];

  let html = "";
  tabDefs.forEach((e) => {
    const fallbackCount = isFuzzResultCategory(e.id)
      ? (data[e.id]?.length ?? 0)
      : 0;
    const count = resultSummary[e.id] ?? fallbackCount;
    if (!e.hasGrid || count > 0) {
      html += `<vscode-panel-tab id="tab-${e.id}">`;
      if (e.id === "runInfo") {
        html += `<div class="codicon codicon-info"></div>`;
      } else {
        html += `<span class="FuzzResultTabLabel">${e.name}</span>`;
      }
      if (e.hasGrid) {
        html += `<vscode-badge appearance="secondary">${count}</vscode-badge>`;
      }
      html += `</vscode-panel-tab><vscode-panel-view class="hidden"></vscode-panel-view>`;
    }
  });

  tabStrip.innerHTML = html;
} // fn: renderResultTabs()

/**
 * Syncs the tabs and panels so that only the pane for the
 * selected tab is shown. are displaying
 *
 * @param `clickedTab` the tab clicked
 */
function syncResultsTabsAndPanels(
  gridTabStrip: Element,
  gridTabs: NodeListOf<Element> | Element[],
  clickedTab: Element
) {
  lastResultsTabClicked = clickedTab;
  lastResultsTableShown = undefined;

  const gridPanels = document.querySelectorAll(`.fuzzResults .fuzzGridPanel`);
  gridTabStrip.setAttribute("activeId", clickedTab.id);
  gridTabs.forEach((tab) => {
    tab.setAttribute(
      "aria-selected",
      clickedTab.id === tab.id ? "true" : "false"
    );
  });
  const viewId = clickedTab.id.replace("tab-", "view-");
  const gridId = clickedTab.id.replace("tab-", "fuzzResultsGrid-");
  gridPanels.forEach((panel) => {
    if (panel.id === viewId) {
      show(panel);
      const table = document.querySelector(`#${gridId} table`);
      if (table) {
        lastResultsTableShown = table;
        // Bounce to set the tabstrip width to be the same as the visible table after the redraw
        window.setTimeout(() => {
          syncTabStripWidth(gridTabStrip, table);
        });
      }
    } else {
      hide(panel);
    }
  });
} // fn: syncResultsTabsAndPanels

/**
 * Sets the tabstrip width to be the same as a grid table
 *
 * @param `tabStrip` Tabstrip element to resize
 * @param `activeTable` Active grid table
 */
function syncTabStripWidth(tabStrip: Element, activeTable: Element) {
  tabStrip.setAttribute(
    "style",
    `width: ${activeTable.getBoundingClientRect().width}px; overflow-x: visible;`
  );
} // fn: syncTabStripWidth

/**
 * Sorts table based on a column (each column toggles between asc, desc, none).
 * The most recent column clicked has the highest precedence.
 * Uses stable sort, so previously sorted rows will not change unless they have to.
 *
 * @param `type`` (timeout, exception, badValue, ok, etc.)
 * @param `column` (ex: input:a, output, pin)
 * @param `tbody` table body
 * @param `isClicking` true if user clicked a column; false if an 'initial sort'
 */
function handleColumnSort(
  type: FuzzResultCategory, // tab
  column: string, // back-end column
  tbody: HTMLTableSectionElement, // front-end table for tab
  isClicking: boolean // true=user clicked on the sort button
) {
  // If the user clicked a column, updating the sort for that column
  if (isClicking) {
    updateSortOrders(type, column);
  }

  // Update the front-end column arrows
  updateColumnArrows(type);

  // Define sorting function:
  // Sort current column value based on sort order
  const sortFn = (
    rowA: Record<string, unknown>,
    rowB: Record<string, unknown>,
    thisCol: string
  ) => {
    let first = rowA;
    let second = rowB;
    const sortOrder = columnSortOrders[type][thisCol];
    if (sortOrder !== FuzzSortOrder.desc && sortOrder !== FuzzSortOrder.asc) {
      return 0; // no need to sort
    } else if (sortOrder === FuzzSortOrder.desc) {
      first = rowB;
      second = rowA;
    }

    const valA = first[thisCol];
    const valB = second[thisCol];

    // Determine type of object
    let aType: string;
    try {
      aType = typeof JSON.parse(String(valA));
    } catch (_error) {
      aType = "string";
    }
    // Save original strings (to break ties alphabetically)
    let aValStr = String(valA ?? "undefined");
    let bValStr = String(valB ?? "undefined");

    let compA: number;
    let compB: number;

    // How are we sorting?
    if (
      [correctLabel, implicitLabel, validatorLabel, ...validators].includes(
        thisCol
      )
    ) {
      // Special sort order for judgments
      compA = valA === "pass" ? 2 : valA === "fail" ? 1 : 0;
      compB = valB === "pass" ? 2 : valB === "fail" ? 1 : 0;
    } else {
      switch (aType) {
        case "number":
          // Sort numerically
          compA = Number(valA);
          compB = Number(valB);
          break;
        case "object":
          // Sort by length
          if (Array.isArray(valA)) {
            compA = valA.length;
            compB = Array.isArray(valB) ? valB.length : 0;
            // If numerical values, break ties based on number
            try {
              aValStr = String(JSON.parse(String(valA)));
              bValStr = String(JSON.parse(String(valB)));
            } catch (_error) {
              // noop; if not numerical, break ties alphabetically
            }
          } else if (valA !== null && typeof valA === "object") {
            compA = Object.keys(valA).length;
            compB =
              valB !== null && typeof valB === "object"
                ? Object.keys(valB).length
                : 0;
          } else {
            compA = 0;
            compB = 0;
          }
          break;
        default:
          // Sort as string by length, break ties alphabetically
          compA = String(valA ?? "").length;
          compB = String(valB ?? "").length;
          break;
      } // switch
    }
    // Compare values and sort
    if (compA === compB) {
      if (aValStr === bValStr) {
        return 0; // a = b
      } else if (aValStr > bValStr) {
        return 2; // break tie
      } else {
        return -2; // break tie
      }
    } else if (compA > compB) {
      return 2; // a > b
    } else {
      return -2; // a < b
    }
  }; // fn: sortFn()

  // Call sorting function:
  // Sort data in order of sort columns (next col is tiebreaker for current col)
  data[type].sort((a, b) => {
    for (const col of Object.keys(columnSortOrders[type])) {
      const result = sortFn(a, b, col);
      if (result !== 0) return result;
    }
    return 0; // a = b for all columns
  });

  // If sorting was user-initiated, re-render table contents
  // and send message to extension to persist the sort order
  if (isClicking) {
    drawTableBody({ type, tbody, isClicking: false });

    const message: FuzzPanelMessageFromWebView = {
      command: "columns.sorted",
      json: JSONN.stringify(columnSortOrders),
    };
    postToController(message);
  }
} // fn: handleColumnSort

/**
 * Respond to a user clicking a column by updating the column sort orders
 *
 * @param `type` (timeout, exception, badValue, ok)
 * @param `thisCol` the current column being sorted by
 */
function updateSortOrders(type: FuzzResultCategory, thisCol: string) {
  // Update sorting direction for the clicked column
  // Note: a missing column sort means "none"
  switch (
    thisCol in columnSortOrders[type]
      ? columnSortOrders[type][thisCol]
      : FuzzSortOrder.none
  ) {
    case FuzzSortOrder.asc:
      columnSortOrders[type][thisCol] = FuzzSortOrder.desc;
      break;
    case FuzzSortOrder.desc:
      delete columnSortOrders[type][thisCol]; // not present, meaning "none"
      break;
    case FuzzSortOrder.none:
      columnSortOrders[type][thisCol] = FuzzSortOrder.asc;
  }
} // fn: updateSortOrders

/**
 * Updates front-end column headings to match the current sort order
 *
 * @param `type` (timeout, exception, badValue, ok, etc.)
 */
function updateColumnArrows(type: FuzzResultCategory) {
  // Get the front-end column names
  const cols = Object.keys(data[type][0]);

  // Loop over the columns and update the arrows
  for (let i = 0; i < Object.keys(data[type][0]).length; ++i) {
    const col = cols[i]; // back-end column
    const cell = document.getElementById(type + "-" + col); // front-end column

    // Only process front-end columns
    if (cell !== null) {
      cell.classList.remove(
        "columnSortAsc",
        "columnSortDesc",
        "columnSortAscSmall",
        "columnSortDescSmall"
      );

      // A missing sort order means "none"
      const thisColSort =
        col in columnSortOrders[type]
          ? columnSortOrders[type][col]
          : FuzzSortOrder.none;

      // Add the appropriate arrow (small arrows for property validator columns)
      if (thisColSort !== FuzzSortOrder.none) {
        cell.classList.add(
          `columnSort${thisColSort === FuzzSortOrder.asc ? "Asc" : "Desc"}${validators.indexOf(col) === -1 ? "" : "Small"}`
        );
      }
    } // if
  } // for i
} // fn: updateColumnArrows

/**
 * Draw table body and fill in with values from data[type]. Add event listeners
 * for pinning, toggling correct icons
 *
 * @param `type` e.g. bad output, passed, etc
 * @param `tbody` table body element
 * @param `isClicking` bool `true` if user is clicking
 */
function drawTableBody({
  type,
  tbody,
  isClicking,
  button,
}: {
  type: FuzzResultCategory;
  tbody: HTMLTableSectionElement;
} & (
  | { isClicking: true; button: HTMLElement }
  | { isClicking: false; button?: undefined }
)) {
  // Clear table
  tbody.innerHTML = "";

  // For each entry in data[type]
  data[type].forEach((e) => {
    let id = -1;
    const row = tbody.appendChild(document.createElement("tr"));
    Object.keys(e).forEach((k) => {
      if (k === idLabel) {
        id = parseInt(String(e[k] ?? 0));
        row.setAttribute("id", `${id}`);
      } else if (hiddenColumns.indexOf(k) !== -1) {
        // noop (hidden)
      } else if (k === pinnedLabel) {
        const cell = row.appendChild(document.createElement("td"));
        // Add pin icon
        cell.className = e[k] ? pinState.classPinned : pinState.classPin;
        cell.classList.add("clickable");
        cell.id = `fuzzSaveToggle-${id}`;
        cell.setAttribute("aria-label", e[k] ? "pinned" : "pin");
        cell.innerHTML = e[k] ? pinState.htmlPinned : pinState.htmlPin;
        cell.addEventListener("click", (e) => {
          const currentTarget = e.currentTarget;
          if (
            currentTarget === null ||
            !("parentElement" in currentTarget) ||
            !currentTarget.parentElement ||
            !(currentTarget.parentElement instanceof HTMLElement)
          ) {
            throw new Error("Invalid event target");
          }
          const idStr = currentTarget.parentElement.getAttribute("id");
          if (idStr === null || isNaN(parseInt(idStr))) {
            throw new Error("Invalid event target");
          }
          handlePinToggle(parseInt(idStr), type);
        });
      } else if (k === implicitLabel) {
        if (resultsData.env.options.useImplicit) {
          const cell = row.appendChild(document.createElement("td"));
          const span = cell.appendChild(document.createElement("span"));
          // Fade the indicator if overridden by another validator
          if (
            (e[correctLabel] ?? "unknown") !== "unknown" ||
            (e[validatorLabel] ?? "unknown") !== "unknown"
          ) {
            span.classList.add("overridden");
          }
          if (e[k] === "unknown") {
            cell.classList.add("classUnknown", "colGroupStart", "colGroupEnd");
            span.classList.add("codicon", "codicon-circle-large");
            span.setAttribute("title", "undecided");
          } else if (e[k] === "pass") {
            cell.classList.add("classCheckOn", "colGroupStart", "colGroupEnd");
            span.classList.add("codicon", "codicon-pass");
            span.setAttribute("title", "passed");
          } else {
            cell.classList.add("classErrorOn", "colGroupStart", "colGroupEnd");
            span.classList.add("codicon", "codicon-error");
            span.setAttribute("title", "failed");
          }
        }
      } else if (k === validatorLabel) {
        if (resultsData.env.options.useProperty) {
          // Property validator column (summary)
          const cell = row.appendChild(document.createElement("td"));
          if (validators.length > 1) {
            cell.style.paddingRight = "0px"; // close to twistie column if multiple validators
          }
          if (e[k] === "unknown") {
            cell.classList.add("classUnknown", "colGroupStart", "colGroupEnd");
            const span = cell.appendChild(document.createElement("span"));
            span.classList.add("codicon", "codicon-circle-large");
            span.setAttribute("title", "undecided");
          } else if (e[k] === "pass") {
            cell.classList.add("classCheckOn", "colGroupStart", "colGroupEnd");
            const span = cell.appendChild(document.createElement("span"));
            span.classList.add("codicon", "codicon-pass");
            span.setAttribute("title", "passed");
          } else {
            cell.classList.add("classErrorOn", "colGroupStart", "colGroupEnd");
            const span = cell.appendChild(document.createElement("span"));
            span.classList.add("codicon", "codicon-error");
            span.setAttribute("title", "failed");
          }
        } // if useProperty
      } else if (validators.indexOf(k) !== -1) {
        // Individual validator columns and twistie columns
        if (resultsData.env.options.useProperty && validators.length > 1) {
          if (validators.indexOf(k) === 0) {
            // Empty cell for twistie column (expand)
            const emptyCell = row.appendChild(document.createElement("td"));
            emptyCell.classList.add("expandCollapseColumn");
            if (columnSortOrders[type][expandLabel] !== "asc") {
              emptyCell.classList.add("hidden"); // hide if currently expanded
            }
          }
          // Individual property validator column
          const cell = row.appendChild(document.createElement("td"));
          const span = cell.appendChild(document.createElement("span"));
          cell.style.textAlign = "right";
          if (e[k] === "unknown") {
            cell.classList.add("classUnknown", "colGroupStart", "colGroupEnd");
            span.classList.add("codicon", "codicon-circle-large");
            span.setAttribute("title", "undecided");
          } else if (e[k] === "pass") {
            cell.classList.add("classCheckOn", "colGroupStart", "colGroupEnd");
            span.classList.add("codicon", "codicon-pass", "overridden"); // Fade check mark for passed tests
            span.setAttribute("title", "passed");
          } else {
            cell.classList.add("classErrorOn", "colGroupStart", "colGroupEnd");
            span.classList.add("codicon", "codicon-error");
            span.setAttribute("title", "failed");
          }
          if (columnSortOrders[type][expandLabel] === "asc") {
            cell.classList.add("hidden"); // hide individual validator columns if currently collapsed
          } else {
            cell.classList.remove("hidden"); // show individual validator columns if currently expanded
          }
          if (validators.indexOf(k) === validators.length - 1) {
            // Empty cell for twistie column (collapse)
            const emptyCell = row.appendChild(document.createElement("td"));
            if (columnSortOrders[type][expandLabel] === "asc") {
              emptyCell.classList.add("hidden"); // hide if currently collapsed
            }
          }
        } // if useProperty and multiple validators
      } else if (k === correctLabel) {
        // Add check mark icon
        const cell1 = row.appendChild(document.createElement("td"));
        cell1.innerHTML = correctState.htmlCheck;
        cell1.setAttribute("correctType", "true");
        cell1.className = correctState.classCheckOff; // updated below
        cell1.setAttribute("onOff", "false"); // updated below

        // Add X mark icon
        const cell2 = row.appendChild(document.createElement("td"));
        cell2.innerHTML = correctState.htmlError;
        cell2.setAttribute("correctType", "false");
        cell2.className = correctState.classErrorOff; // updated below
        cell2.setAttribute("onOff", "false"); // updated below

        // Add event listeners
        cell1.addEventListener("click", () => {
          handleCorrectToggle(cell1, row, type, tbody, cell1, cell2);
        });
        cell2.addEventListener("click", () => {
          handleCorrectToggle(cell2, row, type, tbody, cell1, cell2);
        });

        // Update the front-end buttons to match the back-end state
        switch (e[k] ?? "unknown") {
          case "unknown":
            break;
          case "pass":
            cell1.className = correctState.classCheckOn;
            cell1.setAttribute("onOff", "true");
            handleExpectedOutput({
              type,
              row,
              tbody,
              ...(isClicking ? { isClicking, button } : { isClicking }),
            });
            break;
          case "fail":
            cell2.className = correctState.classErrorOn;
            cell2.setAttribute("onOff", "true");
            handleExpectedOutput({
              type,
              row,
              tbody,
              ...(isClicking ? { isClicking, button } : { isClicking }),
            });
            break;
        }
        cell1.classList.add("colGroupStart", "clickable");
        cell2.classList.add("colGroupEnd", "clickable");
      } else {
        const cell = row.appendChild(document.createElement("td"));
        cell.classList.add(
          `tableCol-${k.replace(" ", "")}`,
          `editorFont`,
          `preWrap`
        );
        if (e[k] === "(no input)") {
          cell.classList.add("noInput");
        }

        const span = cell.appendChild(document.createElement("span"));
        span.textContent = String(e[k] ?? "");

        if (k.startsWith("input: ") && id >= 0 && resultsData.results[id]) {
          const res = resultsData.results[id];
          const inputIndex = res.input.findIndex((_inp, i) => {
            const colKey = `input: ${putInputCols[i] ?? "?".repeat(i - putInputCols.length + 1)}`;
            return colKey === k;
          });
          if (inputIndex !== -1) {
            const inputEl = res.input[inputIndex];
            if (
              inputEl &&
              inputEl.origin &&
              inputEl.origin.type === "transformer"
            ) {
              const basis = inputEl.origin.basis;
              const originalWrapped = basis.value[inputIndex];
              const originalVal = originalWrapped
                ? originalWrapped.value
                : undefined;
              const origValueStr =
                originalVal === undefined
                  ? "(no input)"
                  : ValueMapper.toLang(lang, originalVal);

              const tooltipSpan = cell.appendChild(
                document.createElement("span")
              );
              tooltipSpan.classList.add("tooltipped", "tooltipped-s");
              const tooltipText = `Pre-transformed input: ${origValueStr}`;
              tooltipSpan.setAttribute("aria-label", tooltipText);
              tooltipSpan.style.marginLeft = "0.3em";

              const iconSpan = tooltipSpan.appendChild(
                document.createElement("span")
              );
              iconSpan.classList.add(
                "codicon",
                "codicon-replace",
                "editorFont"
              );
            }
          }
        }
      }
    });
  });
} //fn: drawTableBody()

/**
 * Checks if actual output matches expected output (based on correct icons selected).
 * If not, shows error message.
 * Assumes that either the check or error icon is selected.
 *
 * @param type e.g. bad output, passed
 * @param row row of tbody
 * @param tbody table body for 'type'
 */
function handleExpectedOutput({
  type,
  row,
  tbody,
  isClicking,
  button,
}: {
  type: FuzzResultCategory;
  row: HTMLTableRowElement;
  tbody: HTMLTableSectionElement;
} & (
  | { isClicking: true; button: HTMLElement }
  | { isClicking: false; button?: undefined }
)) {
  const idStr = row.getAttribute("id");
  if (idStr === null) {
    throw new Error("no id");
  }
  const id = parseInt(idStr, 10);
  let toggledId;
  if (isClicking) {
    if (!button.parentElement) {
      throw new Error("no parent element");
    }
    const toggledIdStr =
      button.parentElement.getAttribute("id") ?? // human validation X button
      button.getAttribute("rowId"); // expected value edit button
    if (toggledIdStr !== null) {
      toggledId = parseInt(toggledIdStr);
    }
  }

  const index = data[type].findIndex((element) => {
    return element.id === id;
  });
  if (index <= -1) {
    throw new Error("invalid id");
  }
  const correctType = data[type][index][correctLabel];

  // If actual output does not match expected output, show expected/actual output
  if (correctType === "fail") {
    const expectedRow = row.insertAdjacentElement(
      "afterend",
      document.createElement("tr")
    );
    if (expectedRow === null) {
      throw new Error("failed to create expected row");
    }
    const cell = expectedRow.appendChild(document.createElement("td"));
    cell.colSpan = getColCountForTable(type);

    if (isClicking && id === toggledId) {
      // If marked X and it's the row being clicked on, ask for expected output
      expectedRow.className = "classGetExpectedOutputRow";
      cell.innerHTML = expectedOutputHtml(id, index, type);

      // Event handler for text field
      const textField = getElementByIdOrThrow(`fuzz-expectedOutput${id}`);
      textField.addEventListener("change", () => {
        buildExpectedTestCase(id, type, index);
      });

      // Event handler for timeout radio button
      const radioTimeout = getElementByIdOrThrow(`fuzz-radioTimeout${id}`);
      radioTimeout.addEventListener("change", () =>
        buildExpectedTestCase(id, type, index)
      );

      // Event handler for exception radio button
      const radioException = getElementByIdOrThrow(`fuzz-radioException${id}`);
      radioException.addEventListener("change", () =>
        buildExpectedTestCase(id, type, index)
      );

      // Event handler for value radio button
      const radioValue = getElementByIdOrThrow(`fuzz-radioValue${id}`);
      radioValue.addEventListener("change", () => {
        if ("checked" in radioValue && radioValue.checked) {
          show(textField);
        } else {
          hide(textField);
        }
        buildExpectedTestCase(id, type, index);
      });

      // Event handler for ok button
      const okButton = getElementByIdOrThrow(`fuzz-expectedOutputOk${id}`);
      okButton.addEventListener("click", () => {
        // Build the test case from the expected output panel
        const testCase = buildExpectedTestCase(id, type, index);

        // If the test case is valid, save it & exit the screen
        if (testCase) {
          // Update the front-end data structure
          data[type][index][expectedLabel] = testCase.expectedOutput;

          // Back-end message
          const msg: FuzzPanelPinMessage = {
            id,
            test: testCase,
          };

          // Send the test case to the back-end
          window.setTimeout(() => {
            const message: FuzzPanelMessageFromWebView = {
              command: "test.pin",
              json: JSONN.stringify(msg),
            };
            postToController(message);
          });

          // Re-draw the expected output row again
          handleExpectedOutput({ type, row, tbody, isClicking: false });

          // Hide this panel that is collecting the expected output
          expectedRow.remove();
        }
      });

      // Bounce & give focus to the value field if the value radio is selected
      window.setTimeout(() => {
        if ("checked" in radioValue && radioValue.checked) {
          textField.focus();
        }
      });
    } else {
      // Marked X but not currently being edited; display expected output
      row.querySelector("td.tableCol-output")?.classList.add("classErrorCell"); // red wavy underline
      expectedRow.className = "classErrorExpectedOutputRow";

      // Display the expected outout
      const expectedOutput = data[type][index][expectedLabel];
      let expectedText;
      if (expectedOutput && expectedOutput.length) {
        if (expectedOutput[0].isTimeout) {
          expectedText = "timeout";
        } else if (expectedOutput[0].isException) {
          expectedText = "exception";
        } else {
          expectedText = `output: ${ValueMapper.toLang(lang, expectedOutput[0].value)}`;
        }
      } else {
        expectedText = "value: undefined";
      }
      cell.innerHTML = /* html */ `
        <div class="slightFade">
          <span class="codicon codicon-person"></span>
        </div>
        <div class="slightFade">
          <!-- expected ${expectedText}&nbsp; -->
          &nbsp; expected ${expectedText}&nbsp;
        </div>
        <div class="alignAsMidCell">
          <vscode-button id="fuzz-editExpectedOutput${id}" rowId="${row.id}" appearance="icon" aria-label="Edit">
            <span class="tooltipped tooltipped-n" aria-label="Edit">
              <span class="codicon codicon-edit"></span>
            </span>
          </vscode-button>
        </div>`;

      // Create event handler for edit click
      const editButton = getElementByIdOrThrow(`fuzz-editExpectedOutput${id}`);
      editButton.addEventListener("click", () => {
        toggleHidden(expectedRow);
        handleExpectedOutput({
          type,
          row,
          tbody,
          isClicking: true,
          button: editButton,
        });
      });
    }
  }
}

/**
 * HTML for X icon expected output row. Adds radio buttons for operator
 * type -- 'not equal' (default), 'equal'. Adds text field for expected output
 *
 * @param id id of row
 * @param index index in `data`
 * @param type e.g. bad output, passed
 */
function expectedOutputHtml(
  id: number,
  index: number,
  type: FuzzResultCategory
) {
  const expectedOutput = data[type][index][expectedLabel];
  let defaultOutput;

  if (expectedOutput && expectedOutput.length) {
    defaultOutput = expectedOutput[0];
  } else {
    defaultOutput = { value: "" };
  }

  const isValueAnnotation =
    !defaultOutput.isTimeout && !defaultOutput.isException;

  // prettier-ignore
  const html = /*html*/ `
    What is the expected ouput?
    <vscode-radio-group>
      <vscode-radio id="fuzz-radioException${id}" ${defaultOutput.isException ? " checked " : ""}>Exception</vscode-radio>
      <vscode-radio class="hidden" id="fuzz-radioTimeout${id}" ${defaultOutput.isTimeout ? " checked " : ""}>Timeout</vscode-radio>
      <vscode-radio id="fuzz-radioValue${id}" ${isValueAnnotation ? " checked " : ""}>Value:</vscode-radio>
    </vscode-radio-group> 
    <div>
      <vscode-text-field id="fuzz-expectedOutput${id}" class="${isValueAnnotation ? "" : "hidden"}" placeholder="Literal value (${lang})" value="${htmlEscape(ValueMapper.toLang(lang,defaultOutput.value))}"></vscode-text-field>
      <span><vscode-button id="fuzz-expectedOutputOk${id}" aria-label="ok" style="display: table-cell; vertical-align: top;">ok</vscode-button></span>
      <span id="fuzz-expectedOutputMessage${id}"></span>
    </div>
  `;
  return html;
}

/**
 * Builds a test case from the expected output panel
 *
 * @param id id of row
 * @param type e.g. bad output, passed
 * @param index index in `data`
 *
 * @returns test case object or undefined if the expected value is invalid
 */
function buildExpectedTestCase(
  id: number,
  type: FuzzResultCategory,
  index: number
): FuzzPinnedTest | undefined {
  const textField = getElementByIdOrThrow(`fuzz-expectedOutput${id}`);
  const radioTimeout = getElementByIdOrThrow(`fuzz-radioTimeout${id}`);
  const radioException = getElementByIdOrThrow(`fuzz-radioException${id}`);
  const radioValue = getElementByIdOrThrow(`fuzz-radioValue${id}`);
  const errorMessage = getElementByIdOrThrow(`fuzz-expectedOutputMessage${id}`);
  const okButton = getElementByIdOrThrow(`fuzz-expectedOutputOk${id}`);

  // Check if the expected value is valid
  const expectedValue = getControlStringValue(textField);
  let parsedExpectedValue: ArgValueType;
  try {
    // Attempt to parse the expected value
    parsedExpectedValue =
      expectedValue === null ||
      // expectedValue === "undefined" ||
      expectedValue === ""
        ? undefined
        : ValueMapper.fromLang(lang, expectedValue);
  } catch (_e) {
    // Only validate the value if we are doing a value check
    if ("checked" in radioValue && radioValue.checked) {
      // Indicate to the user that there is an error
      textField.classList.add("classErrorCell");
      errorMessage.classList.add("expectedOutputErrorMessage");
      errorMessage.innerHTML = "invalid; not saved";
      hide(okButton);

      // Return w/o saving
      return undefined;
    }
  }

  // Update the UI -- everything looks fine
  textField.classList.remove("classErrorCell");
  errorMessage.classList.remove("expectedOutputErrorMessage");
  errorMessage.innerHTML = "";
  show(okButton);

  // Build the expected output object
  const expectedOutput: FuzzIoElement = {
    name: "0",
    offset: 0,
    isTimeout: !!("checked" in radioTimeout && radioTimeout.checked),
    isException: !!("checked" in radioException && radioException.checked),
    value: parsedExpectedValue,
    origin: { type: "user" },
  };

  // Build & return the test case object
  return {
    input: resultsData.results[id].input,
    output: resultsData.results[id].output,
    pinned: Boolean(data[type][index].pinned),
    expectedOutput: [expectedOutput],
  };
} // fn: buildExpectedTestCase()

/**
 * Handles the fuzz.run button onClick() event: retrieves the fuzzer options
 * from the UI and sends them to the extension to start the fuzzer.
 */
function handleFuzzRun() {
  resetBusyStatus();
  clearBusyDots();
  const config = getConfigFromUi();
  setControlsDisabled(true);
  const message: FuzzPanelMessageFromWebView = {
    command: "fuzz.run",
    json: JSONN.stringify(config),
  };
  postToController(message);
} // fn: handleFuzzRun

/**
 * Handles the fuzz.continue button onClick() event: retrieves the fuzzer options
 * from the UI and sends them to the extension to start the fuzzer.
 */
function handleFuzzContinue() {
  resetBusyStatus();
  clearBusyDots();
  const config = getConfigFromUi();
  setControlsDisabled(true);
  const message: FuzzPanelMessageFromWebView = {
    command: "fuzz.continue",
    json: JSONN.stringify(config),
  };
  postToController(message);
} // fn: handleFuzzContinue

/**
 * Handles the fuzz.retest button onClick() event: retrieves the fuzzer options
 * from the UI and sends them to the extension to start the fuzzer.
 */
function handleFuzzRetest() {
  resetBusyStatus();
  clearBusyDots();
  const config = getConfigFromUi();
  setControlsDisabled(true);
  const message: FuzzPanelMessageFromWebView = {
    command: "fuzz.retest",
    json: JSONN.stringify(config),
  };
  postToController(message);
} // fn: handleFuzzRetest

/**
 * Handles the fuzz.clear button onClick() event: retrieves the fuzzer options
 * from the UI and sends them to the extension to clear the FuzzPanel
 */
function handleFuzzClear() {
  clearBusyDots();
  const message: FuzzPanelMessageFromWebView = {
    command: "fuzz.clear",
    json: JSONN.stringify(getConfigFromUi()),
  };
  postToController(message);
} // fn: handleFuzzClear

/**
 * Disable UI controls
 *
 * @param disableArr list of controls to disable
 */
function disableUiControls(disableArr: EventTarget[]): void {
  disableArr.forEach((e) => {
    if (e instanceof Element) {
      e.setAttribute("disabled", "true");
    }
  });
} // fn: disableUiControls

/**
 * Returns the on-screen fuzzer configuration.
 * Also disables controls in preparation for calling fuzzer.
 *
 * @returns FuzzPanelFuzzRunMessage containing the configuration
 */
function getConfigFromUi(): FuzzPanelFuzzRunMessage {
  const fuzzBase = "fuzz"; // Base html id name

  // Get input elements
  const RandomInputGeneratorEnabled = getElementByIdOrThrow(
    `${fuzzBase}-gen-RandomInputGenerator-enabled`
  );
  const MutationInputGeneratorEnabled = getElementByIdOrThrow(
    `${fuzzBase}-gen-MutationInputGenerator-enabled`
  );
  const AiInputGeneratorEnabled = getElementByIdOrThrow(
    `${fuzzBase}-gen-AiInputGenerator-enabled`
  );
  const UserInputGeneratorEnabled = getElementByIdOrThrow(
    `${fuzzBase}-gen-UserInputGenerator-enabled`
  );
  const CoverageMeasureEnabled = getElementByIdOrThrow(
    `${fuzzBase}-measure-CoverageMeasure-enabled`
  );
  const CoverageMeasureWeight = getElementByIdOrThrow(
    `${fuzzBase}-measure-CoverageMeasure-weight`
  );
  const FailedTestMeasureEnabled = getElementByIdOrThrow(
    `${fuzzBase}-measure-FailedTestMeasure-enabled`
  );
  const FailedTestMeasureWeight = getElementByIdOrThrow(
    `${fuzzBase}-measure-FailedTestMeasure-enabled`
  );

  // List of controls to disable while fuzzer is busy
  const disableArr = [
    getElementByIdOrThrow("fuzz.run"),
    document.getElementById("fuzz.addTestInput"), // may be null
    RandomInputGeneratorEnabled,
    MutationInputGeneratorEnabled,
    AiInputGeneratorEnabled,
    UserInputGeneratorEnabled,
    CoverageMeasureEnabled,
    CoverageMeasureWeight,
    FailedTestMeasureEnabled,
    FailedTestMeasureWeight,
  ].filter((e) => e !== null);

  // Helper: integer values
  const getIntValue = (e: string): number => {
    const item = getElementByIdOrThrow(fuzzBase + "-" + e);
    disableArr.push(item);
    const currentValue = getControlStringValue(item);
    if (currentValue === null) {
      throw new Error("current-value is null");
    }
    return Math.max(parseInt(currentValue), 0);
  };

  // Helper: boolean values boolean
  const getBooleanValue = (e: string): boolean => {
    const item = getElementByIdOrThrow(fuzzBase + "-" + e);
    disableArr.push(item);
    return (
      (item.getAttribute("value") ?? item.getAttribute("current-checked")) ===
      "true"
    );
  };

  // Last tab
  const lastTabRaw =
    document
      .getElementById("fuzzResultsTabStrip")
      ?.getAttribute("activeId")
      ?.replace("tab-", "") ?? undefined;
  const lastTab = isFuzzResultTab(lastTabRaw) ? lastTabRaw : undefined;

  // Fuzzer option overrides (from UI)
  const overrides: FuzzPanelFuzzRunMessage = {
    fuzzer: {
      maxTests: getIntValue("maxTests"),
      maxDupeInputs: getIntValue("maxDupeInputs"),
      maxFailures: getIntValue("maxFailures"),
      fnTimeout: getIntValue("fnTimeout"),
      suiteTimeout: getIntValue("suiteTimeout"),
      useImplicit: getBooleanValue("useImplicit"),
      useHuman: true, // always active
      useProperty: getBooleanValue("useProperty"),
      useTransformer: getBooleanValue("useTransformer"),
      measures: {
        CoverageMeasure: {
          enabled:
            (CoverageMeasureEnabled.getAttribute("value") ??
              CoverageMeasureEnabled.getAttribute("current-checked")) ===
            "true",
          weight: Math.min(
            Number(CoverageMeasureWeight.getAttribute("value")),
            1
          ),
        },
        FailedTestMeasure: {
          enabled:
            (FailedTestMeasureEnabled.getAttribute("value") ??
              FailedTestMeasureEnabled.getAttribute("current-checked")) ===
            "true",
          weight: Math.min(
            Number.parseFloat(
              FailedTestMeasureWeight.getAttribute("value") ?? "1"
            ),
            1
          ),
        },
      },
      generators: {
        RandomInputGenerator: {
          enabled:
            (RandomInputGeneratorEnabled.getAttribute("value") ??
              RandomInputGeneratorEnabled.getAttribute("current-checked")) ===
            "true",
        },
        MutationInputGenerator: {
          enabled:
            (MutationInputGeneratorEnabled.getAttribute("value") ??
              MutationInputGeneratorEnabled.getAttribute("current-checked")) ===
            "true",
        },
        AiInputGenerator: {
          enabled:
            (AiInputGeneratorEnabled.getAttribute("value") ??
              AiInputGeneratorEnabled.getAttribute("current-checked")) ===
            "true",
        },
        UserInputGenerator: {
          enabled:
            (UserInputGeneratorEnabled.getAttribute("value") ??
              UserInputGeneratorEnabled.getAttribute("current-checked")) ===
            "true",
        },
      },
    },
    args: [],
    lastTab,
  };

  // Process all the argument overrides
  for (let i = 0; document.getElementById(getIdBase(i)) !== null; i++) {
    const idBase = getIdBase(i);
    const thisOverride: FuzzArgOverride = {};
    overrides.args.push(thisOverride);

    // Get all the possible controls for this argument
    const min = document.getElementById(idBase + "-min");
    const max = document.getElementById(idBase + "-max");
    const numInteger = document.getElementById(idBase + "-numInteger");
    const trueFalse = document.getElementById(idBase + "-trueFalse");
    const trueOnly = document.getElementById(idBase + "-trueOnly");
    const falseOnly = document.getElementById(idBase + "-falseOnly");
    const minStrLen = document.getElementById(idBase + "-minStrLen");
    const maxStrLen = document.getElementById(idBase + "-maxStrLen");
    const minByteLen = document.getElementById(idBase + "-minByteLen");
    const maxByteLen = document.getElementById(idBase + "-maxByteLen");
    const minDictLen = document.getElementById(idBase + "-minDictLen");
    const maxDictLen = document.getElementById(idBase + "-maxDictLen");
    const minSetLen = document.getElementById(idBase + "-minSetLen");
    const maxSetLen = document.getElementById(idBase + "-maxSetLen");
    const strCharset = document.getElementById(idBase + "-strCharset");
    const strRegex = document.getElementById(idBase + "-strRegex");
    const isNoInput = document.getElementById(idBase + "-isNoInput");
    const bigIntMin = document.getElementById(idBase + "-bigIntMin");
    const bigIntMax = document.getElementById(idBase + "-bigIntMax");

    // Process numeric overrides
    if (numInteger && min && max) {
      disableArr.push(numInteger, min, max);
      const minVal = Number(getControlStringValue(min));
      const maxVal = Number(getControlStringValue(max));
      thisOverride.number = {
        numInteger:
          numInteger.getAttribute("current-checked") === "true" ? true : false,
        min: Math.min(minVal, maxVal),
        max: Math.max(minVal, maxVal),
      };
    } // TODO: Validation !!!

    // Process bigint overrides. These are sent to the back-end with JSONN,
    // which round-trips bigints, so no lossy Number() conversion is needed.
    if (bigIntMin && bigIntMax) {
      disableArr.push(bigIntMin, bigIntMax);
      const minVal = toBigIntOrUndefined(getControlStringValue(bigIntMin));
      const maxVal = toBigIntOrUndefined(getControlStringValue(bigIntMax));
      if (minVal !== undefined && maxVal !== undefined) {
        thisOverride.bigInt = {
          min: minVal < maxVal ? minVal : maxVal,
          max: minVal < maxVal ? maxVal : minVal,
        };
      }
    } // TODO: Validation !!!

    // Process boolean overrides
    if (trueFalse !== null && trueOnly !== null && falseOnly !== null) {
      disableArr.push(trueFalse, trueOnly, falseOnly);
      thisOverride.boolean = {
        min: trueOnly.getAttribute("current-checked") === "true" ? true : false,
        max:
          falseOnly.getAttribute("current-checked") === "true" ? false : true,
      };
    } // TODO: Validation !!!

    // Process string overrides
    if (minStrLen && maxStrLen && strCharset) {
      disableArr.push(
        minStrLen,
        maxStrLen,
        strCharset,
        ...(strRegex ? [strRegex] : [])
      );
      const minStrLenVal = getControlStringValue(minStrLen);
      const maxStrLenVal = getControlStringValue(maxStrLen);
      const strCharsetVal = getControlStringValue(strCharset);
      const strRegexVal = getControlStringValue(strRegex);
      if (
        minStrLenVal !== null &&
        maxStrLenVal !== null &&
        strCharsetVal !== null
      ) {
        thisOverride.string = {
          minStrLen: Math.max(
            0,
            Math.min(Number(minStrLenVal), Number(maxStrLenVal))
          ),
          maxStrLen: Math.max(Number(minStrLenVal), Number(maxStrLenVal), 0),
          strCharset: strCharsetVal,
          strRegex: strRegexVal === "" ? undefined : (strRegexVal ?? undefined),
        };
      }
    } // TODO: Validation !!!

    // Process bytes overrides
    if (minByteLen && maxByteLen) {
      disableArr.push(minByteLen, maxByteLen);
      const minByteLenVal = getControlStringValue(minByteLen);
      const maxByteLenVal = getControlStringValue(maxByteLen);
      if (minByteLenVal !== null && maxByteLenVal !== null) {
        thisOverride.bytes = {
          minByteLen: Math.max(
            0,
            Math.min(Number(minByteLenVal), Number(maxByteLenVal))
          ),
          maxByteLen: Math.max(Number(minByteLenVal), Number(maxByteLenVal), 0),
        };
      }
    }

    // Process dictionary overrides
    if (minDictLen && maxDictLen) {
      disableArr.push(minDictLen, maxDictLen);
      const minDictLenVal = getControlStringValue(minDictLen);
      const maxDictLenVal = getControlStringValue(maxDictLen);
      if (minDictLenVal !== null && maxDictLenVal !== null) {
        thisOverride.dictionary = {
          minDictLen: Math.max(
            0,
            Math.min(Number(minDictLenVal), Number(maxDictLenVal))
          ),
          maxDictLen: Math.max(Number(minDictLenVal), Number(maxDictLenVal), 0),
        };
      }
    }

    // Process set overrides
    if (minSetLen && maxSetLen) {
      disableArr.push(minSetLen, maxSetLen);
      const minSetLenVal = getControlStringValue(minSetLen);
      const maxSetLenVal = getControlStringValue(maxSetLen);
      if (minSetLenVal !== null && maxSetLenVal !== null) {
        thisOverride.set = {
          minSetLen: Math.max(
            0,
            Math.min(Number(minSetLenVal), Number(maxSetLenVal))
          ),
          maxSetLen: Math.max(Number(minSetLenVal), Number(maxSetLenVal), 0),
        };
      }
    }

    // Process isNoInput overrides
    if (isNoInput !== null) {
      disableArr.push(isNoInput);
      thisOverride["isNoInput"] =
        (isNoInput.getAttribute("value") ??
          isNoInput.getAttribute("current-checked")) !== "true";
    }

    // Process array dimension overrides
    const dimLength = [];
    let dimsUnique = false;
    let dim = 0;
    let arrayBase = `${idBase}-array-${dim}`;
    while (document.getElementById(`${arrayBase}-min`) !== null) {
      const min = document.getElementById(`${arrayBase}-min`);
      const max = document.getElementById(`${arrayBase}-max`);
      const unique = document.getElementById(`${arrayBase}-unique`);
      if (min !== null && max !== null) {
        disableArr.push(min, max, ...(unique ? [unique] : []));
        const minVal = getControlStringValue(min);
        const maxVal = getControlStringValue(max);
        if (minVal !== null && maxVal !== null) {
          dimLength.push({
            min: Math.max(Math.min(Number(minVal), Number(maxVal)), 0),
            max: Math.max(Number(minVal), Number(maxVal), 0),
          });
        }
      }
      if (dim === 0 && unique !== null) {
        dimsUnique =
          unique.getAttribute("current-checked") === "true" ||
          ("checked" in unique && unique.checked === true);
      }
      arrayBase = `${idBase}-array-${++dim}`;
    }
    if (dimLength.length > 0) {
      thisOverride.array = {
        dimLength: dimLength,
        dimsUnique: dimsUnique,
      };
    }
  }

  // Disable input elements while the Fuzzer runs.
  disableUiControls(disableArr);
  return overrides;
} // fn: getConfigFromUi

/**
 * Refreshes the displayed list of validators based on a list of
 * validators provided from the back-end.
 *
 * @param {*} validatorList of type: {
 *  validator?: string,   // selected custom validator
 *  validators: string[], // list of available custom validators
 * }
 */
function refreshValidators(validatorList: string[]) {
  const validatorFnList = getElementByIdOrThrow("validator-functionList");
  const validatorFnCount = getElementByIdOrThrow("validator-functionCount");
  validatorFnList.setAttribute(
    "aria-label",
    listForValidatorFnTooltip(validatorList)
  );
  validatorFnCount.innerText = String(validatorList.length);
} // fn: refreshValidators

/**
 * Refreshes the displayed state for input transformers based on a list of
 * transformer names provided from the back-end.
 *
 * @param transformerList list of available input transformer names
 */
function refreshTransformers(transformerList: string[]) {
  const showBtn = document.getElementById("transformer.show");
  if (showBtn) {
    if (transformerList.length > 0) {
      showBtn.classList.remove("hidden");
    } else {
      showBtn.classList.add("hidden");
    }
  }
  const addBtn = document.getElementById("transformer.add");
  if (addBtn) {
    if (transformerList.length > 0) {
      addBtn.classList.add("hidden");
    } else {
      addBtn.classList.remove("hidden");
    }
  }
} // fn: refreshTransformers

/**
 * Refreshes the displayed state for user input generators based on a list of
 * user generator names provided from the back-end.
 *
 * @param userGeneratorList list of available user input generator names
 */
function refreshUserGenerators(userGeneratorList: string[]) {
  const showBtn = document.getElementById("userGenerator.show");
  if (showBtn) {
    if (userGeneratorList.length > 0) {
      showBtn.classList.remove("hidden");
    } else {
      showBtn.classList.add("hidden");
    }
  }
  const addBtn = document.getElementById("userGenerator.add");
  if (addBtn) {
    if (userGeneratorList.length > 0) {
      addBtn.classList.add("hidden");
    } else {
      addBtn.classList.remove("hidden");
    }
  }
} // fn: refreshUserGenerators

/**
 * Send message to back-end to open user input generator in source code
 */
function handleShowUserGenerator() {
  postToController({
    command: "userGenerator.show",
  });
} // fn: handleShowUserGenerator()

/**
 * Send message to back-end to add user input generator code skeleton
 */
function handleAddUserGenerator() {
  postToController({
    command: "userGenerator.add",
  });
} // fn: handleAddUserGenerator()

/**
 * Send message to back-end to refresh the list of user input generators
 */
function handleGetListOfUserGenerators() {
  postToController({
    command: "userGenerator.getList",
  });
} // fn: handleGetListOfUserGenerators()

/**
 * Send message to back-end to open input transformer in source code
 */
function handleShowTransformer() {
  postToController({
    command: "transformer.show",
  });
} // fn: handleShowTransformer()

/**
 * Send message to back-end to add input transformer code skeleton
 */
function handleAddTransformer() {
  const message: FuzzPanelMessageFromWebView = {
    command: "transformer.add",
  };
  postToController(message);
} // fn: handleAddTransformer()

/**
 * Send message to back-end to refresh the transformers
 */
function handleGetListOfTransformers() {
  const message: FuzzPanelMessageFromWebView = {
    command: "transformer.getList",
  };
  postToController(message);
} // fn: handleGetListOfTransformers()

/**
 * Send message to back-end to add code skeleton to source code.
 */
function handleAddValidator() {
  postToController({
    command: "validator.add",
  });
} // fn: handleAddValidator()

/**
 * Send message to back-end to add code skeleton to source code (because the
 * user clicked the customValidator button)
 */
function handleOpenSource() {
  const message: FuzzPanelMessageFromWebView = {
    command: "open.source",
  };
  postToController(message);
} // fn: handleOpenSource()

/**
 * Send message to back-end to refresh the validators
 */
function handleGetListOfValidators() {
  const message: FuzzPanelMessageFromWebView = {
    command: "validator.getList",
  };
  postToController(message);
} // fn: handleGetListOfValidators()

/**
 * Reads the current value from an input element or web component, checking
 * the inner shadow DOM input, the element's property, and attributes.
 *
 * @param el The DOM element to inspect
 * @returns The string value of the control, or null
 */
function getControlStringValue(el: Element | null): string | null {
  if (el === null) {
    return null;
  }
  const shadowInput = el.shadowRoot?.querySelector("input");
  if (
    shadowInput !== null &&
    shadowInput !== undefined &&
    "value" in shadowInput &&
    typeof shadowInput.value === "string" &&
    shadowInput.value.length > 0
  ) {
    return shadowInput.value;
  }
  const propVal = Reflect.get(el, "value");
  if (typeof propVal === "string" && propVal.length > 0) {
    return propVal;
  }
  const currAttr = el.getAttribute("current-value");
  if (currAttr !== null) {
    return currAttr;
  }
  if (
    shadowInput !== null &&
    shadowInput !== undefined &&
    "value" in shadowInput &&
    typeof shadowInput.value === "string"
  ) {
    return shadowInput.value;
  }
  if (typeof propVal === "string") {
    return propVal;
  }
  return el.getAttribute("value");
} // fn: getControlStringValue()

/**
 * Converts a control's value to a bigint.
 *
 * @param value The value of the control, or null if it has none
 * @returns The value as a bigint, or undefined if it is not an integer
 */
function toBigIntOrUndefined(value: string | null): bigint | undefined {
  if (value === null || !/^\s*-?\d+\s*$/.test(value)) {
    return undefined;
  }
  return BigInt(value.trim());
} // fn: toBigIntOrUndefined()

/**
 * Returns true if the DOM node is hidden using the 'hidden' class.
 *
 * @param e The DOM node to check for the 'hidden' class
 * @returns true if the DOM node is hidden; false otherwise
 */
function isHidden(e: HTMLElement) {
  return e.classList.contains("hidden");
} // fn: isHidden()

/**
 * Toggles whether an element is hidden or not
 *
 * @param e DOM element to toggle
 */
function toggleHidden(e: Element) {
  if (e.classList.contains("hidden")) {
    e.classList.remove("hidden");
  } else {
    e.classList.add("hidden");
  }
} // fn: toggleHidden()

/**
 * Hides a DOM element
 *
 * @param e DOM element to hide
 */
function hide(e: Element) {
  e.classList.add("hidden");
} // fn: hide()

/**
 * Shows a DOM element
 *
 * @param e DOM element to hide
 */
function show(e: Element) {
  e.classList.remove("hidden");
} // fn: show()

/**
 * Returns the number of columns in a table
 *
 * @param type Table type key
 * @returns sum of colspans for table header
 */
function getColCountForTable(type: FuzzResultCategory) {
  // Get the table header row
  const thead = getElementByIdWithTypeOrThrow(
    `fuzzResultsGrid-${type}-thead`,
    HTMLTableSectionElement
  );
  const theadRow = thead.rows[0];

  // Return the sum of the cell colspans
  return Array.from(theadRow.cells)
    .map((cell) => cell.colSpan)
    .reduce((a, b) => a + b, 0);
} // fn: getColCountForTable()

/**
 * Return index of a column in table header
 * @param {*} id
 * @param {*} hRow
 * @returns
 */
function getIdxInTableHeader(id: string, hRow: HTMLTableRowElement) {
  // Get idx of first custom validator col
  let idx = 0;
  for (const hCell of Array.from(hRow.cells)) {
    if (hCell.id === id) {
      break;
    }
    ++idx;
  }
  return idx;
}

/**
 * Returns string of validator function names
 *
 * @param {*} validatorList list of validator fn names
 * @returns
 */
function listForValidatorFnTooltip(validatorList: string[]) {
  let list = "Property validators:\n";
  if (validatorList.length === 0) {
    list += "(none)";
  }
  validatorList.forEach((validator, idx) => {
    list += validatorList[idx];
    if (idx !== validatorList.length) {
      list += "\n";
    }
  });
  return list;
}

/**
 * Returns a base id name for a particular argument input.
 *
 * @param i unique argument id
 * @returns HTML id for the argument
 */
function getIdBase(i: number) {
  return "argDef-" + i;
} // fn: getIdBase()

function cast<T>(val: unknown): T;
function cast(val: unknown): unknown {
  return val;
} // fn: cast()

/**
 * Adapted from: escape-goat/index.js
 *
 * Escapes a string for use in HTML.
 *
 * @param str string to escape
 * @returns escaped string
 */
function htmlEscape(str: string) {
  return str
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
} // fn: htmlEscape()

/**
 * Posts a message to the VS Code extension host serialized using JSONN.
 *
 * @param message The message to send to the host.
 */
function postToController(message: FuzzPanelMessageFromWebView): void {
  vscode.postMessage({ msgpack: JSONN.pack(message) });
} // fn: postToController()

/**
 * Returns true for a MessagePack payload sent by the extension host.
 */
function isMessagePackEnvelope(
  obj: unknown
): obj is { msgpack: Uint8Array | ArrayBuffer } {
  return (
    typeof obj === "object" &&
    obj !== null &&
    "msgpack" in obj &&
    (obj.msgpack instanceof Uint8Array || obj.msgpack instanceof ArrayBuffer)
  );
} // fn: isMessagePackEnvelope()

/**
 * Redraws the error dots on the busy status bar canvas using the preserved
 * normalized coordinates in busyDotBuffer.
 */
function redrawBusyDots(): void {
  const canvas =
    busyCanvasCached ?? document.getElementById("fuzzBusyDotCanvas");
  if (!(canvas instanceof HTMLCanvasElement)) return;
  busyCanvasCached = canvas;
  const ctx = busyCtxCached ?? canvas.getContext("2d");
  if (!ctx) return;
  busyCtxCached = ctx;

  const rect = canvas.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return;
  busyCanvasWidth = Math.floor(rect.width);
  busyCanvasHeight = Math.floor(rect.height);
  if (canvas.width !== busyCanvasWidth || canvas.height !== busyCanvasHeight) {
    canvas.width = busyCanvasWidth;
    canvas.height = busyCanvasHeight;
  }
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  if (busyDotCount === 0) return;
  ctx.fillStyle = "#e51400";
  ctx.strokeStyle = "#5a0000";
  ctx.lineWidth = 1;
  for (let i = 0; i < busyDotCount; i++) {
    const offset = i * 3;
    const x = Math.round((busyDotBuffer[offset] / 65535) * canvas.width);
    const y = Math.round((busyDotBuffer[offset + 1] / 65535) * canvas.height);
    const r = busyDotBuffer[offset + 2] / 100;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, 2 * Math.PI);
    ctx.fill();
    ctx.stroke();
  }
} // fn: redrawBusyDots

/**
 * Clears recorded busy status bar error dots and resets the canvas.
 */
function clearBusyDots(): void {
  busyDotCount = 0;
  busyLastFailErrorCount = 0;
  busyLastTotalExecuted = 0;
  busyLastXNorm = 0;
  busyFailRateEMA = 0;
  busyHasEma = false;
  busyBurstFailures = 0;
  busyLastStats = undefined;
  const canvas =
    busyCanvasCached ?? document.getElementById("fuzzBusyDotCanvas");
  if (canvas instanceof HTMLCanvasElement) {
    busyCanvasCached = canvas;
    const ctx = busyCtxCached ?? canvas.getContext("2d");
    if (ctx) {
      busyCtxCached = ctx;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    }
  }
} // fn: clearBusyDots
