#!/bin/sh
# Runs the newest installer from the place this copy came from. Chats and accounts are kept.
set -eu

main() {
  here=$(cd "$(dirname "$0")" && pwd)
  STAYEMBER_SOURCE=${STAYEMBER_SOURCE:-$(cat "$here/source.txt")}
  STAYEMBER_INSTALL_DIR=$(cd "$here/../.." && pwd)
  export STAYEMBER_SOURCE STAYEMBER_INSTALL_DIR
  file=$(mktemp)
  trap 'rm -f "$file"' EXIT
  cd "$HOME" # not inside the folder that gets replaced
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 3 --connect-timeout 30 -o "$file" "$STAYEMBER_SOURCE/install.sh"
  else
    wget -q -t 3 -T 30 -O "$file" "$STAYEMBER_SOURCE/install.sh"
  fi || {
    printf '%s\n' "Couldn't get the update. Check your internet connection and try again." >&2
    exit 1
  }
  sh "$file"
}

main
exit
