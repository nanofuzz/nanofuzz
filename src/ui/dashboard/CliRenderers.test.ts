import {
  HeaderCard,
  HeaderCardModel,
  renderHeaderCard,
  renderHeaderCardLines,
} from "./cards/HeaderCard";
import {
  padEndVisible,
  renderBoxBottom,
  renderBoxBottomWithDivider,
  stripAnsi,
  truncate,
  truncateStart,
  visibleWidth,
} from "./CliRenderers";
import { FuzzConfigStore } from "../../fuzzer/FuzzConfigStore";
import { CpuSampler } from "../../fuzzer/Util";

describe("ui/dashboard/CliRenderers", () => {
  it("renders header card with expected title and metrics", () => {
    const card: HeaderCardModel = {
      target: "src/parsers/url.ts::parseUrl",
      toolName: "NaNofuzz",
      toolVersion: "0.4.2",
      engine: "V3",
      scheduler: "MAB",
      branding: "NaNofuzz v0.4.2 [V3/MAB]",
      elapsedText: "00:04:12",
      executedTests: 98410,
      throughputText: "412 execs/s",
      cpuPercent: 84,
      stopTargetText: "Stop at: 100k tests (98.4%)",
      harnessErrors: 0,
    };

    const { lines, leftWidth, rightWidth } = renderHeaderCard(card, 100);
    expect(lines.length).toBe(2);

    // Line 1: Top border with titles
    expect(lines[0]).toContain("Target: src/parsers/url.ts::parseUrl");
    expect(lines[0]).toContain("NaNofuzz v0.4.2 [V3/MAB]");
    expect(lines[0].startsWith("┌─")).toBeTrue();
    expect(lines[0].endsWith("┐")).toBeTrue();

    // Line 2: Metrics
    expect(lines[1]).toContain("Elapsed: 00:04:12");
    expect(lines[1]).toContain("Exec'd: 98,410 (412 execs/s)");
    expect(lines[1]).toContain("CPU: 84%");
    expect(lines[1]).toContain("Stop at: 100k tests (98.4%)");
    expect(lines[1].startsWith("│ ")).toBeTrue();
    expect(lines[1].endsWith(" │")).toBeTrue();

    // Bottom border with divider
    const bottom = renderBoxBottomWithDivider(leftWidth, rightWidth);
    expect(bottom.startsWith("└")).toBeTrue();
    expect(bottom).toContain("┴");
    expect(bottom.endsWith("┘")).toBeTrue();

    const fullLines = renderHeaderCardLines(card, 100);
    expect(fullLines.length).toBe(2);

    // HeaderCard instance renderer property
    const headerInstance = new HeaderCard({
      target: card.target,
      engine: "v3",
      scheduler: "mab",
      options: FuzzConfigStore.getDefaultFuzzOptions(),
      cpuSampler: new CpuSampler(),
    });
    expect(headerInstance.renderer).toBe(renderHeaderCardLines);
  });

  it("handles string width, padding, truncation, and ANSI stripping correctly", () => {
    expect(stripAnsi("\x1B[32mhello\x1B[0m")).toBe("hello");
    expect(visibleWidth("\x1B[1mtest\x1B[0m")).toBe(4);
    expect(visibleWidth("plain text")).toBe(10);
    expect(padEndVisible("abc", 5)).toBe("abc  ");
    expect(truncate("hello world", 8)).toBe("hello...");
    expect(truncateStart("src/deep/nested/path/file.ts::myFunction", 23)).toBe(
      ".../file.ts::myFunction"
    );
    expect(renderBoxBottom(10)).toBe("└────────┘");
  });
});
