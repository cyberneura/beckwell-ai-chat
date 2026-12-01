// セッションの更新時刻を「どれだけ前か」で表す (now も秒)
export function formatAge(updatedAt: number, now: number): string {
  const seconds = Math.max(0, now - updatedAt);
  if (seconds < 3600) return `${Math.max(1, Math.round(seconds / 60))}m ago`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)}h ago`;
  return `${Math.round(seconds / 86400)}d ago`;
}

// 最後の応答の時刻を「どれだけ前か」で表す (ミリ秒)。表示を頻繁に変えないよう段階を粗くする
export function formatElapsed(at: number, now: number): string {
  const seconds = Math.max(0, (now - at) / 1000);
  if (seconds < 10) return 'just now';
  if (seconds < 30) return '10 seconds ago';
  if (seconds < 60) return '30 seconds ago';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 90) return minutes === 1 ? '1 minute ago' : `${minutes} minutes ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 36) return `${hours} hours ago`;
  const days = Math.round(hours / 24);
  return days === 1 ? '1 day ago' : `${days} days ago`;
}
