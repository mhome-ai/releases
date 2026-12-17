#!/usr/bin/env bash
set -euo pipefail
# Never pass signing credentials to Git, the renderer or the AWS CLI.
export -n SSL_COM_USERNAME SSL_COM_PASSWORD SSL_COM_CREDENTIAL_ID SSL_COM_TOTP_SECRET
HERE="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=lib.sh
source "$HERE/lib.sh"

case "${RELEASE_CHANNEL:?}:${WORK_SUFFIX:?}:${RUNNER_OS:?}" in
  install:unix:Linux)
    name=meow.sh
    type="text/x-shellscript; charset=utf-8"
    role="${NATIVE_INSTALL_PUBLISH_ROLE_ARN:?Missing Unix installer role}"
    ;;
  install-windows:windows:Windows)
    [ "${GITHUB_REF:?}" = refs/heads/main ] || fail "Deploy the Windows installer from Releases main"
    name=meow.ps1
    type="text/plain; charset=utf-8"
    role="${WINDOWS_INSTALL_PUBLISH_ROLE_ARN:?Missing Windows installer role}"
    ;;
  *) fail "Installer channel, target and runner must match" ;;
esac
version="${RELEASE_TAG:?}"
if [[ "$version" =~ ^t[0-9]{8}-[0-9]{2}$ ]]; then
  PRODUCT_VERSION="${version#t}"
else
  read_product_tag "$version"
  case "$name:$PRODUCT_CHANNEL:$PRODUCT_PLATFORM" in
    meow.ps1:native:windows|meow.sh:native:darwin-*|meow.sh:native:linux-*) ;;
    *) fail "Use a verified Baycat snapshot or a Native tag for this installer" ;;
  esac
fi
require_mhome_clone baycat
require_cmd git node aws cmp

cleanup() {
  cd "$HOME" && cleanup_worktree || echo "::warning::release worktree cleanup failed for $WORK_ROOT"
}
trap cleanup EXIT

prepare_product_sources
[[ "$BAYCAT_REVISION" =~ ^[0-9a-f]{40}$ ]] || fail "Missing exact Baycat revision"
cd "$BAYCAT_DIR"
out="$WORK_ROOT/install-scripts"
mkdir "$out"
file="$out/$name"
if [[ "$name" == meow.ps1 ]]; then
  prepare_windows_shell
  signer=scripts/release/windows/sign-installer.ps1
  [ -f "$signer" ] || fail "Baycat snapshot lacks signed installer support"
  node scripts/release/native/render-install-meow-windows.js "$file"
else
  node scripts/release/native/render-install-meow.js --template scripts/release/install-meow.sh --output "$file"
  bash -n "$file"
fi
[ -s "$file" ] || fail "Empty installer"

bucket="$NATIVE_INSTALL_SCRIPT_BUCKET"
key="install/versioned/$BAYCAT_REVISION/$name"
stable="install/stable/$name"
assume_aws_role "$role"
# List only the exact prefix granted by IAM. A read error is not a missing file.
existing="$(aws s3api list-objects-v2 --bucket "$bucket" --prefix "$key" --max-keys 1 \
  --no-paginate --query 'Contents[0].Key' --output text)"
existing="${existing%$'\r'}"
case "$existing" in
  "$key")
    # A retry must reuse the timestamped signature, including after a failed promotion.
    aws s3 cp "s3://$bucket/$key" "$out/existing-$name" --only-show-errors
    if [[ "$name" == meow.ps1 ]]; then
      pwsh -NoProfile -NonInteractive -File "$signer" -Path "$file" -VerifySigned "$out/existing-$name"
    else
      cmp -s "$file" "$out/existing-$name" || fail "Immutable installer differs at $key"
    fi
    file="$out/existing-$name"
    ;;
  None)
    if [[ "$name" == meow.ps1 ]]; then
      (
        unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN
        export SSL_COM_USERNAME SSL_COM_PASSWORD SSL_COM_CREDENTIAL_ID SSL_COM_TOTP_SECRET
        pwsh -NoProfile -NonInteractive -File "$signer" -Path "$file"
      )
    fi
    aws s3api put-object --bucket "$bucket" --key "$key" --body "$file" --if-none-match '*' \
      --content-type "$type" --cache-control "public,max-age=31536000,immutable" >/dev/null
    aws s3 cp "s3://$bucket/$key" "$out/versioned-$name" --only-show-errors
    cmp -s "$file" "$out/versioned-$name" || fail "Versioned installer readback differs"
    ;;
  *) fail "Unexpected installer lookup for $key" ;;
esac
aws s3 cp "$file" "s3://$bucket/$stable" --content-type "$type" --cache-control "no-cache,max-age=0"
aws s3 cp "s3://$bucket/$stable" "$out/stable-$name" --only-show-errors
cmp -s "$file" "$out/stable-$name" || fail "Stable installer readback differs"
echo "Published $stable from $BAYCAT_REVISION SHA256=$(file_sha256 "$file")"
