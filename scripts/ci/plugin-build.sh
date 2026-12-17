#!/usr/bin/env bash
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
source "$HERE/plugin-context.sh" "$@"
source "$HERE/lib.sh"
if [[ "$WORK_SUFFIX" = windows-x64 ]]; then prepare_windows_shell; fi
read_product_tag "${RELEASE_TAG:?}"
case "$PRODUCT_CHANNEL" in plugin) ;; *) fail "Expected a Plugin release" ;; esac
# This stage runs on the existing trusted self-hosted release runner. Signing
# secrets are injected only into the subsequent publish step, not this shell.
for name in SSL_COM_USERNAME SSL_COM_PASSWORD SSL_COM_CREDENTIAL_ID SSL_COM_TOTP_SECRET PLUGIN_CATALOG_PRIVATE_KEY_B64 APPLE_CSC_LINK APPLE_CSC_KEY_PASSWORD AWS_SECRET_ACCESS_KEY; do
  [ -z "${!name:-}" ] || fail "Publisher secret present in Plugin build stage: $name"
done
handoff="${PLUGIN_HANDOFF:?PLUGIN_HANDOFF is required}"
[ -z "${WORK_SUFFIX:-}" ] || [ "$PRODUCT_PLATFORM" = "$WORK_SUFFIX" ] || fail "Plugin tag does not match this runner target"
cleanup() {
  cd "$HOME" || return 1
  # Keep the orchestrator and handoff for the next step on the same runner.
  # The workflow owns final cleanup, including after build failures.
  local directory="$WORK_ROOT/integration"
  if [ -e "$directory/.git" ]; then
    git -C "$MHOME/integration" worktree remove --force "$directory"
  fi
}
trap cleanup EXIT
prepared="$(mktemp)"
node "$CI_ROOT/prepare-plugin-sources.js" --version "$PRODUCT_VERSION" --tag "$PRODUCT_SOURCE_TAG" --work-id "$WORK_ID" > "$prepared"
while IFS= read -r line; do
  case "$line" in plugin_dir=*) PLUGIN_DIR="${line#plugin_dir=}" ;; plugin_revision=*) PLUGIN_REVISION="${line#plugin_revision=}" ;; esac
done < "$prepared"
rm -f "$prepared"
cd "${PLUGIN_DIR:?}"
npm ci --ignore-scripts
if [[ "$WORK_SUFFIX" = windows-x64 ]]; then
  ssh_command="$(git -C "$MHOME/meowcore-rust" config --local --get core.sshCommand)"
  [ -n "$ssh_command" ] || fail "Missing Core deploy key configuration"
  export GIT_SSH_COMMAND="$ssh_command"
  bash scripts/release/quality-gate.sh --expect-target x86_64-pc-windows-msvc
else
  bash scripts/release/quality-gate.sh
fi
mkdir -p "$handoff/assets"
url="${INSTALL_DISTRIBUTION_BASE_URL}/plugins/stable/$PRODUCT_PLATFORM/catalog.bundle.json"
status="$(curl --location --silent --show-error --retry 8 --retry-all-errors --connect-timeout 15 --max-time 120 --output "$handoff/previous.bundle.json" --write-out '%{http_code}' "$url")"
previous_args=()
if [ "$status" = 200 ]; then
  node "$CI_ROOT/plugin-catalog-bundle.js" unpack "$handoff/previous.bundle.json" "$handoff/previous.json" "$handoff/previous.json.minisig"
  minisign -Vm "$handoff/previous.json" -x "$handoff/previous.json.minisig" -P "$(node scripts/release/native/catalog-config.js public-key)"
  previous_args=(--previous-catalog "$handoff/previous.json")
elif { [ "$status" = 403 ] || [ "$status" = 404 ]; } && [ "${INITIALIZE_CATALOG:-false}" = true ]; then
  rm "$handoff/previous.bundle.json"
  touch "$handoff/initialize"
else
  fail "Cannot read the previous Plugin Catalog ($status)"
fi
# Reuse checksum-verified downloads across disposable source worktrees.
node scripts/release/native/package.js --target "$PRODUCT_PLATFORM" --mode release --phase build --output "$handoff/assets" --download-cache "$MHOME/cache/native-downloads" ${previous_args[@]+"${previous_args[@]}"}
node "$CI_ROOT/verify-plugin-handoff.js" --write "$handoff" "$PLUGIN_REVISION" "$(git -C "$RELEASES_DIR" rev-parse HEAD)" "$PRODUCT_RELEASE_TAG"
