'use strict';

// Outils git quand le projet est un sous-dossier d'un dépôt : rien hors du projet ne
// doit être commité, et les chemins rendus doivent être ceux que read_file attend.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { gitStatus, gitDiff, gitCommit, gitCreateBranch } = require('../src/harness/tools/git');
const { makeGuard } = require('../src/harness/safety/path-guard');

function setup() {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-gitsub-'));
  const g = (...a) => execFileSync('git', a, { cwd: parent, encoding: 'utf8' });
  g('init', '-q'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
  const root = path.join(parent, 'projet');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(parent, 'hors.txt'), 'x');
  fs.writeFileSync(path.join(root, 'résumé.md'), 'a');
  g('add', '-A'); g('commit', '-qm', 'init');
  fs.writeFileSync(path.join(parent, 'hors.txt'), 'y');
  fs.writeFileSync(path.join(root, 'résumé.md'), 'b');
  fs.writeFileSync(path.join(root, 'mon fichier.js'), 'z');
  return { parent, root, g, guard: makeGuard(root) };
}

test('git_status : limité au projet, chemins relatifs, accents et espaces lisibles', async () => {
  const { parent, root, guard } = setup();
  const r = await gitStatus({}, guard, root);
  assert.ok(r.ok, r.error);
  assert.deepEqual(r.files.map(f => f.path).sort(), ['mon fichier.js', 'résumé.md']);
  const d = await gitDiff({}, guard, root);
  assert.match(d.diff, /a\/résumé\.md/);
  assert.doesNotMatch(d.diff, /hors\.txt/);
  fs.rmSync(parent, { recursive: true, force: true });
});

test('git_commit sans chemins ne commite que le projet', async () => {
  const { parent, root, g, guard } = setup();
  fs.mkdirSync(path.join(root, '.harness'));
  fs.writeFileSync(path.join(root, '.harness', 'depgraph.json'), '{}');
  const r = await gitCommit({ message: 'm' }, guard, root, { enableGitWrite: true });
  assert.ok(r.ok, r.error);
  const files = g('-c', 'core.quotepath=false', 'show', '--name-only', '--format=', 'HEAD').trim().split('\n').sort();
  assert.deepEqual(files, ['projet/mon fichier.js', 'projet/résumé.md']);
  const left = g('status', '--porcelain');
  assert.match(left, /hors\.txt/);
  assert.match(left, /\.harness/, "l'état interne de l'agent n'est pas commité");
  assert.equal((await gitCommit({ message: 'm2' }, guard, root, { enableGitWrite: true })).error, 'RIEN_A_COMMITER');
  fs.rmSync(parent, { recursive: true, force: true });
});

test('git_create_branch : refuse un nom lu comme option, rend la raison de git', async () => {
  const { parent, root, guard } = setup();
  assert.equal((await gitCreateBranch({ name: '-x' }, guard, root, { enableGitWrite: true })).error, 'BRANCH_NAME_INVALIDE');
  assert.ok((await gitCreateBranch({ name: 'feat/x' }, guard, root, { enableGitWrite: true })).ok);
  const dup = await gitCreateBranch({ name: 'feat/x' }, guard, root, { enableGitWrite: true });
  assert.match(dup.error, /already exists/);
  fs.rmSync(parent, { recursive: true, force: true });
});
