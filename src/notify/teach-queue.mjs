// Push the «설명하기» queue (_attic/teach/queue.json) to an app that shows it beside its reading list (the author's LCC
// «읽을거리»). Opt-in on a decision-api notifier: `teachQueue: true`, or `teachQueue: { publicFolders: ['Refs/'] }`.
//
//   PUT {baseUrl}/api/reading/teach-queue   (Bearer, the notifier's token)
//   { source: 'brain-attic', updatedAt, total, withheld,
//     items: [{ key, title, url, minutes, queuedAt, project }] }   (queue order, at most MAX_ITEMS)
//
// A snapshot: the app replaces what it had (an empty list clears it). Only titles and links of saved public articles go
// out — never note bodies, never vault paths. An item is sent when it has an http(s) link, or when its vault note sits
// in one of `publicFolders` (then with url ''). Everything else is only counted in `withheld`.
// Sent when the snapshot changed, else once a day. 404 = the app has no such endpoint yet: quiet, retried later.
import crypto from 'node:crypto';
import { atticPath, writeAtticJson } from '../vault.mjs';
import { readJson } from '../util.mjs';
import { http, needSecret } from './http.mjs';

export const MAX_ITEMS = 200;
const DAY = 86400000;
const NOT_THERE_RETRY = 6 * 3600000;
const STATE = 'state/teach-queue-push.json';

const endpoint = (cfg) => `${String(cfg.baseUrl).replace(/\/+$/, '')}/api/reading/teach-queue`;
const str = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const folderOf = (f) => String(f).replace(/^\/+/, '').replace(/\/*$/, '/');

/** The notifier's push settings, or null when the push is off. */
export function teachQueueOpts(cfg) {
  const t = cfg?.teachQueue;
  if (t === true) return { publicFolders: [] };
  if (!t || typeof t !== 'object' || Array.isArray(t)) return null;
  const folders = Array.isArray(t.publicFolders) ? t.publicFolders.filter((f) => typeof f === 'string' && f.trim()).map(folderOf) : [];
  return { publicFolders: folders };
}

/** What may leave the machine: the snapshot body without updatedAt. */
export function queueSnapshot(queue, { publicFolders = [] } = {}) {
  const items = [];
  let withheld = 0;
  for (const q of Array.isArray(queue) ? queue : []) {
    if (!q || typeof q !== 'object') continue;
    const title = str(q.title, 300);
    const url = typeof q.url === 'string' && /^https?:\/\/\S+$/i.test(q.url.trim()) ? q.url.trim().slice(0, 2000) : '';
    const file = typeof q.file === 'string' ? q.file.replace(/^\/+/, '') : '';
    const inPublic = !!file && !file.split('/').includes('..') && publicFolders.some((f) => file.startsWith(f));
    if (!title || (!url && !inPublic)) { withheld++; continue; }
    const minutes = Number.isInteger(q.minutes) && q.minutes > 0 && q.minutes <= 1440 ? q.minutes : null;
    const queuedAt = typeof q.queuedAt === 'string' && Number.isFinite(Date.parse(q.queuedAt)) ? new Date(q.queuedAt).toISOString() : null;
    items.push({ key: str(q.proposalId, 64), title, url, minutes, queuedAt, project: str(q.project, 64) });
  }
  return { source: 'brain-attic', total: items.length + withheld, withheld, items: items.slice(0, MAX_ITEMS) };
}

/**
 * Called by `attic tick`. Never throws: returns [{ type, ok, sent?, skipped?, error? }] for each notifier with the push on.
 */
export async function pushTeachQueue(ctx, now = new Date()) {
  const out = [];
  for (const cfg of ctx.config.notifiers || []) {
    if (cfg.type !== 'decision-api') continue;
    const opts = teachQueueOpts(cfg);
    if (!opts) continue;
    try {
      const snap = queueSnapshot(readJson(atticPath(ctx.vault, 'teach', 'queue.json'), []), opts);
      const hash = crypto.createHash('sha256').update(JSON.stringify(snap)).digest('hex').slice(0, 16);
      const state = readJson(atticPath(ctx.vault, STATE), {}) || {};
      const last = state[cfg.baseUrl] || {};
      const age = now.getTime() - (Date.parse(last.at) || 0);
      if (last.hash === hash && ((last.status === 'ok' && age < DAY) || (last.status === 404 && age < NOT_THERE_RETRY))) {
        out.push({ type: cfg.type, ok: true, sent: 0, skipped: 'unchanged' });
        continue;
      }
      const headers = { authorization: `Bearer ${needSecret(ctx, cfg, 'tokenEnv', 'decision-api')}` };
      let status = 'ok';
      try { await http(ctx, endpoint(cfg), { method: 'PUT', headers, json: { ...snap, updatedAt: now.toISOString() } }); }
      catch (e) { if (e.message !== 'HTTP 404') throw e; status = 404; }
      writeAtticJson(ctx.vault, STATE, { ...state, [cfg.baseUrl]: { hash, at: now.toISOString(), status } });
      out.push(status === 'ok' ? { type: cfg.type, ok: true, sent: snap.items.length } : { type: cfg.type, ok: true, sent: 0, skipped: 'no-endpoint' });
    } catch (e) {
      out.push({ type: cfg.type, ok: false, error: e.message });
      ctx.log?.warn?.(`설명하기 대기열 보내기 실패 (${cfg.type}): ${e.message}`);
    }
  }
  return out;
}
