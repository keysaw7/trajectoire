# Trajectoire

[![CI](https://github.com/keysaw7/trajectoire/actions/workflows/ci.yml/badge.svg)](https://github.com/keysaw7/trajectoire/actions/workflows/ci.yml)

Une feuille de route d'objectifs : on part de là où on est, on fixe où on veut aller, puis on découpe le chemin en étapes. Chaque étape validée se remplit d'une vague irisée.

En ligne : **https://trajectoire.proximadeus.tech**

## Principe

- **L'objectif** est en haut, **l'état initial** est la planète en bas, et les **bulles** entre les deux sont les étapes.
- Les **flèches** relient les bulles : une étape peut en débloquer plusieurs, et plusieurs chemins peuvent mener au même endroit. Le bouton **+** au milieu d'une flèche insère une étape intermédiaire. On peut glisser la pointe d'une flèche vers une autre bulle.
- Un **double-clic** valide une bulle, mais seulement si un chemin d'étapes déjà validées la relie à l'état initial. Si ce chemin est rompu plus tard, les bulles qui en dépendaient perdent leur validation.
- **Au doigt** (iPhone, iPad) : un toucher sélectionne une bulle et affiche ses boutons, un nouveau toucher édite son texte, deux touchers rapides la valident. Deux touchers rapides dans le vide créent une bulle. Le calendrier des échéances est celui du téléphone.
- On change la **taille d'une bulle** en attrapant son contour, n'importe où sauf sur ses boutons : vers l'extérieur elle grandit, vers l'intérieur elle rétrécit. Son texte suit. Près de la taille normale, elle s'y cale.
- Chaque bulle et chaque objectif peut avoir une **échéance**.
- Le **zoom** (Ctrl/Cmd + molette, pincement, `Ctrl +` / `Ctrl −` / `Ctrl 0`, `Maj 1` pour tout voir) permet de parcourir les grands projets.

### Comptes et profil

- **Inscription** par e-mail et mot de passe : 8 caractères minimum, avec une minuscule, une majuscule, un chiffre et un caractère spécial. Chaque compte ne voit que ses propres objectifs.
- **Page profil** :
  - nom affiché ;
  - progression globale ;
  - objectifs atteints et étapes validées ;
  - validations des 7 derniers jours ;
  - échéances dépassées ou proches ;
  - changement de mot de passe (ce qui déconnecte les autres appareils) ;
  - suppression du compte.
- Les objectifs créés dans un navigateur avant l'arrivée des comptes sont ajoutés au premier compte vide qui s'y connecte.

Il n'y a pas encore de réinitialisation du mot de passe par e-mail.

### En app sur iPhone et iPad

Ouvrir le site dans Safari, toucher **Partager**, puis **Sur l'écran d'accueil**. Trajectoire s'ouvre alors en plein écran, sans la barre de Safari, avec son icône. Sur Android, Chrome propose **Installer l'application**.

L'app installée garde ses propres cookies : il faut s'y connecter une première fois. Elle a besoin du réseau, car les objectifs sont enregistrés sur le serveur.

## Lancer en local

Il faut Node.js 22 ou plus. Aucune dépendance à installer.

```bash
node serve.js
```

Puis ouvrir http://localhost:5173. Variables utiles :

| Variable   | Par défaut   | Rôle                                                        |
|------------|--------------|-------------------------------------------------------------|
| `PORT`     | `5173`       | Port d'écoute                                               |
| `HOST`     | `127.0.0.1`  | Adresse d'écoute (seule la machine elle-même peut joindre le serveur) |
| `DATA_DIR` | `./data`     | Dossier des comptes et des objectifs                        |

## Tests

```bash
npm test        # serveur de bout en bout + vérifications de l'interface
npm run check   # syntaxe de serve.js, app.js et du script de déploiement
```

Les tests lancent le vrai serveur sur un port libre, avec un dossier de données temporaire. Ils couvrent :
- l'inscription et la connexion ;
- l'isolation entre comptes ;
- le blocage après 5 échecs ;
- le profil, le changement de mot de passe et la suppression de compte ;
- la reprise des données après un redémarrage ;
- le refus de démarrer sur un fichier de données abîmé.

La [CI GitHub](.github/workflows/ci.yml) les exécute à chaque push et à chaque pull request, sous Node 22 et 24. Elle vérifie aussi le script de déploiement avec ShellCheck.

## Structure

```
index.html            la page (barre latérale, tableau, profil, connexion)
manifest.webmanifest  nom, icônes et affichage de l'app installée sur l'écran d'accueil
style.css             le style, clair et sombre
app.js                l'interface : graphe, rendu, vagues, zoom, comptes, profil
serve.js              le serveur Node sans dépendance : fichiers, comptes, sessions, données
deploy/install.sh     installation et mise à jour sur un VPS
deploy/make-icons.py  génère les icônes (orbe irisé du logo), sans dépendance
icons/                favicon et icônes d'écran d'accueil
test/                 tests (node:test)
data/                 créé au premier lancement, jamais versionné
```

## Données

Tout est enregistré dans `data/` (ou `DATA_DIR`) :

- `users.json` : les comptes (e-mail, nom, mot de passe chiffré avec scrypt et un sel aléatoire) ;
- `sessions.json` : les sessions ouvertes. Seule une empreinte SHA-256 du jeton est gardée ;
- `states/<id du compte>.json` : les objectifs de chaque compte.

Les écritures sont atomiques : fichier temporaire, puis renommage. Si un de ces fichiers est illisible ou abîmé, le serveur refuse de démarrer plutôt que de repartir d'une liste vide. **Pour sauvegarder, il suffit de copier ce dossier.**

## Déploiement

L'app tourne sur un VPS Ubuntu derrière nginx, avec un certificat Let's Encrypt. Le script [`deploy/install.sh`](deploy/install.sh) :

1. installe Node.js s'il manque ;
2. récupère le code dans `/opt/trajectoire` et crée l'utilisateur système `trajectoire` ;
3. lance l'app en service systemd, accessible seulement depuis le VPS, avec les droits d'écriture limités à `data/` ;
4. la publie en HTTPS sur les adresses données, via nginx (et certbot) ou Caddy, sans toucher aux autres sites.

Première installation, ou mise à jour (les comptes et objectifs sont conservés) :

```bash
ssh root@<ip-du-vps> 'curl -fsSL https://raw.githubusercontent.com/keysaw7/trajectoire/main/deploy/install.sh | bash -s trajectoire.proximadeus.tech'
```

Plusieurs adresses peuvent être données à la suite. Chacune doit déjà pointer vers le VPS (enregistrement DNS A).

Commandes utiles sur le VPS :
- `journalctl -u trajectoire -f` affiche le journal ;
- `systemctl restart trajectoire` redémarre l'app.

## Sécurité

- **Mots de passe** : hachés avec scrypt et un sel aléatoire, jamais stockés en clair.
- **Sessions** : cookie `HttpOnly`, `SameSite=Lax`, et `Secure` en HTTPS. Elles durent 30 jours.
- **Écritures** : refusées sans l'en-tête `X-Requested-With` de l'app (protection CSRF).
- **Connexion** : 5 échecs par visiteur et par e-mail bloquent 15 minutes. Un e-mail inconnu prend autant de temps à refuser qu'un mauvais mot de passe.
- **Fichiers servis** : seuls `index.html`, `app.js`, `style.css`, le manifeste et les icônes. Les données et le code du serveur ne sont jamais accessibles.

## Licence

Aucune licence pour l'instant : tous droits réservés.
