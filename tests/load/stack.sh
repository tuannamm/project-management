#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
COMPOSE_FILE="$SCRIPT_DIR/docker-compose.load.yml"
PROJECT="pm-load"

export DOCKER_CONFIG="${DOCKER_CONFIG:-/tmp/dcfg}"
export DOCKER_HOST="${DOCKER_HOST:-unix:///Users/nguyentrantuannam/.docker/run/docker.sock}"
export TARGET_URL="${TARGET_URL:-http://127.0.0.1:38000}"
export K6_TARGET_URL="${K6_TARGET_URL:-http://api-gateway:38000}"
export KEYCLOAK_URL="${KEYCLOAK_URL:-http://127.0.0.1:38081}"
export MONGODB_URI="${MONGODB_URI:-mongodb://admin:admin123@127.0.0.1:38017/project-management?authSource=admin&replicaSet=rs0&directConnection=true}"
export RABBITMQ_API="${RABBITMQ_API:-http://127.0.0.1:38672/api}"
export RESULTS_DIR="${RESULTS_DIR:-/tmp/g2-4-results}"

check_safe_url() {
  local label="$1"
  local value="$2"
  local allow_internal="${3:-0}"
  node -e '
    const [label, raw, allowInternal] = process.argv.slice(1);
    const forbidden = new Set(["3000", "8081", "27017"]);
    let u;
    try { u = new URL(raw); } catch { console.error(`REFUSED: invalid ${label}: ${raw}`); process.exit(1); }
    if (!u.port) { console.error(`REFUSED: ${label} must include an explicit port: ${raw}`); process.exit(1); }
    if (forbidden.has(u.port)) { console.error(`REFUSED: ${label} targets forbidden port ${u.port}: ${raw}`); process.exit(1); }
    const allowedHosts = new Set(["127.0.0.1", "localhost"]);
    if (allowInternal === "1") { allowedHosts.add("api-gateway"); allowedHosts.add("host.docker.internal"); }
    if (!allowedHosts.has(u.hostname)) { console.error(`REFUSED: ${label} targets unexpected host ${u.hostname}: ${raw}`); process.exit(1); }
  ' "$label" "$value" "$allow_internal"
}

print_and_check_targets() {
  echo "TARGET_URL=$TARGET_URL"
  echo "K6_TARGET_URL=$K6_TARGET_URL"
  echo "KEYCLOAK_URL=$KEYCLOAK_URL"
  echo "MONGODB_URI=$MONGODB_URI"
  echo "RABBITMQ_API=$RABBITMQ_API"
  check_safe_url "TARGET_URL" "$TARGET_URL" 0
  check_safe_url "K6_TARGET_URL" "$K6_TARGET_URL" 1
  check_safe_url "KEYCLOAK_URL" "$KEYCLOAK_URL" 0
  check_safe_url "MONGODB_URI" "$MONGODB_URI" 0
  check_safe_url "RABBITMQ_API" "$RABBITMQ_API" 0
}

cmd="${1:-}"
shift || true

case "$cmd" in
  start)
    print_and_check_targets
    docker compose -p "$PROJECT" -f "$COMPOSE_FILE" up -d --wait
    node "$SCRIPT_DIR/lib.mjs" bootstrap
    ;;
  stop)
    docker compose -p "$PROJECT" -f "$COMPOSE_FILE" down -v --remove-orphans
    echo "Remaining pm-load containers:"
    docker ps -a --filter "label=com.docker.compose.project=$PROJECT" --format '{{.Names}}'
    echo "Remaining pm-load volumes:"
    docker volume ls --filter "label=com.docker.compose.project=$PROJECT" --format '{{.Name}}'
    ;;
  status)
    docker compose -p "$PROJECT" -f "$COMPOSE_FILE" ps
    docker stats --no-stream --format "table {{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}\t{{.MemPerc}}" | grep -E "NAME|pm-load" || true
    sysctl vm.swapusage
    ;;
  run)
    print_and_check_targets
    mkdir -p "$RESULTS_DIR"
    cd "$REPO_ROOT"
    node "$SCRIPT_DIR/lib.mjs" run "${1:-all}"
    ;;
  *)
    echo "Usage: $0 {start|stop|status|run [comments|kanban|approvals|offboarding|all]}" >&2
    exit 1
    ;;
esac
