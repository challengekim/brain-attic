// Approved proposals whose instruction file (_attic/approved/<id>.prompt.md) nobody has carried out yet.
// `attic approved [--json]` lists them; `attic mark-applied <id> --how applied|skipped|covered [--where <글>]` records
// the outcome in the proposal (the vault holds the state), and `attic tick` sends the open ones to the app beside the
// teach queue (titles only — never the instruction body or a vault path).
import fs from 'node:fs';
import path from 'node:path';
import { getProposal, saveProposal } from './proposals.mjs';
import { atticPath } from './vault.mjs';

export const HOW = ['applied', 'skipped', 'covered'];
const PROMPT_RE = /^approved\/attic-[0-9a-f]{12}\.prompt\.md$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const oneLine = (v, max) => (typeof v === 'string' ? v.replace(new RegExp(CONTROL.source, 'g'), ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '');
const promptRel = (id) => `approved/${id}.prompt.md`;
const projectOf = (v) => (typeof v === 'string' && /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,63}$/u.test(v.trim()) ? v.trim() : null);

// The instruction file exists. Missing → false; any other failure (permissions, …) is an error, not «not there».
const hasPrompt = (vault, p) => {
  if (p.promptFile !== promptRel(p.id) || !PROMPT_RE.test(p.promptFile)) return false;
  try { return fs.statSync(atticPath(vault, p.promptFile)).isFile(); }
  catch (e) { if (e.code === 'ENOENT') return false; throw new Error(`지시문을 확인할 수 없습니다: ${p.promptFile} (${e.message})`); }
};

/**
 * A title that may leave the machine. Anything that looks like it holds a path — «.md», a token starting with «/» or
 * «~», a backslash, or a token with two or more «/» that is not a URL — is replaced whole (never partly scrubbed): by the
 * proposal's note name when it has a vault file, else by «제안 <id>».
 */
export function safeTitle(text, { file, id } = {}) {
  // Judged on the whole text, before it is cut to 300 (a cut could drop the «.md» that gives a path away).
  const t = oneLine(text, Infinity);
  const pathLike = /\.md\b/i.test(t) || /\\/.test(t) || /(^|[\s"'(\[<])[~/]/.test(t)
    || t.split(/\s+/).some((tok) => !/^https?:\/\//i.test(tok) && (tok.match(/\//g) || []).length >= 2);
  if (t && !pathLike) return t.slice(0, 300);
  const name = typeof file === 'string' && file ? path.posix.basename(file).replace(/\.md$/i, '') : '';
  return oneLine(name, 300) && !/[\\/]/.test(name) ? oneLine(name, 300) : `제안 ${id}`;
}

/** Every proposal file, strictly: a folder that cannot be read or a file that does not parse is an error, not «none». */
function readProposalsStrict(vault) {
  const dir = atticPath(vault, 'proposals');
  let names;
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')); }
  // A missing folder too: `attic init` makes it, so its absence means a vault that is not what we think (never «none»).
  catch (e) { throw new Error(`제안 폴더를 읽을 수 없습니다: ${e.message}`); }
  return names.map((n) => {
    let p;
    try { p = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')); }
    catch (e) { throw new Error(`제안 파일을 읽을 수 없습니다: ${n} (${e.message})`); }
    // A file whose content is another proposal (copied by hand) is not that proposal: skip it.
    return p && typeof p === 'object' && p.id === n.slice(0, -'.json'.length) ? p : null;
  }).filter(Boolean);
}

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

/** Approved, its own instruction file present, not marked done; a «해 볼 것» handed (or being handed) to the todo app is not open. */
export function listUnexecuted(vault) {
  return readProposalsStrict(vault)
    .filter((p) => p && typeof p === 'object' && p.status === 'approved' && typeof p.id === 'string' && !p.executed && hasPrompt(vault, p) && !p.todo)
    .map((p) => ({
      id: p.id,
      // Uncut: safeTitle judges the whole text, then cuts.
      title: safeTitle(oneLine(p.payload?.title, Infinity) || oneLine(p.summary?.[0], Infinity), { file: p.payload?.file, id: p.id }),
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
    title: safeTitle(x.title, { id: String(x.id).slice(0, 80) }), // checked again here: this is what leaves the machine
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
  if (p.id !== id) throw new Error(`${id}: 제안 파일 안의 id(${p.id})가 맞지 않습니다 — 파일을 확인하세요`);
  if (p.todo) throw new Error(`${id}: 할일로 넘긴(또는 넘기는 중인) «해 볼 것» 입니다 — attic todo 로 확인하세요`);
  if (p.executed) throw new Error(`${id}: 이미 끝냄 표시가 있습니다 (${p.executed.how})`);
  if (p.status !== 'approved') throw new Error(`${id}: approved 상태가 아닙니다 (${p.status})`);
  if (!hasPrompt(vault, p)) throw new Error(`${id}: 지시문(_attic/approved/${id}.prompt.md)이 없습니다 — attic apply 가 만든 뒤에 표시하세요`);
  if (!HOW.includes(how)) throw new Error('--how 는 applied|skipped|covered 중 하나입니다');
  const w = where === undefined || where === null || where === true ? '' : where;
  if (typeof w !== 'string' || CONTROL.test(w) || w.trim().length > 300 || w.trim().startsWith('--')) throw new Error('--where 는 한 줄, 300자 이내의 글입니다 (다른 옵션이 아님)');
  if (how !== 'skipped' && !w.trim()) throw new Error(`--where 가 필요합니다 (${how}: 어디에 반영됐는지)`);
  p.executed = { how, ...(w.trim() ? { where: w.trim() } : {}), at: now.toISOString() };
  if (how !== 'skipped') { p.status = 'applied'; p.appliedAt = now.toISOString(); }
  return saveProposal(vault, p);
}
