#!/usr/bin/env bash
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
source "$HERE/plugin-context.sh" "$@"
source "$HERE/lib.sh"
if [[ "$WORK_SUFFIX" = windows-x64 ]]; then prepare_windows_shell; fi
read_product_tag "$RELEASE_TAG"
for name in SSL_COM_USERNAME SSL_COM_PASSWORD SSL_COM_CREDENTIAL_ID SSL_COM_TOTP_SECRET PLUGIN_CATALOG_PRIVATE_KEY_B64 APPLE_CSC_LINK APPLE_CSC_KEY_PASSWORD GH_TOKEN GITHUB_TOKEN; do
  [ -z "${!name:-}" ] || fail "Unexpected publisher credential in readiness step: $name"
done
cleanup() {
  cd "$HOME" || return 1
  if [ -f "$WORK_ROOT/integration/.git" ]; then git -C "$MHOME/integration" worktree remove --force "$WORK_ROOT/integration"; fi
}
trap cleanup EXIT
prepared="$(mktemp)"
node "$CI_ROOT/prepare-plugin-sources.js" --tag "$PRODUCT_SOURCE_TAG" --work-id "$WORK_ID" > "$prepared"
while IFS= read -r line; do
  case "$line" in plugin_dir=*) PLUGIN_DIR="${line#*=}" ;; plugin_revision=*) PLUGIN_REVISION="${line#*=}" ;; esac
done < "$prepared"
rm -f "$prepared"
cd "${PLUGIN_DIR:?}"
npm ci --ignore-scripts --no-audit --no-fund
node "$CI_ROOT/verify-plugin-handoff.js" "$PLUGIN_HANDOFF" "$PLUGIN_REVISION" "$(git -C "$RELEASES_DIR" rev-parse HEAD)" "$PRODUCT_RELEASE_TAG"
if [ "$(node -e 'console.log(require("./scripts/lib/plugins").loadPlugins().some(p=>p.versionModel==="platform"))')" = true ]; then
  readiness_args=()
  if [ -f "$PLUGIN_HANDOFF/previous.bundle.json" ]; then
    mkdir -p build
    node "$CI_ROOT/plugin-catalog-bundle.js" unpack "$PLUGIN_HANDOFF/previous.bundle.json" build/readiness-previous.json build/readiness-previous.json.minisig
    readiness_args=(--previous-catalog "$PWD/build/readiness-previous.json")
  else
    [ -f "$PLUGIN_HANDOFF/initialize" ] && [ "$INITIALIZE_CATALOG" = true ] || fail "Missing signed feature-line baseline or explicit initialization"
  fi
  node scripts/release/check-feature-line-readiness.js --target "$PRODUCT_PLATFORM" ${readiness_args[@]+"${readiness_args[@]}"}
fi
