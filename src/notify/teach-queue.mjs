// Push the «설명하기» queue (_attic/teach/queue.json) to an app that shows it beside its reading list (the author's LCC
// «읽을거리»). Opt-in on a decision-api notifier: `teachQueue: true`, or `teachQueue: { publicFolders: ['Refs/'] }`.
//
//   PUT {baseUrl}/api/reading/teach-queue/sync   (Bearer, the notifier's token)
//   { collectedAt, items: [{ proposalId, title, url, minutes, queuedAt, project, kind }] }   (queue order, <= MAX_ITEMS)
//
// A snapshot sent on every `attic tick`: the app replaces what it had (an empty list clears it) and skips the write when
// nothing changed. Only titles and links of saved public articles go out — never note bodies, never vault paths. An item
// is sent when it has an http(s) link, or when its vault note sits in one of `publicFolders` (then with url ''). The rest
// stays on this machine. 404 = the app has no such endpoint yet: quiet. Other failures are a warning, never fatal.
import { readTeachQueue } from '../vault.mjs';
import { approvedSnapshot, listUnexecuted } from '../approved.mjs';
import { http, needSecret } from './http.mjs';

export const MAX_ITEMS = 500;
const KINDS = ['url', 'vault', 'topic'];

const endpoint = (cfg) => `${String(cfg.baseUrl).replace(/\/+$/, '')}/api/reading/teach-queue/sync`;
// An http(s) link with a real host right after «//» that parses as a URL; anything else is not a public link.
const publicLink = (u) => {
  const t = typeof u === 'string' ? u.trim() : '';
  // No backslash, space or control character (C0, DEL, C1) anywhere: URL parsers turn «\» into «/», which would move
  // the host. The part after «//» up to the first / ? # is the host alone: no «@» (no user name or password).
  if (!t || t.length > 2000 || /[\\\s\u0000-\u001f\u007f-\u009f]/.test(t) || !/^https?:\/\/[^/?#@]+(?:[/?#]|$)/i.test(t)) return '';
  try { const x = new URL(t); return x.hostname && !x.username && !x.password ? t : ''; } catch { return ''; }
};
const str = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const folderOf = (f) => String(f).trim().replace(/\/*$/, '/');
// A vault-relative path only: no absolute path, no drive letter, no backslash, no '.'/'..' segment, no empty segment.
const relPath = (f) => typeof f === 'string' && f !== '' && !/^[\\/]|^[A-Za-z]:|\\/.test(f) && f.split('/').every((x) => x && x !== '.' && x !== '..');
// A project name (e.g. "casebook", "같이갈날"), never a path or anything longer.
const projectOf = (v) => (typeof v === 'string' && /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,63}$/u.test(v.trim()) ? v.trim() : null);

/** The notifier's push settings, or null when the push is off. */
export function teachQueueOpts(cfg) {
  const t = cfg?.teachQueue;
  if (t === true) return { publicFolders: [] };
  if (!t || typeof t !== 'object' || Array.isArray(t)) return null;
  const folders = Array.isArray(t.publicFolders) ? t.publicFolders.filter((f) => typeof f === 'string' && f.trim()).map(folderOf).filter((f) => relPath(f.slice(0, -1))) : [];
  return { publicFolders: folders };
}

/** What may leave the machine. withheld = queue items kept back (no link and not in a public folder); not sent. */
export function queueSnapshot(queue, { publicFolders = [] } = {}) {
  const items = [];
  let withheld = 0;
  for (const q of Array.isArray(queue) ? queue : []) {
    if (!q || typeof q !== 'object') continue;
    const title = str(q.title, 300);
    const url = publicLink(q.url);
    const inPublic = relPath(q.file) && publicFolders.some((f) => q.file.startsWith(f));
    if (!title || (!url && !inPublic)) { withheld++; continue; }
    const minutes = Number.isInteger(q.minutes) && q.minutes >= 0 && q.minutes <= 1440 ? q.minutes : null;
    const queuedAt = typeof q.queuedAt === 'string' && Number.isFinite(Date.parse(q.queuedAt)) ? new Date(q.queuedAt).toISOString() : null;
    items.push({ proposalId: str(q.proposalId, 64), title, url, minutes, queuedAt, project: projectOf(q.project), ...(KINDS.includes(q.kind) ? { kind: q.kind } : {}) });
  }
  return { items: items.slice(0, MAX_ITEMS), withheld };
}

/** Called by `attic tick`. Never throws: returns [{ type, ok, sent?, withheld?, skipped?, error? }] per notifier with the push on. */
export async function pushTeachQueue(ctx, now = new Date()) {
  const out = [];
  for (const cfg of ctx.config.notifiers || []) {
    if (cfg.type !== 'decision-api') continue;
    const opts = teachQueueOpts(cfg);
    if (!opts) continue;
    try {
      // A broken queue file is an error, not an empty queue: sending [] would clear the app's list.
      const { items, withheld } = queueSnapshot(readTeachQueue(ctx.vault), opts);
      const headers = { authorization: `Bearer ${needSecret(ctx, cfg, 'tokenEnv', 'decision-api')}` };
      let res;
      // approved: approved instructions not carried out yet (titles only), so the app can show what is still open.
      const approved = approvedSnapshot(listUnexecuted(ctx.vault));
      try { res = await http(ctx, endpoint(cfg), { method: 'PUT', headers, json: { collectedAt: now.toISOString(), items, approved } }); }
      catch (e) { if (e.message !== 'HTTP 404') throw e; out.push({ type: cfg.type, ok: true, sent: 0, skipped: 'no-endpoint' }); continue; }
      // 200 {ok, data:{changed, count, rejected, stale?}}: rejected = items the app dropped as unusable (the rest are
      // stored); stale = the app already holds a newer snapshot (a late retry) — neither is a failure.
      // Only a JSON {ok:true} is a success: {ok:false}, an HTML login page or anything else with 200 is not.
      if (res?.status !== 200 || res?.data?.ok !== true) throw new Error(`앱이 받지 않았습니다: ${String(res?.data?.error || (res?.data ? 'ok 가 true 가 아님' : 'JSON 이 아닌 응답')).slice(0, 200)}`);
      const d = res?.data?.data || {};
      const rejected = Number.isInteger(d.rejected) && d.rejected > 0 ? d.rejected : 0;
      if (rejected) ctx.log?.warn?.(`설명하기 대기열: 앱이 ${rejected}건을 받지 않았습니다 (${cfg.type})`);
      if (d.stale === true) ctx.log?.info?.(`설명하기 대기열: 앱에 더 새 목록이 있어 이번 전송은 반영되지 않았습니다 (stale, ${cfg.type})`);
      out.push({ type: cfg.type, ok: true, sent: items.length, withheld, approved: approved.length, ...(rejected ? { rejected } : {}), ...(d.stale === true ? { stale: true } : {}) });
    } catch (e) {
      out.push({ type: cfg.type, ok: false, error: e.message });
      ctx.log?.warn?.(`설명하기 대기열 보내기 실패 (${cfg.type}): ${e.message}`);
    }
  }
  return out;
}
