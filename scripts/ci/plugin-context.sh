#!/usr/bin/env bash
# Source only; invocation assignments below are deliberately not exported.
if [ "$(uname -s)" = Darwin ]; then export LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8; fi
export GIT_TERMINAL_PROMPT=0
[ "$#" = 2 ] && [ "$1" = --context ] || { echo 'Expected --context FILE' >&2; exit 1; }
plugin_invocation_values="$(node "$(dirname "${BASH_SOURCE[0]}")/plugin-context.js" --context "$2")" || exit 1
while IFS= read -r line; do
  case "$line" in
    RELEASE_TAG=*) RELEASE_TAG="${line#*=}" ;; RELEASE_CHANNEL=*) RELEASE_CHANNEL="${line#*=}" ;;
    WORK_SUFFIX=*) WORK_SUFFIX="${line#*=}" ;; INITIALIZE_CATALOG=*) INITIALIZE_CATALOG="${line#*=}" ;;
    MHOME=*) MHOME="${line#*=}" ;; WORK_ID=*) WORK_ID="${line#*=}" ;; WORK_ROOT=*) WORK_ROOT="${line#*=}" ;;
    RELEASES_DIR=*) RELEASES_DIR="${line#*=}" ;; PLUGIN_HANDOFF=*) PLUGIN_HANDOFF="${line#*=}" ;;
    *) echo 'Unexpected Plugin invocation field' >&2; exit 1 ;;
  esac
done <<< "$plugin_invocation_values"
unset plugin_invocation_values line

# System32 provides bsdtar. Git Bash's GNU tar interprets Windows drive
# letters as hostnames. Each Plugin step runs in a fresh shell.
if [[ "$WORK_SUFFIX" = windows-x64 ]]; then
  export PATH="/c/Windows/System32:$PATH"
  source "$(dirname "${BASH_SOURCE[0]}")/windows-python.sh"
  select_windows_python
fi
