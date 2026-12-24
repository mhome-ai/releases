#!/usr/bin/env bash
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=lib.sh
source "$HERE/lib.sh"
source "$HERE/desktop-package.sh"

# Keep Windows signing credentials out of source, catalog and publishing commands.
if [ "${RELEASE_TAG:0:2}" = aw ]; then
  export -n SSL_COM_USERNAME SSL_COM_PASSWORD SSL_COM_CREDENTIAL_ID SSL_COM_TOTP_SECRET
  export -n TAURI_SIGNING_PRIVATE_KEY TAURI_SIGNING_PRIVATE_KEY_PASSWORD
fi

tag="${RELEASE_TAG:?}"
repo="${GITHUB_RELEASE_REPO}"
read_product_tag "$tag"
[ "$PRODUCT_CHANNEL" = "desktop" ] || fail "$tag is not a desktop product tag"
require_mhome_clone baycat
require_mhome_clone meowcore-rust
require_mhome_clone agent
require_mhome_clone pallas-cat
require_mhome_clone releases
require_cmd git node cargo gh aws curl
[ -n "${DESKTOP_PUBLISH_ROLE_ARN:-}" ] || fail "Missing org variable DESKTOP_PUBLISH_ROLE_ARN"
pub_date="$(git -C "$RELEASES_DIR" for-each-ref --format='%(creatordate:iso-strict)' "refs/tags/$PRODUCT_RELEASE_TAG")"
[ -n "$pub_date" ] || fail "Missing desktop release tag date"

HEARTBEAT_PID=""
start_heartbeat() {
  (
    # A pending sleep must not hold the Windows worktree open after the shell exits.
    cd "$HOME" || exit 1
    while true; do
      echo "[heartbeat] $(date -u +%Y-%m-%dT%H:%M:%SZ) desktop release still running"
      sleep 30
    done
  ) &
  HEARTBEAT_PID=$!
}
stop_heartbeat() {
  if [ -n "${HEARTBEAT_PID:-}" ]; then
    kill "$HEARTBEAT_PID" 2>/dev/null || true
    HEARTBEAT_PID=""
  fi
}

cleanup() {
  stop_heartbeat
  if [ "${SIGNING_KEYCHAIN:-}" = "1" ]; then
    bash "$CI_ROOT/macos-signing-keychain.sh" release desktop || true
  fi
  cd "$HOME" && cleanup_worktree || echo "::warning::release worktree cleanup failed for $WORK_ROOT"
}
trap cleanup EXIT

prepare_product_sources --with-meowcore --with-pallas
cd "$BAYCAT_DIR"
APP_VERSION="$(node -p "require('./package.json').version")"
node scripts/release/resolve-release-platforms.js --event push --ref "$tag" >/dev/null
prepare_desktop_notes

verify_runtime_catalog() {
  local platform="$1" directory
  directory="$BAYCAT_DIR/build/desktop-runtime-preflight"
  mkdir -p "$directory"
  curl -fsSL --retry 3 --proto '=https' --tlsv1.2 \
    "$(node scripts/release/native/runtime-catalog-config.js catalog-url "$platform")" \
    -o "$directory/catalog.json"
  curl -fsSL --retry 3 --proto '=https' --tlsv1.2 \
    "$(node scripts/release/native/runtime-catalog-config.js signature-url "$platform")" \
    -o "$directory/catalog.json.minisig"
  node scripts/release/native/runtime-catalog-config.js public-key-file "$platform" \
    > "$directory/catalog.pub"
  cargo run --locked --profile local-package --quiet -p runtime-release-verify --bin runtime-release-verify -- \
    --catalog "$directory/catalog.json" \
    --signature "$directory/catalog.json.minisig" \
    --public-key "$directory/catalog.pub" \
    --desktop-version "$APP_VERSION"
  if [ "$platform" = windows ]; then
    node - "$directory/catalog.json" <<'NODE'
const catalog = JSON.parse(require("node:fs").readFileSync(process.argv[2], "utf8"));
if (catalog.channel !== "stable" || catalog.kind != null ||
    Object.keys(catalog.components).length !== 2 ||
    !["client", "host"].every(id => catalog.components[id]?.assets?.["windows-x64"])) {
  throw new Error("Expected a stable Windows x64 Client and Host Catalog");
}
NODE
  fi
}

# Public retries also promote the Desktop update and must pass the same gate.
if [ "$PRODUCT_PREFIX" = aw ]; then
  verify_runtime_catalog windows
fi

# A public release already owns immutable signed binaries. A retry must reuse
# them, especially on Windows where rebuilding would change signing timestamps.
release_state=""
if release_state="$(gh release view "$PRODUCT_RELEASE_TAG" --repo "$repo" --json isDraft --jq .isDraft 2> build/desktop-release-lookup-error)"; then
  if [ "$release_state" = false ]; then
    mkdir -p release-artifacts
    gh release download "$PRODUCT_RELEASE_TAG" --repo "$repo" --dir release-artifacts
    node scripts/release/desktop-update-manifest.js \
      --manifest release-artifacts/latest.json --repo "$repo" --tag "$PRODUCT_RELEASE_TAG" \
      --expected-version "$APP_VERSION" --output build/desktop-update-resume
    node -e '
      const fs = require("node:fs");
      const provenance = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      if (provenance.baycat?.revision !== process.argv[2]) throw new Error("Published desktop source does not match this snapshot");
    ' release-artifacts/release-source-provenance.json "$BAYCAT_REVISION"
    bash "$CI_ROOT/publish-desktop-update.sh" "$repo" "$PRODUCT_RELEASE_TAG" "$BAYCAT_DIR/release-artifacts" "$BAYCAT_DIR"
    exit 0
  fi
else
  grep -Eq 'release not found|HTTP 404|Not Found' build/desktop-release-lookup-error \
    || { cat build/desktop-release-lookup-error >&2; fail "Cannot inspect existing desktop release"; }
fi

case "$PRODUCT_PREFIX" in
  am)
    require_cmd codesign security curl
    SIGNING_KEYCHAIN=1
    bash "$CI_ROOT/macos-signing-keychain.sh" acquire desktop
    bash scripts/release/mac/check-mac-runner.sh
    bash scripts/ci/ci-install-release-deps.sh "$APP_VERSION"
    verify_runtime_catalog darwin-arm64
    bash scripts/release/mac/preflight-mac-release.sh --tag "$PRODUCT_SOURCE_TAG" --sign-smoke
    bash scripts/release/mac/mac-release-persist.sh prepare-run \
      "$APP_VERSION" "${GITHUB_RUN_ATTEMPT:-1}"
    bash scripts/release/mac/build-mac-release-bundles.sh --resume --allow-unstapled
    bash scripts/ci/ci-notarize-staged-dmgs.sh --allow-unstapled
    bash scripts/release/mac/verify-mac-dmg-notarization.sh --allow-unstapled
    sh scripts/release/mac/verify-mac-staging.sh
    sh scripts/ci/ci-publish-mac-from-staging.sh \
      --repo "$repo" \
      --tag "$PRODUCT_RELEASE_TAG" \
      --notes-file "$notes_file" \
      --pub-date "$pub_date" \
      --allow-unstapled
    ;;
  aw)
    windows_desktop_preflight
    start_heartbeat
    # Audit the GitHub publisher as well as the Windows-specific packaging checks.
    sh scripts/release/mac/audit-mac-release-scripts.sh
    prepare_windows_desktop
    build_windows_desktop
    bash scripts/release/publish-desktop-release-gh.sh \
      --repo "$repo" --tag "$PRODUCT_RELEASE_TAG" \
      --notes-file "$notes_file" --artifact-root release-artifacts
    ;;
  alr|alx)
    require_cmd docker
    node "$CI_ROOT/linux-desktop-builder.js" "$BAYCAT_DIR" "$RELEASES_DIR"
    case "$PRODUCT_PREFIX" in alr) linux_arch=aarch64 ;; alx) linux_arch=x86_64 ;; esac
    node scripts/release/generate-latest-json.js \
      --repo "$repo" --tag "$PRODUCT_RELEASE_TAG" --notes-file "$notes_file" --pub-date "$pub_date" \
      --artifact-root release-artifacts --output release-artifacts/latest.json \
      --require-linux-only --linux-arch "$linux_arch"
    bash scripts/release/publish-desktop-release-gh.sh \
      --repo "$repo" --tag "$PRODUCT_RELEASE_TAG" \
      --notes-file "$notes_file" --artifact-root release-artifacts
    ;;
  al) fail "Select architecture-specific alr (ARM64) or alx (x64) desktop tag" ;;
  *) fail "unknown desktop prefix $PRODUCT_PREFIX" ;;
esac

bash "$CI_ROOT/publish-desktop-update.sh" "$repo" "$PRODUCT_RELEASE_TAG" "$BAYCAT_DIR/release-artifacts" "$BAYCAT_DIR"
