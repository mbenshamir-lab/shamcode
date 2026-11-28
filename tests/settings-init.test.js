'use strict';

// La fenêtre Paramètres doit s'initialiser entièrement sans token d'API enregistré :
// une constante lue avant sa déclaration arrêtait l'initialisation (onglets, choix du
// moteur et bouton Enregistrer jamais branchés).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs   = require('fs');
const path = require('path');
const vm   = require('vm');

const SRC = fs.readFileSync(path.join(__dirname, '../src/renderer-settings/settings.js'), 'utf8');

/** Élément factice : toute propriété existe, tout appel réussit, aucune liste n'a d'élément. */
function stub() {
  const store = {};
  const fn = function () { return stub(); };
  return new Proxy(fn, {
    get(_t, key) {
      if (key in store) return store[key];
      if (key === 'then') return undefined;
      if (key === Symbol.iterator) return function* () {};
      if (key === Symbol.toPrimitive) return () => '';
      if (key === 'length') return 0;
      if (key === 'querySelectorAll') return () => [];
      return stub();
    },
    set(_t, key, value) { store[key] = value; return true; },
    apply() { return stub(); },
  });
}

describe('fenêtre Paramètres — initialisation', () => {
  it('va au bout sans token d\'API et branche le choix du moteur', async () => {
    const listeners = {};
    const engine = stub();
    let engineListeners = 0;
    engine.addEventListener = (type) => { if (type === 'change') engineListeners++; };
    const document = stub();
    document.getElementById = (id) => (id === 'sm-engine' ? engine : stub());
    document.querySelectorAll = () => [];
    document.addEventListener = () => {};
    const window = {
      addEventListener: (type, cb) => { listeners[type] = cb; },
      settingsApi: new Proxy({}, { get: (_t, k) => async () => (k === 'getConfig' ? {} : { ok: true }) }),
    };
    const ctx = vm.createContext({ window, document, console, setTimeout, clearTimeout, Promise, Event: class {} });
    vm.runInContext(SRC, ctx, { filename: 'settings.js' });
    await listeners.DOMContentLoaded();
    assert.equal(engineListeners, 1, 'le changement de moteur doit être écouté');
  });
});
