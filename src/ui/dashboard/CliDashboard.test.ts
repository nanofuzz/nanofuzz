import { FuzzConfigStore } from "../../fuzzer/FuzzConfigStore";
import { CliDashboard } from "./CliDashboard";
import { HeaderCard } from "./cards/HeaderCard";
import { ConsoleIsolator } from "../ConsoleIsolator";
import { CpuSampler } from "../../fuzzer/Util";

describe("ui/dashboard/CliDashboard", () => {
  it("starts, renders, and stops with terminal buffer controls", () => {
    let output = "";
    const origStdoutWrite = process.stdout.write;
    process.stdout.write = (chunk: string | Uint8Array): boolean => {
      output += String(chunk);
      return true;
    };

    const isolator = ConsoleIsolator.activate();
    const options = FuzzConfigStore.getDefaultFuzzOptions();
    const cpuSampler = new CpuSampler();
    const headerCard = new HeaderCard({
      target: "src/calc.ts::add",
      engine: "v3",
      scheduler: "mab",
      options,
      cpuSampler,
    });

    try {
      const dash = new CliDashboard([headerCard], {
        isolator,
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
    } finally {
      process.stdout.write = origStdoutWrite;
      isolator.restore();
    }
  });
});
