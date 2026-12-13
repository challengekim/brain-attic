// 2026-12-13: answering with the CLI does not close the card in the app (decision-api, e.g. LCC 결정필요): warn.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmp, ROOT } from './helpers.mjs';
import { createProposal, getProposal, saveProposal } from '../src/proposals.mjs';
import { ensureSkeleton } from '../src/vault.mjs';

function setup() {
  const home = tmp();
  const vault = tmp('vault-');
  ensureSkeleton(vault);
  const env = { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: path.join(home, 'xdg') };
  fs.mkdirSync(path.join(env.XDG_CONFIG_HOME, 'brain-attic'), { recursive: true });
  fs.writeFileSync(path.join(env.XDG_CONFIG_HOME, 'brain-attic', 'config.json'), JSON.stringify({ vault }));
  const attic = (args) => spawnSync(process.execPath, [path.join(ROOT, 'bin/attic.mjs'), ...args], { env, encoding: 'utf8' });
  const card = (n, sent) => {
    const p = createProposal(vault, { kind: 'teach', summary: [`c ${n}`], payload: { op: 'queue_teach', title: `t${n}`, url: `https://e.test/${n}`, kind: 'url' } }).proposal;
    if (sent) saveProposal(vault, { ...getProposal(vault, p.id), external: { 'decision-api': { sentAt: new Date().toISOString(), changeId: `${p.id}-r2` } } });
    return p.id;
  };
  return { attic, card, vault };
}

test('approve / reject / reclassify on a card the app holds: done here, with a warning naming the app id', () => {
  const { attic, card, vault } = setup();
  const a = card(1, true), b = card(2, true), c = card(3, true), plain = card(4, false);
  for (const [args, id] of [[['approve', a], a], [['reject', b], b], [['reclassify', c, 'b'], c]]) {
    const r = attic(args);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, new RegExp(`${id}-r2`));
    assert.match(r.stderr, /앱/);
  }
  assert.equal(getProposal(vault, a).status, 'approved');
  assert.equal(getProposal(vault, b).status, 'rejected');
  const r = attic(['approve', plain]);
  assert.equal(r.status, 0); assert.equal(r.stderr, '');
});
