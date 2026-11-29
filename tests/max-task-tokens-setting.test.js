'use strict';

// Plafond de tokens par tâche réglable dans Paramètres → Agent (0 = sans limite par défaut).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '../src/renderer-settings/settings.html'), 'utf8');
const js   = fs.readFileSync(path.join(__dirname, '../src/renderer-settings/settings.js'), 'utf8');

test('le champ existe, en nombre ≥ 0, avec l\'aide « 0 = sans limite »', () => {
  assert.match(html, /<input type="number" id="sm-max-task-tokens"[^>]*min="0"/);
  assert.match(html, /0 = sans limite/);
});

test('valeur par défaut : 0 (sans limite)', () => {
  const { DEFAULTS } = require('../src/main/config');
  assert.equal(DEFAULTS.maxTaskTokens, 0);
});

test('chargé depuis la config et enregistré en entier ≥ 0', () => {
  assert.match(js, /getElementById\('sm-max-task-tokens'\)\.value = cfg\?\.maxTaskTokens \?\? 0/);
  assert.match(js, /Math\.max\(0, parseInt\(e\.target\.value, 10\) \|\| 0\)/);
  assert.match(js, /_autoSave\(\{ maxTaskTokens: n \}\)/);
});
