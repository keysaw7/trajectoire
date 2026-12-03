// Serveur Trajectoire : fichiers de l'app + comptes (e-mail / mot de passe) + données par compte.
// `node serve.js` puis http://localhost:5173 — aucune dépendance, tout est stocké dans ./data
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const root = __dirname;
const port = Number(process.env.PORT) || 5173;
// Par défaut, seule la machine elle-même peut joindre le serveur (en ligne, Caddy ou nginx est devant).
const host = process.env.HOST || '127.0.0.1';
const DATA = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(root, 'data');
const STATES = path.join(DATA, 'states');
const USERS_FILE = path.join(DATA, 'users.json');
const SESSIONS_FILE = path.join(DATA, 'sessions.json');

const SESSION_DAYS = 30;
const COOKIE = 'tj_session';
const MAX_BODY = 2 * 1024 * 1024; // 2 Mo par sauvegarde

// Seuls ces fichiers sont servis : jamais ./data ni le code du serveur.
const PUBLIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/favicon.ico': ['icons/favicon-64.png', 'image/png'], // demandé d'office par les navigateurs
  '/icons/favicon-32.png': ['icons/favicon-32.png', 'image/png'],
  '/icons/favicon-64.png': ['icons/favicon-64.png', 'image/png'],
  '/icons/apple-touch-icon.png': ['icons/apple-touch-icon.png', 'image/png'],
  '/icons/icon-192.png': ['icons/icon-192.png', 'image/png'],
  '/icons/icon-512.png': ['icons/icon-512.png', 'image/png'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json; charset=utf-8'],
};

/* ---------- Stockage (fichiers JSON, écriture atomique) ---------- */

fs.mkdirSync(STATES, { recursive: true });

/** Fichier absent → valeur par défaut. Fichier illisible ou abîmé → erreur : on ne repart jamais
 *  d'une liste vide qui écraserait ensuite les comptes existants. */
function readJSON(file, fallback) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw new Error(`Lecture impossible de ${file} (${err.code}) : vérifie les droits du dossier data.`);
  }
  try { return JSON.parse(text); } catch {
    throw new Error(`${file} est abîmé (JSON invalide) : rien n'a été modifié, répare ou restaure ce fichier.`);
  }
}
function writeJSON(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

const users = readJSON(USERS_FILE, {});       // id → { id, email, name, password, createdAt }
const sessions = readJSON(SESSIONS_FILE, {}); // sha256(jeton) → { userId, expires }
const saveUsers = () => writeJSON(USERS_FILE, users);
const saveSessions = () => writeJSON(SESSIONS_FILE, sessions);

for (const [k, s] of Object.entries(sessions)) if (s.expires < Date.now()) delete sessions[k];
saveSessions();

const findUserByEmail = (email) => Object.values(users).find((u) => u.email === email) || null;
/** Ce que le navigateur reçoit d'un compte (jamais le mot de passe). */
const publicUser = (u) => ({ email: u.email, name: u.name || '', createdAt: u.createdAt });

/** Nom affiché : espaces regroupés, sans caractères de contrôle, 60 caractères au plus. */
function cleanName(v) {
  return String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60);
}
const stateFile = (userId) => path.join(STATES, `${userId}.json`);

/* ---------- Règles ---------- */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const normalizeEmail = (e) => String(e || '').trim().toLowerCase();

/** Critères classiques ; renvoie la liste de ce qui manque (vide = valide). */
function passwordProblems(pw) {
  const p = String(pw || '');
  const missing = [];
  if (p.length < 8) missing.push('8 caractères minimum');
  if (p.length > 128) missing.push('128 caractères maximum');
  if (!/[a-z]/.test(p)) missing.push('une minuscule');
  if (!/[A-Z]/.test(p)) missing.push('une majuscule');
  if (!/[0-9]/.test(p)) missing.push('un chiffre');
  if (!/[^A-Za-z0-9]/.test(p)) missing.push('un caractère spécial');
  return missing;
}

/* ---------- Mots de passe (scrypt, sel aléatoire) ---------- */

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };

function scrypt(password, salt, { N, r, p, keylen }) {
  return new Promise((resolve, reject) =>
    crypto.scrypt(password, salt, keylen, { N, r, p, maxmem: 64 * 1024 * 1024 }, (err, key) =>
      (err ? reject(err) : resolve(key))));
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, SCRYPT);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), key.toString('base64')].join('$');
}

async function verifyPassword(password, stored) {
  const [algo, N, r, p, salt, hash] = String(stored).split('$');
  if (algo !== 'scrypt') return false;
  const expected = Buffer.from(hash, 'base64');
  const key = await scrypt(password, Buffer.from(salt, 'base64'), { N: +N, r: +r, p: +p, keylen: expected.length });
  return crypto.timingSafeEqual(key, expected);
}

// Pour qu'un e-mail inconnu prenne autant de temps qu'un mauvais mot de passe.
let dummyHash = null;
hashPassword(crypto.randomBytes(12).toString('hex')).then((h) => { dummyHash = h; });

/* ---------- Sessions (cookie HttpOnly ; seul le hash du jeton est stocké) ---------- */

const tokenHash = (t) => crypto.createHash('sha256').update(t).digest('hex');

function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function sessionUser(req) {
  const token = parseCookies(req)[COOKIE];
  if (!token) return null;
  const s = sessions[tokenHash(token)];
  if (!s || s.expires < Date.now()) return null;
  return users[s.userId] || null;
}

function cookieHeader(req, value, maxAge) {
  const secure = req.headers['x-forwarded-proto'] === 'https' || req.socket.encrypted ? '; Secure' : '';
  return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

function openSession(req, res, user) {
  const token = crypto.randomBytes(32).toString('base64url');
  sessions[tokenHash(token)] = { userId: user.id, expires: Date.now() + SESSION_DAYS * 864e5 };
  saveSessions();
  res.setHeader('Set-Cookie', cookieHeader(req, token, SESSION_DAYS * 86400));
}

/** Ferme toutes les sessions d'un compte, sauf éventuellement celle de cette requête. */
function closeOtherSessions(req, userId, keepCurrent) {
  const token = parseCookies(req)[COOKIE];
  const keep = keepCurrent && token ? tokenHash(token) : null;
  for (const [k, s] of Object.entries(sessions)) if (s.userId === userId && k !== keep) delete sessions[k];
  saveSessions();
}

function closeSession(req, res) {
  const token = parseCookies(req)[COOKIE];
  if (token && sessions[tokenHash(token)]) { delete sessions[tokenHash(token)]; saveSessions(); }
  res.setHeader('Set-Cookie', cookieHeader(req, '', 0));
}

/* ---------- Limite des tentatives de connexion ---------- */

const attempts = new Map(); // clé (ip|e-mail) → { count, until }
const MAX_ATTEMPTS = 5;
const LOCK_MS = 15 * 60 * 1000;

/** IP du visiteur ; derrière le proxy local, c'est la dernière entrée de X-Forwarded-For (ajoutée par le proxy). */
function clientIp(req) {
  const ip = req.socket.remoteAddress || '';
  const fwd = req.headers['x-forwarded-for'];
  if (fwd && /^(127\.|::1$|::ffff:127\.)/.test(ip)) return fwd.split(',').pop().trim();
  return ip;
}
function throttleKey(req, email) { return `${clientIp(req)}|${email}`; }
function isLocked(key) {
  const a = attempts.get(key);
  return a && a.count >= MAX_ATTEMPTS && a.until > Date.now();
}
function recordFailure(key) {
  const a = attempts.get(key);
  const fresh = !a || a.until < Date.now();
  attempts.set(key, { count: fresh ? 1 : a.count + 1, until: Date.now() + LOCK_MS });
}

/* ---------- HTTP ---------- */

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
      catch { reject(Object.assign(new Error('bad json'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

async function api(req, res, route) {
  // Anti-CSRF : toute écriture doit venir de l'app (en-tête personnalisé, impossible en cross-site sans CORS).
  if (req.method !== 'GET' && req.headers['x-requested-with'] !== 'trajectoire') {
    return send(res, 403, { error: 'Requête refusée.' });
  }

  if (route === '/api/me' && req.method === 'GET') {
    const user = sessionUser(req);
    return send(res, 200, user ? publicUser(user) : { email: null }); // 200 dans les deux cas : pas d'erreur en console
  }

  if (route === '/api/signup' && req.method === 'POST') {
    const body = await readBody(req);
    const email = normalizeEmail(body.email);
    if (!EMAIL_RE.test(email) || email.length > 254) return send(res, 400, { error: 'Adresse e-mail invalide.' });
    const missing = passwordProblems(body.password);
    if (missing.length) return send(res, 400, { error: `Mot de passe trop faible : il manque ${missing.join(', ')}.` });
    if (findUserByEmail(email)) return send(res, 409, { error: 'Un compte existe déjà avec cet e-mail.' });
    const user = { id: 'u' + crypto.randomBytes(9).toString('base64url'), email, name: cleanName(body.name), password: await hashPassword(body.password), createdAt: Date.now() };
    if (findUserByEmail(email)) return send(res, 409, { error: 'Un compte existe déjà avec cet e-mail.' });
    users[user.id] = user;
    saveUsers();
    openSession(req, res, user);
    return send(res, 201, publicUser(user));
  }

  if (route === '/api/login' && req.method === 'POST') {
    const body = await readBody(req);
    const email = normalizeEmail(body.email);
    const key = throttleKey(req, email);
    if (isLocked(key)) return send(res, 429, { error: 'Trop de tentatives. Réessaie dans 15 minutes.' });
    const user = findUserByEmail(email);
    const ok = user
      ? await verifyPassword(String(body.password || ''), user.password)
      : (dummyHash && await verifyPassword(String(body.password || ''), dummyHash), false);
    if (!ok) {
      recordFailure(key);
      return send(res, 401, { error: 'E-mail ou mot de passe incorrect.' });
    }
    attempts.delete(key);
    openSession(req, res, user);
    return send(res, 200, publicUser(user));
  }

  if (route === '/api/logout' && req.method === 'POST') {
    closeSession(req, res);
    return send(res, 200, { ok: true });
  }

  if (route === '/api/profile' && req.method === 'PATCH') {
    const user = sessionUser(req);
    if (!user) return send(res, 401, { error: 'Non connecté.' });
    const body = await readBody(req);
    user.name = cleanName(body.name);
    saveUsers();
    return send(res, 200, publicUser(user));
  }

  // Changer de mot de passe : l'actuel est exigé ; les autres appareils sont déconnectés.
  if (route === '/api/password' && req.method === 'POST') {
    const user = sessionUser(req);
    if (!user) return send(res, 401, { error: 'Non connecté.' });
    const body = await readBody(req);
    const key = `motdepasse|${user.id}`;
    if (isLocked(key)) return send(res, 429, { error: 'Trop de tentatives. Réessaie dans 15 minutes.' });
    if (!(await verifyPassword(String(body.current || ''), user.password))) {
      recordFailure(key);
      return send(res, 403, { error: 'Le mot de passe actuel est incorrect.' });
    }
    attempts.delete(key);
    const missing = passwordProblems(body.next);
    if (missing.length) return send(res, 400, { error: `Nouveau mot de passe trop faible : il manque ${missing.join(', ')}.` });
    if (body.next === body.current) return send(res, 400, { error: 'Choisis un mot de passe différent de l’actuel.' });
    user.password = await hashPassword(body.next);
    saveUsers();
    closeOtherSessions(req, user.id, true);
    return send(res, 200, { ok: true });
  }

  // Supprimer son compte : mot de passe exigé ; le compte, ses objectifs et ses sessions disparaissent.
  if (route === '/api/account' && req.method === 'DELETE') {
    const user = sessionUser(req);
    if (!user) return send(res, 401, { error: 'Non connecté.' });
    const body = await readBody(req);
    const key = `motdepasse|${user.id}`;
    if (isLocked(key)) return send(res, 429, { error: 'Trop de tentatives. Réessaie dans 15 minutes.' });
    if (!(await verifyPassword(String(body.password || ''), user.password))) {
      recordFailure(key);
      return send(res, 403, { error: 'Mot de passe incorrect.' });
    }
    attempts.delete(key);
    closeOtherSessions(req, user.id, false);
    delete users[user.id];
    saveUsers();
    fs.rmSync(stateFile(user.id), { force: true });
    res.setHeader('Set-Cookie', cookieHeader(req, '', 0));
    return send(res, 200, { ok: true });
  }

  if (route === '/api/state') {
    const user = sessionUser(req);
    if (!user) return send(res, 401, { error: 'Non connecté.' });
    if (req.method === 'GET') return send(res, 200, readJSON(stateFile(user.id), { goals: [], currentId: null }));
    if (req.method === 'PUT') {
      const body = await readBody(req);
      if (!body || !Array.isArray(body.goals)) return send(res, 400, { error: 'Données invalides.' });
      writeJSON(stateFile(user.id), { goals: body.goals, currentId: typeof body.currentId === 'string' ? body.currentId : null });
      return send(res, 200, { ok: true });
    }
  }

  return send(res, 404, { error: 'Introuvable.' });
}

http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('X-Frame-Options', 'DENY');

  const route = req.url.split('?')[0];
  if (route.startsWith('/api/')) {
    try { return await api(req, res, route); } catch (err) {
      if (!res.headersSent) send(res, err.status || 500, { error: err.status ? 'Requête invalide.' : 'Erreur du serveur.' });
      if (!err.status) console.error(err);
      return;
    }
  }

  const entry = req.method === 'GET' && PUBLIC[route];
  if (!entry) { res.writeHead(404); return res.end('Not found'); }
  fs.readFile(path.join(root, entry[0]), (err, data) => {
    if (err) { res.writeHead(500); return res.end(); }
    res.writeHead(200, { 'Content-Type': entry[1], 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}).listen(port, host, () => console.log(`Trajectoire → http://${host === '127.0.0.1' ? 'localhost' : host}:${port}`));
