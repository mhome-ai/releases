# Linux native builders

Docker recipes for the GitHub Actions runners that pack Baycat Linux natives
into this public `mhome-ai/releases` bucket.

| Directory | Name | Labels | Host |
|---|---|---|---|
| `linux-arm64/` | `meow-linux-arm64-runner` | `Linux,ARM64,release-linux-arm64` | Native ARM64 Docker (Apple Silicon or ARM Linux) |
| `linux-amd64/` | `meow-linux-amd64-runner` | `Linux,AMD64,release-linux-amd64` | Native x86_64 Linux Docker Engine (e.g. `wsl255` native `docker-ce`, preferred), or Apple Silicon Rosetta userspace (never QEMU) |

Both can run on separate native hosts (recommended: `linux-arm64` on Apple Silicon and `linux-amd64` on native x86_64 Linux/WSL2 `docker-ce`), or stay up together on the same Apple Silicon Docker host. They use different compose projects, labels, and named volumes. Each container mounts the host Docker socket (`compose.sh` auto-detects `/var/run/docker.sock`'s GID on Linux hosts and leaves macOS Docker Desktop's default `0` untouched) and a persistent `~/.ssh` volume for GitHub SSH keys.

## Debian 11 compatibility

Both builder images use Debian 11 / glibc 2.31 because OEM devices still need
that baseline. This is the build environment inside Docker; the Mac host's OS
does not determine the Linux binary's glibc requirement. Product dependencies
and packaged third-party binaries still need their own compatibility checks.

The Debian base is pinned by its multiarchitecture digest. Both recipes use
the shared `debian11.sources`, frozen to the 2026-09-03 snapshot. After
Bullseye LTS ended, the live security index referenced removed `.deb` files,
causing image provisioning to fail before product compilation
([Debian bug 1147093](https://bugs.debian.org/1147093)). Using this snapshot
keeps the original compiler and libc baseline with retrievable packages.

Only the historical Release file's freshness check is disabled. APT still
verifies Debian archive signatures and package hashes; HTTP is used to
bootstrap `ca-certificates`. The snapshot does not receive new security fixes.
Updating the builder is an explicit change to the pinned source and image,
followed by builds for both architectures; it does not require updating OEM
devices to a newer Debian release.

Every image build runs `verify-linux-builder.sh` as the runner user. It checks
Debian 11 / glibc 2.31, compiles and executes C/C++ samples, and loads the
release CLIs and native build dependencies. To repeat it without registering
an Actions runner or attaching credentials:

```bash
docker run --rm --platform linux/arm64 --entrypoint verify-linux-builder.sh meow-linux-arm64-runner:local
docker run --rm --platform linux/amd64 --entrypoint verify-linux-builder.sh meow-linux-amd64-runner:local
```

An edited Dockerfile does not update an existing runner. Rebuild and replace
each idle container with its existing compose project and named volumes;
registration, source checkouts and downloaded dependencies remain in those volumes.

Plugin build inputs use `~/.mhome/cache/native-downloads`, passed explicitly with
`--download-cache`. The source-owned downloader verifies SHA-256 before storing
or restoring each archive. This cache survives disposable worktrees and is
separate from the 16 GiB compiler cache.
Do not use `down -v`. Cargo objects live under `cargo-target/debian11` only for
the duration of one job.

Both images include SHA-256 pinned FFmpeg/FFprobe
`n9.0.2-39-g7adfbe40dc` GPL static binaries from BtbN's
`autobuild-2026-10-31-12-59` release. Upstream retains month-end builds for two
years; daily builds expire after 14 days. Refresh this explicit pin before its
retention ends. `LICENSE` and the input receipt are installed under
`/usr/local/share/doc/ffmpeg`. These are internal builder dependencies; external
redistribution needs the complete corresponding source and third-party notices.
Debian 11's FFmpeg is too old for the `-fps_mode` fixture contract. The image smoke
test encodes H264, HEVC Main10 and Opus, probes Main10 and decodes it as the
unprivileged runner.
Product packaging still selects and verifies its own bundled media tools.

The build CLI is Node 22.23.5, meeting the shared Script SDK/builder's Node 22
minimum; this does not select the Node runtime inside product packages. The
image smoke test executes JavaScript as well as checking the CLI loads. Archive
SHA-256 values are pinned from Node's signed release checksums; update them with
`NODE_VERSION` in all three Dockerfiles. Startup
installs and verifies `rustfmt` and `clippy` on the existing stable Rust toolchain
before the listener accepts work, including for already initialized Rust volumes.

## Compiled artifact lifecycle

Both runner images install job-started and job-completed hooks. The completed
hook empties the runner's dedicated `cargo-target` volume after all workflow
steps and action post-steps, including packaging, signing, upload and verification.
The started hook removes leftovers from an interrupted previous job. All profiles,
architectures and historical baseline directories are removed without a size threshold.
Builds within one job can reuse output; later jobs start with a fresh target.
Registry library compilations additionally use pinned sccache 0.19.0 in a separate
`compiler-cache` volume, limited to 16 GiB per runner (32 GiB across both runners).
Workspace, path and Git packages compile directly, including their source-path
dependent fixtures. No source-path normalization, remote cache, shared workspace
target or new environment variable is introduced. Cargo's fixed configuration
selects the wrapper; an existing unknown Cargo configuration is preserved and
requires review instead of being overwritten. Compiler-cache configuration lives
in `~/.config/sccache/config` in the image.

Before and after jobs, compiler-cache hooks verify the actual container image ID
through the existing Docker socket. The cache is reset when that ID changes or
its measured disk usage exceeds 16 GiB; otherwise registry objects are retained.
Rust compiler versions, inputs and flags also participate in sccache's own keys.
The hooks stop the idle cache daemon before inspecting or clearing its dedicated
volume. Source, mount, symlink, active-build and open-file guards remain enforced;
unowned nonempty caches fail closed. Post-job errors warn; pre-job errors block.
The old Cargo-target hooks still run and keep their original lifecycle.

The 16 GiB budget is fixed, rather than derived from free space inside Docker:
Docker Desktop's guest free-space report can exceed the physical Mac's capacity.
Watch physical host free space during large releases. Changing this policy requires
rebuilding the images and replacing idle runner containers, preserving all named
volumes and registration. Never replace a busy runner or use `down -v`.
Before rolling back to an older image without the wrapper, remove only the
byte-for-byte matching runner-owned `~/.cargo/config.toml` while the runner is
idle; preserve any different configuration for review. Compiler-cache contents
can remain in their separate volume until a compatible image validates them.

Cleanup preserves the volume mount, source repositories, Cargo downloads, Rust
toolchains, model downloads, SSH keys and runner registration. It rejects symlinks
at the volume root, nested mounts, Git sources, active build processes and open
target files. Manual maintenance also requires the runner listener to be stopped.
Cleanup has a five-minute timeout. Post-job failures emit warnings without changing
a completed publication; pre-job failures block a new build until cleanup succeeds.
The hooks do not touch the separate Harness device builder or run global Docker prune.

Linux native image publishing uses a job-owned Buildx builder with automatic
post-step removal, including its build state. Images are loaded locally for the
existing push/verification steps. Other image workflows must also use job-owned
builders; downloaded base/toolchain images and published runtime images have a
separate lifecycle. Do not export local Cargo target directories between jobs.

Test cleanup only in disposable fixtures:

```sh
python3 -B runners/test_cleanup_job_target.py
python3 -B runners/test_compiler_cache.py
```

Put a read key for `baycat`, `pallas-cat`, `integration`, `meowcore-rust`, `releases`,
`internal-releases`, `agent`, `tiger`, `foundation`, and `script` at
`id_ed25519` in that volume **after** building the runner image and **before** the first `up`:

```bash
./compose.sh build
../seed-runner-ssh.sh meow-linux-amd64-runner_runner-ssh ~/.ssh/id_ed25519_mhome_runner
```

The entrypoint clones those repositories into the persistent `~/.mhome` volume if
they are missing. Image build does not clone: the key is not in the build.
Workflows never clone; they only `git fetch` tags into worktrees.
The Linux jobs in Build FFmpeg also use the persistent `internal-releases`
checkout. Existing containers can provision just that missing checkout with
their existing read key. Run the clone inside each runner container as its
configured runner user.

```sh
docker exec meow-linux-arm64-runner sh -c 'git clone git@github.com:mhome-ai/internal-releases.git "$HOME/.mhome/internal-releases"'
docker exec meow-linux-amd64-runner sh -c 'git clone git@github.com:mhome-ai/internal-releases.git "$HOME/.mhome/internal-releases"'
```

This is only source. `docker compose` identity is the `name:` in each
`compose.yaml`. Already-running containers and their volumes stay put when
these files change. Rebuild with `./compose.sh up -d --build` after recipe
edits. On a new machine, clone this repo and start a new pair of containers
there; do not share `.env` or volumes across machines.

`.env` is gitignored and only contains `RUNNER_TOKEN`. Org URL, runner name,
and labels are hardcoded. The token is only needed the first time a Docker
volume has no `.runner` file. These names are org-wide; a second host of the
same arch would replace the existing runner of that name.

## ESP and platform feature checks

Integration's attempt workflow checks BLE Relay on both native architectures for
macOS/Linux and on ESP32-C5. Use preprovisioned Node 22 and Rust targets on the
existing runners; jobs do not update shared rustup volumes. The primary ARM Mac
also needs Rosetta 2 for x86_64 tests, Homebrew LLVM 23 at
`/opt/homebrew/opt/llvm`, ESP-IDF 5.5.6 at `~/esp/esp-idf-v5.5.6`, its installed C5
Python/toolchain environment, minisign, and npm registry access. Provision these
while idle; source delivery does not install or change runner services.

`GPR_TOKEN` requires **Actions: read** on private `mhome-ai/integration` for exact
runs/jobs/logs readiness checks, in addition to existing private release asset
**Contents: read** permissions. It is used only by read-only preparation/readiness
steps. Signing/building does not receive this token. Missing runner tools or token
permissions fail closed and remain deployment prerequisites, not a test pass.
