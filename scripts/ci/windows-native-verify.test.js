"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

// Use the real release shell and tag parser. Stand in for Windows, signing
// and network access. Only the new Host archive belongs in this draft.
function candidate(t, { decision = "publish", failure = false, mismatch = false } = {}) {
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
  write("bin/curl", "#!/bin/sh\nprintf 200\n");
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
  --test) touch "$HOME/tested" ;;
  -e) mkdir -p build/runtime-catalog ;;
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
  write("bin/pwsh", `#!/bin/bash
set -e
case "$2" in
  */package-windows-runtime.ps1)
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
  const result = spawnSync("bash", [
    path.join(__dirname, "native-release.sh"), "--verify-windows", mismatch ? "b".repeat(40) : sha,
  ], {
    encoding: "utf8",
    env: {
      HOME: home, PATH: path.join(home, "bin") + path.delimiter + process.env.PATH,
      WORK_ID: "candidate", REAL_NODE: process.execPath, RELEASE_TAG: "nw20261215-01",
      DECISION: decision, VERIFY_STATUS: failure ? "42" : "0",
      RUNTIME_CATALOG_PRIVATE_KEY_B64: Buffer.from("fixture").toString("base64"),
      SSL_COM_PASSWORD: "fixture",
    },
  });
  const exists = (name) => fs.existsSync(path.join(home, name));
  assert.equal(exists("unexpected"), false);
  assert.equal(exists("cleaned"), true, result.stderr);
  assert.equal(exists("tested"), !mismatch, result.stderr);
  assert.equal(exists("verified"), !mismatch && decision === "publish", result.stderr);
  return result;
}

test("candidate verifies the draft file set without any publication", (t) => {
  const result = candidate(t);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Verified Windows Native t20261215-01/);
});

test("candidate propagates Windows installation failure", (t) => {
  assert.equal(candidate(t, { failure: true }).status, 42);
});

test("candidate never passes with an unchanged catalog or mismatched source", (t) => {
  for (const options of [{ decision: "unchanged" }, { mismatch: true }]) {
    assert.equal(candidate(t, options).status, 1);
  }
});
