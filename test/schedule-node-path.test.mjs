// launchd/cron must not pin a Homebrew Cellar node path (it vanishes on `brew upgrade node`).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { testCtx } from './helpers.mjs';
import { JOBS, renderPlist, renderCronBlock, schedule, stableNodePath, stripBlock } from '../src/schedule.mjs';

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
  const l = await schedule(testCtx({ env: { PATH: '/nonexistent' } }), 'install', { dryRun: true, platform: 'linux', nodePath: cellarNode });
  assert.doesNotMatch(l.crontab, /Cellar/);
});

test('stableNodePath checks every PATH node, skipping Cellar and relative entries', () => {
  const { prefix, cellarNode } = fakeBrew({ binLink: false, optLink: false });
  const dir = path.join(prefix, 'elsewhere'); fs.mkdirSync(dir);
  fs.symlinkSync(cellarNode, path.join(dir, 'node'));
  const rel = path.relative(process.cwd(), dir);
  const PATH = [path.dirname(cellarNode), rel, dir].join(':');
  assert.equal(stableNodePath(cellarNode, { env: { PATH } }), path.join(dir, 'node'));
});

test('a directory merely named Cellar is not treated as Homebrew', () => {
  assert.equal(stableNodePath('/work/Cellar/tools/bin/node', { env: { PATH: '' } }), '/work/Cellar/tools/bin/node');
  assert.doesNotThrow(() => renderCronBlock({ ...opt, nodePath: '/work/Cellar/tools/bin/node' }));
});

// --- crontab: never overwrite a crontab that could not be read ---
function fakeCrontab(mode, initial = '') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'attic-cron-'));
  fs.writeFileSync(path.join(dir, 'tab'), initial);
  const bin = path.join(dir, 'crontab');
  fs.writeFileSync(bin, `#!/bin/sh
D='${dir}'
if [ "$1" = "-l" ]; then
  case '${mode}' in
    fail) echo "crontab: permission denied" >&2; exit 2;;
    none) echo "crontab: no crontab for u" >&2; exit 1;;
    nonebare) echo "no crontab for u" >&2; exit 1;;
    busybox) echo "crontab: can't open 'u': No such file or directory" >&2; exit 1;;
    mixed) cat "$D/tab"; printf 'no crontab for u\nread error\n' >&2; exit 2;;
    partial) cat "$D/tab"; echo "crontab: no crontab for u" >&2; exit 1;;
    blankout) printf '\n  \n'; echo "crontab: no crontab for u" >&2; exit 1;;
    bbpath) echo "crontab: can't open '/tmp/file': No such file or directory" >&2; exit 1;;
    *) cat "$D/tab"; exit 0;;
  esac
fi
if [ "$1" = "-" ]; then cat > "$D/tab"; echo w >> "$D/writes"; exit 0; fi
exit 3
`);
  fs.chmodSync(bin, 0o755);
  const ctx = testCtx({ env: { PATH: `${dir}:${process.env.PATH}` } });
  return { ctx, tab: () => fs.readFileSync(path.join(dir, 'tab'), 'utf8'), wrote: () => fs.existsSync(path.join(dir, 'writes')) };
}
const linux = { platform: 'linux', nodePath: '/usr/local/bin/node' };

test('linux install stops when crontab -l fails for another reason, and writes nothing', async () => {
  const f = fakeCrontab('fail', '0 1 * * * backup.sh\n');
  await assert.rejects(schedule(f.ctx, 'install', linux), /crontab/);
  assert.equal(f.wrote(), false);
  assert.equal(f.tab(), '0 1 * * * backup.sh\n');
  await assert.rejects(schedule(f.ctx, 'uninstall', linux), /crontab/);
  assert.equal(f.wrote(), false);
});

test('linux install treats «no crontab for» as empty', async () => {
  const f = fakeCrontab('none');
  const r = await schedule(f.ctx, 'install', linux);
  assert.equal(r.installed, true);
  assert.match(f.tab(), /^# >>> brain-attic >>>/);
});

test('linux install keeps other cron lines', async () => {
  const f = fakeCrontab('ok', '0 1 * * * backup.sh\n');
  await schedule(f.ctx, 'install', linux);
  assert.ok(f.tab().startsWith('0 1 * * * backup.sh\n'));
  assert.match(f.tab(), /brain-attic/);
});

test('linux «no crontab» is empty only for an exact message, exit 1 and no stdout', async () => {
  for (const mode of ['nonebare', 'busybox']) {
    const f = fakeCrontab(mode);
    assert.equal((await schedule(f.ctx, 'install', linux)).installed, true, mode);
  }
  for (const mode of ['mixed', 'partial', 'blankout', 'bbpath']) {
    const f = fakeCrontab(mode, '0 1 * * * backup.sh\n');
    await assert.rejects(schedule(f.ctx, 'install', linux), /crontab/, mode);
    await assert.rejects(schedule(f.ctx, 'uninstall', linux), /crontab/, mode);
    assert.equal(f.wrote(), false, mode);
  }
});

test('linux uninstall --dry-run reads the installed crontab and shows only the attic block', async () => {
  const f = fakeCrontab('ok', 'SECRET=hunter2\n0 1 * * * backup.sh\n');
  await schedule(f.ctx, 'install', linux);
  const r = await schedule(f.ctx, 'uninstall', { ...linux, dryRun: true });
  assert.ok(r.jobs.every((j) => j.wouldRemove === true));
  assert.match(r.crontab, /^# >>> brain-attic >>>[\s\S]*# <<< brain-attic <<<$/);
  assert.doesNotMatch(r.crontab, /hunter2|backup\.sh/);
});

test('linux status --dry-run without a crontab command reports unknown, not «not installed»', async () => {
  const ctx = testCtx({ env: { PATH: '/nonexistent' } });
  const r = await schedule(ctx, 'status', { dryRun: true, platform: 'linux' });
  assert.equal(r.installed, null);
  assert.ok(r.jobs.every((j) => j.installed === null));
});

test('crontab markers count only as whole lines; preview and removal agree', async () => {
  const f = fakeCrontab('ok', '# note: # >>> brain-attic >>> is our marker\nSECRET=foo\n0 1 * * * backup.sh\n');
  await schedule(f.ctx, 'install', linux);
  const r = await schedule(f.ctx, 'uninstall', { ...linux, dryRun: true });
  assert.doesNotMatch(r.crontab, /SECRET|backup/);
  assert.match(r.crontab, /^# >>> brain-attic >>>\n/);
  await schedule(f.ctx, 'uninstall', linux);
  assert.equal(f.tab(), '# note: # >>> brain-attic >>> is our marker\nSECRET=foo\n0 1 * * * backup.sh\n');
});

test('an unterminated brain-attic block stops install/uninstall instead of guessing', async () => {
  const f = fakeCrontab('ok', '# >>> brain-attic >>>\n20 * * * * x\nSECRET=foo\n');
  await assert.rejects(schedule(f.ctx, 'install', linux), /블록/);
  await assert.rejects(schedule(f.ctx, 'uninstall', { ...linux, dryRun: true }), /블록/);
  await assert.rejects(schedule(f.ctx, 'uninstall', linux), /블록/);
  assert.equal(f.wrote(), false);
});

test('a start marker inside an open block throws instead of swallowing user lines', async () => {
  const tab = '# >>> brain-attic >>>\n20 * * * * x\n0 1 * * * backup.sh\nTOKEN=demo\n# >>> brain-attic >>>\n20 * * * * y\n# <<< brain-attic <<<\n';
  const f = fakeCrontab('ok', tab);
  for (const [a, o] of [['install', linux], ['install', { ...linux, dryRun: true }], ['uninstall', linux], ['uninstall', { ...linux, dryRun: true }], ['status', linux]]) {
    await assert.rejects(schedule(f.ctx, a, o), /블록/, `${a} ${o.dryRun ? 'dry' : ''}`);
  }
  assert.equal(f.wrote(), false);
  assert.equal(f.tab(), tab);
});

test('stripBlock keeps the newline of the line before a final block without a trailing newline', () => {
  assert.equal(stripBlock('0 1 * * * a\n# >>> brain-attic >>>\n20 * * * * x\n# <<< brain-attic <<<'), '0 1 * * * a\n');
});
