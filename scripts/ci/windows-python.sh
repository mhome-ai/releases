# SPDX-License-Identifier: Apache-2.0
# Sourced by Git Bash. A long-lived runner can predate a per-user Python install.
select_windows_python() {
  local current directory
  current="$(command -v python.exe || true)"
  if [[ -z "$current" || "$current" == */WindowsApps/* ]]; then
    directory="$(powershell.exe -NoProfile -NonInteractive -Command '
      foreach ($dir in [Environment]::GetEnvironmentVariable("Path", "User") -split ";") {
        if (!$dir -or $dir -match "\\WindowsApps(\\|$)") { continue }
        if (Test-Path -LiteralPath (Join-Path $dir "python.exe") -PathType Leaf) {
          [Console]::Write($dir)
          break
        }
      }')" || return 1
    if [[ -n "$directory" ]]; then
      directory="$(cygpath -u "$directory")" || return 1
      export PATH="$directory:$PATH"
    else
      echo "::error::Install Python with TLS 1.3 for the Windows runner account" >&2
      return 1
    fi
  fi
  python.exe -I -c 'import ssl,sys; sys.exit(0 if ssl.HAS_TLSv1_3 else "Windows checks require Python with TLS 1.3")'
}
