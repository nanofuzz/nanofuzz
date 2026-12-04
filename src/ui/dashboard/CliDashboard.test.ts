import { FuzzConfigStore } from "../../fuzzer/FuzzConfigStore";
import { CliDashboard } from "./CliDashboard";
import { DashboardState } from "./DashboardState";

describe("ui/dashboard/CliDashboard", () => {
  it("starts, renders, and stops with terminal buffer controls", () => {
    let output = "";
    const mockStdout = {
      columns: 90,
      write: (data: string | Uint8Array) => {
        output += String(data);
        return true;
      },
      on: () => mockStdout,
      removeListener: () => mockStdout,
    } as unknown as NodeJS.WriteStream;

    const options = FuzzConfigStore.getDefaultFuzzOptions();
    const state = new DashboardState({
      target: "src/calc.ts::add",
      toolName: "NaNofuzz",
      toolVersion: "0.4.2",
      engine: "v3",
      scheduler: "mab",
      options,
    });

    const dash = new CliDashboard(state, {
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
