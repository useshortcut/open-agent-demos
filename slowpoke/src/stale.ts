import type { Story } from './shortcut';

const DAY_MS = 24 * 60 * 60 * 1_000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** `STALE_AFTER_DAYS` from wrangler.toml: a positive whole number of days, or null. */
export function parseStaleAfterDays(raw: unknown): number | null {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) return null;
  const days = Number(raw.trim());
  return days > 0 && Number.isSafeInteger(days) ? days : null;
}

export function inProgress(story: Story): boolean {
  return story.started && !story.completed && !story.archived;
}

/** When the Story's current stint in progress began. A manual override wins. */
export function storyStart(story: Story): string | null {
  return story.started_at_override ?? story.started_at;
}

export function isStale(story: Story, now: number, days: number): boolean {
  const start = storyStart(story);
  // An unparseable start is NaN, and NaN is never old enough.
  return inProgress(story) && start !== null && now - Date.parse(start) >= days * DAY_MS;
}

export function commentText(start: string, now: number): string {
  const days = Math.floor((now - Date.parse(start)) / DAY_MS);
  const date = new Date(start);
  const since = `${MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}, ${date.getUTCFullYear()}`;
  return `This Story has been in progress for ${days} days, since ${since}. ` +
    "If it's still moving, a quick update here helps; if it's stuck, consider splitting it or noting what's blocking it.";
}
