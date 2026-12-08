import type { Member, Story } from './shortcut';

const DAY_MS = 24 * 60 * 60 * 1_000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** A day count from wrangler.toml `[vars]`: a positive whole number, or null. */
export function parseDays(raw: unknown): number | null {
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
  return inProgress(story) && start !== null && now - Date.parse(start) > days * DAY_MS;
}

/** When the next follow-up is due, given when Slowpoke last posted in its thread. */
export function followUpAt(lastPostedAt: number, days: number): number {
  return lastPostedAt + days * DAY_MS;
}

/**
 * `@handle ` for each owner to alert: a person (not an agent), not disabled,
 * with an @-handle. Null stands for an owner who could not be found.
 */
export function mentionPrefix(owners: (Member | null)[]): string {
  return owners.flatMap((member) =>
    member && member.agent === null && !member.disabled && member.mention_name ? [`@${member.mention_name} `] : []).join('');
}

function elapsed(start: string, now: number): { days: number; since: string } {
  const date = new Date(start);
  return {
    days: Math.floor((now - date.getTime()) / DAY_MS),
    since: `${MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}, ${date.getUTCFullYear()}`,
  };
}

export function commentText(start: string, now: number): string {
  const { days, since } = elapsed(start, now);
  return `This Story has been in progress for ${days} days, since ${since}. ` +
    "If it's still moving, a quick update here helps; if it's stuck, consider splitting it or noting what's blocking it.";
}

export function replyText(start: string, now: number): string {
  const { days, since } = elapsed(start, now);
  return `Still in progress: ${days} days since ${since}.`;
}
