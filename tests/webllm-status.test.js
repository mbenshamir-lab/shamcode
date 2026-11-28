'use strict';

// L'en-tête traduit la progression brute (anglaise) de WebLLM.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '../src/renderer-visible/app.js'), 'utf8');
const match = src.match(/function _webllmStepLabel\(text\) \{([\s\S]*?)\n  \}/);
assert.ok(match, '_webllmStepLabel introuvable dans app.js');
// eslint-disable-next-line no-new-func
const _webllmStepLabel = new Function('text', match[1]);

describe('_webllmStepLabel', () => {
  it('traduit les étapes connues de WebLLM', () => {
    assert.equal(_webllmStepLabel('Start to fetch params'), 'Téléchargement du modèle…');
    assert.equal(_webllmStepLabel('Fetching param cache[5/62]: 10MB fetched. 2% completed'), 'Téléchargement du modèle…');
    assert.equal(_webllmStepLabel('Loading model from cache[3/62]'), 'Chargement du modèle…');
  });

  it('texte inconnu ou absent : libellé générique en français', () => {
    assert.equal(_webllmStepLabel(''), 'Préparation du modèle…');
    assert.equal(_webllmStepLabel(undefined), 'Préparation du modèle…');
  });
});
