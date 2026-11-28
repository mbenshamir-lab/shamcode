'use strict';

// Design Studio : l'export nomme la palette par sa teinte (--blue-500), pas par son hexa.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '../src/renderer-design/design.js'), 'utf8');
const pure = src.slice(0, src.indexOf('// ── État global'));
const fn = src.match(/function _paletteName\(hex\) \{[\s\S]*?\n\}/);
assert.ok(fn, '_paletteName introuvable dans design.js');
const ctx = vm.createContext({});
vm.runInContext(`${pure}\n${fn[0]}\nthis.api = { _paletteName };`, ctx);
const { _paletteName } = ctx.api;

test('teintes courantes', () => {
  assert.equal(_paletteName('#3B82F6'), 'blue');
  assert.equal(_paletteName('#EF4444'), 'red');
  assert.equal(_paletteName('#22C55E'), 'green');
  assert.equal(_paletteName('#F97316'), 'orange');
  assert.equal(_paletteName('#8B5CF6'), 'violet');
  assert.equal(_paletteName('#EC4899'), 'pink');
});

test('couleur peu saturée → gray, hexa invalide → color', () => {
  assert.equal(_paletteName('#6B7280'), 'gray');
  assert.equal(_paletteName('#777777'), 'gray');
  assert.equal(_paletteName('zz'), 'color');
});
