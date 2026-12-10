import { CliDashboard } from "./CliDashboard";
import { HeaderCard } from "./cards/HeaderCard";
import { CoverageCard } from "./cards/CoverageCard";
import { GeneratorUtilizationCard } from "./cards/GeneratorUtilizationCard";
import { WorkerUtilizationCard } from "./cards/WorkerUtilizationCard";
import { FailedTestsCard } from "./cards/FailedTestsCard";
import { HarnessErrorsCard } from "./cards/HarnessErrorsCard";
import { DashboardCard } from "./DashboardCard";
import { FuzzOptions, FuzzerEngineVersion } from "../../fuzzer/Types";
import { InputSchedulerType } from "../../fuzzer/schedulers/Types";
import { CpuSampler } from "../../fuzzer/Util";
import { ConsoleIsolator } from "../ConsoleIsolator";

/**
 * High-level parameters provided by a CLI client to construct a dashboard.
 * Encapsulates client context without exposing individual card config structures.
 */
export type CliDashboardParams = {
  target: string;
  engine: FuzzerEngineVersion;
  scheduler: InputSchedulerType;
  options: FuzzOptions;
  activeGenerators?: string[];
  cpuSampler: CpuSampler;
  isolator: ConsoleIsolator;
  refreshIntervalMs: number;
};

/**
 * Creates and configures a CliDashboard with all default modular cards.
 *
 * @param params Client dashboard parameters
 * @returns Configured CliDashboard instance
 */
export function createCliDashboard(params: CliDashboardParams): CliDashboard {
  const cards: DashboardCard[] = [
    new HeaderCard({
      target: params.target,
      engine: params.engine,
      scheduler: params.scheduler,
      options: params.options,
      cpuSampler: params.cpuSampler,
    }),
    new CoverageCard(params.options),
    new GeneratorUtilizationCard(params.options, params.activeGenerators),
    new WorkerUtilizationCard(),
    new FailedTestsCard(),
    new HarnessErrorsCard(),
  ];

  return new CliDashboard(cards, {
    isolator: params.isolator,
    refreshIntervalMs: params.refreshIntervalMs,
  });
} // fn: createCliDashboard
