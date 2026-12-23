#!/usr/bin/env bash
# Packaging only. Callers own source selection, catalog checks and publication.
prepare_desktop_notes() {
  local publisher_notes
  notes_file="$BAYCAT_DIR/build/release-notes.md"
  mkdir -p "$BAYCAT_DIR/build"
  publisher_notes="$RELEASES_DIR/release-notes/desktop/v${APP_VERSION}.md"
  if [ -f "$publisher_notes" ]; then
    node -e 'if (!require("node:fs").readFileSync(process.argv[1], "utf8").trim()) throw new Error("Desktop release notes are empty")' "$publisher_notes"
    cp "$publisher_notes" "$notes_file"
  else
    node scripts/release/format-release-notes.js --version "$APP_VERSION" > "$notes_file"
  fi
}

verify_desktop_package() {
  local baycat="$1" manifest="$2" target="$3" archive="$4" sig_file="$5"
  # Verify the exact signature clients will read, against their configured key.
  # Tauri CLI only warns when its signing key differs from that public key.
  node -e '
    const fs = require("node:fs");
    const manifest = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    process.stdout.write(manifest.platforms[process.argv[2]].signature);
  ' "$manifest" "$target" > "$sig_file"
  cargo run --profile local-package --quiet --manifest-path "$baycat/Cargo.toml" \
    -p runtime-manager --bin desktop-updater-verify -- \
    --archive "$archive" --signature "$sig_file" \
    --tauri-config "$baycat/tauri/tauri.conf.json"
}

resolve_windows_codesign_home() {
  local candidate
  for candidate in "${CODESIGNTOOL_HOME:-}" "C:\\CodeSignTool" "/c/CodeSignTool" "/C/CodeSignTool"; do
    [ -n "$candidate" ] || continue
    if [ -d "$candidate" ]; then
      printf '%s' "$candidate"
      return 0
    fi
  done
  return 1
}

windows_desktop_preflight() {
  local name home
  for name in SSL_COM_USERNAME SSL_COM_PASSWORD SSL_COM_CREDENTIAL_ID SSL_COM_TOTP_SECRET TAURI_SIGNING_PRIVATE_KEY; do
    [ -n "${!name:-}" ] || fail "Missing $name (needed before the Windows desktop compile)"
  done
  home="$(resolve_windows_codesign_home)" || fail "Provision SSL.com CodeSignTool on the Windows runner"
  export CODESIGNTOOL_HOME="$home"
}

prepare_windows_desktop() (
  require_cmd java powershell.exe node npm cargo
  resolve_windows_codesign_home >/dev/null || fail "Provision SSL.com CodeSignTool on the Windows runner"
  export NODE_OPTIONS="${NODE_OPTIONS:---max-old-space-size=4096}"
  node --test scripts/release/windows/windows-release.test.js \
    scripts/release/desktop-update-manifest.test.js
  bash scripts/ci/ci-install-release-deps.sh "$APP_VERSION"
)

verify_windows_installer() {
  powershell.exe -NoProfile -Command '
    $ErrorActionPreference = "Stop"
    $root = "tauri\target\release"
    $installers = @(Get-ChildItem -LiteralPath (Join-Path $root "bundle\nsis") -Filter *.exe -File)
    if ($installers.Count -ne 1) { throw "Expected exactly one NSIS installer" }
    $apps = @(Get-ChildItem -LiteralPath $root -Filter *.exe -File | Where-Object { $_.Name -in "app.exe","MeowLink.exe" })
    if ($apps.Count -ne 1) { throw "Expected exactly one desktop application" }
    foreach ($file in ($apps + $installers)) {
      $signature = Get-AuthenticodeSignature -LiteralPath $file.FullName
      if ($signature.Status -ne "Valid") { throw "$($file.Name) signature is $($signature.Status)" }
      if (-not $signature.TimeStamperCertificate) { throw "$($file.Name) is missing a timestamp" }
      Write-Output "Valid timestamped Authenticode on $($file.Name)"
    }
  '
}

build_windows_desktop() {
  local target url asset
  export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-2}"
  (
    export SSL_COM_USERNAME SSL_COM_PASSWORD SSL_COM_CREDENTIAL_ID SSL_COM_TOTP_SECRET
    export TAURI_SIGNING_PRIVATE_KEY TAURI_SIGNING_PRIVATE_KEY_PASSWORD
    npm run tauri:build:signed
  )
  verify_windows_installer
  mkdir -p release-artifacts/windows
  cp build/release-source-provenance.json release-artifacts/
  cp tauri/target/release/bundle/nsis/*.exe tauri/target/release/bundle/nsis/*.sig \
    release-artifacts/windows/ 2>/dev/null || fail "missing Windows NSIS artifacts"
  node scripts/release/generate-latest-json.js \
    --repo "$repo" --tag "$PRODUCT_RELEASE_TAG" --notes-file "$notes_file" --pub-date "$pub_date" \
    --artifact-root release-artifacts --output release-artifacts/latest.json \
    --require-windows-only
  node scripts/release/desktop-update-manifest.js \
    --manifest release-artifacts/latest.json --repo "$repo" --tag "$PRODUCT_RELEASE_TAG" \
    --expected-version "$APP_VERSION" --output build/desktop-feed > build/desktop-targets
  IFS=$'\t' read -r target url asset < build/desktop-targets
  [ "$target" = windows-x86_64 ] && [ -f "release-artifacts/windows/$asset" ] \
    || fail "Expected a Windows x64 update package"
  verify_desktop_package "$BAYCAT_DIR" "build/desktop-feed/$target.json" "$target" \
    "release-artifacts/windows/$asset" "build/desktop-feed/$target.sig"
  echo "Verified the Windows x64 update against the desktop updater public key"
}
