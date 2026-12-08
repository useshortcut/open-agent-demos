import type { Member, Story, WorkflowState } from './shortcut';

export const DAY_MS = 24 * 60 * 60 * 1_000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** A day count from wrangler.toml `[vars]`: a positive whole number, or null. */
export function parseDays(raw: unknown): number | null {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) return null;
  const days = Number(raw.trim());
  return days > 0 && Number.isSafeInteger(days) ? days : null;
}

/** Comma-separated workflow-state names, trimmed, or null when none are left. */
export function parseNames(raw: unknown): string[] | null {
  if (typeof raw !== 'string') return null;
  const names = raw.split(',').map((name) => name.trim()).filter((name) => name !== '');
  return names.length > 0 ? names : null;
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

/**
 * When the Story is due to be cancelled: `cancelAfterDays` after its start,
 * but never sooner than `graceDays` after the warning or after the latest
 * reply to it from a person.
 */
export function cancelDueAt(start: string, warnedAt: number, lastHumanReplyAt: number | null,
  { cancelAfterDays, graceDays }: { cancelAfterDays: number; graceDays: number }): number {
  return Math.max(Date.parse(start) + cancelAfterDays * DAY_MS, warnedAt + graceDays * DAY_MS,
    lastHumanReplyAt === null ? -Infinity : lastHumanReplyAt + graceDays * DAY_MS);
}

/** The first done-type state whose name matches, in the order the names are configured. */
export function cancelState(states: WorkflowState[], names: string[]): WorkflowState | null {
  for (const name of names) {
    const found = states.find((state) => state.type === 'done' && state.name.trim().toLowerCase() === name.toLowerCase());
    if (found) return found;
  }
  return null;
}

/** What marks each comment Slowpoke writes, in `external_id`. One of each per Story and start. */
export const marker = (kind: 'warn' | 'cancel' | 'no-cancel-state', start: string) => `slowpoke:${kind}:${start}`;

/**
 * `@handle ` for each owner to alert: a person (not an agent), not disabled,
 * with an @-handle. Null stands for an owner who could not be found.
 */
export function mentionPrefix(owners: (Member | null)[]): string {
  return owners.flatMap((member) =>
    member && member.agent === null && !member.disabled && member.mention_name ? [`@${member.mention_name} `] : []).join('');
}

const formatDate = (at: number) => {
  const date = new Date(at);
  return `${MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}, ${date.getUTCFullYear()}`;
};
const daysSince = (start: string, now: number) => Math.floor((now - Date.parse(start)) / DAY_MS);
const period = (days: number) => (days === 7 ? 'a week' : days === 1 ? 'a day' : `${days} days`);
const either = (names: string[]) => names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} or ${names.at(-1)}`;

export function warningText(start: string, now: number, stateName: string | null, dueAt: number, graceDays: number): string {
  return `This Story has been in progress for ${daysSince(start, now)} days, since ${formatDate(Date.parse(start))}. ` +
    `Slowpoke will move it to ${stateName ?? 'its cancelled state'} on ${formatDate(dueAt)}. ` +
    `Reply here if it's still needed and that pushes the date back ${period(graceDays)}.`;
}

export function cancelText(start: string, now: number, stateName: string): string {
  return `Moved to ${stateName} after ${daysSince(start, now)} days in progress. Move it back if it's still needed.`;
}

export function noCancelStateText(start: string, now: number, names: string[]): string {
  return `This Story has been in progress for ${daysSince(start, now)} days, but its workflow has no done state named ${either(names)}, ` +
    'so Slowpoke is leaving it as it is.';
}
