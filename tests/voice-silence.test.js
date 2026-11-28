'use strict';

// Dictée : un silence ne part pas à Whisper (qui inventerait une phrase en boucle), et un
// enregistrement illisible donne un message compréhensible.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const voiceSrc = fs.readFileSync(path.join(__dirname, '../src/renderer-voice/voice.js'), 'utf8');
const silent = voiceSrc.match(/const SILENCE_RMS = [\d.]+;\nfunction _isSilent\(pcm\) \{[\s\S]*?\n\}/);
assert.ok(silent, '_isSilent introuvable');
const appSrc = fs.readFileSync(path.join(__dirname, '../src/renderer-visible/app.js'), 'utf8');
const msg = appSrc.match(/function _voiceErrorMessage\(res\) \{[\s\S]*?\n  \}/);
assert.ok(msg, '_voiceErrorMessage introuvable');

const ctx = vm.createContext({});
vm.runInContext(`${silent[0]}\n${msg[0]}\nthis.api = { _isSilent, _voiceErrorMessage };`, ctx);
const { _isSilent, _voiceErrorMessage } = ctx.api;

function signal(seconds, amp, freq = 220) {
  const pcm = new Float32Array(16000 * seconds);
  for (let i = 0; i < pcm.length; i++) pcm[i] = amp * Math.sin(2 * Math.PI * freq * i / 16000);
  return pcm;
}

test('silence et bruit de fond faible → silencieux', () => {
  assert.equal(_isSilent(new Float32Array(48000)), true);
  const noise = new Float32Array(48000).map(() => (Math.random() - 0.5) * 0.004);
  assert.equal(_isSilent(noise), true);
});

test('une voix, même brève au milieu du silence → non silencieux', () => {
  assert.equal(_isSilent(signal(1, 0.1)), false);
  const pcm = new Float32Array(48000);
  pcm.set(signal(0.2, 0.05), 20000);
  assert.equal(_isSilent(pcm), false);
});

test('enregistrement vide ou illisible → message en français, sans erreur technique', () => {
  const decode = _voiceErrorMessage({ error: 'TRANSCRIPTION_ECHEC', detail: "Failed to execute 'decodeAudioData' on 'BaseAudioContext': Unable to decode audio data" });
  assert.match(decode, /trop court ou illisible/);
  assert.doesNotMatch(decode, /decodeAudioData/);
  assert.match(_voiceErrorMessage({ error: 'AUDIO_VIDE' }), /trop court/);
  assert.match(_voiceErrorMessage({ error: 'AUCUNE_PAROLE' }), /Aucune parole/);
});
