#!/usr/bin/env bash
set -euo pipefail

# GitHub Actions sets LANG=C.UTF-8 on every runner. That name is a glibc
# locale. macOS does not ship it, so BSD tar, Apple perl (/usr/bin/shasum),
# and git abort when they try to set LC_CTYPE to C.UTF-8.
if [ "$(uname -s)" = Darwin ]; then
  export LANG=en_US.UTF-8
  export LC_ALL=en_US.UTF-8
fi

CI_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MHOME="${MHOME:-${MHOME_ROOT:-$HOME/.mhome}}"
WORK_ID="${WORK_ID:-${GITHUB_RUN_ID:-local}-${GITHUB_JOB:-shell}-${GITHUB_RUN_ATTEMPT:-1}}"
WORK_ROOT="${WORK_ROOT:-$MHOME/work/$WORK_ID}"
RELEASES_DIR="${RELEASES_DIR:-$WORK_ROOT/releases}"
GITHUB_RELEASE_REPO="${GITHUB_REPOSITORY:-mhome-ai/releases}"

# install.mhome.ai public coordinates. Role ARNs and APPLE_TEAM_ID come from
# org GitHub Variables.
AWS_REGION="${AWS_REGION:-us-east-1}"
INSTALL_DISTRIBUTION_BUCKET="${INSTALL_DISTRIBUTION_BUCKET:-mhome-install-distribution}"
INSTALL_DISTRIBUTION_BASE_URL="${INSTALL_DISTRIBUTION_BASE_URL:-https://install.mhome.ai}"
NATIVE_INSTALL_SCRIPT_BUCKET="${NATIVE_INSTALL_SCRIPT_BUCKET:-$INSTALL_DISTRIBUTION_BUCKET}"
RUNTIME_CATALOG_BUCKET="${RUNTIME_CATALOG_BUCKET:-$INSTALL_DISTRIBUTION_BUCKET}"
export AWS_REGION INSTALL_DISTRIBUTION_BUCKET INSTALL_DISTRIBUTION_BASE_URL \
  NATIVE_INSTALL_SCRIPT_BUCKET RUNTIME_CATALOG_BUCKET

fail() {
  echo "::error::$*" >&2
  exit 1
}

require_cmd() {
  local name
  for name in "$@"; do
    command -v "$name" >/dev/null 2>&1 || fail "runner is missing $name; provision this machine"
  done
}

require_mhome_clone() {
  local name="$1"
  [ -e "$MHOME/$name/.git" ] || fail "runner is missing $MHOME/$name; provision this machine"
}

prepare_windows_shell() {
  local pwsh_dir pwsh_zip
  # Git Bash puts GNU tar ahead of System32; GNU tar treats C:\ as a remote host.
  export PATH="/c/Windows/System32:${PATH}"
  # The release scripts invoke pwsh by name.
  # The job's cleanup removes the portable shell with the source worktrees.
  if ! command -v pwsh >/dev/null 2>&1; then
    pwsh_dir="$WORK_ROOT/powershell"
    pwsh_zip="$WORK_ROOT/PowerShell-7.7.1-win-x64.zip"
    mkdir "$pwsh_dir"
    curl --fail --location --silent --show-error --proto '=https' \
      --retry 2 --connect-timeout 15 --speed-limit 1024 --speed-time 60 \
      --max-time 1800 --output "$pwsh_zip" \
      "https://github.com/PowerShell/PowerShell/releases/download/v7.7.1/${pwsh_zip##*/}"
    [ "$(file_sha256 "$pwsh_zip")" = "8f4c3878c8da9a5a599c23294fd585ab3c4269a4ec140cf18b7904cdca132a48" ] \
      || fail "PowerShell archive SHA-256 mismatch"
    tar.exe -xf "$pwsh_zip" -C "$pwsh_dir"
    export PATH="$pwsh_dir:$PATH"
    require_cmd pwsh
  fi
}

read_product_tag() {
  local tag="$1" line
  unset PRODUCT_CHANNEL PRODUCT_PREFIX PRODUCT_PLATFORM PRODUCT_VERSION PRODUCT_SOURCE_TAG PRODUCT_SOURCE_MODE PRODUCT_RELEASE_TAG
  while IFS= read -r line; do
    case "$line" in
      channel=*) PRODUCT_CHANNEL="${line#channel=}" ;;
      prefix=*) PRODUCT_PREFIX="${line#prefix=}" ;;
      platform=*) PRODUCT_PLATFORM="${line#platform=}" ;;
      version=*) PRODUCT_VERSION="${line#version=}" ;;
      sourceTag=*) PRODUCT_SOURCE_TAG="${line#sourceTag=}" ;;
      sourceMode=*) PRODUCT_SOURCE_MODE="${line#sourceMode=}" ;;
      releaseTag=*) PRODUCT_RELEASE_TAG="${line#releaseTag=}" ;;
    esac
  done < <(node "$CI_ROOT/resolve-product-tag.js" --ref "$tag")
  [ -n "${PRODUCT_VERSION:-}" ] || fail "could not parse product tag $tag"
}

prepare_product_sources() {
  local extra=() out
  while [ $# -gt 0 ]; do
    case "$1" in
      --with-meowcore|--with-pallas) extra+=("$1") ;;
      *) fail "unknown prepare argument: $1" ;;
    esac
    shift
  done
  out="$(mktemp)"
  # ${extra[@]+...} stays silent when extra is empty; "${extra[@]}" is unbound
  # on macOS Bash 3.2 with set -u (install channel has no --with-* flags).
  node "$CI_ROOT/prepare-release-sources.js" \
    --version "$PRODUCT_VERSION" \
    --work-id "$WORK_ID" \
    ${extra[@]+"${extra[@]}"} >"$out"
  while IFS= read -r line; do
    case "$line" in
      baycat_dir=*) BAYCAT_DIR="${line#baycat_dir=}" ;;
      baycat_revision=*) BAYCAT_REVISION="${line#baycat_revision=}" ;;
      meowcore_dir=*) MEOWCORE_DIR="${line#meowcore_dir=}" ;;
      pallas_dir=*) PALLAS_DIR="${line#pallas_dir=}" ;;
      source_root=*) SOURCE_ROOT="${line#source_root=}" ;;
    esac
  done < "$out"
  rm -f "$out"
  [ -n "${BAYCAT_DIR:-}" ] || fail "prepare-release-sources.js did not write baycat_dir"
}

cleanup_worktree() {
  node "$CI_ROOT/cleanup-release-sources.js" "$WORK_ROOT"
}

file_sha256() {
  node -e '
    const fs = require("fs");
    const crypto = require("crypto");
    const hash = crypto.createHash("sha256");
    const input = fs.createReadStream(process.argv[1]);
    input.on("data", (chunk) => hash.update(chunk));
    input.on("error", (err) => {
      console.error(err);
      process.exit(1);
    });
    input.on("end", () => process.stdout.write(hash.digest("hex")));
  ' "$1"
}

# Release creation and its tag lookup can become visible at different times.
# Retry reads only; exit 4 means a confirmed missing release, never a transport
# or permission failure. Keep failed partial stdout out of JSON consumers.
github_release_view() {
  local tag="$1" repo="$2" output error_file error pause
  shift 2
  error_file="$(mktemp)"
  for pause in 0 2 4; do
    [ "$pause" = 0 ] || sleep "$pause"
    if output="$(gh release view "$tag" --repo "$repo" "$@" 2> "$error_file")"; then
      rm -f "$error_file"
      printf '%s\n' "$output"
      return 0
    fi
  done
  error="$(cat "$error_file")"
  rm -f "$error_file"
  printf '%s\n' "$error" >&2
  [ "$error" != 'release not found' ] || return 4
  return 1
}

# Draft retries skip GitHub upload when the uploaded asset digest already
# matches the local file. Public releases never modify assets.
upload_github_release_asset_if_changed() {
  local tag="$1" repo="$2" file="$3"
  local name digest assets decision
  name="$(basename "$file")"
  [ -f "$file" ] || fail "missing release asset $file"
  digest="sha256:$(file_sha256 "$file")"
  assets="$(github_release_view "$tag" "$repo" --json assets)"
  decision="$(printf '%s' "$assets" | node "$CI_ROOT/github-release-asset-match.js" --name "$name" --digest "$digest")"
  if [ "$decision" = "skip" ]; then
    echo "Skipping GitHub upload for $name ($digest matches)"
    return
  fi
  echo "Uploading $name"
  gh release upload "$tag" --repo "$repo" --clobber "$file"
}

assume_aws_role() {
  local role="${1:-}"
  local region="${AWS_REGION:-us-east-1}"
  [ -n "$role" ] || fail "missing AWS role ARN"
  [ -n "${ACTIONS_ID_TOKEN_REQUEST_URL:-}" ] || fail "GitHub OIDC token is not available"
  require_cmd curl aws node
  local token creds
  token="$(curl -fsSL \
    -H "Authorization: bearer ${ACTIONS_ID_TOKEN_REQUEST_TOKEN}" \
    "${ACTIONS_ID_TOKEN_REQUEST_URL}&audience=sts.amazonaws.com" \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{process.stdout.write(JSON.parse(s).value)})')"
  creds="$(aws sts assume-role-with-web-identity \
    --role-arn "$role" \
    --role-session-name "gha-${GITHUB_RUN_ID:-local}-${GITHUB_JOB:-job}" \
    --web-identity-token "$token" \
    --duration-seconds 3600 \
    --query 'Credentials.[AccessKeyId,SecretAccessKey,SessionToken]' \
    --output text)"
  export AWS_ACCESS_KEY_ID
  export AWS_SECRET_ACCESS_KEY
  export AWS_SESSION_TOKEN
  AWS_ACCESS_KEY_ID="$(printf '%s\n' "$creds" | awk '{print $1}')"
  AWS_SECRET_ACCESS_KEY="$(printf '%s\n' "$creds" | awk '{print $2}')"
  AWS_SESSION_TOKEN="$(printf '%s\n' "$creds" | awk '{print $3}')"
  export AWS_DEFAULT_REGION="$region"
}

publish_immutable_s3() {
  local source="$1" bucket="$2" key="$3" content_type="$4"
  local existing error
  existing="$(mktemp)"
  error="$(mktemp)"
  if aws s3api head-object --bucket "$bucket" --key "$key" >/dev/null 2>"$error"; then
    aws s3 cp "s3://${bucket}/${key}" "$existing" --only-show-errors
    cmp -s "$source" "$existing" || fail "Immutable object differs: s3://${bucket}/${key}"
    rm -f "$existing" "$error"
    return
  fi
  grep -Eq '404|Not Found|NoSuchKey' "$error" || { cat "$error" >&2; fail "head-object failed for s3://${bucket}/${key}"; }
  rm -f "$existing" "$error"
  aws s3 cp "$source" "s3://${bucket}/${key}" \
    --content-type "$content_type" \
    --cache-control "public,max-age=31536000,immutable"
}
