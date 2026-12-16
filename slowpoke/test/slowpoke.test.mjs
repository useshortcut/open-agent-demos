import assert from 'node:assert/strict';
import { it } from 'node:test';
import { AGENT, DAY, NOW, daysAgo, setup } from './harness.mjs';

async function connected(t, vars) {
  const h = setup(t, vars);
  await h.connect();
  return h;
}

it('warns on Stories in progress for more than 21 days, counting from the start override when there is one', async (t) => {
  const h = await connected(t);
  h.shortcut.add(1, { started_at: '2026-11-16T09:00:00Z' });
  h.shortcut.add(2, { started_at: daysAgo(10) });
  h.shortcut.add(3, { started_at: daysAgo(21.01) }); // just over the threshold
  h.shortcut.add(4, { started_at: daysAgo(20.99) });
  h.shortcut.add(5, { started_at: daysAgo(60), started_at_override: daysAgo(5) });
  h.shortcut.add(6, { started_at: daysAgo(5), started_at_override: daysAgo(30) });
  h.shortcut.add(7, { started_at: daysAgo(60), completed: true });
  h.shortcut.add(8, { started_at: daysAgo(60), archived: true });
  h.shortcut.add(9, { started_at: null });
  await h.cron();
  await h.drain();
  assert.deepEqual(h.shortcut.posts.map((post) => post.storyId).sort(), [1, 3, 6]);
  assert.deepEqual(h.shortcut.postedOn(1).map(({ at, ...post }) => post), [{ storyId: 1, parent: undefined, externalId: 'slowpoke:warn:2026-11-16T09:00:00Z',
    text: 'This Story has been in progress for 22 days, since Nov 16, 2026. Slowpoke will move it to Cancelled on Dec 15, 2026. ' +
      "Reply here if it's still needed and that pushes the date back a week." }]);
  assert.match(h.shortcut.postedOn(6)[0].text, /in progress for 30 days/);
  assert.equal(h.shortcut.moves.length, 0);
  assert.equal(h.storage.alarmAt, h.shortcut.posts[0].at + 7 * DAY, 'The first cancel is due a week after the warnings');
});

it('warns once per start, across sweeps, alarms, and restarts', async (t) => {
  const h = await connected(t);
  const story = h.shortcut.add(1, { started_at: daysAgo(22) });
  await h.cron();
  await h.drain();
  const due = h.storage.alarmAt;
  t.mock.timers.tick(DAY);
  h.restart();
  await h.cron();
  await h.drain();
  assert.equal(h.storage.alarmAt, due, 'A sweep does not bring the cancel forward');
  assert.equal(h.shortcut.posts.length, 1);

  // Restarted: a new start is a new stint, and gets its own warning once it is stale.
  story.started_at = new Date(Date.now() - 21.5 * DAY).toISOString();
  await h.cron();
  await h.drain();
  await h.cron();
  await h.drain();
  assert.deepEqual(h.shortcut.posts.map((post) => [post.parent, post.externalId]),
    [[undefined, `slowpoke:warn:${daysAgo(22)}`], [undefined, `slowpoke:warn:${story.started_at}`]]);
});

it('cancels at 28 days: the notice in the warning thread first, then the move to Cancelled', async (t) => {
  const h = await connected(t);
  h.shortcut.member('ada');
  h.shortcut.add(1, { started_at: '2026-11-16T09:00:00Z', owners: ['ada'] });
  await h.cron();
  await h.drain();
  const warning = h.shortcut.comments.get(1)[0].id;
  assert.equal(h.storage.alarmAt, h.shortcut.posts[0].at + 7 * DAY, 'Dec 15, as the warning said');
  await h.alarm();
  assert.deepEqual(h.shortcut.writes.slice(1), [
    { kind: 'post', storyId: 1, parent: warning, externalId: 'slowpoke:cancel:2026-11-16T09:00:00Z', at: Date.now(),
      text: "@ada Moved to Cancelled after 29 days in progress. Move it back if it's still needed." },
    { kind: 'move', storyId: 1, stateId: 5003, at: Date.now() },
  ]);
  assert.equal(h.storage.alarmAt, null, 'A cancelled Story leaves the queue');
  t.mock.timers.tick(DAY);
  await h.cron();
  assert.equal(h.storage.alarmAt, null);
  assert.equal(h.shortcut.posts.length, 2);
});

it('does not cancel before 28 days in progress, even when the warning is more than a week old', async (t) => {
  const h = await connected(t);
  h.shortcut.add(1, { started_at: daysAgo(25) });
  h.shortcut.warning(1, daysAgo(10));
  await h.cron();
  await h.drain();
  assert.equal(h.shortcut.posts.length, 0);
  assert.equal(h.storage.alarmAt, NOW + 3 * DAY);
  await h.alarm();
  assert.deepEqual(h.shortcut.moves.map((move) => move.at), [NOW + 3 * DAY]);
});

it('does not cancel within a week of the warning, however long the Story has been in progress', async (t) => {
  const h = await connected(t);
  h.shortcut.add(1, { started_at: daysAgo(100) });
  await h.cron(); // the first run in a workspace full of old Stories
  await h.drain();
  assert.match(h.shortcut.posts[0].text, /^This Story has been in progress for 100 days, since .*\. Slowpoke will move it to Cancelled on Dec 15, 2026\./);
  t.mock.timers.tick(7 * DAY - 60_000);
  await h.cron();
  await h.drain(0);
  assert.equal(h.shortcut.moves.length, 0, 'A minute short of a week after the warning');
  await h.alarm();
  assert.deepEqual(h.shortcut.moves.map((move) => move.at), [h.shortcut.posts[0].at + 7 * DAY]);
});

it("postpones the cancel a week after each person's reply to the warning", async (t) => {
  const h = await connected(t);
  h.shortcut.member('ada');
  const story = h.shortcut.add(1, { started_at: daysAgo(22) });
  await h.cron();
  await h.drain();
  const warning = h.shortcut.comments.get(1)[0].id;
  t.mock.timers.tick(3 * DAY);
  const reply = Date.now();
  h.shortcut.comment(1, 'ada', new Date(reply).toISOString(), { parent: warning });
  await h.alarm(); // the old due time
  assert.equal(h.shortcut.moves.length, 0);
  assert.equal(h.storage.alarmAt, reply + 7 * DAY, 'A week after the reply');

  t.mock.timers.tick(5 * DAY);
  const second = Date.now();
  h.shortcut.comment(1, 'ada', new Date(second).toISOString(), { parent: warning });
  await h.alarm();
  assert.equal(h.shortcut.moves.length, 0);
  assert.equal(h.storage.alarmAt, second + 7 * DAY, 'A week after the second reply');
  await h.alarm();
  assert.equal(h.shortcut.moves.length, 1);
  assert.equal(story.completed, true);
  assert.equal(h.shortcut.posts.length, 2, 'Slowpoke does not answer the replies');
});

it('is not postponed by replies from Slowpoke, from an agent, or from a deleted comment', async (t) => {
  const h = await connected(t);
  h.shortcut.member('robot', { agent: { id: 'app' } });
  h.shortcut.member('ada');
  h.shortcut.add(1, { started_at: daysAgo(40) });
  const warning = h.shortcut.warning(1, daysAgo(8));
  h.shortcut.comment(1, 'ada', daysAgo(2), { parent: warning, deleted: true });
  h.shortcut.comment(1, 'robot', daysAgo(1), { parent: warning });
  h.shortcut.comment(1, AGENT, daysAgo(1), { parent: warning });
  await h.cron();
  await h.drain();
  assert.equal(h.shortcut.moves.length, 1);
});

it("counts a person's reply behind newer agent replies, up to five reply authors", async (t) => {
  const h = await connected(t);
  h.shortcut.member('ada');
  h.shortcut.member('grace');
  for (let n = 1; n <= 9; n++) h.shortcut.member(`robot${n}`, { agent: { id: 'app' } });
  h.shortcut.add(1, { started_at: daysAgo(40) });
  const warning = h.shortcut.warning(1, daysAgo(10));
  h.shortcut.comment(1, 'ada', daysAgo(3), { parent: warning });
  for (let n = 1; n <= 4; n++) h.shortcut.comment(1, `robot${n}`, daysAgo(2), { parent: warning });
  // Robots the first Story's read did not cache, so each costs a read.
  h.shortcut.add(2, { started_at: daysAgo(40) });
  const warning2 = h.shortcut.warning(2, daysAgo(10));
  h.shortcut.comment(2, 'grace', daysAgo(3), { parent: warning2 });
  for (let n = 5; n <= 9; n++) h.shortcut.comment(2, `robot${n}`, daysAgo(2), { parent: warning2 });
  await h.cron();
  await h.alarm();
  assert.deepEqual(h.shortcut.moves.map((move) => move.storyId), [2], 'Behind five agents, the person is not read');
  assert.equal(h.count('GET', /\/members\/ada$/), 1);
  assert.equal(h.count('GET', /\/members\/grace$/), 0);
});

it('moves to a state named Canceled, or to the names CANCEL_STATE_NAMES lists, matched without regard to case', async (t) => {
  const h = await connected(t, { CANCEL_STATE_NAMES: " won't fix , Cancelled" });
  h.shortcut.workflows.set(600, [{ id: 6001, name: 'Doing', type: 'started' }, { id: 6002, name: "Won't Fix", type: 'done' },
    { id: 6003, name: 'Cancelled', type: 'done' }]);
  h.shortcut.workflows.set(700, [{ id: 7001, name: 'Doing', type: 'started' }, { id: 7002, name: 'CANCELLED', type: 'done' }]);
  h.shortcut.add(1, { started_at: daysAgo(40), workflow: 600 });
  h.shortcut.add(2, { started_at: daysAgo(40), workflow: 700 });
  h.shortcut.warning(1, daysAgo(8));
  h.shortcut.warning(2, daysAgo(8));
  await h.cron();
  await h.drain();
  assert.deepEqual(h.shortcut.moves.map((move) => [move.storyId, move.stateId]), [[1, 6002], [2, 7002]]);
  assert.match(h.shortcut.postedOn(1)[0].text, /^Moved to Won't Fix after 40 days/);
});

it('takes Canceled by default, and never a matching state that is not a done state', async (t) => {
  const h = await connected(t);
  h.shortcut.workflows.set(600, [{ id: 6001, name: 'Cancelled', type: 'started' }, { id: 6002, name: 'Canceled', type: 'done' }]);
  h.shortcut.add(1, { started_at: daysAgo(22), workflow: 600 });
  await h.cron();
  await h.drain();
  assert.match(h.shortcut.posts[0].text, /Slowpoke will move it to Canceled on/);
  await h.alarm();
  assert.deepEqual(h.shortcut.moves.map((move) => move.stateId), [6002]);
});

it('with no state by those names, moves to the furthest-right done state, by board position', async (t) => {
  const h = await connected(t);
  // Listed out of board order: the position decides which done state is last.
  h.shortcut.workflows.set(600, [{ id: 6003, name: "Can't Reproduce", type: 'done', position: 6 }, { id: 6001, name: 'Doing', type: 'started', position: 1 },
    { id: 6002, name: 'Completed', type: 'done', position: 4 }, { id: 6004, name: 'Ideas', type: 'unstarted', position: 9 }]);
  h.shortcut.workflows.set(700, [{ id: 7001, name: 'Doing', type: 'started' }, { id: 7002, name: 'Finished', type: 'done' }, { id: 7003, name: 'Archived', type: 'done' }]);
  h.shortcut.add(1, { started_at: '2026-11-16T09:00:00Z', workflow: 600 });
  h.shortcut.add(2, { started_at: '2026-11-16T09:00:00Z', workflow: 700 });
  await h.cron();
  await h.drain();
  assert.match(h.shortcut.postedOn(1)[0].text, /Slowpoke will move it to Can't Reproduce on/);
  assert.match(h.shortcut.postedOn(2)[0].text, /Slowpoke will move it to Archived on/, 'Finished is not looked for by name');
  await h.alarm();
  assert.deepEqual(h.shortcut.moves.map((move) => move.stateId).sort(), [6003, 7003]);
});

it('says once, instead of warning, that the workflow has no done state, then leaves the Story alone', async (t) => {
  const h = await connected(t);
  h.shortcut.member('ada');
  h.shortcut.workflows.set(600, [{ id: 6001, name: 'Doing', type: 'started' }, { id: 6002, name: 'Cancelled', type: 'unstarted' }]);
  h.shortcut.add(1, { started_at: daysAgo(22), workflow: 600, owners: ['ada'] });
  await h.cron();
  await h.drain();
  assert.deepEqual(h.shortcut.posts.map((post) => [post.parent, post.externalId, post.text]), [[undefined,
    `slowpoke:no-cancel-state:${daysAgo(22)}`,
    '@ada This Story has been in progress for 22 days, but its workflow has no done state, so Slowpoke is leaving it as it is.']]);
  assert.equal(h.storage.alarmAt, null);
  for (let day = 0; day < 8; day++) {
    t.mock.timers.tick(DAY);
    await h.cron();
    assert.equal(h.storage.alarmAt, null, 'A stopped Story is never queued again');
  }
  assert.equal(h.shortcut.posts.length, 1);
  assert.equal(h.shortcut.moves.length, 0);
});

it('reads its earlier top-level no-cancel-state note, when local state is gone', async (t) => {
  const h = await connected(t);
  h.shortcut.workflows.set(600, [{ id: 6001, name: 'Doing', type: 'started' }]);
  h.shortcut.add(1, { started_at: daysAgo(40), workflow: 600 });
  h.shortcut.comment(1, AGENT, daysAgo(5), { externalId: `slowpoke:no-cancel-state:${daysAgo(40)}` });
  await h.cron();
  await h.drain();
  assert.equal(h.shortcut.posts.length, 0);
  assert.equal(h.count('GET', /\/workflows\//), 0, 'Stopped before reading the workflow');
  assert.equal(h.storage.alarmAt, null);
});

it('posts no cancel notice and moves nothing until the workspace grants story-write, then cancels', async (t) => {
  const h = setup(t);
  h.shortcut.scope = 'read comment-write';
  await h.connect();
  h.shortcut.add(1, { started_at: '2026-11-16T09:00:00Z' });
  await h.cron();
  await h.drain();
  assert.equal(h.shortcut.posts.length, 1, 'The warning needs only Create Comments');
  await h.alarm();
  assert.equal(h.shortcut.posts.length, 1, 'No notice claiming a move that cannot happen');
  assert.equal(h.shortcut.moves.length, 0);
  assert.match(JSON.stringify(h.logs), /click Activate again to grant Create Stories/);
  h.shortcut.scope = 'read story-write comment-write';
  await h.connect();
  t.mock.timers.tick(DAY);
  await h.alarm();
  assert.equal(h.shortcut.posts.length, 2);
  assert.deepEqual(h.shortcut.moves.map((move) => move.stateId), [5003]);
});

it('reads an earlier no-cancel-state notice from the thread, when local state is gone', async (t) => {
  const h = await connected(t);
  h.shortcut.workflows.set(600, [{ id: 6001, name: 'Doing', type: 'started' }]);
  h.shortcut.add(1, { started_at: daysAgo(40), workflow: 600 });
  const warning = h.shortcut.warning(1, daysAgo(12));
  h.shortcut.comment(1, AGENT, daysAgo(5), { parent: warning, externalId: `slowpoke:no-cancel-state:${daysAgo(40)}` });
  await h.cron();
  await h.drain();
  assert.equal(h.shortcut.posts.length, 0);
  assert.equal(h.count('GET', /\/workflows\//), 0, 'Stopped before reading the workflow');
  assert.equal(h.storage.alarmAt, null);
});

it('retries only the move when the notice was posted and the move failed', async (t) => {
  const h = await connected(t);
  h.shortcut.add(1, { started_at: daysAgo(40) });
  h.shortcut.warning(1, daysAgo(8));
  h.shortcut.fail.move = 503;
  await h.cron();
  await h.alarm();
  assert.equal(h.shortcut.posts.length, 1);
  assert.equal(h.shortcut.moves.length, 0);
  h.shortcut.fail.move = null;
  h.restart();
  await h.alarm();
  assert.equal(h.shortcut.posts.length, 1, 'No second notice');
  assert.equal(h.shortcut.moves.length, 1);
  assert.doesNotMatch(JSON.stringify(h.logs), /private/);
});

it('never cancels again a Story a person moved back after the cancel', async (t) => {
  const h = await connected(t);
  const story = h.shortcut.add(1, { started_at: daysAgo(40) });
  h.shortcut.warning(1, daysAgo(8));
  await h.cron();
  await h.drain();
  assert.equal(h.shortcut.moves.length, 1);
  t.mock.timers.tick(DAY);
  // Moved back into progress: same start, moved after the notice.
  Object.assign(story, { completed: false, workflow_state_id: 5001, moved_at: new Date(Date.now()).toISOString() });
  for (let day = 0; day < 10; day++) {
    await h.cron();
    await h.drain();
    t.mock.timers.tick(DAY);
  }
  assert.equal(h.shortcut.moves.length, 1);
  assert.equal(h.shortcut.posts.length, 1);
  assert.equal(h.storage.alarmAt, null);
});

it('drops a Story that finishes after its warning, and does not cancel it', async (t) => {
  const h = await connected(t);
  h.shortcut.add(1, { started_at: daysAgo(22) });
  h.shortcut.add(2, { started_at: daysAgo(22) });
  await h.cron();
  await h.drain();
  t.mock.timers.tick(DAY);
  h.shortcut.stories.get(1).completed = true;
  await h.cron();
  h.shortcut.stories.get(2).completed = true;
  t.mock.timers.tick(7 * DAY);
  await h.alarm();
  assert.equal(h.shortcut.posts.length, 2, 'Only the warnings');
  assert.equal(h.shortcut.moves.length, 0);
  assert.equal(h.storage.alarmAt, null, 'No rows are left');
});

it('reads its own warning by its marker: an earlier stint, another member, or a deleted comment does not count', async (t) => {
  const h = await connected(t);
  const start = daysAgo(22);
  h.shortcut.add(1, { started_at: start });
  h.shortcut.comment(1, AGENT, daysAgo(30), { externalId: `slowpoke:warn:${daysAgo(50)}` }); // an earlier stint
  h.shortcut.comment(1, 'someone-else', daysAgo(1), { externalId: `slowpoke:warn:${start}` });
  h.shortcut.comment(1, AGENT, daysAgo(1), { externalId: `slowpoke:warn:${start}`, deleted: true });
  h.shortcut.comment(1, AGENT, daysAgo(1)); // unmarked
  h.shortcut.add(2, { started_at: start });
  h.shortcut.warning(2, daysAgo(1)); // posted before local state was lost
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

it('does not act on a Story finished, restarted, or deleted between the sweep and the alarm', async (t) => {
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

it('retries a failing attempt up to six times in all, across restarts, then waits for the next sweep', async (t) => {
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

it('handles at most two Stories per alarm and schedules the rest', async (t) => {
  const h = await connected(t);
  for (let id = 1; id <= 5; id++) h.shortcut.add(id, { started_at: daysAgo(40) });
  await h.cron();
  await h.alarm();
  assert.equal(h.shortcut.posts.length, 2);
  assert.ok(h.storage.alarmAt <= Date.now() + 1_000, 'The rest are due now');
  await h.alarm();
  await h.alarm();
  assert.equal(h.shortcut.posts.length, 5);
  assert.equal(h.storage.alarmAt, h.shortcut.posts[0].at + 7 * DAY);
});

it('mentions the owners who are people, in the warning and in the cancel notice', async (t) => {
  const h = await connected(t);
  h.shortcut.member('ada');
  h.shortcut.member('grace');
  h.shortcut.member('robot', { agent: { id: 'app' } });
  h.shortcut.member('former', { disabled: true });
  h.shortcut.member('nameless', { mention_name: null });
  h.shortcut.add(1, { started_at: daysAgo(40), owners: ['ada', 'grace'] });
  h.shortcut.add(2, { started_at: daysAgo(40), owners: ['robot', 'former', 'nameless', 'gone', 'ada'] }); // 'gone' is a 404
  h.shortcut.add(3, { started_at: daysAgo(40) });
  await h.cron();
  await h.drain();
  const prefixes = () => h.shortcut.posts.map((post) => [post.storyId, post.text.slice(0, post.text.search(/This Story|Moved to/))]);
  assert.deepEqual(prefixes(), [[1, '@ada @grace '], [2, '@ada '], [3, '']]);
  assert.equal(h.count('GET', /\/members\/ada$/), 1, 'Two Stories in one alarm that share an owner read it once');

  await h.drain(7 * DAY);
  assert.deepEqual(prefixes().slice(3), [[1, '@ada @grace '], [2, '@ada '], [3, '']]);
  assert.ok(h.shortcut.posts.slice(3).every((post) => /Moved to Cancelled/.test(post.text)));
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

for (const name of ['WARN_AFTER_DAYS', 'CANCEL_AFTER_DAYS']) {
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

for (const value of ['', ' , ', undefined]) {
  it(`skips the run and says why when CANCEL_STATE_NAMES is ${JSON.stringify(value)}`, async (t) => {
    const h = await connected(t, { CANCEL_STATE_NAMES: value });
    h.shortcut.add(1, { started_at: daysAgo(400) });
    const before = h.requests.length;
    await h.cron();
    assert.equal(h.requests.length, before);
    assert.match(JSON.stringify(h.logs), /CANCEL_STATE_NAMES must name at least one workflow state/);
  });
}

for (const [warn, cancel] of [['28', '28'], ['28', '21']]) {
  it(`skips the run when CANCEL_AFTER_DAYS is ${cancel} and WARN_AFTER_DAYS is ${warn}`, async (t) => {
    const h = await connected(t, { WARN_AFTER_DAYS: warn, CANCEL_AFTER_DAYS: cancel });
    h.shortcut.add(1, { started_at: daysAgo(400) });
    const before = h.requests.length;
    await h.cron();
    assert.equal(h.requests.length, before);
    assert.match(JSON.stringify(h.logs), /CANCEL_AFTER_DAYS must be greater than WARN_AFTER_DAYS/);
  });
}

it('skips a due cancel while a setting is bad, and resumes at the next sweep after a fix', async (t) => {
  const h = await connected(t);
  h.shortcut.add(1, { started_at: daysAgo(22) });
  await h.cron();
  await h.drain();
  h.env.CANCEL_AFTER_DAYS = 'monthly';
  await h.alarm();
  assert.equal(h.shortcut.moves.length, 0);
  assert.equal(h.storage.alarmAt, null);
  h.env.CANCEL_AFTER_DAYS = '28';
  await h.cron();
  await h.drain();
  assert.equal(h.shortcut.moves.length, 1);
});

it('reads the thresholds from WARN_AFTER_DAYS and CANCEL_AFTER_DAYS', async (t) => {
  const h = await connected(t, { WARN_AFTER_DAYS: '7', CANCEL_AFTER_DAYS: '10' });
  h.shortcut.add(1, { started_at: daysAgo(8) });
  h.shortcut.add(2, { started_at: daysAgo(6) });
  await h.cron();
  await h.drain();
  assert.deepEqual(h.shortcut.posts.map((post) => post.storyId), [1]);
  assert.match(h.shortcut.posts[0].text, /pushes the date back 3 days\.$/);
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
  const h = setup(t, { CANCEL_AFTER_DAYS: 'monthly' });
  h.shortcut.add(1, { started_at: daysAgo(40) });
  await h.connect();
  assert.equal(h.count('GET', /\/stories\/search$/), 0);
  assert.match(JSON.stringify(h.logs), /CANCEL_AFTER_DAYS must be a positive whole number/);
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
  assert.match(JSON.stringify(h.logs), /Slowpoke connected.*"read","story-write","comment-write"/);
  assert.doesNotMatch(JSON.stringify(h.logs), /private|good-code|bad-code|access-|refresh-/);
});
