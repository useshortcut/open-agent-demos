import { DurableObject } from 'cloudflare:workers';
import { ShortcutApiError, ShortcutClient, canMoveStories, type Credentials, type Member, type StoryDetail, type Thread } from './shortcut';
import {
  DAY_MS, cancelDueAt, cancelState, cancelText, inProgress, isStale, marker, mentionPrefix, noCancelStateText, parseDays, parseNames,
  storyStart, warningText,
} from './stale';

export type Env = {
  SLOWPOKE: DurableObjectNamespace<Slowpoke>;
  CLIENT_ID: string;
  CLIENT_SECRET: string;
  REDIRECT_URI: string;
  WARN_AFTER_DAYS: string;
  CANCEL_AFTER_DAYS: string;
  CANCEL_STATE_NAMES: string;
  SHORTCUT_API_BASE?: string; // for local testing; defaults to production
};

export type Settings = { warnAfterDays: number; cancelAfterDays: number; graceDays: number; cancelStateNames: string[] };

/**
 * The settings from wrangler.toml `[vars]`, or null after logging each bad
 * one. Every entry point reads them here, the alarm included, because the
 * runtime calls the alarm with no arguments.
 */
export function readSettings(env: Env): Settings | null {
  const warnAfterDays = parseDays(env.WARN_AFTER_DAYS);
  const cancelAfterDays = parseDays(env.CANCEL_AFTER_DAYS);
  const cancelStateNames = parseNames(env.CANCEL_STATE_NAMES);
  for (const [name, days] of [['WARN_AFTER_DAYS', warnAfterDays], ['CANCEL_AFTER_DAYS', cancelAfterDays]] as const) {
    if (days === null) console.error(`${name} must be a positive whole number of days; skipping this run`, { value: env[name] ?? null });
  }
  if (!cancelStateNames) {
    console.error('CANCEL_STATE_NAMES must name at least one workflow state; skipping this run', { value: env.CANCEL_STATE_NAMES ?? null });
  }
  if (warnAfterDays === null || cancelAfterDays === null || !cancelStateNames) return null;
  if (cancelAfterDays <= warnAfterDays) {
    console.error('CANCEL_AFTER_DAYS must be greater than WARN_AFTER_DAYS; skipping this run', { warnAfterDays, cancelAfterDays });
    return null;
  }
  return { warnAfterDays, cancelAfterDays, graceDays: cancelAfterDays - warnAfterDays, cancelStateNames };
}

// One initial attempt plus five retries.
const MAX_ATTEMPTS = 6;
// Each post mentions at most this many owners, so it reads at most this many members.
const OWNERS_PER_STORY = 5;
// A person's reply postpones the cancel. Slowpoke reads at most this many
// reply authors, newest first, to find the latest reply from a person.
const REPLY_AUTHORS_PER_STORY = 5;
// Workers on the free plan allow 50 subrequests per invocation. A Story due
// for cancelling costs up to 16, one page each: read it, list its comments,
// list the warning's replies, 5 reply-author reads, read its workflow's
// states, 5 owner reads, post the notice, and move it. Add a possible token
// refresh and it is 17, so 2 × 17 = 34 per alarm; a third would make 51.
// One alarm takes two and leaves the rest for the next.
const STORIES_PER_ALARM = 2;

type Nudge = {
  workspace_id: string;
  story_id: number;
  started_at: string;
  attempts: number;
};

/**
 * One instance for the whole deployment. It owns the credentials, so token
 * refresh and writes stay serialized, and a queue of nudges: one row per
 * Story and start that the daily sweep found stale. A row stays pending, due
 * when its cancel is, until the Story is cancelled, finished, or stopped.
 */
export class Slowpoke extends DurableObject<Env> {
  private readonly sql: SqlStorage;
  private readonly client: ShortcutClient;
  private serial: Promise<unknown> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS workspaces (id TEXT PRIMARY KEY, credentials TEXT NOT NULL)');
    // status: 'pending' (due at next_attempt_at), 'exhausted' (retries ran out; the next sweep restarts it if the Story is still stale),
    // 'stopped' (no cancel state, or a person reopened the Story; kept until the Story stops being stale).
    this.sql.exec(`CREATE TABLE IF NOT EXISTS nudges (
      workspace_id TEXT NOT NULL, story_id INTEGER NOT NULL, started_at TEXT NOT NULL,
      status TEXT NOT NULL, attempts INTEGER NOT NULL, next_attempt_at INTEGER,
      PRIMARY KEY (workspace_id, story_id, started_at)
    )`);
    this.sql.exec('CREATE INDEX IF NOT EXISTS nudges_due ON nudges (status, next_attempt_at)');
    this.client = new ShortcutClient({
      apiBase: env.SHORTCUT_API_BASE || 'https://api.app.shortcut.com',
      clientId: env.CLIENT_ID,
      clientSecret: env.CLIENT_SECRET,
      redirectUri: env.REDIRECT_URI,
      store: { setWorkspace: (id, credentials) => this.saveWorkspace(id, credentials) },
    });
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.serial.then(fn);
    this.serial = result.catch(() => {});
    return result;
  }

  private saveWorkspace(id: string, credentials: Credentials) {
    this.sql.exec('INSERT OR REPLACE INTO workspaces VALUES (?, ?)', id, JSON.stringify(credentials));
  }

  private workspaces(): { id: string; credentials: Credentials }[] {
    return this.sql.exec<{ id: string; credentials: string }>('SELECT id, credentials FROM workspaces').toArray()
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only saveWorkspace writes this column.
      .map(({ id, credentials }) => ({ id, credentials: JSON.parse(credentials) as Credentials }));
  }

  /** Completes the OAuth install. Returns the workspace id, or null when the exchange failed. */
  async authorize(code: string): Promise<string | null> {
    return this.exclusive(async () => {
      try {
        const { workspaceId, credentials, capabilities } = await this.client.exchangeAuthorizationCode(code);
        console.log('Slowpoke connected', { workspaceId, slug: credentials.slug, scopes: credentials.scopes, capabilities: capabilities ?? 'unknown' });
        return workspaceId;
      } catch (error) {
        console.error('Slowpoke OAuth failed', { name: error instanceof Error ? error.name : typeof error,
          status: error instanceof ShortcutApiError ? error.status : undefined });
        return null;
      }
    });
  }

  /**
   * Finds every Story in progress for more than `days` days (the warning
   * threshold), in one workspace or in all of them, and queues one row per
   * Story and start. The search index can lag, so it only nominates: the
   * alarm re-reads each Story before it acts.
   */
  async sweep(days: number, workspaceId?: string): Promise<void> {
    return this.exclusive(async () => {
      for (const { id, credentials } of this.workspaces().filter((workspace) => workspaceId === undefined || workspace.id === workspaceId)) {
        let stories;
        try {
          stories = await this.client.searchStartedStories(id, credentials);
        } catch (error) {
          // Leave this workspace's queue as it was; the next sweep tries again.
          console.error('Slowpoke search failed', { workspaceId: id, name: error instanceof Error ? error.name : typeof error,
            status: error instanceof ShortcutApiError ? error.status : undefined });
          continue;
        }
        const now = Date.now();
        const stale = new Map<string, [storyId: number, start: string]>();
        for (const story of stories) {
          const start = storyStart(story);
          if (start !== null && isStale(story, now, days)) stale.set(`${story.id}:${start}`, [story.id, start]);
        }
        for (const [storyId, start] of stale.values()) {
          this.sql.exec("INSERT OR IGNORE INTO nudges VALUES (?, ?, ?, 'pending', 0, ?)", id, storyId, start, now);
          // A Story still stale after its retries ran out gets a fresh set each
          // day, so an outage delays its warning or cancel by a day at most.
          this.sql.exec("UPDATE nudges SET status = 'pending', attempts = 0, next_attempt_at = ? WHERE workspace_id = ? AND story_id = ? AND started_at = ? AND status = 'exhausted'",
            now, id, storyId, start);
        }
        // Keep only what is stale today. A row for a Story still stale keeps its
        // next_attempt_at and its status, so a sweep never brings a cancel
        // forward or restarts a stopped row.
        for (const row of this.sql.exec<{ story_id: number; started_at: string }>(
          'SELECT story_id, started_at FROM nudges WHERE workspace_id = ?', id).toArray()) {
          if (!stale.has(`${row.story_id}:${row.started_at}`)) {
            this.sql.exec('DELETE FROM nudges WHERE workspace_id = ? AND story_id = ? AND started_at = ?', id, row.story_id, row.started_at);
          }
        }
        console.log('Slowpoke sweep', { workspaceId: id, started: stories.length, stale: stale.size });
      }
      await this.schedule();
    });
  }

  async alarm(): Promise<void> {
    return this.exclusive(async () => {
      const settings = readSettings(this.env);
      // No new alarm: the next sweep with good settings schedules one.
      if (!settings) return;
      try {
        const due = this.sql.exec<Nudge>(
          "SELECT workspace_id, story_id, started_at, attempts FROM nudges WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY next_attempt_at LIMIT ?",
          Date.now(), STORIES_PER_ALARM).toArray();
        const workspaces = new Map(this.workspaces().map(({ id, credentials }) => [id, credentials]));
        // Members read in this run, by workspace and id; null when not found. Never stored.
        const members = new Map<string, Member | null>();
        for (const nudge of due) await this.attempt(nudge, workspaces.get(nudge.workspace_id), settings, members);
      } finally {
        await this.schedule();
      }
    });
  }

  private async attempt(nudge: Nudge, credentials: Credentials | undefined, settings: Settings, members: Map<string, Member | null>) {
    const key = [nudge.workspace_id, nudge.story_id, nudge.started_at];
    const set = (assignments: string, ...values: (string | number | null)[]) =>
      this.sql.exec(`UPDATE nudges SET ${assignments} WHERE workspace_id = ? AND story_id = ? AND started_at = ?`, ...values, ...key);
    const remove = () => this.sql.exec('DELETE FROM nudges WHERE workspace_id = ? AND story_id = ? AND started_at = ?', ...key);
    // An attempt interrupted after its reservation still counts.
    if (nudge.attempts >= MAX_ATTEMPTS) {
      set("status = 'exhausted', next_attempt_at = NULL");
      return;
    }
    // Reserve the attempt before any API call, so a crash cannot retry forever.
    const attempts = nudge.attempts + 1;
    set('attempts = ?, next_attempt_at = ?', attempts, Date.now() + 60_000);
    await this.schedule();
    const log = { workspaceId: nudge.workspace_id, storyId: nudge.story_id, startedAt: nudge.started_at, attempts };
    try {
      if (!credentials) throw new Error('No credentials for workspace');
      const story = await this.client.getStory(nudge.workspace_id, credentials, nudge.story_id);
      // Deleted, finished, archived, or restarted since the sweep: this nudge is moot.
      if (!story || !inProgress(story) || storyStart(story) !== nudge.started_at) {
        remove();
        console.log('Slowpoke skipped a Story no longer in progress', log);
        return;
      }
      const outcome = await this.step(nudge.workspace_id, credentials, story, nudge.started_at, settings, members);
      if (outcome === 'cancelled') {
        remove();
        console.log('Slowpoke cancelled a Story', log);
      } else if (outcome === 'stopped') {
        set("status = 'stopped', attempts = 0, next_attempt_at = NULL");
        console.log('Slowpoke stopped for this start', log);
      } else {
        set("status = 'pending', attempts = 0, next_attempt_at = ?", outcome.dueAt);
      }
    } catch (error) {
      const exhausted = attempts >= MAX_ATTEMPTS;
      set('status = ?, next_attempt_at = ?', exhausted ? 'exhausted' : 'pending',
        exhausted ? null : Date.now() + Math.min(60_000, 1_000 * 2 ** attempts));
      console.error(exhausted ? `Slowpoke gave up after ${MAX_ATTEMPTS} attempts` : 'Slowpoke attempt failed; retry scheduled', {
        ...log, name: error instanceof Error ? error.name : typeof error,
        status: error instanceof ShortcutApiError ? error.status : undefined,
      });
    }
  }

  /**
   * One step of the rule for a Story still in progress since `start`. The
   * thread is read right before every write, so a rerun from any point posts
   * nothing twice. Returns when to look again, or that this start is done with.
   */
  private async step(workspaceId: string, credentials: Credentials, story: StoryDetail, start: string, settings: Settings,
    members: Map<string, Member | null>): Promise<{ dueAt: number } | 'cancelled' | 'stopped'> {
    let reads = 0;
    const member = async (id: string, capped: boolean) => {
      const cached = `${workspaceId}:${id}`;
      if (!members.has(cached)) {
        if (capped && reads >= REPLY_AUTHORS_PER_STORY) return undefined;
        reads++;
        members.set(cached, await this.client.getMember(workspaceId, credentials, id));
      }
      return members.get(cached) ?? null;
    };
    // Owners come from the re-read Story. Each is a member read: `owners`
    // can't tell an agent from a person, and with no webhook delivery there
    // is no @-handle to take.
    const mentions = async () => {
      const owners: (Member | null)[] = [];
      for (const { id } of story.owners.entities.slice(0, OWNERS_PER_STORY)) owners.push((await member(id, false)) ?? null);
      return mentionPrefix(owners);
    };
    const post = async (text: string, kind: Parameters<typeof marker>[0], parentCommentId?: number) =>
      this.client.postComment(workspaceId, credentials, story.id, await mentions() + text, marker(kind, start), parentCommentId);
    const findCancelState = async () =>
      cancelState(await this.client.listWorkflowStates(workspaceId, credentials, story.workflow.id), settings.cancelStateNames);
    const cancel = async (thread: Thread, notify: boolean) => {
      // Only the Story's own workflow: never move a Story to another one.
      const state = await findCancelState();
      if (!state) {
        await post(noCancelStateText(start, Date.now(), settings.cancelStateNames), 'no-cancel-state', thread.warningId);
        return 'stopped';
      }
      // Without the scope the move can only fail, and the notice would say
      // the Story moved when it has not. Post nothing; look again tomorrow.
      if (!canMoveStories(credentials)) {
        console.error('Slowpoke cannot move Stories: click Activate again to grant Create Stories', { workspaceId, storyId: story.id });
        return { dueAt: Date.now() + DAY_MS };
      }
      // The notice goes first, as in Estimate Guardian: a retry that finds it
      // with the Story still in progress only moves the Story.
      if (notify) await post(cancelText(start, Date.now(), state.name), 'cancel', thread.warningId);
      await this.client.moveStory(workspaceId, credentials, story.id, state.id);
      return 'cancelled';
    };

    const thread = await this.client.readThread(workspaceId, credentials, story.id, start);
    if (thread === 'left-alone') return 'stopped';
    if (!thread) {
      const state = await findCancelState();
      // Nothing to warn about: say once that this workflow can't be cancelled.
      if (!state) {
        await post(noCancelStateText(start, Date.now(), settings.cancelStateNames), 'no-cancel-state');
        return 'stopped';
      }
      const now = Date.now();
      await post(warningText(start, now, state.name, cancelDueAt(start, now, null, settings), settings.graceDays), 'warn');
      console.log('Slowpoke warned on a Story', { workspaceId, storyId: story.id, startedAt: start });
      // Shortcut stamps the warning while handling the post, so the time
      // after the response is never earlier than its created_at: no early wake-up.
      return { dueAt: cancelDueAt(start, Date.now(), null, settings) };
    }
    if (thread.noCancelStateNotice) return 'stopped';
    if (thread.cancelNoticeAt !== null) {
      // The notice exists and the Story is still in progress. A move after
      // the notice was a person reopening it; otherwise Slowpoke's own move failed.
      if (story.moved_at !== null && Date.parse(story.moved_at) > thread.cancelNoticeAt) return 'stopped';
      return cancel(thread, false);
    }
    // The latest reply from a person, newest first: stop at the first person found.
    let lastHumanReplyAt: number | null = null;
    for (const reply of thread.replies) {
      const author = await member(reply.authorId, true);
      if (author === undefined) break;
      if (author?.agent === null) {
        lastHumanReplyAt = reply.at;
        break;
      }
    }
    const dueAt = cancelDueAt(start, thread.warnedAt, lastHumanReplyAt, settings);
    return Date.now() < dueAt ? { dueAt } : cancel(thread, true);
  }

  private async schedule() {
    const [{ at }] = this.sql.exec<{ at: number | null }>("SELECT MIN(next_attempt_at) AS at FROM nudges WHERE status = 'pending'").toArray();
    if (at === null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(Math.max(Date.now() + 100, at));
  }
}
