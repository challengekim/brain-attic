// launchd/cron must not pin a Homebrew Cellar node path (it vanishes on `brew upgrade node`).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { testCtx } from './helpers.mjs';
import { JOBS, renderPlist, renderCronBlock, schedule, stableNodePath } from '../src/schedule.mjs';

/** A fake Homebrew prefix: Cellar/node/<ver>/bin/node, plus the links brew makes when asked. */
function fakeBrew({ binLink = true, optLink = true, formula = 'node' } = {}) {
  const prefix = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'attic-brew-')));
  const cellarNode = path.join(prefix, 'Cellar', formula, '26.15.0', 'bin', 'node');
  fs.mkdirSync(path.dirname(cellarNode), { recursive: true });
  fs.writeFileSync(cellarNode, '#!/bin/sh\n'); fs.chmodSync(cellarNode, 0o755);
  if (binLink) { fs.mkdirSync(path.join(prefix, 'bin')); fs.symlinkSync(`../Cellar/${formula}/26.15.0/bin/node`, path.join(prefix, 'bin', 'node')); }
  if (optLink) { fs.mkdirSync(path.join(prefix, 'opt')); fs.symlinkSync(`../Cellar/${formula}/26.15.0`, path.join(prefix, 'opt', formula)); }
  return { prefix, cellarNode };
}
const opt = { home: '/home/u', binPath: '/opt/attic/bin/attic.mjs' };
const job = JOBS.find((j) => j.name === 'tick');

test('renderPlist and renderCronBlock refuse a Cellar node path', () => {
  const cellar = '/opt/homebrew/Cellar/node/26.15.0/bin/node';
  assert.throws(() => renderPlist(job, { ...opt, nodePath: cellar }), /Cellar/);
  assert.throws(() => renderCronBlock({ ...opt, nodePath: cellar }), /Cellar/);
  assert.throws(() => renderCronBlock({ ...opt, nodePath: '/home/linuxbrew/.linuxbrew/Cellar/node/26.15.0/bin/node' }), /Cellar/);
  assert.doesNotThrow(() => renderPlist(job, { ...opt, nodePath: '/opt/homebrew/bin/node' }));
});

test('stableNodePath maps a Cellar node to <prefix>/bin/node', () => {
  const { prefix, cellarNode } = fakeBrew();
  assert.equal(stableNodePath(cellarNode, { env: { PATH: '' } }), path.join(prefix, 'bin', 'node'));
});

test('stableNodePath falls back to <prefix>/opt/<formula>/bin/node (keg-only node@N)', () => {
  const { prefix, cellarNode } = fakeBrew({ binLink: false, formula: 'node@22' });
  assert.equal(stableNodePath(cellarNode, { env: { PATH: '' } }), path.join(prefix, 'opt', 'node@22', 'bin', 'node'));
});

test('stableNodePath skips a <prefix>/bin/node that is a different node', () => {
  const { prefix, cellarNode } = fakeBrew({ binLink: false, formula: 'node@22' });
  const other = path.join(prefix, 'Cellar', 'node', '30.0.0', 'bin', 'node');
  fs.mkdirSync(path.dirname(other), { recursive: true }); fs.writeFileSync(other, ''); fs.chmodSync(other, 0o755);
  fs.mkdirSync(path.join(prefix, 'bin')); fs.symlinkSync(other, path.join(prefix, 'bin', 'node'));
  assert.equal(stableNodePath(cellarNode, { env: { PATH: '' } }), path.join(prefix, 'opt', 'node@22', 'bin', 'node'));
});

test('stableNodePath uses a PATH node that resolves to the same binary', () => {
  const { prefix, cellarNode } = fakeBrew({ binLink: false, optLink: false });
  const dir = path.join(prefix, 'elsewhere'); fs.mkdirSync(dir);
  fs.symlinkSync(cellarNode, path.join(dir, 'node'));
  assert.equal(stableNodePath(cellarNode, { env: { PATH: dir } }), path.join(dir, 'node'));
});

test('stableNodePath throws when only the Cellar path exists', () => {
  const { cellarNode } = fakeBrew({ binLink: false, optLink: false });
  assert.throws(() => stableNodePath(cellarNode, { env: { PATH: '' } }), /Cellar/);
});

test('stableNodePath leaves a non-Cellar node alone', () => {
  assert.equal(stableNodePath('/usr/local/bin/node', { env: { PATH: '' } }), '/usr/local/bin/node');
});

test('schedule install --dry-run writes no Cellar path into plists or crontab', async () => {
  const { prefix, cellarNode } = fakeBrew();
  const d = await schedule(testCtx(), 'install', { dryRun: true, platform: 'darwin', nodePath: cellarNode });
  for (const j of d.jobs) {
    assert.doesNotMatch(j.plist, /Cellar/);
    assert.match(j.plist, new RegExp(`<string>${path.join(prefix, 'bin', 'node').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</string>`));
  }
  const l = await schedule(testCtx(), 'install', { dryRun: true, platform: 'linux', nodePath: cellarNode });
  assert.doesNotMatch(l.crontab, /Cellar/);
});
