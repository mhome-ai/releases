# Linux amd64 self-hosted runner

Docker template for a long-lived GitHub Actions runner that builds Baycat
Linux amd64 natives (`linux-x64` / `x86_64-unknown-linux-gnu`). The image
is Debian 11 so the glibc baseline is 2.31. Build objects use `cargo-target/debian11`
during a job and are removed at job end. See the shared
[compiled artifact lifecycle](../README.md#compiled-artifact-lifecycle) for hooks,
failure behavior and preserved data.

The ARM sibling is `../linux-arm64/`. Both containers can stay up at once;
they use different compose projects, labels, and named volumes.

Native x86_64 Linux hosts (such as WSL2 Ubuntu with native Linux `docker-ce`)
run this container directly without emulation. `compose.sh` auto-detects
`/var/run/docker.sock`'s GID on Linux hosts.

When hosted on Apple Silicon instead, this is amd64 **userspace** via Docker
Desktop Rosetta, not a real amd64 kernel and not QEMU. Enable **Use Rosetta
for x86_64/amd64 emulation on Apple Silicon**. Do not use this compose file
without Rosetta on ARM hosts.

With Colima, enable Rosetta on the `vz` VM instead. Confirm there are no active
Docker jobs or containers before restarting that VM:

```bash
colima stop
colima start --vm-type vz --vz-rosetta
```

QEMU can finish package installation but still crash build tools (including
the Go runtime in `gh`). The image build's CLI smoke test catches that failure;
do not bypass it to produce a release builder.

This recipe registers an organization runner at `https://github.com/mhome-ai`
named `meow-linux-amd64-runner` with labels `Linux,AMD64,release-linux-amd64`.
Those values are fixed in `entrypoint.sh`. GitHub still names the runner
archive and Node tarball `linux-x64`; that is their filename, not our
platform id.

## Setup

Copy `.env.example` to `.env` in this directory (gitignored) and set
`RUNNER_TOKEN`.

Get the token from the **org** runner page (needs org admin):
https://github.com/organizations/mhome-ai/settings/actions/runners/new

Choose Linux / amd64, then copy `--token`. GitHub's runner form may still
label the architecture x64; that is their archive name, not ours. When asked
which repositories can use the runner, pick **All repositories**. Tokens expire
in about an hour and are only needed the first time the Docker volume has no
`.runner` file.

Build the image first (no `.env` required for `build`), then seed a GitHub SSH
read key for `baycat`, `pallas-cat`, `integration`, `meowcore-rust`, `releases`,
`internal-releases`, `agent`, `tiger`, `foundation`, and `script` into the
`runner-ssh` volume (`id_ed25519`) before the first `up`:

```bash
./compose.sh build
../seed-runner-ssh.sh meow-linux-amd64-runner_runner-ssh ~/.ssh/id_ed25519_mhome_runner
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
cd runners/linux-amd64
cp .env.example .env   # first time only; set RUNNER_TOKEN
./compose.sh up -d --build
./compose.sh logs -f
./compose.sh stop
./compose.sh start
```

Native Linux amd64 runtime builds use this machine via
`mhome-ai/releases` `.github/workflows/native-linux-amd64.yaml`:

```yaml
runs-on: [self-hosted, Linux, AMD64, release-linux-amd64]
```

Tag `nlxX.Y.Z` on `mhome-ai/releases` builds and promotes only this
architecture. `linux-arm64` uses `nlr` and `release-linux-arm64`. Linux native
ARM64 and AMD64 share the `native-linux-release` concurrency group so
`mhomeai/meow-host` multi-arch manifest promotion remains serialized, while
Linux desktop, plugin, install, and compose jobs use independent per-target
queues with `queue: max`.
