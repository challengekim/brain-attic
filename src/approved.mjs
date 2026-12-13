// Approved proposals whose instruction file (_attic/approved/<id>.prompt.md) nobody has carried out yet.
// `attic approved [--json]` lists them; `attic mark-applied <id> --how applied|skipped|covered [--where <글>]` records
// the outcome in the proposal (the vault holds the state), and `attic tick` sends the open ones to the app beside the
// teach queue (titles only — never the instruction body or a vault path).
import fs from 'node:fs';
import { getProposal, listProposals, saveProposal } from './proposals.mjs';
import { atticPath } from './vault.mjs';

export const HOW = ['applied', 'skipped', 'covered'];
const PROMPT_RE = /^approved\/attic-[0-9a-f]{12}\.prompt\.md$/;
const oneLine = (v, max) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '');
const projectOf = (v) => (typeof v === 'string' && /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,63}$/u.test(v.trim()) ? v.trim() : null);

const hasPrompt = (vault, p) => typeof p.promptFile === 'string' && PROMPT_RE.test(p.promptFile) && fs.existsSync(atticPath(vault, p.promptFile));

/** What to do next, one line (shown in the app; the owner decides where it goes). */
export function nextActionOf(p) {
  const project = projectOf(p.payload?.project);
  switch (p.payload?.op) {
    case 'note_auto': return project ? `${project} 에 적용할지 정하기` : '전체 업무환경에 적용할지 정하기';
    case 'try_in_project': return project ? `${project} 에서 해 보기` : '해 볼 곳 정하기';
    case 'adjust_criteria': return 'brain-attic 분류 기준 조정';
    case 'system_review': return '지금 쓰는 시스템 전체 다시 검토';
    default: return '지시문을 읽고 적용할 곳 정하기';
  }
}

/** Approved, instruction file present, not marked done; a «해 볼 것» already handed to the todo app is not open. */
export function listUnexecuted(vault) {
  return listProposals(vault, { status: 'approved' })
    .filter((p) => !p.executed && hasPrompt(vault, p) && p.todo?.state !== 'delivered')
    .map((p) => ({
      id: p.id,
      title: oneLine(p.payload?.title, 300) || oneLine(p.summary?.[0], 300) || p.id,
      project: projectOf(p.payload?.project),
      approvedAt: Number.isFinite(Date.parse(p.decidedAt)) ? new Date(p.decidedAt).toISOString() : null,
      nextAction: nextActionOf(p),
      op: p.payload?.op || null,
      ...(p.autoApplied ? { autoApplied: true } : {}),
    }))
    .sort((a, b) => (Date.parse(b.approvedAt) || 0) - (Date.parse(a.approvedAt) || 0));
}

/** The `approved` field of the app push: [{proposalId, title, project, approvedAt, nextAction}], at most 500. */
export function approvedSnapshot(list) {
  return (Array.isArray(list) ? list : []).slice(0, 500).map((x) => ({
    proposalId: String(x.id).slice(0, 80),
    title: oneLine(x.title, 300) || String(x.id),
    project: projectOf(x.project),
    approvedAt: x.approvedAt || null,
    nextAction: oneLine(x.nextAction, 300) || null,
  }));
}

/**
 * Record what became of an approved instruction. applied (carried out) and covered (already in place elsewhere) close
 * the proposal as applied; skipped (decided not to) keeps the decision but the instruction is no longer offered.
 * --where (≤300 chars, one line) says where: required for applied and covered.
 */
export function markApplied(vault, id, { how, where, now = new Date() } = {}) {
  let p;
  try { p = getProposal(vault, id); } catch (e) { throw new Error(`제안이 없습니다: ${id}`); }
  if (!p) throw new Error(`제안이 없습니다: ${id}`);
  if (p.executed) throw new Error(`${id}: 이미 끝냄 표시가 있습니다 (${p.executed.how})`);
  if (p.status !== 'approved') throw new Error(`${id}: approved 상태가 아닙니다 (${p.status})`);
  if (!hasPrompt(vault, p)) throw new Error(`${id}: 지시문(_attic/approved/${id}.prompt.md)이 없습니다 — attic apply 가 만든 뒤에 표시하세요`);
  if (!HOW.includes(how)) throw new Error('--how 는 applied|skipped|covered 중 하나입니다');
  const w = where === undefined || where === null || where === true ? '' : where;
  if (typeof w !== 'string' || /[\u0000-\u001f\u007f-\u009f]/.test(w) || w.trim().length > 300) throw new Error('--where 는 한 줄, 300자 이내입니다');
  if (how !== 'skipped' && !w.trim()) throw new Error(`--where 가 필요합니다 (${how}: 어디에 반영됐는지)`);
  p.executed = { how, ...(w.trim() ? { where: w.trim() } : {}), at: now.toISOString() };
  if (how !== 'skipped') { p.status = 'applied'; p.appliedAt = now.toISOString(); }
  return saveProposal(vault, p);
}
