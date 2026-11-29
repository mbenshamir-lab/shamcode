'use strict';

// L'agent se reconnaît, produit lui-même les médias, et le chat les affiche.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const { buildSystemPrompt } = require('../src/harness/prompts/system');
const { selectToolsForTask } = require('../src/harness/tools/families');
const { generateImage } = require('../src/harness/tools/image');
require('../src/renderer-visible/media.js');
const Media = globalThis.ShamMedia;

const MEDIA_TOOLS = ['read_file', 'generate_image', 'generate_video', 'finish'];

test('prompt — l\'agent sait qu\'il est ShamCode, quel que soit le profil', () => {
  for (const profile of ['standard', 'minimal']) {
    const prompt = buildSystemPrompt(['read_file'], '', { profile });
    assert.match(prompt, /Tu es ShamCode \(« Sham Code »\)/);
    assert.match(prompt, /ne le cherche pas dans le projet/);
  }
});

test('prompt — consigne média seulement si les outils sont exposés', () => {
  const withMedia = buildSystemPrompt(['generate_video       — args: { "prompt": "..." }'], '');
  assert.match(withMedia, /MÉDIAS : .*appelle toi-même generate_video /);
  assert.ok(!withMedia.includes('toi-même generate_image'));
  assert.ok(!buildSystemPrompt(['read_file'], '').includes('MÉDIAS :'));
});

test('familles — une demande de génération charge les outils média', () => {
  for (const task of [
    'génère une image de lion', 'crée un logo', 'fais-moi une illustration',
    'dessine un chat', 'crée des vidéos', 'generate a photo of a bear',
  ]) {
    assert.ok(selectToolsForTask(MEDIA_TOOLS, task).includes('generate_image'), task);
  }
  assert.ok(!selectToolsForTask(MEDIA_TOOLS, 'corrige le chargement des images').includes('generate_image'));
});

test('génération — le modèle d\'image du fournisseur remplace son modèle de chat', async () => {
  let sent;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      sent = JSON.parse(body);
      res.end(JSON.stringify({ data: [{ b64_json: Buffer.from('png').toString('base64') }] }));
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sham-media-'));
  try {
    const config = {
      backupBeforeWrite: false,
      customProviders: [{
        name: 'P', apiKey: 'k', baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
        model: 'chat-flash', availableModels: ['chat-flash', 'x-image-1', 'x-image-2'],
      }],
    };
    const res = await generateImage({ prompt: 'a', output: 'a.png' }, null, root, config);
    assert.equal(res.ok, true);
    assert.equal(sent.model, 'x-image-2');
  } finally {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('sélecteur — les modèles d\'image et de vidéo ne sont pas proposés au chat', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/renderer-visible/app.js'), 'utf8');
  const body = src.match(/function _chatModels\(models\) \{([\s\S]*?)\n {2}\}/)[1];
  const mod = new module.constructor();
  mod._compile(`module.exports = (models) => {${body}};`, 'chat-models.js');
  assert.deepEqual(
    mod.exports(['agnes-2.5-flash', 'agnes-image-2.5-flash', 'agnes-video-2.5', 'dall-e-3', 'qwen4-max']),
    ['agnes-2.5-flash', 'qwen4-max'],
  );
});

test('médias — un chemin absolu du projet devient relatif', () => {
  const root = "C:\\Users\\W\\SAAS_SCHAM'DEV\\projet";
  assert.equal(Media.relativize(`Voir ${root}\\renders\\final.mp4.`, root), 'Voir renders\\final.mp4.');
  assert.equal(Media.relativize("C:/Users/W/SAAS_SCHAM'DEV/projet/a.png", root), 'a.png');
  // Hors média ou hors projet : texte intact
  assert.equal(Media.relativize(`${root}\\src\\a.js`, root), `${root}\\src\\a.js`);
  assert.equal(Media.relativize('D:\\autre\\a.png', root), 'D:\\autre\\a.png');
});

test('médias — la syntaxe Markdown ne casse pas le HTML du lecteur', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/renderer-visible/app.js'), 'utf8');
  const block = src.slice(src.indexOf('const _FILE_EXT'), src.indexOf('// Rendu Markdown léger'));
  const mod = new module.constructor();
  mod._compile(`
    const window = { ShamMedia: globalThis.ShamMedia };
    const currentConfig = { projectRoot: 'C:/p' };
    function _escHtml(s) { return String(s); }
    function _escAttr(s) { return String(s); }
    ${block}
    module.exports = _linkifyText;`, 'linkify-media.js');
  const linkify = mod.exports;

  for (const text of ['![logo](assets/logo.png)', '[Voir](assets/logo.png)']) {
    const out = linkify(text);
    assert.ok(out.includes('<img src="file:///C:/p/assets/logo.png"'), out);
    assert.ok(!out.includes('file-link'), out);
    assert.ok(!out.includes(']('), out);
  }
});
