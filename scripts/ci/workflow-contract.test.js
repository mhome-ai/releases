const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const ROOT = path.join(__dirname, "../..");
const PRIVATE_RELEASE_AUTH = "GH_TOKEN: ${{ secrets.GPR_TOKEN }}";

function read(relative) {
  return fs.readFileSync(path.join(ROOT, relative), "utf8");
}

function workflowFiles() {
  return fs
    .readdirSync(path.join(ROOT, ".github/workflows"))
    .filter((name) => name.endsWith(".yaml"))
    .map((name) => `.github/workflows/${name}`);
}

function productWorkflows() {
  return workflowFiles().filter(
    (file) => !/\/(?:platform-check|verify-windows-native|verify-windows-desktop)\.yaml$/.test(file) && !/\/run-tagged(?:-plugin|-matter)?\.yaml$/.test(file) && !/\/(?:run-)?developer-(?:kit|sdk)\.yaml$/.test(file)
  );
}

test("Windows release jobs select Git Bash before the runner can resolve WSL bash.exe", () => {
  for (const name of ["verify-windows-native", "verify-windows-desktop", "run-tagged"]) {
    const workflow = read(`.github/workflows/${name}.yaml`);
    const beforeBash = workflow.split("shell: bash")[0];
    const select = beforeBash.split(/      - name: Select Git Bash for Windows[^\n]*\n/)[1]?.split("      - name:")[0];
    assert.ok(select, name);
    if (name === "run-tagged") {
      assert.match(select, /if: runner\.os == 'Windows' && \(inputs\.channel == 'native' \|\| inputs\.channel == 'desktop' \|\| inputs\.channel == 'install-windows'\)/);
    }
    assert.match(select, /shell: cmd/);
    assert.ok(select.includes('if not exist "%ProgramFiles%\\Git\\bin\\bash.exe"'));
    assert.ok(select.includes('echo %ProgramFiles%\\Git\\bin>>"%GITHUB_PATH%"'));
    assert.doesNotMatch(select, /setx|secrets\./i);
  }
});

test("Windows Native acceptance is manual, source-pinned and has no publication grant", () => {
  const workflow = read(".github/workflows/verify-windows-native.yaml");
  assert.match(workflow, /^  workflow_dispatch:/m);
  assert.match(workflow, /if: github\.ref == 'refs\/heads\/main'/);
  assert.match(workflow, /^  contents: read$/m);
  assert.doesNotMatch(workflow, /^  (push|pull_request|schedule):|: write|GH_TOKEN|PUBLISH_ROLE|initialize_catalog|gh release|git.*push/m);
  assert.match(workflow, /group: native-runtime-stable-windows/);
  assert.match(workflow, /Check the interactive Windows session\s+shell: bash\s/);
  assert.match(workflow, /powershell\.exe -NoProfile -Command 'if \(!\[Environment\]::UserInteractive/);
  assert.match(workflow, /SessionId -eq 0/);
  assert.doesNotMatch(workflow, /shell: (pwsh|powershell)|ExecutionPolicy/i);
  assert.match(workflow, /--expected-revision "\$SOURCE_SHA"/);
  assert.match(workflow, /--verify-windows "\$SOURCE_SHA"/);
  assert.doesNotMatch(workflow.split("      - name: Sign and test")[0], /secrets\./);
  assert.match(workflow, /always\(\) && steps\.freeze\.outputs\.owned == 'true'/);
  assert.match(workflow, /cleanup-release-sources\.js/);
});

test("Desktop acceptance signs only the pinned Windows build, without publication", () => {
  const workflow = read(".github/workflows/verify-windows-desktop.yaml");
  assert.match(workflow, /^  workflow_dispatch:/m);
  assert.match(workflow, /if: github\.ref == 'refs\/heads\/main'/);
  assert.match(workflow, /^  contents: read$/m);
  assert.doesNotMatch(workflow, /^  (push|pull_request|schedule):|: write|GH_TOKEN|PUBLISH_ROLE|gh release|git.*push|desktop-release\.sh/m);
  assert.match(workflow, /group: desktop-release/);
  const [prepare, sign] = workflow.split("      - name: Sign and verify");
  assert.match(prepare, /--expected-revision "\$SOURCE_SHA"[\s\S]*--with-meowcore --with-pallas/);
  assert.match(prepare, /prepare_windows_desktop/);
  assert.doesNotMatch(prepare, /secrets\./);
  assert.match(sign, /secrets\.UPDATER_PRIVATE_KEY/);
  assert.match(sign, /secrets\.SSL_COM_CREDENTIAL_ID/);
  assert.match(sign, /git rev-parse HEAD[\s\S]*SOURCE_SHA[\s\S]*windows_desktop_preflight\s+build_windows_desktop/);
  assert.match(sign, /always\(\) && steps\.freeze\.outputs\.owned == 'true'/);
  assert.match(sign, /cleanup-release-sources\.js/);
  const packaging = read("scripts/ci/desktop-package.sh");
  assert.doesNotMatch(packaging, /gh release|git.*push|publish-desktop|aws |curl /);
  assert.match(packaging, /verify_windows_installer -Prepare[\s\S]*verify-windows-installer\.ps1/);
  const verifier = read("scripts/ci/verify-windows-installer.ps1");
  assert.match(verifier, /Get-AuthenticodeSignature[\s\S]*TimeStamperCertificate/);
  assert.match(verifier, /Get-FileHash -LiteralPath \$archive -Algorithm SHA256[\s\S]*'[a-f0-9]{64}'/);
  assert.match(verifier, /Assert-TimestampedSignature \$installers\[0\][\s\S]*-tNsis[\s\S]*Get-ChildItem -LiteralPath \$payload[\s\S]*Assert-TimestampedSignature \$apps\[0\]/);
  assert.match(verifier, /-tNsis .*uninstall\.exe[\s\S]*Get-Item -LiteralPath \(Join-Path \$payload 'uninstall\.exe'\)[\s\S]*Assert-TimestampedSignature \$uninstaller/);
});

test("optional platform checks are manual/read-only, pinned and cancellation-cleaned", () => {
  const workflow = read(".github/workflows/platform-check.yaml");
  assert.match(workflow, /^  workflow_dispatch:/m);
  assert.doesNotMatch(workflow, /^  (push|create|pull_request|schedule):/m);
  assert.match(workflow, /^  contents: read$/m);
  assert.doesNotMatch(workflow, /secrets\.|: write|^\s+env:/m);
  assert.match(workflow, /release-linux-amd64/);
  assert.match(workflow, /release-linux-arm64/);
  assert.match(workflow, /if \[\[ "\$RUNNER_OS" == Windows \]\]; then[\s\S]*PATH="\/c\/Windows\/System32:\$PATH"[\s\S]*tar --version[\s\S]*platform-check\.js/);
  assert.match(workflow, /worktree add --detach "\$work" "\$GITHUB_SHA"/);
  assert.match(workflow, /--event "\$GITHUB_EVENT_PATH"/);
  assert.match(workflow, /always\(\) && steps\.products\.outputs\.source-root != ''/);
  assert.match(workflow, /cleanup-release-sources\.js/);
  assert.doesNotMatch(workflow, /run-tagged|gh release|git.*push/);
});

test("only macOS and Linux Native FFmpeg downloads receive the private release credential", () => {
  const workflow = read(".github/workflows/run-tagged.yaml");
  const phases = workflow.split(/^      - name: /m).slice(1);
  const download = phases.find((step) => step.startsWith("Download pinned Native FFmpeg inputs\n"));
  const build = phases.find((step) => step.startsWith("Run tagged orchestrator\n"));
  assert.ok(download && build);
  assert.match(download, /if: inputs\.channel == 'native' && \(runner\.os == 'macOS' \|\| runner\.os == 'Linux'\)/);
  assert.ok(download.includes(PRIVATE_RELEASE_AUTH));
  assert.match(download, /native-ffmpeg-inputs\.js download/);
  assert.doesNotMatch(phases.filter((step) => step !== download).join("\n"), /GPR_TOKEN/);
  assert.ok(build.includes("GH_TOKEN: ${{ (inputs.channel == 'desktop' || inputs.channel == 'native') && secrets.GITHUB_TOKEN || '' }}"));
  assert.match(build, /native:darwin-arm64\|native:darwin-x64\|native:linux-arm64\|native:linux-x64/);
  assert.match(build, /args\+=\(--prepared-native\)/);
  const script = read("scripts/ci/native-release.sh");
  assert.match(script, /package-linux-runtime\.sh[^]*?release prod "\$native_download_cache"/);
  assert.doesNotMatch(workflow, /INTERNAL_RELEASES_READ_TOKEN/);
  assert.match(read("README.md"), /\*\*Contents: read\*\* on `mhome-ai\/internal-releases`/);
});

test("Matter builds receive no publisher key or GitHub write credential", () => {
  const text = read(".github/workflows/run-tagged-matter.yaml");
  const build = text.split("      - name: Build and verify firmware archives")[1].split("      - name:")[0];
  assert.doesNotMatch(build, /secrets\.|GH_TOKEN|PRIVATE_KEY|TEST_PUBLIC_KEY/);
  const signing = text.split("      - name: Sign the embedded production Node declarations")[1].split("      - name:")[0];
  assert.match(signing, /secrets\.PLUGIN_CATALOG_PRIVATE_KEY_B64/);
  assert.doesNotMatch(signing, /GH_TOKEN/);
  assert.match(text, /release-context\.json/);
  assert.match(read("scripts/ci/esp-release.js"), /assertSnapshot\(ctx\.orchestratorDirectory/);
});

test("workflows never clone and never use GitHub-hosted compile jobs", () => {
  for (const file of workflowFiles()) {
    const text = read(file);
    assert.doesNotMatch(text, /git clone/, file);
    assert.doesNotMatch(text, /actions\/checkout/, file);
    assert.doesNotMatch(text, /ubuntu-latest/, file);
    assert.doesNotMatch(text, /ubuntu-22\.04/, file);
    // Git source access still uses runner SSH. Only the asset download
    // step can use the cross-repository credential.
    let sourceAuthText=text;
    if(file.endsWith("/run-tagged.yaml"))sourceAuthText=text.replace(PRIVATE_RELEASE_AUTH, "");
    if(/\/run-tagged-(matter|plugin)\.yaml$/.test(file)) {
      const expected=file.endsWith("/run-tagged-matter.yaml")?"Resolve exact sources and verify target readiness":"Verify frozen platform readiness";
      const steps=text.split(/^      - name: /m).slice(1),gate=steps.find(s=>s.startsWith(expected+"\n"));
      assert.ok(gate,expected);
      assert.match(gate,/SOURCE_READ_TOKEN: \$\{\{ secrets\.GPR_TOKEN \}\}/);
      assert.doesNotMatch(gate,/PRIVATE_KEY|APPLE_CSC|PUBLISH_ROLE/);
      sourceAuthText=text.replace(gate,"");
    }
    assert.doesNotMatch(sourceAuthText, /GPR_TOKEN/, file);
    assert.doesNotMatch(text, /actions\/upload-artifact/, file);
    assert.doesNotMatch(text, /actions\/download-artifact/, file);
    if (!file.endsWith("/run-developer-kit.yaml")) assert.doesNotMatch(text, /^\s+needs:/m, file);
    assert.doesNotMatch(text, /plugin-build-ephemeral|builder_labels|PLUGIN_SOURCE_READ_TOKEN/, file);
  }
});

test("native GitHub releases never steal Desktop Latest", () => {
  const script = read("scripts/ci/native-release.sh");
  assert.match(script, /gh release create/);
  assert.match(script, /--latest=false/);
  assert.match(script, /gh release edit/);
  assert.match(script, /--draft=false --latest=false/);
});

test("native draft retries skip GitHub upload when the asset digest matches", () => {
  const script = read("scripts/ci/native-release.sh");
  const lib = read("scripts/ci/lib.sh");
  assert.match(script, /upload_github_release_asset_if_changed/);
  assert.match(lib, /github-release-asset-match\.js/);
  assert.match(lib, /Skipping GitHub upload/);
});

test("each product workflow is one job that calls run-tagged.yaml", () => {
  const files = productWorkflows();
  assert.ok(files.length >= 8, `expected split product workflows, got ${files.join(", ")}`);
  for (const file of files) {
    const text = read(file);
    assert.match(text, /uses: \.\/\.github\/workflows\/run-tagged(?:-plugin|-matter)?\.yaml/, file);
    if (!/\/(matter-esp32c5|plugin-esp)\.yaml$/.test(file)) assert.match(text, /^\s+packages: write$/m, file);
    assert.doesNotMatch(text, /^\s+if:/m, file);
    assert.doesNotMatch(text, /^\s+environment:/m, file);
    assert.doesNotMatch(text, /worktree add --detach/, file);
    assert.doesNotMatch(text, /scripts\/ci\/run\.sh/, file);
  }
});

test("run-tagged has one job and does not use GitHub Environments", () => {
  const text = read(".github/workflows/run-tagged.yaml");
  assert.doesNotMatch(text, /github_environment/);
  assert.doesNotMatch(text, /^\s+environment:/m);
  assert.doesNotMatch(text, /run_open:/);
  assert.doesNotMatch(text, /^    if:/m);
  for (const file of productWorkflows()) {
    const caller = read(file);
    assert.doesNotMatch(caller, /github_environment/, file);
    assert.doesNotMatch(caller, /^\s+environment:/m, file);
  }
});

test("Linux native images use a disposable builder with local image loading", () => {
  const text = read(".github/workflows/run-tagged.yaml");
  assert.match(text, /if: runner\.os == 'Linux' && inputs\.channel == 'native'/);
  assert.match(text, /docker\/setup-buildx-action@v3/);
  assert.match(text, /driver-opts: default-load=true/);
  assert.match(text, /keep-state: false/);
  assert.match(text, /cleanup: true/);
  assert.match(text, /BUILDX_BUILDER:.*steps\.desktop-buildx\.outputs\.name \|\| steps\.buildx\.outputs\.name/);
});

test("product docker catalogs and appliance tags are gone", () => {
  assert.equal(fs.existsSync(path.join(ROOT, "scripts/ci/docker-release.sh")), false);
  assert.equal(fs.existsSync(path.join(ROOT, "scripts/ci/plugin-docker-release.sh")), false);
  for (const file of [
    ".github/workflows/docker-linux-arm64.yaml",
    ".github/workflows/docker-linux-amd64.yaml",
    ".github/workflows/plugin-docker-linux-arm64.yaml",
    ".github/workflows/plugin-docker-linux-amd64.yaml",
  ]) {
    assert.equal(fs.existsSync(path.join(ROOT, file)), false, file);
  }
  assert.doesNotMatch(read("scripts/ci/run.sh"), /plugin-docker|\bdocker\b/);
  assert.doesNotMatch(read(".github/workflows/run-tagged.yaml"), /channel == 'docker'/);
});

test("mac native ARM and Intel share the Mac Mini runner", () => {
  for (const file of [
    ".github/workflows/native-macos-arm64.yaml",
    ".github/workflows/native-macos-x64.yaml",
  ]) {
    const text = read(file);
    assert.match(text, /group: native-runtime-stable-macos/, file);
    assert.match(text, /release-macos-primary/, file);
  }
  assert.match(read(".github/workflows/native-macos-arm64.yaml"), /nmr\[0-9\]\*/);
  assert.match(read(".github/workflows/native-macos-x64.yaml"), /nmx\[0-9\]\*/);
  assert.equal(
    fs.existsSync(path.join(ROOT, ".github/workflows/native-macos.yaml")),
    false
  );
});

test("release scripts do not take a filesystem machine lock", () => {
  assert.equal(fs.existsSync(path.join(ROOT, "scripts/ci/machine-lock.sh")), false);
  assert.doesNotMatch(read("scripts/ci/native-release.sh"), /machine-lock|macos-primary|LOCK_NAME/);
  assert.doesNotMatch(read("scripts/ci/desktop-release.sh"), /machine-lock|macos-primary|LOCK_NAME/);
});

test("Linux release workflows use resource-scoped concurrency groups with queue: max", () => {
  const expected = [
    {
      file: ".github/workflows/native-linux-arm64.yaml",
      labels: '["self-hosted","Linux","ARM64","release-linux-arm64"]',
      group: "native-linux-release",
      workSuffix: "linux-arm64",
    },
    {
      file: ".github/workflows/native-linux-amd64.yaml",
      labels: '["self-hosted","Linux","AMD64","release-linux-amd64"]',
      group: "native-linux-release",
      workSuffix: "linux-x64",
    },
    {
      file: ".github/workflows/desktop-linux-arm64.yaml",
      labels: '["self-hosted","Linux","ARM64","release-linux-arm64"]',
      group: "desktop-linux-arm64",
      workSuffix: "linux-arm64",
    },
    {
      file: ".github/workflows/desktop-linux-x64.yaml",
      labels: '["self-hosted","Linux","AMD64","release-linux-amd64"]',
      group: "desktop-linux-amd64",
      workSuffix: "linux-x64",
    },
    {
      file: ".github/workflows/plugin-linux-arm64.yaml",
      labels: '["self-hosted","Linux","ARM64","release-linux-arm64"]',
      group: "plugin-linux-arm64",
      workSuffix: "linux-arm64",
    },
    {
      file: ".github/workflows/plugin-linux-amd64.yaml",
      labels: '["self-hosted","Linux","AMD64","release-linux-amd64"]',
      group: "plugin-linux-amd64",
      workSuffix: "linux-x64",
    },
    {
      file: ".github/workflows/deploy-native-install-script.yaml",
      labels: '["self-hosted","Linux","ARM64","release-linux-arm64"]',
      group: "deploy-native-install-script",
      workSuffix: "unix",
    },
    {
      file: ".github/workflows/deploy-meow-compose.yaml",
      labels: '["self-hosted","Linux","ARM64","release-linux-arm64"]',
      group: "deploy-meow-compose",
      workSuffix: "compose",
    },
  ];
  for (const item of expected) {
    const text = read(item.file);
    assert.ok(text.includes(`runner_labels: '${item.labels}'`), item.file);
    assert.match(
      text,
      new RegExp(`concurrency:\\s+group: ${item.group}\\s+cancel-in-progress: false\\s+queue: max`),
      item.file
    );
    assert.match(text, new RegExp(`work_suffix: ${item.workSuffix}\\b`), item.file);
  }
});

test("Windows release workflows align runner labels with Windows Native verification and scope signing secrets by OS", () => {
  for (const file of [
    ".github/workflows/native-windows.yaml",
    ".github/workflows/desktop-windows.yaml",
    ".github/workflows/deploy-windows-install-script.yaml",
  ]) {
    const text = read(file);
    assert.ok(
      text.includes(`runner_labels: '["self-hosted","Windows","X64","win11","rust"]'`),
      file
    );
    assert.match(text, /cancel-in-progress: false\s+queue: max/, file);
  }
  const tagged = read(".github/workflows/run-tagged.yaml");
  assert.match(
    tagged,
    /APPLE_CSC_LINK: \$\{\{ \(\(inputs\.channel == 'native' && \(inputs\.work_suffix == 'darwin-arm64' \|\| inputs\.work_suffix == 'darwin-x64'\)\)/
  );
  assert.match(
    tagged,
    /SSL_COM_USERNAME: \$\{\{ \(inputs\.channel == 'native' \|\| inputs\.channel == 'desktop' \|\| inputs\.channel == 'install-windows'\) && inputs\.work_suffix == 'windows' && secrets\.SSL_COM_USERNAME/
  );
});

test("Linux runner compose wrappers auto-detect Linux socket GID and allow pre-token builds", () => {
  for (const arch of ["arm64", "amd64"]) {
    const script = read(`runners/linux-${arch}/compose.sh`);
    assert.match(script, /uname -s.*= Linux/);
    assert.match(script, /stat -c '%g' \/var\/run\/docker\.sock/);
    assert.match(script, /build\|config/);
  }
});

test("Linux desktops and native builders align on Debian 12 / glibc 2.36 while keeping Desktop libssl-dev isolated", () => {
  for (const [arch, label, prefix, group] of [
    ["arm64", "ARM64", "alr", "desktop-linux-arm64"],
    ["x64", "AMD64", "alx", "desktop-linux-amd64"],
  ]) {
    const workflow = read(`.github/workflows/desktop-linux-${arch}.yaml`);
    assert.ok(workflow.includes(`${prefix}[0-9]*`));
    assert.ok(workflow.includes(`"Linux","${label}"`));
    assert.match(workflow, new RegExp(`group: ${group}`));
    assert.match(workflow, /channel: desktop/);
  }
  assert.match(read("runners/desktop-linux/Dockerfile"), /1\.95\.0-bookworm@sha256:/);
  assert.equal(fs.existsSync(path.join(ROOT, "runners/debian11.sources")), false);
  for (const arch of ["arm64", "amd64"]) {
    const dockerfile = read(`runners/linux-${arch}/Dockerfile`);
    const activeLines = dockerfile
      .split(/\r?\n/)
      .filter((line) => !line.trimStart().startsWith("#"))
      .join("\n");
    assert.match(activeLines, /FROM debian:12@sha256:/);
    assert.match(activeLines, /CARGO_TARGET_DIR=\/home\/runner\/\.cache\/cargo-target\/debian12\b/);
    assert.doesNotMatch(activeLines, /debian11\.sources|libssl-dev|libsqlite3-dev/);
    const entrypoint = read(`runners/linux-${arch}/entrypoint.sh`);
    assert.match(entrypoint, /CARGO_TARGET_DIR=\/home\/runner\/\.cache\/cargo-target\/debian12\b/);
  }
  const verifier = read("runners/verify-linux-builder.sh");
  assert.match(verifier, /VERSION_ID" = 12\b/);
  assert.match(verifier, /glibc 2\.36/);
  assert.match(verifier, /! dpkg -s libssl-dev/);
  assert.match(verifier, /! dpkg -s libsqlite3-dev/);
  const cleanup = read("runners/cleanup-job-target.py");
  assert.match(cleanup, /'debian11',\s*'debian12'/);
  assert.match(read("scripts/ci/desktop-release.sh"), /--require-linux-only --linux-arch/);
});

test("compose project publishes onto the shared install bucket", () => {
  const script = read("scripts/ci/deploy-compose.sh");
  assert.match(script, /docker\/stable\/meow-compose\.yml/);
  assert.match(script, /NATIVE_INSTALL_PUBLISH_ROLE_ARN/);
  assert.match(read("scripts/ci/run.sh"), /compose\)/);
  assert.doesNotMatch(read("scripts/ci/run.sh"), /\bdocker\b/);
  assert.match(read(".github/workflows/deploy-meow-compose.yaml"), /channel: compose/);
  assert.match(
    read(".github/workflows/run-tagged.yaml"),
    /inputs\.channel == 'install' \|\| inputs\.channel == 'compose'/
  );
});

test("linux native release publishes the Host image after the package", () => {
  const script = read("scripts/ci/publish-image.sh");
  const native = read("scripts/ci/native-release.sh");
  const yaml = read(".github/workflows/run-tagged.yaml");
  assert.match(native, /publish-image\.sh/);
  assert.match(
    native,
    /No component version advanced; catalog unchanged\.[\s\S]*?\n  publish_linux_image\n  exit 0/
  );
  assert.match(native, /npm ci --no-audit --no-fund/);
  assert.match(
    native,
    /require_cmd codesign security cc\n    npm ci --no-audit --no-fund\n    bash scripts\/release\/native\/quality-gate\.sh/
  );
  assert.match(native, /require\('\.\/package\.json'\)\.version/);
  assert.match(native, /--version "\$app_version"/);
  assert.doesNotMatch(read("scripts/ci/run.sh"), /\bdocker\b/);
  assert.doesNotMatch(read("scripts/ci/run.sh"), /image\)/);
  assert.match(script, /docker login/);
  assert.match(script, /mhomeai\/meow-host/);
  assert.doesNotMatch(script, /mhomeai\/meow:/);
  assert.match(script, /package\.json/);
  assert.match(script, /host-linux-x64\.tar\.gz/);
  assert.doesNotMatch(script, /host-linux-amd64/);
  assert.match(script, /docker push/);
  assert.match(script, /docker manifest push/);
  assert.doesNotMatch(script, /ghcr\.io/);
  assert.doesNotMatch(script, /meowcore-rust/);
  assert.match(yaml, /inputs\.channel == 'native' && \(inputs\.work_suffix == 'linux-arm64' \|\| inputs\.work_suffix == 'linux-x64'\) && secrets\.DOCKERHUB_USERNAME/);
  assert.match(yaml, /secrets\.DOCKERHUB_TOKEN/);
  assert.doesNotMatch(yaml, /ghcr\.io/);
  assert.doesNotMatch(yaml, /image_version/);
  assert.equal(fs.existsSync(path.join(ROOT, ".github/workflows/publish-meow-image-arm64.yaml")), false);
  assert.equal(fs.existsSync(path.join(ROOT, ".github/workflows/publish-meow-image-amd64.yaml")), false);
  assert.match(read("scripts/ci/deploy-compose.sh"), /mhomeai\/meow-host:latest/);
});

test("installer dispatches use independent queues, role inputs and main-pinned Windows signing", () => {
  for (const [file, name, channel, suffix] of [
    ["deploy-native-install-script", "Deploy Unix Install Script", "install", "unix"],
    ["deploy-windows-install-script", "Deploy Windows Install Script", "install-windows", "windows"],
  ]) {
    const text = read(`.github/workflows/${file}.yaml`);
    assert.ok(text.startsWith(`name: ${name}\n`));
    assert.ok(text.includes(`group: ${file}\n`));
    assert.ok(text.includes(`channel: ${channel}\n`));
    assert.ok(text.includes(`work_suffix: ${suffix}\n`));
    assert.ok(text.includes("orchestrator_ref: ${{ github.sha }}"));
    assert.match(text, /^  workflow_dispatch:/m);
    assert.doesNotMatch(text, /^  (push|pull_request|schedule):/m);
  }
  const tagged = read(".github/workflows/run-tagged.yaml");
  assert.match(tagged, /install-windows && .*GITHUB_REF.*!= refs\/heads\/main/);
  assert.match(tagged, /WINDOWS_INSTALL_PUBLISH_ROLE_ARN: .*inputs\.channel == 'install-windows' && vars\.WINDOWS_INSTALL_PUBLISH_ROLE_ARN/);
  assert.match(tagged, /NATIVE_INSTALL_PUBLISH_ROLE_ARN: .*'install' \|\| inputs\.channel == 'compose'\) && vars\.NATIVE_INSTALL_PUBLISH_ROLE_ARN/);
  assert.match(tagged, /RUNTIME_PUBLISH_ROLE_ARN: .*inputs\.channel == 'native' && vars\.RUNTIME_PUBLISH_ROLE_ARN/);
  for (const key of ["USERNAME", "PASSWORD", "CREDENTIAL_ID", "TOTP_SECRET"]) {
    assert.ok(tagged.includes(`'install-windows') && inputs.work_suffix == 'windows' && secrets.SSL_COM_${key}`));
  }
});

test("native catalog fetch retries transport errors; dispatch uses current orchestrator", () => {
  const script = read("scripts/ci/native-release.sh");
  assert.match(script, /--retry 8/);
  assert.match(script, /--retry-all-errors/);
  for (const file of [
    ".github/workflows/native-linux-arm64.yaml",
    ".github/workflows/native-linux-amd64.yaml",
    ".github/workflows/native-macos-arm64.yaml",
    ".github/workflows/native-macos-x64.yaml",
    ".github/workflows/native-windows.yaml",
  ]) {
    const text = read(file);
    assert.match(
      text,
      /orchestrator_ref: \$\{\{ github\.event_name == 'workflow_dispatch' && github\.sha \|\| '' \}\}/,
      file
    );
  }
});

test("tagged orchestrator is taken from ~/.mhome/releases", () => {
  const text = read(".github/workflows/run-tagged.yaml");
  assert.match(text, /\$HOME\/\.mhome/);
  assert.match(text, /worktree add --detach/);
  assert.match(text, /scripts\/ci\/run\.sh/);
  assert.match(text, /export WORK_ID=/);
  assert.match(text, /WORK_SUFFIX/);
  assert.match(text, /inputs\.channel == 'native'/);
  assert.doesNotMatch(text, /inputs\.channel == 'docker'/);
  assert.match(text, /vars\.RUNTIME_PUBLISH_ROLE_ARN/);
  assert.doesNotMatch(text, /vars\.DOCKER_DISTRIBUTION_PUBLISH_ROLE_ARN/);
  assert.match(text, /vars\.NATIVE_INSTALL_PUBLISH_ROLE_ARN/);
  assert.match(text, /vars\.APPLE_TEAM_ID/);
});

test("install.mhome.ai URL and bucket are pinned; role ARNs come from org vars", () => {
  const lib = read("scripts/ci/lib.sh");
  assert.match(lib, /https:\/\/install\.mhome\.ai/);
  assert.match(lib, /mhome-install-distribution/);
  assert.doesNotMatch(lib, /arn:aws:iam::/);
  assert.doesNotMatch(lib, /APPLE_TEAM_ID=/);
  const yaml = read(".github/workflows/run-tagged.yaml");
  assert.match(yaml, /vars\.RUNTIME_PUBLISH_ROLE_ARN/);
  assert.doesNotMatch(yaml, /vars\.DOCKER_DISTRIBUTION_PUBLISH_ROLE_ARN/);
  assert.match(yaml, /vars\.NATIVE_INSTALL_PUBLISH_ROLE_ARN/);
  assert.match(yaml, /vars\.APPLE_TEAM_ID/);
  assert.doesNotMatch(yaml, /vars\.AWS_REGION/);
  assert.doesNotMatch(yaml, /RUNTIME_CATALOG_BUCKET/);
  assert.doesNotMatch(yaml, /DOCKER_DISTRIBUTION_BUCKET/);
});

test("linux runner entrypoints clone ~/.mhome sources at start", () => {
  const script = read("runners/ensure-mhome-sources.sh");
  assert.match(script, /git clone/);
  const inventory = require("node:child_process").execFileSync("bash",
    [path.join(ROOT, "runners/ensure-mhome-sources.sh"), "--list"], {encoding:"utf8"}).trim().split("\n");
  assert.deepEqual(inventory, ["baycat", "pallas-cat", "integration", "meowcore-rust", "releases", "internal-releases", "agent", "tiger", "foundation", "script"]);
  assert.doesNotMatch(script, /MHOME_ROOT/);
  for (const file of [
    "runners/linux-arm64/entrypoint.sh",
    "runners/linux-amd64/entrypoint.sh",
  ]) {
    assert.match(read(file), /ensure-mhome-sources\.sh/, file);
  }
  for (const file of [
    "runners/linux-arm64/Dockerfile",
    "runners/linux-amd64/Dockerfile",
  ]) {
    assert.match(read(file), /ensure-mhome-sources\.sh/, file);
  }
  for (const file of [
    "runners/linux-arm64/compose.yaml",
    "runners/linux-amd64/compose.yaml",
  ]) {
    assert.match(read(file), /context: \.\./, file);
  }
});

test("run.sh refuses a tag that does not match this runner", () => {
  const text = read("scripts/ci/run.sh");
  assert.match(text, /PRODUCT_CHANNEL" = "\$CHANNEL"/);
  assert.match(text, /PRODUCT_PLATFORM" = "\$WORK_SUFFIX"/);
});

test("CI bash never expands a possibly-empty array under set -u", () => {
  assert.match(
    read("scripts/ci/native-release.sh"),
    /\$\{previous_args\[@\]\+"\$\{previous_args\[@\]\}"\}/
  );
  assert.match(read("scripts/ci/lib.sh"), /\$\{extra\[@\]\+"\$\{extra\[@\]\}"\}/);
});


test("desktop Windows release audits scripts before building", () => {
  const script = read("scripts/ci/desktop-release.sh");
  assert.match(script, /aw\)\s+windows_desktop_preflight\s+start_heartbeat[\s\S]*?audit-mac-release-scripts\.sh\s+prepare_windows_desktop\s+build_windows_desktop\s+bash scripts\/release\/publish-desktop-release-gh/);
  const packaging = read("scripts/ci/desktop-package.sh");
  assert.match(packaging, /prepare_windows_desktop\(\)[\s\S]*windows-release\.test\.js[\s\S]*desktop-update-manifest\.test\.js[\s\S]*ci-install-release-deps\.sh/);
  assert.match(packaging, /build_windows_desktop\(\)[\s\S]*tauri:build:signed\s+\)\s+verify_windows_installer[\s\S]*verify_desktop_package/);
});

test("platform tags resolve a t snapshot and do not run component tests while publishing", () => {
  assert.equal(require("./resolve-product-tag").resolveProductTag("nmr20261001-01").sourceTag, "t20261001-01");
  assert.doesNotMatch(read("scripts/ci/native-release.sh"), /test:component/);
  assert.doesNotMatch(read("scripts/ci/plugin-release.sh"), /test:component/);
  assert.match(read("scripts/ci/plugin-build.sh"), /--tag "\$PRODUCT_SOURCE_TAG"/);
});

test("Plugin builds and publishes on the existing runner with local artifact verification", () => {
  const workflow = read(".github/workflows/run-tagged-plugin.yaml");
  const [build, publish] = workflow.split("      - name: Verify, sign and publish frozen artifacts");
  assert.match(build, /runs-on:.*inputs\.runner_labels/);
  const buildOnly=build.split("      - name: Verify frozen platform readiness")[0];
  assert.doesNotMatch(buildOnly, /secrets\.|PRIVATE_KEY|APPLE_CSC/);
  assert.doesNotMatch(workflow,/GITHUB_ENV|export WORK_ID/);
  assert.match(build, /plugin-build\.sh/);
  assert.match(publish, /PLUGIN_CATALOG_PRIVATE_KEY_B64/);
  assert.match(publish, /if: always\(\)/);
  assert.doesNotMatch(read("scripts/ci/plugin-build.sh"), /trap cleanup_worktree/);
  assert.match(read("scripts/ci/plugin-build.sh"), /quality-gate\.sh/);
  assert.match(read("scripts/ci/plugin-build.sh"), /--download-cache "\$MHOME\/cache\/native-downloads"/);
  assert.match(read("scripts/ci/plugin-release.sh"), /verify-plugin-handoff\.js/);
  assert.match(read("scripts/ci/plugin-release.sh"), /--phase publish/);
});

test("Developer Kit promotes one index only after every platform exercises the public installer", () => {
  const entry = read(".github/workflows/developer-kit.yaml");
  assert.match(entry, /uses: \.\/\.github\/workflows\/run-developer-kit\.yaml/);
  const workflow = read(".github/workflows/run-developer-kit.yaml");
  assert.match(workflow, /workflow_call:/);
  assert.match(workflow, /needs: \[prepare, accept\]/);
  const platforms = Object.keys(JSON.parse(read('scripts/ci/developer-kit-runtime.json')).platforms);
  assert.deepEqual(platforms, ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64']);
  assert.deepEqual([...workflow.matchAll(/- platform: (\S+)/g)].map(match => match[1]), platforms);
  assert.match(workflow, /developer-kit-job\.cjs/);
  assert.match(entry, /contents: write/);
  assert.match(workflow, /GH_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}/);
  assert.match(entry, /options: \[ui, extension, wave\]/);
  assert.doesNotMatch(workflow, /CARD_DEVKIT_SOURCE_READ_TOKEN/);
  const source = read("scripts/ci/developer-kit.cjs");
  assert.doesNotMatch(source, /gh.*run|validate_release_tag\.yml/);
  assert.match(source, /gpgv/);
  assert.doesNotMatch(workflow, /NODE_RELEASE_KEYRING|CARD_DEVKIT_PUBLISH_ROLE_ARN/);
  assert.match(workflow, /vars\.RUNTIME_PUBLISH_ROLE_ARN/);
  assert.doesNotMatch(workflow, /"Windows"|platform: win-x64\b/);
});

test("Plugin SDK publication is independent from Kit signing and consumes frozen tested sources", () => {
  const workflow=read(".github/workflows/developer-sdk.yaml");
  assert.match(workflow,/workflow_dispatch:/);
  assert.match(workflow,/contents: write/);
  assert.match(workflow,/"\$GITHUB_REF" != refs\/heads\/main/);
  const step = name => workflow.split(`      - name: ${name}`)[1].split("      - name:")[0];
  assert.doesNotMatch(step("Build and test fixed sources"),/secrets\.|CARGO_REGISTRY_TOKEN|GH_TOKEN/);
  assert.match(step("Publish or verify exact registry packages"),/secrets\.CARGO_REGISTRY_TOKEN/);
  assert.doesNotMatch(step("Publish or verify exact registry packages"),/GH_TOKEN/);
  assert.match(step("Archive frozen source plan"),/GH_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}/);
  assert.match(step("Publish the verified registry receipt"),/GH_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}/);
  assert.match(workflow,/developer-sdk-job\.cjs.*build/);
  assert.doesNotMatch(workflow,/id-token:|RUNTIME_PUBLISH_ROLE_ARN|assume_aws_role/);
  const archive=workflow.indexOf(' archive-plan '),upload=workflow.indexOf(' publish '),receipt=workflow.indexOf(' archive-publication ');
  assert(archive>workflow.indexOf(' build ') && archive<upload);
  assert(receipt>upload);
  assert.match(workflow,/if: always\(\)/);
  assert.doesNotMatch(read(".github/workflows/developer-kit.yaml"),/CARGO_REGISTRY_TOKEN/);
});


test("Developer publication inputs are read as event data without shell interpolation", () => {
  for (const name of ["run-developer-kit.yaml", "developer-sdk.yaml"]) {
    const workflow=read(`.github/workflows/${name}`);
    assert.doesNotMatch(workflow,/\$\{\{ toJSON\(inputs\) \}\}/);
    assert.match(workflow,/GITHUB_EVENT_PATH/);
  }
});

test("ESP Plugin and C5-only Matter tags keep separate channels through the shared worker", () => {
  const plugin = read(".github/workflows/plugin-esp.yaml");
  const matter = read(".github/workflows/matter-esp32c5.yaml");
  const worker = read(".github/workflows/run-tagged-matter.yaml");
  for (const entry of [plugin, matter]) {
    assert.match(entry, /uses: \.\/\.github\/workflows\/run-tagged-matter\.yaml/);
  }
  assert.match(plugin, /"pe\[0-9\]\*"/);
  assert.match(plugin, /channel: plugin-firmware/);
  assert.match(matter, /"mec5\[0-9\]\*"/);
  assert.doesNotMatch(matter, /plugin-firmware/);
  assert.match(worker, /default: matter/);
  for (const phase of ["prepare", "sign", "build", "publish"]) {
    assert.ok(worker.includes(`esp-release.js" ${phase} --context`));
  }
});
