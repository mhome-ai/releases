// SPDX-License-Identifier: Apache-2.0
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawnSync } = require("node:child_process");
const test = require("node:test");

test("Windows Plugin tags select an isolated runner and sign only in the publish step", () => {
  const read = file => fs.readFileSync(path.resolve(__dirname, "../..", ".github/workflows", file), "utf8");
  const workflow = read("plugin-windows.yaml");
  assert.match(workflow, /pnw\[0-9\]/);
  assert.match(workflow, /work_suffix: windows-x64/);
  assert.match(workflow, /group: plugin-windows/);
  assert.match(workflow, /"Windows","X64","win11","rust"/);
  const shared = read("run-tagged-plugin.yaml");
  const [build, publish] = shared.split("- name: Verify, sign and publish frozen artifacts");
  assert.doesNotMatch(build, /SSL_COM_|secrets\.APPLE_CSC/);
  assert.match(publish, /inputs\.work_suffix == 'windows-x64' && secrets\.SSL_COM_PASSWORD/);
  assert.match(publish, /startsWith\(inputs\.work_suffix, 'darwin-'\) && secrets\.APPLE_CSC_LINK/);
  const script = fs.readFileSync(path.join(__dirname, "sign-windows-plugin.ps1"), "utf8");
  assert.doesNotMatch(script, /\$env:SSL_COM/);
  assert.match(script, /TimeStamperCertificate/);
  const publishScript = fs.readFileSync(path.join(__dirname, "plugin-release.sh"), "utf8");
  assert.match(publishScript, /require_cmd java\.exe pwsh python\.exe/);
  const context = fs.readFileSync(path.join(__dirname, "plugin-context.sh"), "utf8");
  assert.match(read("platform-check.yaml"), /windows-python\.sh[\s\S]*select_windows_python/);
  assert.match(context, /windows-python\.sh[\s\S]*select_windows_python/);
  assert.match(context, /windows-x64[\s\S]*PATH="\/c\/Windows\/System32:/);
  assert.doesNotMatch(script + publishScript, /ExecutionPolicy/i);
});

test("signer passes values in-process and suppresses vendor output", (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "signing fixture "));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const source = path.join(work, "CodeSignTool.java");
  fs.writeFileSync(source, 'package com.ssl.code.signing.tool;\n' +
    'public class CodeSignTool { public static void main(String[] args) {\n' +
    'String[] expected={"sign","-username=fixture","-password=dummy %!& password","-credential_id=id","-totp_secret=dummy","-input_file_path=Test File.exe","-override"};\n' +
    'if (!java.util.Arrays.equals(args,expected)) System.exit(22);\n' +
    'System.out.println("not logged"); System.err.println("not logged"); }}');
  const compile = spawnSync("javac", ["-proc:none", "--release", "11", "-d", work, source, path.join(__dirname, "SignWindowsPlugin.java")], {encoding:"utf8"});
  assert.equal(compile.status, 0, compile.stderr);
  const result = spawnSync("java", ["--class-path", work, "SignWindowsPlugin","Test File.exe"], {
    encoding:"utf8",
    env:{...process.env,SSL_COM_USERNAME:"fixture",SSL_COM_PASSWORD:"dummy %!& password",SSL_COM_CREDENTIAL_ID:"id",SSL_COM_TOTP_SECRET:"dummy"},
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout + result.stderr, "");
});

test("Windows checks recover a per-user Python from a stale runner PATH and enforce TLS", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "runner tools "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const tools = path.join(root, "tools");
  const installed = path.join(root, "Python 3");
  const apps = path.join(root, "WindowsApps");
  for (const dir of [tools, installed, apps]) fs.mkdirSync(dir);
  const stub = (dir, name, body) =>
    fs.writeFileSync(path.join(dir, name), "#!/bin/sh\n" + body + "\n", { mode: 0o755 });
  stub(tools, "powershell.exe", 'printf "%s" "$USER_PYTHON"');
  stub(tools, "cygpath", 'printf "%s" "$2"');
  stub(apps, "python.exe", "exit 97");
  stub(installed, "python.exe", 'case "$3" in *ssl.HAS_TLSv1_3*) exit "$TLS_STATUS";; *) exit 98;; esac');
  const run = (first, userPython, tls = 0) => spawnSync("/bin/bash",
    ["-ec", 'source ./windows-python.sh; select_windows_python; command -v python.exe'], {
      cwd: __dirname, encoding: "utf8",
      env: { PATH: [first, tools].join(":"), USER_PYTHON: userPython, TLS_STATUS: String(tls) },
    });
  for (const result of [run(installed, ""), run(apps, installed), run(tools, installed)]) {
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), path.join(installed, "python.exe"));
  }
  assert.match(run(apps, "").stderr, /Install Python/);
  assert.equal(run(tools, installed, 1).status, 1);
});
