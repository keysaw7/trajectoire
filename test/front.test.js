// Vérifications statiques de l'interface : `node --test` (aucune dépendance).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const html = read('index.html');
const js = read('app.js');

const idsInHtml = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));

test('chaque élément cherché par app.js existe dans index.html', () => {
  const wanted = new Set([
    ...[...js.matchAll(/\$\('#([\w-]+)['\s]/g)].map((m) => m[1]),
    ...[...js.matchAll(/getElementById\('([\w-]+)'\)/g)].map((m) => m[1]),
  ]);
  assert.ok(wanted.size > 20, 'la recherche des sélecteurs ne trouve presque rien : regex à revoir');
  const missing = [...wanted].filter((id) => !idsInHtml.has(id));
  assert.deepEqual(missing, []);
});

test('aucun id en double dans index.html', () => {
  const all = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
  const dupes = all.filter((id, i) => all.indexOf(id) !== i);
  assert.deepEqual(dupes, []);
});

test('chaque bouton « œil » vise un champ mot de passe existant', () => {
  const targets = [...html.matchAll(/data-for="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(targets.length >= 3);
  for (const id of targets) {
    assert.match(html, new RegExp(`id="${id}"[^>]*type="password"|type="password"[^>]*id="${id}"`), id);
  }
});

test('les critères de mot de passe affichés correspondent à ceux du code', () => {
  const rules = new Set([...html.matchAll(/data-rule="(\w+)"/g)].map((m) => m[1]));
  const block = js.slice(js.indexOf('const PW_RULES'), js.indexOf('};', js.indexOf('const PW_RULES')));
  const inCode = new Set([...block.matchAll(/^\s+(\w+):/gm)].map((m) => m[1]));
  assert.deepEqual([...rules].sort(), [...inCode].sort());
});

test('chaque icône déclarée dans index.html existe', () => {
  const hrefs = [...html.matchAll(/<link rel="(?:icon|apple-touch-icon)"[^>]*href="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(hrefs.length >= 2);
  for (const href of hrefs) assert.ok(fs.existsSync(path.join(__dirname, '..', href)), href);
});

test('le manifeste de l’app installable est valide et ses icônes sont servies', () => {
  const manifest = JSON.parse(read('manifest.webmanifest'));
  const server = read('serve.js');
  assert.match(html, /<link rel="manifest" href="manifest\.webmanifest">/);
  assert.match(server, /'\/manifest\.webmanifest': \['manifest\.webmanifest', 'application\/manifest\+json/);
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.start_url, '/');
  const sizes = new Set(manifest.icons.map((i) => i.sizes));
  assert.ok(sizes.has('192x192') && sizes.has('512x512'), 'Android demande 192 et 512');
  for (const icon of manifest.icons) {
    assert.ok(fs.existsSync(path.join(__dirname, '..', icon.src)), icon.src);
    assert.ok(server.includes(`'${icon.src}': ['${icon.src.slice(1)}', 'image/png']`), `${icon.src} absent de PUBLIC`);
  }
});

test('la page ne zoome jamais d’elle-même sur iPhone (seul le canevas a un zoom)', () => {
  // sans maximum-scale=1, iOS agrandit la page quand on édite un texte de moins de 16 px,
  // et dans l'app de l'écran d'accueil on ne peut plus revenir : les boutons fixes sont coupés
  assert.match(html, /<meta name="viewport" content="[^"]*maximum-scale=1[^"]*viewport-fit=cover/);
  assert.match(read('style.css'), /html \{ touch-action: pan-x pan-y; \}/);
  assert.match(js, /document\.addEventListener\('gesturestart', \(e\) => e\.preventDefault\(\)\)/);
});
