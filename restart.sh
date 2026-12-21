#!/usr/bin/env bash
# ==============================================================================
# ARA — Script de relance et de contrôle de santé des serveurs (VPS Ubuntu)
# Usage :
#   sudo bash restart.sh          (ou simplement : bash restart.sh)
#   bash restart.sh [all|db|ollama|ara|caddy]
# ==============================================================================
set -euo pipefail

main() {
  local GREEN='\033[0;32m'
  local BLUE='\033[0;34m'
  local YELLOW='\033[1;33m'
  local RED='\033[0;31m'
  local NC='\033[0m'

  log_info() { echo -e "${BLUE}[ARA-RESTART]${NC} $1"; }
  log_ok()   { echo -e "${GREEN}[OK]${NC} $1"; }
  log_warn() { echo -e "${YELLOW}[WARN]${NC} $1"; }
  log_err()  { echo -e "${RED}[ERREUR]${NC} $1"; }

  if [[ "${EUID}" -ne 0 ]]; then
    exec sudo -E bash "$0" "$@"
  fi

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

  local TARGET="${1:-all}"
  case "${TARGET}" in
    all|db|ollama|ara|caddy) ;;
    *)
      log_err "Cible invalide : ${TARGET}. Utilisez : all | db | ollama | ara | caddy"
      exit 1
      ;;
  esac

  cd "${APP_DIR}"
  if [[ -f "${APP_DIR}/.env" ]]; then
    set -a
    # shellcheck disable=SC1091
    source "${APP_DIR}/.env"
    set +a
  fi

  local PG_STATUS="SKIP"
  local OLLAMA_STATUS="SKIP"
  local ARA_STATUS="SKIP"
  local CADDY_STATUS="SKIP"
  local HAS_ERROR=0

  # 1. PostgreSQL (Docker)
  if [[ "${TARGET}" == "all" || "${TARGET}" == "db" ]]; then
    log_info "Relance / vérification de PostgreSQL (Docker)..."
    if ! systemctl is-active --quiet docker; then
      systemctl enable --now docker || true
    fi
    if [[ "${TARGET}" == "db" ]]; then
      docker compose up -d && docker compose restart postgres || true
    else
      docker compose up -d || true
    fi

    local DB_RETRIES=25
    local DB_OK=false
    while [[ "${DB_RETRIES}" -gt 0 ]]; do
      if docker compose exec -T postgres pg_isready -U "${POSTGRES_USER:-ara}" -d "${POSTGRES_DB:-ara}" &>/dev/null; then
        DB_OK=true
        break
      fi
      DB_RETRIES=$((DB_RETRIES - 1))
      sleep 1
    done

    if [[ "${DB_OK}" == "true" ]]; then
      PG_STATUS="OK"
      log_ok "PostgreSQL prêt (127.0.0.1:5432)."
    else
      PG_STATUS="ERREUR"
      HAS_ERROR=1
      log_err "PostgreSQL ne répond pas."
      docker compose logs --tail=15 postgres || true
    fi
  fi

  # 2. Ollama (IA & embeddings sur 127.0.0.1:11434)
  if [[ "${TARGET}" == "all" || "${TARGET}" == "ollama" ]]; then
    log_info "Relance d'Ollama..."
    if systemctl list-unit-files | grep -q "ollama.service"; then
      systemctl enable --now ollama || true
      systemctl restart ollama || true
    elif command -v ollama &>/dev/null; then
      pkill -x ollama 2>/dev/null || true
      OLLAMA_HOST="${OLLAMA_HOST:-127.0.0.1:11434}" nohup ollama serve >/var/log/ollama-ara.log 2>&1 &
    fi

    local OLLAMA_RETRIES=30
    local OLLAMA_OK=false
    while [[ "${OLLAMA_RETRIES}" -gt 0 ]]; do
      if curl -sf "http://127.0.0.1:11434/api/tags" &>/dev/null; then
        OLLAMA_OK=true
        break
      fi
      OLLAMA_RETRIES=$((OLLAMA_RETRIES - 1))
      sleep 1
    done

    if [[ "${OLLAMA_OK}" == "true" ]]; then
      OLLAMA_STATUS="OK"
      log_ok "Ollama en ligne (127.0.0.1:11434)."
    else
      OLLAMA_STATUS="ERREUR"
      HAS_ERROR=1
      log_err "Ollama injoignable sur 127.0.0.1:11434."
      journalctl -u ollama -n 15 --no-pager 2>/dev/null || tail -n 15 /var/log/ollama-ara.log 2>/dev/null || true
    fi
  fi

  # 3. Ara (Next.js + Socket.io)
  if [[ "${TARGET}" == "all" || "${TARGET}" == "ara" ]]; then
    log_info "Relance du service ara..."
    systemctl restart ara || true

    local APP_PORT="${PORT:-3000}"
    local ARA_RETRIES=30
    local ARA_OK=false
    while [[ "${ARA_RETRIES}" -gt 0 ]]; do
      if systemctl is-active --quiet ara \
        && curl -sf -o /dev/null "http://127.0.0.1:${APP_PORT}/api/healthz" \
        && curl -sf -o /dev/null "http://127.0.0.1:${APP_PORT}/login"; then
        ARA_OK=true
        break
      fi
      ARA_RETRIES=$((ARA_RETRIES - 1))
      sleep 1
    done

    if [[ "${ARA_OK}" == "true" ]]; then
      ARA_STATUS="OK"
      log_ok "Ara actif sur 127.0.0.1:${APP_PORT}."
    else
      ARA_STATUS="ERREUR"
      HAS_ERROR=1
      log_err "Ara ne répond pas sur 127.0.0.1:${APP_PORT}."
      journalctl -u ara -n 15 --no-pager || true
    fi
  fi

  # 4. Caddy (Reverse Proxy HTTPS)
  if [[ "${TARGET}" == "all" || "${TARGET}" == "caddy" ]]; then
    if systemctl list-unit-files | grep -q "caddy.service"; then
      log_info "Rechargement de Caddy..."
      if systemctl reload caddy 2>/dev/null || systemctl restart caddy; then
        CADDY_STATUS="OK"
        log_ok "Caddy actif."
      else
        CADDY_STATUS="ERREUR"
        HAS_ERROR=1
        log_err "Caddy en échec."
        journalctl -u caddy -n 15 --no-pager || true
      fi
    fi
  fi

  echo ""
  echo "======================================================================"
  echo "  ÉTAT DES SERVEURS"
  echo "    - PostgreSQL : ${PG_STATUS}"
  echo "    - Ollama     : ${OLLAMA_STATUS}"
  echo "    - Ara        : ${ARA_STATUS}"
  echo "    - Caddy      : ${CADDY_STATUS}"
  echo "======================================================================"
  echo "  DIAGNOSTIC RAPIDE"
  echo "    - CPU / Load : $(uptime | sed 's/.*load average:/load average:/')"
  free -h | awk '/^Mem:|^Swap:/ {printf "    - %-10s : %s / %s (libre/dispo: %s)\n", $1, $3, $2, $7}' || true
  local OOM_COUNT
  OOM_COUNT="$(dmesg 2>/dev/null | grep -icE 'out of memory|killed process' || echo 0)"
  if [[ "${OOM_COUNT:-0}" -gt 0 ]]; then
    echo "    - OOM dmesg  : ${OOM_COUNT} événement(s) détecté(s) :"
    dmesg 2>/dev/null | grep -iE 'out of memory|killed process' | tail -n 3 | sed 's/^/      /' || true
  else
    echo "    - OOM dmesg  : aucun événement détecté"
  fi
  echo "======================================================================"

  exit "${HAS_ERROR}"
}

main "$@"
