'use strict';

// Bandeau du plan replié + objectif global ; images générées affichées dans le fil.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const html = fs.readFileSync(path.join(__dirname, '../src/renderer-visible/index.html'), 'utf8');
const app  = fs.readFileSync(path.join(__dirname, '../src/renderer-visible/app.js'), 'utf8');

test('bandeau du plan : replié par défaut, objectif global au-dessus', () => {
  assert.match(html, /<div class="ap-goal">[\s\S]*?ap-goal-text/);
  assert.match(html, /<ol class="ap-steps hidden"><\/ol>/, 'étapes repliées au chargement');
  assert.match(html, /class="ap-head" role="button"[^>]*aria-expanded="false"/);
  const show = app.slice(app.indexOf('function _planPinShow'), app.indexOf('function _planPinSync'));
  assert.ok(show.includes('_planPinSetExpanded(false)'), 'chaque nouveau plan démarre replié');
  assert.ok(show.includes('_planPinGoalSync()'));
  // L'objectif du moteur d'objectifs est prioritaire sur celui du plan
  assert.match(app, /_apGoalObjective \|\| _activePlan\?\.objective/);
});

test('images : une écriture ou une commande qui produit une image s\'affiche dans le fil', () => {
  const fn = app.slice(app.indexOf('function _maybeAppendToolMedia'), app.indexOf('function _sparkline'));
  assert.match(app, /_MEDIA_WRITE_TOOLS = new Set\(\['write_file', 'move_file'\]\)/);
  assert.match(app, /_MEDIA_SHELL_TOOLS = new Set\(\['run_shell'\]\)/);
  assert.ok(fn.includes('event.result.stdout'), 'sortie de commande inspectée');
  assert.ok(fn.includes('_lastToolArgs?.path'), 'chemin écrit repris des arguments');
  assert.match(app, /querySelector\('img'\)\?\.addEventListener\('error', \(\) => el\.remove\(\)\)/);
});

test('generate_image crée le sous-dossier de sortie (assets/logo.png)', async () => {
  const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ data: [{ b64_json: PNG }] })); });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-img-'));
  try {
    const { generateImage } = require('../src/harness/tools/image');
    const { makeGuard } = require('../src/harness/safety/path-guard');
    const config = { customProviders: [{ name: 'local', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'test' }] };
    const r = await generateImage({ prompt: 'logo', output: 'assets/logo.png' }, makeGuard(root), root, config);
    assert.ok(r.ok, r.error);
    assert.ok(fs.existsSync(path.join(root, 'assets', 'logo.png')));
  } finally {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
