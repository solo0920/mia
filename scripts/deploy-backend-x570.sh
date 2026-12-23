#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

X570_USER="${X570_USER:-solo}"
X570_HOST="${X570_HOST:-100.67.216.108}"
REMOTE_DIR="${X570_REMOTE_DIR:-/home/solo/projects/mia}"
TARGET="${X570_USER}@${X570_HOST}"

if [[ ! -d backend ]]; then
  echo "找不到 backend/，請在專案根目錄執行。" >&2
  exit 1
fi

rsync -av --delete \
  --exclude '__pycache__' --exclude '*.pyc' \
  backend/ "$TARGET:$REMOTE_DIR/backend/"

if [[ -d models ]]; then
  rsync -av --delete \
    --exclude '__pycache__' --exclude '*.pyc' \
    models/ "$TARGET:$REMOTE_DIR/models/"
fi

rsync -av docker-compose.yml docker-compose.dev.yml "$TARGET:$REMOTE_DIR/"

ssh -t "$TARGET" "cd '$REMOTE_DIR' && if docker info >/dev/null 2>&1; then docker compose up -d --build; else sudo docker compose up -d --build; fi"

echo "已部署後端至 x570（${TARGET}:${REMOTE_DIR}）。"
