// Disposable fixture for Pulldash's live incremental review check.
export function clampPercent(value: number) {
  return Math.max(0, Math.min(100, value));
}

export function formatPercent(value: number) {
  return `${clampPercent(value)}%`;
}
