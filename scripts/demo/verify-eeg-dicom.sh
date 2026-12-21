#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PYTHON="${PYTHON:-$ROOT/.venv/bin/python}"
if [[ ! -x "$PYTHON" ]]; then
  PYTHON="python3"
fi
ENV_FILE="${MIA_DEMO_ENV_FILE:-$ROOT/.env}"
DATASET_ID="eegmmidb-s001r04-dicom"
DATASET_VERSION="1.0.0"

"$PYTHON" "$ROOT/scripts/demo/env_support.py" validate "$ENV_FILE"
EXPORTS="$("$PYTHON" "$ROOT/scripts/demo/env_support.py" export-shell "$ENV_FILE")"
eval "$EXPORTS"
export MIA_DEMO_ENV_FILE="$ENV_FILE"

DATA_ROOT="${MIA_DATA_ROOT:-$ROOT/var/mia-data}"
export MIA_DATA_ROOT="$DATA_ROOT"

"$PYTHON" "$ROOT/scripts/demo/verify_demo.py" \
  --dataset-id "$DATASET_ID" --version "$DATASET_VERSION" \
  --workspace-root "$ROOT" --data-root "$DATA_ROOT"

"$PYTHON" "$ROOT/scripts/datasets/verify_eeg_dicom.py" \
  --dataset "$DATASET_ID" --version "$DATASET_VERSION" --mode local \
  --workspace-root "$ROOT" --data-root "$DATA_ROOT"

"$PYTHON" "$ROOT/scripts/datasets/verify_eeg_dicom.py" \
  --dataset "$DATASET_ID" --version "$DATASET_VERSION" --mode pacs \
  --workspace-root "$ROOT" --data-root "$DATA_ROOT"

VITEST="$ROOT/node_modules/.bin/vitest"
if [[ ! -x "$VITEST" ]]; then
  echo "ERROR: 找不到 node_modules/.bin/vitest，請先執行 npm install。" >&2
  exit 1
fi
(
  cd "$ROOT"
  MIA_TEST_ORTHANC_LIVE=1 "$VITEST" run \
    tests/integration/orthanc-eeg-dicom.test.ts --reporter=dot
)

echo "VERIFY_EEG_DICOM_OK"
