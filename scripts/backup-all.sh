#!/usr/bin/env bash
set -euo pipefail

# Mini-Render Full Backup Script (SQLite metadata + all PostgreSQL databases)
# Usage: bash scripts/backup-all.sh [backup_dir]

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
BACKUP_ROOT="${1:-${REPO_ROOT}/data/full-backups}"
TIMESTAMP="$(date +%Y%m%d-%H%M%S)"
OUT_DIR="${BACKUP_ROOT}/${TIMESTAMP}"
KEEP_COUNT="${KEEP_COUNT:-14}"

mkdir -p "${OUT_DIR}"

echo "[1/3] Backing up Mini-Render SQLite metadata..."
if [ -f "${REPO_ROOT}/data/mini-render.sqlite" ]; then
  if command -v sqlite3 >/dev/null 2>&1; then
    sqlite3 "${REPO_ROOT}/data/mini-render.sqlite" ".backup '${OUT_DIR}/mini-render.sqlite'"
  else
    cp "${REPO_ROOT}/data/mini-render.sqlite" "${OUT_DIR}/mini-render.sqlite"
  fi
fi

if [ -f "${REPO_ROOT}/.env" ]; then
  cp "${REPO_ROOT}/.env" "${OUT_DIR}/env.backup"
  chmod 600 "${OUT_DIR}/env.backup"
fi

echo "[2/3] Dumping all PostgreSQL databases from mini-render-postgres..."
if docker ps --format '{{.Names}}' | grep -q '^mini-render-postgres$'; then
  docker exec mini-render-postgres pg_dumpall -U postgres | gzip > "${OUT_DIR}/postgres-all.sql.gz"
else
  echo "WARNING: mini-render-postgres container is not running; skipped pg_dumpall."
fi

echo "[3/3] Pruning backups older than ${KEEP_COUNT} snapshots..."
if [ -d "${BACKUP_ROOT}" ]; then
  # shellcheck disable=SC2012
  ls -1dt "${BACKUP_ROOT}"/*/ 2>/dev/null | tail -n +"$((KEEP_COUNT + 1))" | xargs -r rm -rf
fi

echo "Backup completed: ${OUT_DIR}"
