// attic apply: approved proposals only. Whitelisted ops edit config/files directly (archive_note moves the note to
// 90_Archive/, src/archive.mjs); everything else only produces a prompt file (_attic/approved/<id>.prompt.md) that a
// human can run through `claude -p`.
import fs from 'node:fs';
import { saveConfig } from './config.mjs';
import { requireVault } from './config.mjs';
import { atticPath, ensureSkeleton, readTeachQueue, writeAttic, writeAtticJson } from './vault.mjs';
import { isApplicable, listProposals, saveProposal } from './proposals.mjs';
import { normalizeUrl, readJson } from './util.mjs';
import { sourceName, sourceUrl } from './collect.mjs';
import { applyTry } from './todo.mjs';
import { addRule } from './feedback.mjs';
import { closeAlready, finishRelinks, linkIndex, moveOne, planArchive, recoverAside, relinkErrorsFor } from './archive.mjs';

export const WHITELIST = ['add_source', 'remove_source', 'set_triage_budget', 'queue_teach', 'add_triage_rule', 'archive_note'];

function validSource(s) {
  return s && typeof s === 'object' && ((typeof s.url === 'string' && /^https?:\/\//.test(s.url)) || (typeof s.repo === 'string' && /^[\w.-]+\/[\w.-]+$/.test(s.repo)));
}

const httpUrl = (u) => (typeof u === 'string' && /^https?:\/\//i.test(u.trim()) ? normalizeUrl(u) : '');
const normTitle = (t) => (typeof t === 'string' ? t.normalize('NFC').replace(/\s+/g, ' ').trim() : '');

/**
 * The queue entry that already holds this article, or null. Two proposals (two weeks, two wordings) can be about the
 * same article: same normalized url, same vault file, or — only when this one has no url — the same title (NFC,
 * whitespace collapsed). Same proposal id also counts (a re-run of apply).
 */
export function queuedDuplicate(queue, item) {
  const url = httpUrl(item.url), file = typeof item.file === 'string' && item.file ? item.file : '', title = normTitle(item.title);
  return queue.find((x) => x && typeof x === 'object' && (
    (item.proposalId && x.proposalId === item.proposalId)
    || (url && httpUrl(x.url) === url)
    || (file && x.file === file)
    || (!url && title && normTitle(x.title) === title))) || null;
}

export function promptFor(p) {
  return [
    `# attic 제안 ${p.id} — 사람이 승인했고, 이 지시문은 아직 실행되지 않았습니다`, '',
    ...(p.autoApplied ? ['> 7일 동안 답이 없어 추천된 분류 그대로 자동 적용(auto-applied)된 제안입니다. 원치 않으면 실행하지 마세요.', ''] : []),
    '아래 제안을 검토하고 필요한 변경을 **diff 로 먼저 보여준 뒤** 적용하세요. 사용자의 확인 없이 파일을 덮어쓰지 마세요.', '',
    '## 요약', ...p.summary.map((s) => `- ${s}`), '',
    '## 데이터', '```json', JSON.stringify(p.payload, null, 2), '```', '',
    p.payload?.prompt ? `## 추가 지시\n${p.payload.prompt}\n` : '',
    '실행 예: `claude -p < ' + `_attic/approved/${p.id}.prompt.md` + '`',
  ].join('\n');
}

/** onlyAuto: act only on proposals auto-approved after 7 days of silence (what `attic review` runs by itself). */
export async function apply(ctx, { now = new Date(), onlyAuto = false } = {}) {
  const vault = requireVault(ctx);
  ensureSkeleton(vault);
  const config = JSON.parse(JSON.stringify(ctx.config));
  const result = { applied: [], prompts: [], errors: [], skipped: [] };
  let configDirty = false;
  const awaitingConfig = []; // config ops: marked applied only AFTER the config file was saved
  // One link scan for all approved d cards of this run (it reads every note once).
  let archivePlan = null;
  const archiveRow = (p) => {
    if (!archivePlan) {
      recoverAside(vault, now);
      const ps = listProposals(vault, { status: 'approved' }).filter((q) => q.payload?.op === 'archive_note' && isApplicable(q) && !q.executed);
      const files = ps.map((q) => q.payload.file).filter((f) => typeof f === 'string');
      archivePlan = new Map(planArchive(vault, ps, { index: linkIndex(vault, files) }).map((r) => [r.id, r]));
    }
    return archivePlan.get(p.id);
  };
  // Link rewrites left unfinished by an earlier move (crash, or a note that changed while we wrote it): every tick, not
  // only when an archive card is waiting.
  finishRelinks(vault, now);
  for (const p of listProposals(vault, { status: 'approved' })) {
    if (onlyAuto && !p.autoApplied) continue;
    // `attic mark-applied --how skipped`: the owner decided not to carry it out; do not offer the instruction again.
    if (p.executed) { result.skipped.push({ id: p.id, reason: `끝냄 표시됨 (${p.executed.how})` }); continue; }
    // Only proposals approved within createdAt + TTL may act (an old/expired approval must not).
    if (!isApplicable(p)) { result.skipped.push({ id: p.id, reason: 'TTL 밖이거나 결정 시각이 없는 승인' }); continue; }
    const op = p.payload?.op;
    try {
      if (op === 'add_source') {
        if (!validSource(p.payload.source)) throw new Error('source 가 올바르지 않습니다 (url 또는 repo 필요)');
        const key = sourceUrl(p.payload.source);
        if (!config.sources.some((s) => sourceUrl(s) === key)) { config.sources.push(p.payload.source); configDirty = true; }
        awaitingConfig.push({ p, op });
      } else if (op === 'remove_source') {
        const m = p.payload.match;
        if (typeof m !== 'string' || !m) throw new Error('match 가 없습니다');
        const before = config.sources.length;
        config.sources = config.sources.filter((s) => ![sourceName(s), s.url, s.repo].includes(m));
        if (config.sources.length !== before) configDirty = true;
        awaitingConfig.push({ p, op });
      } else if (op === 'set_triage_budget') {
        const w = Number(p.payload.weeklyMinutes);
        if (!Number.isInteger(w) || w < 0 || w > 3000) throw new Error('weeklyMinutes 는 0..3000 정수여야 합니다');
        config.triage = { ...config.triage, weeklyMinutes: w }; configDirty = true;
        awaitingConfig.push({ p, op });
      } else if (op === 'queue_teach') {
        const q = readTeachQueue(vault); // throws on a broken file: the proposal stays approved with an error
        // kind decides later how --next may read this item; an unknown/missing kind is inferred (http(s) url -> url, else topic).
        const kind = ['url', 'vault', 'topic'].includes(p.payload.kind) ? p.payload.kind : (/^https?:\/\//i.test(p.payload.url || '') ? 'url' : 'topic');
        const file = kind === 'vault' && typeof p.payload.file === 'string' ? p.payload.file : undefined;
        const item = { proposalId: p.id, title: p.payload.title, url: p.payload.url || '', kind, ...(file ? { file } : {}), project: p.payload.project || null, minutes: p.payload.minutes || null, queuedAt: now.toISOString() };
        // Already queued (this proposal, or another one about the same article): the proposal still ends applied.
        const dup = queuedDuplicate(q, item);
        if (!dup) { q.push(item); writeAtticJson(vault, 'teach/queue.json', q); }
        else if (dup.proposalId !== p.id) p.queuedAs = dup.proposalId;
        p.status = 'applied'; p.appliedAt = now.toISOString(); saveProposal(vault, p);
        result.applied.push({ id: p.id, op, ...(p.autoApplied ? { auto: true } : {}), ...(dup && dup.proposalId !== p.id ? { duplicateOf: dup.proposalId } : {}) });
      } else if (op === 'add_triage_rule') {
        // A classification rule the owner approved: written under _attic/rules, read by the next triage.
        addRule(vault, { text: p.payload.text, basedOn: p.payload.basedOn || [], proposalId: p.id }, now);
        p.status = 'applied'; p.appliedAt = now.toISOString(); saveProposal(vault, p);
        result.applied.push({ id: p.id, op });
      } else if (op === 'archive_note') {
        // Move to 90_Archive/<same path>; never overwrite, never delete; a note other notes reach by path stays put.
        const row = archiveRow(p);
        if (row?.status === 'already') {
          closeAlready(vault, row, now);
          result.applied.push({ id: p.id, op, already: true });
        } else if (row && ['ready', 'half'].includes(row.status)) {
          const m = moveOne(vault, row, now);
          if (m.ok) result.applied.push({ id: p.id, op, to: row.to, ...(p.autoApplied ? { auto: true } : {}) });
          else result.errors.push({ id: p.id, error: m.error });
        } else result.skipped.push({ id: p.id, reason: `보관 안 함 — ${row?.reason || '계획 없음'}` });
      } else if (op === 'try_in_project') {
        // Own path: instruction file + (with config.todo) one outside task, under a per-proposal lock (see todo.mjs).
        const r = await applyTry(ctx, vault, p.id, now);
        if (r.applied) result.applied.push({ id: p.id, op, todo: true });
        else if (r.prompt) result.prompts.push({ id: p.id, file: r.prompt });
        else if (r.skipped) result.skipped.push({ id: p.id, reason: r.skipped });
        else result.errors.push({ id: p.id, error: r.error, ...(r.uncertain ? { uncertain: true } : {}) });
      } else {
        const rel = `approved/${p.id}.prompt.md`;
        if (!fs.existsSync(atticPath(vault, rel))) writeAttic(vault, rel, promptFor(p));
        p.promptFile = rel; saveProposal(vault, p);
        result.prompts.push({ id: p.id, file: atticPath(vault, rel), ...(p.autoApplied ? { auto: true } : {}) });
      }
    } catch (e) { result.errors.push({ id: p.id, error: e.message }); }
  }
  // Save the config FIRST; only then record "applied". A failed save leaves them approved so the next run retries.
  let saved = true;
  if (configDirty) {
    try { saveConfig(config, ctx.env, ctx.configPath); }
    catch (e) { saved = false; for (const { p } of awaitingConfig) result.errors.push({ id: p.id, error: `설정 저장 실패: ${e.message}` }); }
  }
  if (saved) {
    for (const { p, op } of awaitingConfig) {
      try {
        p.status = 'applied'; p.appliedAt = now.toISOString(); saveProposal(vault, p);
        result.applied.push({ id: p.id, op });
      } catch (e) { result.errors.push({ id: p.id, error: e.message }); }
    }
  }
  // The links of this tick's moves, in one swap per referencing note.
  const moved = result.applied.filter((x) => x.op === 'archive_note' && x.to).map((x) => x.id);
  if (moved.length) {
    try { finishRelinks(vault, now); result.errors.push(...relinkErrorsFor(vault, moved)); }
    catch (e) { result.errors.push({ id: moved[0], error: `옮겼지만 링크 고침을 마치지 못함(다음 실행 때 다시): ${e.message}` }); }
  }
  return result;
}
