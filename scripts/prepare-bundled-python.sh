#!/usr/bin/env bash
# Build a self-contained Python runtime under build/bundled-python so the
# packaged Electron app does not depend on the user's local Python/.venv.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TARGET="${MIA_BUNDLED_PYTHON_DIR:-$ROOT/build/bundled-python}"
MARKER="$TARGET/.mia-bundled-runtime"
REQ="$ROOT/backend/requirements-bundled.txt"
if [[ -f "$MARKER" && "${MIA_FORCE_BUNDLE_PYTHON:-0}" != "1" ]]; then
  echo "bundled python already prepared: $TARGET"
  exit 0
fi
SOURCE="${MIA_BUNDLED_PYTHON_SOURCE:-}"
if [[ -z "$SOURCE" ]]; then
  SOURCE="$(find "$HOME/.local/share/uv/python" -maxdepth 1 -type d -name 'cpython-3.11*-*' 2>/dev/null | sort | tail -1 || true)"
fi
if [[ -z "$SOURCE" || ! -d "$SOURCE" ]]; then
  if command -v uv >/dev/null 2>&1; then
    uv python install 3.11 >/dev/null
    SOURCE="$(find "$HOME/.local/share/uv/python" -maxdepth 1 -type d -name 'cpython-3.11*-*' 2>/dev/null | sort | tail -1 || true)"
  fi
fi
if [[ -z "$SOURCE" || ! -d "$SOURCE" ]]; then
  echo "找不到可打包的 standalone Python 3.11（可用 MIA_BUNDLED_PYTHON_SOURCE 指定）" >&2
  exit 1
fi
rm -rf "$TARGET"
mkdir -p "$TARGET"
cp -R "$SOURCE/." "$TARGET/"
find "$TARGET" -name EXTERNALLY-MANAGED -delete 2>/dev/null || true
PY="$TARGET/bin/python3"
if [[ ! -x "$PY" ]]; then
  PY="$TARGET/python.exe"
fi
if [[ ! -x "$PY" ]]; then
  echo "找不到打包 Python 解譯器：$TARGET" >&2
  exit 1
fi
if command -v uv >/dev/null 2>&1; then
  uv pip install --python "$PY" --no-cache -r "$REQ"
else
  "$PY" -m pip install --disable-pip-version-check -r "$REQ"
fi
"$PY" - <<'PYCHECK'
import importlib
for name in ("fastapi", "uvicorn", "mne", "numpy", "scipy", "h5py", "onnxruntime", "pyarrow"):
    mod = importlib.import_module(name)
    print(f"bundled {name} {getattr(mod, '__version__', 'ok')}")
PYCHECK
printf 'schema=1\nrequirements_sha256=%s\n' "$(shasum -a 256 "$REQ" | awk '{print $1}')" > "$MARKER"
echo "bundled python ready: $TARGET"
