#!/usr/bin/env bash
set -euo pipefail

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
port=${PORT:-}
if [[ -z "$port" ]]; then
  echo "PORT is required for E2E tests." >&2
  exit 1
fi
base_url="http://127.0.0.1:$port"
server_log="${TMPDIR:-/tmp}/github-dashboard-e2e-server-$$.log"
config_file="$repo_root/.tmp-playwright-no-webserver-$$.config.ts"
server_pid=""

kill_process_tree() {
  local pid="$1"
  local pgid current_pgid
  pgid=$(ps -o pgid= -p "$pid" 2>/dev/null | tr -d ' ' || true)
  current_pgid=$(ps -o pgid= -p "$$" 2>/dev/null | tr -d ' ' || true)
  if [[ -n "$pgid" && "$pgid" != "$current_pgid" ]]; then
    kill -- "-$pgid" 2>/dev/null || true
  else
    kill "$pid" 2>/dev/null || true
  fi
}

cleanup_repo_dev_servers() {
  local pid cwd

  while IFS= read -r pid; do
    [[ -n "$pid" ]] || continue
    cwd=$(readlink "/proc/$pid/cwd" 2>/dev/null || true)
    if [[ "$cwd" == "$repo_root" ]]; then
      kill_process_tree "$pid"
    fi
  done < <(pgrep -f 'npm run dev' || true)

  while IFS= read -r pid; do
    [[ -n "$pid" ]] || continue
    kill_process_tree "$pid"
  done < <(pgrep -f "$repo_root/node_modules/.bin/tsx server.ts" || true)
}

cleanup() {
  if [[ -n "$server_pid" ]]; then
    kill_process_tree "$server_pid"
  fi
  cleanup_repo_dev_servers
  rm -f "$config_file"
}
trap cleanup EXIT

cleanup_repo_dev_servers
rm -rf "$repo_root/node_modules/.vite"

cat >"$config_file" <<CONFIG
import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "$repo_root/tests/e2e",
  timeout: 120_000,
  expect: {
    timeout: 15_000,
  },
  use: {
    baseURL: "$base_url",
    trace: "retain-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
});
CONFIG

setsid bash -lc '
  set -euo pipefail
  cd "$1"
  export GITHUB_DASHBOARD_TEST_SCAN_ROOT="$1"
  exec "$1/node_modules/.bin/tsx" server.ts
' bash "$repo_root" >"$server_log" 2>&1 &
server_pid=$!

ready=false
for _ in {1..120}; do
  if curl -fsS "$base_url" >/dev/null 2>&1; then
    ready=true
    break
  fi
  if ! kill -0 "$server_pid" 2>/dev/null; then
    echo "E2E dev server exited before $base_url was ready." >&2
    tail -80 "$server_log" >&2 || true
    exit 1
  fi
  sleep 1
done

if [[ "$ready" != true ]]; then
  echo "Timed out waiting for E2E dev server at $base_url." >&2
  tail -80 "$server_log" >&2 || true
  exit 1
fi

"$repo_root/node_modules/.bin/playwright" test --config "$config_file" "$@"
