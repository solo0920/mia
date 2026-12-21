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
export MIA_DATA_ROOT="$DATA_ROOT"

BASELINE_JSON="$(mktemp "${TMPDIR:-/tmp}/mia-verify-baseline.XXXXXX")"
cleanup() {
  rm -f "$BASELINE_JSON"
}
trap cleanup EXIT

"$PYTHON" "$ROOT/scripts/demo/verify_demo.py" --all-datasets --baseline-out "$BASELINE_JSON"

EEG_DERIVED_LOCKFILE="$DATA_ROOT/lockfiles/eegmmidb-s001r04-dicom/1.0.0.json"
if [[ -f "$EEG_DERIVED_LOCKFILE" ]]; then
  "$PYTHON" "$ROOT/scripts/datasets/verify_eeg_dicom.py" \
    --dataset eegmmidb-s001r04-dicom --version 1.0.0 --mode local \
    --workspace-root "$ROOT" --data-root "$DATA_ROOT" >/dev/null
  "$PYTHON" "$ROOT/scripts/datasets/verify_eeg_dicom.py" \
    --dataset eegmmidb-s001r04-dicom --version 1.0.0 --mode pacs \
    --workspace-root "$ROOT" --data-root "$DATA_ROOT" >/dev/null
fi

VITEST="$ROOT/node_modules/.bin/vitest"
if [[ ! -x "$VITEST" ]]; then
  echo "ERROR: 找不到 node_modules/.bin/vitest，請先執行 npm install。" >&2
  exit 1
fi
(
  cd "$ROOT"
  MIA_TEST_ORTHANC_LIVE=1 MIA_VERIFY_BASELINE_JSON="$BASELINE_JSON" \
    "$VITEST" run \
      tests/integration/orthanc-demo-live.test.ts \
      tests/integration/orthanc-eeg-dicom.test.ts --reporter=dot
)

echo "VERIFY_OK"
