// RAG activé : ce module utilise le RAG (store + indexer + buildContext) pour enrichir le prompt système avec le contexte projet pertinent avant génération.
/**
 * Boucle principale de l'agent.
 * N'importe JAMAIS electron — llmGenerate est injecté en paramètre.
 *
 * @param {object} opts
 * @param {string}   opts.task          - Tâche décrite par l'utilisateur
 * @param {Function} opts.llmGenerate   - async (messages, options) => string
 * @param {string}   opts.projectRoot   - Chemin absolu du dossier projet
 * @param {object}   [opts.config]      - Config utilisateur (maxSteps, temperature...)
 * @param {Function} [opts.onEvent]     - Callback(event) pour streamer la trace à l'UI
 * @returns {Promise<{ok, summary?, trace, error?}>}
 */

const { extractToolCall }       = require('./parser');
const { dispatch }              = require('./tools/index');
const { selectToolsForTask, describeFamilies } = require('./tools/families');
const { McpRegistry }           = require('./mcp/registry');
const { makeGuard }             = require('./safety/path-guard');
const { buildSystemPrompt }     = require('./prompts/system');
const { resolveModelPolicy }    = require('./prompts/model-policy');
const { resolvePersona }        = require('./prompts/personas');
const { detectLanguage, getLangRules } = require('./prompts/by-language');
const { buildContext }          = require('./context/builder');
const { createStore }       = require('./rag/store');
const { indexProject, ragStoreId } = require('./rag/indexer');
const { createSession, updateSession, applyRetention } = require('./memory/sessions');
const { createScratchpad }  = require('./memory/scratchpad');
const {
  MAX_STEPS, MAX_CONTEXT_CHARS, DEFAULT_TEMPERATURE, MAX_RETRIES_PER_STEP, TOOLS,
  SESSIONS_RETENTION, TDD_PHASES,
  MAX_RESULT_CHARS = 6000, WINDOW_KEEP_PAIRS = 10, WINDOW_THRESHOLD = 26, MAX_TASK_TOKENS = 500000,
} = require('../shared/constants');
const { resolveResultLimit } = require('./context/budget');
const { disposeBrowser }    = require('./tools/browser');
const { _detectRunner, _keepEnds } = require('./tools/test-runner');
const { disposeLsp }        = require('./tools/lsp');
const { formatGrepMatches } = require('./tools/grep');
const { recordFeedback, loadFeedback } = require('./feedback/store');
const { buildFeedbackSummary }         = require('./feedback/advisor');
const { loadActiveGoal, saveGoal, archiveActiveGoal } = require('./goals/store');
const { goalSummary }                   = require('./goals/model');
const { evaluateGoalCompletion, shouldWarnBudget } = require('./goals/policy');
const logger = require('./logger');
const crypto = require('crypto');
const fs     = require('fs');
const path   = require('path');

// Noms acceptés pour le fichier guide du projet — AGENTS.md en priorité, Sham.md en fallback (projets existants)
const AGENTS_CANDIDATES = ['AGENTS.md', 'agents.md', 'Sham.md', 'SHAM.md', 'sham.md'];
// Fichiers de consignes déjà écrits par d'autres outils : lus après AGENTS.md, plus court,
// pour qu'un projet existant (CLAUDE.md, .cursorrules…) ne perde pas ses conventions.
const CONVENTION_CANDIDATES = ['CLAUDE.md', 'claude.md', '.cursorrules', '.cursor/rules', '.github/copilot-instructions.md', 'CONTRIBUTING.md'];
const AGENTS_MAX_CHARS  = 4000; // ~1000 tokens — garde la lecture courte
const CONVENTION_MAX_CHARS = 2000;

/** Coupe un texte sur une frontière de ligne (jamais en pleine phrase). */
function _cutAtLine(text, max) {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const lastNewline = cut.lastIndexOf('\n');
  return lastNewline > max * 0.6 ? cut.slice(0, lastNewline) : cut;
}

// Détection du runner de tests, mémorisée : sert à ne pas réclamer run_tests
// sur un projet qui n'a aucune suite de tests.
const _runnerCache = new Map();
function _projectHasTests(projectRoot) {
  if (_runnerCache.has(projectRoot)) return _runnerCache.get(projectRoot);
  let has = false;
  try { has = !!_detectRunner(projectRoot); } catch { has = false; }
  _runnerCache.set(projectRoot, has);
  return has;
}

/** Lit le guide du projet : AGENTS.md/Sham.md, sinon un fichier de consignes existant. Retourne '' si absent. */
function _readAgentsFile(projectRoot, agentsMaxChars = AGENTS_MAX_CHARS) {
  const groups = [
    [AGENTS_CANDIDATES, agentsMaxChars],
    [CONVENTION_CANDIDATES, CONVENTION_MAX_CHARS],
  ];
  for (const [names, maxChars] of groups) {
    for (const name of names) {
      try {
        const p = path.join(projectRoot, name);
        if (fs.existsSync(p)) {
          return _cutAtLine(fs.readFileSync(p, 'utf8'), maxChars);
        }
      } catch { /* ignoré */ }
    }
  }
  return '';
}

// Limites de consommation de contexte : définies dans shared/constants.js

/**
 * Construit le contenu du premier message utilisateur.
 * Si des images sont présentes (Gemini Vision / Claude Vision), retourne un tableau
 * de blocs multimodaux. Sinon retourne la tâche sous forme de chaîne simple.
 *
 * @param {string} task
 * @param {{ name: string, base64: string, mimeType: string }[] | undefined} images
 * @returns {string | Array}
 */
function _buildTaskContent(task, images) {
  if (!images || images.length === 0) return task;
  return [
    { type: 'text', text: task },
    ...images.map(img => ({ type: 'image', base64: img.base64, mimeType: img.mimeType, name: img.name })),
  ];
}

/** Tronque un résultat d'outil trop long pour ne pas saturer le contexte. */
function _truncateResult(result, limit = MAX_RESULT_CHARS) {
  const s = typeof result === 'string' ? result : JSON.stringify(result);
  if (s.length <= limit) return result;
  const kept = s.slice(0, limit);
  const omitted = s.length - limit;
  return kept + `\n[… tronqué — ${omitted} caractères omis]`;
}

// Une répétition à l'identique (même appel, même résultat) n'apprend rien au modèle : il
// est averti, puis arrêté. L'arrêt laisse de la marge, un modèle peut se corriger après l'avis.
const LOOP_WARN_AT = 3;
const LOOP_STOP_AT = 5;
// Répéter à l'identique n'est qu'une forme de stagnation : des échecs aux arguments variables,
// un cycle A/B ou des recherches sans effet n'avancent pas non plus. On compte donc les étapes
// consécutives sans progrès (écriture réussie, test vert, fichier ou résultat jamais vu).
const STAGNATION_WARN_AT = 5;
const STAGNATION_STOP_AT = 10;
// Réponses inutilisables (illisibles, sans outil, hors périmètre) : comptées sur une fenêtre,
// car elles alternent avec des réponses correctes sans forcément s'enchaîner (ADR-043).
const UNUSABLE_WINDOW = 20;
const UNUSABLE_WARN_AT = 6;
const UNUSABLE_STOP_AT = 10;
const UNUSABLE_STOP_AT_LOCAL = 14; // un modèle local se trompe de format plus souvent
// Même échec de test ou de commande malgré les modifications (ADR-043)
const SAME_FAILURE_WARN_AT = 3;
const SAME_FAILURE_STOP_AT = 6;
const REPEATABLE_TOOLS = new Set([TOOLS.RUN_TESTS, TOOLS.RUN_SHELL]);
// Consultations d'affilée : chacune coûte une génération, le harness les espace (ADR-043)
const POLL_DELAY_FROM = 3;
const POLL_DELAYS_MS = [2000, 4000, 8000, 16000, 30000];
const POLL_WARN_AT = 8;
const POLL_STOP_AT = 15;
// Attendre qu'un serveur démarre répète légitimement le même appel
const STAGNATION_NEUTRAL = new Set([TOOLS.PLAN, TOOLS.GOAL, TOOLS.ASK_USER, TOOLS.SCRATCHPAD_TOOL]);
const POLLING_TOOLS = new Set([TOOLS.GET_OUTPUT, TOOLS.CHECK_SERVICE, TOOLS.BROWSER_WAIT, TOOLS.LIST_PROCESSES, TOOLS.READ_MESSAGES]);

/** Pause interrompue par le Stop de l'utilisateur. */
function _pause(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(); return; }
    const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/** Retire d'une sortie ce qui change d'une exécution à l'autre pour une même panne. */
function _failureText(text) {
  return String(text || '')
    .replace(/duration_ms:?\s*[\d.]+/g, 'duration_ms')
    .replace(/\d+(\.\d+)?\s?(ms|s|sec|seconds|secondes)\b/g, '<durée>')
    .replace(/\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2})?(\.\d+)?Z?)?/g, '<date>')
    .replace(/\b\d{1,2}:\d{2}:\d{2}(\.\d+)?\b/g, '<heure>');
}

/**
 * Message d'échec d'un outil. Le code d'erreur seul ne dit pas quoi corriger : la sortie
 * des tests, le hint de replace_code ou le détail des sous-agents doivent atteindre le modèle.
 */
function _failureMessage(result, limit = MAX_RESULT_CHARS) {
  const { ok: _ok, error, hint, stdout, ...rest } = result;
  const details = [
    hint,
    stdout && `Sortie :\n${stdout}`,
    Object.keys(rest).length > 0 && JSON.stringify(rest),
  ].filter(Boolean).join('\n\n');
  const message = `Erreur outil : ${error}`;
  return details ? `${message}\n\n${_keepEnds(details, limit)}` : message;
}

/**
 * Fenêtre glissante : conserve [system, user(task)] + les WINDOW_KEEP_PAIRS dernières
 * paires. Le message d'omission porte l'état de la tâche reconstruit depuis la trace :
 * sans lui, la compaction faisait perdre le plan et la liste des fichiers déjà traités,
 * et le modèle relisait tout.
 *
 * @param {Array}  messages
 * @param {string} [stateBlock] texte court rappelant ce qui a été lu / modifié / échoué
 * @param {object} [opts] { keepPairs, threshold } — surcharge via config
 */
function _windowMessages(messages, stateBlock = '', opts = {}) {
  const keepPairs = opts.keepPairs ?? WINDOW_KEEP_PAIRS;
  const threshold = opts.threshold ?? WINDOW_THRESHOLD;
  if (messages.length <= threshold) return messages;
  const head   = messages.slice(0, 2);                 // system + user initial
  const tail   = messages.slice(-(keepPairs * 2));     // N dernières paires
  const omitted = messages.length - 2 - (keepPairs * 2);
  const note = {
    role: 'user',
    content: `[Note système : ${omitted} message(s) anciens omis pour économiser le contexte. Utilise l'état ci-dessous plutôt que de tout relire.]${stateBlock ? `\n\n${stateBlock}` : ''}`,
  };
  return [...head, note, ...tail];
}

async function runAgent({ task, llmGenerate, projectRoot, config = {}, onEvent = () => {}, signal = null }) {
  const maxSteps = config.maxSteps ?? MAX_STEPS;
  // Politique selon le moteur : le cloud garde le prompt complet, un modèle local
  // reçoit un prompt/contexte/historique plus courts (ADR-033).
  const modelPolicy = resolveModelPolicy({
    engine:   config.model?.primary,
    model:    config.model?.engines?.[config.model?.primary]?.model,
    explicit: config.promptProfile,
  });
  // Surcharges de consommation de contexte (cf. docs/DECISIONS.md) — undefined retombe
  // sur la politique du moteur (plus courte en local).
  const windowOpts = {
    keepPairs: config.windowKeepPairs ?? modelPolicy.historyKeepPairs,
    threshold: config.windowThreshold,
  };
  const resultLimit = resolveResultLimit({ engine: config.model?.primary, explicit: config.maxResultChars });
  const maxTaskTokens = config.maxTaskTokens ?? MAX_TASK_TOKENS;
  // Objet partagé : les sous-agents héritent de config et consomment le même budget
  config._taskTokens ??= { used: 0 };
  const guard    = makeGuard(projectRoot);

  // Les sous-agents ne créent pas de session propre — ils s'exécutent dans le contexte du parent.
  const isSubAgent = !!config._subAgent;
  let sessionPath, session;
  const scratchpad = createScratchpad();
  // Injecter le scratchpad dans config pour que l'outil scratchpad y accède via dispatch
  config._scratchpad = scratchpad;

  // Feedback learning — wrap requestApproval pour enregistrer chaque décision
  if (config.enableFeedbackLearning && config.requestApproval && !isSubAgent) {
    const _orig = config.requestApproval;
    config.requestApproval = async (preview) => {
      const approved = await _orig(preview);
      recordFeedback({ projectRoot, path: preview.path || '', action: preview.type || preview.action || '', approved });
      return approved;
    };
  }
  if (!isSubAgent) {
    ({ path: sessionPath, session } = createSession({ task, projectRoot }));
    applyRetention(config.sessionsRetention ?? SESSIONS_RETENTION);
  } else {
    session = { id: null };
  }
  config._sessionId = session.id;
  // Journal fichier : sans trace, un échec en usage réel n'est pas diagnosticable.
  logger.event(session.id, 'run_start', {
    task: String(task).slice(0, 200),
    projectRoot,
    engine: config.model?.primary ?? null,
    subAgent: isSubAgent,
  });

  // Catalogue complet — filtré selon le contexte (agent principal vs sous-agent)
  const allToolDefs = {
    plan:         'plan         — args: { "objective": "1 ligne ≤ 90 car.", "goals": ["3-4 max, ≤ 60 car."], "steps": ["3-6 max, ≤ 70 car., verbe à l\'infinitif"] }  — briefe l\'utilisateur sur ce que tu as compris et ce que tu vas faire (intent = « tu veux… / je vais… »). À utiliser librement selon la complexité de la tâche.',
    goal:         'goal         — objectif persistant : { "action": "set", "objective": "...", "source": "citation de la demande", "criteria": [{ "text": "...", "verify": { "kind": "test|file|command", "command"?: "...", "path"?: "..." } }] } | { "action": "status", "criterion_id": "c1", "status": "met", "evidence": { "kind": "...", "command"?: "...", "path"?: "..." } } | { "action": "decide", "class": "D0|D1|D2|D3", "question": "...", "choice": "...", "rationale": "...", "approved"?: true } | { "action": "plan|close|block|get", ... }. Un finish avec critère non prouvé est refusé.',
    read_file:    'read_file    — args: { "path": "...", "start_line"?: N, "end_line"?: N } ou { "paths": ["a.js","b.js"] } (max 8)  — lit un fichier, une plage de lignes, ou plusieurs fichiers en un seul appel',
    write_file:   'write_file   — args: { "path": "...", "content": "..." }  — écrit/crée un fichier',
    replace_code: 'replace_code — args: { "path": "...", "old_string": "...", "new_string": "..." }  — remplace une chaîne exacte',
    list_dir:     'list_dir     — args: { "path": "...", "recursive"?: true, "depth"?: N }  — liste un dossier (récursif optionnel, depth max 5)',
    find_symbol:         'find_symbol         — args: { "name": "...", "path"?: "...", "exact"?: true }  — trouve une fonction/classe par nom (retourne chemin + ligne)',
    find_dependents:     'find_dependents     — args: { "path": "src/foo.js", "depth"?: 1 }  — quels fichiers importent ce fichier ? (impact d\'une modification) ; depth>1 pour remonter la chaîne (max 4)',
    find_dependencies:   'find_dependencies   — args: { "path": "src/foo.js", "depth"?: 1 }  — quels fichiers ce fichier importe-t-il ? (dépendances directes) ; depth>1 pour descendre la chaîne (max 4)',
    find_relevant_files: 'find_relevant_files — args: { "task": "...", "top_k"?: 10 }  — trouve les fichiers les plus pertinents pour une tâche (basé sur l\'index RAG du projet)',
    run_tests:        'run_tests        — args: { "command"?: "npm test" }  — lance les tests du projet (auto-détecté), vérifie que les modifs ne cassent rien',
    format_file:      'format_file      — args: { "path": "..." }  — formate un fichier avec prettier ou eslint --fix (si disponible dans le projet)',
    get_project_info: 'get_project_info — args: {}  — lit les métadonnées du projet (nom, version, scripts, dépendances clés)',
    restore_file:     'restore_file     — args: { "path": "...", "list"?: true, "backup_index"?: 0 }  — restaure un fichier depuis son backup (annule une modification)',
    scratchpad:       'scratchpad       — args: { "action": "set|get|append|list", "key"?: "...", "value"?: "..." }  — notes intra-session : mémorise des décisions, l\'état courant, des informations à réutiliser plus tard',
    project_note:     'project_note     — args: { "action": "set|get|list|delete|search", "key"?: "...", "value"?: "...", "tags"?: [], "task"?: "..." }  — mémoire persistante inter-sessions : conventions du projet, stack, décisions d\'archi, endpoints — survit entre sessions (≠ scratchpad)',
    diff_file:        'diff_file        — args: { "path": "...", "backup_index"?: 0 }  — diff entre le fichier courant et son backup (vérifie ce qui a changé avant de terminer)',
    batch_replace:    'batch_replace    — args: { "pattern": "...", "replacement": "...", "path"?: "...", "ext"?: ".js", "dry_run"?: true }  — remplace un pattern regex dans tous les fichiers du projet (backup auto avant chaque écriture)',
    read_url:         'read_url         — args: { "url": "https://...", "max_chars"?: 5000 }  — lit une page web ou doc (stripping HTML) pour consulter de la documentation',
    web_search:       'web_search       — args: { "query": "...", "max_results"?: 5 }  — recherche sur le web (DuckDuckGo) et retourne titre + URL + snippet des résultats. Utiliser avant read_url pour trouver l\'URL exacte d\'une doc ou d\'une solution.',
    lsp_hover:        'lsp_hover        — args: { "path": "src/foo.ts", "line": 42, "col"?: 5 }  — type, signature et documentation d\'un symbole via le Language Server (TypeScript, Python…). line/col = 1-based (comme find_symbol). Nécessite enableLsp.',
    lsp_definition:   'lsp_definition   — args: { "path": "src/foo.ts", "line": 42, "col"?: 5 }  — fichier + ligne de la définition d\'un symbole. Nécessite enableLsp.',
    lsp_references:   'lsp_references   — args: { "path": "src/foo.ts", "line": 42, "col"?: 5 }  — toutes les utilisations d\'un symbole dans le projet. Nécessite enableLsp.',
    fix_loop:         'fix_loop         — args: { "command"?: "npm test", "max_iterations"?: 5 }  — boucle autonome test→analyse→fix : lance les tests, appelle le LLM pour corriger les échecs, réapplique jusqu\'à succès ou max_iterations. Nécessite enableFixLoop.',
    http_request:     'http_request     — args: { "url": "...", "method"?: "GET|POST|PUT|PATCH|DELETE", "headers"?: {}, "body"?: "...", "timeout"?: 10000 }  — requête HTTP vers une app locale ou distante (teste une API, envoie des données)',
    check_service:    'check_service    — args: { "url"?: "...", "port"?: 3000, "host"?: "localhost", "timeout"?: 5000 }  — vérifie si un serveur ou port est accessible',
    deploy:           'deploy           — args: { "platform"?: "auto|vercel|netlify|fly|railway|docker|npm-deploy", "command"?: "...", "build_first"?: true, "timeout"?: 300 }  — déploie l\'application (Vercel, Netlify, Fly.io, Railway, Docker, npm run deploy)',
    start_process:   'start_process    — args: { "command": "...", "name"?: "...", "cwd"?: "..." }  — démarre un processus en arrière-plan (serveur de dev, watcher…) ; requiert enableShell',
    stop_process:    'stop_process     — args: { "name": "...", "force"?: false }  — arrête un processus par son nom',
    get_output:      'get_output       — args: { "name": "...", "lines"?: 50 }  — retourne les dernières lignes stdout/stderr d\'un processus',
    list_processes:  'list_processes   — args: {}  — liste tous les processus gérés et leur statut',
    search_grep:      'search_grep      — args: { "pattern": "...", "path": "..." (opt), "ext": ".js" (opt), "context_lines"?: 2 }  — recherche dans les fichiers (context_lines = lignes de contexte autour du match)',
    git_status:        'git_status        — args: {}  — fichiers modifiés dans le repo git',
    git_diff:          'git_diff          — args: { "path": "..." (opt) }  — diff git',
    git_create_branch: 'git_create_branch — args: { "name": "feat/ma-branche", "from"?: "main" }  — crée et bascule sur une nouvelle branche (requiert enableGitWrite)',
    git_commit:        'git_commit        — args: { "message": "...", "paths"?: ["src/foo.js"] }  — stage les fichiers et crée un commit (requiert enableGitWrite)',
    run_shell:    'run_shell    — args: { "command": "..." }  — exécute une commande (activé)',
    spawn_agent:          'spawn_agent          — args: { "role": "refactorer|test-writer|debugger|doc-writer|analyzer", "task": "..." }  — délègue à un sous-agent spécialisé',
    spawn_parallel:       'spawn_parallel       — args: { "agents": [{"role": "...", "task": "..."}, ...] }  — lance plusieurs sous-agents en parallèle (tâches indépendantes) ; partage automatiquement le bus de messages',
    orchestrate:          'orchestrate          — args: { "objective": "...", "phases": [{"mode": "sequential|parallel", "agents": [{"role": "...", "task": "..."}]}] }  — enchaîne des phases de sous-agents (max 6 phases, 4 agents par phase parallèle, 1 en séquentiel) ; chaque phase reçoit le bilan des précédentes, un échec arrête la suite',
    ask_user:             'ask_user             — args: { "question": "...", "context"?: "...", "suggestions"?: ["option A","option B","option C"] }  — demande une clarification à l\'utilisateur AVANT d\'agir ; suggestions = choix proposés (optionnel)',
    note_user:            'note_user            — args: { "message": "...", "level"?: "info|warn|error" }  — signale une trouvaille ou situation notable PENDANT l\'exécution (bug découvert, incohérence, point d\'attention, décision importante) pour attirer l\'attention de l\'utilisateur sans bloquer la tâche',
    notify_user:          'notify_user          — args: { "title": "...", "body": "..." }  — envoie une notification système à l\'utilisateur (notification Windows) ; réservé aux tâches planifiées pour signaler un résultat important',
    generate_video:       'generate_video       — args: { "prompt": "...", "provider"?: "<nom_fournisseur>", "output"?: "video.mp4", "duration"?: 5, "ratio"?: "16:9|9:16|1:1", "image"?: "chemin/image.jpg ou URL", "model"?: "..." }  — génère une vidéo IA via un fournisseur enregistré dans Paramètres > Agent > Fournisseurs IA (API OpenAI Videos-compatible, endpoint /videos, polling GET /videos/{id}) ; si provider absent, utilise le premier fournisseur configuré',
    generate_image:       'generate_image       — args: { "prompt": "...", "provider"?: "<nom_fournisseur>", "output"?: "image.png", "ratio"?: "1:1|16:9|9:16|4:3|3:4", "quality"?: "standard|hd", "model"?: "...", "format"?: "png|jpg" }  — génère une image IA via un fournisseur enregistré dans Paramètres > Agent > Fournisseurs IA (API OpenAI-compatible, endpoint /images/generations) ; si provider absent, utilise le premier fournisseur configuré',
    merge_videos:         'merge_videos         — args: { "inputs": ["clip1.mp4","clip2.mp4",...], "output"?: "final.mp4", "reencode"?: false }  — fusionne plusieurs clips vidéo en un seul fichier via ffmpeg (doit être installé : winget install ffmpeg) ; reencode:true si les clips ont des codecs différents',
    generate_speech:      'generate_speech      — args: { "text": "...", "output"?: "narration.wav", "voice"?: "Microsoft Zira Desktop", "rate"?: 0, "volume"?: 100 }  — synthèse vocale hors-ligne via Windows SAPI (intégré Windows, gratuit) ; rate de -10 (lent) à +10 (rapide) ; utilisez list_speech_voices pour voir les voix disponibles',
    list_speech_voices:   'list_speech_voices   — args: {}  — liste les voix TTS installées sur ce Windows (Windows SAPI) ; utile avant generate_speech pour choisir une voix',
    delete_file:          'delete_file          — args: { "path": "..." }  — supprime un fichier (backup automatique avant suppression)',
    move_file:            'move_file            — args: { "path": "...", "dest": "..." }  — déplace ou renomme un fichier dans le projet (backup automatique)',
    enable_collaboration: 'enable_collaboration — args: { "reason": "..." }  — active le bus de communication inter-agents (si la tâche le nécessite)',
    post_message:         'post_message         — args: { "to": "all|<role>", "content": "..." }  — envoie un message aux autres agents',
    read_messages:        'read_messages        — args: { "from"?: "<role>" }  — lit les messages reçus sur le bus partagé',
    finish:               'finish               — args: { "summary": "...", "checks"?: [{ "kind": "file", "path": "src/…" } | { "kind": "test", "command": "npm test", "result": "pass", "count"?: N }] }  — termine la tâche ; summary compact (max 1000 car., sections numérotées + puces d\'une ligne) ; "checks" = preuves de vérification : chaque fichier modifié relu, ou test lancé',
    add_rule:             'add_rule             — args: { "name": "label court ≤ 40 car.", "text": "instruction complète" }  — DIRECTIVE CONFIGURATION : ajoute une règle persistante (déclencheurs : « retiens que », « à partir de maintenant », « toujours », « souviens-toi », « dorénavant »…). Appeler SANS plan préalable, puis finish.',
    delete_rule:          'delete_rule          — args: { "text": "..." }  — DIRECTIVE CONFIGURATION : supprime une règle par son texte exact (déclencheurs : « supprime la règle », « oublie », « ne plus »…). Appeler SANS plan préalable, puis finish.',
    install_skill:        'install_skill        — args: { "name": "...", "description"?: "...", "system_prompt"?: "..." }  — DIRECTIVE CONFIGURATION : installe un module de comportement nommé (déclencheurs : « installe le skill », « crée un expert », « ajoute un module »…). system_prompt = instructions injectées dans chaque session. Appeler SANS plan préalable, puis finish.',
    remove_skill:         'remove_skill         — args: { "name": "..." }  — DIRECTIVE CONFIGURATION : désinstalle un skill par son nom exact (déclencheurs : « désinstalle le skill », « retire le module »…). Appeler SANS plan préalable, puis finish.',
    call_api: (() => {
      const keys = Object.keys(config.apiTokens || {});
      const hostsOf = k => (config.apiTokenHosts?.[k] || []).join(', ') || 'aucun domaine : inutilisable';
      const tokensInfo = keys.length
        ? `Tokens disponibles, chacun pour ses seuls domaines : ${keys.map(k => `"${k}" (${hostsOf(k)})`).join(', ')}.`
        : 'Aucun token configuré (ajouter dans Paramètres > Connecteurs > Tokens API).';
      return `call_api — args: { "url": "https://...", "method"?: "GET|POST|PUT|PATCH|DELETE", "body"?: {...}, "token_key"?: "<nom>", "headers"?: {} } — Appelle une API REST externe et retourne la réponse JSON. token_key référence un token stocké dans la config (jamais le token brut dans les args). ${tokensInfo}`;
    })(),
    browser_open:       'browser_open       — args: { "url"?: "https://...", "headless"?: false }  — lance Chrome/Edge et ouvre une page. headless: false = fenêtre visible (défaut). Appelle browser_close à la fin.',
    browser_navigate:   'browser_navigate   — args: { "url": "https://...", "timeout"?: 30000 }  — navigue vers une URL dans la page ouverte',
    browser_screenshot: 'browser_screenshot — args: { "path"?: "screenshot.png", "selector"?: "#app", "full_page"?: false }  — capture la page ou un élément, enregistre dans le projet',
    browser_click:      'browser_click      — args: { "selector"?: "button#submit", "x"?: 100, "y"?: 200, "timeout"?: 5000 }  — clique sur un élément CSS ou des coordonnées pixel',
    browser_type:       'browser_type       — args: { "selector": "input#email", "text": "...", "clear"?: true }  — saisit du texte dans un champ (efface d\'abord si clear: true)',
    browser_evaluate:   'browser_evaluate   — args: { "script": "return document.title" }  — exécute du JavaScript dans la page et retourne le résultat (requiert enableShell)',
    browser_get_text:    'browser_get_text    — args: { "selector"?: ".main-content", "max_chars"?: 8000 }  — extrait le texte visible de la page ou d\'un élément',
    browser_get_content: 'browser_get_content — args: { "max_chars"?: 4000, "max_links"?: 20, "max_elements"?: 15 }  — vue structurée de la page : texte + liens (href+selector) + boutons (selector) + champs (selector). À utiliser après chaque navigation pour décider de la prochaine action.',
    browser_get_dom:     'browser_get_dom     — args: { "selector"?: "table.data", "max_chars"?: 10000 }  — retourne le HTML brut d\'un élément (tableaux, listes, structures imbriquées)',
    browser_select:      'browser_select      — args: { "selector": "select#pays", "value": "FR" }  — sélectionne une option dans un <select> par sa value',
    browser_check:       'browser_check       — args: { "selector": "input#cgu", "checked"?: true }  — coche ou décoche une checkbox / radio',
    browser_key:         'browser_key         — args: { "key": "Enter", "selector"?: "#input", "count"?: 1 }  — appuie sur une touche clavier (Tab, Enter, Escape, ArrowDown…)',
    browser_new_tab:     'browser_new_tab     — args: { "url"?: "https://..." }  — ouvre un nouvel onglet et le rend actif',
    browser_list_tabs:   'browser_list_tabs   — args: {}  — liste tous les onglets ouverts (index, url, title, active)',
    browser_switch_tab:  'browser_switch_tab  — args: { "index": 0 }  — change d\'onglet actif par son index (voir browser_list_tabs)',
    browser_scroll:      'browser_scroll      — args: { "direction"?: "down|up|top|bottom", "pixels"?: 500, "selector"?: "#el" }  — fait défiler la page ou amène un élément en vue',
    browser_wait:        'browser_wait        — args: { "selector"?: ".loaded", "ms"?: 1000, "timeout"?: 10000 }  — attend qu\'un sélecteur apparaisse ou un délai en ms',
    browser_close:      'browser_close      — args: {}  — ferme Chrome et libère les ressources',
    generate_palette:   'generate_palette   — args: { "base_color": "#3B82F6" }  — génère une palette de 9 tons (100→900) à partir d\'une couleur hexadécimale avec ratios de contraste WCAG 2.1 (AA/AAA) et couleur de texte recommandée pour chaque ton',
    read_design_tokens: 'read_design_tokens — args: { "path"?: "src/styles.css" }  — extrait les CSS custom properties (--variable: valeur) d\'un fichier CSS ou de tous les .css du projet ; si path absent, scanne l\'ensemble du projet',
  };

  let toolNames;
  if (config._allowedTools) {
    // Sous-agent : liste restreinte définie par son profil
    toolNames = config._allowedTools;
  } else if (config.planMode) {
    // Mode Plan : lecture et analyse uniquement — aucune écriture autorisée
    toolNames = ['ask_user', 'note_user', 'plan', 'read_file', 'list_dir', 'search_grep'];
    if (config.enableGit !== false) toolNames.push('git_status', 'git_diff');
    toolNames.push('finish');
  } else {
    // Agent principal : tous les outils activés
    toolNames = ['ask_user', 'note_user', 'plan', 'get_project_info', 'read_file', 'write_file', 'replace_code', 'batch_replace', 'restore_file', 'diff_file', 'delete_file', 'move_file', 'list_dir', 'find_symbol', 'find_dependents', 'find_dependencies', 'find_relevant_files', 'search_grep', 'run_tests', 'format_file', 'scratchpad', 'project_note', 'read_url', 'http_request', 'check_service'];
    if ((config.autonomyLevel || 'assisted') !== 'off') toolNames.push('goal');
    if (config.enableWebSearch !== false) toolNames.push('web_search');
    if (config.enableLsp) toolNames.push('lsp_hover', 'lsp_definition', 'lsp_references');
    if (config.enableFixLoop) toolNames.push('fix_loop');
    if (config.enableGit !== false) toolNames.push('git_status', 'git_diff');
    if (config.enableGitWrite) toolNames.push('git_create_branch', 'git_commit');
    if (config.enableShell)  toolNames.push('run_shell', 'start_process', 'stop_process', 'get_output', 'list_processes');
    if (config.enableDeploy) toolNames.push('deploy');
    toolNames.push('add_rule', 'delete_rule', 'install_skill', 'remove_skill');
    toolNames.push('call_api');
    toolNames.push('browser_open', 'browser_navigate', 'browser_screenshot', 'browser_click', 'browser_type', 'browser_get_text', 'browser_get_content', 'browser_get_dom', 'browser_select', 'browser_check', 'browser_key', 'browser_new_tab', 'browser_list_tabs', 'browser_switch_tab', 'browser_scroll', 'browser_wait', 'browser_close');
    if (config.enableShell) toolNames.push('browser_evaluate');
    // orchestrate était appelable mais absent du catalogue : le modèle ne pouvait pas le connaître
    toolNames.push('spawn_agent', 'spawn_parallel', 'orchestrate');
    toolNames.push('enable_collaboration');
    if (config._sharedBus) toolNames.push('post_message', 'read_messages');
    if ((config.customProviders || []).some(p => p.apiKey && p.baseUrl)) {
      toolNames.push('generate_video');
      toolNames.push('generate_image');
    }
    toolNames.push('merge_videos', 'generate_speech', 'list_speech_voices');
    toolNames.push('generate_palette', 'read_design_tokens');
    toolNames.push('finish');
  }
  // Mode planifié : pas d'interaction utilisateur, notification système disponible
  if (config.scheduled) {
    toolNames = toolNames.filter(n => n !== 'ask_user' && n !== 'note_user');
    toolNames.splice(toolNames.indexOf('finish'), 0, 'notify_user');
  }

  const persona = resolvePersona(config.activePersona);

  // Sélection dynamique du catalogue (ADR-018) : le prompt ne porte que les outils
  // utiles à la tâche. Les sous-agents (liste déjà curatée par profil) et les tâches
  // planifiées (aucun utilisateur pour corriger un mauvais choix) gardent tout.
  const activeToolNames = (config._subAgent || config.scheduled || config.dynamicTools === false)
    ? toolNames
    : selectToolsForTask(toolNames, task, { ...config, forceFamilies: persona.forceFamilies });

  let availableTools = activeToolNames.map(n => allToolDefs[n]).filter(Boolean);

  // Initialiser le registre MCP — connecteurs activés dans config
  const mcpRegistry = new McpRegistry();
  const _mcpLog = msg => onEvent({ type: 'mcp_status', msg });
  await mcpRegistry.init(config.connectors ?? [], _mcpLog);
  // Navigateur et LSP sont des singletons de processus : un sous-agent qui se termine
  // ne doit pas les fermer sous les yeux de son parent ou d'un sous-agent parallèle.
  const _cleanup = () => {
    mcpRegistry.dispose();
    if (isSubAgent) return;
    disposeBrowser().catch(() => {});
    disposeLsp().catch(() => {});
  };
  // Ajouter les outils MCP découverts à availableTools (visibles dans le prompt système)
  for (const desc of mcpRegistry.toolDescriptions) {
    availableTools.push(desc);
  }

  // Modèle local : descriptions d'outils compactes. Le prompt système complet
  // (cloud) n'est jamais tronqué ; seul le local y gagne (ADR-033).
  if (modelPolicy.compactTools && config.compactTools !== false) {
    availableTools = availableTools.map((desc) => {
      const text = String(desc);
      return text.length > 220 ? `${text.slice(0, 217)}…` : text;
    });
  }

  // Périmètre strict d'exécution : sous-agents (liste du profil) et mode plan.
  // Sans ce garde-fou, la liste ne servait qu'à rédiger le prompt — un modèle
  // pouvait appeler write_file alors que son rôle est en lecture seule.
  // L'agent principal garde la sélection dynamique souple (ADR-018).
  const strictTools = (config._subAgent || config.planMode)
    ? new Set(activeToolNames)
    : null;
  if (strictTools) {
    for (const desc of mcpRegistry.toolDescriptions) {
      const mcpName = desc?.name || desc?.function?.name;
      if (mcpName) strictTools.add(mcpName);
    }
  }

  // Détecter le langage dominant du projet — calibre les règles et les exemples few-shot
  const lang     = detectLanguage(projectRoot);
  const langRules = getLangRules(lang);
  onEvent({ type: 'lang_detected', lang });

  // Lire AGENTS.md (guide du projet) — injecté une seule fois dans le prompt.
  // Un modèle local reçoit une version plus courte (policy.agentsMaxChars).
  const agentsContent = _readAgentsFile(projectRoot, modelPolicy.agentsMaxChars);
  const agentsExists  = agentsContent.length > 0;
  if (agentsExists)  onEvent({ type: 'agents_loaded', chars: agentsContent.length });
  if (!agentsExists) onEvent({ type: 'agents_missing' });

  // Feedback learning — charger l'historique et construire le résumé
  let feedbackSummary = '';
  if (config.enableFeedbackLearning && !isSubAgent) {
    try {
      const entries = loadFeedback(projectRoot, 50);
      feedbackSummary = buildFeedbackSummary(entries);
      if (feedbackSummary) onEvent({ type: 'feedback_loaded', entries: entries.length });
    } catch { /* non bloquant */ }
  }

  // Construire le contexte RAG (indexation incrémentale + retrieval)
  let projectContext = '';
  try {
    const ragStore = createStore(ragStoreId(projectRoot));
    indexProject(projectRoot, ragStore);
    ragStore.flush(); // persistance unique après indexation complète
    projectContext = await buildContext({
      task,
      projectRoot,
      ragStore,
      // Cloud : le budget décide du nombre d'extraits. Local : plafond explicite (ADR-033).
      topK: modelPolicy.ragTopK,
      fillBudget: modelPolicy.id === 'cloud',
      maxChars: config.contextBudget ?? config.maxContextChars ?? MAX_CONTEXT_CHARS,
    });
    onEvent({ type: 'context_ready', chars: projectContext.length });
  } catch {
    // RAG non bloquant — l'agent continue sans contexte enrichi
  }

  // Profil de prompt selon le moteur (ADR-023/ADR-033) : un modèle local reçoit un
  // prompt allégé, un modèle cloud garde le prompt complet.
  const promptProfile = modelPolicy.profile;

  // Moteur d'objectifs (ADR-031) : un sous-agent n'a ni objectif ni autonomie propres.
  const autonomyLevel = isSubAgent ? 'off' : (config.autonomyLevel || 'assisted');
  let activeGoal = null;
  if (autonomyLevel !== 'off') {
    try {
      activeGoal = loadActiveGoal(projectRoot);
      // Objectif d'une session précédente : on l'archive (portée = une tâche).
      // La reprise inter-sessions est une phase ultérieure, pas le MVP.
      if (activeGoal && activeGoal.sessionId !== session.id) {
        archiveActiveGoal(projectRoot, 'session précédente — objectif non clôturé');
        activeGoal = null;
      }
    } catch { activeGoal = null; }
  }

  const messages = [
    { role: 'system', content: buildSystemPrompt(availableTools, projectContext, {
        systemExtra:  [config._systemExtra, persona.systemAddition].filter(Boolean).join('\n\n'),
        skipPlanRule: !!config._subAgent,
        busActive:    !!config._sharedBus,
        planMode:     !!config.planMode,
        tddMode:      !!config.tddMode,
        agentsContent,
        agentsExists,
        customRules:    config.customRules  ?? [],
        customSkills:   config.customSkills ?? [],
        lang,
        langRules,
        enableShell:    !!config.enableShell,
        feedbackSummary,
        profile:        promptProfile,
        goal:           activeGoal ? goalSummary(activeGoal) : '',
        autonomyLevel,
    }) },
    { role: 'user',   content: _buildTaskContent(task, config._images) },
  ];

  const trace = [];
  // État TDD — phase courante (null si mode TDD inactif)
  const tddMode = !!config.tddMode;
  let tddPhase = tddMode ? TDD_PHASES.RED : null;
  if (tddMode) onEvent({ type: 'tdd_phase', phase: TDD_PHASES.RED });
  // Cache intra-session : évite de réinjecter le contenu d'un fichier déjà lu.
  // La clé inclut la plage de lignes : sans elle, une relecture paginée du même fichier
  // renverrait « déjà lu » et la fin d'un fichier tronqué resterait inaccessible.
  // Valeur : { step, hash, index } — le hash détecte les modifications faites hors des
  // outils d'écriture (shell, formateur, sous-agent, utilisateur) ; index situe le message
  // portant le contenu, pour savoir s'il a survécu à la compaction.
  const _readCache = new Map();
  const _readCacheKey = (args) => `${args.path}|${args.start_line ?? ''}|${args.end_line ?? ''}`;
  const _invalidateReadCache = (filePath) => {
    const prefix = `${filePath}|`;
    for (const key of _readCache.keys()) {
      if (key.startsWith(prefix)) _readCache.delete(key);
    }
  };

  // ── État de la tâche (reconstruit depuis la trace, sans appel LLM) ─────────
  // Sert deux fois : rappel compact dans le compteur d'étapes, et bloc complet quand la
  // fenêtre glissante oublie les messages anciens (sinon le modèle relit tout).
  const _reads     = new Map();  // path → dernière étape de lecture
  const _mods      = new Map();  // path → étape de modification
  const _verified  = new Map();  // path → étape de relecture après modification
  let _lastFailure = null;       // { tool, error, step }
  let _planObjective = '';

  const _shortList = (map, max = 3) => {
    const entries = [...map.entries()].sort((a, b) => a[1] - b[1]);
    const shown = entries.slice(-max).map(([filePath]) =>
      (map === _mods && !_verified.has(filePath) ? `${filePath}(non relu)` : filePath));
    return shown.join(', ') + (entries.length > max ? ` (+${entries.length - max})` : '');
  };

  const _stateSuffix = () => {
    const parts = [];
    if (_mods.size) parts.push(`modifiés: ${_shortList(_mods)}`);
    if (_reads.size) parts.push(`lus: ${_reads.size}`);
    if (_lastFailure) parts.push(`dernier échec: ${_lastFailure.tool} (${String(_lastFailure.error).split(':')[0].slice(0, 28)})`);
    return parts.length ? ` · ${parts.join(' · ')}` : '';
  };

  const _compactState = () => {
    const lines = ['ÉTAT DE LA TÂCHE (reconstruit automatiquement — ne relis pas ce qui est déjà listé)'];
    if (_planObjective) lines.push(`Objectif      : ${_planObjective}`);
    if (activeGoal) {
      const met = activeGoal.criteria.filter(c => c.status === 'met').length;
      lines.push(`Objectif suivi: ${activeGoal.objective} (${met}/${activeGoal.criteria.length} critères)`);
    }
    if (_reads.size) lines.push(`Fichiers lus  : ${_shortList(_reads, 6)}`);
    if (_mods.size) lines.push(`Modifiés      : ${_shortList(_mods, 6)}`);
    if (_lastFailure) lines.push(`Dernier échec : ${_lastFailure.tool} → ${String(_lastFailure.error).slice(0, 80)} (étape ${_lastFailure.step})`);
    return lines.join('\n');
  };

  // ── Terminaison prouvée ────────────────────────────────────────────────────
  // `finish` est déclaratif : rien n'oblige le modèle à dire ce qu'il a vérifié.
  // Quand des fichiers ont été modifiés, on exige un `checks` qui les couvre ou un
  // test passé — avec une seule relance, pour ne pas changer un oubli en boucle.
  // `checks` reste une déclaration : seule la trace atteste la relecture ou le test.
  let _finishNudgeSent = false;
  let _goalNudgeSent = false;
  let _goalBudgetWarned = false;

  const modTools = new Set([TOOLS.WRITE_FILE, TOOLS.REPLACE_CODE, TOOLS.DELETE_FILE, TOOLS.MOVE_FILE]);

  const _normPath = (p) => path.posix.normalize(String(p).replace(/\\/g, '/'));

  /** Fichiers réellement lus par un appel read_file, y compris en lecture groupée. */
  const _readTargets = (entry) => {
    if (Array.isArray(entry.result?.files)) return entry.result.files.filter(f => f.ok).map(f => _normPath(f.path));
    return entry.args?.path ? [_normPath(entry.args.path)] : [];
  };

  // batch_replace et fix_loop nomment les fichiers écrits dans leur résultat, pas leurs arguments
  const _reportsWrites = new Set([TOOLS.BATCH_REPLACE, TOOLS.FIX_LOOP]);
  const _resultWrites = (tool, result) => {
    if (tool === TOOLS.BATCH_REPLACE) return (result?.results || []).filter(r => r.modified).map(r => r.path);
    if (tool === TOOLS.FIX_LOOP) return result?.modified_files || [];
    return [];
  };

  /** Fichiers touchés par une entrée de trace réussie. */
  const _entryPaths = (entry) => {
    // Une boucle de correction en échec a pu écrire avant d'échouer
    if (_reportsWrites.has(entry.tool)) return _resultWrites(entry.tool, entry.result);
    if (!modTools.has(entry.tool) || !entry.result?.ok) return [];
    return [entry.args?.path, entry.tool === TOOLS.MOVE_FILE ? entry.args?.dest : null].filter(Boolean);
  };

  const _modEntries = () => trace.filter(entry => _entryPaths(entry).length > 0);

  /**
   * Preuve serveur d'une écriture : relit le fichier, en atteste le hash et le nombre
   * de lignes. Remplace la relecture imposée au modèle (un tour de LLM par écriture)
   * sans perdre la vérification : la preuve ne dépend plus d'une déclaration du modèle.
   * @returns {{ path: string, sha1: string, lines: number, step: number } | null}
   */
  const _attestWrite = (relPath, step) => {
    try {
      const content = fs.readFileSync(guard(relPath), 'utf8');
      return {
        path: _normPath(relPath),
        sha1: crypto.createHash('sha1').update(content).digest('hex').slice(0, 12),
        lines: content.split('\n').length,
        step,
      };
    } catch {
      return null; // chemin refusé, fichier binaire ou disparu : aucune preuve
    }
  };

  const _fileProven = (filePath) => {
    const target = _normPath(filePath);
    const last = _modEntries().filter(e => _entryPaths(e).some(p => _normPath(p) === target)).pop();
    if (!last) return false;
    // Suppression : plus rien à relire. Déplacement : le contenu n'a pas changé.
    if (last.tool === TOOLS.DELETE_FILE || last.tool === TOOLS.MOVE_FILE) return true;
    // Écriture attestée par le serveur à l'étape même de la modification
    if (last.verified?.sha1 || last.verifiedFiles?.some(v => v.path === target)) return true;
    return trace.some(e => e.tool === TOOLS.READ_FILE && e.result?.ok && e.step > last.step &&
      _readTargets(e).includes(target));
  };

  const _testProven = (check) => {
    const lastMod = Math.max(0, ..._modEntries().map(e => e.step));
    // Une boucle de correction réussie relance les tests après ses propres écritures
    return trace.some(e => (e.step > lastMod || (e.tool === TOOLS.FIX_LOOP && e.step === lastMod)) && e.result?.ok && (
      e.tool === TOOLS.RUN_TESTS || e.tool === TOOLS.FIX_LOOP ||
      (e.tool === TOOLS.RUN_SHELL && e.args?.command === check.command)));
  };

  const _modifiedPaths = () => {
    return [...new Set(_modEntries().flatMap(entry => _entryPaths(entry).map(String)))];
  };

  const _checkFinishProof = (args) => {
    const modified = _modifiedPaths();
    if (modified.length === 0) return { ok: true };

    const checks = Array.isArray(args?.checks) ? args.checks.filter(c => c && typeof c === 'object') : [];

    // Preuve serveur : chaque fichier modifié a été relu et hashé par l'agent lui-même
    // juste après l'écriture. Le modèle n'a donc rien à déclarer ni à relire.
    if (checks.length === 0) {
      const unproven = modified.filter(p => !_fileProven(p));
      if (unproven.length === 0) return { ok: true, serverVerified: true };
      return {
        ok: false,
        reason: `aucune vérification pour ${unproven.slice(0, 3).join(', ')} (${modified.length} fichier(s) modifiés)`,
      };
    }

    const SHAPES = ['file', 'test', 'command'];
    const malformed = checks.find(c =>
      !SHAPES.includes(c.kind) ||
      (c.kind === 'file' && !c.path) ||
      ((c.kind === 'test' || c.kind === 'command') && !c.command));
    if (malformed) {
      return { ok: false, reason: 'une vérification est incomplète (kind + path ou command attendus)' };
    }

    // Preuve serveur sur les fichiers ne dispense pas d'un mensonge sur les tests : une
    // exécution déclarée « pass » qui n'a pas eu lieu après la dernière modification est refusée.
    const falseTest = checks.find(c => c.kind === 'test' && String(c.result || '').toLowerCase() === 'pass' && !_testProven(c));
    if (falseTest) {
      return { ok: false, reason: `test déclaré « ${falseTest.command} » mais non lancé après la dernière modification : lance run_tests, puis déclare-le` };
    }

    // Un test passé couvre tout. Sinon chaque fichier modifié doit avoir été relu : en
    // vérifier un seul sur cinq ne dit rien des quatre autres.
    const passedTest = checks.some(c => c.kind === 'test' && String(c.result || '').toLowerCase() === 'pass' && _testProven(c));
    const unread = modified.filter(file => !_fileProven(file));
    if (!passedTest && unread.length > 0) {
      return {
        ok: false,
        reason: `aucune vérification n'a eu lieu après la dernière modification de ${unread.slice(0, 3).join(', ')}${unread.length > 3 ? ` (+${unread.length - 3})` : ''} : relis ces fichiers avec read_file ou lance run_tests, puis déclare-le`,
      };
    }
    return { ok: true };
  };

  // Gate d'objectif : mêmes principes que la preuve de finish, mais adossé aux
  // critères persistés. Le modèle ne peut pas clôturer sur une déclaration.
  const _checkGoalGate = (currentStep) => {
    if (!activeGoal) return { ok: true };
    let fresh = activeGoal;
    try { fresh = loadActiveGoal(projectRoot) || activeGoal; } catch { /* store illisible */ }
    activeGoal = fresh;
    // Un objectif bloqué ne retient plus la terminaison : l'agent rend compte
    // d'un échec assumé. Un objectif clos garde les contrôles de budget et de
    // dépendance (une modification après coup reste vérifiée).
    if (fresh.status === 'blocked' || fresh.status === 'abandoned') return { ok: true };
    return evaluateGoalCompletion(fresh, {
      trace,
      steps: currentStep,
      filesChanged: _modifiedPaths().length,
      allowIncomplete: fresh.status === 'done',
    });
  };

  // ── Compaction par paliers (ADR-035) ───────────────────────────────────────
  // { from, note } : messages omis avant `from`, note figée jusqu'au palier suivant. Entre
  // deux paliers, l'historique envoyé ne fait que s'allonger : le début de la requête reste
  // identique, condition du cache et de la validité des blocs de réflexion.
  let _compaction = null;

  const _compactedMessages = () => {
    const threshold = windowOpts.threshold ?? WINDOW_THRESHOLD;
    // Moitié seulement : en gardant keepPairs entières, le seuil reviendrait deux étapes plus tard
    const keepPairs = Math.ceil((windowOpts.keepPairs ?? WINDOW_KEEP_PAIRS) / 2);
    const visible = () => (_compaction
      ? [messages[0], messages[1], _compaction.note, ...messages.slice(_compaction.from)]
      : messages);

    if (visible().length > threshold) {
      const window = _windowMessages(messages, _compactState(), { keepPairs, threshold: 0 });
      _compaction = { from: messages.length - keepPairs * 2, note: window[2] };
    }
    return visible();
  };

  // Compteur de tokens cumulés sur la session
  let _sessionIn  = 0;
  let _sessionOut = 0;
  // Le moteur a coupé la dernière réponse à sa limite de tokens
  let _lastResponseCut = false;
  let _budgetWarned = false;
  let _repeat = { signature: '', count: 0 }; // dernier appel et nombre de répétitions identiques
  let _stagnation = 0;                        // étapes consécutives sans progrès
  const _seenResults = new Set();            // empreintes des résultats déjà montrés au modèle
  const _readPaths   = new Set();            // fichiers déjà lus pendant ce run
  let _llmCalls = 0;                          // générations LLM, reprises de parse comprises
  let _stagnationStops = 0;
  const _fileStates   = new Set();   // « chemin|empreinte » déjà atteints
  const _writtenPaths = new Set();   // fichiers modifiés au moins une fois
  const _greenCommands = new Set();  // commandes de test déjà vertes depuis le dernier contenu inédit
  const _neutralCalls  = new Set();  // empreintes des appels neutres déjà faits
  const _failures     = new Map();   // empreinte d'un échec → { command, count }
  let _pollRun = 0;                  // consultations d'affilée
  let _pollWaitMs = 0;
  const _recentReplies = [];                   // 1 = génération inutilisable, sur la fenêtre
  let _unusableTotal = 0;
  let _unusableWarned = false;
  const _unusableStopAt = modelPolicy.id === 'cloud' ? UNUSABLE_STOP_AT : UNUSABLE_STOP_AT_LOCAL;

  /** Compteurs joints aux journaux de fin de tâche. */
  const _counters = () => ({
    llm_calls: _llmCalls, unusable_replies: _unusableTotal, poll_wait_s: Math.round(_pollWaitMs / 1000),
  });

  /**
   * Enregistre les états de fichiers produits par une étape, d'après la relecture serveur.
   * @returns {{ count: number, newState: boolean }}
   */
  const _recordWrites = (call, entry, res, step) => {
    const states = [entry.verified, ...(entry.verifiedFiles || [])]
      .filter(Boolean).map(proof => [proof.path, proof.sha1]);
    if (res.ok && (call.tool === TOOLS.DELETE_FILE || call.tool === TOOLS.MOVE_FILE)) {
      states.push([_normPath(call.args.path), 'absent']);
      const moved = call.tool === TOOLS.MOVE_FILE ? _attestWrite(call.args.dest, step) : null;
      if (moved) states.push([moved.path, moved.sha1]);
    }
    const newState = states.some(state => !_fileStates.has(state.join('|')));
    // Un fichier jamais touché : le travail s'étend, les échecs passés ne comptent plus
    if (states.some(([file]) => !_writtenPaths.has(file))) _failures.clear();
    // Un contenu inédit mérite d'être retesté ; un retour à un contenu connu, non
    if (newState) _greenCommands.clear();
    for (const state of states) {
      _fileStates.add(state.join('|'));
      _writtenPaths.add(state[0]);
    }
    return { count: states.length, newState };
  };

  /** Nombre de fois qu'une commande a échoué exactement de cette façon ; 0 si sans objet. */
  const _countFailure = (call, res) => {
    if (!REPEATABLE_TOOLS.has(call.tool)) return 0;
    const command = String(call.args?.command || '');
    if (res.ok) {
      for (const [key, failure] of _failures) {
        if (call.tool === TOOLS.RUN_TESTS || failure.command === command) _failures.delete(key);
      }
      return 0;
    }
    const code = res.exitCode ?? res.code;
    if (code === undefined) return 0; // commande refusée avant exécution : rien n'a échoué
    const key = crypto.createHash('sha1')
      .update(JSON.stringify([call.tool, command, code, _failureText(res.error), _failureText(res.stdout)]))
      .digest('hex');
    const count = (_failures.get(key)?.count || 0) + 1;
    _failures.set(key, { command, count });
    return count;
  };

  /**
   * Cette étape a-t-elle fait avancer la tâche ? Un échec n'avance jamais ; un résultat déjà
   * montré au modèle ou un fichier revenu à un contenu connu non plus (c'est ce qui rend un
   * cycle A/B ou une recherche vaine visibles).
   */
  const _madeProgress = (call, res, writes) => {
    if (!res.ok) return false;
    // L'empreinte est toujours enregistrée : sinon une première lecture, comptée comme
    // progrès par son chemin, ferait passer pour neuve sa relecture après compaction.
    const fingerprint = crypto.createHash('sha1').update(JSON.stringify(res)).digest('hex');
    const unseen = !_seenResults.has(fingerprint);
    _seenResults.add(fingerprint);
    if (writes.count > 0) return writes.newState;
    if (modTools.has(call.tool)) return true; // écriture non relisible : bénéfice du doute
    // Relancer des tests verts sans rien changer n'avance pas, même si la durée affichée diffère
    if (call.tool === TOOLS.RUN_TESTS && res.exitCode === 0) {
      const command = String(call.args?.command || '');
      if (_greenCommands.has(command)) return false;
      _greenCommands.add(command);
      return true;
    }
    if (call.tool === TOOLS.FIX_LOOP && res.exitCode === 0) return true;
    if (call.tool === TOOLS.READ_FILE) {
      const fresh = (Array.isArray(res.files)
        ? res.files.filter(f => f.ok).map(f => _normPath(f.path))
        : call.args?.path ? [_normPath(call.args.path)] : [])
        .filter(target => !_readPaths.has(target));
      fresh.forEach(target => _readPaths.add(target));
      if (fresh.length > 0) return true;
    }
    return unseen;
  };

  /**
   * Un appel de note ou de dialogue est neutre la première fois. Le refaire à l'identique
   * n'apprend rien : sans ce compte, une alternance de ces appels n'était jamais arrêtée.
   */
  const _repeatedNeutral = (call, res) => {
    const fingerprint = crypto.createHash('sha1').update(JSON.stringify([call.tool, call.args, res])).digest('hex');
    if (_neutralCalls.has(fingerprint)) return true;
    _neutralCalls.add(fingerprint);
    return false;
  };

  /** Termine la tâche sur un échec décidé par le harness, en le signalant à l'utilisateur. */
  const _stopRun = (error, message) => {
    logger.event(session.id, 'run_stopped', { error, steps: trace.length, ..._counters(), stagnation_stops: _stagnationStops });
    onEvent({ type: 'note_user', level: 'error', message });
    _cleanup();
    // message : la phrase lisible, reprise par l'orchestration à la place du code
    const stopped = { ok: false, error, message, trace, sessionId: session.id };
    if (!isSubAgent) updateSession(sessionPath, { steps: trace, result: stopped, scratchpad: scratchpad.toJSON() });
    return stopped;
  };

  /** Consigne de reprise après une réponse illisible. */
  const _formatFeedback = (error) => (_lastResponseCut
    ? 'Réponse coupée par la limite de tokens : le JSON est incomplet. Ne renvoie pas le même contenu : crée le fichier avec un write_file court, puis complète-le avec des replace_code successifs.'
    : `Format invalide (${error}). Réponds uniquement avec un JSON valide :\n{"tool": "<nom>", "args": { ... }}`);

  /**
   * Compte une génération dans la fenêtre des réponses.
   * @param {string|null} reason erreur de la réponse, null si elle est exploitable
   * @returns {{ stop?: object, advice?: string }} arrêt de la tâche, ou avis à joindre à la consigne
   */
  const _scoreReply = (reason, { step, keys } = {}) => {
    _recentReplies.push(reason ? 1 : 0);
    if (_recentReplies.length > UNUSABLE_WINDOW) _recentReplies.shift();
    if (!reason) return {};
    _unusableTotal++;
    if (keys) logger.warn('llm', 'réponse sans outil', { step, keys });
    const count = _recentReplies.reduce((n, bad) => n + bad, 0);
    if (count >= _unusableStopAt) {
      return { stop: _stopRun('RÉPONSES_INUTILISABLES', `Tâche arrêtée : ${count} réponses inutilisables sur les ${_recentReplies.length} dernières (dernière cause : ${reason}).`) };
    }
    if (count < UNUSABLE_WARN_AT || _unusableWarned) return {};
    _unusableWarned = true;
    const received = keys ? ` Ta dernière réponse contenait les clés ${keys.join(', ') || '(aucune)'}, sans « tool ».` : '';
    return { advice: `\n\n⚠️ RÉPONSES INUTILISABLES : ${count} des ${_recentReplies.length} dernières. Réponds par un seul objet JSON, sans texte autour : {"tool": "<nom d'un outil listé>", "args": { ... }}.${received}` };
  };

  onEvent({ type: 'session_start', sessionId: session.id });

  /**
   * Une génération LLM + les événements d'UI associés (thinking, contexte, tokens).
   * Les réglages du panneau Paramètres sont réellement transmis :
   *  - temperature / topP (avant, topP n'était jamais envoyé au moteur) ;
   *  - streaming:false → aucun onToken, le moteur utilise la réponse complète.
   * @param {number} currentStep
   * @returns {Promise<string>} texte brut renvoyé par le modèle
   */
  async function _generateOnce(currentStep) {
    const onToken = config.streaming === false
      ? undefined
      : (token) => onEvent({ type: 'llm_token', token });
    _lastResponseCut = false;
    _llmCalls++;
    const onUsage = (usage) => {
      _sessionIn  += usage.inputTokens  || 0;
      _sessionOut += usage.outputTokens || 0;
      _lastResponseCut = !!usage.truncated;
      // Les tokens lus en cache coûtent une fraction du tarif : ils n'entament pas le budget
      config._taskTokens.used += (usage.inputTokens || 0) - (usage.cachedTokens || 0) + (usage.outputTokens || 0);
      onEvent({ type: 'llm_usage', step: currentStep,
        inputTokens: usage.inputTokens  || 0,
        outputTokens: usage.outputTokens || 0,
        cachedTokens: usage.cachedTokens || 0,
        engine: usage.engine || 'unknown',
        totalIn: _sessionIn, totalOut: _sessionOut,
      });
    };
    const windowed = _compactedMessages();
    // L'agent « réfléchit » : l'UI affiche une animation dédiée pendant la génération
    onEvent({ type: 'thinking', step: currentStep });
    // Consommation de la mémoire contextuelle (estimation fiable même sans usage API)
    const ctxChars = windowed.reduce((n, m) => {
      const c = m?.content;
      return n + (typeof c === 'string' ? c.length : JSON.stringify(c ?? '').length);
    }, 0);
    onEvent({
      type: 'context_usage', step: currentStep,
      messages: windowed.length,
      chars: ctxChars,
      estimatedTokens: Math.ceil(ctxChars / 4),
    });
    return llmGenerate(windowed, {
      temperature: config.temperature ?? DEFAULT_TEMPERATURE,
      topP:        config.topP ?? 1,
      maxTokens:   modelPolicy.maxTokens,
      jsonMode:    true,
      onToken,
      onUsage,
      signal,
    });
  }

  for (let step = 1; step <= maxSteps; step++) {
    // ── Abort ────────────────────────────────────────────────────────────────
    if (signal?.aborted) {
      _cleanup();
      const cancelled = { ok: false, error: 'ANNULÉ', trace, sessionId: session.id };
      if (!isSubAgent && sessionPath) updateSession(sessionPath, { steps: trace, result: cancelled, scratchpad: scratchpad.toJSON() });
      logger.event(session.id, 'run_aborted', { steps: trace.length, ..._counters() });
      onEvent({ type: 'cancelled' });
      return cancelled;
    }

    // ── Plafond de coût ──────────────────────────────────────────────────────
    if (maxTaskTokens > 0 && config._taskTokens.used >= maxTaskTokens) {
      return _stopRun('PLAFOND_TOKENS_ATTEINT', `Tâche arrêtée : plafond de ${maxTaskTokens} tokens atteint.`);
    }

    // ── Génération (avec reprises sur JSON invalide) ────────────────────────
    // `retryOnParseError` (panneau Paramètres) : nombre de reprises avant de
    // consommer une étape. Auparavant le réglage n'était pas utilisé du tout.
    const maxParseRetries = Math.max(0, Number(config.retryOnParseError ?? MAX_RETRIES_PER_STEP));
    let rawText = '';
    let parsed;
    for (let attempt = 0; ; attempt++) {
      try {
        rawText = await _generateOnce(step);
      } catch (err) {
        // AbortError ou message 'ANNULÉ' = l'utilisateur a cliqué Stop
        if (signal?.aborted || err.name === 'AbortError' || err.message === 'ANNULÉ') {
          _cleanup();
          const cancelled = { ok: false, error: 'ANNULÉ', trace, sessionId: session.id };
          if (!isSubAgent && sessionPath) updateSession(sessionPath, { steps: trace, result: cancelled, scratchpad: scratchpad.toJSON() });
          logger.event(session.id, 'run_aborted', { steps: trace.length, ..._counters() });
          onEvent({ type: 'cancelled' });
          return cancelled;
        }
        _cleanup();
        logger.event(session.id, 'run_llm_error', { steps: trace.length, ..._counters() });
        const failed = { ok: false, error: `LLM_ERREUR: ${err.message}`, trace, sessionId: session.id };
        if (!isSubAgent) updateSession(sessionPath, { steps: trace, result: failed, scratchpad: scratchpad.toJSON() });
        return failed;
      }
      parsed = extractToolCall(rawText);
      if (!parsed.error) break;
      if (attempt >= maxParseRetries) break;   // plus de reprise : traité ci-dessous
      // Renvoyer la sortie fautive + la consigne de format, puis régénérer.
      trace.push({ step, error: parsed.error, attempt: attempt + 1 });
      onEvent({ type: 'parse_error', step, error: parsed.error, attempt: attempt + 1 });
      const retryScore = _scoreReply(parsed.error, { step, keys: parsed.keys });
      if (retryScore.stop) return retryScore.stop;
      messages.push({ role: 'assistant', content: rawText });
      messages.push({ role: 'user', content: _formatFeedback(parsed.error) + (retryScore.advice || '') });
    }

    // ── Parse ────────────────────────────────────────────────────────────────
    if (parsed.error) {
      trace.push({ step, error: parsed.error });
      onEvent({ type: 'parse_error', step, error: parsed.error });
      const score = _scoreReply(parsed.error, { step, keys: parsed.keys });
      if (score.stop) return score.stop;
      // Guider le LLM avec un message d'erreur explicite
      messages.push({ role: 'assistant', content: rawText });
      messages.push({ role: 'user', content: _formatFeedback(parsed.error) + (score.advice || '') });

      if (step >= maxSteps) break;
      continue;
    }

    // ── Trace & event ────────────────────────────────────────────────────────
    const entry = { step, tool: parsed.tool, args: parsed.args, ...(parsed.intent ? { intent: parsed.intent } : {}) };
    trace.push(entry);
    onEvent({ type: 'tool_call', ...entry });

    messages.push({ role: 'assistant', content: rawText });
    const outOfScope = !!strictTools && !strictTools.has(parsed.tool);
    if (!outOfScope) _scoreReply(null);

    // ── Finish ───────────────────────────────────────────────────────────────
    if (parsed.tool === TOOLS.FINISH) {
      const summary = parsed.args.summary || 'Tâche terminée.';

      const goalCheck = _checkGoalGate(step);
      if (!goalCheck.ok && !_goalNudgeSent) {
        _goalNudgeSent = true;
        onEvent({ type: 'goal_finish_rejected', reason: goalCheck.reason });
        messages.push({
          role: 'user',
          content: `OBJECTIF NON ATTEINT : ${goalCheck.reason}.\nProuve chaque critère avec goal status (evidence réelle : read_file du fichier modifié, run_tests vert), puis goal close. Si un critère est impossible, goal block avec la raison.`,
        });
        continue;
      }
      if (!goalCheck.ok) {
        // Deuxième tentative : on ne ment pas sur le résultat — l'objectif est bloqué
        // et le finish est accepté avec un statut explicite.
        try {
          const current = loadActiveGoal(projectRoot);
          if (current) {
            current.status = 'blocked';
            current.blockReason = goalCheck.reason;
            saveGoal(projectRoot, current);
            activeGoal = current;
            onEvent({ type: 'goal_blocked', goal: current });
          }
        } catch { /* objectif non persistable — finish quand même */ }
        onEvent({ type: 'goal_incomplete', reason: goalCheck.reason });
      }

      const proof = _checkFinishProof(parsed.args);
      if (!proof.ok && !_finishNudgeSent) {
        _finishNudgeSent = true;
        onEvent({ type: 'finish_rejected', reason: proof.reason });
        messages.push({
          role: 'user',
          content: `TERMINAISON SANS PREUVE : ${proof.reason}.\nRappelle finish en listant les vérifications réelles, par exemple :\n{"tool":"finish","args":{"summary":"…","checks":[{"kind":"file","path":"src/fichier.js"},{"kind":"test","command":"npm test","result":"pass","count":12}]}}\nSi le résultat d'écriture indiquait « vérification serveur » pour ces fichiers, rappelle finish sans "checks".`,
        });
        continue;
      }
      // Fin acceptée après la relance : on ne bloque pas, mais l'utilisateur doit le savoir
      if (!proof.ok) {
        onEvent({ type: 'note_user', level: 'warn', message: `Tâche terminée sans preuve de vérification : ${proof.reason}.` });
      }

      // Critères tous prouvés mais l'agent a oublié goal close : on clôture pour
      // ne pas laisser un objectif actif contaminer la tâche suivante.
      if (activeGoal && activeGoal.status === 'active') {
        try {
          activeGoal.status = 'done';
          activeGoal.closedAt = new Date().toISOString();
          activeGoal.outcome = summary.slice(0, 300);
          saveGoal(projectRoot, activeGoal);
          onEvent({ type: 'goal_done', goal: activeGoal });
        } catch { /* non bloquant */ }
      }

      onEvent({ type: 'finish', summary });
      logger.event(session.id, 'run_finish', { steps: trace.length, ..._counters(), unverified: !proof.ok, goal: activeGoal?.status ?? null });
      _cleanup();
      const result = {
        ok: true,
        summary,
        trace,
        sessionId: session.id,
        ...(proof.ok ? {} : { unverified: true }),
        ...(activeGoal ? { goal: { id: activeGoal.id, status: activeGoal.status } } : {}),
      };
      if (!isSubAgent && sessionPath) updateSession(sessionPath, { steps: trace, result, scratchpad: scratchpad.toJSON() });
      return result;
    }

    // ── Exécution ────────────────────────────────────────────────────────────
    let result;

    // Refus des outils hors périmètre (sous-agent ou mode plan). Le modèle est
    // informé de la liste autorisée pour qu'il se corrige à l'étape suivante.
    if (outOfScope) {
      result = {
        ok: false,
        error: `OUTIL_HORS_PERIMETRE: "${parsed.tool}" n'est pas autorisé pour ce rôle. ` +
               `Outils disponibles : ${[...strictTools].join(', ')}`,
      };
      entry.result = result;
      _lastFailure = { tool: parsed.tool, error: 'OUTIL_HORS_PERIMETRE', step };
      onEvent({ type: 'tool_blocked', step, tool: parsed.tool });
      const score = _scoreReply('OUTIL_HORS_PERIMETRE', { step });
      if (score.stop) return score.stop;
      messages.push({
        role: 'user',
        content: `OUTIL HORS PÉRIMÈTRE : ${result.error}${score.advice || ''}`,
      });
      if (step >= maxSteps) break;
      continue;
    }

    _pollRun = POLLING_TOOLS.has(parsed.tool) ? _pollRun + 1 : 0;
    if (_pollRun >= POLL_DELAY_FROM) {
      const delay = POLL_DELAYS_MS[Math.min(_pollRun - POLL_DELAY_FROM, POLL_DELAYS_MS.length - 1)];
      _pollWaitMs += delay;
      await (config._sleep || _pause)(delay, signal);
      if (signal?.aborted) { step -= 1; continue; } // le début de boucle traite l'annulation
    }

    try {
      // Cache read_file : réutilise le résultat seulement si le message portant ce
      // résultat est encore dans la fenêtre glissante et que le fichier n'a pas changé.
      if (parsed.tool === TOOLS.READ_FILE && parsed.args?.path) {
        result = await dispatch(parsed.tool, parsed.args, guard, config, onEvent, projectRoot, mcpRegistry);
        if (result.ok) {
          const cacheKey  = _readCacheKey(parsed.args);
          const cached    = _readCache.get(cacheKey);
          const hash      = crypto.createHash('sha1').update(String(result.content)).digest('hex');
          const visibleFrom = _compaction?.from ?? 0;
          if (cached && cached.hash === hash && cached.index >= visibleFrom) {
            result = { ok: true, content: `[déjà lu à l'étape ${cached.step} — contenu identique]` };
          } else {
            _readCache.set(cacheKey, { step, hash, index: messages.length });
          }
        }
        // État de tâche : une lecture compte, et vaut vérification si le fichier a été modifié
        _reads.set(String(parsed.args.path), step);
        if (_mods.has(String(parsed.args.path))) _verified.set(String(parsed.args.path), step);
      } else {
        // Lecture groupée : chaque fichier reçoit sa part du plafond de résultat
        const multiRead = parsed.tool === TOOLS.READ_FILE && Array.isArray(parsed.args?.paths) && !parsed.args.path;
        const dispatchArgs = multiRead
          ? { ...parsed.args, _maxChars: Math.floor(resultLimit / Math.max(1, parsed.args.paths.length)) }
          : parsed.args;
        result = await dispatch(parsed.tool, dispatchArgs, guard, config, onEvent, projectRoot, mcpRegistry);
        if (multiRead && Array.isArray(result.files)) {
          for (const f of result.files.filter(file => file.ok)) {
            _reads.set(String(f.path), step);
            if (_mods.has(String(f.path))) _verified.set(String(f.path), step);
          }
        }
        // Invalider le cache si le fichier vient d'être modifié
        if (result.ok && parsed.args?.path &&
            (parsed.tool === TOOLS.WRITE_FILE || parsed.tool === TOOLS.REPLACE_CODE ||
             parsed.tool === TOOLS.DELETE_FILE || parsed.tool === TOOLS.MOVE_FILE)) {
          _invalidateReadCache(parsed.args.path);
          // move_file écrase la destination — invalider aussi son entrée en cache
          if (parsed.tool === TOOLS.MOVE_FILE && parsed.args.dest) {
            _invalidateReadCache(parsed.args.dest);
          }
        }
        // batch_replace et fix_loop peuvent toucher n'importe quel fichier — vider tout le cache
        const written = _resultWrites(parsed.tool, result);
        if (written.length > 0 || (result.ok && parsed.tool === TOOLS.BATCH_REPLACE)) {
          _readCache.clear();
          for (const filePath of written) {
            _mods.set(filePath, step);
            _verified.delete(filePath);
          }
        }
      }
    } catch (err) {
      result = { ok: false, error: err.message };
    }

    // ── Mise à jour de l'état de tâche ───────────────────────────────────────
    if (result.ok) {
      if ((parsed.tool === TOOLS.WRITE_FILE || parsed.tool === TOOLS.REPLACE_CODE ||
           parsed.tool === TOOLS.DELETE_FILE || parsed.tool === TOOLS.MOVE_FILE) && parsed.args?.path) {
        _mods.set(String(parsed.args.path), step);
        _verified.delete(String(parsed.args.path)); // doit être relu après modification
      }
      if (parsed.tool === TOOLS.PLAN && parsed.args?.objective) {
        _planObjective = String(parsed.args.objective).slice(0, 120);
      }
      if (parsed.tool === TOOLS.GOAL && result.goal) {
        activeGoal = result.goal;
      }
    } else if (!parsed.error) {
      _lastFailure = { tool: parsed.tool, error: String(result.error || 'ERREUR'), step };
    }

    // Preuve serveur : on relit le fichier écrit et on l'atteste (hash + lignes).
    // Le modèle n'a plus besoin d'un tour de read_file pour « vérifier ».
    if (result.ok && parsed.args?.path &&
        (parsed.tool === TOOLS.WRITE_FILE || parsed.tool === TOOLS.REPLACE_CODE)) {
      const attestation = _attestWrite(parsed.args.path, step);
      if (attestation) {
        entry.verified = attestation;
        _verified.set(String(parsed.args.path), step);
      }
    }

    const reported = _resultWrites(parsed.tool, result);
    if (reported.length > 0) {
      entry.verifiedFiles = reported.map(filePath => _attestWrite(filePath, step)).filter(Boolean);
      for (const proof of entry.verifiedFiles) _verified.set(proof.path, step);
    }

    // Le modèle a inventé un nom d'outil : lui donner la carte des familles plutôt
    // qu'un simple refus, sinon un petit modèle répète le même nom.
    if (!result.ok && String(result.error || '').startsWith('OUTIL_INCONNU')) {
      result = {
        ok: false,
        error: `${result.error} — familles disponibles : ${describeFamilies(activeToolNames)}`,
      };
    }

    // Tronquer les résultats longs avant injection dans les messages.
    // Si le résultat a un champ `content` (read_file), on le tronque dedans.
    // Pour les outils sans `content` (search_grep, list_dir, git_diff…),
    // on tronque le JSON sérialisé global pour éviter de saturer la fenêtre LLM.
    let resultForContext;
    if (result.ok) {
      if (result.content != null) {
        resultForContext = { ...result, content: _truncateResult(result.content, resultLimit) };
        // Sans cette consigne, le modèle conclut que la fin du fichier n'existe pas
        if (parsed.tool === TOOLS.READ_FILE && resultForContext.content !== result.content) {
          const shownLines = String(result.content).slice(0, resultLimit).split('\n').length;
          const header = result.start_line != null ? 1 : 0; // ligne « [Lignes x–y] »
          const next = (result.start_line ?? 1) + shownLines - 1 - header;
          resultForContext.content += `\nPour lire la suite : read_file avec "start_line": ${next} (${result.total_lines} lignes au total).`;
        }
      } else if (parsed.tool === TOOLS.SEARCH_GREP && Array.isArray(result.matches)) {
        // Texte groupé par fichier (ADR-045) ; la trace et l'UI gardent le résultat structuré
        resultForContext = _truncateResult(formatGrepMatches(result.matches), resultLimit);
      } else if (typeof result.stdout === 'string') {
        // Un lanceur écrit son bilan et ses échecs à la fin : couper au milieu, pas à la fin
        resultForContext = { ...result, stdout: _keepEnds(result.stdout, resultLimit) };
      } else {
        const serialized = JSON.stringify(result);
        if (serialized.length > resultLimit) {
          const kept    = serialized.slice(0, resultLimit);
          const omitted = serialized.length - resultLimit;
          resultForContext = `${kept}\n[… tronqué — ${omitted} caractères omis]`;
        } else {
          resultForContext = result;
        }
      }
    } else {
      resultForContext = result;
    }

    entry.result = result;
    // Chaque échec d'outil est journalisé : c'est la seule trace exploitable après coup.
    if (!result.ok) {
      logger.warn('tool', 'échec', {
        tool: parsed.tool, step, error: String(result.error || '').slice(0, 300),
      });
    }
    onEvent({ type: 'tool_result', step, result });

    // Retourner le résultat + rappel d'étape pour que le LLM sache quand s'arrêter
    const remaining = maxSteps - step;
    let resultMsg = result.ok
      ? `Résultat : ${typeof resultForContext === 'string' ? resultForContext : JSON.stringify(resultForContext)}`
      : _failureMessage(result, resultLimit);

    // L'objectif vient de changer : rappeler le bloc pour que le petit modèle
    // n'oublie pas les critères restants (create/close/block/plan uniquement).
    const goalAction = String(parsed.args?.action || '');
    if (parsed.tool === TOOLS.GOAL && result.ok && result.block
        && (result.notify || ['close', 'block', 'plan'].includes(goalAction))) {
      resultMsg += `\n\nOBJECTIF :\n${result.block}`;
    }

    // Vérification après écriture : le serveur a déjà relu et hashé le fichier.
    // On l'annonce pour éviter un tour de read_file inutile ; les nudges utiles restent.
    if (result.ok && parsed.args?.path &&
        (parsed.tool === TOOLS.WRITE_FILE || parsed.tool === TOOLS.REPLACE_CODE)) {
      if (entry.verified) {
        resultMsg += `\n\n[vérification serveur : ${entry.verified.path} relu, sha1 ${entry.verified.sha1}, ${entry.verified.lines} lignes — inutile de le relire]`;
      }

      // Nudge tests : si le fichier modifié est un fichier de code ET que le projet a
      // réellement une suite de tests (sinon on réclame un outil qui échouera).
      const CODE_EXTS = ['.js', '.ts', '.jsx', '.tsx', '.mjs', '.cjs', '.py', '.go', '.rs', '.rb', '.java', '.cs', '.cpp', '.c', '.php'];
      const ext = path.extname(parsed.args.path).toLowerCase();
      if (CODE_EXTS.includes(ext) && activeToolNames.includes('run_tests') && _projectHasTests(projectRoot)) {
        resultMsg += '\n\n🧪 TESTS : appelle run_tests pour vérifier que les modifications ne cassent pas la suite.';
      }

      // Avertissement secrets : le LLM a peut-être écrit un secret dans le fichier
      if (result.secretWarnings?.length) {
        const warns = result.secretWarnings.map(w => `ligne ${w.line} (${w.label})`).join(', ');
        resultMsg += `\n\n⚠️ SECRET POTENTIEL DÉTECTÉ dans le fichier écrit : ${warns}. Vérifie que ce n'est pas une vraie clé API ou un mot de passe.`;
      }
    }

    if (entry.verifiedFiles?.length) {
      resultMsg += `\n\n[vérification serveur : ${entry.verifiedFiles.length} fichier(s) relus après modification — inutile de les relire]`;
    }

    // Nudge TDD : avancer la phase selon le résultat de run_tests
    if (tddMode && parsed.tool === TOOLS.RUN_TESTS) {
      if (tddPhase === TDD_PHASES.RED) {
        if (result.ok && result.exitCode === 0) {
          resultMsg += '\n\n🔴 TDD RED : tous les tests passent déjà — tes assertions sont trop faibles. Renforce-les ou ajoute des cas qui échouent.';
        } else {
          resultMsg += '\n\n✅ Phase RED validée — les tests échouent comme prévu. Passe à GREEN : écris le code minimal pour les faire passer (ne modifie pas le test).';
          tddPhase = TDD_PHASES.GREEN;
          onEvent({ type: 'tdd_phase', phase: TDD_PHASES.GREEN });
        }
      } else if (tddPhase === TDD_PHASES.GREEN) {
        if (result.ok && result.exitCode === 0) {
          resultMsg += '\n\n🟢 Phase GREEN validée — tous les tests passent. Tu peux appeler finish ou passer à REFACTOR pour améliorer le code sans changer le comportement.';
          tddPhase = TDD_PHASES.REFACTOR;
          onEvent({ type: 'tdd_phase', phase: TDD_PHASES.REFACTOR });
        } else {
          resultMsg += '\n\n🔴 Tests encore rouges. Modifie UNIQUEMENT le fichier SOURCE — ne touche pas au fichier de test.';
        }
      } else if (tddPhase === TDD_PHASES.REFACTOR) {
        if (result.ok && result.exitCode === 0) {
          resultMsg += '\n\n✅ Tests verts après refactoring. Continue à améliorer ou appelle finish.';
        } else {
          resultMsg += '\n\n⚠️ TDD REFACTOR : un test vient de casser. Appelle restore_file immédiatement — ne modifie pas le test pour le faire passer.';
        }
      }
    }

    // Guidage explicite sur BLOC_INTROUVABLE : le modèle doit relire avant de retenter.
    if (!result.ok && typeof result.error === 'string' &&
        result.error.includes('BLOC_INTROUVABLE') && parsed.args?.path) {
      resultMsg += `\n\n→ Relis le fichier entier avec read_file { "path": "${parsed.args.path}" }, puis copie le bloc exact avant de retenter replace_code.`;
    }

    // Détection de boucle : le résultat compte, relancer un test après une correction n'en
    // est pas une, puisque sa sortie change.
    if (POLLING_TOOLS.has(parsed.tool)) {
      _repeat = { signature: '', count: 0 };
    } else {
      const signature = crypto.createHash('sha1')
        .update(JSON.stringify([parsed.tool, parsed.args, result]))
        .digest('hex');
      _repeat = { signature, count: signature === _repeat.signature ? _repeat.count + 1 : 1 };
      if (_repeat.count >= LOOP_STOP_AT) {
        return _stopRun('BOUCLE_DÉTECTÉE', `Tâche arrêtée : ${parsed.tool} a été répété ${_repeat.count} fois sans aucun changement.`);
      }
      if (_repeat.count === LOOP_WARN_AT) {
        resultMsg += `\n\n⚠️ BOUCLE : ce même appel a donné ${LOOP_WARN_AT} fois le même résultat. Le répéter ne changera rien : change d'approche, ou appelle finish en expliquant ce qui bloque.`;
      }
    }

    if (_pollRun >= POLL_STOP_AT) {
      return _stopRun('ATTENTE_SANS_FIN', `Tâche arrêtée : ${_pollRun} consultations d'affilée sans autre action.`);
    }
    if (_pollRun === POLL_WARN_AT) {
      resultMsg += `\n\n⚠️ ATTENTE : ${_pollRun} consultations d'affilée. Si rien ne démarre, lis la sortie une fois, corrige la cause, ou appelle finish en expliquant ce qui bloque.`;
    }

    const writes = _recordWrites(parsed, entry, result, step);
    const sameFailures = _countFailure(parsed, result);
    if (sameFailures >= SAME_FAILURE_STOP_AT) {
      return _stopRun('ÉCHEC_RÉPÉTÉ', `Tâche arrêtée : ${parsed.tool} a échoué ${sameFailures} fois de la même façon malgré les modifications.`);
    }
    if (sameFailures === SAME_FAILURE_WARN_AT) {
      resultMsg += `\n\n⚠️ ÉCHEC RÉPÉTÉ : ${parsed.tool} échoue pour la ${sameFailures}e fois de la même façon malgré tes changements. Relis l'erreur et le fichier qu'elle désigne avant de modifier à nouveau, ou appelle finish en expliquant ce qui bloque.`;
    }

    // Stagnation : mesure le progrès, pas la répétition. Les outils d'attente et de dialogue
    // ne disent rien de l'avancement : ils ne comptent ni pour ni contre, sauf un appel de
    // dialogue rejoué à l'identique.
    const neutralTool = STAGNATION_NEUTRAL.has(parsed.tool);
    if (!POLLING_TOOLS.has(parsed.tool) && (!neutralTool || _repeatedNeutral(parsed, result))) {
      if (!neutralTool && _madeProgress(parsed, result, writes)) {
        _stagnation = 0;
      } else {
        _stagnation++;
        if (_stagnation >= STAGNATION_STOP_AT) {
          _stagnationStops++;
          const tried = [...new Set(trace.slice(-STAGNATION_STOP_AT).map(e => e.tool).filter(Boolean))].join(', ');
          return _stopRun('STAGNATION_DÉTECTÉE', `Tâche arrêtée : ${_stagnation} étapes consécutives sans progrès (outils essayés : ${tried}).`);
        }
        if (_stagnation === STAGNATION_WARN_AT) {
          const failure = _lastFailure ? ` Dernier échec : ${_lastFailure.tool} (${_lastFailure.error}).` : '';
          resultMsg += `

⚠️ STAGNATION : ${STAGNATION_WARN_AT} étapes sans progrès (aucun contenu de fichier inédit, aucun test vert, aucun résultat nouveau).${failure} Change d'approche : relis le fichier concerné en entier, élargis la recherche, ou appelle finish en expliquant ce qui bloque.`;
        }
      }
    }

    // Plafond proche : laisser au modèle le temps de conclure plutôt que le couper net
    if (!_budgetWarned && maxTaskTokens > 0 && config._taskTokens.used >= maxTaskTokens * 0.8) {
      _budgetWarned = true;
      onEvent({ type: 'note_user', level: 'warn', message: `80 % du plafond de ${maxTaskTokens} tokens est consommé.` });
      resultMsg += '\n\n⚠️ BUDGET : le plafond de tokens est presque atteint. Termine ce qui est en cours et appelle finish.';
    }

    if (remaining <= 3) {
      resultMsg += `\n\nURGENT : il te reste ${remaining} étape(s). Tu DOIS appeler finish maintenant avec ce que tu sais.`;
      resultMsg += _stateSuffix();
    } else if (remaining <= 5) {
      resultMsg += `\n\n[Étape ${step}/${maxSteps} — ⚠️ ${remaining} étapes restantes — prévois le finish]${_stateSuffix()}`;
    } else {
      resultMsg += `\n\n[Étape ${step}/${maxSteps} — ${remaining} restantes]${_stateSuffix()}`;
    }

    if (activeGoal && !_goalBudgetWarned && shouldWarnBudget(activeGoal, step)) {
      _goalBudgetWarned = true;
      onEvent({ type: 'goal_budget_warning', goal: activeGoal, steps: step });
      resultMsg += `\n\nBUDGET : ${step}/${activeGoal.budget.maxSteps} étapes consommées. Termine les critères restants ou appelle goal block avec la raison.`;
    }

    messages.push({ role: 'user', content: resultMsg });
  }

  _cleanup();

  if (activeGoal) {
    try {
      activeGoal.status = 'blocked';
      activeGoal.blockReason = 'budget d\'étapes épuisé';
      saveGoal(projectRoot, activeGoal);
      onEvent({ type: 'goal_blocked', goal: activeGoal });
    } catch { /* objectif non persistable */ }
  }

  logger.event(session.id, 'run_max_steps', { steps: trace.length, maxSteps, ..._counters() });
  const failResult = { ok: false, error: 'MAX_STEPS_ATTEINT', message: `Limite de ${maxSteps} étapes atteinte avant la fin de la tâche.`, trace, sessionId: session.id };
  if (!isSubAgent && sessionPath) updateSession(sessionPath, { steps: trace, result: failResult, scratchpad: scratchpad.toJSON() });
  return failResult;
}

module.exports = { runAgent };
