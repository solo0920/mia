#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PYTHON="${PYTHON:-$ROOT/.venv/bin/python}"
if [[ ! -x "$PYTHON" ]]; then
  PYTHON="python3"
fi
ENV_FILE="${MIA_DEMO_ENV_FILE:-$ROOT/.env}"

"$PYTHON" "$ROOT/scripts/demo/env_support.py" validate "$ENV_FILE"
EXPORTS="$("$PYTHON" "$ROOT/scripts/demo/env_support.py" export-shell "$ENV_FILE")"
eval "$EXPORTS"
export MIA_DEMO_ENV_FILE="$ENV_FILE"

DATA_ROOT="${MIA_DATA_ROOT:-$ROOT/var/mia-data}"
HTTP_PORT="${ORTHANC_HTTP_PORT:-8042}"
ORTHANC_URL="${MIA_DEMO_ORTHANC_URL:-http://127.0.0.1:${HTTP_PORT}}"
USERNAME="${ORTHANC_USERNAME:-orthanc}"

DATASET_ID="${MIA_SEED_DATASET_ID:-t0-pacs-demo}"
DATASET_VERSION="${MIA_SEED_VERSION:-1.0.0}"

exec "$PYTHON" "$ROOT/scripts/datasets/seed_orthanc.py" \
  --dataset-id "$DATASET_ID" \
  --version "$DATASET_VERSION" \
  --orthanc-url "$ORTHANC_URL" \
  --username "$USERNAME" \
  --workspace-root "$ROOT" \
  --data-root "$DATA_ROOT" \
  "$@"
