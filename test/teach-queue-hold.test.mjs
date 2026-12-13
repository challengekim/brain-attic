// 2026-12-08: «c 설명하기» waits for an answer (no silent 7-day auto-apply), the teach queue never holds the same
// article twice, a conversation session keeps its full explanation, and the queue can be shown in the app.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { testCtx, startServer } from './helpers.mjs';
import { createProposal, decide, expireStale, getProposal, listProposals, saveProposal, isOverdue, dueLabel, reclassify, isApplicable } from '../src/proposals.mjs';
import { apply, queuedDuplicate } from '../src/apply.mjs';
import * as api from '../src/notify/decision-api.mjs';
import { resendUnsent } from '../src/notify/index.mjs';
import { pushTeachQueue, queueSnapshot, teachQueueOpts } from '../src/notify/teach-queue.mjs';
import { teach, nestHeadings } from '../src/teach.mjs';
import { review } from '../src/review.mjs';
import { TRIAGE_SCHEMA, triageInputKey } from '../src/triage.mjs';
import { atticPath, ensureSkeleton } from '../src/vault.mjs';

const T0 = new Date('2026-10-01T00:00:00Z');
const DAY = 86400000;
const teachP = (title, extra = {}) => ({ kind: 'teach', summary: [`깊게 읽고 설명해 볼 것: ${title}`], payload: { op: 'queue_teach', title, url: '', kind: 'url', project: null, minutes: 30, ...extra } });
const queue = (ctx) => JSON.parse(fs.readFileSync(atticPath(ctx.vault, 'teach', 'queue.json'), 'utf8'));
const approve = (ctx, d, now = T0) => { const p = createProposal(ctx.vault, d, now).proposal; decide(ctx.vault, p.id, 'approved', { now }); return p; };

// ---------------------------------------------------------------- 1. no silent auto-apply for c

test('an expired-age c card stays pending (not auto-applied, not expired) and lists as «답할 때까지»', () => {
  const ctx = testCtx();
  const c = createProposal(ctx.vault, teachP('C', { url: 'https://e.test/c' }), T0).proposal;
  const b = createProposal(ctx.vault, { kind: 'auto', summary: ['b'], payload: { op: 'note_auto', title: 'B', kind: 'topic' } }, T0).proposal;
  const later = new Date(T0.getTime() + 60 * DAY);
  const changed = expireStale(ctx.vault, later);
  assert.deepEqual(changed.map((p) => p.id), [b.id]);
  const g = getProposal(ctx.vault, c.id);
  assert.equal(g.status, 'pending');
  assert.equal(g.expiresAt, null);
  assert.equal(isOverdue(g, later), false);
  assert.equal(dueLabel(g), '답할 때까지');
  assert.equal(dueLabel(getProposal(ctx.vault, b.id)), '2026-10-08');
});

test('a c card made before this change (expiresAt set) also waits', () => {
  const ctx = testCtx();
  const c = createProposal(ctx.vault, teachP('old'), T0).proposal;
  saveProposal(ctx.vault, { ...c, expiresAt: new Date(T0.getTime() + 7 * DAY).toISOString() });
  expireStale(ctx.vault, new Date(T0.getTime() + 30 * DAY));
  assert.equal(getProposal(ctx.vault, c.id).status, 'pending');
});

test('a late «change class» on a c card is the owner\'s answer: approved normally, not marked auto-applied', async () => {
  const ctx = testCtx();
  const c = createProposal(ctx.vault, teachP('C', { url: 'https://e.test/c' }), T0).proposal;
  const late = new Date(T0.getTime() + 30 * DAY);
  const rc = reclassify(ctx.vault, c.id, 'b', { now: late });
  assert.equal(rc.expiresAt, new Date(late.getTime() + 7 * DAY).toISOString());
  const r = decide(ctx.vault, c.id, 'approved', { by: 'decision-api', now: late });
  assert.equal(r.reason, undefined); assert.equal(r.proposal.autoApplied, undefined);
  assert.equal(isApplicable(r.proposal), true);
  // a c card left alone after its owner moved it to b: b's 7 days count from that move
  const c2 = createProposal(ctx.vault, teachP('C2'), T0).proposal;
  reclassify(ctx.vault, c2.id, 'b', { now: late });
  assert.deepEqual(expireStale(ctx.vault, new Date(late.getTime() + 6 * DAY)), []);
  assert.equal(expireStale(ctx.vault, new Date(late.getTime() + 8 * DAY))[0].id, c2.id);
});

// ---------------------------------------------------------------- 2. enqueue dedupe

test('queuedDuplicate: url (normalized), same vault file, or title only when there is no url', () => {
  const q = [
    { proposalId: 'attic-aaaaaaaaaaaa', title: 'Article A', url: 'https://Example.com/post/1/?utm_source=x#top' },
    { proposalId: 'attic-bbbbbbbbbbbb', title: 'Café   note', url: '', file: 'Refs/b.md' },
  ];
  assert.equal(queuedDuplicate(q, { url: 'https://example.com/post/1' }).proposalId, 'attic-aaaaaaaaaaaa');
  assert.equal(queuedDuplicate(q, { url: '', file: 'Refs/b.md', title: 'other' }).proposalId, 'attic-bbbbbbbbbbbb');
  assert.equal(queuedDuplicate(q, { url: '', title: ' Café note ' }).proposalId, 'attic-bbbbbbbbbbbb'); // NFC + whitespace
  assert.equal(queuedDuplicate(q, { url: 'https://other.test/x', title: 'Café note' }), null); // has a url: the title alone does not match
  assert.equal(queuedDuplicate(q, { url: '', title: '' }), null);
  assert.equal(queuedDuplicate([null, 3, 'x'], { url: '', title: 'x' }), null);
});

test('apply: the same article approved twice (two weeks, two wordings) is queued once; both proposals end applied', async () => {
  const ctx = testCtx();
  ensureSkeleton(ctx.vault);
  const at = (h) => new Date(T0.getTime() + h * 3600000); // apply goes in createdAt order
  const a = approve(ctx, teachP('Article', { url: 'https://e.test/a/' }), at(0));
  const b = approve(ctx, { ...teachP('Article', { url: 'https://e.test/a?utm_medium=mail', minutes: 45 }), summary: ['다른 문구'] }, at(7 * 24));
  const v1 = approve(ctx, teachP('Vault note', { kind: 'vault', file: 'Refs/v.md' }), at(1));
  const v2 = approve(ctx, { ...teachP('Vault note (renamed)', { kind: 'vault', file: 'Refs/v.md' }), summary: ['x'] }, at(2));
  const t1 = approve(ctx, teachP('Topic  title', { kind: 'topic' }), at(3));
  const t2 = approve(ctx, { ...teachP('Topic title', { kind: 'topic' }), summary: ['y'] }, at(4));
  const r = await apply(ctx, { now: new Date(T0.getTime() + 8 * DAY) });
  assert.equal(queue(ctx).length, 3);
  assert.deepEqual(queue(ctx).map((x) => x.proposalId), [a.id, v1.id, t1.id]);
  for (const p of [a, b, v1, v2, t1, t2]) assert.equal(getProposal(ctx.vault, p.id).status, 'applied');
  assert.equal(getProposal(ctx.vault, b.id).queuedAs, a.id);
  assert.deepEqual(r.applied.filter((x) => x.duplicateOf).map((x) => [x.id, x.duplicateOf]), [[v2.id, v1.id], [t2.id, t1.id], [b.id, a.id]]);
  // a re-run adds nothing
  await apply(ctx, { now: new Date(T0.getTime() + 9 * DAY) });
  assert.equal(queue(ctx).length, 3);
});

// ---------------------------------------------------------------- 3. LCC card stays answerable

function mockApp({ rejectHold = false, failPost = false, answers = () => [] } = {}) {
  const log = [];
  return startServer((req, res, body) => {
    const e = { method: req.method, url: req.url, body: body ? JSON.parse(body) : null };
    log.push(e);
    res.setHeader('content-type', 'application/json');
    if (req.method === 'POST' && failPost) { res.statusCode = 502; return res.end('{"ok":false}'); }
    if (req.method === 'POST' && rejectHold && e.body?.holdUntilAnswered !== undefined) { res.statusCode = 400; return res.end('{"ok":false}'); }
    if (req.method === 'GET') return res.end(JSON.stringify({ data: { answers: answers() } }));
    res.end('{"ok":true}');
  }).then((s) => ({ ...s, log }));
}
const cfgFor = (s, extra = {}) => ({ type: 'decision-api', baseUrl: s.url, tokenEnv: 'T', kind: 'knowledge', ...extra });

test('publish: a c card says holdUntilAnswered; other cards do not; an app that refuses the field gets the card without it', async () => {
  const s = await mockApp();
  const ctx = testCtx({ env: { T: 'tok' } });
  const c = createProposal(ctx.vault, teachP('C'), T0).proposal;
  const sys = createProposal(ctx.vault, { kind: 'improve', summary: ['s'], payload: { op: 'improve_candidate', file: 'x.md' } }, T0).proposal;
  await api.publish(ctx, cfgFor(s), [c, sys], { now: T0 });
  await s.close();
  const posts = s.log.filter((e) => e.method === 'POST');
  assert.equal(posts.find((e) => e.body.changeId === c.id).body.holdUntilAnswered, true);
  assert.equal('holdUntilAnswered' in posts.find((e) => e.body.changeId === sys.id).body, false);
  assert.equal(getProposal(ctx.vault, c.id).external['decision-api'].hold, true);
  // an app with the strict old schema: 400, then the same card without the field
  const old = await mockApp({ rejectHold: true });
  const ctx2 = testCtx({ env: { T: 'tok' } });
  const c2 = createProposal(ctx2.vault, teachP('C2'), T0).proposal;
  await api.publish(ctx2, cfgFor(old), [c2], { now: T0 });
  await old.close();
  assert.deepEqual(old.log.map((e) => [e.method, 'holdUntilAnswered' in e.body]), [['POST', true], ['POST', false]]);
  assert.equal(getProposal(ctx2.vault, c2.id).external['decision-api'].hold, false);
});

test('a c card the app would hide after 7 days is sent again under a new id; an answer to either copy counts', async () => {
  const ctx = testCtx({ env: { T: 'tok' } });
  const c = createProposal(ctx.vault, teachP('C', { url: 'https://e.test/c' }), T0).proposal;
  saveProposal(ctx.vault, { ...getProposal(ctx.vault, c.id), offeredAt: T0.toISOString() });
  const s = await mockApp({ rejectHold: true });
  await api.publish(ctx, cfgFor(s), [getProposal(ctx.vault, c.id)], { now: T0 });
  // day 5: still visible in the app, nothing to resend
  assert.deepEqual((await resendUnsent({ ...ctx, config: { notifiers: [cfgFor(s)] } }, new Date(T0.getTime() + 5 * DAY)))[0], undefined);
  // day 6: re-issued as <id>-r1, the first copy remembered
  const day6 = new Date(T0.getTime() + 6 * DAY);
  const res = await resendUnsent({ ...ctx, config: { notifiers: [cfgFor(s)] } }, day6);
  assert.equal(res[0].sent, 1);
  const rec = getProposal(ctx.vault, c.id).external['decision-api'];
  assert.equal(rec.changeId, `${c.id}-r1`);
  assert.deepEqual(rec.previous.map((x) => x.changeId), [c.id]);
  await s.close();
  // the owner answered the FIRST copy just before it disappeared: it still approves the card
  const answeredAt = new Date(T0.getTime() + 6 * DAY + 3600000).toISOString();
  const app = await mockApp({ answers: () => [{ changeId: c.id, kind: 'knowledge', approved: true, answeredAt }] });
  const r = await api.pull({ ...ctx, config: {} }, cfgFor(app));
  await app.close();
  assert.deepEqual(r.changed, [c.id]);
  assert.equal(getProposal(ctx.vault, c.id).status, 'approved');
  assert.ok(app.log.some((e) => e.method === 'PATCH' && e.body.changeIds.includes(c.id)));
});

test('after many re-issues (12, about 72 days) an answer on the very first copy still counts', async () => {
  const ctx = testCtx({ env: { T: 'tok' } });
  const c = createProposal(ctx.vault, teachP('C'), T0).proposal;
  const s = await mockApp({ rejectHold: true });
  for (let i = 0; i <= 12; i++) await api.publish(ctx, cfgFor(s), [getProposal(ctx.vault, c.id)], { now: new Date(T0.getTime() + i * 6 * DAY) });
  await s.close();
  const rec = getProposal(ctx.vault, c.id).external['decision-api'];
  assert.equal(rec.changeId, `${c.id}-r12`); assert.equal(rec.previous.length, 12); assert.equal(rec.since, T0.toISOString());
  const app = await mockApp({ answers: () => [{ changeId: c.id, kind: 'knowledge', approved: true, answeredAt: new Date(T0.getTime() + DAY).toISOString() }] });
  const r = await api.pull({ ...ctx, config: {} }, cfgFor(app));
  await app.close();
  assert.deepEqual(r.changed, [c.id]);
  assert.equal(getProposal(ctx.vault, c.id).status, 'approved');
  // a copy number we never sent, or another generation, is not this card
  const ctx2 = testCtx({ env: { T: 'tok' } });
  const c2 = createProposal(ctx2.vault, teachP('C2'), T0).proposal;
  const s2 = await mockApp({ rejectHold: true });
  await api.publish(ctx2, cfgFor(s2), [getProposal(ctx2.vault, c2.id)], { now: T0 });
  await s2.close();
  const app2 = await mockApp({ answers: () => [{ changeId: `${c2.id}-r5`, kind: 'knowledge', approved: true }, { changeId: `${c2.id}-g2`, kind: 'knowledge', approved: true }] });
  const r2 = await api.pull({ ...ctx2, config: {} }, cfgFor(app2));
  await app2.close();
  assert.deepEqual(r2.changed, []);
  assert.equal(getProposal(ctx2.vault, c2.id).status, 'pending');
});

test('the app stored the card but our POST failed: an answer given before the retry still counts', async () => {
  const ctx = testCtx({ env: { T: 'tok' } });
  const c = createProposal(ctx.vault, teachP('C'), T0).proposal;
  const down = await mockApp({ failPost: true });
  await assert.rejects(() => api.publish(ctx, cfgFor(down), [getProposal(ctx.vault, c.id)], { now: T0 }));
  await down.close();
  assert.equal(getProposal(ctx.vault, c.id).external['decision-api'].attemptAt, T0.toISOString());
  assert.equal(api.isPublished(getProposal(ctx.vault, c.id), T0), false);
  const retryAt = new Date(T0.getTime() + 2 * 3600000);
  const up = await mockApp();
  await api.publish(ctx, cfgFor(up), [getProposal(ctx.vault, c.id)], { now: retryAt });
  await up.close();
  assert.equal(getProposal(ctx.vault, c.id).external['decision-api'].since, T0.toISOString());
  const app = await mockApp({ answers: () => [{ changeId: c.id, kind: 'knowledge', approved: true, answeredAt: new Date(T0.getTime() + 3600000).toISOString() }] });
  const r = await api.pull({ ...ctx, config: {} }, cfgFor(app));
  await app.close();
  assert.deepEqual(r.changed, [c.id]);
});

test('a c card the app keeps (hold: true) is never re-issued; b/d cards are never re-issued', () => {
  const ctx = testCtx();
  const c = createProposal(ctx.vault, teachP('C'), T0).proposal;
  const late = new Date(T0.getTime() + 40 * DAY);
  assert.equal(api.isPublished({ ...c, external: { 'decision-api': { sentAt: T0.toISOString(), changeId: c.id, hold: true } } }, late), true);
  assert.equal(api.isPublished({ ...c, external: { 'decision-api': { sentAt: T0.toISOString(), changeId: c.id } } }, late), false);
  // an unreadable sentAt counts as old (sent again), never as «still visible» forever
  assert.equal(api.isPublished({ ...c, external: { 'decision-api': { sentAt: 'garbage', changeId: c.id } } }, T0), false);
  const b = { payload: { op: 'note_auto' }, external: { 'decision-api': { sentAt: T0.toISOString() } } };
  assert.equal(api.isPublished(b, late), true);
});

// ---------------------------------------------------------------- 4. review: a waiting c card is not proposed again

test('review: an item whose c card from an earlier week still waits gets no second card', async () => {
  const ctx = testCtx({ config: { triage: { include: [] }, llm: { runner: 'claude', model: null, timeoutMs: 20000 }, notifiers: [] } });
  ensureSkeleton(ctx.vault);
  const old = createProposal(ctx.vault, { ...teachP('Waiting', { url: 'https://e.test/w' }), source: 'review' }, T0).proposal;
  const now = new Date('2026-11-04T09:00:00Z');
  const week = '2026-W45';
  const item = (id, title, url) => ({ id, class: 'c', title, url, source: 'Feed', reason: 'r', minutes: 20, project: null });
  fs.writeFileSync(atticPath(ctx.vault, 'triage', `${week}.json`), JSON.stringify({
    schema: TRIAGE_SCHEMA, inputKey: triageInputKey(ctx), generatedAt: now.toISOString(), errors: [],
    items: [item('i1', 'Waiting (new wording)', 'https://e.test/w'), item('i2', 'Fresh', 'https://e.test/f')],
    counts: { a: 0, b: 0, c: 2, d: 0, unclassified: 0 },
  }));
  await review(ctx, { now, week });
  const teachCards = listProposals(ctx.vault).filter((p) => p.payload?.op === 'queue_teach');
  assert.deepEqual(teachCards.map((p) => p.payload.url).sort(), ['https://e.test/f', 'https://e.test/w']);
  assert.equal(getProposal(ctx.vault, old.id).status, 'pending');
});

// ---------------------------------------------------------------- 5. save the full explanation

const PACK = {
  title: 'Prompt caching',
  explanation: 'Caching stores the prompt prefix.',
  diagram_mermaid: 'flowchart LR\n  A-->B',
  quiz: [
    { question: 'q1', choices: ['a', 'b', 'c', 'd'], answer: 1, why: 'w' },
    { question: 'q2', choices: ['a', 'b', 'c', 'd'], answer: 0, why: 'w' },
  ],
  teach_back: [{ prompt: 'Explain it.', rubric: ['prefix'] }],
};
const GRADE = { scores: { accuracy: 4, completeness: 4, own_words: 4, example: 4 }, missing: [], wrong: [], feedback: 'good' };
function teachCtx() {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'attic-expl-'));
  fs.mkdirSync(path.join(vault, '_attic', 'teach'), { recursive: true });
  const ctx = { env: { HOME: vault }, home: vault, vault, config: { teach: {} }, log: { info() {}, warn() {} }, fetch: async () => { throw new Error('no network'); } };
  return { ctx, vault };
}

test('--save-session keeps the full explanation (and diagram) given in the session, in the vault note', async () => {
  const { ctx, vault } = teachCtx();
  const f = path.join(vault, 's.json');
  const full = '## 왜 필요한가\n\n같은 앞부분을 다시 보내면 **캐시**가 재사용됩니다.\n\n```bash\n# not a heading\n```\n\n다시 설명: 앞부분이 한 글자라도 바뀌면 캐시가 깨집니다.';
  const diagram = 'flowchart LR\n  요청-->캐시{같은 앞부분?}';
  fs.writeFileSync(f, JSON.stringify({ pack: PACK, session: { quizCorrect: 2, explanation: full, diagram_mermaid: diagram, answers: [{ prompt: 'Explain it.', answer: 'mine', grade: GRADE }] } }));
  assert.equal(await teach(['--save-session', f], ctx), 0);
  const md = fs.readFileSync(path.join(vault, '_attic', 'teach', 'prompt-caching.md'), 'utf8');
  assert.match(md, /#### 이 세션에서 풀어 쓴 설명/);
  assert.match(md, /같은 앞부분을 다시 보내면 \*\*캐시\*\*가 재사용됩니다/);
  assert.match(md, /다시 설명: 앞부분이 한 글자라도 바뀌면 캐시가 깨집니다/);
  assert.match(md, /###### 왜 필요한가/); // nested under the session heading
  assert.match(md, /\n# not a heading\n/); // code fences untouched
  assert.ok(md.includes(diagram));
  const saved = JSON.parse(fs.readFileSync(path.join(vault, '_attic', 'teach', 'prompt-caching.pack.json'), 'utf8'));
  assert.equal(saved.sessions[0].explanation, full);
  // same text as the pack's explanation: kept in the session record, not shown twice on the page
  const pageOf = () => fs.readFileSync(path.join(vault, '_attic', 'teach', 'prompt-caching.md'), 'utf8');
  const count = (t, re) => (t.match(re) || []).length;
  fs.writeFileSync(f, JSON.stringify({ pack: PACK, session: { quizCorrect: 1, explanation: ` ${PACK.explanation} `, diagram_mermaid: PACK.diagram_mermaid, answers: [{ prompt: 'p', answer: 'a', grade: GRADE }] } }));
  assert.equal(await teach(['--save-session', f], ctx), 0);
  const s2 = JSON.parse(fs.readFileSync(path.join(vault, '_attic', 'teach', 'prompt-caching.pack.json'), 'utf8')).sessions[1];
  assert.equal(s2.explanation, PACK.explanation.trim()); assert.equal(s2.diagram_mermaid, PACK.diagram_mermaid.trim());
  assert.equal(count(pageOf(), /#### 이 세션에서 풀어 쓴 설명/g), 1);
  // a later save with a different pack (same title) must not lose session 2's text: it now shows on the page
  const PACK2 = { ...PACK, explanation: '완전히 다른 새 설명입니다.', diagram_mermaid: 'flowchart LR\n  X-->Y' };
  fs.writeFileSync(f, JSON.stringify({ pack: PACK2, session: { quizCorrect: 1, answers: [{ prompt: 'p', answer: 'a', grade: GRADE }] } }));
  assert.equal(await teach(['--save-session', f], ctx), 0);
  const page3 = pageOf();
  assert.equal(count(page3, /#### 이 세션에서 풀어 쓴 설명/g), 2);
  assert.ok(page3.includes(PACK.explanation.trim().split('\n')[0]));
  assert.ok(page3.includes(PACK.diagram_mermaid.trim()));
  const all = JSON.parse(fs.readFileSync(path.join(vault, '_attic', 'teach', 'prompt-caching.pack.json'), 'utf8')).sessions;
  assert.deepEqual(all.map((x) => Boolean(x.explanation)), [true, true, false]);
  fs.writeFileSync(f, JSON.stringify({ pack: PACK, session: { quizCorrect: 1, explanation: { x: 1 }, answers: [{ prompt: 'p', answer: 'a', grade: GRADE }] } }));
  await assert.rejects(() => teach(['--save-session', f], ctx), /session\.explanation/);
  // the skill tells the conversation to send it
  const skill = fs.readFileSync(new URL('../skills/attic-teach/SKILL.md', import.meta.url), 'utf8');
  assert.match(skill, /"explanation"/);
});

test('nestHeadings: shifts headings, caps at h6, leaves fenced code alone', () => {
  assert.equal(nestHeadings('# A\ntext\n### B', 3), '### A\ntext\n##### B');
  assert.equal(nestHeadings('#### deep', 5), '###### deep');
  assert.equal(nestHeadings('~~~\n# c\n~~~\n# d', 2), '~~~\n# c\n~~~\n## d');
  // a fence closes only with the same character, at least as long, and nothing after it
  assert.equal(nestHeadings('~~~~\n~~~\n# literal\n~~~~\n# h', 2), '~~~~\n~~~\n# literal\n~~~~\n## h');
  assert.equal(nestHeadings('```js\n``` not a close\n# literal\n```\n# h', 2), '```js\n``` not a close\n# literal\n```\n## h');
});

test('apply: a queue file that is not a list is never overwritten; the proposal waits (approved) with an error', async () => {
  for (const bad of ['{"items":[{"title":"keep me"}]}', '[{"title":"half', 'null']) {
    const ctx = testCtx();
    ensureSkeleton(ctx.vault);
    const f = atticPath(ctx.vault, 'teach', 'queue.json');
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, bad);
    const p = approve(ctx, teachP('New', { url: 'https://e.test/new' }));
    const r = await apply(ctx, { now: T0 });
    assert.equal(fs.readFileSync(f, 'utf8'), bad, bad);
    assert.equal(r.errors.length, 1); assert.match(r.errors[0].error, /queue\.json/);
    assert.equal(getProposal(ctx.vault, p.id).status, 'approved');
  }
});

// ---------------------------------------------------------------- 6. queue in the app (LCC 읽을거리)

test('queueSnapshot: titles and public links only — no vault paths, no bodies; private notes stay here', () => {
  const q = [
    { proposalId: 'attic-111111111111', title: 'Public article', url: 'https://e.test/a', kind: 'vault', file: 'Refs/a.md', project: 'hivemind', minutes: 30, queuedAt: '2026-10-18T23:30:02.911Z', body: 'SECRET' },
    { proposalId: 'attic-222222222222', title: 'Saved newsletter', url: '', kind: 'vault', file: 'Refs/News/b.md', minutes: 40, queuedAt: 'bad' },
    { proposalId: 'attic-333333333333', title: 'My diary', url: '', kind: 'vault', file: 'Private/d.md' },
    { proposalId: 'attic-444444444444', title: 'escape', url: '', kind: 'vault', file: 'Refs/../Private/e.md' },
    { title: 'topic only', url: '', kind: 'topic' },
    { title: 'js link', url: 'javascript:alert(1)' },
    { proposalId: 'attic-555555555555', title: 'Absolute outside', url: '', kind: 'vault', file: '/Refs/outside.md' },
    { proposalId: 'attic-666666666666', title: 'Dot segment', url: '', kind: 'vault', file: 'Refs/./x.md' },
    { proposalId: 'attic-777777777777', title: 'Public with odd project', url: 'https://e.test/p', project: '/Users/me/Private/plan.md' },
    null,
  ];
  const s = queueSnapshot(q, teachQueueOpts({ teachQueue: { publicFolders: ['Refs'] } }));
  assert.equal(s.withheld, 6);
  assert.deepEqual(s.items, [
    { proposalId: 'attic-111111111111', title: 'Public article', url: 'https://e.test/a', minutes: 30, queuedAt: '2026-10-18T23:30:02.911Z', project: 'hivemind', kind: 'vault' },
    { proposalId: 'attic-222222222222', title: 'Saved newsletter', url: '', minutes: 40, queuedAt: null, project: null, kind: 'vault' },
    { proposalId: 'attic-777777777777', title: 'Public with odd project', url: 'https://e.test/p', minutes: null, queuedAt: null, project: null },
  ]);
  const text = JSON.stringify(s.items);
  for (const leak of ['SECRET', 'Refs/', 'Private', 'My diary', 'outside', 'Users']) assert.ok(!text.includes(leak), leak);
  assert.deepEqual(teachQueueOpts({ teachQueue: { publicFolders: ['/abs', '../up', 'a/../b', 'Refs/'] } }), { publicFolders: ['Refs/'] });
  assert.equal(teachQueueOpts({}), null);
  assert.deepEqual(teachQueueOpts({ teachQueue: true }), { publicFolders: [] });
  assert.equal(queueSnapshot(Array.from({ length: 600 }, (_, i) => ({ title: `t${i}`, url: `https://e.test/${i}` }))).items.length, 500);
  assert.deepEqual(queueSnapshot({ not: 'a list' }), { items: [], withheld: 0 });
});

test('pushTeachQueue: PUT …/teach-queue/sync with {collectedAt, items} every tick; empty queue clears; 404 quiet; other errors warn; off unless teachQueue', async () => {
  const log = [];
  let status = 404;
  const s = await startServer((req, res, body) => { log.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: JSON.parse(body || 'null') }); res.statusCode = status; res.end('{"ok":true,"data":{"changed":true,"count":1}}'); });
  const warns = [];
  const ctx = testCtx({ env: { T: 'tok' }, config: { notifiers: [{ type: 'decision-api', baseUrl: s.url + '/', tokenEnv: 'T', teachQueue: true }] } });
  ctx.log = { info() {}, warn: (m) => warns.push(m) };
  ensureSkeleton(ctx.vault);
  fs.writeFileSync(atticPath(ctx.vault, 'teach', 'queue.json'), JSON.stringify([{ proposalId: 'attic-111111111111', title: 'A', url: 'https://e.test/a', minutes: 20, kind: 'url' }]));
  const t = new Date('2026-12-08T10:00:00Z');
  assert.deepEqual(await pushTeachQueue(ctx, t), [{ type: 'decision-api', ok: true, sent: 0, skipped: 'no-endpoint' }]);
  assert.deepEqual(warns, []);
  status = 200;
  assert.deepEqual(await pushTeachQueue(ctx, t), [{ type: 'decision-api', ok: true, sent: 1, withheld: 0, approved: 0 }]);
  const put = log.at(-1);
  assert.equal(put.method, 'PUT'); assert.equal(put.url, '/api/reading/teach-queue/sync'); assert.equal(put.auth, 'Bearer tok');
  assert.deepEqual(Object.keys(put.body).sort(), ['approved', 'collectedAt', 'items']);
  assert.equal(put.body.collectedAt, t.toISOString());
  assert.deepEqual(put.body.items.map((x) => x.title), ['A']);
  fs.writeFileSync(atticPath(ctx.vault, 'teach', 'queue.json'), '[]');
  await pushTeachQueue(ctx, t);
  assert.deepEqual(log.at(-1).body.items, []);
  status = 400;
  assert.equal((await pushTeachQueue(ctx, t))[0].ok, false);
  assert.equal(warns.length, 1);
  // a broken queue file is an error, never an empty list (that would clear the app's list)
  status = 200;
  const before = log.length;
  fs.writeFileSync(atticPath(ctx.vault, 'teach', 'queue.json'), '{"items":[{"title":"A"}]}');
  const broken = await pushTeachQueue(ctx, t);
  assert.equal(broken[0].ok, false); assert.match(broken[0].error, /queue\.json/);
  assert.equal(log.length, before);
  const n = log.length;
  assert.deepEqual(await pushTeachQueue({ ...ctx, config: { notifiers: [{ type: 'decision-api', baseUrl: s.url, tokenEnv: 'T' }] } }, t), []);
  assert.equal(log.length, n);
  await s.close();
});

test('pushTeachQueue: logs LCC «rejected» (> 0) and «stale» from the response, keeps ok', async () => {
  let reply = { ok: true, data: { changed: true, count: 3, rejected: 2 } };
  const s = await startServer((req, res) => { res.end(JSON.stringify(reply)); });
  const warns = [], infos = [];
  const ctx = testCtx({ env: { T: 'tok' }, config: { notifiers: [{ type: 'decision-api', baseUrl: s.url, tokenEnv: 'T', teachQueue: true }] } });
  ctx.log = { info: (m) => infos.push(m), warn: (m) => warns.push(m) };
  ensureSkeleton(ctx.vault);
  fs.writeFileSync(atticPath(ctx.vault, 'teach', 'queue.json'), JSON.stringify([{ proposalId: 'attic-111111111111', title: 'A', url: 'https://e.test/a' }]));
  const r1 = await pushTeachQueue(ctx, T0);
  assert.equal(r1[0].ok, true); assert.equal(r1[0].rejected, 2);
  assert.equal(warns.length, 1); assert.match(warns[0], /2/);
  reply = { ok: true, data: { changed: false, count: 3, rejected: 0, stale: true } };
  const r2 = await pushTeachQueue(ctx, T0);
  assert.equal(r2[0].ok, true); assert.equal(r2[0].stale, true);
  assert.equal(warns.length, 1); assert.equal(infos.length, 1); assert.match(infos[0], /stale|더 새/);
  await s.close();
});

// ---------------------------------------------------------------- review round 1 (PR #18)

test('queueSnapshot: a link must parse with a host; junk links are not «public»', () => {
  const s = queueSnapshot([
    { proposalId: 'attic-1', title: 'Junk', url: 'https://?', kind: 'vault', file: 'Private/plan.md' },
    { proposalId: 'attic-2', title: 'No host', url: 'http:///x' },
    { proposalId: 'attic-3', title: 'Ok', url: 'https://e.test/a' },
  ]);
  assert.deepEqual(s.items.map((x) => x.title), ['Ok']);
  assert.equal(s.withheld, 2);
});

test('readTeachQueue: a list holding non-objects is broken, never an empty queue', async () => {
  const ctx = testCtx({ env: { T: 'tok' }, config: { notifiers: [{ type: 'decision-api', baseUrl: 'http://127.0.0.1:9', tokenEnv: 'T', teachQueue: true }] } });
  ensureSkeleton(ctx.vault);
  fs.writeFileSync(atticPath(ctx.vault, 'teach', 'queue.json'), '[null,42]');
  ctx.log = { info() {}, warn() {} };
  const r = await pushTeachQueue(ctx, T0);
  assert.equal(r[0].ok, false); assert.match(r[0].error, /queue\.json/);
});

test('pushTeachQueue: 200 with {ok:false} is a failure', async () => {
  const s = await startServer((req, res) => res.end('{"ok":false,"error":"nope"}'));
  const ctx = testCtx({ env: { T: 'tok' }, config: { notifiers: [{ type: 'decision-api', baseUrl: s.url, tokenEnv: 'T', teachQueue: true }] } });
  ctx.log = { info() {}, warn() {} };
  ensureSkeleton(ctx.vault);
  fs.writeFileSync(atticPath(ctx.vault, 'teach', 'queue.json'), '[]');
  const r = await pushTeachQueue(ctx, T0);
  await s.close();
  assert.equal(r[0].ok, false);
});

test('a re-issue whose POST failed after the app stored it: the retry reuses that id and an answer on it counts', async () => {
  const ctx = testCtx({ env: { T: 'tok' } });
  const c = createProposal(ctx.vault, teachP('C'), T0).proposal;
  const s = await mockApp({ rejectHold: true });
  await api.publish(ctx, cfgFor(s), [getProposal(ctx.vault, c.id)], { now: T0 });
  await s.close();
  const day6 = new Date(T0.getTime() + 6 * DAY);
  const down = await mockApp({ failPost: true });
  await assert.rejects(() => api.publish(ctx, cfgFor(down), [getProposal(ctx.vault, c.id)], { now: day6 }));
  await down.close();
  assert.equal(down.log[0].body.changeId, `${c.id}-r1`);
  // the app kept -r1 and the owner answered it before our retry
  const app = await mockApp({ answers: () => [{ changeId: `${c.id}-r1`, kind: 'knowledge', approved: true, answeredAt: new Date(day6.getTime() + 3600000).toISOString() }] });
  const r = await api.pull({ ...ctx, config: {} }, cfgFor(app));
  await app.close();
  assert.deepEqual(r.changed, [c.id]);
  assert.equal(getProposal(ctx.vault, c.id).status, 'approved');
  // a retry (not answered yet) sends the same id again, not -r2
  const ctx2 = testCtx({ env: { T: 'tok' } });
  const c2 = createProposal(ctx2.vault, teachP('C2'), T0).proposal;
  const s2 = await mockApp({ rejectHold: true });
  await api.publish(ctx2, cfgFor(s2), [getProposal(ctx2.vault, c2.id)], { now: T0 });
  const d2 = await mockApp({ failPost: true });
  await assert.rejects(() => api.publish(ctx2, cfgFor(d2), [getProposal(ctx2.vault, c2.id)], { now: day6 }));
  await d2.close();
  await api.publish(ctx2, cfgFor(s2), [getProposal(ctx2.vault, c2.id)], { now: new Date(day6.getTime() + 3600000) });
  await s2.close();
  assert.equal(s2.log.filter((e) => e.method === 'POST').at(-1).body.changeId, `${c2.id}-r1`);
  assert.equal(getProposal(ctx2.vault, c2.id).external['decision-api'].changeId, `${c2.id}-r1`);
});

test('an answer dated before its copy existed does not count; every earlier copy is kept', async () => {
  const ctx = testCtx({ env: { T: 'tok' } });
  const c = createProposal(ctx.vault, teachP('C'), T0).proposal;
  const s = await mockApp({ rejectHold: true });
  for (let i = 0; i <= 130; i++) await api.publish(ctx, cfgFor(s), [getProposal(ctx.vault, c.id)], { now: new Date(T0.getTime() + i * 6 * DAY) });
  await s.close();
  assert.equal(getProposal(ctx.vault, c.id).external['decision-api'].previous.length, 130);
  // -r1 was first sent on day 6: an answer dated day 2 on it is not real
  const app = await mockApp({ answers: () => [{ changeId: `${c.id}-r1`, kind: 'knowledge', approved: true, answeredAt: new Date(T0.getTime() + 2 * DAY).toISOString() }] });
  const r = await api.pull({ ...ctx, config: {} }, cfgFor(app));
  await app.close();
  assert.deepEqual(r.changed, []);
  assert.equal(getProposal(ctx.vault, c.id).status, 'pending');
});

test('round 2: backslash links are not public; a 200 that is not {ok:true} JSON fails the push; decision POST {ok:false} is a failure', async () => {
  const s0 = queueSnapshot([{ proposalId: 'attic-1', title: 'Private x', url: 'https://\\private/path', kind: 'vault', file: 'Private/x.md' }, { title: 'BS', url: 'https://e.test\\@x/y' }]);
  assert.deepEqual(s0.items, []);
  const html = await startServer((req, res) => res.end('<html>login</html>'));
  const ctx = testCtx({ env: { T: 'tok' }, config: { notifiers: [{ type: 'decision-api', baseUrl: html.url, tokenEnv: 'T', teachQueue: true }] } });
  ctx.log = { info() {}, warn() {} };
  ensureSkeleton(ctx.vault);
  fs.writeFileSync(atticPath(ctx.vault, 'teach', 'queue.json'), '[]');
  assert.equal((await pushTeachQueue(ctx, T0))[0].ok, false);
  await html.close();
  const no = await startServer((req, res) => res.end('{"ok":false}'));
  const ctx2 = testCtx({ env: { T: 'tok' } });
  const c = createProposal(ctx2.vault, teachP('C'), T0).proposal;
  await assert.rejects(() => api.publish(ctx2, cfgFor(no), [getProposal(ctx2.vault, c.id)], { now: T0 }));
  await no.close();
  assert.equal(getProposal(ctx2.vault, c.id).external['decision-api'].sentAt, undefined);
});

test('round 3: links with credentials or DEL/C1 characters are not public; push needs exactly 200 {ok:true}; decision POST refuses HTML', async () => {
  for (const u of ['https://user:password@host.test/path', 'https://user@host.test/', 'https://host.test/a\u007f', 'https://host.test/\u0085x']) {
    assert.deepEqual(queueSnapshot([{ title: 'T', url: u }]).items, [], JSON.stringify(u));
  }
  const accepted = await startServer((req, res) => { res.statusCode = 202; res.end('{"ok":true}'); });
  const ctx = testCtx({ env: { T: 'tok' }, config: { notifiers: [{ type: 'decision-api', baseUrl: accepted.url, tokenEnv: 'T', teachQueue: true }] } });
  ctx.log = { info() {}, warn() {} };
  ensureSkeleton(ctx.vault);
  fs.writeFileSync(atticPath(ctx.vault, 'teach', 'queue.json'), '[]');
  assert.equal((await pushTeachQueue(ctx, T0))[0].ok, false);
  await accepted.close();
  const html = await startServer((req, res) => res.end('<html>sign in</html>'));
  const ctx2 = testCtx({ env: { T: 'tok' } });
  const c = createProposal(ctx2.vault, teachP('C'), T0).proposal;
  await assert.rejects(() => api.publish(ctx2, cfgFor(html), [getProposal(ctx2.vault, c.id)], { now: T0 }));
  await html.close();
  assert.equal(getProposal(ctx2.vault, c.id).external['decision-api'].sentAt, undefined);
});
