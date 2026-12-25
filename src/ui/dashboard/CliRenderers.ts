/**
 * Renders a bottom border with a column divider.
 *
 * @param leftWidth Width of the left column
 * @param rightWidth Width of the right column
 * @returns Bottom border string
 */
export function renderBoxBottomWithDivider(
  leftWidth: number,
  rightWidth: number
): string {
  return `└${"─".repeat(leftWidth)}┴${"─".repeat(rightWidth)}┘`;
} // fn: renderBoxBottomWithDivider

/**
 * Renders a full-width bottom border.
 *
 * @param width Full width between outer corners
 * @returns Bottom border string
 */
export function renderBoxBottom(width: number): string {
  const innerWidth = Math.max(0, width - 2);
  return `└${"─".repeat(innerWidth)}┘`;
} // fn: renderBoxBottom

/**
 * Strips ANSI escape sequences from a string to measure visible length.
 *
 * @param str The string with potential ANSI escape codes
 * @returns Plain string without escape sequences
 */
export function stripAnsi(str: string): string {
  // eslint-disable-next-line no-control-regex
  return str.replace(/\x1B\[[0-9;]*[a-zA-Z]/g, "");
} // fn: stripAnsi

/**
 * Returns the visible character width of a string.
 *
 * @param str The string to measure
 * @returns Number of visible character cells
 */
export function visibleWidth(str: string): number {
  return stripAnsi(str).length;
} // fn: visibleWidth

/**
 * Pads the end of a string to a target visible width, accounting for ANSI escapes.
 *
 * @param str The string to pad
 * @param targetWidth The desired visible character width
 * @returns Padded string
 */
export function padEndVisible(str: string, targetWidth: number): string {
  const current = visibleWidth(str);
  if (current >= targetWidth) return str;
  return str + " ".repeat(targetWidth - current);
} // fn: padEndVisible

/**
 * Truncates a string to a maximum length, appending ellipsis if truncated.
 *
 * @param str The string to truncate
 * @param maxLen The maximum character length
 * @returns Truncated string
 */
export function truncate(str: string, maxLen: number): string {
  if (str.length <= maxLen) return str;
  if (maxLen <= 3) return str.slice(0, maxLen);
  return str.slice(0, maxLen - 3) + "...";
} // fn: truncate

/**
 * Truncates a string from the start (left side), prepending an ellipsis.
 * Useful for paths or qualified targets where the tail/function name is most important.
 *
 * @param str The string to truncate
 * @param maxLen The maximum character length
 * @returns Left-truncated string, e.g. "...fixtures/Fuzzer.ts::myFn"
 */
export function truncateStart(str: string, maxLen: number): string {
  if (str.length <= maxLen) return str;
  if (maxLen <= 3) return str.slice(str.length - maxLen);
  return "..." + str.slice(str.length - (maxLen - 3));
} // fn: truncateStart
