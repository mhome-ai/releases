#!/usr/bin/env bash
# Run docker compose for this template with the sibling gitignored .env.
set -euo pipefail

cd "$(dirname "$0")"
if [ "$(uname -s)" = Linux ] && [ -z "${DOCKER_GID:-}" ] && [ -S /var/run/docker.sock ]; then
  DOCKER_GID="$(stat -c '%g' /var/run/docker.sock)"
  export DOCKER_GID
fi
if [ ! -f .env ]; then
  case "${1:-}" in
    build|config)
      exec docker compose "$@"
      ;;
  esac
  echo "Missing .env" >&2
  echo "Copy .env.example to .env in this directory and set RUNNER_TOKEN." >&2
  exit 1
fi
exec docker compose --env-file .env "$@"
