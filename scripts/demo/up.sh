#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PYTHON="${PYTHON:-$ROOT/.venv/bin/python}"
if [[ ! -x "$PYTHON" ]]; then
  PYTHON="python3"
fi
ENV_FILE="${MIA_DEMO_ENV_FILE:-$ROOT/.env}"
COMPOSE_FILE="$ROOT/docker-compose.demo.yml"

if [[ ! -e "$ENV_FILE" && ! -L "$ENV_FILE" ]]; then
  existing_containers="$(docker ps -aq --filter label=com.docker.compose.project=mia-demo --filter label=com.docker.compose.service=orthanc)"
  existing_volumes="$(docker volume ls -q --filter label=com.docker.compose.project=mia-demo --filter label=com.docker.compose.volume=mia-demo-orthanc-data)"
  if [[ -n "$existing_containers" || -n "$existing_volumes" ]]; then
    echo "ERROR: .env 不存在但偵測到既有 mia-demo Orthanc container/volume；請還原 .env，或先執行 scripts/demo/reset.sh --yes 清除舊 volume 後再啟動。" >&2
    exit 1
  fi
  "$PYTHON" "$ROOT/scripts/demo/env_support.py" write "$ENV_FILE"
  echo "Created .env with random credentials (mode 0600): $ENV_FILE"
fi

"$PYTHON" "$ROOT/scripts/demo/env_support.py" validate "$ENV_FILE"
EXPORTS="$("$PYTHON" "$ROOT/scripts/demo/env_support.py" export-shell "$ENV_FILE")"
eval "$EXPORTS"
export MIA_DEMO_ENV_FILE="$ENV_FILE"

docker compose -p mia-demo --env-file "$ENV_FILE" -f "$COMPOSE_FILE" up -d orthanc

cid="$(docker compose -p mia-demo --env-file "$ENV_FILE" -f "$COMPOSE_FILE" ps -q orthanc)"
if [[ -z "$cid" ]]; then
  echo "ERROR: 找不到已啟動的 mia-demo Orthanc container" >&2
  exit 1
fi
healthy=0
for _ in $(seq 1 60); do
  status="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$cid" 2>/dev/null || true)"
  if [[ "$status" == "healthy" ]]; then
    healthy=1
    break
  fi
  if [[ "$status" == "unhealthy" ]]; then
    break
  fi
  sleep 1
done
if [[ "$healthy" != "1" ]]; then
  echo "ERROR: mia-demo Orthanc healthcheck 未通過" >&2
  exit 1
fi

"$ROOT/scripts/demo/seed.sh"

HTTP_PORT="${ORTHANC_HTTP_PORT:-8042}"
DICOM_PORT="${ORTHANC_DICOM_PORT:-4242}"
cat <<EOF
MIA Demo Orthanc is ready.
  DICOMweb: http://127.0.0.1:${HTTP_PORT}/dicom-web/
  Orthanc REST: http://127.0.0.1:${HTTP_PORT}
  DIMSE: 127.0.0.1:${DICOM_PORT} (Called AE: MIA_DEMO)
  Username: ${ORTHANC_USERNAME:-orthanc}
  Password: stored in ${ENV_FILE} (not printed)
EOF
