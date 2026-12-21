#!/usr/bin/env bash
# ==============================================================================
# ARA — Script d'installation & de blindage automatisé (Ubuntu / Debian VPS)
# Usage :
#   sudo bash scripts/install.sh
#   ARA_DOMAIN="ara.mon-domaine.fr" sudo -E bash install.sh
# Ce script est idempotent et peut être relancé sans risque pour mettre à jour.
# ==============================================================================
set -euo pipefail

GREEN='\033[0;32m'
BLUE='\033[0;34m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
NC='\033[0m'

log_info()  { echo -e "${BLUE}[ARA]${NC} $1"; }
log_ok()    { echo -e "${GREEN}[OK]${NC} $1"; }
log_warn()  { echo -e "${YELLOW}[WARN]${NC} $1"; }
log_err()   { echo -e "${RED}[ERREUR]${NC} $1"; }

if [[ "${EUID}" -ne 0 ]]; then
  log_err "Ce script doit être exécuté avec sudo : sudo bash install.sh"
  exit 1
fi

# Détermination automatique de la racine du projet (fonctionne depuis ./install.sh ou ./scripts/install.sh)
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ -f "${SCRIPT_DIR}/package.json" ]]; then
  APP_DIR="${SCRIPT_DIR}"
elif [[ -f "${SCRIPT_DIR}/../package.json" ]]; then
  APP_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
else
  log_err "Impossible de localiser package.json depuis ${SCRIPT_DIR}."
  exit 1
fi

APP_USER="${SUDO_USER:-$(whoami)}"
if [[ "${APP_USER}" == "root" ]] && id -u ubuntu &>/dev/null; then
  APP_USER="ubuntu"
fi

log_info "Installation & durcissement d'Ara dans : ${APP_DIR} (utilisateur service : ${APP_USER})"

# ------------------------------------------------------------------------------
# 0. Swap automatique (8 Go) + vm.swappiness=10 si RAM <= 20 Go
# ------------------------------------------------------------------------------
TOTAL_RAM_MB="$(awk '/MemTotal/ {printf "%d", $2/1024}' /proc/meminfo 2>/dev/null || echo 0)"
ACTIVE_SWAP_MB="$(free -m 2>/dev/null | awk '/^Swap:/ {print $2}' || echo 0)"
FREE_DISK_MB="$(df -Pm / 2>/dev/null | awk 'NR==2 {print $4}' || echo 0)"
if [[ "${TOTAL_RAM_MB}" -lt 20480 ]] && [[ "${ACTIVE_SWAP_MB:-0}" -lt 6144 ]] && [[ "${FREE_DISK_MB:-0}" -gt 12288 ]]; then
  log_info "0/9 — Configuration d'un fichier d'échange (/swapfile, 8 Go) pour prévenir les OOM..."
  swapoff /swapfile 2>/dev/null || true
  if fallocate -l 8G /swapfile 2>/dev/null || dd if=/dev/zero of=/swapfile bs=1M count=8192 status=none; then
    chmod 600 /swapfile
    mkswap /swapfile >/dev/null
    swapon /swapfile
    if ! grep -q "^/swapfile " /etc/fstab; then
      echo "/swapfile none swap sw 0 0" >> /etc/fstab
    fi
    log_ok "Swap 8 Go activé."
  else
    log_warn "Impossible de créer /swapfile (environnement conteneurisé ?)."
  fi
fi
if sysctl -w vm.swappiness=10 >/dev/null 2>&1; then
  echo "vm.swappiness=10" > /etc/sysctl.d/99-ara-memory.conf
fi

# ------------------------------------------------------------------------------
# 1. Prérequis système (Node.js 20, Docker, UFW, Fail2ban, outils)
# ------------------------------------------------------------------------------
log_info "1/9 — Vérification des prérequis système (Node.js 20, Docker, UFW, Fail2ban, OCR)..."
if command -v timedatectl &>/dev/null; then
  timedatectl set-timezone Europe/Paris 2>/dev/null || true
fi
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq curl git openssl ca-certificates gnupg lsb-release build-essential ufw fail2ban cron poppler-utils tesseract-ocr tesseract-ocr-fra tesseract-ocr-eng postgresql-client python3 python3-venv python3-pip

NEED_NODE=false
if ! command -v node &>/dev/null; then
  NEED_NODE=true
else
  NODE_MAJOR="$(node -v | sed -E 's/^v([0-9]+).*/\1/')"
  if [[ "${NODE_MAJOR}" -lt 20 ]]; then
    NEED_NODE=true
  fi
fi

if [[ "${NEED_NODE}" == "true" ]]; then
  log_info "Installation de Node.js 20 LTS..."
  curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
  apt-get install -y -qq nodejs
fi
log_ok "Node.js $(node -v) & npm $(npm -v) prêts."

if ! command -v docker &>/dev/null; then
  log_info "Installation de Docker Engine & Docker Compose..."
  install -m 0755 -d /etc/apt/keyrings
  . /etc/os-release
  curl -fsSL "https://download.docker.com/linux/${ID}/gpg" | gpg --dearmor -o /etc/apt/keyrings/docker.gpg --yes
  chmod a+r /etc/apt/keyrings/docker.gpg
  echo \
    "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/${ID} \
    ${VERSION_CODENAME} stable" | tee /etc/apt/sources.list.d/docker.list >/dev/null
  apt-get update -qq
  apt-get install -y -qq docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  systemctl enable --now docker
fi

if ! docker compose version &>/dev/null; then
  apt-get install -y -qq docker-compose-plugin
fi
log_ok "Docker $(docker --version) & Docker Compose prêts."

# ------------------------------------------------------------------------------
# 2. Configuration réseau / domaine & fichier .env sécurisé
# ------------------------------------------------------------------------------
log_info "2/9 — Configuration sécurisée de .env & domaine..."
cd "${APP_DIR}"
mkdir -p "${APP_DIR}/storage/uploads" "${APP_DIR}/storage/backups"
chmod 750 "${APP_DIR}/storage/uploads" "${APP_DIR}/storage/backups"

SERVER_IP="$(hostname -I 2>/dev/null | awk '{print $1}' || echo '127.0.0.1')"
ARA_DOMAIN="${ARA_DOMAIN:-}"
if [[ -z "${ARA_DOMAIN}" ]] && [[ -t 0 ]]; then
  echo -e "${BLUE}[ARA]${NC} Nom de domaine pour HTTPS automatique Caddy (ex: ara.mon-domaine.fr)"
  read -r -t 10 -p "      Laisser vide pour accès IP/HTTP direct [10s timeout] : " ARA_DOMAIN || true
fi
ARA_DOMAIN="$(echo "${ARA_DOMAIN}" | tr -d '[:space:]')"

TARGET_NEXTAUTH_URL="http://${SERVER_IP}"
if [[ -n "${ARA_DOMAIN}" ]]; then
  TARGET_NEXTAUTH_URL="https://${ARA_DOMAIN}"
fi

CPU_CORES="$(nproc 2>/dev/null || echo 4)"
if [[ "${CPU_CORES}" -lt 2 ]]; then CPU_CORES=2; fi
TARGET_OLLAMA_THREADS="${OLLAMA_NUM_THREAD:-$((CPU_CORES >= 6 ? CPU_CORES - 1 : CPU_CORES))}"
TARGET_OLLAMA_PARALLEL=1
TARGET_OLLAMA_BATCH=512
if [[ "${CPU_CORES}" -ge 6 ]] && [[ "${TOTAL_RAM_MB:-0}" -ge 14000 ]]; then
  TARGET_OLLAMA_PARALLEL=2
  TARGET_OLLAMA_BATCH=1024
fi

if [[ ! -f "${APP_DIR}/.env" ]]; then
  PG_PASS="$(openssl rand -hex 32)"
  AUTH_SEC="$(openssl rand -hex 32)"
  TARGET_OLLAMA_MODEL="${OLLAMA_MODEL:-gemma3:12b}"
  TARGET_OLLAMA_EMBED="${OLLAMA_EMBED_MODEL:-nomic-embed-text}"
  cat > "${APP_DIR}/.env" <<EOF
DATABASE_URL="postgresql://ara:${PG_PASS}@127.0.0.1:5432/ara?schema=public&connection_limit=25&pool_timeout=20"
POSTGRES_USER="ara"
POSTGRES_PASSWORD="${PG_PASS}"
POSTGRES_DB="ara"
AUTH_SECRET="${AUTH_SEC}"
AUTH_TRUST_HOST="true"
NEXTAUTH_URL="${TARGET_NEXTAUTH_URL}"
OLLAMA_HOST="http://127.0.0.1:11434"
OLLAMA_MODEL="${TARGET_OLLAMA_MODEL}"
OLLAMA_EMBED_MODEL="${TARGET_OLLAMA_EMBED}"
OLLAMA_NUM_THREAD="${TARGET_OLLAMA_THREADS}"
OLLAMA_CONCURRENCY="${TARGET_OLLAMA_PARALLEL}"
OLLAMA_NUM_BATCH="${TARGET_OLLAMA_BATCH}"
OLLAMA_NUM_CTX="6144"
OLLAMA_KEEP_ALIVE="30m"
OLLAMA_TIMEOUT_MS="1200000"
GEMINI_API_KEY=""
GEMINI_FALLBACK_ENABLED="true"
GEMINI_RPM_LIMIT="12"
UPLOAD_DIR="./storage/uploads"
PORT="3000"
EOF
  log_ok "Fichier .env généré avec secrets aléatoires (openssl rand -hex 32)."
else
  if grep -q '^NEXTAUTH_URL=' "${APP_DIR}/.env"; then
    sed -i "s|^NEXTAUTH_URL=.*|NEXTAUTH_URL=\"${TARGET_NEXTAUTH_URL}\"|" "${APP_DIR}/.env"
  else
    echo "NEXTAUTH_URL=\"${TARGET_NEXTAUTH_URL}\"" >> "${APP_DIR}/.env"
  fi
  if ! grep -q '^AUTH_TRUST_HOST=' "${APP_DIR}/.env"; then
    echo 'AUTH_TRUST_HOST="true"' >> "${APP_DIR}/.env"
  fi
  log_ok "Fichier .env existant conservé et NEXTAUTH_URL mis à jour (${TARGET_NEXTAUTH_URL})."
fi
chmod 600 "${APP_DIR}/.env"

set -a
# shellcheck disable=SC1091
source "${APP_DIR}/.env"
set +a

# ------------------------------------------------------------------------------
# 3. Démarrage de PostgreSQL 16 + pgvector via Docker Compose (loopback uniquement)
# ------------------------------------------------------------------------------
log_info "3/9 — Démarrage de PostgreSQL 16 + pgvector..."
docker compose up -d

log_info "Attente de disponibilité de PostgreSQL (pg_isready)..."
RETRIES=30
until docker compose exec -T postgres pg_isready -U "${POSTGRES_USER:-ara}" -d "${POSTGRES_DB:-ara}" &>/dev/null; do
  RETRIES=$((RETRIES - 1))
  if [[ "${RETRIES}" -le 0 ]]; then
    log_err "PostgreSQL n'a pas démarré dans le temps imparti."
    exit 1
  fi
  sleep 2
done
log_ok "PostgreSQL 16 + pgvector prêt (127.0.0.1:5432)."

# ------------------------------------------------------------------------------
# 4. Installation d'Ollama (strictement lié à 127.0.0.1) & modèles IA locaux
# ------------------------------------------------------------------------------
log_info "4/9 — Installation et confinement d'Ollama sur 127.0.0.1:11434..."
if ! command -v ollama &>/dev/null; then
  curl -fsSL https://ollama.com/install.sh | sh
fi

if systemctl list-unit-files | grep -q "ollama.service"; then
  mkdir -p /etc/systemd/system/ollama.service.d
  cat > /etc/systemd/system/ollama.service.d/override.conf <<EOF
[Unit]
StartLimitIntervalSec=0

[Service]
Environment="OLLAMA_HOST=127.0.0.1:11434"
Environment="OLLAMA_NUM_PARALLEL=${TARGET_OLLAMA_PARALLEL}"
Environment="OLLAMA_MAX_LOADED_MODELS=2"
Environment="OLLAMA_KEEP_ALIVE=30m"
Environment="OLLAMA_FLASH_ATTENTION=1"
Environment="OLLAMA_KV_CACHE_TYPE=q8_0"
Nice=5
OOMScoreAdjust=400
Restart=always
RestartSec=3
EOF
  systemctl daemon-reload
  systemctl enable --now ollama
  systemctl restart ollama
fi

OLLAMA_RETRIES=15
until curl -sf http://127.0.0.1:11434/api/tags &>/dev/null; do
  OLLAMA_RETRIES=$((OLLAMA_RETRIES - 1))
  if [[ "${OLLAMA_RETRIES}" -le 0 ]]; then
    log_warn "Service Ollama non joignable sur 127.0.0.1:11434. Lancement local en arrière-plan..."
    OLLAMA_HOST="127.0.0.1:11434" nohup ollama serve >/var/log/ollama-ara.log 2>&1 &
    sleep 3
    break
  fi
  sleep 2
done

if curl -sf http://127.0.0.1:11434/api/tags &>/dev/null; then
  log_info "Téléchargement du modèle d'embeddings : ${OLLAMA_EMBED_MODEL:-nomic-embed-text}..."
  ollama pull "${OLLAMA_EMBED_MODEL:-nomic-embed-text}"
  log_info "Téléchargement du modèle conversationnel : ${OLLAMA_MODEL:-gemma3:12b}..."
  ollama pull "${OLLAMA_MODEL:-gemma3:12b}"
  log_ok "Modèles Ollama téléchargés et isolés sur 127.0.0.1:11434."
else
  log_warn "Impossible de joindre Ollama pour télécharger les modèles. Ara fonctionnera normalement sans IA jusqu'au démarrage d'Ollama."
fi

# ------------------------------------------------------------------------------
# 5. Dépendances NPM, synchronisation Prisma & Build de production Next.js
# ------------------------------------------------------------------------------
log_info "5/9 — Installation NPM, migrations Prisma et build de production..."
cd "${APP_DIR}"
npm ci
npx prisma generate
npx prisma migrate deploy || true
npx prisma db push --skip-generate
npm run build
if command -v python3 &>/dev/null; then
  log_info "Installation de l'environnement Python vision (PyMuPDF + RapidOCR + Pillow)..."
  python3 -m venv "${APP_DIR}/.venv-vision" 2>/dev/null || true
  if [[ -x "${APP_DIR}/.venv-vision/bin/pip" ]]; then
    "${APP_DIR}/.venv-vision/bin/pip" install --quiet --upgrade pip pymupdf pillow rapidocr-onnxruntime || log_warn "Installation partielle .venv-vision (fallback Node/Tesseract actif)."
  fi
fi
chown -R "${APP_USER}:${APP_USER}" "${APP_DIR}"
chmod 600 "${APP_DIR}/.env"
chmod 750 "${APP_DIR}/storage/uploads" "${APP_DIR}/storage/backups"
log_ok "Application Ara compilée et schéma PostgreSQL synchronisé."

# ------------------------------------------------------------------------------
# 6. Configuration du service systemd (/etc/systemd/system/ara.service)
# ------------------------------------------------------------------------------
log_info "6/9 — Configuration du service systemd ara.service..."
NPM_BIN="$(command -v npm)"

cat > /etc/systemd/system/ara.service <<EOF
[Unit]
Description=Ara — Plateforme Collaborative Académique (Next.js + Socket.io)
After=network.target docker.service ollama.service
Wants=docker.service
StartLimitIntervalSec=0

[Service]
Type=simple
User=${APP_USER}
WorkingDirectory=${APP_DIR}
EnvironmentFile=${APP_DIR}/.env
Environment=NODE_ENV=production
Environment="NODE_OPTIONS=--max-old-space-size=3072"
ExecStart=${NPM_BIN} run start
Restart=always
RestartSec=3
OOMScoreAdjust=-500
LimitNOFILE=65535
StandardOutput=journal
StandardError=journal
SyslogIdentifier=ara

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable ara
systemctl restart ara
log_ok "Service systemd 'ara.service' actif."

# ------------------------------------------------------------------------------
# 7. Reverse Proxy Caddy (HTTPS Let's Encrypt / Port 80 + WebSockets Socket.io)
# ------------------------------------------------------------------------------
log_info "7/9 — Installation et configuration du Reverse Proxy Caddy..."
if ! command -v caddy &>/dev/null; then
  apt-get install -y -qq debian-keyring debian-archive-keyring apt-transport-https || true
  if curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg --yes && \
     curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null; then
    apt-get update -qq && apt-get install -y -qq caddy || log_warn "Installation de Caddy via Cloudsmith échouée."
  else
    apt-get install -y -qq caddy || log_warn "Paquet Caddy indisponible ; accès direct sur le port ${PORT:-3000}."
  fi
fi

if command -v caddy &>/dev/null; then
  CADDY_SITE=":80"
  if [[ -n "${ARA_DOMAIN}" ]]; then
    CADDY_SITE="${ARA_DOMAIN}"
  fi

  cat > /etc/caddy/Caddyfile <<EOF
${CADDY_SITE} {
	encode gzip zstd

	request_body {
		max_size 300MB
	}

	header {
		X-Robots-Tag "noindex, nofollow, noarchive, nosnippet, noimageindex"
		X-Content-Type-Options "nosniff"
		X-Frame-Options "SAMEORIGIN"
		Referrer-Policy "same-origin"
		-Server
	}

	reverse_proxy 127.0.0.1:${PORT:-3000} {
		lb_try_duration 15s
		lb_try_interval 500ms
		transport http {
			read_timeout 25m
			write_timeout 25m
			response_header_timeout 25m
		}
	}
}
EOF
  systemctl enable --now caddy
  systemctl reload caddy || systemctl restart caddy
  log_ok "Caddy configuré (${CADDY_SITE} -> 127.0.0.1:${PORT:-3000}, WebSockets Socket.io natifs)."
fi

# ------------------------------------------------------------------------------
# 8. Pare-feu UFW & Fail2ban SSH
# ------------------------------------------------------------------------------
log_info "8/9 — Durcissement pare-feu UFW & protection SSH Fail2ban..."
systemctl enable --now fail2ban
if [[ ! -f /etc/fail2ban/jail.d/ara-ssh.local ]]; then
  cat > /etc/fail2ban/jail.d/ara-ssh.local <<'EOF'
[sshd]
enabled = true
maxretry = 5
bantime = 1h
findtime = 10m
EOF
  systemctl restart fail2ban || true
fi

ufw --force default deny incoming >/dev/null
ufw --force default allow outgoing >/dev/null
ufw allow 22/tcp comment 'SSH' >/dev/null
ufw allow 80/tcp comment 'HTTP / Caddy ACME' >/dev/null
ufw allow 443/tcp comment 'HTTPS / Caddy' >/dev/null
ufw allow 3000/tcp comment 'Ara direct fallback' >/dev/null
ufw deny 5432/tcp comment 'Block external PostgreSQL' >/dev/null
ufw deny 11434/tcp comment 'Block external Ollama' >/dev/null
ufw --force enable >/dev/null
log_ok "Pare-feu UFW actif (22, 80, 443, 3000 ouverts ; 5432 et 11434 bloqués depuis l'extérieur)."

# ------------------------------------------------------------------------------
# 9. Sauvegarde quotidienne automatisée (PostgreSQL + PDFs, rétention 7 jours)
# ------------------------------------------------------------------------------
log_info "9/9 — Mise en place des sauvegardes automatiques quotidiennes (03h30)..."
cat > /usr/local/bin/ara-backup.sh <<EOF
#!/usr/bin/env bash
set -euo pipefail
APP_DIR="${APP_DIR}"
APP_USER="${APP_USER}"
BACKUP_DIR="\${APP_DIR}/storage/backups"
mkdir -p "\${BACKUP_DIR}" "\${APP_DIR}/storage/uploads"
set -a
source "\${APP_DIR}/.env"
set +a

STAMP="\$(date +%Y%m%d_%H%M%S)"
cd "\${APP_DIR}"
docker compose exec -T postgres pg_dump -U "\${POSTGRES_USER:-ara}" "\${POSTGRES_DB:-ara}" | gzip > "\${BACKUP_DIR}/db_\${STAMP}.sql.gz"
tar -czf "\${BACKUP_DIR}/uploads_\${STAMP}.tar.gz" -C "\${APP_DIR}/storage" uploads
chmod 640 "\${BACKUP_DIR}/db_\${STAMP}.sql.gz" "\${BACKUP_DIR}/uploads_\${STAMP}.tar.gz"
chown -R "\${APP_USER}:\${APP_USER}" "\${BACKUP_DIR}" || true
find "\${BACKUP_DIR}" -type f -mtime +7 -delete
EOF
chmod 700 /usr/local/bin/ara-backup.sh

cat > /etc/cron.d/ara-backup <<'EOF'
30 3 * * * root /usr/local/bin/ara-backup.sh >> /var/log/ara-backup.log 2>&1
EOF
chmod 644 /etc/cron.d/ara-backup

cat > /usr/local/bin/ara-watchdog.sh <<EOF
#!/usr/bin/env bash
set -u
APP_DIR="${APP_DIR}"
LOG_FILE="/var/log/ara-watchdog.log"
APP_PORT="3000"
if [[ -f "\${APP_DIR}/.env" ]]; then
  ENV_PORT="\$(grep -E '^PORT=' "\${APP_DIR}/.env" | tail -n1 | cut -d= -f2- | tr -d '\"[:space:]' || true)"
  if [[ -n "\${ENV_PORT}" ]]; then APP_PORT="\${ENV_PORT}"; fi
fi

log_wd() {
  echo "[\$(date '+%Y-%m-%d %H:%M:%S')] \$1" >> "\${LOG_FILE}"
  if [[ -f "\${LOG_FILE}" ]] && [[ \$(wc -l < "\${LOG_FILE}") -gt 500 ]]; then
    tail -n 400 "\${LOG_FILE}" > "\${LOG_FILE}.tmp" && mv "\${LOG_FILE}.tmp" "\${LOG_FILE}"
  fi
}

# 1. PostgreSQL (Docker)
if command -v docker >/dev/null 2>&1 && [[ -f "\${APP_DIR}/docker-compose.yml" ]]; then
  if ! (cd "\${APP_DIR}" && docker compose ps --status running --services 2>/dev/null | grep -qx "postgres"); then
    log_wd "PostgreSQL arrêté -> relance docker compose up -d"
    (cd "\${APP_DIR}" && docker compose up -d) >> "\${LOG_FILE}" 2>&1 || true
  fi
fi

# 2. Ara HTTP healthz (2 essais espacés de 5s)
if ! curl -sf --max-time 4 "http://127.0.0.1:\${APP_PORT}/api/healthz" >/dev/null 2>&1; then
  sleep 5
  if ! curl -sf --max-time 4 "http://127.0.0.1:\${APP_PORT}/api/healthz" >/dev/null 2>&1; then
    log_wd "Ara KO sur :\${APP_PORT}/api/healthz -> systemctl restart ara"
    systemctl restart ara >> "\${LOG_FILE}" 2>&1 || true
  fi
fi

# 3. Ollama
if systemctl list-unit-files 2>/dev/null | grep -q "ollama.service"; then
  if ! curl -sf --max-time 4 "http://127.0.0.1:11434/api/tags" >/dev/null 2>&1; then
    log_wd "Ollama injoignable -> systemctl restart ollama"
    systemctl restart ollama >> "\${LOG_FILE}" 2>&1 || true
  fi
fi

# 4. Caddy
if systemctl list-unit-files 2>/dev/null | grep -q "caddy.service"; then
  if ! systemctl is-active --quiet caddy; then
    log_wd "Caddy inactif -> systemctl restart caddy"
    systemctl restart caddy >> "\${LOG_FILE}" 2>&1 || true
  fi
fi
EOF
chmod 700 /usr/local/bin/ara-watchdog.sh

cat > /etc/cron.d/ara-watchdog <<'EOF'
*/2 * * * * root /usr/local/bin/ara-watchdog.sh
EOF
chmod 644 /etc/cron.d/ara-watchdog
systemctl enable --now cron || true
log_ok "Sauvegarde quotidienne (03h30) et watchdog auto-réparateur (toutes les 2 min) configurés."

# ------------------------------------------------------------------------------
# Récapitulatif final
# ------------------------------------------------------------------------------
echo ""
echo "=============================================================================="
echo -e "${GREEN}  INSTALLATION & DURCISSEMENT D'ARA TERMINÉS AVEC SUCCÈS !${NC}"
echo "=============================================================================="
if [[ -n "${ARA_DOMAIN}" ]]; then
  echo "  URL HTTPS        : https://${ARA_DOMAIN}"
else
  echo "  URL HTTP Caddy   : http://${SERVER_IP}"
  echo "  URL directe      : http://${SERVER_IP}:${PORT:-3000}"
fi
echo "  Stockage PDF     : ${APP_DIR}/storage/uploads (chmod 750)"
echo "  Sauvegardes      : ${APP_DIR}/storage/backups (tous les jours à 03h30, 7j)"
echo "  Base de données  : Docker 'ara-postgres' (PostgreSQL 16 + pgvector sur 127.0.0.1)"
echo "  IA Spix          : Ollama (${OLLAMA_MODEL:-gemma3:12b}) isolé sur 127.0.0.1:11434"
echo "  Sécurité         : UFW + Fail2ban + X-Robots-Tag noindex + robots.txt anti-IA"
echo ""
echo "  Astuce confidentialité :"
echo "    Activez la validation admin : créez votre compte Responsable d'Année"
echo "    en premier, puis validez chaque étudiant depuis /admin."
echo ""
echo "  Commandes utiles :"
echo "    - Logs app         : journalctl -u ara -f"
echo "    - Backup manuel    : sudo /usr/local/bin/ara-backup.sh"
echo "    - Redémarrer Caddy : sudo systemctl reload caddy"
echo "=============================================================================="
