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

function mockApp({ rejectHold = false, answers = () => [] } = {}) {
  const log = [];
  return startServer((req, res, body) => {
    const e = { method: req.method, url: req.url, body: body ? JSON.parse(body) : null };
    log.push(e);
    res.setHeader('content-type', 'application/json');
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

test('a c card the app keeps (hold: true) is never re-issued; b/d cards are never re-issued', () => {
  const ctx = testCtx();
  const c = createProposal(ctx.vault, teachP('C'), T0).proposal;
  const late = new Date(T0.getTime() + 40 * DAY);
  assert.equal(api.isPublished({ ...c, external: { 'decision-api': { sentAt: T0.toISOString(), changeId: c.id, hold: true } } }, late), true);
  assert.equal(api.isPublished({ ...c, external: { 'decision-api': { sentAt: T0.toISOString(), changeId: c.id } } }, late), false);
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
  // same text as the pack's explanation is not stored twice; a non-string is refused
  fs.writeFileSync(f, JSON.stringify({ pack: PACK, session: { quizCorrect: 1, explanation: ` ${PACK.explanation} `, diagram_mermaid: PACK.diagram_mermaid, answers: [{ prompt: 'p', answer: 'a', grade: GRADE }] } }));
  assert.equal(await teach(['--save-session', f], ctx), 0);
  const s2 = JSON.parse(fs.readFileSync(path.join(vault, '_attic', 'teach', 'prompt-caching.pack.json'), 'utf8')).sessions[1];
  assert.equal(s2.explanation, undefined); assert.equal(s2.diagram_mermaid, undefined);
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
});

// ---------------------------------------------------------------- 6. queue in the app (LCC 읽을거리)

test('queueSnapshot: titles and public links only — no vault paths, no bodies; private notes only counted', () => {
  const q = [
    { proposalId: 'attic-111111111111', title: 'Public article', url: 'https://e.test/a', kind: 'vault', file: 'Refs/a.md', project: 'hivemind', minutes: 30, queuedAt: '2026-10-18T23:30:02.911Z', body: 'SECRET' },
    { proposalId: 'attic-222222222222', title: 'Saved newsletter', url: '', kind: 'vault', file: 'Refs/News/b.md', minutes: 40, queuedAt: 'bad' },
    { proposalId: 'attic-333333333333', title: 'My diary', url: '', kind: 'vault', file: 'Private/d.md' },
    { proposalId: 'attic-444444444444', title: 'escape', url: '', kind: 'vault', file: 'Refs/../Private/e.md' },
    { title: 'topic only', url: '', kind: 'topic' },
    { title: 'js link', url: 'javascript:alert(1)' },
    null,
  ];
  const s = queueSnapshot(q, teachQueueOpts({ teachQueue: { publicFolders: ['Refs'] } }));
  assert.equal(s.total, 6); assert.equal(s.withheld, 4);
  assert.deepEqual(s.items, [
    { key: 'attic-111111111111', title: 'Public article', url: 'https://e.test/a', minutes: 30, queuedAt: '2026-10-18T23:30:02.911Z', project: 'hivemind' },
    { key: 'attic-222222222222', title: 'Saved newsletter', url: '', minutes: 40, queuedAt: null, project: null },
  ]);
  const text = JSON.stringify(s);
  for (const leak of ['SECRET', 'Refs/', 'Private', 'My diary']) assert.ok(!text.includes(leak), leak);
  assert.equal(teachQueueOpts({}), null);
  assert.deepEqual(teachQueueOpts({ teachQueue: true }), { publicFolders: [] });
});

test('pushTeachQueue: PUT snapshot when it changed or once a day; 404 (app not ready) is quiet; off unless teachQueue', async () => {
  const log = [];
  let status = 404;
  const s = await startServer((req, res, body) => { log.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: JSON.parse(body || 'null') }); res.statusCode = status; res.end('{}'); });
  const ctx = testCtx({ env: { T: 'tok' }, config: { notifiers: [{ type: 'decision-api', baseUrl: s.url, tokenEnv: 'T', teachQueue: true }] } });
  ensureSkeleton(ctx.vault);
  fs.writeFileSync(atticPath(ctx.vault, 'teach', 'queue.json'), JSON.stringify([{ proposalId: 'attic-111111111111', title: 'A', url: 'https://e.test/a', minutes: 20 }]));
  const t = new Date('2026-12-08T10:00:00Z');
  assert.deepEqual(await pushTeachQueue(ctx, t), [{ type: 'decision-api', ok: true, sent: 0, skipped: 'no-endpoint' }]);
  assert.equal((await pushTeachQueue(ctx, new Date(t.getTime() + 3600000)))[0].skipped, 'unchanged'); // 404: retried hours later, not every tick
  status = 200;
  assert.equal((await pushTeachQueue(ctx, new Date(t.getTime() + 7 * 3600000)))[0].sent, 1);
  const put = log.at(-1);
  assert.equal(put.method, 'PUT'); assert.equal(put.url, '/api/reading/teach-queue'); assert.equal(put.auth, 'Bearer tok');
  assert.deepEqual(put.body.items.map((x) => x.title), ['A']);
  assert.equal((await pushTeachQueue(ctx, new Date(t.getTime() + 8 * 3600000)))[0].skipped, 'unchanged');
  fs.writeFileSync(atticPath(ctx.vault, 'teach', 'queue.json'), '[]'); // the queue changed: sent at once (an empty list clears the app)
  assert.equal((await pushTeachQueue(ctx, new Date(t.getTime() + 9 * 3600000)))[0].sent, 0);
  assert.deepEqual(log.at(-1).body.items, []);
  const n = log.length;
  assert.deepEqual(await pushTeachQueue({ ...ctx, config: { notifiers: [{ type: 'decision-api', baseUrl: s.url, tokenEnv: 'T' }] } }, t), []);
  assert.equal(log.length, n);
  await s.close();
});
