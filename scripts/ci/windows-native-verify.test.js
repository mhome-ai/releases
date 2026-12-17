"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

test("Windows preflight checks the session and MSVC before touching runner sources", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "native preflight "));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const workflow = fs.readFileSync(path.join(__dirname, "../../.github/workflows/verify-windows-native.yaml"), "utf8");
  const steps = workflow.split("      - name: ");
  const step = name => steps.find(block => block.startsWith(name + "\n")).split("run: |\n")[1];
  const session = step("Check the interactive Windows session");
  const freeze = step("Freeze the orchestrator and pinned sources");
  const stub = (name, body) => fs.writeFileSync(path.join(home, name), "#!/bin/sh\n" + body, { mode: 0o755 });
  stub("powershell.exe", 'test "$1" = -NoProfile && test "$2" = -Command && test "$SESSION" = interactive');
  stub("rustc", 'printf "host: %s\\r\\n" "$RUST_HOST"');
  stub("git", 'touch "$HOME/unexpected"; exit 99');
  function run(step, sessionType = "interactive", host = "x86_64-pc-windows-msvc") {
    return spawnSync("bash", ["-c", step], {
      encoding: "utf8",
      env: {
        HOME: home, PATH: home + path.delimiter + process.env.PATH,
        SESSION: sessionType, RUST_HOST: host, SOURCE_TAG: "t20261215-03",
        SOURCE_SHA: "a".repeat(40), GITHUB_SHA: "b".repeat(40), WORK_ID: "fixture",
      },
    });
  }
  assert.equal(run(session).status, 0);
  assert.equal(run(session, "service").status, 1);
  assert.equal(run(session, "interactive", "x86_64-pc-windows-gnu").status, 1);
  const missing = run(freeze);
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /Missing runner repositories.*releases baycat meowcore-rust agent/);
  assert.equal(fs.existsSync(path.join(home, "unexpected")), false);
  assert.equal(fs.existsSync(path.join(home, ".mhome")), false);
});

// Use the real release shell and tag parser. Stand in for Windows, signing
// and network access. Only the new Host archive belongs in this draft.
function candidate(t, { decision = "publish", failure = false, installerFailure = false, mismatch = false, shell = "installed" } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "native candidate "));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const sha = "a".repeat(40);
  function write(name, body = "") {
    const file = path.join(home, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body, { mode: 0o755 });
  }
  for (const name of ["baycat", "agent", "meowcore-rust", "releases"]) {
    write(".mhome/" + name + "/.git");
  }
  write(".mhome/work/candidate/baycat/host/tests/windows_host.rs");
  write("bin/git", "#!/bin/sh\necho " + sha + "\n");
  for (const cmd of ["gh", "aws", "cargo"]) {
    write("bin/" + cmd, '#!/bin/sh\ntouch "$HOME/unexpected"\nexit 99\n');
  }
  write("bin/curl", `#!/bin/bash
set -e
if [[ "\${!#}" == *PowerShell*.zip ]]; then
  test -z "$SSL_COM_PASSWORD$RUNTIME_CATALOG_PRIVATE_KEY_B64"
  test "\${!#}" = https://github.com/PowerShell/PowerShell/releases/download/v7.7.1/PowerShell-7.7.1-win-x64.zip
  touch "$HOME/downloaded"
  while [[ "$1" != --output ]]; do shift; done
  echo fixture > "$2"
else
  printf 200
fi
`);
  write("bin/tar.exe", `#!/bin/bash
set -e
test -z "$SSL_COM_PASSWORD$RUNTIME_CATALOG_PRIVATE_KEY_B64"
test "$1" = -xf && test -s "$2" && test "$3" = -C || exit 91
touch "$HOME/extracted"
cp "$HOME/staged/pwsh" "$4/pwsh"
`);
  write("bin/minisign", `#!/bin/sh
if [ "$1" = -Sm ]; then
  test -s "$4" || exit 1
  echo signed > "$6"
fi
`);
  write("bin/node", `#!/bin/bash
set -e
test -z "$RUNTIME_CATALOG_PRIVATE_KEY_B64"
case "$1" in
  */resolve-product-tag.js) exec "$REAL_NODE" "$@" ;;
  */cleanup-release-sources.js) touch "$HOME/cleaned" ;;
  */render-install-meow-windows.js)
    test -z "$SSL_COM_PASSWORD"
    mkdir -p "$(dirname "$2")"
    echo rendered > "$2" ;;
  --test) command -v pwsh >/dev/null; touch "$HOME/tested" ;;
  -e) if [[ "$3" == *.zip ]]; then
        test -s "$3"
        if [[ "$SHELL_MODE" == corrupt ]]; then exec "$REAL_NODE" "$@"; fi
        echo 8f4c3878c8da9a5a599c23294fd585ab3c4269a4ec140cf18b7904cdca132a48
      else
        mkdir -p build/runtime-catalog
      fi ;;
  -p) echo 2.1.0 ;;
  */runtime-catalog-config.js) echo "$2" ;;
  */release-source-dependencies.js) echo pinned ;;
  */generate-runtime-catalog.js)
    echo "$DECISION" > build/runtime-catalog/publish-decision.txt
    echo '{}' > build/runtime-catalog/catalog.json
    echo host-windows-x64.tar.gz > build/runtime-catalog/publish-assets.txt ;;
  *) exit 90 ;;
esac
`);
  write(shell === "installed" ? "bin/pwsh" : "staged/pwsh", `#!/bin/bash
set -e
case "$2" in
  */sign-installer.ps1)
    test "$SSL_COM_PASSWORD" = fixture
    test -z "$RUNTIME_CATALOG_PRIVATE_KEY_B64"
    test "$3" = -Path
    test "$(cat "$4")" = rendered
    touch "$HOME/installer"
    exit "$INSTALLER_STATUS" ;;
  */package-windows-runtime.ps1)
    test -f "$HOME/installer"
    touch "$HOME/packaged"
    mkdir -p "$4"
    echo candidate > "$4/host-windows-x64.tar.gz"
    echo retained > "$4/client-windows-x64.tar.gz" ;;
  */verify-windows-runtime-release.ps1)
    test -s "$4/host-windows-x64.tar.gz"
    test ! -e "$4/client-windows-x64.tar.gz"
    test -s "$6"
    test -s "$8"
    shift 9
    test -s "$1"
    test -z "$SSL_COM_PASSWORD"
    touch "$HOME/verified"
    exit "$VERIFY_STATUS" ;;
  *) exit 92 ;;
esac
`);
  // Do not let a developer's installed PowerShell satisfy the missing-tool case.
  const search = process.env.PATH.split(path.delimiter).filter(dir => !fs.existsSync(path.join(dir, "pwsh")));
  const result = spawnSync("bash", [
    path.join(__dirname, "native-release.sh"), "--verify-windows", mismatch ? "b".repeat(40) : sha,
  ], {
    encoding: "utf8",
    env: {
      HOME: home, PATH: [path.join(home, "bin"), ...search].join(path.delimiter),
      SHELL_MODE: shell,
      WORK_ID: "candidate", REAL_NODE: process.execPath, RELEASE_TAG: "nw20261215-01",
      DECISION: decision, INSTALLER_STATUS: installerFailure ? "47" : "0", VERIFY_STATUS: failure ? "42" : "0",
      RUNTIME_CATALOG_PRIVATE_KEY_B64: Buffer.from("fixture").toString("base64"),
      SSL_COM_PASSWORD: "fixture",
    },
  });
  const exists = (name) => fs.existsSync(path.join(home, name));
  assert.equal(exists("unexpected"), false);
  assert.equal(exists("cleaned"), true, result.stderr);
  assert.equal(exists("downloaded"), shell !== "installed", result.stderr);
  assert.equal(exists("extracted"), shell === "portable", result.stderr);
  const runnable = !mismatch && shell !== "corrupt";
  assert.equal(exists("tested"), runnable, result.stderr);
  assert.equal(exists("installer"), runnable, result.stderr);
  assert.equal(exists("packaged"), runnable && !installerFailure, result.stderr);
  assert.equal(exists("verified"), runnable && !installerFailure && decision === "publish", result.stderr);
  return result;
}

test("candidate verifies the draft file set without any publication", (t) => {
  const result = candidate(t);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Verified Windows Native t20261215-01/);
});

test("invalid Windows installer signature stops the candidate before packaging", (t) => {
  assert.equal(candidate(t, { installerFailure: true }).status, 47);
});

test("candidate propagates Windows installation failure", (t) => {
  assert.equal(candidate(t, { failure: true }).status, 42);
});

test("a runner without pwsh verifies the candidate using a job-local shell", (t) => {
  const result = candidate(t, { shell: "portable" });
  assert.equal(result.status, 0, result.stderr);
});

test("a PowerShell digest mismatch stops before extraction, testing or signing", (t) => {
  const result = candidate(t, { shell: "corrupt" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /PowerShell archive SHA-256 mismatch/);
});

test("candidate never passes with an unchanged catalog or mismatched source", (t) => {
  for (const options of [{ decision: "unchanged" }, { mismatch: true }]) {
    assert.equal(candidate(t, options).status, 1);
  }
});
