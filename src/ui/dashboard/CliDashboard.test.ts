import { FuzzConfigStore } from "../../fuzzer/FuzzConfigStore";
import { CliDashboard, CliDashboardStream } from "./CliDashboard";
import { HeaderCard } from "./cards/HeaderCard";

describe("ui/dashboard/CliDashboard", () => {
  it("starts, renders, and stops with terminal buffer controls", () => {
    let output = "";
    const mockStdout: CliDashboardStream = {
      columns: 90,
      write: (data: string | Uint8Array) => {
        output += String(data);
        return true;
      },
      on: () => mockStdout,
      removeListener: () => mockStdout,
    };

    const options = FuzzConfigStore.getDefaultFuzzOptions();
    const headerCard = new HeaderCard({
      target: "src/calc.ts::add",
      toolName: "NaNofuzz",
      toolVersion: "0.4.2",
      engine: "v3",
      scheduler: "mab",
      options,
    });

    const dash = new CliDashboard([headerCard], {
      stdout: mockStdout,
      refreshIntervalMs: 50,
    });

    expect(dash.isRunning).toBeFalse();

    dash.start();
    expect(dash.isRunning).toBeTrue();
    // Verify alternate screen buffer escape code was sent
    expect(output).toContain("\x1B[?1049h");
    expect(output).toContain("Target: src/calc.ts::add");

    dash.stop();
    expect(dash.isRunning).toBeFalse();
    // Verify restore buffer escape code was sent
    expect(output).toContain("\x1B[?1049l");
  });
});
