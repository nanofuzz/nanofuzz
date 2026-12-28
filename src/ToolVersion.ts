import pkg from "../package.json";
import * as Config from "./Config";

/**
 * Returns the configured tool name and current NaNofuzz version.
 *
 * Builds inject `NANOFUZZ_VERSION`; source-only callers such as tests fall
 * back to the package version.
 *
 * @returns The tool name and version as a string.
 */
export function getToolVersion(): string {
  const name = Config.get("nanofuzz.name", "NaNofuzz");
  const version = getToolVersionNumber();
  return `${name} v${version}`;
} // getToolVersion

/**
 *  Returns the current NaNofuzz version number.
 *
 * @returns The version number as a string.
 */
export function getToolVersionNumber(): string {
  return process.env.NANOFUZZ_VERSION ?? pkg.version;
} // getToolVersionNumber
