import type { RateWindowUsage, RequestUsage, SearchRequestUsage } from '@poe-sniper/shared';

export type UsageTone = 'ok' | 'warn' | 'danger';

const WARN_SHARE = 0.5;
const DANGER_SHARE = 0.8;
const SHORT_WINDOW_SECONDS = 300;

/** Measured against what the app allows itself, not against GGG's cap. */
export function usageTone(window: RateWindowUsage): UsageTone {
  const share = window.used / window.ceiling;
  if (share >= DANGER_SHARE) return 'danger';
  return share >= WARN_SHARE ? 'warn' : 'ok';
}

/**
 * The window nearest 5 minutes and the longest one, shortest first. Two rules
 * on the same period collapse to the fuller one.
 */
export function headlineWindows(windows: readonly RateWindowUsage[]): RateWindowUsage[] {
  const byPeriod = new Map<number, RateWindowUsage>();
  for (const window of windows) {
    const rival = byPeriod.get(window.periodSeconds);
    if (!rival || window.used / window.ceiling > rival.used / rival.ceiling) {
      byPeriod.set(window.periodSeconds, window);
    }
  }
  const distinct = [...byPeriod.values()].sort(
    (first, second) => first.periodSeconds - second.periodSeconds,
  );
  const longest = distinct.at(-1);
  if (!longest) return [];
  const distance = (window: RateWindowUsage) =>
    Math.abs(window.periodSeconds - SHORT_WINDOW_SECONDS);
  const short = distinct.reduce((best, window) =>
    distance(window) < distance(best) ? window : best,
  );
  return short === longest ? [longest] : [short, longest];
}

export function formatPeriod(seconds: number): string {
  if (seconds % 3600 === 0) return `${seconds / 3600} h`;
  if (seconds % 60 === 0) return `${seconds / 60} min`;
  return `${seconds} s`;
}

/** "4:05" or "1:02:03"; null once the moment has passed. */
export function formatCountdown(untilIso: string | null, nowMs: number): string | null {
  if (untilIso === null) return null;
  const total = Math.ceil((new Date(untilIso).getTime() - nowMs) / 1000);
  if (!(total > 0)) return null;
  const pad = (value: number) => String(value).padStart(2, '0');
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = pad(total % 60);
  return hours > 0 ? `${hours}:${pad(minutes)}:${seconds}` : `${minutes}:${seconds}`;
}

const total = (usage: RequestUsage['lastHour']) => usage.search + usage.fetch;

/** Heaviest in the last 5 minutes first, the last hour breaking ties. */
export function sortByConsumption(searches: readonly SearchRequestUsage[]): SearchRequestUsage[] {
  return [...searches].sort(
    (first, second) =>
      total(second.last5Minutes) - total(first.last5Minutes) ||
      total(second.lastHour) - total(first.lastHour),
  );
}
