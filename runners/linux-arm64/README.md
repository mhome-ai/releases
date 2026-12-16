# Linux ARM64 self-hosted runner

Docker template for a long-lived GitHub Actions runner that builds Baycat
Linux ARM64 natives. The image is Debian 12 so the glibc baseline is 2.36.
Build objects use `cargo-target/debian12` during a job and are removed at job end.
See the shared [compiled artifact lifecycle](../README.md#compiled-artifact-lifecycle)
for hooks, failure behavior and preserved data.

Requires a native ARM64 Docker host (Apple Silicon or ARM Linux). Do not use
this compose file on x64; that path is QEMU and is not a release builder.
The amd64 sibling is `../linux-amd64/`; both compose projects can stay up on
the same Apple Silicon Docker host.

This recipe registers an organization runner at `https://github.com/mhome-ai`
named `meow-linux-arm64-runner` with labels `Linux,ARM64,release-linux-arm64`.
Those values are fixed in `entrypoint.sh`.

## Setup

Copy `.env.example` to `.env` in this directory (gitignored) and set
`RUNNER_TOKEN`.

Get the token from the **org** runner page (needs org admin):
https://github.com/organizations/mhome-ai/settings/actions/runners/new

Choose Linux / ARM64, then copy `--token`. When asked which repositories can
use the runner, pick **All repositories**. Tokens expire in about an hour and
are only needed the first time the Docker volume has no `.runner` file.

Build the image first (no `.env` required for `build`), then seed a GitHub SSH
read key for `baycat`, `pallas-cat`, `integration`, `meowcore-rust`, `releases`,
`internal-releases`, `agent`, `tiger`, `foundation`, and `script` into the
`runner-ssh` volume (`id_ed25519`) before the first `up`:

```bash
./compose.sh build
../seed-runner-ssh.sh meow-linux-arm64-runner_runner-ssh
```

The entrypoint clones those repositories into `~/.mhome` if they are missing.
Workflows do not clone.

Private repos need a GitHub plan that allows org-level self-hosted runners
(typically Team or Enterprise). If registration returns 404 or jobs never
arrive, check that permission.

Rust, the Actions runner payload, Cargo caches, verified download cache, and
job workdirs live in Docker named volumes, not in this directory.
`docker compose down` keeps those volumes; `down -v` wipes them.

Packaging downloads (Ollama, camera models, ffmpeg, ONNX Runtime) use
`/home/runner/.cache/mhome-downloads`. The first Linux native job still
fetches each SHA once; later jobs restore from this volume instead of
Hugging Face or GitHub Releases. Clearing `~/.mhome/work/` does not delete
this cache.

## Commands

```bash
cd runners/linux-arm64
cp .env.example .env   # first time only; set RUNNER_TOKEN
./compose.sh up -d --build
./compose.sh logs -f
./compose.sh stop
./compose.sh start
```

Native Linux ARM64 runtime builds use this machine via
`mhome-ai/releases` `.github/workflows/native-linux-arm64.yaml`:

```yaml
runs-on: [self-hosted, Linux, ARM64, release-linux-arm64]
```

Tag `nlrX.Y.Z` on `mhome-ai/releases` builds and promotes only this
architecture. `linux-x64` uses `nlx` and `release-linux-amd64`. Linux native
ARM64 and AMD64 share the `native-linux-release` concurrency group so
`mhomeai/meow-host` multi-arch manifest promotion remains serialized, while
Linux desktop, plugin, install, and compose jobs use independent per-target
queues with `queue: max`.
