'use strict';

// Design Studio : les suggestions de contraste gardent la teinte du texte choisi.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

// Fonctions pures du début de design.js (avant l'état global et le DOM)
const src = fs.readFileSync(path.join(__dirname, '../src/renderer-design/design.js'), 'utf8');
const pure = src.slice(0, src.indexOf('// ── État global'));
const ctx = vm.createContext({});
vm.runInContext(`${pure}\nthis.api = { findCompliantFgColors, hexToRgb, rgbToHsl, contrastRatio };`, ctx);
const { findCompliantFgColors, hexToRgb, rgbToHsl, contrastRatio } = ctx.api;

describe('findCompliantFgColors', () => {
  it('un texte rouge reçoit des rouges conformes, pas des gris', () => {
    const out = findCompliantFgColors('#ff5555', '#ffffff', 4.5);
    assert.ok(out.length > 0);
    for (const { hex, ratio } of out) {
      assert.ok(ratio >= 4.5, `${hex} ${ratio}`);
      const { h, s } = rgbToHsl(hexToRgb(hex));
      assert.ok(s > 50 && (h <= 10 || h >= 350), `${hex} n'est plus rouge (h=${h}, s=${s})`);
    }
  });

  it('la première suggestion est la plus proche du gris choisi', () => {
    const [first] = findCompliantFgColors('#777777', '#ffffff', 4.5);
    assert.ok(contrastRatio(hexToRgb(first.hex), hexToRgb('#ffffff')) >= 4.5);
    assert.ok(['#757575', '#737373', '#707070'].includes(first.hex), first.hex);
  });

  it('couleur invalide : aucune suggestion', () => {
    assert.deepEqual([...findCompliantFgColors('zz', '#ffffff')], []);
  });
});
