// Tests de bout en bout du serveur : `node --test` (aucune dépendance).
// Chaque suite lance serve.js sur un port libre avec un dossier de données temporaire.
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');

const SERVER = path.join(__dirname, '..', 'serve.js');
const PASSWORD = 'Motdepasse-1';
const OTHER_PASSWORD = 'Autre-mdp-2';

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

/** Lance le serveur ; résout quand il écoute, rejette s'il s'arrête avant. */
async function startServer(dataDir) {
  const port = await freePort();
  const child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c; });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (c) => { if (String(c).includes('Trajectoire')) resolve(); });
    child.on('exit', (code) => reject(new Error(`serve.js s'est arrêté (code ${code}) : ${stderr}`)));
  });
  return { child, base: `http://127.0.0.1:${port}` };
}

/** Petit client HTTP qui garde son cookie de session, comme un navigateur. */
function client(base) {
  let cookie = '';
  return {
    get cookie() { return cookie; },
    async call(method, url, body, { header = true } = {}) {
      const headers = {};
      if (header) headers['X-Requested-With'] = 'trajectoire';
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      if (cookie) headers.Cookie = cookie;
      const res = await fetch(base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      const set = res.headers.get('set-cookie');
      if (set) {
        const value = set.split(';')[0];
        cookie = value.endsWith('=') ? '' : value;
      }
      const text = await res.text();
      let data = null;
      try { data = JSON.parse(text); } catch { data = text; }
      return { status: res.status, data, headers: res.headers };
    },
  };
}

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'trajectoire-test-'));

describe('serveur', () => {
  let server;
  let dataDir;

  before(async () => {
    dataDir = tmpDir();
    server = await startServer(dataDir);
  });
  after(() => {
    server?.child.kill();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  test('sert les fichiers de l’app, jamais les données ni le code serveur', async () => {
    const c = client(server.base);
    for (const url of ['/', '/index.html', '/app.js', '/style.css']) {
      assert.equal((await c.call('GET', url)).status, 200, url);
    }
    for (const url of ['/serve.js', '/data/users.json', '/data/sessions.json', '/../serve.js', '/test/server.test.js']) {
      assert.equal((await c.call('GET', url)).status, 404, url);
    }
    for (const url of ['/favicon.ico', '/icons/favicon-32.png', '/icons/favicon-64.png', '/icons/apple-touch-icon.png', '/icons/icon-512.png']) {
      const icon = await fetch(server.base + url);
      assert.equal(icon.status, 200, url);
      assert.equal(icon.headers.get('content-type'), 'image/png', url);
      assert.deepEqual([...new Uint8Array(await icon.arrayBuffer()).slice(0, 4)], [0x89, 0x50, 0x4e, 0x47], url);
    }
    assert.equal((await c.call('GET', '/icons/../serve.js')).status, 404);
    const res = await c.call('GET', '/');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  });

  test('refuse les écritures sans l’en-tête de l’app (anti-CSRF)', async () => {
    const c = client(server.base);
    const res = await c.call('POST', '/api/signup', { email: 'csrf@example.test', password: PASSWORD }, { header: false });
    assert.equal(res.status, 403);
  });

  test('inscription : e-mail et mot de passe vérifiés', async () => {
    const c = client(server.base);
    assert.equal((await c.call('POST', '/api/signup', { email: 'pas-un-email', password: PASSWORD })).status, 400);
    const weak = await c.call('POST', '/api/signup', { email: 'faible@example.test', password: 'abc' });
    assert.equal(weak.status, 400);
    assert.match(weak.data.error, /8 caractères minimum/);
    assert.match(weak.data.error, /une majuscule/);
    assert.match(weak.data.error, /un caractère spécial/);
  });

  test('inscription, session, données du compte', async () => {
    const c = client(server.base);
    assert.deepEqual((await c.call('GET', '/api/me')).data, { email: null });

    const res = await c.call('POST', '/api/signup', { email: '  Alice@Example.TEST ', password: PASSWORD, name: ' Alice  Martin ' });
    assert.equal(res.status, 201);
    assert.equal(res.data.email, 'alice@example.test');
    assert.equal(res.data.name, 'Alice Martin');
    assert.equal(res.data.password, undefined);
    const setCookie = res.headers.get('set-cookie');
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Lax/);

    assert.equal((await c.call('GET', '/api/me')).data.email, 'alice@example.test');
    assert.deepEqual((await c.call('GET', '/api/state')).data, { goals: [], currentId: null });

    const state = { goals: [{ id: 'g1', title: 'Objectif', steps: {}, edges: [] }], currentId: 'g1' };
    assert.equal((await c.call('PUT', '/api/state', state)).status, 200);
    assert.deepEqual((await c.call('GET', '/api/state')).data, state);
    assert.equal((await c.call('PUT', '/api/state', { goals: 'non' })).status, 400);

    // le mot de passe n'est jamais stocké en clair
    const users = fs.readFileSync(path.join(dataDir, 'users.json'), 'utf8');
    assert.ok(!users.includes(PASSWORD));
    assert.match(users, /scrypt\$/);
  });

  test('un e-mail ne peut servir qu’à un seul compte (casse ignorée)', async () => {
    const c = client(server.base);
    const res = await c.call('POST', '/api/signup', { email: 'ALICE@example.test', password: PASSWORD });
    assert.equal(res.status, 409);
  });

  test('chaque compte ne voit que ses propres objectifs', async () => {
    const bob = client(server.base);
    assert.equal((await bob.call('POST', '/api/signup', { email: 'bob@example.test', password: PASSWORD })).status, 201);
    assert.deepEqual((await bob.call('GET', '/api/state')).data, { goals: [], currentId: null });
    assert.equal((await client(server.base).call('GET', '/api/state')).status, 401);
  });

  test('connexion, déconnexion', async () => {
    const c = client(server.base);
    assert.equal((await c.call('POST', '/api/login', { email: 'alice@example.test', password: 'Mauvais-1' })).status, 401);
    const ok = await c.call('POST', '/api/login', { email: 'alice@example.test', password: PASSWORD });
    assert.equal(ok.status, 200);
    assert.equal(ok.data.name, 'Alice Martin');
    assert.equal((await c.call('GET', '/api/state')).data.goals.length, 1);
    assert.equal((await c.call('POST', '/api/logout')).status, 200);
    assert.deepEqual((await c.call('GET', '/api/me')).data, { email: null });
  });

  test('bloque un e-mail après 5 échecs, par visiteur (X-Forwarded-For du proxy)', async () => {
    const tries = (ip) => fetch(`${server.base}/api/login`, {
      method: 'POST',
      headers: { 'X-Requested-With': 'trajectoire', 'Content-Type': 'application/json', 'X-Forwarded-For': ip },
      body: JSON.stringify({ email: 'bob@example.test', password: 'Mauvais-1' }),
    }).then((r) => r.status);
    for (let i = 0; i < 5; i++) assert.equal(await tries('203.0.113.7'), 401);
    assert.equal(await tries('203.0.113.7'), 429);
    assert.equal(await tries('198.51.100.9'), 401); // un autre visiteur n'est pas bloqué
  });

  test('profil : nom nettoyé', async () => {
    const c = client(server.base);
    await c.call('POST', '/api/login', { email: 'alice@example.test', password: PASSWORD });
    const res = await c.call('PATCH', '/api/profile', { name: `  Alice\u0007   ${'x'.repeat(80)}` });
    assert.equal(res.status, 200);
    assert.equal(res.data.name, `Alice ${'x'.repeat(54)}`);
    assert.equal(res.data.name.length, 60);
    assert.equal((await client(server.base).call('PATCH', '/api/profile', { name: 'x' })).status, 401);
  });

  test('changer de mot de passe déconnecte les autres appareils', async () => {
    const phone = client(server.base);
    const laptop = client(server.base);
    await phone.call('POST', '/api/login', { email: 'alice@example.test', password: PASSWORD });
    await laptop.call('POST', '/api/login', { email: 'alice@example.test', password: PASSWORD });

    assert.equal((await laptop.call('POST', '/api/password', { current: 'Mauvais-1', next: OTHER_PASSWORD })).status, 403);
    assert.equal((await laptop.call('POST', '/api/password', { current: PASSWORD, next: 'faible' })).status, 400);
    assert.equal((await laptop.call('POST', '/api/password', { current: PASSWORD, next: PASSWORD })).status, 400);
    assert.equal((await laptop.call('POST', '/api/password', { current: PASSWORD, next: OTHER_PASSWORD })).status, 200);

    assert.equal((await laptop.call('GET', '/api/me')).data.email, 'alice@example.test');
    assert.deepEqual((await phone.call('GET', '/api/me')).data, { email: null });
    assert.equal((await client(server.base).call('POST', '/api/login', { email: 'alice@example.test', password: PASSWORD })).status, 401);
    assert.equal((await client(server.base).call('POST', '/api/login', { email: 'alice@example.test', password: OTHER_PASSWORD })).status, 200);
  });

  test('supprimer son compte efface tout', async () => {
    const c = client(server.base);
    const signup = await c.call('POST', '/api/signup', { email: 'carla@example.test', password: PASSWORD });
    assert.equal(signup.status, 201);
    await c.call('PUT', '/api/state', { goals: [], currentId: null });
    const before = fs.readdirSync(path.join(dataDir, 'states')).length;

    assert.equal((await c.call('DELETE', '/api/account', { password: 'Mauvais-1' })).status, 403);
    assert.equal((await c.call('DELETE', '/api/account', { password: PASSWORD })).status, 200);

    assert.deepEqual((await c.call('GET', '/api/me')).data, { email: null });
    assert.equal(fs.readdirSync(path.join(dataDir, 'states')).length, before - 1);
    assert.ok(!fs.readFileSync(path.join(dataDir, 'users.json'), 'utf8').includes('carla@example.test'));
    assert.equal((await client(server.base).call('POST', '/api/login', { email: 'carla@example.test', password: PASSWORD })).status, 401);
  });
});

describe('données au redémarrage', () => {
  test('les comptes et les sessions survivent à un redémarrage', async () => {
    const dir = tmpDir();
    try {
      let server = await startServer(dir);
      const c = client(server.base);
      await c.call('POST', '/api/signup', { email: 'dora@example.test', password: PASSWORD });
      server.child.kill();
      server = await startServer(dir);
      const again = client(server.base);
      assert.equal((await again.call('POST', '/api/login', { email: 'dora@example.test', password: PASSWORD })).status, 200);
      // la session ouverte avant le redémarrage est toujours valable
      const res = await fetch(`${server.base}/api/me`, { headers: { Cookie: c.cookie } }).then((r) => r.json());
      assert.equal(res.email, 'dora@example.test');
      server.child.kill();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('refuse de démarrer si le fichier des comptes est abîmé, sans y toucher', async () => {
    const dir = tmpDir();
    try {
      fs.writeFileSync(path.join(dir, 'users.json'), '{abîmé');
      await assert.rejects(startServer(dir), /abîmé/);
      assert.equal(fs.readFileSync(path.join(dir, 'users.json'), 'utf8'), '{abîmé');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
