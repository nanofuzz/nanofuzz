/**
 * Formats elapsed seconds into an HH:MM:SS digital clock string.
 *
 * @param totalSeconds Total seconds elapsed
 * @returns Digital clock format string, e.g. "00:04:12"
 */
export function formatElapsedClock(totalSeconds: number): string {
  if (!isFinite(totalSeconds) || isNaN(totalSeconds) || totalSeconds <= 0) {
    return "00:00:00";
  }
  const sec = Math.floor(totalSeconds);
  const s = sec % 60;
  const m = Math.floor(sec / 60) % 60;
  const h = Math.floor(sec / 3600);

  const hh = h.toString().padStart(2, "0");
  const mm = m.toString().padStart(2, "0");
  const ss = s.toString().padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
} // fn: formatElapsedClock

/**
 * Formats a count using compact suffixes (k, M) for round thousands/millions,
 * falling back to locale-formatted numbers.
 *
 * @param count The number to format
 * @returns Compact formatted string, e.g. "100k", "1M", "1,234"
 */
export function formatCompactCount(count: number): string {
  if (count >= 1000000 && count % 1000000 === 0) {
    return `${count / 1000000}M`;
  }
  if (count >= 1000 && count % 1000 === 0) {
    return `${count / 1000}k`;
  }
  return count.toLocaleString("en-US");
} // fn: formatCompactCount
