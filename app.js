/*
 * Trajectoire — roadmaps d'objectifs.
 *
 * Un objectif est un petit graphe orienté :
 *   'start' (état initial, en bas) → étapes intermédiaires → 'goal' (objectif, en haut)
 * Les étapes sont reliées par des arêtes [de, vers]. Les données sont enregistrées
 * sur le serveur, dans le compte de l'utilisateur (e-mail + mot de passe).
 */

const LEGACY_KEY = 'trajectoire.v1'; // données locales d'avant les comptes : importées à la connexion
const START = 'start';
const GOAL = 'goal';

const $ = (sel) => document.querySelector(sel);
const board = $('#board');
const canvas = $('#canvas');
const goalList = $('#goalList');
const empty = $('#empty');
const addBubbleBtn = $('#addBubble');

const emptyState = () => ({ goals: [], currentId: null });
let state = emptyState();
let signedIn = false;

/* ---------- Persistance (serveur, par compte) ---------- */

async function api(method, url, body, { keepalive = false } = {}) {
  const headers = { 'X-Requested-With': 'trajectoire' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  try {
    const res = await fetch(url, {
      method, headers, keepalive, credentials: 'same-origin',
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let data = null;
    try { data = await res.json(); } catch {}
    return { ok: res.ok, status: res.status, data };
  } catch {
    return { ok: false, status: 0, data: null };
  }
}

let saveTimer = 0;
let dirty = false;

/** Enregistre (regroupé : une requête par demi-seconde au plus). */
function save() {
  if (!signedIn) return;
  dirty = true;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushSave, 500);
}

async function flushSave(keepalive = false) {
  clearTimeout(saveTimer);
  if (!dirty || !signedIn) return;
  dirty = false;
  const res = await api('PUT', '/api/state', state, { keepalive });
  if (res.ok) return;
  if (res.status === 401) { sessionExpired(); return; }
  dirty = true;
  flash('Enregistrement impossible pour l’instant : nouvel essai dans quelques secondes');
  saveTimer = setTimeout(flushSave, 4000);
}

// En quittant la page ou en changeant d'onglet : on n'attend pas le délai.
window.addEventListener('pagehide', () => flushSave(true));
document.addEventListener('visibilitychange', () => { if (document.hidden) flushSave(true); });

const uid = (prefix) => prefix + Math.random().toString(36).slice(2, 10);
const current = () => state.goals.find((g) => g.id === state.currentId) || null;

function touch(g) {
  g.updatedAt = Date.now();
  const undone = enforcePaths(g);
  if (undone) {
    flash(undone === 1
      ? 'Une bulle n’est plus validée : plus aucun chemin validé n’y mène'
      : `${undone} bulles ne sont plus validées : plus aucun chemin validé n’y mène`);
  }
  save();
}

/* ---------- Objectifs ---------- */

function createGoal() {
  const g = {
    id: uid('g'),
    title: '',
    initial: '',
    steps: {},
    edges: [[START, GOAL]],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  state.goals.unshift(g);
  state.currentId = g.id;
  save();
  closeMenu();
  closeProfile();
  renderAll();
  focusNode(GOAL);
}

function selectGoal(id) {
  selectedId = null;
  state.currentId = id;
  save();
  closeMenu();
  closeProfile();
  renderAll();
}

function deleteGoal(id) {
  const g = state.goals.find((x) => x.id === id);
  if (!g) return;
  const name = g.title.trim() || 'cet objectif sans titre';
  if (!confirm(`Supprimer « ${name} » ?`)) return;
  state.goals = state.goals.filter((x) => x.id !== id);
  if (state.currentId === id) state.currentId = state.goals[0]?.id ?? null;
  save();
  renderAll();
}

/* ---------- Graphe ---------- */

const succ = (g, id) => g.edges.filter((e) => e[0] === id).map((e) => e[1]);
const pred = (g, id) => g.edges.filter((e) => e[1] === id).map((e) => e[0]);
const hasEdge = (g, a, b) => g.edges.some((e) => e[0] === a && e[1] === b);

const nodeData = (g, id) => (id === START ? null : id === GOAL ? g : g.steps[id]);

/** Bulles qu'on peut valider : celles où arrive une flèche partie de l'état initial
 *  ou d'une bulle validée elle-même atteinte ainsi — un chemin continu de validations. */
function validable(g) {
  const ok = new Set();
  const seen = new Set([START]);
  const queue = [START];
  while (queue.length) {
    for (const b of succ(g, queue.shift())) {
      ok.add(b);
      if (!seen.has(b) && nodeData(g, b)?.done) { seen.add(b); queue.push(b); }
    }
  }
  return ok;
}

/** Dévalide les bulles qui n'ont plus de chemin validé jusqu'à elles. Renvoie leur nombre. */
function enforcePaths(g) {
  const ok = validable(g);
  let n = 0;
  for (const id of [...Object.keys(g.steps), GOAL]) {
    const d = nodeData(g, id);
    if (d?.done && !ok.has(id)) { d.done = false; n++; }
  }
  return n;
}

function addEdge(g, a, b) {
  if (a !== b && !hasEdge(g, a, b)) g.edges.push([a, b]);
}

function dedupeEdges(g) {
  const seen = new Set();
  g.edges = g.edges.filter(([a, b]) => {
    const k = a + '>' + b;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function reachable(g, from, to) {
  const seen = new Set([from]);
  const stack = [from];
  while (stack.length) {
    for (const s of succ(g, stack.pop())) {
      if (s === to) return true;
      if (!seen.has(s)) { seen.add(s); stack.push(s); }
    }
  }
  return false;
}

function newStep(g, x = 0, y = 0) {
  const id = uid('s');
  g.steps[id] = { id, text: '', x, y };
  return id;
}

/** Nettoie un objectif (données anciennes ou abîmées) : retire les liens invalides ou en double. */
function normalize(g) {
  for (const s of Object.values(g.steps)) {
    if ('k' in s) {
      const k = Number(s.k);
      if (!Number.isFinite(k) || Math.abs(k - 1) < 1e-3) delete s.k;
      else s.k = Math.round(Math.min(K_MAX, Math.max(K_MIN, k)) * 100) / 100;
    }
  }
  const ids = new Set([START, GOAL, ...Object.keys(g.steps)]);
  g.edges = (g.edges || []).filter(([a, b]) =>
    ids.has(a) && ids.has(b) && a !== b && a !== GOAL && b !== START);
  dedupeEdges(g);
}

/** Supprime x et reconnecte ses prédécesseurs à ses successeurs si besoin. */
function removeStep(g, x) {
  const P = pred(g, x);
  const S = succ(g, x);
  g.edges = g.edges.filter(([a, b]) => a !== x && b !== x);
  delete g.steps[x];
  for (const p of P) for (const s of S) if (!reachable(g, p, s)) addEdge(g, p, s);
}

/* ---------- Mise en page ---------- */

/** Rangée = plus long chemin jusqu'à l'objectif (l'objectif en haut, ses prérequis juste en dessous…). */
function computeRows(g) {
  const stepIds = Object.keys(g.steps);
  const depth = { [GOAL]: 0 };
  const visiting = new Set();
  const depthOf = (id) => {
    if (id in depth) return depth[id];
    if (visiting.has(id)) return 0; // garde-fou anti-boucle
    visiting.add(id);
    const outs = succ(g, id).filter((s) => s !== START);
    const d = outs.length ? Math.max(...outs.map(depthOf)) + 1 : 1;
    visiting.delete(id);
    return (depth[id] = Math.max(1, d));
  };
  stepIds.forEach((id) => depthOf(id));

  const maxDepth = stepIds.reduce((m, id) => Math.max(m, depth[id]), 0);
  const top = maxDepth + 1;

  const rows = Array.from({ length: top + 1 }, () => []);
  rows[0].push(START);
  stepIds.forEach((id) => rows[top - depth[id]].push(id));
  rows[top].push(GOAL);

  // De haut en bas : chaque étape se place sous les bulles qu'elle vise (moins de croisements).
  const slot = { [GOAL]: 0 };
  for (let L = top - 1; L >= 1; L--) {
    const key = (id) => {
      const ss = succ(g, id).filter((s) => s in slot);
      return ss.length ? ss.reduce((t, s) => t + slot[s], 0) / ss.length : 0;
    };
    rows[L].sort((a, b) => key(a) - key(b));
    rows[L].forEach((id, i) => { slot[id] = i - (rows[L].length - 1) / 2; });
  }

  return { rows, top };
}

/* ---------- Rendu ---------- */

const D = 140;          // diamètre d'une étape
const R = D / 2;
// Taille choisie d'une bulle (s.k) : tout y passe à l'échelle (texte, intitulé, échéance), sauf les boutons.
const K_MIN = 0.65;     // ≈ 90 px de diamètre
const K_MAX = 2.85;     // ≈ 400 px
const stepScale = (s) => (Number.isFinite(s.k) ? Math.min(K_MAX, Math.max(K_MIN, s.k)) : 1);
const COL = D + 56;     // espacement horizontal
const GOAL_H = 110;
const START_H = 120;
const TOP_PAD = 36;
const MIN_GAP = 56;

function renderAll() {
  renderSidebar();
  renderBoard();
}

function renderSidebar() {
  goalList.innerHTML = '';
  for (const g of state.goals) {
    const item = document.createElement('div');
    item.className = 'goal-item' + (g.id === state.currentId ? ' active' : '');
    item.setAttribute('role', 'button');
    item.tabIndex = 0;
    item.dataset.id = g.id;

    const body = document.createElement('span');
    body.className = 'goal-item-body';
    const title = document.createElement('span');
    title.className = 'goal-item-title' + (g.title.trim() ? '' : ' untitled');
    title.textContent = g.title.trim() || 'Objectif sans titre';
    const meta = document.createElement('span');
    meta.className = 'goal-item-meta';
    const steps = Object.values(g.steps);
    const n = steps.length;
    const done = steps.filter((s) => s.done).length;
    const progress = document.createElement('span');
    progress.textContent = g.done ? 'Atteint' : n === 0 ? 'Aucune étape' : `${done} sur ${n} étape${n > 1 ? 's' : ''}`;
    meta.append(progress);
    if (g.deadline && !g.done) {
      const when = document.createElement('span');
      when.textContent = formatDate(g.deadline);
      meta.append(when);
    }

    const bar = document.createElement('span');
    bar.className = 'goal-item-progress';
    const fill = document.createElement('span');
    fill.style.width = (g.done ? 100 : n ? (done / n) * 100 : 0) + '%';
    bar.append(fill);

    body.append(title, meta, bar);

    const del = document.createElement('button');
    del.className = 'goal-item-delete';
    del.type = 'button';
    del.title = 'Supprimer';
    del.setAttribute('aria-label', 'Supprimer l’objectif');
    del.innerHTML = ICON_X;
    del.addEventListener('click', (e) => { e.stopPropagation(); deleteGoal(g.id); });

    item.append(body, del);
    item.addEventListener('click', () => selectGoal(g.id));
    item.addEventListener('keydown', (e) => { if (e.key === 'Enter') selectGoal(g.id); });
    goalList.append(item);
  }
}

/* Les étapes sont placées librement : x = décalage par rapport au centre, y = depuis le haut.
 * L'objectif reste en haut, l'état initial en bas (il descend si une bulle est posée plus bas). */
let layout = { cx: 0, W: 0, H: 0, goalBottom: 0, startTop: 0 };
let canValidate = new Set();

function renderBoard() {
  const g = current();
  canvas.innerHTML = '';
  empty.hidden = !!g;
  addBubbleBtn.hidden = !g;
  $('#tip').hidden = !g;
  const orb = $('#emptyOrb');
  if (!g) {
    canvas.style.width = canvas.style.height = '0px';
    applyZoom();
    if (!orb.firstChild) orb.append(makeWave(132, 132, 'trajectoire', false));
    return;
  }
  orb.textContent = '';

  const cw = board.clientWidth;
  const ch = board.clientHeight;
  if (Object.values(g.steps).some((s) => typeof s.x !== 'number' || typeof s.y !== 'number')) autoPlace(g, ch);
  if (!moving) {
    let shifted = 0;
    for (const s of Object.values(g.steps)) shifted += makeRoom(g, s.id).size;
    if (shifted) save();
  }

  // sur petit écran, l'objectif laisse la place au bouton du menu
  const goalW = Math.max(240, Math.min(400, cw - (cw <= 760 ? 128 : 48)));
  const steps = Object.values(g.steps);
  // écran étroit : l'objectif descend un peu pour laisser la place à l'aide en haut à droite
  const top = cw < 1000 ? 66 : TOP_PAD;
  const goalBottom = top + GOAL_H;
  const lowest = steps.reduce((m, s) => Math.max(m, s.y + stepSize(s).h / 2), goalBottom);
  const H = Math.max(ch, Math.round(lowest + MIN_GAP + 24 + START_H));
  const startTop = H - START_H;
  const widest = steps.reduce((m, s) => Math.max(m, Math.abs(s.x) + stepSize(s).w / 2), 0);
  const W = Math.max(cw, Math.ceil(2 * widest + 80), goalW + 48, 360);
  const cx = W / 2;

  canvas.style.width = W + 'px';
  canvas.style.height = H + 'px';
  layout = { cx, W, H, goalBottom, startTop };

  const geo = {};
  geo[GOAL] = { kind: 'goal', x: cx, top, bottom: goalBottom, w: goalW, h: GOAL_H };
  // L'état initial est un astre immense : on n'en voit que le sommet, qui sort du bas du canevas.
  const planetR = W / 2;
  geo[START] = { kind: 'start', x: cx, top: startTop, bottom: H, w: W, h: START_H, r: planetR, cy: startTop + planetR };
  for (const s of steps) geo[s.id] = stepGeo(s);
  lastGeo = geo;

  canValidate = validable(g);
  canvas.append(renderEdges(g, geo, W, H));

  canvas.append(nodeEl(g, START, geo[START], {
    label: 'État initial',
    text: g.initial,
    placeholder: 'Où j’en suis aujourd’hui…',
    actions: ['link'],
    data: null,
  }));

  const labels = stepLabels(g);
  for (const s of steps) {
    canvas.append(nodeEl(g, s.id, geo[s.id], {
      label: labels[s.id] ? `Étape ${labels[s.id]}` : 'Étape',
      text: s.text,
      placeholder: 'Étape…',
      actions: ['link', 'del'],
      data: s,
    }));
  }

  canvas.append(nodeEl(g, GOAL, geo[GOAL], {
    label: 'Objectif final',
    text: g.title,
    placeholder: 'Mon objectif…',
    actions: [],
    data: g,
  }));

  canvas.append(renderHandles(g, geo, W, H));

  // Premier affichage d'un objectif : on le cadre en hauteur si c'est un gros projet (en largeur,
  // les bulles deviendraient illisibles sur téléphone ; « Tout voir » et le pincement vont plus loin).
  if (!zoomByGoal.has(g.id)) zoomByGoal.set(g.id, clampZoom(Math.min(1, board.clientHeight / layout.H)));
  zoom = clampZoom(zoomByGoal.get(g.id)); // le projet a pu rétrécir depuis
  zoomByGoal.set(g.id, zoom);
  applyZoom();

  // À l'ouverture d'un projet, quel que soit l'écran : l'objectif final entier, centré en haut.
  if (openedGoal !== g.id) {
    openedGoal = g.id;
    showGoal();
  }
}

let openedGoal = null;

/** Défile pour que l'objectif final soit centré horizontalement et entièrement visible en haut. */
function showGoal() {
  const left = parseFloat(stage.style.marginLeft) || 0;
  board.scrollLeft = left + layout.cx * zoom - board.clientWidth / 2;
  board.scrollTop = 0;
}

function stepGeo(s) {
  const x = layout.cx + s.x;
  const { w, h, pad } = stepSize(s);
  return { kind: 'step', x, cy: s.y, w, h, pad, top: s.y - h / 2, bottom: s.y + h / 2 };
}

/* ---------- Taille des bulles d'après leur texte ----------
 * Texte court : un cercle. Sinon la bulle s'étire en pilule, juste assez pour tenir sur deux lignes ;
 * au-delà de la largeur max, elle gagne en hauteur. Tout le texte reste toujours visible. */
const LINE_H = 14.5 * 1.28;  // hauteur de ligne du texte d'une étape
const MAX_TEXT_W = 380;      // largeur de texte max d'une pilule
const sizeCache = new Map();
let measurer = null;

function textLines(text, width) {
  if (!measurer) {
    measurer = document.createElement('div');
    measurer.setAttribute('aria-hidden', 'true');
    Object.assign(measurer.style, {
      position: 'absolute', left: '-9999px', top: '0', visibility: 'hidden', pointerEvents: 'none',
      fontSize: '14.5px', fontWeight: '650', lineHeight: '1.28', // graisse d'une bulle validée : la plus large
      textAlign: 'center', overflowWrap: 'anywhere', whiteSpace: 'normal',
    });
    document.body.append(measurer);
  }
  measurer.textContent = text;
  measurer.style.width = width + 'px';
  return Math.max(1, Math.round(measurer.scrollHeight / LINE_H));
}

/** Taille affichée d'une bulle : celle que demande son texte, à l'échelle choisie. Toutes les tailles
 *  de police de la bulle suivent la même échelle (CSS --k), donc le texte se coupe pareil. */
function stepSize(s) {
  const base = baseStepSize(s);
  const k = stepScale(s);
  if (k === 1) return base;
  return { w: Math.round(base.w * k), h: Math.round(base.h * k), pad: Math.round(base.pad * k) };
}

function baseStepSize(s) {
  const text = (s.text || '').trim();
  const dl = !!s.deadline;
  if (!text) return { w: D, h: D, pad: 18 };
  const key = `${dl}|${text}`;
  const hit = sizeCache.get(key);
  if (hit) return hit;

  let size;
  const circleW = D - 36;
  if (textLines(text, circleW) <= (dl ? 2 : 3)) {
    size = { w: D, h: D, pad: 18 };
  } else {
    // plus petite largeur qui tient sur deux lignes (sinon la largeur max)
    let iw = MAX_TEXT_W;
    if (textLines(text, MAX_TEXT_W) <= 2) {
      let lo = circleW;
      let hi = MAX_TEXT_W;
      while (hi - lo > 2) {
        const mid = (lo + hi) >> 1;
        if (textLines(text, mid) <= 2) hi = mid; else lo = mid;
      }
      iw = hi + 2;
    }
    const block = textLines(text, iw) * LINE_H;
    const h = Math.max(D, Math.ceil(36 + 19 + block + (dl ? 34 : 0)));
    // marge latérale : ce que les bouts arrondis mangent à hauteur du texte, plus un peu d'air
    const rr = h / 2;
    const half = Math.min(rr, block / 2 + 4);
    const pad = Math.ceil(22 + rr - Math.sqrt(rr * rr - half * half));
    size = { w: Math.max(D, Math.ceil(iw + 2 * pad)), h, pad };
  }
  if (sizeCache.size > 500) sizeCache.clear();
  sizeCache.set(key, size);
  return size;
}

/** Donne une position aux étapes qui n'en ont pas encore (objectifs créés avant le placement libre). */
function autoPlace(g, ch) {
  const { rows, top } = computeRows(g);
  const levels = top - 1;
  const fixed = TOP_PAD + GOAL_H + levels * D + START_H;
  const gaps = levels + 1;
  const gap = Math.max(MIN_GAP, (ch - fixed) / gaps);
  const H = Math.max(ch, Math.round(fixed + gap * gaps));
  const startTop = H - START_H;
  for (let L = 1; L <= levels; L++) {
    const cy = startTop - gap - R - (L - 1) * (D + gap);
    rows[L].forEach((id, i) => {
      const s = g.steps[id];
      if (typeof s.x === 'number' && typeof s.y === 'number') return;
      s.x = Math.round((i - (rows[L].length - 1) / 2) * COL);
      s.y = Math.round(cy);
    });
  }
  save();
}

/** Numéro d'étape = plus long chemin depuis l'état initial ; lettres si plusieurs au même rang (de gauche à droite). */
function stepLabels(g) {
  const level = {};
  const visiting = new Set();
  const lv = (id) => {
    if (id === START) return 0;
    if (id in level) return level[id];
    if (visiting.has(id)) return -Infinity;
    visiting.add(id);
    const ps = pred(g, id);
    const v = ps.length ? Math.max(...ps.map(lv)) + 1 : -Infinity;
    visiting.delete(id);
    return (level[id] = v);
  };
  const groups = {};
  for (const id of Object.keys(g.steps)) {
    const L = lv(id);
    if (Number.isFinite(L) && L > 0) (groups[L] ||= []).push(id);
  }
  const labels = {};
  for (const [L, ids] of Object.entries(groups)) {
    ids.sort((a, b) => g.steps[a].x - g.steps[b].x);
    ids.forEach((id, i) => { labels[id] = ids.length > 1 ? `${L}${String.fromCharCode(65 + i)}` : `${L}`; });
  }
  return labels;
}

/** Crée une bulle libre en (px, py) dans le canevas, ou au centre de la zone visible. */
function createBubble(px, py) {
  const g = current();
  if (!g) return;
  if (px == null) {
    // centre de la zone visible, en coordonnées du canevas
    const r = canvas.getBoundingClientRect();
    const b = board.getBoundingClientRect();
    px = (b.left + board.clientWidth / 2 - r.left) / zoom;
    py = (b.top + board.clientHeight / 2 - r.top) / zoom;
  }
  const minY = layout.goalBottom + R + 16;
  const maxY = layout.startTop - R - 16;
  const clampY = (y) => Math.max(minY, maxY > minY ? Math.min(maxY, y) : y);
  const x0 = Math.round(px - layout.cx);
  const y0 = clampY(Math.round(py));

  // Cherche une place libre autour du point visé, pour ne pas poser la bulle sur une autre.
  const free = (x, y) => Object.values(g.steps).every((s) => {
    const { w, h } = stepSize(s);
    return Math.abs(s.x - x) > (w + D) / 2 + 8 || Math.abs(s.y - y) > (h + D) / 2 + 8;
  });
  let spot = { x: x0, y: y0 };
  search: for (let ring = 0; ring <= 4; ring++) {
    for (let k = 0; k < (ring ? 8 : 1); k++) {
      const a = (k / 8) * Math.PI * 2;
      const x = Math.round(x0 + Math.cos(a) * ring * (D + 16));
      const y = clampY(Math.round(y0 + Math.sin(a) * ring * (D + 16)));
      if (free(x, y)) { spot = { x, y }; break search; }
    }
  }

  const id = newStep(g, spot.x, spot.y);
  touch(g);
  renderAll();
  focusNode(id);
}

/** Point d'attache sur le bord d'un nœud, en direction de (tx, ty). */
function anchor(n, tx, ty) {
  if (n.kind === 'step') {
    // pilule (un cercle si w = h) : on suit le rayon centre → cible jusqu'au bord
    const dx = tx - n.x;
    const dy = ty - n.cy;
    const len = Math.hypot(dx, dy) || 1;
    const ux = dx / len;
    const uy = dy / len;
    const a = (n.w - n.h) / 2;
    const r = n.h / 2;
    const out = (t) => {
      const px = ux * t;
      const qx = Math.max(-a, Math.min(a, px));
      return Math.hypot(px - qx, uy * t) > r;
    };
    let lo = 0;
    let hi = a + r;
    for (let i = 0; i < 24; i++) {
      const mid = (lo + hi) / 2;
      if (out(mid)) hi = mid; else lo = mid;
    }
    return { x: n.x + ux * hi, y: n.cy + uy * hi };
  }
  if (n.kind === 'goal') return goalAnchor(n, tx, ty);
  // état initial : le bord de l'astre, en direction de la cible, sans descendre sous la partie visible
  const dx = tx - n.x;
  const dy = ty - n.cy;
  const len = Math.hypot(dx, dy) || 1;
  const p = { x: n.x + (dx / len) * n.r, y: n.cy + (dy / len) * n.r };
  const maxDepth = n.h - 18;
  if (p.y - n.top > maxDepth) {
    const xm = Math.sqrt(n.r * n.r - (n.r - maxDepth) ** 2);
    return { x: n.x + Math.sign(dx || 1) * xm, y: n.top + maxDepth };
  }
  return p;
}

/* Objectif final : les flèches arrivent n'importe où sur la moitié basse de son contour. Sous la
 * partie droite, à la verticale de la bulle de départ ; plus loin sur le côté, sur l'arrondi, jusqu'à
 * mi-hauteur (en s'arrêtant juste sous le bouton d'échéance, posé au milieu du bord droit). */
const GOAL_MAX_ANGLE = (80 * Math.PI) / 180; // depuis la verticale, vers le côté

function goalAnchor(n, tx, ty) {
  const r = n.h / 2;
  const cy = n.top + r;
  const inner = n.w / 2 - r;
  const dx = tx - n.x;
  if (Math.abs(dx) <= inner) return { x: tx, y: n.bottom };
  // sur l'arrondi : direction depuis le centre du bout arrondi, limitée à la moitié basse
  const side = Math.sign(dx);
  const ccx = n.x + side * inner;
  const ang = Math.min(GOAL_MAX_ANGLE, Math.max(0, Math.atan2(Math.abs(tx - ccx), ty - cy)));
  return { x: ccx + side * r * Math.sin(ang), y: cy + r * Math.cos(ang) };
}

function centerOf(n) {
  if (n.kind === 'step') return { x: n.x, y: n.cy };
  return { x: n.x, y: n.kind === 'goal' ? n.bottom : n.cy };
}

const NS = 'http://www.w3.org/2000/svg';
let lastGeo = {};

/** Normale sortante d'un nœud au point p : les courbes partent et arrivent perpendiculairement au bord. */
function normalAt(n, p) {
  if (n.kind === 'step') {
    const a = (n.w - n.h) / 2;
    const dx = p.x - (n.x + Math.max(-a, Math.min(a, p.x - n.x)));
    const dy = p.y - n.cy;
    const l = Math.hypot(dx, dy) || 1;
    return { x: dx / l, y: dy / l };
  }
  if (n.kind === 'goal') {
    const r = n.h / 2;
    const inner = n.w / 2 - r;
    const qx = n.x + Math.max(-inner, Math.min(inner, p.x - n.x));
    const dx = p.x - qx;
    const dy = p.y - (n.top + r);
    const l = Math.hypot(dx, dy);
    return l < 1e-6 || Math.abs(p.x - n.x) <= inner + 1e-6 ? { x: 0, y: 1 } : { x: dx / l, y: dy / l };
  }
  // état initial : normale de l'astre
  const dx = p.x - n.x;
  const dy = p.y - n.cy;
  const l = Math.hypot(dx, dy) || 1;
  return { x: dx / l, y: dy / l };
}

/** Géométrie d'une flèche a → b : départ, pointe (en léger retrait du bord) et normales aux deux bouts. */
function edgeEnds(geo, a, b) {
  const A = geo[a];
  const B = geo[b];
  if (!A || !B) return null;
  // vers l'objectif final, on vise son point d'arrivée (il dépend de la position de la bulle de départ)
  const ca = centerOf(A);
  const cb = B.kind === 'goal' ? goalAnchor(B, ca.x, ca.y) : centerOf(B);
  const p1 = anchor(A, cb.x, cb.y);
  const p2 = anchor(B, p1.x, p1.y);
  const n1 = normalAt(A, p1);
  const n2 = normalAt(B, p2);
  return { p1, tip: { x: p2.x + n2.x * 3, y: p2.y + n2.y * 3 }, n1, n2 };
}

function svgLayer(cls, W, H) {
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('class', cls);
  svg.setAttribute('width', W);
  svg.setAttribute('height', H);
  return svg;
}

/* Flèche : une courbe fluide qui finit dans une pointe effilée (base creusée). */
const HEAD_L = 10;  // longueur de la pointe
const HEAD_W = 4.6; // demi-largeur de la pointe

function makeArrow() {
  const el = document.createElementNS(NS, 'g');
  el.classList.add('edge');
  el.append(document.createElementNS(NS, 'path'), document.createElementNS(NS, 'polygon'));
  return el;
}

/** Courbe de p1 à tip. n1 / n2 : normales sortantes des bulles (n2 absent = bout libre sous le curseur). */
/** Géométrie d'une flèche : courbe de Bézier p1 → c1 → c2 → creux de la pointe. */
function curveOf(p1, tip, n1, n2) {
  const d = Math.hypot(tip.x - p1.x, tip.y - p1.y) || 1;
  const k = Math.min(110, d * 0.42);
  const c1 = n1 ? { x: p1.x + n1.x * k, y: p1.y + n1.y * k } : p1;
  let ux;
  let uy;
  let c2;
  if (n2) {
    c2 = { x: tip.x + n2.x * k, y: tip.y + n2.y * k };
    ux = -n2.x;
    uy = -n2.y;
  } else {
    const l = Math.hypot(tip.x - c1.x, tip.y - c1.y) || 1;
    ux = (tip.x - c1.x) / l;
    uy = (tip.y - c1.y) / l;
    c2 = { x: tip.x - ux * k * 0.5, y: tip.y - uy * k * 0.5 };
  }
  // le trait s'arrête dans le creux de la pointe : il ne dépasse jamais
  const end = { x: tip.x - ux * HEAD_L * 0.62, y: tip.y - uy * HEAD_L * 0.62 };
  return { c1, c2, end, ux, uy, d };
}

/** Milieu de la courbe (t = 0,5). */
function curveMid(p1, { c1, c2, end }) {
  return {
    x: (p1.x + 3 * c1.x + 3 * c2.x + end.x) / 8,
    y: (p1.y + 3 * c1.y + 3 * c2.y + end.y) / 8,
  };
}

function setArrow(el, p1, tip, n1, n2) {
  const { c1, c2, end, ux, uy } = curveOf(p1, tip, n1, n2);
  const bx = tip.x - ux * HEAD_L;
  const by = tip.y - uy * HEAD_L;
  const nx = end.x;
  const ny = end.y;
  el.querySelector('path').setAttribute('d', `M${p1.x},${p1.y} C${c1.x},${c1.y} ${c2.x},${c2.y} ${nx},${ny}`);
  el.querySelector('polygon').setAttribute('points',
    `${tip.x},${tip.y} ${bx - uy * HEAD_W},${by + ux * HEAD_W} ${nx},${ny} ${bx + uy * HEAD_W},${by - ux * HEAD_W}`);
}

function renderEdges(g, geo, W, H) {
  const svg = svgLayer('edges', W, H);
  const defs = document.createElementNS(NS, 'defs');
  svg.append(defs);
  let gi = 0;

  for (const [a, b] of g.edges) {
    const e = edgeEnds(geo, a, b);
    if (!e) continue;
    const arrow = makeArrow();
    setArrow(arrow, e.p1, e.tip, e.n1, e.n2);
    arrow.dataset.edge = `${a}>${b}`;

    // Une flèche s'allume quand sa bulle de départ est allumée : validée, ou la planète (toujours allumée).
    const src = a === START ? null : a === GOAL ? g : g.steps[a];
    const fromDone = a === START || !!src?.done;
    const pal = palettes(a === START);
    // Bulle tout juste validée : la couleur coule le long de ses flèches aval,
    // par-dessus la flèche grise qui reste dessous le temps de l'animation.
    if (riseFor && src === riseFor) {
      const base = arrow.cloneNode(true);
      delete base.dataset.edge;
      svg.append(base);
      arrow.classList.add('lit');
      arrow.querySelector('path').setAttribute('pathLength', '1');
    }
    if (fromDone) {
      const id = `iris-${gi++}`;
      const lg = document.createElementNS(NS, 'linearGradient');
      lg.id = id;
      lg.setAttribute('gradientUnits', 'userSpaceOnUse');
      lg.setAttribute('x1', e.p1.x);
      lg.setAttribute('y1', e.p1.y);
      lg.setAttribute('x2', e.tip.x);
      lg.setAttribute('y2', e.tip.y);
      [0, 0.33, 0.66, 1].forEach((offset, i) => {
        const stop = document.createElementNS(NS, 'stop');
        stop.setAttribute('offset', offset);
        stop.setAttribute('stop-color', rgba(pal[i], 1));
        lg.append(stop);
      });
      defs.append(lg);
      arrow.classList.add('done');
      arrow.querySelector('path').style.stroke = `url(#${id})`;
      const head = arrow.querySelector('polygon');
      head.style.fill = head.style.stroke = rgba(pal[3], 1);
    }
    svg.append(arrow);
  }
  return svg;
}

/* ---------- Glisser-déposer des flèches ---------- */

/** Zones de prise sur chaque pointe, au-dessus des bulles. */
function renderHandles(g, geo, W, H) {
  const svg = svgLayer('edge-handles', W, H);
  for (const [a, b] of g.edges) {
    const e = edgeEnds(geo, a, b);
    if (!e) continue;
    const tip = { x: e.tip.x + e.n2.x * 6, y: e.tip.y + e.n2.y * 6 }; // centré sur la pointe
    const c = document.createElementNS(NS, 'circle');
    c.setAttribute('class', 'tip-hit');
    c.setAttribute('cx', tip.x);
    c.setAttribute('cy', tip.y);
    c.setAttribute('r', 11);
    const title = document.createElementNS(NS, 'title');
    title.textContent = 'Glisser pour relier à une autre bulle';
    c.append(title);

    const arrow = () => canvas.querySelector(`.edges .edge[data-edge="${a}>${b}"]`);
    c.addEventListener('pointerenter', () => { if (!drag) arrow()?.classList.add('hot'); });
    c.addEventListener('pointerleave', () => { if (!drag) arrow()?.classList.remove('hot'); });
    c.addEventListener('pointerdown', (e) => { if (e.button === 0) startDrag(e, g, a, b, c); });
    svg.append(c);

    // Au milieu de la flèche : un point discret qui devient un bouton + au survol.
    const curve = curveOf(e.p1, e.tip, e.n1, e.n2);
    if (curve.d < 64) continue; // flèche trop courte : pas la place
    const mid = curveMid(e.p1, curve);
    const add = document.createElementNS(NS, 'g');
    add.setAttribute('class', 'mid-add');
    add.setAttribute('transform', `translate(${mid.x},${mid.y})`);
    add.setAttribute('role', 'button');
    add.setAttribute('aria-label', 'Ajouter une étape entre ces deux bulles');
    add.innerHTML =
      '<title>Ajouter une étape entre ces deux bulles</title>' +
      '<circle class="mid-hit" r="15"/>' +
      '<circle class="mid-dot" r="3"/>' +
      '<g class="mid-btn"><circle r="11"/><path d="M-4.5 0h9M0 -4.5v9"/></g>';
    add.addEventListener('pointerenter', () => { if (!drag) arrow()?.classList.add('hot'); });
    add.addEventListener('pointerleave', () => { if (!drag) arrow()?.classList.remove('hot'); });
    add.addEventListener('pointerdown', (ev) => { ev.preventDefault(); ev.stopPropagation(); });
    add.addEventListener('dblclick', (ev) => ev.stopPropagation());
    add.addEventListener('click', (ev) => {
      ev.stopPropagation();
      insertBetween(g, a, b, mid);
    });
    svg.append(add);
  }
  return svg;
}

/** Remplace la flèche a → b par a → nouvelle étape → b, la nouvelle bulle posée au milieu. */
function insertBetween(g, a, b, at) {
  if (!hasEdge(g, a, b)) return;
  const y = Math.round(Math.max(layout.goalBottom + R + 16, at.y));
  const id = newStep(g, Math.round(at.x - layout.cx), y);
  g.edges = g.edges.filter(([x, z]) => !(x === a && z === b));
  addEdge(g, a, id);
  addEdge(g, id, b);
  // entre deux bulles validées, l'étape ajoutée est forcément déjà franchie
  if ((a === START || nodeData(g, a)?.done) && nodeData(g, b)?.done) g.steps[id].done = true;
  makeRoom(g, id);
  touch(g);
  renderAll();
  focusNode(id);
}

/** a → c est-il un lien acceptable ? Pas vers soi-même ni l'état initial, pas de doublon, pas de boucle. */
function canLink(g, a, c) {
  return c !== a && c !== START && !hasEdge(g, a, c) && !reachable(g, c, a);
}

/** Remplace a → b par a → c. */
function retarget(g, a, b, c) {
  g.edges = g.edges.filter(([x, y]) => !(x === a && y === b));
  addEdge(g, a, c);
}

let drag = null;   // flèche en cours : déplacement d'une pointe (b défini) ou nouvelle flèche (b = null)
let moving = null; // bulle en cours de déplacement

/* ---------- Écran tactile ----------
 * iOS n'envoie pas de dblclick, et toucher un texte éditable y ouvre aussitôt le clavier.
 * Au doigt : un toucher sélectionne la bulle (ses boutons apparaissent), un nouveau toucher
 * édite son texte, deux touchers rapprochés la valident. Deux touchers dans le vide créent une bulle. */
const TAP_MS = 350;   // délai max entre les deux touchers d'un double-tap
const TAP_SLOP = 10;  // tremblement toléré (px) : au-delà, c'est un glissé
const TAP_DIST = 32;  // distance max entre les deux touchers
let lastTap = null;   // { key, time, x, y, focused }
let touchDoubleAt = -1e9;
let selectedId = null;

/** Ce toucher complète-t-il un double-tap sur `key` ? Retient sinon ce toucher comme premier. */
function takeTap(key, x, y, allow = true) {
  const now = performance.now();
  const prev = lastTap;
  const dbl = allow && prev && prev.key === key && now - prev.time < TAP_MS && Math.hypot(x - prev.x, y - prev.y) < TAP_DIST;
  lastTap = dbl ? null : { key, time: now, x, y, focused: false };
  if (dbl) touchDoubleAt = now;
  return { dbl, prev };
}

/** Bulle sélectionnée au doigt (ses boutons restent visibles). */
function selectNode(id) {
  selectedId = id;
  for (const n of canvas.querySelectorAll('.node.selected')) n.classList.remove('selected');
  if (id) canvas.querySelector(`.node[data-id="${id}"]`)?.classList.add('selected');
}

/** Toucher bref (pas un glissé) : renvoie le point de contact, ou null. */
function tapPoint(e, start) {
  if (!start || e.touches.length || e.changedTouches.length !== 1) return null;
  const p = e.changedTouches[0];
  return Math.hypot(p.clientX - start.x, p.clientY - start.y) > TAP_SLOP ? null : p;
}

const recentTouchDouble = () => performance.now() - touchDoubleAt < 700;
const hint = $('#hint');
let flashTimer = 0;

/** Message bref en bas de l'écran. */
function flash(text) {
  hint.textContent = text;
  hint.classList.add('show');
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => hint.classList.remove('show'), 2600);
}

function startDrag(e, g, a, b, el) {
  e.preventDefault();
  e.stopPropagation();
  document.activeElement?.blur?.();

  const edges = canvas.querySelector('.edges');
  if (b) edges.querySelector(`.edge[data-edge="${a}>${b}"]`)?.classList.add('ghost');
  const temp = makeArrow();
  temp.classList.add('drag');
  edges.append(temp);

  const valid = new Set();
  for (const node of canvas.querySelectorAll('.node')) {
    const c = node.dataset.id;
    if (c === b || canLink(g, a, c)) valid.add(c);
    else node.classList.add('drop-disabled');
  }

  document.body.classList.add('dragging-edge');
  drag = { g, a, b, temp, valid, target: null, overNode: false };
  try { el.setPointerCapture(e.pointerId); } catch {}
  moveDrag(e);
}

function moveDrag(e) {
  const rect = canvas.getBoundingClientRect();
  const px = (e.clientX - rect.left) / zoom;
  const py = (e.clientY - rect.top) / zoom;

  const hit = document.elementsFromPoint(e.clientX, e.clientY)
    .map((el) => el.closest?.('.node'))
    .find(Boolean);
  const c = hit?.dataset.id;
  const target = c && drag.valid.has(c) ? c : null;
  drag.overNode = !!hit;
  drag.target = target;
  canvas.querySelectorAll('.node.drop-target').forEach((n) => n.classList.remove('drop-target'));
  if (target) hit.classList.add('drop-target');

  if (target) {
    const e = edgeEnds(lastGeo, drag.a, target);
    setArrow(drag.temp, e.p1, e.tip, e.n1, e.n2);
  } else {
    const A = lastGeo[drag.a];
    const p1 = anchor(A, px, py);
    setArrow(drag.temp, p1, { x: px, y: py }, normalAt(A, p1), null);
  }

  const removing = !!drag.b && !hit;
  drag.temp.classList.toggle('remove', removing);

  if (target && target === drag.b) hint.textContent = 'Lâche pour laisser la flèche telle quelle';
  else if (target) hint.textContent = drag.b ? 'Lâche pour pointer vers cette bulle' : 'Lâche pour créer cette flèche';
  else if (hit) hint.textContent = 'Impossible ici (boucle, ou déjà relié)';
  else if (removing) hint.textContent = 'Lâche dans le vide pour supprimer cette flèche';
  else hint.textContent = 'Glisse vers une bulle pour créer une flèche';
}

function endDrag(cancel) {
  const d = drag;
  drag = null;
  document.body.classList.remove('dragging-edge');
  canvas.querySelectorAll('.drop-disabled, .drop-target')
    .forEach((n) => n.classList.remove('drop-disabled', 'drop-target'));

  let changed = false;
  if (!cancel && d.target && d.target !== d.b) {
    if (d.b) retarget(d.g, d.a, d.b, d.target);
    else addEdge(d.g, d.a, d.target);
    changed = true;
  } else if (!cancel && d.b && !d.overNode) {
    d.g.edges = d.g.edges.filter(([x, y]) => !(x === d.a && y === d.b));
    changed = true;
  }
  if (changed) touch(d.g);
  renderAll();
}

/* ---------- Déplacement des bulles ---------- */

function pressNode(e, g, id, el, t) {
  const s = g.steps[id];
  moving = { g, id, el, t, x0: e.clientX, y0: e.clientY, sx: s.x, sy: s.y, active: false, touch: e.pointerType !== 'mouse' };
}

function moveNode(e) {
  const m = moving;
  const dx = e.clientX - m.x0;
  const dy = e.clientY - m.y0;
  if (!m.active) {
    if (Math.hypot(dx, dy) < (m.touch ? TAP_SLOP : 4)) return;
    m.active = true;
    document.activeElement?.blur?.();
    m.el.classList.add('moving');
    document.body.classList.add('moving-node');
  }
  const s = m.g.steps[m.id];
  s.x = Math.round(m.sx + dx / zoom);
  s.y = Math.round(Math.max(layout.goalBottom + stepSize(s).h / 2 + 16, m.sy + dy / zoom));
  const geo = stepGeo(s);
  lastGeo[m.id] = geo;
  m.el.style.left = geo.x + 'px';
  m.el.style.top = geo.top + 'px';
  redrawEdges(m.g);
}

function redrawEdges(g) {
  canvas.querySelector('.edges')?.replaceWith(renderEdges(g, lastGeo, layout.W, layout.H));
  canvas.querySelector('.edge-handles')?.replaceWith(renderHandles(g, lastGeo, layout.W, layout.H));
}

/** Écarte horizontalement les bulles qui chevauchent `id` (et, de proche en proche, leurs voisines). */
function makeRoom(g, id) {
  const moved = new Set();
  const queue = [id];
  for (let guard = 0; queue.length && guard < 200; guard++) {
    const c = g.steps[queue.shift()];
    if (!c) continue;
    const cs = stepSize(c);
    for (const o of Object.values(g.steps)) {
      if (o === c) continue;
      const os = stepSize(o);
      const needX = (cs.w + os.w) / 2 + 16;
      const needY = (cs.h + os.h) / 2 + 8;
      const dx = o.x - c.x;
      if (Math.abs(dx) >= needX || Math.abs(o.y - c.y) >= needY) continue;
      const dir = dx > 0 || (dx === 0 && o.id > c.id) ? 1 : -1;
      o.x = Math.round(c.x + dir * needX);
      moved.add(o.id);
      queue.push(o.id);
    }
  }
  return moved;
}

/** Pendant la saisie : la bulle se redimensionne, ses voisines s'écartent et les flèches suivent. */
function resizeStep(g, id, el, { room = true } = {}) {
  const s = g.steps[id];
  const old = lastGeo[id];
  const geo = stepGeo(s);
  if (old && old.w === geo.w && old.h === geo.h) return;
  lastGeo[id] = geo;
  el.style.width = geo.w + 'px';
  el.style.height = geo.h + 'px';
  el.style.top = geo.top + 'px';
  el.style.paddingInline = geo.pad + 'px';
  const wave = el.querySelector('.wave');
  if (wave) wave.replaceChildren(makeWave(geo.w - 4, geo.h - 4, id, false));
  if (room) for (const mid of makeRoom(g, id)) {
    const mg = stepGeo(g.steps[mid]);
    lastGeo[mid] = mg;
    const mel = canvas.querySelector(`.node[data-id="${mid}"]`);
    if (mel) mel.style.left = mg.x + 'px';
  }
  redrawEdges(g);
}

/* ---------- Taille des bulles : on attrape leur bord ----------
 * N'importe où sur le contour (cercle ou pilule), sauf sur les boutons. Tirer vers l'extérieur
 * agrandit la bulle autour de son centre, vers l'intérieur la rétrécit. */
let resizing = null;
const RIM_MOUSE = 9;   // largeur de la zone attrapable, vers l'intérieur du bord (px écran)
const RIM_TOUCH = 20;  // au doigt, plus large

/** Distance (px écran) entre le point et le bord de la bulle, comptée vers l'intérieur. */
function rimDepth(e, el) {
  const r = el.getBoundingClientRect();
  const cx = r.left + r.width / 2;
  const cy = r.top + r.height / 2;
  const rad = Math.min(r.width, r.height) / 2;
  const half = Math.max(0, r.width / 2 - rad); // demi-longueur de la partie droite d'une pilule
  const dx = Math.max(0, Math.abs(e.clientX - cx) - half);
  return rad - Math.hypot(dx, e.clientY - cy);
}

function onRim(e, el) {
  const depth = rimDepth(e, el);
  return depth >= -2 && depth <= (e.pointerType === 'mouse' ? RIM_MOUSE : RIM_TOUCH);
}

function rimCursor(e, el) {
  const r = el.getBoundingClientRect();
  const a = Math.atan2(e.clientY - (r.top + r.height / 2), e.clientX - (r.left + r.width / 2));
  const oct = ((Math.round(a / (Math.PI / 4)) % 4) + 4) % 4; // 0 →, 1 ↘, 2 ↓, 3 ↙
  return ['ew-resize', 'nwse-resize', 'ns-resize', 'nesw-resize'][oct];
}

function pressRim(e, g, id, el, t) {
  const r = el.getBoundingClientRect();
  const cx = r.left + r.width / 2;
  const cy = r.top + r.height / 2;
  resizing = {
    g, id, el, t, cx, cy, x0: e.clientX, y0: e.clientY,
    d0: Math.max(8, Math.hypot(e.clientX - cx, e.clientY - cy)),
    k0: stepScale(g.steps[id]), had: 'k' in g.steps[id],
    active: false, touch: e.pointerType !== 'mouse', cursor: rimCursor(e, el),
  };
}

function moveRim(e) {
  const m = resizing;
  if (!m.active) {
    if (Math.hypot(e.clientX - m.x0, e.clientY - m.y0) < (m.touch ? TAP_SLOP : 3)) return;
    m.active = true;
    document.activeElement?.blur?.();
    m.el.classList.add('resizing', 'rim-hot');
    document.body.classList.add('resizing-node');
    document.body.style.setProperty('--rim-cursor', m.cursor);
  }
  const s = m.g.steps[m.id];
  let k = m.k0 * Math.hypot(e.clientX - m.cx, e.clientY - m.cy) / m.d0;
  k = Math.min(K_MAX, Math.max(K_MIN, k));
  if (Math.abs(k - 1) < 0.06) k = 1; // la taille normale « aimante »
  k = Math.round(k * 100) / 100;
  if (k === 1) delete s.k; else s.k = k;
  m.el.style.setProperty('--k', k);
  resizeStep(m.g, m.id, m.el, { room: false });
}

function endRim(cancel) {
  const m = resizing;
  resizing = null;
  document.body.classList.remove('resizing-node');
  m.el.classList.remove('resizing');
  if (!m.active) {
    if (!cancel && !m.touch) focusText(m.t); // simple clic sur le bord : comme un clic sur la bulle
    return;
  }
  const s = m.g.steps[m.id];
  if (cancel) {
    if (m.had) s.k = m.k0; else delete s.k;
  } else {
    // une bulle agrandie ne doit pas passer sous l'objectif final
    s.y = Math.round(Math.max(s.y, layout.goalBottom + stepSize(s).h / 2 + 16));
    makeRoom(m.g, m.id);
    touch(m.g);
  }
  renderAll();
}

function endNode(cancel) {
  const m = moving;
  moving = null;
  document.body.classList.remove('moving-node');
  if (m.active) {
    if (cancel) { m.g.steps[m.id].x = m.sx; m.g.steps[m.id].y = m.sy; }
    else { makeRoom(m.g, m.id); touch(m.g); }
    renderAll();
  } else if (!cancel && !m.touch) {
    focusText(m.t); // simple clic : édition du texte (au doigt, voir le toucher dans nodeEl)
  }
}

// Les mouvements sont suivis au niveau de la fenêtre, quel que soit l'élément saisi.
window.addEventListener('pointermove', (e) => {
  if (drag) moveDrag(e);
  else if (moving) moveNode(e);
  else if (resizing) moveRim(e);
});
window.addEventListener('pointerup', () => {
  if (drag) endDrag(false);
  else if (moving) endNode(false);
  else if (resizing) endRim(false);
});
window.addEventListener('pointercancel', () => {
  if (drag) endDrag(true);
  else if (moving) endNode(true);
  else if (resizing) endRim(true);
});
window.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (drag) endDrag(true);
  else if (moving) endNode(true);
  else if (resizing) endRim(true);
});

const ICON_X =
  '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';

const ICON_LINK =
  '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M8 13V3.5M3.5 7.5L8 3l4.5 4.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

const ACTIONS = {
  link: { cls: 'act-link', html: ICON_LINK, title: 'Glisser vers une bulle pour créer une flèche' },
  del:  { cls: 'act-del',  html: ICON_X,    title: 'Supprimer l’étape' },
};

/* ---------- Échéances ---------- */

function parseDate(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d);
}

function formatDate(iso, long = false) {
  const date = parseDate(iso);
  const opts = { day: 'numeric', month: long ? 'long' : 'short' };
  if (long || date.getFullYear() !== new Date().getFullYear()) opts.year = 'numeric';
  return new Intl.DateTimeFormat('fr-FR', opts).format(date).replace('.', '');
}

function daysUntil(iso) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return Math.round((parseDate(iso) - today) / 86400000);
}

function deadlineInfo(data) {
  const days = daysUntil(data.deadline);
  let status = 'later';
  let rel;
  if (days < 0) { status = 'overdue'; rel = `en retard de ${-days} jour${days < -1 ? 's' : ''}`; }
  else if (days === 0) { status = 'soon'; rel = 'aujourd’hui'; }
  else if (days === 1) { status = 'soon'; rel = 'demain'; }
  else { if (days <= 7) status = 'soon'; rel = `dans ${days} jours`; }
  if (data.done) status = 'done';
  return { status, title: `Échéance : ${formatDate(data.deadline, true)} — ${data.done ? 'atteint' : rel}` };
}

let riseFor = null; // bulle qui vient d'être validée : sa vague monte

function toggleDone(g, data, el) {
  const id = data === g ? GOAL : data.id;
  if (!data.done && !validable(g).has(id)) {
    // Pas de chemin validé jusqu'ici : on refuse, avec un petit refus visuel.
    el?.classList.remove('refuse');
    void el?.offsetWidth;
    el?.classList.add('refuse');
    flash(id === GOAL
      ? 'Valide d’abord un chemin d’étapes jusqu’à l’objectif'
      : 'Valide d’abord une étape qui mène à celle-ci');
    return;
  }
  data.done = !data.done;
  if (data.done) data.doneAt = Date.now();
  else delete data.doneAt;
  riseFor = data.done ? data : null;
  touch(g);
  renderAll();
  riseFor = null;
}

function openPicker(input) {
  try { input.showPicker(); } catch { input.focus(); input.click(); }
}

/* Tant que le calendrier natif est ouvert, son champ ne doit pas être reconstruit : iOS le
 * referme aussitôt. Or iOS remplit un champ vide avec la date du jour dès l'ouverture (et envoie
 * « change »), et la barre de Safari qui bouge déclenche le ResizeObserver. On enregistre donc la
 * date tout de suite, mais on ne redessine qu'à la fermeture du calendrier (blur). */
let pickerRender = false;
const pickerOpen = () => !!document.activeElement?.classList?.contains('date-input');

function renderAfterPicker() {
  if (pickerOpen()) { pickerRender = true; return true; }
  return false;
}

const ICON_CAL =
  '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><rect x="2" y="3" width="12" height="11" rx="2" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M2 6.5h12M5.5 1.5v3M10.5 1.5v3" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';

/* ---------- Vague des bulles validées ----------
 * Une surface d'eau vue de dessus : des nappes de couleur qui dérivent, et par-dessus
 * un pointillisme de points colorés dont la taille suit des ondes qui se croisent.
 * Un seul requestAnimationFrame anime toutes les bulles validées visibles. */

const WAVE_PALETTES = {
  light: [[120, 178, 255], [166, 148, 255], [242, 150, 214], [255, 190, 135], [118, 222, 205]],
  dark:  [[52, 112, 235], [112, 82, 240], [196, 70, 160], [228, 126, 62], [34, 178, 160]],
};
// La planète « état initial » : les mêmes vagues, en couleurs complémentaires.
const complement = (c) => { const k = Math.max(...c) + Math.min(...c); return c.map((v) => k - v); };
const PLANET_PALETTES = {
  light: WAVE_PALETTES.light.map(complement),
  dark: WAVE_PALETTES.dark.map(complement),
};
const darkMQ = matchMedia('(prefers-color-scheme: dark)');
const palettes = (planet) => (planet ? PLANET_PALETTES : WAVE_PALETTES)[darkMQ.matches ? 'dark' : 'light'];
const reducedMQ = matchMedia('(prefers-reduced-motion: reduce)');
const waves = new Set();
let waveRAF = 0;
let waveLast = 0;

const rgba = (c, a) => `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${a})`;
const smooth = (f) => f * f * (3 - 2 * f);

/** Couleur cyclique le long de la palette (p quelconque, boucle sur 1). */
function paletteAt(pal, p) {
  const n = pal.length;
  const q = (((p % 1) + 1) % 1) * n;
  const i = Math.floor(q);
  const f = smooth(q - i);
  const a = pal[i];
  const b = pal[(i + 1) % n];
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
}

function makeWave(w, h, seedStr, rise, { planet = false, disc = null } = {}) {
  const canvas = document.createElement('canvas');
  canvas.className = 'wave-canvas';
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);

  // Phases propres à chaque bulle, pour qu'elles ne bougent pas toutes pareil.
  let seed = 2166136261;
  for (const ch of seedStr) seed = Math.imul(seed ^ ch.charCodeAt(0), 16777619) >>> 0;
  const ph = Array.from({ length: 6 }, (_, k) => (((seed >>> (k * 5)) & 1023) / 1023) * Math.PI * 2);

  const item = { canvas, ctx: canvas.getContext('2d'), w, h, dpr, ph, planet, disc, born: rise ? performance.now() : -1e9 };
  waves.add(item);
  drawWave(item, performance.now());
  if (!waveRAF) waveRAF = requestAnimationFrame(tickWaves);
  return canvas;
}

function tickWaves(now) {
  waveRAF = 0;
  for (const it of waves) if (!it.canvas.isConnected) waves.delete(it);
  if (!waves.size) return;
  const still = reducedMQ.matches;
  if (now - waveLast >= 33) { // ~30 images/s suffisent et ménagent la batterie
    waveLast = now;
    for (const it of waves) if (!still || now - it.born < 1200) drawWave(it, now);
  }
  const animating = !still || [...waves].some((it) => now - it.born < 1200);
  if (animating) waveRAF = requestAnimationFrame(tickWaves);
}

function drawWave(it, now) {
  const { ctx, w, h, dpr, ph, disc } = it;
  // échelle des vagues : la planète est une bulle géante, ses vagues et ses points le sont aussi
  const k = disc ? Math.min(4, Math.max(1.5, disc.r / 160)) : 1;
  const pal = palettes(it.planet);
  const t = reducedMQ.matches ? 0 : now / 1000;

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  ctx.save();
  if (disc) {
    // planète : on ne peint que dans le disque
    ctx.beginPath();
    ctx.arc(disc.x, disc.y, disc.r, 0, Math.PI * 2);
    ctx.clip();
  }

  // Apparition : la couleur s'étend depuis le centre comme une goutte.
  const age = (now - it.born) / 1000;
  if (age < 1.1) {
    const k = 1 - Math.pow(1 - Math.max(0, age / 1.1), 3);
    ctx.beginPath();
    ctx.arc(w / 2, h / 2, Math.max(0.1, k * Math.hypot(w, h) / 2), 0, Math.PI * 2);
    ctx.clip();
  }

  // 1) Nappes de couleur qui dérivent lentement
  ctx.fillStyle = rgba(paletteAt(pal, 0.15 + t * 0.02), 1);
  ctx.fillRect(0, 0, w, h);
  const big = Math.max(w, h);
  for (let i = 0; i < pal.length; i++) {
    const a = t * (0.21 + i * 0.06) + ph[i];
    const x = w * (0.5 + 0.45 * Math.sin(a));
    const y = h * (0.5 + 0.45 * Math.cos(a * 0.83 + i * 1.7));
    const r = big * (0.5 + 0.14 * Math.sin(a * 1.31 + ph[5]));
    const grad = ctx.createRadialGradient(x, y, 0, x, y, r);
    grad.addColorStop(0, rgba(pal[i], 0.85));
    grad.addColorStop(0.55, rgba(pal[i], 0.3));
    grad.addColorStop(1, rgba(pal[i], 0));
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);
  }
  // voile léger : le fond s'adoucit pour que les points ressortent
  ctx.fillStyle = darkMQ.matches ? 'rgba(12,12,22,0.22)' : 'rgba(255,255,255,0.22)';
  ctx.fillRect(0, 0, w, h);

  // 2) Pointillisme : grille hexagonale de points, taille et teinte portées par des ondes croisées
  const s = 6 * k;
  const rowH = s * 0.866;
  const cx = w * (0.5 + 0.3 * Math.sin(t * 0.37 + ph[1]));
  const cy = h * (0.5 + 0.3 * Math.cos(t * 0.29 + ph[2]));
  for (let row = 0, y = rowH / 2; y < h + s; row++, y += rowH) {
    // planète : on saute les points hors du disque
    let x0 = row % 2 ? s / 2 : 0;
    let x1 = w + s;
    if (disc) {
      const dy = y - disc.y;
      if (Math.abs(dy) > disc.r + s) continue;
      const half = Math.sqrt(Math.max(0, (disc.r + s) ** 2 - dy * dy));
      x0 += Math.max(0, Math.floor((disc.x - half) / s) * s);
      x1 = Math.min(x1, disc.x + half);
    }
    for (let x = x0; x < x1; x += s) {
      let v = Math.sin((x * 0.072) / k + t * 1.25 + ph[0])
        + Math.sin((y * 0.088) / k - t * 1.0 + ph[3])
        + Math.sin(((x + y) * 0.048) / k + t * 0.66 + ph[4])
        + Math.sin((Math.hypot(x - cx, y - cy) * 0.15) / k - t * 2.1);
      v = (v + 4) / 8; // 0 → 1
      const col = paletteAt(pal, v * 1.3 + (x / w) * 0.45 + t * 0.04 + 0.35); // teinte décalée du fond
      const glint = v > 0.72 ? (v - 0.72) / 0.28 : 0; // reflets clairs sur les crêtes
      const c = [col[0] + (255 - col[0]) * glint * 0.8, col[1] + (255 - col[1]) * glint * 0.8, col[2] + (255 - col[2]) * glint * 0.8];
      ctx.fillStyle = rgba(c, 0.55 + v * 0.45);
      ctx.beginPath();
      ctx.arc(x, y, 0.6 + v * v * s * 0.5, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  ctx.restore();
}

function nodeEl(g, id, n, { label, text, placeholder, actions, data }) {
  const el = document.createElement('div');
  el.className = `node node-${n.kind}`;
  if (data?.done) el.classList.add('done');
  if (data?.deadline) el.classList.add('has-deadline');
  if (id === selectedId) el.classList.add('selected');
  el.dataset.id = id;
  el.style.left = n.x + 'px';
  el.style.top = n.top + 'px';
  if (n.w) el.style.width = n.w + 'px';
  if (n.h) el.style.height = n.h + 'px';
  if (n.pad) el.style.paddingInline = n.pad + 'px';
  if (n.kind === 'step' && data?.k) el.style.setProperty('--k', stepScale(data));

  const lab = document.createElement('div');
  lab.className = 'node-label';
  lab.textContent = label;

  const t = document.createElement('div');
  t.className = 'node-text';
  t.dataset.placeholder = placeholder;
  try { t.contentEditable = 'plaintext-only'; } catch { t.contentEditable = 'true'; }
  t.spellcheck = false;
  t.textContent = text;

  t.addEventListener('input', () => {
    if (!t.textContent.trim()) t.innerHTML = '';
    const value = t.textContent;
    if (id === GOAL) { g.title = value; renderSidebar(); }
    else if (id === START) g.initial = value;
    else { g.steps[id].text = value; resizeStep(g, id, el); }
    touch(g);
  });
  t.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === 'Escape') { e.preventDefault(); t.blur(); }
  });
  t.addEventListener('paste', (e) => {
    e.preventDefault();
    const plain = (e.clipboardData?.getData('text/plain') || '').replace(/\s+/g, ' ');
    document.execCommand('insertText', false, plain);
  });

  if (n.kind === 'start') {
    // le disque de l'astre, découpé au bas du canevas
    const clip = document.createElement('div');
    clip.className = 'planet-clip';
    clip.setAttribute('aria-hidden', 'true');
    const planet = document.createElement('div');
    planet.className = 'planet';
    planet.style.width = planet.style.height = 2 * n.r + 'px';
    // la planète est allumée : les vagues, en couleurs complémentaires (seule la partie visible est peinte)
    const wave = makeWave(n.w, n.h, 'planete', false, { planet: true, disc: { x: n.w / 2, y: n.r, r: n.r } });
    wave.classList.add('planet-wave');
    clip.append(wave, planet);
    el.append(clip);
  }
  el.append(lab, t);

  if (data) {
    // Bulle validée : une vague colorée la remplit entièrement
    if (data.done) {
      const wave = document.createElement('div');
      wave.className = 'wave';
      wave.setAttribute('aria-hidden', 'true');
      wave.append(makeWave((n.w || D) - 4, (n.h || D) - 4, id, riseFor === data));
      el.prepend(wave);
    }
    el.title = data.done ? 'Validé : double-clic pour annuler'
      : canValidate.has(id) ? 'Double-clic pour valider'
      : 'Valide d’abord un chemin jusqu’ici';
    el.setAttribute('aria-label', `${label}${data.done ? ' (validé)' : ''}`);

    // Double-clic n'importe où sur la bulle : valider / dévalider
    el.addEventListener('dblclick', (e) => {
      if (e.target.closest('button, input') || recentTouchDouble()) return;
      e.preventDefault();
      window.getSelection()?.removeAllRanges();
      document.activeElement?.blur();
      toggleDone(g, data, el);
    });

    // Échéance : sélecteur de date natif, invisible, posé exactement sur la pastille ou le bouton
    // calendrier. À la souris, le bouton l'ouvre (showPicker). Au doigt, on touche le champ
    // lui-même : c'est la seule façon fiable d'ouvrir le calendrier d'iOS.
    const input = document.createElement('input');
    input.type = 'date';
    input.className = 'date-input';
    input.tabIndex = -1;
    input.setAttribute('aria-label', data.deadline ? 'Modifier l’échéance' : 'Ajouter une échéance');
    input.value = data.deadline || '';
    input.addEventListener('change', () => {
      if ((input.value || null) === (data.deadline || null)) return;
      data.deadline = input.value || null;
      touch(g);
      if (document.activeElement === input) pickerRender = true;
      else renderAll();
    });
    input.addEventListener('blur', () => {
      if (!pickerRender) return;
      pickerRender = false;
      // après le blur, pour ne pas reconstruire le champ pendant son propre événement
      setTimeout(() => { if (!pickerOpen()) renderAll(); else pickerRender = true; });
    });

    if (data.deadline) {
      const info = deadlineInfo(data);
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = `deadline ${info.status}`;
      chip.title = info.title;
      chip.innerHTML = ICON_CAL;
      chip.append(document.createTextNode(formatDate(data.deadline)));
      const clear = document.createElement('span');
      clear.className = 'deadline-clear';
      clear.title = 'Retirer l’échéance';
      clear.textContent = '×';
      chip.append(clear);
      chip.addEventListener('mousedown', (e) => e.preventDefault());
      chip.addEventListener('click', (e) => {
        e.stopPropagation();
        if (e.target === clear) {
          data.deadline = null;
          touch(g);
          renderAll();
        } else {
          openPicker(input);
        }
      });
      const field = document.createElement('span');
      field.className = 'date-field';
      field.append(chip, input);
      el.append(field);
    } else {
      const add = document.createElement('button');
      add.type = 'button';
      add.className = 'act act-date';
      add.title = 'Ajouter une échéance';
      add.setAttribute('aria-label', 'Ajouter une échéance');
      add.innerHTML = ICON_CAL;
      add.addEventListener('mousedown', (e) => e.preventDefault());
      add.addEventListener('click', (e) => { e.stopPropagation(); openPicker(input); });
      input.classList.add('at-act');
      el.append(add, input);
    }
  }

  for (const key of actions) {
    const a = ACTIONS[key];
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `act ${a.cls}`;
    b.title = a.title;
    b.setAttribute('aria-label', a.title);
    b.innerHTML = a.html;
    b.addEventListener('mousedown', (e) => e.preventDefault()); // garde le focus stable
    if (key === 'link') {
      b.addEventListener('pointerdown', (e) => { if (e.button === 0) startDrag(e, g, id, null, b); });
    }
    if (key === 'del') {
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        const txt = g.steps[id].text.trim();
        if (txt && !confirm(`Supprimer l’étape « ${txt} » ?`)) return;
        removeStep(g, id);
        touch(g);
        renderAll();
      });
    }
    el.append(b);
  }

  if (n.kind === 'step') {
    // Glisser la bulle la déplace ; un simple clic met le texte en édition.
    const editing = (e) => t.contains(e.target) && document.activeElement === t;
    el.addEventListener('mousedown', (e) => {
      if (e.target.closest('button, input')) return;
      if (e.detail >= 2 || !editing(e)) e.preventDefault(); // pas de sélection de mot au double-clic
    });
    el.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || e.target.closest('button, input')) return;
      if (onRim(e, el)) { pressRim(e, g, id, el, t); return; }
      if (editing(e)) return;
      pressNode(e, g, id, el, t);
    });
    // À la souris, le bord s'éclaire et le curseur l'annonce : on peut l'attraper pour redimensionner.
    el.addEventListener('pointermove', (e) => {
      if (e.pointerType !== 'mouse' || moving || drag || resizing) return;
      const hot = !e.target.closest('button, input') && onRim(e, el);
      el.classList.toggle('rim-hot', hot);
      el.style.cursor = hot ? rimCursor(e, el) : '';
    });
    el.addEventListener('pointerleave', () => {
      if (resizing?.el === el) return;
      el.classList.remove('rim-hot');
      el.style.cursor = '';
    });
  } else {
    // Cliquer n'importe où dans le nœud met le texte en édition.
    el.addEventListener('mousedown', (e) => {
      if (e.target.closest('button, input')) return;
      if (data && e.detail >= 2) { e.preventDefault(); return; }
      if (e.target === el || e.target === lab) { e.preventDefault(); focusText(t); }
    });
  }

  // Au doigt (voir « Écran tactile ») : sélectionner, éditer, valider par double-tap.
  let touchStart = null;
  el.addEventListener('touchstart', (e) => {
    const p = e.touches[0];
    touchStart = e.touches.length === 1 && !e.target.closest('button, input') ? { x: p.clientX, y: p.clientY } : null;
  }, { passive: true });
  el.addEventListener('touchend', (e) => {
    const p = tapPoint(e, touchStart);
    touchStart = null;
    if (!p) return;
    const editingNow = document.activeElement === t;
    // Pendant l'édition, deux touchers rapides sélectionnent un mot (iOS) : on ne valide que si
    // le premier toucher est celui qui vient d'ouvrir l'édition.
    const { dbl, prev } = takeTap(id, p.clientX, p.clientY, !!data);
    if (dbl && (!editingNow || prev.focused)) {
      e.preventDefault();
      t.blur();
      window.getSelection()?.removeAllRanges();
      selectNode(null);
      toggleDone(g, data, el);
      return;
    }
    if (editingNow && t.contains(e.target)) return; // curseur placé par iOS
    e.preventDefault(); // pas de clavier, de clic ni de zoom natifs : on décide
    if (!data || selectedId === id) {
      focusText(t);
      lastTap.focused = true;
    } else {
      document.activeElement?.blur?.();
      selectNode(id);
    }
  }, { passive: false });

  return el;
}

function focusText(t) {
  t.focus();
  const range = document.createRange();
  range.selectNodeContents(t);
  range.collapse(false);
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
}

function focusNode(id) {
  const t = canvas.querySelector(`.node[data-id="${id}"] .node-text`);
  if (!t) return;
  t.closest('.node').scrollIntoView({ block: 'nearest', inline: 'nearest' });
  focusText(t);
}

/* ---------- Zoom ----------
 * Le canevas garde ses coordonnées ; il est mis à l'échelle dans une « scène » dont la taille
 * suit le zoom (pour que le défilement reste juste) et qui se centre quand elle est plus petite que l'écran. */
const stage = $('#stage');
const zoomBox = $('#zoom');
const zoomLabel = $('#zoomReset');
const ZOOM_MIN = 0.1;
const ZOOM_MAX = 1.6;
const zoomByGoal = new Map();
let zoom = 1;
let zoomAnim = 0;

/** Dézoom max : jusqu'à voir tout le projet, en hauteur ET en largeur (sur téléphone, c'est
 *  souvent la largeur qui déborde). La planète reste posée en bas. Un projet qui tient déjà
 *  à l'écran ne se dézoome pas. */
const minZoom = () => (layout.H
  ? Math.min(1, Math.max(ZOOM_MIN, Math.min(board.clientHeight / layout.H, board.clientWidth / layout.W)))
  : ZOOM_MIN);
const clampZoom = (z) => Math.min(ZOOM_MAX, Math.max(minZoom(), z));

/** Zoom qui fait tenir tout l'objectif à l'écran (jamais au-delà de 100 %). */
function fitZoom() {
  return clampZoom(Math.min(1, board.clientWidth / layout.W, board.clientHeight / layout.H));
}

function applyZoom() {
  const g = current();
  zoomBox.hidden = !g;
  if (!g) {
    stage.style.cssText = '';
    canvas.style.transform = '';
    board.style.backgroundSize = board.style.backgroundPosition = '';
    return;
  }
  const sw = layout.W * zoom;
  const sh = layout.H * zoom;
  stage.style.width = sw + 'px';
  stage.style.height = sh + 'px';
  stage.style.marginLeft = Math.max(0, (board.clientWidth - sw) / 2) + 'px';
  // posée sur le bas de l'écran : l'astre sort toujours du bord, jamais d'arc qui flotte
  stage.style.marginTop = Math.max(0, board.clientHeight - sh) + 'px';
  canvas.style.transform = zoom === 1 ? '' : `scale(${zoom})`;
  // la trame de points suit le zoom : on sent qu'on s'éloigne
  let dot = 22 * zoom;
  while (dot < 14) dot *= 2; // très dézoomé : on espace la trame pour qu'elle reste légère
  board.style.backgroundSize = `${dot}px ${dot}px`;
  board.style.backgroundPosition = `${dot / 2}px ${dot / 2}px`;
  zoomLabel.textContent = `${Math.round(zoom * 100)} %`;
  $('#zoomOut').disabled = zoom <= minZoom() + 1e-3;
  $('#zoomIn').disabled = zoom >= ZOOM_MAX - 1e-3;
}

/** Change le zoom en gardant immobile le point de l'écran (clientX, clientY) — par défaut le centre. */
function setZoom(next, clientX, clientY) {
  const g = current();
  if (!g) return;
  next = clampZoom(next);
  if (Math.abs(next - zoom) < 1e-4) return;
  if (clientX == null) {
    const b = board.getBoundingClientRect();
    clientX = b.left + board.clientWidth / 2;
    clientY = b.top + board.clientHeight / 2;
  }
  const r = canvas.getBoundingClientRect();
  const px = (clientX - r.left) / zoom;
  const py = (clientY - r.top) / zoom;
  zoom = next;
  zoomByGoal.set(g.id, zoom);
  applyZoom();
  const r2 = canvas.getBoundingClientRect();
  board.scrollLeft += r2.left - (clientX - px * zoom);
  board.scrollTop += r2.top - (clientY - py * zoom);
}

/** Zoom en douceur (boutons et raccourcis). */
function animateZoom(target) {
  cancelAnimationFrame(zoomAnim);
  target = clampZoom(target);
  const from = zoom;
  if (reducedMQ.matches) { setZoom(target); return; }
  const t0 = performance.now();
  const step = (now) => {
    const f = Math.min(1, (now - t0) / 200);
    setZoom(from + (target - from) * smooth(f));
    if (f < 1) zoomAnim = requestAnimationFrame(step);
  };
  zoomAnim = requestAnimationFrame(step);
}

const ZOOM_STEPS = [0.1, 0.15, 0.2, 0.25, 0.33, 0.5, 0.67, 0.8, 1, 1.25, 1.6];
const zoomStep = (dir) => {
  const list = dir > 0 ? ZOOM_STEPS : [...ZOOM_STEPS].reverse();
  return list.find((z) => (dir > 0 ? z > zoom + 0.01 : z < zoom - 0.01)) ?? zoom;
};

$('#zoomIn').addEventListener('click', () => animateZoom(zoomStep(1)));
$('#zoomOut').addEventListener('click', () => animateZoom(zoomStep(-1)));
$('#zoomReset').addEventListener('click', () => animateZoom(1));
$('#zoomFit').addEventListener('click', () => animateZoom(fitZoom()));

// Pincer sur le trackpad (Chrome, Firefox, Edge) ou Ctrl/Cmd + molette
board.addEventListener('wheel', (e) => {
  if (!(e.ctrlKey || e.metaKey) || !current()) return;
  e.preventDefault();
  cancelAnimationFrame(zoomAnim);
  const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
  setZoom(zoom * Math.exp(-Math.max(-60, Math.min(60, dy)) * 0.01), e.clientX, e.clientY);
}, { passive: false });

// Pincer sur le trackpad dans Safari
let gestureFrom = 1;
board.addEventListener('gesturestart', (e) => { e.preventDefault(); gestureFrom = zoom; });
board.addEventListener('gesturechange', (e) => {
  e.preventDefault();
  setZoom(gestureFrom * e.scale, e.clientX, e.clientY);
});

// iOS : la page ne doit jamais zoomer d'elle-même (sinon les boutons fixes sortent de l'écran et,
// dans l'app de l'écran d'accueil, rien ne permet de revenir). Pincer hors du tableau ne fait rien.
document.addEventListener('gesturestart', (e) => e.preventDefault());
// Quand le clavier se ferme, iOS laisse parfois la page décalée vers le haut : on la remet en place.
document.addEventListener('focusout', () => {
  setTimeout(() => {
    const el = document.activeElement;
    if (el?.isContentEditable || el?.tagName === 'INPUT') return; // le clavier reste ouvert
    if (window.scrollX || window.scrollY) window.scrollTo(0, 0);
  }, 120);
});

// Pincer à deux doigts sur écran tactile
let pinch = null;
const touchDist = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
board.addEventListener('touchstart', (e) => {
  if (e.touches.length !== 2 || !current()) return;
  if (drag) endDrag(true);
  if (moving) endNode(true);
  if (resizing) endRim(true);
  pinch = { d0: touchDist(e.touches) || 1, z0: zoom };
}, { passive: true });
board.addEventListener('touchmove', (e) => {
  if (!pinch || e.touches.length !== 2) return;
  e.preventDefault();
  const [a, b] = e.touches;
  setZoom(pinch.z0 * touchDist(e.touches) / pinch.d0, (a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2);
}, { passive: false });
board.addEventListener('touchend', (e) => { if (e.touches.length < 2) pinch = null; });

// Raccourcis : Ctrl/Cmd + / − / 0, Maj + 1 pour tout voir
window.addEventListener('keydown', (e) => {
  if (!current() || profileOpen()) return;
  const mod = e.metaKey || e.ctrlKey;
  const typing = document.activeElement?.isContentEditable || document.activeElement?.tagName === 'INPUT';
  if (mod && (e.key === '+' || e.key === '=')) { e.preventDefault(); animateZoom(zoomStep(1)); }
  else if (mod && (e.key === '-' || e.key === '_')) { e.preventDefault(); animateZoom(zoomStep(-1)); }
  else if (mod && e.key === '0') { e.preventDefault(); animateZoom(1); }
  else if (!mod && !typing && e.shiftKey && e.code === 'Digit1') { e.preventDefault(); animateZoom(fitZoom()); }
});

/* ---------- Menu mobile ---------- */

function closeMenu() { document.body.classList.remove('menu-open'); }
$('#menuToggle').addEventListener('click', () => document.body.classList.toggle('menu-open'));
board.addEventListener('click', (e) => { if (!e.target.closest('#menuToggle')) closeMenu(); });

/* ---------- Démarrage ---------- */

$('#newGoal').addEventListener('click', createGoal);
$('#emptyNewGoal').addEventListener('click', createGoal);
addBubbleBtn.addEventListener('click', () => createBubble());
// Double-clic dans le vide : nouvelle bulle à cet endroit
canvas.addEventListener('dblclick', (e) => {
  if (e.target !== canvas || recentTouchDouble()) return;
  const rect = canvas.getBoundingClientRect();
  createBubble((e.clientX - rect.left) / zoom, (e.clientY - rect.top) / zoom);
});

// Au doigt : deux touchers dans le vide créent une bulle, un toucher désélectionne.
let boardTouch = null;
board.addEventListener('touchstart', (e) => {
  const p = e.touches[0];
  boardTouch = e.touches.length === 1 && !e.target.closest('.node, button, .zoom, input') ? { x: p.clientX, y: p.clientY } : null;
}, { passive: true });
board.addEventListener('touchend', (e) => {
  const p = tapPoint(e, boardTouch);
  boardTouch = null;
  if (!p || !current()) return;
  const onCanvas = e.target === canvas;
  const { dbl } = takeTap('vide', p.clientX, p.clientY, onCanvas);
  if (dbl) {
    e.preventDefault();
    const rect = canvas.getBoundingClientRect();
    createBubble((p.clientX - rect.left) / zoom, (p.clientY - rect.top) / zoom);
    return;
  }
  selectNode(null);
  if (document.activeElement?.closest?.('.node')) document.activeElement.blur();
}, { passive: false });

let resizeTimer;
new ResizeObserver(() => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (!signedIn || drag || moving || renderAfterPicker()) return;
    const active = document.activeElement?.closest?.('.node')?.dataset.id;
    renderBoard();
    if (active) focusNode(active);
  }, 60);
}).observe(board);

// La taille des bulles dépend de la police : on remesure une fois qu'elle est chargée.
document.fonts?.ready.then(() => {
  sizeCache.clear();
  if (signedIn && !drag && !moving && !renderAfterPicker() && !document.activeElement?.closest?.('.node')) renderBoard();
});

/* ---------- Comptes : connexion, inscription, déconnexion ---------- */

const auth = $('#auth');
const authForm = $('#authForm');
const authEmail = $('#authEmail');
const authPassword = $('#authPassword');
const authError = $('#authError');
const authSubmit = $('#authSubmit');
let authMode = 'login';
let account = null; // { email, name, createdAt }

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const PW_RULES = {
  len: (p) => p.length >= 8,
  lower: (p) => /[a-z]/.test(p),
  upper: (p) => /[A-Z]/.test(p),
  digit: (p) => /[0-9]/.test(p),
  special: (p) => /[^A-Za-z0-9]/.test(p),
};

function showAuthError(text) {
  authError.textContent = text;
  authError.hidden = !text;
}

function setAuthMode(mode) {
  authMode = mode;
  const login = mode === 'login';
  $('#tabLogin').setAttribute('aria-selected', String(login));
  $('#tabSignup').setAttribute('aria-selected', String(!login));
  $('#authSub').textContent = login
    ? 'Connecte-toi pour retrouver tes objectifs.'
    : 'Crée ton compte pour tracer tes trajectoires.';
  authSubmit.textContent = login ? 'Se connecter' : 'Créer mon compte';
  $('#authNameField').hidden = login;
  authPassword.autocomplete = login ? 'current-password' : 'new-password';
  $('#pwRules').hidden = login;
  showAuthError('');
  updateRules();
}

function updateRules() {
  const p = authPassword.value;
  for (const li of $('#pwRules').children) li.classList.toggle('ok', PW_RULES[li.dataset.rule](p));
}

function showAuth(message = '') {
  signedIn = false;
  clearTimeout(saveTimer);
  dirty = false;
  state = emptyState();
  zoomByGoal.clear();
  openedGoal = null;
  // rien du compte précédent ne reste dans la page (et les vagues cachées s'arrêtent)
  canvas.innerHTML = '';
  $('#goalList').innerHTML = '';
  $('#emptyOrb').textContent = '';
  account = null;
  closeProfile();
  for (const id of ['#accountName', '#accountEmail', '#accountAvatar']) $(id).textContent = '';
  document.body.classList.add('signed-out');
  closeMenu();
  auth.hidden = false;
  const orb = $('#authOrb');
  if (!orb.firstChild) orb.append(makeWave(76, 76, 'trajectoire', false));
  setAuthMode(authMode);
  showAuthError(message);
  authEmail.focus();
}

function sessionExpired() {
  showAuth('Ta session a expiré : reconnecte-toi pour continuer.');
}

async function enterApp(user) {
  const res = await api('GET', '/api/state');
  if (!res.ok) { showAuth(res.status === 401 ? '' : 'Impossible de charger tes objectifs. Réessaie.'); return; }
  state = res.data && Array.isArray(res.data.goals) ? res.data : emptyState();

  // Objectifs créés sur cet appareil avant les comptes : ils rejoignent le premier compte vide qui s'y connecte.
  let imported = false;
  try {
    const raw = localStorage.getItem(LEGACY_KEY);
    const local = raw && JSON.parse(raw);
    if (local && Array.isArray(local.goals) && local.goals.length && !state.goals.length) {
      state = { goals: local.goals, currentId: local.currentId || null };
      localStorage.setItem(`${LEGACY_KEY}.importe`, raw); // copie de secours
      localStorage.removeItem(LEGACY_KEY);
      imported = true;
    }
  } catch {}

  let fixed = false;
  state.goals.forEach((g) => { normalize(g); if (enforcePaths(g)) fixed = true; });
  if (!current() && state.goals.length) state.currentId = state.goals[0].id;

  signedIn = true;
  account = user;
  renderAccount();
  auth.hidden = true;
  $('#authOrb').textContent = '';
  document.body.classList.remove('signed-out');
  authPassword.value = '';
  $('#authName').value = '';
  renderAll();
  syncProfileFromHash();
  if (imported || fixed) { dirty = true; flushSave(); }
  if (imported) flash('Les objectifs enregistrés sur cet appareil ont été ajoutés à ton compte');
}

$('#tabLogin').addEventListener('click', () => setAuthMode('login'));
$('#tabSignup').addEventListener('click', () => setAuthMode('signup'));
authPassword.addEventListener('input', updateRules);
// Boutons « œil » : chacun montre ou masque le champ indiqué par data-for.
for (const btn of document.querySelectorAll('.pw-toggle')) {
  btn.addEventListener('click', () => {
    const input = document.getElementById(btn.dataset.for);
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    btn.setAttribute('aria-pressed', String(show));
    btn.setAttribute('aria-label', show ? 'Masquer le mot de passe' : 'Afficher le mot de passe');
  });
}

authForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const email = authEmail.value.trim().toLowerCase();
  const password = authPassword.value;
  if (!EMAIL_RE.test(email)) { showAuthError('Saisis une adresse e-mail valide.'); authEmail.focus(); return; }
  if (!password) { showAuthError('Saisis ton mot de passe.'); authPassword.focus(); return; }
  if (authMode === 'signup' && !Object.values(PW_RULES).every((ok) => ok(password))) {
    showAuthError('Le mot de passe ne respecte pas encore tous les critères.');
    authPassword.focus();
    return;
  }
  showAuthError('');
  authSubmit.disabled = true;
  const label = authSubmit.textContent;
  authSubmit.textContent = authMode === 'login' ? 'Connexion…' : 'Création du compte…';
  const body = authMode === 'login' ? { email, password } : { email, password, name: $('#authName').value };
  const res = await api('POST', authMode === 'login' ? '/api/login' : '/api/signup', body);
  authSubmit.disabled = false;
  authSubmit.textContent = label;
  if (!res.ok) {
    showAuthError(res.data?.error || 'Le serveur ne répond pas. Réessaie dans un instant.');
    return;
  }
  await enterApp(res.data);
});

async function logout() {
  await flushSave();
  await api('POST', '/api/logout');
  authEmail.value = '';
  setAuthMode('login');
  showAuth();
}
$('#logout').addEventListener('click', logout);

/* ---------- Profil : nom, progression, mot de passe, suppression du compte ---------- */

const profile = $('#profile');
const profileOpen = () => !profile.hidden;

function initials(a) {
  const src = (a.name || a.email.split('@')[0]).trim();
  const parts = src.split(/[\s._-]+/).filter(Boolean);
  const first = (w) => Array.from(w)[0] || '';
  const letters = parts.length > 1 ? first(parts[0]) + first(parts[1]) : Array.from(src).slice(0, 2).join('');
  return letters.toUpperCase();
}

function renderAccount() {
  $('#accountName').textContent = account.name;
  $('#accountEmail').textContent = account.email;
  $('#accountAvatar').textContent = initials(account);
  $('#openProfile').title = 'Mon profil';
}

function computeStats() {
  const weekAgo = Date.now() - 7 * 864e5;
  const st = { goals: state.goals.length, reached: 0, steps: 0, stepsDone: 0, week: 0, overdue: 0, soon: 0 };
  for (const g of state.goals) {
    const list = Object.values(g.steps);
    st.steps += list.length;
    st.stepsDone += list.filter((s) => s.done).length;
    if (g.done) st.reached++;
    for (const d of [g, ...list]) {
      if (d.done && d.doneAt >= weekAgo) st.week++;
      if (d.deadline && !d.done) {
        const days = daysUntil(d.deadline);
        if (days < 0) st.overdue++;
        else if (days <= 7) st.soon++;
      }
    }
  }
  // chaque bulle compte : les étapes et l'objectif lui-même
  st.bubbles = st.steps + st.goals;
  st.bubblesDone = st.stepsDone + st.reached;
  st.pct = st.bubbles ? Math.round((st.bubblesDone / st.bubbles) * 100) : 0;
  return st;
}

const plural = (n, one, many) => `${n} ${n > 1 ? many : one}`;

function figure(label, value, total, warn = false) {
  const div = document.createElement('div');
  if (warn) div.className = 'warn';
  const dt = document.createElement('dt');
  dt.textContent = label;
  const dd = document.createElement('dd');
  dd.textContent = value;
  if (total !== undefined) {
    const small = document.createElement('small');
    small.textContent = ` / ${total}`;
    dd.append(small);
  }
  div.append(dt, dd);
  return div;
}

function renderProfile(animate) {
  if (!account) return;
  const name = $('#profileName');
  name.textContent = account.name || 'Ajoute ton nom';
  name.classList.toggle('unnamed', !account.name);
  const since = new Intl.DateTimeFormat('fr-FR', { month: 'long', year: 'numeric' }).format(new Date(account.createdAt || Date.now()));
  const meta = $('#profileMeta');
  meta.textContent = account.email;
  meta.append(document.createElement('br'), `Membre depuis ${since}`);

  const orb = $('#profileOrb');
  if (!orb.firstChild) orb.append(makeWave(96, 96, account.email, false));

  const st = computeStats();

  // Progression : la part validée se remplit de la vague irisée.
  const track = $('#journey .journey-track');
  const fill = $('#journeyFill');
  fill.textContent = '';
  const w = track.clientWidth;
  if (st.bubblesDone && w) {
    const wave = makeWave(w, 44, `profil-${account.email}`, false);
    wave.style.width = `${w}px`;
    fill.append(wave);
  }
  if (animate) {
    fill.style.transition = 'none';
    fill.style.width = '0%';
    void fill.offsetWidth;
    fill.style.transition = '';
  }
  requestAnimationFrame(() => { fill.style.width = `${st.pct}%`; });

  const label = $('#journeyLabel');
  label.textContent = '';
  if (!st.goals) {
    label.textContent = 'Fixe un premier objectif : ta progression s’affichera ici.';
  } else {
    const strong = document.createElement('strong');
    strong.textContent = `${st.pct} %`;
    label.append(strong, ` de tes trajectoires validées : ${plural(st.bubblesDone, 'bulle', 'bulles')} sur ${st.bubbles}.`);
  }

  const figures = $('#figures');
  figures.textContent = '';
  figures.append(
    figure('Objectifs atteints', st.reached, st.goals),
    figure('Étapes validées', st.stepsDone, st.steps),
    figure('Validées ces 7 derniers jours', st.week),
    st.overdue
      ? figure('Échéances dépassées', st.overdue, undefined, true)
      : figure('Échéances dans les 7 jours', st.soon),
  );

  const list = $('#profileGoals');
  list.textContent = '';
  if (!st.goals) {
    const li = document.createElement('li');
    li.className = 'profile-empty';
    li.textContent = 'Aucun objectif pour l’instant.';
    list.append(li);
  }
  for (const g of state.goals) {
    const steps = Object.values(g.steps);
    const n = steps.length;
    const done = steps.filter((x) => x.done).length;
    const late = [g, ...steps].some((d) => d.deadline && !d.done && daysUntil(d.deadline) < 0);

    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    const title = document.createElement('span');
    title.className = 'pg-title' + (g.title.trim() ? '' : ' untitled');
    title.textContent = g.title.trim() || 'Objectif sans titre';
    const info = document.createElement('span');
    info.className = 'pg-state' + (g.done ? ' reached' : late ? ' overdue' : '');
    info.textContent = g.done
      ? 'Atteint'
      : (n ? `${done} sur ${plural(n, 'étape', 'étapes')}` : 'Aucune étape')
        + (late ? ' · en retard' : g.deadline ? ` · ${formatDate(g.deadline)}` : '');
    const bar = document.createElement('span');
    bar.className = 'pg-bar';
    const barFill = document.createElement('span');
    barFill.style.width = (g.done ? 100 : n ? (done / n) * 100 : 0) + '%';
    bar.append(barFill);
    btn.append(title, info, bar);
    btn.addEventListener('click', () => selectGoal(g.id));
    li.append(btn);
    list.append(li);
  }

  $('#nameInput').value = account.name;
  $('#pwUser').value = account.email;
}

function showProfile() {
  if (!signedIn) return;
  const wasOpen = profileOpen();
  profile.hidden = false;
  document.body.classList.add('profile-open');
  closeMenu();
  renderProfile(!wasOpen);
  if (!wasOpen) {
    profile.scrollTop = 0;
    profile.focus({ preventScroll: true }); // pour le clavier (Tab, défilement), sans halo sur un bouton
  }
}

function hideProfile() {
  if (profile.hidden) return;
  profile.hidden = true;
  document.body.classList.remove('profile-open');
  // les vagues du profil s'arrêtent (elles quittent la page)
  $('#profileOrb').textContent = '';
  $('#journeyFill').textContent = '';
  for (const id of ['#pwMsg', '#deleteMsg']) $(id).hidden = true;
  for (const id of ['#pwCurrent', '#pwNext', '#deletePassword']) $(id).value = '';
  $('#dangerZone').open = false;
}

function openProfile() {
  if (location.hash === '#profil') showProfile();
  else location.hash = 'profil'; // le bouton « retour » du navigateur referme le profil
}

function closeProfile() {
  if (location.hash === '#profil') history.replaceState(null, '', location.pathname + location.search);
  hideProfile();
}

function syncProfileFromHash() {
  if (signedIn && location.hash === '#profil') showProfile();
  else hideProfile();
}

window.addEventListener('hashchange', syncProfileFromHash);
$('#openProfile').addEventListener('click', openProfile);
$('#closeProfile').addEventListener('click', closeProfile);
$('#profileName').addEventListener('click', () => { if (!account?.name) $('#nameInput').focus(); });
$('#profileLogout').addEventListener('click', logout);
profile.addEventListener('click', closeMenu);
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && profileOpen() && !document.body.classList.contains('menu-open')) closeProfile();
});
let profileResize = 0;
window.addEventListener('resize', () => {
  clearTimeout(profileResize);
  profileResize = setTimeout(() => { if (profileOpen()) renderProfile(false); }, 150);
});

function setMsg(el, text, ok = false) {
  el.textContent = text;
  el.classList.toggle('ok', ok);
  el.hidden = !text;
}

$('#nameForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('#nameSave');
  btn.disabled = true;
  const res = await api('PATCH', '/api/profile', { name: $('#nameInput').value });
  btn.disabled = false;
  if (res.status === 401) { sessionExpired(); return; }
  if (!res.ok) { flash(res.data?.error || 'Impossible d’enregistrer ton nom pour l’instant'); return; }
  account = res.data;
  renderAccount();
  renderProfile(false);
  btn.textContent = 'Enregistré';
  setTimeout(() => { btn.textContent = 'Enregistrer'; }, 1600);
});

$('#pwNext').addEventListener('input', () => {
  const p = $('#pwNext').value;
  for (const li of $('#pwNextRules').children) li.classList.toggle('ok', PW_RULES[li.dataset.rule](p));
});

$('#pwForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const msg = $('#pwMsg');
  const current = $('#pwCurrent').value;
  const next = $('#pwNext').value;
  if (!current) { setMsg(msg, 'Saisis ton mot de passe actuel.'); $('#pwCurrent').focus(); return; }
  if (!Object.values(PW_RULES).every((ok) => ok(next))) {
    setMsg(msg, 'Le nouveau mot de passe ne respecte pas encore tous les critères.');
    $('#pwNext').focus();
    return;
  }
  const btn = $('#pwSave');
  btn.disabled = true;
  const res = await api('POST', '/api/password', { current, next });
  btn.disabled = false;
  if (res.status === 401) { sessionExpired(); return; }
  if (!res.ok) { setMsg(msg, res.data?.error || 'Le serveur ne répond pas. Réessaie dans un instant.'); return; }
  $('#pwCurrent').value = '';
  $('#pwNext').value = '';
  for (const li of $('#pwNextRules').children) li.classList.remove('ok');
  setMsg(msg, 'Mot de passe changé. Tes autres appareils ont été déconnectés.', true);
});

$('#deleteForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const msg = $('#deleteMsg');
  const password = $('#deletePassword').value;
  if (!password) { setMsg(msg, 'Saisis ton mot de passe pour confirmer.'); $('#deletePassword').focus(); return; }
  // plus aucun enregistrement ne doit partir vers un compte qui disparaît
  clearTimeout(saveTimer);
  dirty = false;
  const res = await api('DELETE', '/api/account', { password });
  if (res.status === 401) { sessionExpired(); return; }
  if (!res.ok) { setMsg(msg, res.data?.error || 'Le serveur ne répond pas. Réessaie dans un instant.'); return; }
  authEmail.value = '';
  setAuthMode('login');
  showAuth('Ton compte et tes objectifs ont été supprimés.');
});

// L'astuce en haut à droite parle de toucher sur les écrans tactiles.
const touchUI = window.matchMedia('(hover: none) and (pointer: coarse)');
function updateTip() {
  const tip = $('#tip');
  tip.lastChild.textContent = touchUI.matches
    ? 'Touche deux fois une bulle pour la valider'
    : 'Double-clic sur une bulle pour la valider';
}
updateTip();
touchUI.addEventListener?.('change', updateTip);

async function boot() {
  const me = await api('GET', '/api/me');
  if (me.ok && me.data?.email) await enterApp(me.data);
  else showAuth(me.status === 0 ? 'Le serveur ne répond pas. Lance-le avec « node serve.js ».' : '');
}

boot();
