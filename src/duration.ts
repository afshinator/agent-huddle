/**
 * Report a duration to the human in seconds or minutes. Config values stay in milliseconds.
 * Whole minutes print as `<n>m`; all other durations print as seconds with up to three decimals.
 */
export function formatDuration(ms: number): string {
  if (ms >= 60_000 && ms % 60_000 === 0) return `${ms / 60_000}m`;
  return `${Number((ms / 1000).toFixed(3))}s`;
}
