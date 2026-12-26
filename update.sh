#!/usr/bin/env bash
# ==============================================================================
# ARA — Script de mise à jour rapide en production (Ubuntu / Debian VPS)
# Usage :
#   sudo bash update.sh   (ou simplement : bash update.sh)
# ==============================================================================
set -euo pipefail

main() {
  local GREEN='\033[0;32m'
  local BLUE='\033[0;34m'
  local YELLOW='\033[1;33m'
  local RED='\033[0;31m'
  local NC='\033[0m'

  log_info() { echo -e "${BLUE}[ARA-UPDATE]${NC} $1"; }
  log_ok()   { echo -e "${GREEN}[OK]${NC} $1"; }
  log_warn() { echo -e "${YELLOW}[WARN]${NC} $1"; }
  log_err()  { echo -e "${RED}[ERREUR]${NC} $1"; }

  # Élévation automatique en root via sudo
  if [[ "${EUID}" -ne 0 ]]; then
    exec sudo -E bash "$0" "$@"
  fi

  # Détermination automatique de la racine du projet (./update.sh ou ./scripts/update.sh)
  local SCRIPT_DIR
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  local APP_DIR
  if [[ -f "${SCRIPT_DIR}/package.json" ]]; then
    APP_DIR="${SCRIPT_DIR}"
  elif [[ -f "${SCRIPT_DIR}/../package.json" ]]; then
    APP_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
  else
    log_err "Impossible de localiser package.json depuis ${SCRIPT_DIR}."
    exit 1
  fi

  local APP_USER
  APP_USER="$(stat -c '%U' "${APP_DIR}" 2>/dev/null || echo "${SUDO_USER:-root}")"
  if [[ "${APP_USER}" == "root" ]] && id -u ubuntu &>/dev/null; then
    APP_USER="ubuntu"
  fi

  # Capture optionnelle des clés Gemini passées via env (ex: GEMINI_API_KEY="k1,k2" sudo -E bash update.sh)
  local PASSED_GEMINI_KEYS="${GEMINI_API_KEY:-}"

  cd "${APP_DIR}"
  log_info "Mise à jour d'Ara dans : ${APP_DIR} (utilisateur : ${APP_USER})"

  # ----------------------------------------------------------------------------
  # 1/5 — Nettoyage des sauvegardes automatiques et fichiers temporaires
  # ----------------------------------------------------------------------------
  log_info "1/5 — Nettoyage des sauvegardes automatiques et fichiers temporaires..."
  rm -f /etc/cron.d/ara-backup /usr/local/bin/ara-backup.sh /var/log/ara-backup.log
  rm -rf "${APP_DIR}/storage/backups/"* /tmp/ara-* 2>/dev/null || true
  journalctl --vacuum-size=200M >/dev/null 2>&1 || true
  log_ok "Sauvegardes automatiques supprimées et espace temporaire nettoyé."

  # ----------------------------------------------------------------------------
  # 2/5 — Mise à jour Git depuis GitHub (.env et storage/ conservés)
  # ----------------------------------------------------------------------------
  log_info "2/5 — Récupération de la dernière version depuis GitHub..."
  git config --global --add safe.directory "${APP_DIR}" 2>/dev/null || true

  local BRANCH
  BRANCH="$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo 'main')"
  if [[ "${BRANCH}" == "HEAD" ]] || [[ -z "${BRANCH}" ]]; then
    BRANCH="main"
  fi

  git fetch origin
  if git show-ref --verify --quiet "refs/remotes/origin/${BRANCH}"; then
    git reset --hard "origin/${BRANCH}"
  else
    git reset --hard "origin/main"
  fi

  local COMMIT_INFO
  COMMIT_INFO="$(git log -1 --oneline)"
  log_ok "Code à jour sur ${BRANCH} (${COMMIT_INFO})."

  # ----------------------------------------------------------------------------
  # 3/5 — Vérification .env & PostgreSQL
  # ----------------------------------------------------------------------------
  log_info "3/5 — Vérification de .env et de PostgreSQL..."
  if [[ ! -f "${APP_DIR}/.env" ]]; then
    log_err "Fichier .env introuvable dans ${APP_DIR}. Lancez d'abord : sudo bash install.sh"
    exit 1
  fi

  # Alignement horloge système sur Europe/Paris (heures creuses 00h–07h & Quiz 06h00)
  if command -v timedatectl &>/dev/null; then
    timedatectl set-timezone Europe/Paris 2>/dev/null || true
  fi

  # Swap automatique 8 Go + swappiness=10 (anti-OOM avec Ollama parallèle + Next.js)
  local TOTAL_RAM_MB ACTIVE_SWAP_MB FREE_DISK_MB
  TOTAL_RAM_MB="$(awk '/MemTotal/ {printf "%d", $2/1024}' /proc/meminfo 2>/dev/null || echo 0)"
  ACTIVE_SWAP_MB="$(free -m 2>/dev/null | awk '/^Swap:/ {print $2}' || echo 0)"
  FREE_DISK_MB="$(df -Pm / 2>/dev/null | awk 'NR==2 {print $4}' || echo 0)"
  if [[ "${TOTAL_RAM_MB}" -lt 20480 ]] && [[ "${ACTIVE_SWAP_MB:-0}" -lt 6144 ]] && [[ "${FREE_DISK_MB:-0}" -gt 12288 ]]; then
    log_info "Agrandissement du swap à 8 Go (/swapfile)..."
    swapoff /swapfile 2>/dev/null || true
    if fallocate -l 8G /swapfile 2>/dev/null || dd if=/dev/zero of=/swapfile bs=1M count=8192 status=none; then
      chmod 600 /swapfile
      mkswap /swapfile >/dev/null
      swapon /swapfile
      if ! grep -q "^/swapfile " /etc/fstab; then
        echo "/swapfile none swap sw 0 0" >> /etc/fstab
      fi
      log_ok "Swap 8 Go actif."
    else
      log_warn "Impossible de redimensionner /swapfile."
    fi
  fi
  if sysctl -w vm.swappiness=10 >/dev/null 2>&1; then
    echo "vm.swappiness=10" > /etc/sysctl.d/99-ara-memory.conf
  fi

  # Dépendances système OCR (PDF scannés) + pg_dump client + Python Vision
  if ! command -v pdftoppm >/dev/null 2>&1 || ! command -v tesseract >/dev/null 2>&1 || ! command -v pg_dump >/dev/null 2>&1 || ! command -v python3 >/dev/null 2>&1; then
    log_info "Installation des outils OCR locaux (poppler-utils, tesseract-ocr), Python3 et postgresql-client..."
    export DEBIAN_FRONTEND=noninteractive
    apt-get update -qq
    apt-get install -y -qq poppler-utils tesseract-ocr tesseract-ocr-fra tesseract-ocr-eng postgresql-client python3 python3-venv python3-pip || log_warn "Installation partielle OCR/pg_dump/Python."
  fi

  if command -v python3 &>/dev/null && [[ ! -x "${APP_DIR}/.venv-vision/bin/python" ]]; then
    log_info "Création de l'environnement Python vision (PyMuPDF + RapidOCR + Pillow)..."
    python3 -m venv "${APP_DIR}/.venv-vision" 2>/dev/null || true
    if [[ -x "${APP_DIR}/.venv-vision/bin/pip" ]]; then
      "${APP_DIR}/.venv-vision/bin/pip" install --quiet --upgrade pip pymupdf pillow rapidocr-onnxruntime || log_warn "Installation partielle .venv-vision (fallback Node/Tesseract actif)."
    fi
  fi

  # Bascule automatique vers gemma3:12b (fidélité optimale pour le batch nocturne)
  if grep -qE '^OLLAMA_MODEL="?(qwen2\.5:7b|qwen2\.5:3b)"?$' "${APP_DIR}/.env"; then
    sed -i 's|^OLLAMA_MODEL=.*|OLLAMA_MODEL="gemma3:12b"|' "${APP_DIR}/.env"
    log_ok "Modèle Ollama configuré sur gemma3:12b dans .env."
  fi

  # Mise à niveau du pool PostgreSQL (évite la saturation sous polling/workers parallèles)
  if grep -qE '^DATABASE_URL=.*connection_limit=(5|10)\b' "${APP_DIR}/.env"; then
    sed -i -E 's#connection_limit=(5|10)\b#connection_limit=25#g' "${APP_DIR}/.env"
    if ! grep -q 'pool_timeout=' "${APP_DIR}/.env"; then
      sed -i -E 's|(DATABASE_URL="[^"]+)"|\1\&pool_timeout=20"|' "${APP_DIR}/.env"
    fi
    log_ok "DATABASE_URL mis à niveau (connection_limit=25, pool_timeout=20)."
  fi

  local CPU_CORES TARGET_OLLAMA_THREADS TARGET_OLLAMA_PARALLEL TARGET_OLLAMA_BATCH
  CPU_CORES="$(nproc 2>/dev/null || echo 4)"
  if [[ "${CPU_CORES}" -lt 2 ]]; then CPU_CORES=2; fi
  TARGET_OLLAMA_THREADS=$((CPU_CORES >= 6 ? CPU_CORES - 1 : CPU_CORES))
  TARGET_OLLAMA_PARALLEL=1
  TARGET_OLLAMA_BATCH=512
  if [[ "${CPU_CORES}" -ge 6 ]] && [[ "${TOTAL_RAM_MB:-0}" -ge 14000 ]]; then
    TARGET_OLLAMA_PARALLEL=2
    TARGET_OLLAMA_BATCH=1024
  fi

  if ! grep -q '^OLLAMA_NUM_THREAD=' "${APP_DIR}/.env"; then
    echo "OLLAMA_NUM_THREAD=\"${TARGET_OLLAMA_THREADS}\"" >> "${APP_DIR}/.env"
  elif grep -qE "^OLLAMA_NUM_THREAD=\"?(4|${CPU_CORES})\"?$" "${APP_DIR}/.env"; then
    sed -i "s|^OLLAMA_NUM_THREAD=.*|OLLAMA_NUM_THREAD=\"${TARGET_OLLAMA_THREADS}\"|" "${APP_DIR}/.env"
  fi
  if ! grep -q '^OLLAMA_CONCURRENCY=' "${APP_DIR}/.env"; then
    echo "OLLAMA_CONCURRENCY=\"${TARGET_OLLAMA_PARALLEL}\"" >> "${APP_DIR}/.env"
  fi
  if ! grep -q '^OLLAMA_NUM_BATCH=' "${APP_DIR}/.env"; then
    echo "OLLAMA_NUM_BATCH=\"${TARGET_OLLAMA_BATCH}\"" >> "${APP_DIR}/.env"
  fi
  if ! grep -q '^OLLAMA_NUM_CTX=' "${APP_DIR}/.env"; then
    echo 'OLLAMA_NUM_CTX="6144"' >> "${APP_DIR}/.env"
  fi
  if ! grep -q '^OLLAMA_KEEP_ALIVE=' "${APP_DIR}/.env"; then
    echo 'OLLAMA_KEEP_ALIVE="30m"' >> "${APP_DIR}/.env"
  fi
  if ! grep -q '^OLLAMA_TIMEOUT_MS=' "${APP_DIR}/.env"; then
    echo 'OLLAMA_TIMEOUT_MS="1200000"' >> "${APP_DIR}/.env"
  fi
  if ! grep -q '^GEMINI_FALLBACK_ENABLED=' "${APP_DIR}/.env"; then
    echo 'GEMINI_FALLBACK_ENABLED="true"' >> "${APP_DIR}/.env"
  fi
  if ! grep -q '^GEMINI_RPM_LIMIT=' "${APP_DIR}/.env"; then
    echo 'GEMINI_RPM_LIMIT="14"' >> "${APP_DIR}/.env"
  fi
  if [[ -n "${PASSED_GEMINI_KEYS}" ]]; then
    local CLEAN_GEMINI_KEYS
    CLEAN_GEMINI_KEYS="$(printf '%s' "${PASSED_GEMINI_KEYS}" | tr -d '\r\n"'\'' ')"
    if [[ -n "${CLEAN_GEMINI_KEYS}" ]]; then
      if grep -q '^GEMINI_API_KEY=' "${APP_DIR}/.env"; then
        sed -i "s#^GEMINI_API_KEY=.*#GEMINI_API_KEY=\"${CLEAN_GEMINI_KEYS}\"#" "${APP_DIR}/.env"
      else
        echo "GEMINI_API_KEY=\"${CLEAN_GEMINI_KEYS}\"" >> "${APP_DIR}/.env"
      fi
      sed -i 's#^GEMINI_FALLBACK_ENABLED=.*#GEMINI_FALLBACK_ENABLED="true"#' "${APP_DIR}/.env"
      chmod 600 "${APP_DIR}/.env"
      log_ok "Clés Gemini enregistrées dans .env (chmod 600, hors Git)."
    fi
  fi

  # Optimisation Ollama : parallélisme adapté à la VM, flash attention + KV cache q8_0, auto-restart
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
    systemctl restart ollama || true
    local OLLAMA_WAIT=12
    until curl -sf http://127.0.0.1:11434/api/tags &>/dev/null || [[ "${OLLAMA_WAIT}" -le 0 ]]; do
      OLLAMA_WAIT=$((OLLAMA_WAIT - 1))
      sleep 1
    done
  fi

  # Durcissement ara.service (heap 3 Go, priorité anti-OOM, StartLimitIntervalSec=0)
  local NPM_BIN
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

  # Mise à jour Caddy : 300MB pour le bulk upload + timeouts 25m + retry court sur redémarrage
  if [[ -f /etc/caddy/Caddyfile ]]; then
    local CADDY_CHANGED=false
    if grep -q 'max_size 100MB' /etc/caddy/Caddyfile; then
      sed -i 's/max_size 100MB/max_size 300MB/g' /etc/caddy/Caddyfile
      CADDY_CHANGED=true
    fi
    if ! grep -q 'response_header_timeout' /etc/caddy/Caddyfile && grep -qE '^\s*reverse_proxy 127\.0\.0\.1:[0-9]+\s*$' /etc/caddy/Caddyfile; then
      sed -i -E 's|^(\s*reverse_proxy 127\.0\.0\.1:[0-9]+)\s*$|\1 {\n\t\tlb_try_duration 15s\n\t\tlb_try_interval 500ms\n\t\ttransport http {\n\t\t\tread_timeout 25m\n\t\t\twrite_timeout 25m\n\t\t\tresponse_header_timeout 25m\n\t\t}\n\t}|' /etc/caddy/Caddyfile
      CADDY_CHANGED=true
    elif ! grep -q 'lb_try_duration' /etc/caddy/Caddyfile && grep -qE '^\s*reverse_proxy 127\.0\.0\.1:[0-9]+\s*\{' /etc/caddy/Caddyfile; then
      sed -i -E 's|^(\s*reverse_proxy 127\.0\.0\.1:[0-9]+\s*\{)|\1\n\t\tlb_try_duration 15s\n\t\tlb_try_interval 500ms|' /etc/caddy/Caddyfile
      CADDY_CHANGED=true
    fi
    if [[ "${CADDY_CHANGED}" == "true" ]]; then
      systemctl reload caddy || systemctl restart caddy || true
      log_ok "Caddy mis à jour (max_size 300MB, timeouts 25m, lb_try_duration 15s)."
    fi
  fi

  # Watchdog auto-réparateur toutes les 2 minutes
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

if command -v docker >/dev/null 2>&1 && [[ -f "\${APP_DIR}/docker-compose.yml" ]]; then
  if ! (cd "\${APP_DIR}" && docker compose ps --status running --services 2>/dev/null | grep -qx "postgres"); then
    log_wd "PostgreSQL arrêté -> relance docker compose up -d"
    (cd "\${APP_DIR}" && docker compose up -d) >> "\${LOG_FILE}" 2>&1 || true
  fi
fi

if ! curl -sf --max-time 4 "http://127.0.0.1:\${APP_PORT}/api/healthz" >/dev/null 2>&1; then
  sleep 5
  if ! curl -sf --max-time 4 "http://127.0.0.1:\${APP_PORT}/api/healthz" >/dev/null 2>&1; then
    log_wd "Ara KO sur :\${APP_PORT}/api/healthz -> systemctl restart ara"
    systemctl restart ara >> "\${LOG_FILE}" 2>&1 || true
  fi
fi

if systemctl list-unit-files 2>/dev/null | grep -q "ollama.service"; then
  if ! curl -sf --max-time 4 "http://127.0.0.1:11434/api/tags" >/dev/null 2>&1; then
    log_wd "Ollama injoignable -> systemctl restart ollama"
    systemctl restart ollama >> "\${LOG_FILE}" 2>&1 || true
  fi
fi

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
  log_ok "Watchdog auto-réparateur installé (/usr/local/bin/ara-watchdog.sh, */2 min)."

  mkdir -p "${APP_DIR}/storage/uploads" "${APP_DIR}/storage/backups"

  set -a
  # shellcheck disable=SC1091
  source "${APP_DIR}/.env"
  set +a

  if command -v ollama &>/dev/null && curl -sf http://127.0.0.1:11434/api/tags &>/dev/null; then
    local TARGET_MODEL="${OLLAMA_MODEL:-gemma3:12b}"
    if ! ollama list 2>/dev/null | grep -qF "${TARGET_MODEL}"; then
      log_info "Téléchargement du modèle Ollama ${TARGET_MODEL}..."
      ollama pull "${TARGET_MODEL}" || log_warn "Échec du pull ${TARGET_MODEL}, conservation du modèle local."
    fi
  fi

  docker compose up -d
  local RETRIES=30
  until docker compose exec -T postgres pg_isready -U "${POSTGRES_USER:-ara}" -d "${POSTGRES_DB:-ara}" &>/dev/null; do
    RETRIES=$((RETRIES - 1))
    if [[ "${RETRIES}" -le 0 ]]; then
      log_err "PostgreSQL n'a pas répondu à temps."
      exit 1
    fi
    sleep 2
  done
  log_ok "PostgreSQL prêt."

  # ----------------------------------------------------------------------------
  # 4/5 — Dépendances NPM, synchronisation Prisma & Build Next.js
  # ----------------------------------------------------------------------------
  log_info "4/5 — Installation NPM, synchronisation Prisma et compilation Next.js..."
  npm ci
  npx prisma generate
  npx prisma migrate resolve --applied 20261116180000_community_quizzes >/dev/null 2>&1 || true
  npx prisma migrate deploy || true
  npx prisma db push --skip-generate
  npm run build

  chown -R "${APP_USER}:${APP_USER}" "${APP_DIR}"
  chmod 600 "${APP_DIR}/.env"
  chmod 750 "${APP_DIR}/storage/uploads" "${APP_DIR}/storage/backups"
  chmod +x "${APP_DIR}/update.sh" "${APP_DIR}/install.sh" "${APP_DIR}/restart.sh" 2>/dev/null || true
  chmod +x "${APP_DIR}/scripts/"*.sh 2>/dev/null || true
  log_ok "Build de production et schéma PostgreSQL à jour."

  # ----------------------------------------------------------------------------
  # 5/5 — Redémarrage du service ara & contrôle de santé
  # ----------------------------------------------------------------------------
  log_info "5/5 — Redémarrage du service ara et vérification HTTP..."
  systemctl restart ara

  local APP_PORT="${PORT:-3000}"
  local HEALTH_RETRIES=20
  local HEALTH_OK=false
  while [[ "${HEALTH_RETRIES}" -gt 0 ]]; do
    if systemctl is-active --quiet ara \
      && curl -sf -o /dev/null "http://127.0.0.1:${APP_PORT}/api/healthz" \
      && curl -sf -o /dev/null "http://127.0.0.1:${APP_PORT}/login"; then
      HEALTH_OK=true
      break
    fi
    HEALTH_RETRIES=$((HEALTH_RETRIES - 1))
    sleep 1
  done

  echo ""
  echo "======================================================================"
  if [[ "${HEALTH_OK}" == "true" ]]; then
    log_ok "MISE À JOUR D'ARA TERMINÉE AVEC SUCCÈS !"
  else
    log_warn "Service redémarré mais réponse HTTP lente — vérifiez : sudo journalctl -u ara -n 40 --no-pager"
  fi
  local GEMINI_KEY_COUNT=0
  if [[ -n "${GEMINI_API_KEY:-}" ]]; then
    GEMINI_KEY_COUNT="$(printf '%s' "${GEMINI_API_KEY}" | tr ',;' '\n' | awk 'length($0) >= 10 {c++} END {print c+0}')"
  fi

  echo "  Commit déployé : ${COMMIT_INFO}"
  echo "  URL publique   : ${NEXTAUTH_URL:-http://127.0.0.1:${APP_PORT}}"
  echo "  Service local  : 127.0.0.1:${APP_PORT} ($(systemctl is-active ara || true))"
  echo "  Clés Gemini    : ${GEMINI_KEY_COUNT} dans .env (+ clés DB éventuelles dans /admin)"
  echo "======================================================================"
}

main "$@"
exit 0
