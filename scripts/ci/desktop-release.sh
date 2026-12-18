#!/usr/bin/env bash
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=lib.sh
source "$HERE/lib.sh"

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
  cleanup_worktree || echo "::warning::release worktree cleanup failed for $WORK_ROOT"
}
trap cleanup EXIT

prepare_product_sources --with-meowcore --with-pallas
cd "$BAYCAT_DIR"
APP_VERSION="$(node -p "require('./package.json').version")"
node scripts/release/resolve-release-platforms.js --event push --ref "$tag" >/dev/null
notes_file="$BAYCAT_DIR/build/release-notes.md"
mkdir -p "$BAYCAT_DIR/build"
publisher_notes="$RELEASES_DIR/release-notes/desktop/v${APP_VERSION}.md"
if [ -f "$publisher_notes" ]; then
  node -e 'if (!require("node:fs").readFileSync(process.argv[1], "utf8").trim()) throw new Error("Desktop release notes are empty")' "$publisher_notes"
  cp "$publisher_notes" "$notes_file"
else
  node scripts/release/format-release-notes.js --version "$APP_VERSION" > "$notes_file"
fi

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

resolve_windows_codesign_home() {
  local candidate
  for candidate in "${CODESIGNTOOL_HOME:-}" "C:\\CodeSignTool" "/c/CodeSignTool" "/C/CodeSignTool"; do
    [ -n "$candidate" ] || continue
    if [ -d "$candidate" ]; then
      printf '%s' "$candidate"
      return 0
    fi
  done
  if powershell.exe -NoProfile -Command "if (Test-Path -LiteralPath 'C:\CodeSignTool') { exit 0 } else { exit 1 }"; then
    printf '%s' 'C:\CodeSignTool'
    return 0
  fi
  return 1
}

windows_desktop_preflight() {
  require_cmd java curl powershell.exe
  local name
  for name in SSL_COM_USERNAME SSL_COM_PASSWORD SSL_COM_CREDENTIAL_ID SSL_COM_TOTP_SECRET TAURI_SIGNING_PRIVATE_KEY; do
    eval "value=\${$name:-}"
    [ -n "$value" ] || fail "Missing $name (needed before the Windows desktop compile)"
  done
  local home
  if home="$(resolve_windows_codesign_home)"; then
    export CODESIGNTOOL_HOME="$home"
    echo "Using existing CodeSignTool at $CODESIGNTOOL_HOME"
  fi
}

install_windows_codesign() {
  require_cmd java curl
  local home
  if home="$(resolve_windows_codesign_home)"; then
    export CODESIGNTOOL_HOME="$home"
    echo "Skipping CodeSignTool download; using $CODESIGNTOOL_HOME"
    return 0
  fi
  echo "CodeSignTool not found locally; downloading from ssl.com with retries"
  local root="${RUNNER_TEMP:-$WORK_ROOT}/meow-codesign"
  mkdir -p "$root"
  local zip="$root/codesigntool.zip"
  curl --location --fail --retry 8 --retry-all-errors --retry-delay 2 \
    --retry-max-time 180 --connect-timeout 20 \
    -o "$zip" "https://www.ssl.com/download/codesigntool-for-windows/"
  local win_zip="$zip" win_root="$root"
  if command -v cygpath >/dev/null 2>&1; then
    win_zip="$(cygpath -w "$zip")"
    win_root="$(cygpath -w "$root")"
  fi
  powershell.exe -NoProfile -Command \
    "Expand-Archive -LiteralPath '$win_zip' -DestinationPath '$win_root' -Force"
  export CODESIGNTOOL_HOME="$win_root"
}

verify_windows_installer() {
  local win_root="$PWD/tauri/target/release"
  if command -v cygpath >/dev/null 2>&1; then
    win_root="$(cygpath -w "$win_root")"
  fi
  MEOW_NSIS_ROOT="$win_root" powershell.exe -NoProfile -Command '
    $root = $env:MEOW_NSIS_ROOT
    $files = @(Get-ChildItem -LiteralPath (Join-Path $root "bundle\nsis") -Filter *.exe)
    if ($files.Count -ne 1) { throw "Expected exactly one NSIS installer" }
    foreach ($file in $files) {
      $signature = Get-AuthenticodeSignature $file.FullName
      if ($signature.Status -ne "Valid") { throw "Installer signature is $($signature.Status)" }
      if (-not $signature.TimeStamperCertificate) { throw "Installer is missing a timestamp" }
    }
  '
}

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
    export NODE_OPTIONS="${NODE_OPTIONS:---max-old-space-size=2048}"
    export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-2}"
    start_heartbeat
    sh scripts/release/mac/audit-mac-release-scripts.sh
    bash scripts/ci/ci-install-release-deps.sh "$APP_VERSION"
    install_windows_codesign
    npm run tauri:build:signed
    verify_windows_installer
    mkdir -p release-artifacts/windows
    cp build/release-source-provenance.json release-artifacts/
    cp tauri/target/release/bundle/nsis/*.exe tauri/target/release/bundle/nsis/*.sig \
      release-artifacts/windows/ 2>/dev/null || fail "missing Windows NSIS artifacts"
    node scripts/release/generate-latest-json.js \
      --repo "$repo" --tag "$PRODUCT_RELEASE_TAG" --notes-file "$notes_file" --pub-date "$pub_date" \
      --artifact-root release-artifacts --output release-artifacts/latest.json \
      --require-windows-only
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
