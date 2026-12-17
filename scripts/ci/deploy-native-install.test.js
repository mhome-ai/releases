const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const sha = "a".repeat(40);

// Exercise the actual entrypoint, source-tag parser and AWS dispatch without
// access to a runner checkout, signing account, OIDC endpoint or public bucket.
function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "installer release "));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const bin = path.join(home, "bin");
  const bucket = path.join(home, "bucket");
  fs.mkdirSync(bin);
  fs.mkdirSync(bucket);
  fs.mkdirSync(path.join(home, ".mhome/baycat"), { recursive: true });
  fs.writeFileSync(path.join(home, ".mhome/baycat/.git"), "");
  function stub(name, code) {
    fs.writeFileSync(path.join(bin, name), "#!/bin/bash\nset -e\n" + code, { mode: 0o755 });
  }
  stub("curl", 'echo \'{"value":"fixture"}\'');
  stub("node", `
    test -z "$SSL_COM_PASSWORD"
    case "$1" in
      */prepare-release-sources.js)
        test "$2" = --version && test "$3" = 20261217-01 || exit 4
        src="$WORK_ROOT/baycat"
        mkdir -p "$src/scripts/release/windows"
        touch "$src/scripts/release/windows/sign-installer.ps1"
        printf 'baycat_dir=%s\\nbaycat_revision=%s\\n' "$src" "${sha}" ;;
      */cleanup-release-sources.js) touch "$HOME/cleaned" ;;
      */render-install-meow-windows.js) test "$RUNNER_OS" = Windows; echo windows > "$2" ;;
      */render-install-meow.js) test "$RUNNER_OS" = Linux; echo 'echo unix' > "$5" ;;
      *) exec "$REAL_NODE" "$@" ;;
    esac
  `);
  stub("pwsh", `
    test "$3" = -File && test "$4" = scripts/release/windows/sign-installer.ps1 && test "$5" = -Path || exit 5
    test "$(cat "$6")" = windows
    if [ "$7" = -VerifySigned ]; then
      test -z "$SSL_COM_PASSWORD"
      test "$(cat "$8")" = "windows signed"
    else
      test -z "$AWS_SESSION_TOKEN"
      test "$SSL_COM_PASSWORD" = fixture
      echo sign >> "$HOME/calls"
      if [ "$FAULT" = signing ]; then exit 6; fi
      echo "windows signed" > "$6"
    fi
  `);
  stub("aws", `
    test -z "$SSL_COM_PASSWORD"
    case "$1 $2" in
      "sts assume-role-with-web-identity")
        test "$4" = "$RUNNER_OS-role"
        printf 'key\\tsecret\\tsession\\n' ;;
      "s3api list-objects-v2")
        test "$AWS_SESSION_TOKEN" = session
        test "$5" = --prefix
        if [ "$FAULT" = list ]; then exit 7; fi
        if [ -f "$HOME/bucket/$6" ]; then printf '%s\\r\\n' "$6"; else echo None; fi ;;
      "s3api put-object")
        test "$5" = --key && test "$7" = --body && test "$9" = --if-none-match && test "\${10}" = '*' || exit 8
        test ! -e "$HOME/bucket/$6"
        mkdir -p "$(dirname "$HOME/bucket/$6")"
        cp "$8" "$HOME/bucket/$6"
        if [ "$FAULT" = corrupt ]; then echo bad >> "$HOME/bucket/$6"; fi ;;
      "s3 cp")
        if [[ "$3" == s3://* ]]; then
          cp "$HOME/bucket/\${3#s3://mhome-install-distribution/}" "$4"
        else
          [[ "$4" == s3://mhome-install-distribution/install/stable/* ]]
          if [ "$FAULT" = promote ]; then exit 9; fi
          mkdir -p "$HOME/bucket/install/stable"
          cp "$3" "$HOME/bucket/\${4#s3://mhome-install-distribution/}"
        fi ;;
      *) exit 10 ;;
    esac
  `);
  let run = 0;
  function deploy(windows, overrides = {}, succeeds = true) {
    const work = path.join(home, "work-" + ++run);
    fs.mkdirSync(work);
    const result = spawnSync("bash", [path.join(__dirname, "run.sh")], {
      cwd: home, encoding: "utf8",
      env: {
        HOME: home, REAL_NODE: process.execPath, PATH: bin + path.delimiter + process.env.PATH,
        WORK_ROOT: work, GITHUB_REF: "refs/heads/main", RELEASE_TAG: "t20261217-01",
        RELEASE_CHANNEL: windows ? "install-windows" : "install",
        WORK_SUFFIX: windows ? "windows" : "unix", RUNNER_OS: windows ? "Windows" : "Linux",
        NATIVE_INSTALL_PUBLISH_ROLE_ARN: "Linux-role",
        WINDOWS_INSTALL_PUBLISH_ROLE_ARN: "Windows-role",
        ACTIONS_ID_TOKEN_REQUEST_URL: "fixture", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "test",
        SSL_COM_PASSWORD: windows ? "fixture" : "", ...overrides,
      },
    });
    assert.equal(result.status === 0, succeeds, result.stdout + result.stderr);
    if (succeeds) assert.match(result.stdout, /SHA256=[a-f0-9]{64}/);
    return result;
  }
  return {
    deploy, home, bucket,
    version: path.join(bucket, "install/versioned", sha),
    stable: path.join(bucket, "install/stable"),
  };
}

test("independent script releases never render or promote the other platform", t => {
  const { deploy, home, version, stable } = fixture(t);
  deploy(false, { RELEASE_TAG: "nmr20261217-01" });
  assert.deepEqual(fs.readdirSync(stable), ["meow.sh"]);
  assert.deepEqual(fs.readdirSync(version), ["meow.sh"]);
  deploy(true, { RELEASE_TAG: "nw20261217-01" });
  deploy(false);
  for (const name of ["meow.sh", "meow.ps1"]) {
    assert.deepEqual(fs.readFileSync(path.join(stable, name)), fs.readFileSync(path.join(version, name)));
  }
  assert.ok(fs.existsSync(path.join(home, "cleaned")));
});

test("retry verifies the existing Windows bytes and does not sign a second time", t => {
  const { deploy, home, version, stable } = fixture(t);
  deploy(true, { FAULT: "promote" }, false);
  assert.ok(!fs.existsSync(stable));
  deploy(true, { SSL_COM_PASSWORD: "" });
  assert.equal(fs.readFileSync(path.join(home, "calls"), "utf8"), "sign\n");
  fs.writeFileSync(path.join(version, "meow.ps1"), "tampered");
  deploy(true, {}, false);
  assert.equal(fs.readFileSync(path.join(stable, "meow.ps1"), "utf8"), "windows signed\n");
});

test("a lookup, signing or immutable readback error cannot advance Stable", t => {
  const { deploy, stable } = fixture(t);
  for (const FAULT of ["list", "signing", "corrupt"]) {
    deploy(true, { FAULT }, false);
    assert.ok(!fs.existsSync(stable));
  }
});

test("wrong runner, role, ref, attempt and unrelated platform tags fail before upload", t => {
  const { deploy, bucket } = fixture(t);
  for (const overrides of [
    { RUNNER_OS: "Linux" }, { WORK_SUFFIX: "unix" }, { WINDOWS_INSTALL_PUBLISH_ROLE_ARN: "" },
    { GITHUB_REF: "refs/heads/test" }, { RELEASE_TAG: "r20261217-01" },
    { RELEASE_TAG: "nlr20261217-01" }, { RELEASE_TAG: "pnmr20261217-01" },
  ]) deploy(true, overrides, false);
  deploy(false, { RELEASE_TAG: "nw20261217-01" }, false);
  assert.deepEqual(fs.readdirSync(bucket), []);
});
