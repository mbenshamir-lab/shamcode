'use strict';

// Un connecteur stdio cassé doit échouer tout de suite, avec sa cause : avant, chaque
// tâche attendait le délai de 15 s de la poignée de main.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { McpClient } = require('../src/harness/mcp/client');

async function timeConnect(connector) {
  const client = new McpClient(connector);
  const start = Date.now();
  try {
    await client.connect();
    return { ok: true, ms: Date.now() - start };
  } catch (e) {
    return { ok: false, ms: Date.now() - start, error: e.message };
  } finally {
    client.dispose();
  }
}

test('commande introuvable : échec immédiat', async () => {
  const r = await timeConnect({ type: 'stdio', url: 'commande-mcp-inexistante' });
  assert.equal(r.ok, false);
  assert.ok(r.ms < 5000, `échec en ${r.ms} ms`);
  assert.match(r.error, /ENOENT/);
});

test('serveur qui s\'arrête au démarrage : échec immédiat avec la ligne d\'erreur', async () => {
  const r = await timeConnect({ type: 'stdio', url: process.execPath, args: ['-e', 'console.error("Error: config absente"); process.exit(2)'] });
  assert.equal(r.ok, false);
  assert.ok(r.ms < 5000, `échec en ${r.ms} ms`);
  assert.match(r.error, /code 2.*Error: config absente/);
});

test('exécutable dont le chemin contient des espaces, nu ou entre guillemets', async () => {
  const exe = 'C:\\Program Files\\nodejs\\node.exe';
  if (!require('fs').existsSync(exe)) return;
  const script = ['-e', 'console.error("Error: lancé"); process.exit(3)'];
  assert.match((await timeConnect({ type: 'stdio', url: exe, args: script })).error, /code 3/);
  assert.match((await timeConnect({ type: 'stdio', url: `"${exe}"`, args: script })).error, /code 3/);
});
