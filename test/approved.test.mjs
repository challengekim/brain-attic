// 2026-12-13: approved-but-unexecuted prompts (_attic/approved/*.prompt.md) are listed (`attic approved`), can be marked
// done (`attic mark-applied`), and are sent beside the teach queue so LCC 읽을거리 can show what is still open.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { testCtx, startServer } from './helpers.mjs';
import { createProposal, decide, getProposal } from '../src/proposals.mjs';
import { apply } from '../src/apply.mjs';
import { listUnexecuted, markApplied, approvedSnapshot, safeTitle } from '../src/approved.mjs';
import { pushTeachQueue } from '../src/notify/teach-queue.mjs';
import { atticPath, ensureSkeleton } from '../src/vault.mjs';

const T0 = new Date('2026-10-01T00:00:00Z');
const promptCard = (ctx, summary, payload, now = T0) => {
  const p = createProposal(ctx.vault, { kind: 'improve', summary: [summary], payload }, now).proposal;
  decide(ctx.vault, p.id, 'approved', { now });
  return p;
};

test('listUnexecuted: approved proposals with a prompt file, newest approval first; marked ones and delivered tries are not', async () => {
  const ctx = testCtx();
  ensureSkeleton(ctx.vault);
  const a = promptCard(ctx, '분류 기준을 조정할까요?', { op: 'adjust_criteria', kind: 'try' }, T0);
  const b = promptCard(ctx, '자동 적용 후보 — 반영할까요? 글 B', { op: 'note_auto', title: '글 B', file: 'Private/b.md', project: 'hivemind' }, new Date(T0.getTime() + 86400000));
  await apply(ctx, { now: new Date(T0.getTime() + 2 * 86400000) });
  assert.ok(fs.existsSync(atticPath(ctx.vault, 'approved', `${a.id}.prompt.md`)));
  const list = listUnexecuted(ctx.vault);
  assert.deepEqual(list.map((x) => x.id), [b.id, a.id]);
  assert.equal(list[0].title, '글 B'); assert.equal(list[0].project, 'hivemind');
  assert.equal(list[0].approvedAt, new Date(T0.getTime() + 86400000).toISOString());
  assert.match(list[0].nextAction, /hivemind/);
  assert.match(list[1].title, /분류 기준/); assert.equal(list[1].project, null);
  for (const x of list) assert.ok(!JSON.stringify(x).includes('Private/'), 'no vault path');
});

test('markApplied: applied|covered close the proposal (applied), skipped keeps the decision; all leave the list and stop the prompt', async () => {
  const ctx = testCtx();
  ensureSkeleton(ctx.vault);
  const ids = ['x', 'y', 'z'].map((t, i) => promptCard(ctx, `제안 ${t}`, { op: 'adjust_criteria', n: i }).id);
  await apply(ctx, { now: T0 });
  const now = new Date(T0.getTime() + 3 * 86400000);
  markApplied(ctx.vault, ids[0], { how: 'applied', where: '~/.claude/skills/save/SKILL.md', now });
  markApplied(ctx.vault, ids[1], { how: 'covered', where: 'agent-config PR #12', now });
  markApplied(ctx.vault, ids[2], { how: 'skipped', now });
  assert.deepEqual(listUnexecuted(ctx.vault), []);
  assert.equal(getProposal(ctx.vault, ids[0]).status, 'applied');
  assert.deepEqual(getProposal(ctx.vault, ids[1]).executed, { how: 'covered', where: 'agent-config PR #12', at: now.toISOString() });
  assert.equal(getProposal(ctx.vault, ids[2]).status, 'approved');
  const r = await apply(ctx, { now });
  assert.deepEqual(r.prompts.map((x) => x.id), []);
  assert.ok(r.skipped.some((x) => x.id === ids[2]));
});

test('markApplied refuses bad input and proposals that are not open prompts', async () => {
  const ctx = testCtx();
  ensureSkeleton(ctx.vault);
  const p = promptCard(ctx, '제안', { op: 'adjust_criteria' });
  assert.throws(() => markApplied(ctx.vault, p.id, { how: 'applied', where: 'x' }), /지시문/); // no prompt file yet
  await apply(ctx, { now: T0 });
  assert.throws(() => markApplied(ctx.vault, p.id, { how: 'done', where: 'x' }), /applied\|skipped\|covered/);
  assert.throws(() => markApplied(ctx.vault, p.id, { how: 'applied' }), /--where/);
  assert.throws(() => markApplied(ctx.vault, p.id, { how: 'covered', where: 'a\nb' }), /--where/);
  assert.throws(() => markApplied(ctx.vault, p.id, { how: 'covered', where: 'x'.repeat(301) }), /--where/);
  assert.throws(() => markApplied(ctx.vault, 'attic-000000000000', { how: 'skipped' }), /없/);
  markApplied(ctx.vault, p.id, { how: 'skipped' });
  assert.throws(() => markApplied(ctx.vault, p.id, { how: 'applied', where: 'x' }), /이미/);
  const pending = createProposal(ctx.vault, { kind: 'improve', summary: ['대기'], payload: { op: 'adjust_criteria', q: 1 } }, T0).proposal;
  assert.throws(() => markApplied(ctx.vault, pending.id, { how: 'skipped' }), /approved/);
});

test('approvedSnapshot: the LCC shape, bounded fields, no vault path', () => {
  const s = approvedSnapshot([{ id: 'attic-111111111111', title: 'T'.repeat(400), project: 'p', approvedAt: '2026-10-01T00:00:00.000Z', nextAction: 'n\nm', op: 'note_auto' }]);
  assert.deepEqual(Object.keys(s[0]).sort(), ['approvedAt', 'nextAction', 'project', 'proposalId', 'title']);
  assert.equal(s[0].title.length, 300); assert.equal(s[0].nextAction, 'n m');
});

test('pushTeachQueue sends `approved` beside items (an empty list is []), only with teachQueue on', async () => {
  const log = [];
  const s = await startServer((req, res, body) => { log.push(JSON.parse(body || 'null')); res.end('{"ok":true,"data":{"changed":true,"count":0,"approved":1}}'); });
  const ctx = testCtx({ env: { T: 'tok' }, config: { notifiers: [{ type: 'decision-api', baseUrl: s.url, tokenEnv: 'T', teachQueue: true }] } });
  ctx.log = { info() {}, warn() {} };
  ensureSkeleton(ctx.vault);
  await pushTeachQueue(ctx, T0);
  assert.deepEqual(log[0].approved, []);
  const p = promptCard(ctx, '분류 기준을 조정할까요?', { op: 'adjust_criteria' });
  await apply(ctx, { now: T0 });
  await pushTeachQueue(ctx, T0);
  assert.deepEqual(log[1].approved.map((x) => x.proposalId), [p.id]);
  await s.close();
});

// ---------------------------------------------------------------- review round 1 (PR #20)

test('vault paths never leave in titles: the proposal file path and any …/x.md token become the note name', async () => {
  const ctx = testCtx();
  ensureSkeleton(ctx.vault);
  promptCard(ctx, '자동 적용 후보 — 반영할까요? 10_Knowledge/My Folder/Secret plan.md', { op: 'note_auto', file: '10_Knowledge/My Folder/Secret plan.md' });
  promptCard(ctx, '반영할까요? Private/secret.md 참고', { op: 'note_auto', title: 'see Private/secret.md now', q: 2 });
  await apply(ctx, { now: T0 });
  const text = JSON.stringify(approvedSnapshot(listUnexecuted(ctx.vault)));
  for (const leak of ['10_Knowledge', 'My Folder', 'Private/', '.md']) assert.ok(!text.includes(leak), leak);
  assert.ok(text.includes('Secret plan')); assert.match(text, /제안 attic-[0-9a-f]{12}/); // no file: replaced whole
});

test('mark-applied: the file must be that proposal (id inside and prompt name match)', async () => {
  const ctx = testCtx();
  ensureSkeleton(ctx.vault);
  const a = promptCard(ctx, 'A', { op: 'adjust_criteria', n: 1 });
  const b = promptCard(ctx, 'B', { op: 'adjust_criteria', n: 2 });
  await apply(ctx, { now: T0 });
  // a's file now holds b's content (copied by hand): refuse instead of writing b's record under a's name
  fs.writeFileSync(atticPath(ctx.vault, 'proposals', `${a.id}.json`), fs.readFileSync(atticPath(ctx.vault, 'proposals', `${b.id}.json`)));
  assert.throws(() => markApplied(ctx.vault, a.id, { how: 'skipped' }), /맞지 않/);
  assert.deepEqual(listUnexecuted(ctx.vault).map((x) => x.id), [b.id]);
});

test('mark-applied refuses a try already handed to the todo app (or being handed), «--where --flag», and U+2028', async () => {
  const ctx = testCtx();
  ensureSkeleton(ctx.vault);
  const p = promptCard(ctx, 'C', { op: 'adjust_criteria', n: 3 });
  await apply(ctx, { now: T0 });
  const f = atticPath(ctx.vault, 'proposals', `${p.id}.json`);
  const j = JSON.parse(fs.readFileSync(f, 'utf8'));
  fs.writeFileSync(f, JSON.stringify({ ...j, todo: { state: 'sending' } }));
  assert.throws(() => markApplied(ctx.vault, p.id, { how: 'skipped' }), /할일/);
  fs.writeFileSync(f, JSON.stringify(j));
  assert.throws(() => markApplied(ctx.vault, p.id, { how: 'applied', where: '--json' }), /--where/);
  assert.throws(() => markApplied(ctx.vault, p.id, { how: 'applied', where: 'a b' }), /--where/);
});

test('a broken proposal file or unreadable folder is an error, never an empty «approved» list', async () => {
  const ctx = testCtx({ env: { T: 'tok' } });
  ensureSkeleton(ctx.vault);
  fs.writeFileSync(atticPath(ctx.vault, 'proposals', 'attic-999999999999.json'), '{"id":');
  assert.throws(() => listUnexecuted(ctx.vault), /attic-999999999999/);
});

test('a skipped archive card is not moved by `attic archive --run` / apply', async () => {
  const { runArchive } = await import('../src/archive.mjs');
  const ctx = testCtx();
  ensureSkeleton(ctx.vault);
  fs.mkdirSync(`${ctx.vault}/Notes`, { recursive: true });
  fs.writeFileSync(`${ctx.vault}/Notes/old.md`, '# old\n');
  const p = createProposal(ctx.vault, { kind: 'drop', summary: ['보관'], payload: { op: 'archive_note', title: 'old', file: 'Notes/old.md', kind: 'vault' } }, T0).proposal;
  decide(ctx.vault, p.id, 'approved', { now: T0 });
  fs.mkdirSync(atticPath(ctx.vault, 'approved'), { recursive: true });
  fs.writeFileSync(atticPath(ctx.vault, 'approved', `${p.id}.prompt.md`), 'old prompt');
  const j = getProposal(ctx.vault, p.id);
  fs.writeFileSync(atticPath(ctx.vault, 'proposals', `${p.id}.json`), JSON.stringify({ ...j, promptFile: `approved/${p.id}.prompt.md` }));
  markApplied(ctx.vault, p.id, { how: 'skipped', now: T0 });
  const r = await runArchive(ctx, { now: T0 });
  assert.equal(r.moved.length, 0);
  assert.ok(fs.existsSync(`${ctx.vault}/Notes/old.md`));
});

test('round 2: a title that looks like it holds a path is replaced whole; a missing proposals folder is an error', async () => {
  const cases = ['/Users/test/Vault/Private/Note.md', 'see Private/Secret plan.md', 'see ~/Vault/x', 'look at Private/Plans/strategy', 'C:\\Vault\\a.md'];
  for (const t of cases) {
    const out = safeTitle(t, { file: 'Notes/My Note.md', id: 'attic-111111111111' });
    assert.equal(out, 'My Note', t);
    assert.equal(safeTitle(t, { id: 'attic-111111111111' }), '제안 attic-111111111111', t);
  }
  for (const t of ['"improve" 제안의 승인율이 0% (0/10) 입니다. 분류/제안 기준을 조정할까요?', 'https://e.test/a/b/c 글', 'A/B 테스트']) assert.equal(safeTitle(t, { id: 'x' }), t);
  const ctx = testCtx();
  ensureSkeleton(ctx.vault);
  fs.rmSync(atticPath(ctx.vault, 'proposals'), { recursive: true, force: true });
  assert.throws(() => listUnexecuted(ctx.vault), /제안 폴더/);
});

test('round 3: the path check runs on the whole text before cutting to 300; only http(s) URLs are exempt', () => {
  const long = 'a'.repeat(285) + ' Private/Secret.md';
  assert.equal(safeTitle(long, { id: 'attic-1' }), '제안 attic-1');
  assert.equal(safeTitle('file:///Users/test/Vault/Private/Secret', { id: 'attic-1' }), '제안 attic-1');
  assert.equal(safeTitle('obsidian://open?vault=V&file=Private/a/b', { id: 'attic-1' }), '제안 attic-1');
  assert.equal(safeTitle('https://e.test/a/b/c 글', { id: 'x' }), 'https://e.test/a/b/c 글');
  assert.equal(safeTitle('t'.repeat(400), { id: 'x' }).length, 300);
});

test('round 4: a long title/summary with a path near the end never reaches the snapshot', async () => {
  const ctx = testCtx();
  ensureSkeleton(ctx.vault);
  promptCard(ctx, 'b'.repeat(290) + ' Private/Secret.md', { op: 'note_auto', title: 'a'.repeat(290) + ' Private/Secret.md' });
  promptCard(ctx, 'c'.repeat(290) + ' Private/Other.md', { op: 'adjust_criteria', z: 1 });
  await apply(ctx, { now: T0 });
  const text = JSON.stringify(approvedSnapshot(listUnexecuted(ctx.vault)));
  assert.ok(!text.includes('Private'), text.slice(0, 200));
});
