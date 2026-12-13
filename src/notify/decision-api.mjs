// Two-way adapter for an app exposing /api/agent-decisions/sync (e.g. the author's LCC app).
//   POST  {changeId, kind, summary:[<=300 chars x 1..20], payload, reclassify?, holdUntilAnswered?}    (Bearer token)
//         reclassify = {options:[{value,label}], current} only on classification proposals (c/b/d ops):
//         the app shows a "change class" picker and never interprets payload itself.
//         holdUntilAnswered: true = this card has no TTL (c 설명하기): keep showing it and accept a late answer. An app
//         that does not know the field answers 400; we then send the card without it and, because such an app hides a
//         card 7 days after it got it, send it again under a new id (`<id>-r<n>`) every 6 days until it is answered.
//   GET   ?kind=<kind>  -> answers [{changeId, kind, payload, approved, reclassifyTo?, answeredAt, createdAt}]
//         reclassifyTo (a|b|c|d) = the user picked that class on the card: handled exactly like `attic reclassify`.
//         (accepts {data:{answers}}, {ok:true,data:{answers}} or {answers})
//   PATCH {changeIds:[...], kind}  -> ack. ONLY ids that exist in OUR local store AND were published by THIS adapter
//   (external['decision-api'].sentAt) are accepted/acked; every other id is ignored and left alone.
import { decide, getProposal, holdsForAnswer, isAutoApplicable, reclassify, saveProposal, summaryLines } from '../proposals.mjs';
import { freshPending, recordSent } from './record.mjs';
import { http, needSecret } from './http.mjs';

const endpoint = (cfg) => `${String(cfg.baseUrl).replace(/\/+$/, '')}/api/agent-decisions/sync`;
const kindOf = (cfg) => cfg.kind || 'knowledge';
const auth = (ctx, cfg) => ({ authorization: `Bearer ${needSecret(ctx, cfg, 'tokenEnv', 'decision-api')}` });

export function unwrapAnswers(body) {
  let d = body;
  for (let i = 0; i < 4 && d && typeof d === 'object' && !Array.isArray(d.answers) && d.data; i++) d = d.data;
  return Array.isArray(d?.answers) ? d.answers : [];
}

// The app hides a card DECISION_TTL_DAYS (7) after it got it; a card that waits for an answer is sent again before that.
export const REISSUE_AFTER_MS = 6 * 86400000;
// Earlier copies of a re-issued card that are still recognised (6 days each: about 2 years).
const MAX_PREVIOUS = 120;

/**
 * Already published through this adapter and still visible in the app. A card that waits for an answer but was sent
 * without the app's «wait» mark (an older app, or sent before the mark existed) counts as unpublished once it is 6 days
 * old, so the hourly resend shows it again under a new id.
 */
export const isPublished = (p, now = new Date()) => {
  const r = p.external?.['decision-api'];
  if (!r?.sentAt) return false;
  const sentMs = Date.parse(r.sentAt);
  // An unreadable sentAt counts as old (sent again), never as «still visible» forever.
  if (holdsForAnswer(p) && r.hold !== true && (!Number.isFinite(sentMs) || now.getTime() - sentMs >= REISSUE_AFTER_MS)) return false;
  return true;
};

export async function publish(ctx, cfg, proposals, { now = new Date() } = {}) {
  const headers = auth(ctx, cfg);
  let sent = 0;
  for (const given of proposals) {
    // The caller's copy may be stale (answered, withdrawn or reclassified since it was read): send what is on disk now.
    const p = freshPending(ctx.vault, given);
    if (!p || isPublished(p, now)) continue; // already sent: same id is idempotent anyway
    // A re-issue (see isPublished): a new id, and the earlier ids stay recognised so an answer given there still counts.
    const last = p.external?.['decision-api'] || null;
    const prev = last?.sentAt ? last : null;
    const reissue = prev ? (prev.reissue || 0) + 1 : 0;
    // The first time this generation reached for the app. A POST that failed may still have stored the card there,
    // so an answer given after that moment counts (see pull). Recorded before sending, for cards that wait for an answer.
    const since = last?.since || last?.attemptAt || prev?.sentAt || now.toISOString();
    if (holdsForAnswer(p) && !last?.since && !last?.attemptAt && !prev) {
      const rec = { attemptAt: since };
      given.external = { ...given.external, 'decision-api': rec };
      recordSent(ctx.vault, p, 'decision-api', rec);
    }
    const changeId = reissue ? `${changeIdOf(p)}-r${reissue}` : changeIdOf(p);
    const offer = reclassifyOffer(p);
    const body = { changeId, kind: kindOf(cfg), summary: summaryLines(p), payload: { ...p.payload, proposalKind: p.kind }, ...(offer ? { reclassify: offer } : {}) };
    let hold = holdsForAnswer(p);
    try { await http(ctx, endpoint(cfg), { method: 'POST', headers, json: hold ? { ...body, holdUntilAnswered: true } : body }); }
    catch (e) {
      // An app without the field rejects the whole body (strict schema): send the card without it.
      if (!hold || e.message !== 'HTTP 400') throw e;
      hold = false;
      await http(ctx, endpoint(cfg), { method: 'POST', headers, json: body });
    }
    const record = { sentAt: now.toISOString(), changeId, since, ...(holdsForAnswer(p) ? { hold } : {}),
      ...(prev ? { reissue, previous: [...(prev.previous || []), { changeId: prev.changeId, sentAt: prev.sentAt }].slice(-MAX_PREVIOUS) } : {}) };
    given.external = { ...given.external, 'decision-api': record };
    recordSent(ctx.vault, p, 'decision-api', record);
    sent++;
  }
  return { ok: true, sent };
}

const OP_CLASS = { queue_teach: 'c', note_auto: 'b', archive_note: 'd' };
const CLASS_LABEL = { a: 'a 인지만', b: 'b 자동 반영', c: 'c 설명하기', d: 'd 보관' };

/**
 * The "change class" options the card may offer. Only classification proposals get one; d (archive) only for vault
 * notes, because `reclassify` refuses d without a file. Labels are ours, the app just renders them.
 */
export function reclassifyOffer(p) {
  if (!isAutoApplicable(p)) return null;
  const current = OP_CLASS[p.payload.op];
  const values = ['a', 'b', 'c', ...(p.payload.file ? ['d'] : [])];
  if (!values.includes(current)) values.push(current);
  return { options: values.map((value) => ({ value, label: CLASS_LABEL[value] })), current };
}

/** Remote id: the proposal id, plus the generation for revived proposals, so an old answer cannot match. */
export function changeIdOf(p) { return (p.generation || 1) > 1 ? `${p.id}-g${p.generation}` : p.id; }
const baseIdOf = (changeId) => changeId.replace(/(-g\d+)?(-r\d+)?$/, '');

export async function pull(ctx, cfg) {
  const kind = kindOf(cfg);
  const headers = auth(ctx, cfg);
  const res = await http(ctx, `${endpoint(cfg)}?kind=${encodeURIComponent(kind)}`, { method: 'GET', headers });
  const answers = unwrapAnswers(res.data);
  const changed = [], ackIds = [], ignored = [];
  for (const a of answers) {
    if (!a || typeof a.changeId !== 'string') continue;
    if (a.kind && a.kind !== kind) { ignored.push(a.changeId); continue; }
    const p = getProposal(ctx.vault, baseIdOf(a.changeId));
    const sent = p?.external?.['decision-api'];
    // Not ours (unknown locally, or never published through this adapter): leave it alone, do not ack.
    if (!p || !sent?.sentAt) { ignored.push(a.changeId); continue; }
    // Ours but for another generation, or answered before this generation was sent: stale.
    // Ack it so the app stops re-sending, but never apply it.
    // An earlier copy of a re-issued card (same content, same generation) is still this card.
    const copy = (sent.changeId || p.id) === a.changeId ? sent : (sent.previous || []).find((x) => x?.changeId === a.changeId);
    const answeredAt = a.answeredAt ? Date.parse(a.answeredAt) : NaN;
    // Lower bound: the first attempt of this generation (a failed POST may have stored the card), else the copy's send.
    const fromMs = Date.parse(sent.since || copy?.sentAt);
    if (!copy || (Number.isFinite(answeredAt) && Number.isFinite(fromMs) && answeredAt < fromMs)) {
      ignored.push(a.changeId); ackIds.push(a.changeId); continue;
    }
    // The decision was made at answeredAt, so the deadline is judged at that moment, not at pull time: an answer given in
    // time still counts when the pull comes late (hourly tick, a failed sync, a sleeping laptop).
    const at = Number.isFinite(answeredAt) && answeredAt <= Date.now() ? new Date(answeredAt) : new Date();
    // Expired locally (a run that could not pull, or `attic pending`) although the answer was given before the deadline:
    // the answer wins. Only an answer with a valid timestamp inside [sentAt, expiresAt] can revive it.
    const deadlineMs = Date.parse(p.expiresAt);
    if (p.status === 'expired' && typeof a.approved === 'boolean' && typeof a.reclassifyTo !== 'string' && Number.isFinite(answeredAt)
      && Number.isFinite(deadlineMs) && answeredAt <= deadlineMs && answeredAt <= Date.now()) {
      p.status = a.approved ? 'approved' : 'rejected'; p.decidedAt = new Date(answeredAt).toISOString(); p.decidedBy = 'decision-api';
      p.lateAnswerAt = new Date().toISOString(); delete p.expiredAt;
      saveProposal(ctx.vault, p);
      changed.push(p.id); ackIds.push(a.changeId);
      continue;
    }
    if (p.status === 'pending' && a.approved === true && typeof a.reclassifyTo === 'string') {
      // The user picked a class on the card: their instruction beats the recommendation (same as `attic reclassify`).
      const cls = a.reclassifyTo.toLowerCase();
      try {
        const q = reclassify(ctx.vault, p.id, cls, { by: 'decision-api', now: at });
        if (q.status === 'pending') decide(ctx.vault, p.id, 'approved', { by: 'decision-api', now: at });
        // reclassify() drops remote references (new generation). The answer is already final here, so keep our send
        // record: if the PATCH below fails, the next pull still recognises this changeId as ours and retries the ack.
        const done = getProposal(ctx.vault, p.id);
        if (!done.external?.['decision-api']) { done.external = { ...done.external, 'decision-api': { ...sent, reclassifiedTo: cls } }; saveProposal(ctx.vault, done); }
        changed.push(p.id);
      } catch (e) {
        // Not applicable (unknown class, d without a file, not a classification proposal, TTL passed): leave the
        // proposal alone so its normal rule applies, but ack so the app stops re-sending an answer we cannot use.
        ignored.push(a.changeId);
        ctx.log?.warn?.(`decision-api: ${p.id} 분류 바꾸기(${cls})를 적용하지 못했습니다 — ${e.message}`);
      }
      ackIds.push(a.changeId);
      continue;
    }
    if (p.status === 'pending' && typeof a.approved === 'boolean') {
      const r = decide(ctx.vault, p.id, a.approved ? 'approved' : 'rejected', { by: 'decision-api', now: at });
      if (r.changed && r.reason !== 'expired') changed.push(p.id);
    }
    ackIds.push(a.changeId);
  }
  if (ackIds.length) await http(ctx, endpoint(cfg), { method: 'PATCH', headers, json: { changeIds: ackIds, kind } });
  return { ok: true, changed, acked: ackIds, ignored };
}
