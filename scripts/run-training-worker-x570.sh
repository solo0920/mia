#!/usr/bin/env bash
# x570 host-side Training Worker 啟動設定。
# Worker 本身在 host 執行（需要 Docker 權限），每個 Job 以獨立 docker run 啟動，
# 只掛載 projection 的 train/validation 唯讀與 run output，且 --network none。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

: "${MIA_DATA_ROOT:=$ROOT/var/mia-data}"
: "${MIA_WORKER_API_URL:=http://127.0.0.1:8787}"
: "${MIA_WORKER_ID:=x570-worker}"
: "${MIA_WORKER_IMAGE_DIGEST:=}"
: "${MIA_WORKER_TRAINING_DEVICE:=cpu}"
: "${MIA_WORKER_RUNTIME:=docker}"

if [[ -z "$MIA_WORKER_IMAGE_DIGEST" ]]; then
  MIA_WORKER_IMAGE_DIGEST="$(docker image inspect mia-worker:local --format '{{.Id}}' 2>/dev/null || true)"
fi
if [[ -z "$MIA_WORKER_IMAGE_DIGEST" ]]; then
  echo '找不到 mia-worker:local 或 MIA_WORKER_IMAGE_DIGEST；請先 docker build -f backend/Dockerfile.worker -t mia-worker:local .' >&2
  exit 2
fi

exec .venv/bin/python scripts/datasets/run_training_worker.py \
  --api-url "$MIA_WORKER_API_URL" \
  --worker-id "$MIA_WORKER_ID" \
  --device "${MIA_WORKER_DEVICE:-cpu}" \
  --gpu-model "${MIA_WORKER_GPU_MODEL:-NVIDIA GeForce RTX 5070 Ti}" \
  --data-root "$MIA_DATA_ROOT" \
  --runtime "$MIA_WORKER_RUNTIME" \
  --image-digest "$MIA_WORKER_IMAGE_DIGEST" \
  --training-device "$MIA_WORKER_TRAINING_DEVICE" \
  --once "$@"
