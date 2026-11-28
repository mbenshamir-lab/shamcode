const { execFileSync } = require('child_process');
const fs   = require('fs');
const path = require('path');

const GIT_TIMEOUT = 5000; // 5s max par commande git

/**
 * Vérifie qu'un dossier .git existe dans le projectRoot ou un parent.
 */
function _hasGit(projectRoot) {
  let dir = projectRoot;
  for (let i = 0; i < 4; i++) {
    if (fs.existsSync(path.join(dir, '.git'))) return true;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return false;
}

// Arguments passés en tableau, sans shell : un chemin ou un message ne peut ni exécuter de
// commande, ni être découpé par cmd.exe (qui ignore les guillemets simples).
// trimEnd seulement : l'espace de tête de `status --porcelain` fait partie du format.
// core.quotepath=false : sinon « résumé.md » sort en "r\303\251sum\303\251.md", illisible
// pour le modèle et inutilisable comme chemin.
function _run(args, cwd) {
  return execFileSync('git', ['-c', 'core.quotepath=false', ...args], { cwd, timeout: GIT_TIMEOUT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd();
}

// « Command failed: git commit -m … » ne dit pas pourquoi : la raison est dans la sortie de git
function _gitError(e) {
  const detail = String(e.stderr || '').trim() || String(e.stdout || '').trim();
  return (detail || e.message).slice(0, 200);
}

// Un nom qui commence par « - » serait lu par git comme une option
const REF_NAME = /^(?!-)[\w\-./]+$/;

/**
 * git_status — retourne les fichiers modifiés/ajoutés/supprimés.
 * Lecture seule. Jamais de modification du repo.
 */
async function gitStatus(args, guard, projectRoot) {
  if (!_hasGit(projectRoot)) return { ok: false, error: 'GIT_NOT_FOUND' };
  try {
    // Le projet peut être un sous-dossier du dépôt : limiter au projet (« -- . ») et donner
    // des chemins relatifs au projet, ceux que read_file attend
    const prefix = _run(['rev-parse', '--show-prefix'], projectRoot);
    // -z : chemins bruts, sans guillemets (« mon fichier.js » sortait entre guillemets)
    const parts = _run(['status', '--porcelain', '-z', '--', '.'], projectRoot).split('\0');
    const rel = p => (p.startsWith(prefix) ? p.slice(prefix.length) : p);
    const files = [];
    for (let i = 0; i < parts.length; i++) {
      if (!parts[i]) continue;
      const status = parts[i].slice(0, 2);
      let file = rel(parts[i].slice(3));
      // Renommage : l'ancien chemin suit dans l'entrée suivante
      if (status.includes('R') || status.includes('C')) file = `${rel(parts[++i] || '')} -> ${file}`;
      files.push({ status: status.trim(), path: file });
    }
    const branch = _run(['branch', '--show-current'], projectRoot);
    return { ok: true, branch, files };
  } catch (e) {
    return { ok: false, error: _gitError(e) };
  }
}

/**
 * git_diff — diff d'un fichier ou du repo entier.
 * Lecture seule. Limité à 4000 caractères.
 */
async function gitDiff(args, guard, projectRoot) {
  if (!_hasGit(projectRoot)) return { ok: false, error: 'GIT_NOT_FOUND' };
  try {
    // path-guard si un fichier est spécifié
    if (args.path) {
      try { guard(args.path); } catch (e) { return { ok: false, error: e.message }; }
    }
    // --relative : limité au projet, chemins relatifs au projet
    const raw = _run(['diff', '--relative', '--', ...(args.path ? [args.path] : [])], projectRoot);
    const diff = raw.slice(0, 4000);
    return { ok: true, diff, truncated: raw.length > 4000 };
  } catch (e) {
    return { ok: false, error: _gitError(e) };
  }
}

/**
 * git_create_branch — crée et bascule sur une nouvelle branche.
 * Requiert enableGitWrite dans la config.
 *
 * @param {{ name: string, from?: string }} args
 * @param {Function} guard
 * @param {string} projectRoot
 * @param {object} config
 */
async function gitCreateBranch({ name, from }, guard, projectRoot, config = {}) {
  if (!config.enableGitWrite) return { ok: false, error: 'GIT_WRITE_DÉSACTIVÉ — activez enableGitWrite dans les paramètres' };
  if (!name || typeof name !== 'string') return { ok: false, error: 'BRANCH_NAME_MANQUANT' };
  // Valider le nom : pas d'espaces, pas de caractères dangereux
  if (!REF_NAME.test(name)) return { ok: false, error: 'BRANCH_NAME_INVALIDE' };
  if (!_hasGit(projectRoot)) return { ok: false, error: 'GIT_NOT_FOUND' };
  try {
    const base = (from && REF_NAME.test(from)) ? from : '';
    _run(['checkout', '-b', name, ...(base ? [base] : [])], projectRoot);
    return { ok: true, branch: name };
  } catch (e) {
    return { ok: false, error: _gitError(e) };
  }
}

/**
 * git_commit — stage les fichiers listés (ou tout le projet) et crée un commit.
 * Requiert enableGitWrite dans la config.
 *
 * @param {{ message: string, paths?: string[] }} args
 * @param {Function} guard
 * @param {string} projectRoot
 * @param {object} config
 */
async function gitCommit({ message, paths }, guard, projectRoot, config = {}) {
  if (!config.enableGitWrite) return { ok: false, error: 'GIT_WRITE_DÉSACTIVÉ — activez enableGitWrite dans les paramètres' };
  if (!message || typeof message !== 'string') return { ok: false, error: 'COMMIT_MESSAGE_MANQUANT' };
  if (message.length > 500) return { ok: false, error: 'COMMIT_MESSAGE_TROP_LONG' };
  if (!_hasGit(projectRoot)) return { ok: false, error: 'GIT_NOT_FOUND' };
  try {
    // Sans chemins : le projet seul (« . »). « add -A » sans chemin et « commit » sans chemin
    // emportaient aussi les fichiers du dépôt parent quand le projet en est un sous-dossier.
    // .harness/ (objectifs, graphe de dépendances) est l'état interne de l'agent, pas du code
    const all = !(paths && Array.isArray(paths) && paths.length > 0);
    const scope = all ? ['.'] : paths;
    // Valider chaque chemin via guard avant de le passer à git
    for (const p of scope) {
      try { guard(p); } catch (e) { return { ok: false, error: `CHEMIN_HORS_PROJET: ${p}` }; }
    }
    // Sans ce test, git répond par l'état complet du dépôt, illisible comme erreur
    const spec = all ? [...scope, ':(exclude).harness'] : scope;
    if (!_run(['status', '--porcelain', '--', ...spec], projectRoot)) return { ok: false, error: 'RIEN_A_COMMITER' };
    _run(['add', '-A', '--', ...spec], projectRoot);
    _run(['commit', '-m', message, '--', ...spec], projectRoot);
    const hash = _run(['rev-parse', '--short', 'HEAD'], projectRoot);
    return { ok: true, hash };
  } catch (e) {
    return { ok: false, error: _gitError(e) };
  }
}

module.exports = { gitStatus, gitDiff, gitCreateBranch, gitCommit };
