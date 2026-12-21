#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PYTHON="${PYTHON:-$ROOT/.venv/bin/python}"
if [[ ! -x "$PYTHON" ]]; then
  PYTHON="python3"
fi
COMPOSE_FILE="$ROOT/docker-compose.demo.yml"
YES=0

for arg in "$@"; do
  case "$arg" in
    --yes)
      YES=1
      ;;
    -h|--help)
      echo "Usage: scripts/demo/reset.sh [--yes]"
      exit 0
      ;;
    *)
      echo "ERROR: 未知參數：$arg" >&2
      exit 2
      ;;
  esac
done

PLAN="$("$PYTHON" "$ROOT/scripts/demo/reset_support.py" plan)"
containers="$(docker ps -a --filter label=com.docker.compose.project=mia-demo --format '{{.Names}}')"
networks="$(docker network ls --filter label=com.docker.compose.project=mia-demo --format '{{.Name}}')"
volumes="$(docker volume ls -q --filter label=com.docker.compose.project=mia-demo --filter label=com.docker.compose.volume=mia-demo-orthanc-data)"

echo "Reset will remove:"
echo "  compose project: mia-demo (containers and network; Orthanc PACS volume only)"
if [[ -n "$containers" ]]; then
  while IFS= read -r line; do
    [[ -n "$line" ]] && echo "  container: $line"
  done <<< "$containers"
else
  echo "  containers: (none found)"
fi
if [[ -n "$networks" ]]; then
  while IFS= read -r line; do
    [[ -n "$line" ]] && echo "  network: $line"
  done <<< "$networks"
else
  echo "  networks: (none found)"
fi
if [[ -n "$volumes" ]]; then
  while IFS= read -r line; do
    [[ -n "$line" ]] && echo "  volume: $line"
  done <<< "$volumes"
else
  echo "  volumes: (none found)"
fi
echo "  runtime paths for t0-pacs-demo@1.0.0 (audit and other datasets preserved):"
while IFS= read -r line; do
  echo "    $line"
done <<< "$PLAN"

if [[ "$YES" != "1" ]]; then
  if [[ -t 0 ]]; then
    read -r -p "Continue reset? [y/N] " answer
    case "${answer:-}" in
      y|Y|yes|YES)
        ;;
      *)
        echo "Reset cancelled." >&2
        exit 1
        ;;
    esac
  else
    echo "ERROR: 非互動模式需要 --yes 才會執行 reset（尚未刪除任何資料）。" >&2
    exit 1
  fi
fi

ORTHANC_PASSWORD="${ORTHANC_PASSWORD:-reset-placeholder}" MIA_BACKEND_API_TOKEN="${MIA_BACKEND_API_TOKEN:-reset-placeholder}" \
  docker compose -p mia-demo -f "$COMPOSE_FILE" down --remove-orphans

if [[ -n "$volumes" ]]; then
  while IFS= read -r vol; do
    if [[ -n "$vol" ]]; then
      docker volume rm "$vol" >/dev/null
    fi
  done <<< "$volumes"
fi

"$PYTHON" "$ROOT/scripts/demo/reset_support.py" remove
echo "Reset complete. Audit logs and other datasets were preserved."
