"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

// Exercise the actual workflow steps and product manifest tools. No network,
// Windows certificate or release credentials are needed.
function rehearse(t, failure) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "desktop candidate "));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const work = path.join(home, ".mhome/work/test");
  const baycat = path.join(work, "baycat");
  const release = path.join(work, "releases");
  const source = process.env.DESKTOP_TEST_BAYCAT || path.resolve(__dirname, "../../../baycat");
  const workflow = fs.readFileSync(path.join(__dirname, "../../.github/workflows/verify-windows-desktop.yaml"), "utf8");
  const step = (name) => workflow.split("      - name: ").find(block => block.startsWith(name)).split("run: |\n")[1];
  const put = (file, body) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body, { mode: 0o755 });
  };
  const stub = (name, body) => put(path.join(home, name), "#!/bin/sh\nset -eu\n" + body + "\n");
  for (const file of ["lib.sh", "desktop-package.sh", "verify-windows-installer.ps1", "resolve-product-tag.js"]) {
    put(path.join(release, "scripts/ci", file), fs.readFileSync(path.join(__dirname, file)));
  }
  for (const file of ["scripts/release/desktop-update-manifest.js", "scripts/release/generate-latest-json.js", "scripts/templates/latest.template.json"]) {
    put(path.join(baycat, file), fs.readFileSync(path.join(source, file)));
  }
  put(path.join(baycat, "tauri/tauri.conf.json"), '{"version":"1.8.1"}');
  put(path.join(baycat, "package.json"), '{"version":"1.8.1"}');
  put(path.join(baycat, "build/release-source-provenance.json"), "{}");
  put(path.join(release, "release-notes/desktop/v1.8.1.md"), "## MeowLink 1.8.1\n");
  put(path.join(baycat, "scripts/release/windows/windows-release.test.js"), 'require("node:fs").writeFileSync("build/windows", "ok")');
  put(path.join(baycat, "scripts/release/desktop-update-manifest.test.js"), 'require("node:fs").writeFileSync("build/manifest", "ok")');
  put(path.join(baycat, "scripts/ci/ci-install-release-deps.sh"), 'test -f build/windows && test -f build/manifest && test "$1" = 1.8.1 && touch build/ready');
  stub("java", "exit 1");
  stub("git", `
    if test "$1" = rev-parse; then
      if test "$FAILURE" = revision; then echo moved; else echo "$SOURCE_SHA"; fi
    elif test "$1" = show; then echo 2026-12-19T00:00:00Z
    else exit 1; fi`);
  stub("npm", `
    test -f build/extractor && test "$*" = "run tauri:build:signed" || exit 10
    test -n "$SSL_COM_USERNAME" && test -n "$TAURI_SIGNING_PRIVATE_KEY" || exit 11
    dir=tauri/target/release/bundle/nsis
    mkdir -p "$dir"
    echo package > "$dir/MeowLink.exe"
    if test "$FAILURE" != missing; then echo fixture > "$dir/MeowLink.exe.sig"; fi`);
  stub("powershell.exe", `
    test -z "\${SSL_COM_USERNAME-}\${TAURI_SIGNING_PRIVATE_KEY-}"
    while test "$1" != -File; do shift; done
    test -f "$2" && test "$(basename "$2")" = verify-windows-installer.ps1 || exit 12
    if test "\${3-}" = -Prepare; then
      test -f build/ready && test "$FAILURE" != extractor && touch build/extractor
    else
      test -f tauri/target/release/bundle/nsis/MeowLink.exe
      test "$FAILURE" != authenticode && touch build/authenticode
    fi`);
  stub("cargo", `
    test -f build/authenticode
    test -z "\${SSL_COM_USERNAME-}\${TAURI_SIGNING_PRIVATE_KEY-}"
    while test "$1" != --archive; do shift; done
    test "$(cat "$2")" = package
    test "$(cat "$4")" = fixture
    test "$6" = "$PWD/tauri/tauri.conf.json"
    touch build/verified
    test "$FAILURE" != signature`);
  const env = {
    HOME: home, PATH: home + path.delimiter + process.env.PATH, WORK_ID: "test",
    SOURCE_SHA: "a".repeat(40), SOURCE_TAG: "t20261219-01", FAILURE: failure,
    CODESIGNTOOL_HOME: home,
  };
  const run = name => spawnSync("bash", ["-c", step(name)], { env, encoding: "utf8" });
  const prepare = run("Build the pinned frontend");
  if (failure === "extractor") return { result: prepare, verified: false };
  assert.equal(prepare.status, 0, prepare.stderr);
  for (const name of ["SSL_COM_USERNAME", "SSL_COM_PASSWORD", "SSL_COM_CREDENTIAL_ID", "SSL_COM_TOTP_SECRET", "TAURI_SIGNING_PRIVATE_KEY"]) env[name] = "fixture";
  const result = run("Sign and verify");
  return { result, verified: fs.existsSync(path.join(baycat, "build/verified")) };
}

test("Windows desktop candidate verifies the exact feed signature and installer before any upload", (t) => {
  const { result, verified } = rehearse(t, "");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(verified, true);
});

for (const failure of ["extractor", "revision", "authenticode", "missing", "signature"]) {
  test(`Windows desktop candidate fails closed on ${failure}`, (t) => {
    const { result, verified } = rehearse(t, failure);
    assert.notEqual(result.status, 0);
    assert.equal(verified, failure === "signature", result.stderr);
    assert.doesNotMatch(result.stdout, /Verified the Windows x64 update/);
  });
}
