#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
ENV_FILE="${MIA_DEMO_ENV_FILE:-$ROOT/.env}"
COMPOSE_FILE="$ROOT/docker-compose.demo.yml"

if [[ -f "$ENV_FILE" ]]; then
  docker compose -p mia-demo --env-file "$ENV_FILE" -f "$COMPOSE_FILE" stop
else
  ORTHANC_PASSWORD="stop-placeholder" MIA_BACKEND_API_TOKEN="stop-placeholder" \
    docker compose -p mia-demo -f "$COMPOSE_FILE" stop
fi
