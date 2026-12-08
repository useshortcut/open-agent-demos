import assert from 'node:assert/strict';
import { it } from 'node:test';
import { AGENT, DAY, NOW, daysAgo, setup } from './harness.mjs';

async function connected(t, vars) {
  const h = setup(t, vars);
  await h.connect();
  return h;
}

it('comments on Stories in progress for more than 28 days, counting from the start override when there is one', async (t) => {
  const h = await connected(t);
  h.shortcut.add(1, { started_at: '2026-10-28T09:00:00Z' });
  h.shortcut.add(2, { started_at: daysAgo(10) });
  h.shortcut.add(3, { started_at: daysAgo(28.01) }); // just over the threshold
  h.shortcut.add(4, { started_at: daysAgo(27.99) });
  h.shortcut.add(5, { started_at: daysAgo(60), started_at_override: daysAgo(5) });
  h.shortcut.add(6, { started_at: daysAgo(5), started_at_override: daysAgo(30) });
  h.shortcut.add(7, { started_at: daysAgo(60), completed: true });
  h.shortcut.add(8, { started_at: daysAgo(60), archived: true });
  h.shortcut.add(9, { started_at: null });
  await h.cron();
  await h.drain();
  assert.deepEqual(h.shortcut.posts.map((post) => post.storyId).sort(), [1, 3, 6]);
  assert.equal(h.shortcut.postedOn(1)[0].text, "This Story has been in progress for 41 days, since Oct 28, 2026. If it's still moving, a quick update here helps; if it's stuck, consider splitting it or noting what's blocking it.");
  assert.match(h.shortcut.postedOn(6)[0].text, /in progress for 30 days/);
  assert.equal(h.storage.alarmAt, h.shortcut.posts[0].at + 7 * DAY, 'The next check is a week after the comments');
});

it('posts one comment per start, across sweeps, alarms, and restarts', async (t) => {
  const h = await connected(t);
  const story = h.shortcut.add(1, { started_at: daysAgo(40) });
  await h.cron();
  await h.drain();
  const followUp = h.storage.alarmAt;
  t.mock.timers.tick(DAY);
  h.restart();
  await h.cron();
  await h.drain();
  assert.equal(h.storage.alarmAt, followUp, 'A sweep does not bring the follow-up forward');
  assert.equal(h.shortcut.posts.length, 1);

  // Restarted after the comment: a new start is a new stint, and gets its own comment once it is stale.
  t.mock.timers.tick(30 * DAY);
  Object.assign(story, { started_at: new Date(Date.now() - 29 * DAY).toISOString() });
  await h.cron();
  await h.drain();
  await h.cron();
  await h.drain();
  assert.deepEqual(h.shortcut.posts.map((post) => post.parent), [undefined, undefined], 'Each start gets its own top-level comment');
});

it('replies in its thread once a week has passed since its last comment there, and not before', async (t) => {
  const h = await connected(t);
  h.shortcut.add(1, { started_at: '2026-10-28T09:00:00Z' });
  const root = h.shortcut.comment(1, AGENT, daysAgo(6));
  await h.cron();
  await h.alarm();
  assert.equal(h.shortcut.posts.length, 0, 'Six days after its comment, Slowpoke waits');
  assert.equal(h.storage.alarmAt, NOW + DAY);

  await h.alarm();
  assert.deepEqual(h.shortcut.posts, [{ storyId: 1, parent: root, text: 'Still in progress: 42 days since Oct 28, 2026.', at: NOW + DAY }]);
  assert.equal(h.storage.alarmAt, NOW + 8 * DAY, 'The latest reply, not the thread root, sets the clock');
  h.restart();
  await h.alarm();
  assert.deepEqual(h.shortcut.posts.map((post) => [post.parent, post.at]), [[root, NOW + DAY], [root, NOW + 8 * DAY]]);
});

it("counts only its own live comments in the thread: another member's reply does not reset the clock", async (t) => {
  const h = await connected(t);
  h.shortcut.add(1, { started_at: daysAgo(60) });
  const root = h.shortcut.comment(1, AGENT, daysAgo(20));
  h.shortcut.comment(1, AGENT, daysAgo(15)); // a second top-level comment: the earliest is the thread
  h.shortcut.comment(1, AGENT, daysAgo(10), { parent: root });
  h.shortcut.comment(1, 'someone-else', daysAgo(1), { parent: root });
  h.shortcut.comment(1, AGENT, daysAgo(2), { parent: root, deleted: true });
  h.shortcut.add(2, { started_at: daysAgo(60) });
  const root2 = h.shortcut.comment(2, AGENT, daysAgo(20));
  h.shortcut.comment(2, AGENT, daysAgo(3), { parent: root2 });
  await h.cron();
  await h.drain();
  assert.deepEqual(h.shortcut.posts.map((post) => [post.storyId, post.parent]), [[1, root]]);
});

it('starts a new thread when its first comment was deleted', async (t) => {
  const h = await connected(t);
  h.shortcut.add(1, { started_at: daysAgo(40) });
  const root = h.shortcut.comment(1, AGENT, daysAgo(10), { deleted: true });
  h.shortcut.comment(1, AGENT, daysAgo(3), { parent: root });
  await h.cron();
  await h.drain();
  assert.equal(h.shortcut.posts.length, 1);
  assert.equal(h.shortcut.posts[0].parent, undefined);
  assert.match(h.shortcut.posts[0].text, /^This Story has been in progress for 40 days/);
});

it('stops following up once the Story is finished, whether the sweep or the alarm sees it first', async (t) => {
  const h = await connected(t);
  h.shortcut.add(1, { started_at: daysAgo(40) });
  h.shortcut.add(2, { started_at: daysAgo(40) });
  await h.cron();
  await h.drain();
  h.shortcut.stories.get(1).completed = true;
  t.mock.timers.tick(DAY);
  await h.cron();
  h.shortcut.stories.get(2).completed = true;
  await h.alarm();
  assert.equal(h.shortcut.posts.length, 2, 'Only the first comments');
  assert.equal(h.storage.alarmAt, null, 'No rows are left');
});

it('reads its own comments to decide: an earlier stint does not count, nor does another member or a deleted comment', async (t) => {
  const h = await connected(t);
  h.shortcut.add(1, { started_at: daysAgo(40) });
  h.shortcut.comment(1, AGENT, daysAgo(41)); // before this start
  h.shortcut.comment(1, 'someone-else', daysAgo(1));
  h.shortcut.comment(1, AGENT, daysAgo(1), { deleted: true });
  h.shortcut.add(2, { started_at: daysAgo(40) });
  h.shortcut.comment(2, AGENT, daysAgo(2)); // after this start: posted before local state was lost
  await h.cron();
  await h.drain();
  assert.deepEqual(h.shortcut.posts.map((post) => post.storyId), [1]);
});

it('follows every page of the search, and a failed page leaves the queue as it was', async (t) => {
  const h = await connected(t);
  h.shortcut.pageSize = 1;
  h.shortcut.add(1, { started_at: daysAgo(40) });
  h.shortcut.add(2, { started_at: daysAgo(40) });
  h.shortcut.add(3, { started_at: daysAgo(40) });
  await h.cron();
  assert.equal(h.requests.filter((r) => r.path.endsWith('/stories/search') && r.query.includes('cursor=')).length, 2);

  // A partial list must not look like "Stories 2 and 3 are no longer stale".
  h.shortcut.failSearchPage = 2;
  await h.cron();
  assert.match(JSON.stringify(h.logs), /Slowpoke search failed/);
  await h.drain();
  assert.deepEqual(h.shortcut.posts.map((post) => post.storyId), [1, 2, 3]);
  assert.doesNotMatch(JSON.stringify(h.logs), /cursor|private|access-|refresh-/);
});

it('does not comment on a Story finished, restarted, or deleted between the sweep and the alarm', async (t) => {
  const h = await connected(t);
  h.shortcut.add(1, { started_at: daysAgo(40) });
  h.shortcut.add(2, { started_at: daysAgo(40) });
  h.shortcut.add(3, { started_at: daysAgo(40) });
  await h.cron();
  h.shortcut.stories.get(1).completed = true;
  h.shortcut.stories.get(2).started_at = daysAgo(1);
  h.shortcut.stories.delete(3);
  await h.drain();
  assert.equal(h.shortcut.posts.length, 0);
  assert.equal(h.count('GET', /\/comments$/), 0, 'A moot nudge never scans comments');
  assert.equal(h.count('GET', /\/stories\/3$/), 1, 'A deleted Story is not retried');
});

it('retries a failing nudge up to six attempts in all, across restarts, then waits for the next sweep', async (t) => {
  const h = await connected(t);
  h.shortcut.add(1, { started_at: daysAgo(40) });
  h.shortcut.fail.post = 500;
  await h.cron();
  for (let attempt = 1; attempt <= 6; attempt++) {
    await h.alarm();
    h.restart();
  }
  assert.equal(h.storage.alarmAt, null);
  assert.equal(h.count('POST', /\/comments$/), 6);
  assert.match(JSON.stringify(h.logs), /Slowpoke gave up after 6 attempts/);
  h.shortcut.fail.post = null;
  await h.cron();
  assert.notEqual(h.storage.alarmAt, null, 'The next sweep gives a still-stale Story a fresh set of attempts');
  await h.alarm();
  assert.equal(h.shortcut.posts.length, 1, 'It posts once the API recovers');
  assert.doesNotMatch(JSON.stringify(h.logs), /private/);
});

it('handles at most five Stories per alarm and schedules the rest', async (t) => {
  const h = await connected(t);
  for (let id = 1; id <= 7; id++) h.shortcut.add(id, { started_at: daysAgo(40) });
  await h.cron();
  await h.alarm();
  assert.equal(h.shortcut.posts.length, 5);
  assert.notEqual(h.storage.alarmAt, null);
  await h.alarm();
  assert.equal(h.shortcut.posts.length, 7);
  assert.equal(h.storage.alarmAt, h.shortcut.posts[0].at + 7 * DAY);
});

it('mentions the owners who are people, in the comment and in each reply', async (t) => {
  const h = await connected(t);
  h.shortcut.member('ada');
  h.shortcut.member('grace');
  h.shortcut.member('robot', { agent: { id: 'app' } });
  h.shortcut.member('former', { disabled: true });
  h.shortcut.member('nameless', { mention_name: null });
  h.shortcut.add(1, { started_at: daysAgo(40), owners: ['ada'] });
  h.shortcut.add(2, { started_at: daysAgo(40), owners: ['ada', 'grace'] });
  h.shortcut.add(3, { started_at: daysAgo(40) });
  h.shortcut.add(4, { started_at: daysAgo(40), owners: ['robot'] });
  h.shortcut.add(5, { started_at: daysAgo(40), owners: ['robot', 'former', 'nameless', 'gone', 'grace'] }); // 'gone' is a 404
  await h.cron();
  await h.drain();
  const prefixes = () => h.shortcut.posts.map((post) => [post.storyId, post.text.slice(0, post.text.search(/This Story|Still in progress/))]);
  assert.deepEqual(prefixes(), [[1, '@ada '], [2, '@ada @grace '], [3, ''], [4, ''], [5, '@grace ']]);
  assert.equal(h.count('GET', /\/members\/ada$/), 1, 'Two Stories that share an owner read it once per alarm');

  await h.alarm();
  assert.deepEqual(prefixes().slice(5), [[1, '@ada '], [2, '@ada @grace '], [3, ''], [4, ''], [5, '@grace ']]);
  assert.ok(h.shortcut.posts.slice(5).every((post) => /Still in progress/.test(post.text)));
  assert.equal(h.count('GET', /\/members\/ada$/), 2, 'A later alarm reads members again');
});

it('mentions at most five owners, and takes them from the Story as it is at the alarm', async (t) => {
  const h = await connected(t);
  const owners = ['o1', 'o2', 'o3', 'o4', 'o5', 'o6', 'o7'];
  for (const id of owners) h.shortcut.member(id);
  const story = h.shortcut.add(1, { started_at: daysAgo(40), owners: owners.slice(0, 6) });
  await h.cron();
  story.owners.entities.unshift({ id: 'o7' }); // added between the sweep and the alarm
  await h.drain();
  assert.match(h.shortcut.posts[0].text, /^@o7 @o1 @o2 @o3 @o4 This Story/);
  assert.equal(h.count('GET', /\/members\//), 5);
});

for (const name of ['STALE_AFTER_DAYS', 'FOLLOW_UP_DAYS']) {
  for (const value of ['four weeks', '0', '-3', '2.5', '', undefined]) {
    it(`skips the run and says why when ${name} is ${JSON.stringify(value)}`, async (t) => {
      const h = await connected(t, { [name]: value });
      h.shortcut.add(1, { started_at: daysAgo(400) });
      const before = h.requests.length;
      await h.cron();
      assert.equal(h.requests.length, before);
      assert.match(JSON.stringify(h.logs), new RegExp(`${name} must be a positive whole number`));
    });
  }
}

it('skips a due follow-up while FOLLOW_UP_DAYS is bad, and resumes at the next sweep after a fix', async (t) => {
  const h = await connected(t);
  h.shortcut.add(1, { started_at: daysAgo(40) });
  await h.cron();
  await h.drain();
  h.env.FOLLOW_UP_DAYS = 'weekly';
  await h.alarm();
  assert.equal(h.shortcut.posts.length, 1);
  assert.equal(h.storage.alarmAt, null);
  assert.match(JSON.stringify(h.logs), /FOLLOW_UP_DAYS must be a positive whole number/);
  h.env.FOLLOW_UP_DAYS = '7';
  await h.cron();
  await h.drain();
  assert.equal(h.shortcut.posts.length, 2);
  assert.equal(h.shortcut.posts[1].parent, 1);
});

it('reads the threshold from STALE_AFTER_DAYS and the interval from FOLLOW_UP_DAYS', async (t) => {
  const h = await connected(t, { STALE_AFTER_DAYS: '7', FOLLOW_UP_DAYS: '3' });
  h.shortcut.add(1, { started_at: daysAgo(8) });
  h.shortcut.add(2, { started_at: daysAgo(6) });
  await h.cron();
  await h.drain();
  assert.deepEqual(h.shortcut.posts.map((post) => post.storyId), [1]);
  assert.equal(h.storage.alarmAt, h.shortcut.posts[0].at + 3 * DAY);
});

it('checks a workspace when it is installed, without waiting for the daily run', async (t) => {
  const h = setup(t);
  h.shortcut.add(1, { started_at: daysAgo(40) });
  await h.connect();
  await h.drain();
  assert.equal(h.shortcut.posts.length, 1);
});

it("checks only the newly installed workspace, and leaves other workspaces' queues alone", async (t) => {
  const h = await connected(t);
  h.shortcut.add(1, { started_at: daysAgo(40) });
  await h.cron(); // queues Story 1 in the first workspace
  const searches = h.count('GET', /\/acme\/stories\/search$/);
  await h.connect('beta-code');
  assert.equal(h.count('GET', /\/acme\/stories\/search$/), searches);
  assert.equal(h.count('GET', /\/beta\/stories\/search$/), 1);
  await h.drain();
  assert.deepEqual(h.shortcut.posts.map((post) => post.storyId), [1]);
});

it('still installs when a setting is bad, and skips the check', async (t) => {
  const h = setup(t, { FOLLOW_UP_DAYS: 'weekly' });
  h.shortcut.add(1, { started_at: daysAgo(40) });
  await h.connect();
  assert.equal(h.count('GET', /\/stories\/search$/), 0);
  assert.match(JSON.stringify(h.logs), /FOLLOW_UP_DAYS must be a positive whole number/);
});

it('persists a refreshed token, so the next run after a restart uses it', async (t) => {
  const h = setup(t);
  h.shortcut.expiresAt = new Date(Date.now() + 60_000).toISOString(); // inside the five-minute refresh window
  h.shortcut.add(1, { started_at: daysAgo(40) });
  await h.connect(); // the check at install refreshes
  assert.equal(h.shortcut.tokens, 2, 'code exchange, then one refresh');
  h.restart();
  await h.drain();
  assert.equal(h.shortcut.tokens, 2, 'The restarted object reads the refreshed token instead of refreshing again');
  assert.ok(h.requests.filter((r) => r.path.startsWith('/api/')).every((r) => r.auth === 'Bearer access-2'));
  assert.equal(h.shortcut.posts.length, 1);
});

it('serves health and the OAuth callback, needs its secrets, and has no webhook', async (t) => {
  const h = setup(t, { CLIENT_SECRET: ' ' });
  assert.equal((await h.request('/')).status, 200);
  assert.equal((await h.request('/oauth/callback?code=good-code')).status, 503);
  h.env.CLIENT_SECRET = 'private-client';
  assert.equal((await h.request('/webhook')).status, 404);
  assert.equal((await h.request('/oauth/callback?error=access_denied')).status, 400);
  assert.equal((await h.request('/oauth/callback?code=bad-code')).status, 502);
  await h.connect();
  assert.match(JSON.stringify(h.logs), /Slowpoke connected.*"read","comment-write"/);
  assert.doesNotMatch(JSON.stringify(h.logs), /private|good-code|bad-code|access-|refresh-/);
});
