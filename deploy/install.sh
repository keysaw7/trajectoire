#!/usr/bin/env bash
# Installe ou met à jour Trajectoire sur un VPS Debian/Ubuntu, en HTTPS sur un sous-domaine.
#
#   sudo bash install.sh trajectoire.proximadeus.tech
#
# Relancer la même commande met l'app à jour (git pull + redémarrage). Les comptes et objectifs
# (/opt/trajectoire/data) ne sont jamais touchés.
#
# Ce que fait le script :
#   1. installe Node.js et git s'ils manquent ;
#   2. récupère le code dans /opt/trajectoire et crée l'utilisateur système « trajectoire » ;
#   3. lance l'app comme service systemd, joignable seulement depuis le VPS (127.0.0.1) ;
#   4. la publie en HTTPS sur le sous-domaine, via le serveur web déjà présent :
#      Caddy ou nginx (+ certificat Let's Encrypt). S'il n'y en a aucun, installe Caddy.
set -euo pipefail

DOMAIN="${1:-}"
REPO="${REPO:-https://github.com/keysaw7/trajectoire.git}"
BRANCH="${BRANCH:-main}"
APP_DIR=/opt/trajectoire
APP_USER=trajectoire
PORT="${PORT:-3170}"

say()  { printf '\n\033[1;35m▸ %s\033[0m\n' "$*"; }
fail() { printf '\n\033[1;31m✗ %s\033[0m\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || fail "Lance le script en root : sudo bash install.sh <sous-domaine>"
[[ "$DOMAIN" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$ ]] \
  || fail "Indique le sous-domaine, par exemple : sudo bash install.sh trajectoire.proximadeus.tech"
command -v apt-get >/dev/null || fail "Ce script vise Debian/Ubuntu (apt-get introuvable)."
command -v systemctl >/dev/null || fail "systemd est nécessaire."

# ---------- 0. Le sous-domaine pointe-t-il bien ici ? ----------
say "Vérification du DNS de $DOMAIN"
SERVER_IP="$(curl -4 -fsS --max-time 8 https://api.ipify.org || true)"
DOMAIN_IP="$(getent ahostsv4 "$DOMAIN" | awk 'NR==1{print $1}' || true)"
if [ -z "$DOMAIN_IP" ]; then
  fail "$DOMAIN ne pointe encore nulle part. Crée l'enregistrement DNS A « $DOMAIN → ${SERVER_IP:-IP du VPS} », attends quelques minutes, puis relance."
elif [ -n "$SERVER_IP" ] && [ "$DOMAIN_IP" != "$SERVER_IP" ]; then
  fail "$DOMAIN pointe vers $DOMAIN_IP, mais ce VPS a l'IP $SERVER_IP. Corrige l'enregistrement DNS A, puis relance."
fi
echo "OK : $DOMAIN → $DOMAIN_IP"

# ---------- 1. Node.js et git ----------
say "Paquets nécessaires"
export DEBIAN_FRONTEND=noninteractive
NEED=()
command -v git >/dev/null || NEED+=(git)
command -v curl >/dev/null || NEED+=(curl)
if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 18 ]; then
  NEED+=(nodejs)
fi
if [ ${#NEED[@]} -gt 0 ]; then
  apt-get update -qq
  apt-get install -y -qq "${NEED[@]}"
fi
NODE_BIN="$(command -v node)"
[ "$("$NODE_BIN" -p 'process.versions.node.split(".")[0]')" -ge 18 ] \
  || fail "Node.js 18 ou plus est nécessaire (version trouvée : $("$NODE_BIN" -v))."
echo "Node $("$NODE_BIN" -v), $(git --version)"

# ---------- 2. Code et utilisateur ----------
say "Code dans $APP_DIR"
id "$APP_USER" >/dev/null 2>&1 || useradd --system --home-dir "$APP_DIR" --shell /usr/sbin/nologin "$APP_USER"
if [ -d "$APP_DIR/.git" ]; then
  git -C "$APP_DIR" fetch -q origin "$BRANCH"
  git -C "$APP_DIR" reset -q --hard "origin/$BRANCH"
else
  git clone -q --branch "$BRANCH" "$REPO" "$APP_DIR"
fi
chown -R root:root "$APP_DIR"
install -d -m 700 -o "$APP_USER" -g "$APP_USER" "$APP_DIR/data"
echo "Version : $(git -C "$APP_DIR" log -1 --format='%h %s')"

# ---------- 3. Service systemd ----------
say "Service trajectoire (port local $PORT)"
if ss -ltnH "sport = :$PORT" | grep -q . && ! systemctl is-active -q trajectoire; then
  fail "Le port $PORT est déjà pris sur ce VPS. Relance avec un autre : PORT=3180 sudo -E bash install.sh $DOMAIN"
fi
cat > /etc/systemd/system/trajectoire.service <<EOF
[Unit]
Description=Trajectoire
After=network.target

[Service]
User=$APP_USER
Group=$APP_USER
WorkingDirectory=$APP_DIR
Environment=NODE_ENV=production HOST=127.0.0.1 PORT=$PORT
ExecStart=$NODE_BIN $APP_DIR/serve.js
Restart=always
RestartSec=2
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=$APP_DIR/data

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable -q trajectoire
systemctl restart trajectoire
for _ in $(seq 1 20); do curl -fsS -o /dev/null "http://127.0.0.1:$PORT/api/me" && break; sleep 0.5; done
curl -fsS -o /dev/null "http://127.0.0.1:$PORT/api/me" \
  || fail "L'app ne répond pas. Journal : journalctl -u trajectoire -n 50"
echo "OK : l'app répond en local"

# ---------- 4. HTTPS sur le sous-domaine ----------
WEB="$(ss -ltnpH '( sport = :80 or sport = :443 )' | grep -oE '"(caddy|nginx|apache2|httpd|traefik|docker-proxy|haproxy|litespeed|lshttpd|openlitespeed)"' | tr -d '"' | sort -u | head -1 || true)"
if [ -z "$WEB" ] && ss -ltnH '( sport = :80 or sport = :443 )' | grep -q .; then WEB=inconnu; fi

case "${WEB:-aucun}" in
  caddy|aucun)
    if [ "${WEB:-aucun}" = aucun ]; then
      say "Aucun serveur web sur 80/443 : installation de Caddy"
      apt-get install -y -qq caddy
    else
      say "Caddy déjà présent : ajout du site"
    fi
    CADDYFILE=/etc/caddy/Caddyfile
    touch "$CADDYFILE"
    if ! grep -q "^$DOMAIN {" "$CADDYFILE"; then
      cp "$CADDYFILE" "$CADDYFILE.avant-trajectoire.$(date +%s)"
      # première installation de Caddy : on retire la page d'exemple sur :80
      if [ "${WEB:-aucun}" = aucun ] && grep -q '^:80 {' "$CADDYFILE"; then : > "$CADDYFILE"; fi
      printf '\n%s {\n\tencode gzip\n\treverse_proxy 127.0.0.1:%s\n}\n' "$DOMAIN" "$PORT" >> "$CADDYFILE"
    else
      sed -i "/^$DOMAIN {/,/^}/ s#reverse_proxy .*#reverse_proxy 127.0.0.1:$PORT#" "$CADDYFILE"
    fi
    caddy validate --config "$CADDYFILE" --adapter caddyfile >/dev/null
    systemctl enable -q caddy
    systemctl reload caddy 2>/dev/null || systemctl restart caddy
    ;;
  nginx)
    say "nginx déjà présent : ajout du site + certificat Let's Encrypt"
    command -v certbot >/dev/null || apt-get install -y -qq certbot python3-certbot-nginx
    SITE=/etc/nginx/sites-available/trajectoire
    if [ ! -f "$SITE" ]; then
      cat > "$SITE" <<EOF
server {
    listen 80;
    listen [::]:80;
    server_name $DOMAIN;
    client_max_body_size 3m;

    location / {
        proxy_pass http://127.0.0.1:$PORT;
        proxy_set_header Host \$host;
        proxy_set_header X-Forwarded-For \$remote_addr;
        proxy_set_header X-Forwarded-Proto \$scheme;
    }
}
EOF
      ln -sf "$SITE" /etc/nginx/sites-enabled/trajectoire
    else
      sed -i "s#proxy_pass http://127.0.0.1:[0-9]*;#proxy_pass http://127.0.0.1:$PORT;#" "$SITE"
    fi
    nginx -t -q
    systemctl reload nginx
    certbot --nginx -d "$DOMAIN" --non-interactive --agree-tos --register-unsafely-without-email --redirect --keep-until-expiring -q
    systemctl reload nginx
    ;;
  *)
    fail "Les ports 80/443 sont tenus par « $WEB », que ce script ne sait pas configurer.
L'app tourne déjà sur http://127.0.0.1:$PORT : il reste à ajouter dans ce serveur web
un site $DOMAIN qui redirige vers cette adresse (avec les en-têtes X-Forwarded-For et X-Forwarded-Proto)."
    ;;
esac

# ---------- 5. Vérification ----------
say "Vérification en HTTPS"
for _ in $(seq 1 30); do curl -fsS -o /dev/null "https://$DOMAIN/api/me" && break; sleep 2; done
if curl -fsS -o /dev/null "https://$DOMAIN/api/me"; then
  printf '\n\033[1;32m✓ Trajectoire est en ligne : https://%s\033[0m\n' "$DOMAIN"
  echo "  Données : $APP_DIR/data  ·  Journal : journalctl -u trajectoire -f  ·  Mise à jour : relancer ce script"
else
  fail "Le site ne répond pas encore en HTTPS. Vérifie que les ports 80 et 443 sont ouverts dans le pare-feu du VPS (et dans celui de l'hébergeur), puis relance."
fi
