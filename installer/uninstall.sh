#!/bin/sh
# Removes what install.sh added. Chats and accounts are kept, and it says where they are.
set -eu

running() {
  if [ -d /proc/self ]; then
    for p in /proc/[0-9]*; do
      if [ "$p/exe" -ef "$root/node/bin/node" ]; then printf '%s\n' "${p#/proc/}"; fi
    done
  else # Mac. With another language setting, ps would garble accented letters
    LC_ALL=en_US.UTF-8 ps -axww -o pid= -o command= | NODE_BIN="$root/node/bin/node" awk '
      { pid = $1; sub(/^ *[0-9]+ +/, ""); if (index($0, ENVIRON["NODE_BIN"] " ") == 1) print pid }'
  fi
}

forget() { # settings file: takes out the one line the installer added
  [ -f "$1" ] && grep -qF "$root/bin" "$1" || return 0
  kept=$(mktemp)
  BIN="$root/bin" awk -v mark="# Added by __NAME__" '!(index($0, ENVIRON["BIN"]) && index($0, mark))' "$1" >"$kept"
  cat "$kept" >"$1" # keeps the file's permissions, and links to it
  rm -f "$kept"
}

main() {
  here=$(cd "$(dirname "$0")" && pwd)
  root=$(cd "$here/../.." && pwd)
  if [ ! -f "$here/source.txt" ] || [ ! -x "$root/node/bin/node" ]; then
    printf '%s\n' "This copy of __NAME__ wasn't added by the install command, so there is nothing to uninstall"
    exit 1
  fi
  if [ -z "${STAYEMBER_YES:-}" ]; then
    printf '%s' "Remove __NAME__ from this computer? (y/n) "
    read -r answer || answer=n
    case $answer in
      y | Y | yes | Yes | YES) ;;
      *) printf '%s\n' "Kept it"; exit 0 ;;
    esac
  fi
  data=$("$root/node/bin/node" -e 'import(require("url").pathToFileURL(process.argv[1]).href).then((m) => console.log(m.defaultDataDir()))' "$root/app/src/store.js")
  cd "$HOME"

  if [ -n "$(running)" ]; then
    if command -v curl >/dev/null 2>&1; then
      curl -fsS -m 5 -o /dev/null -X POST -H 'Content-Type: application/json' -d '{}' \
        "http://127.0.0.1:${STAYEMBER_PORT:-3220}/api/shutdown" 2>/dev/null || true
    fi
    tries=0
    while [ -n "$(running)" ] && [ "$tries" -lt 5 ]; do sleep 1; tries=$((tries + 1)); done
    for pid in $(running); do kill "$pid" 2>/dev/null || true; done
  fi

  if [ -z "${STAYEMBER_NO_SYSTEM_CHANGES:-}" ]; then
    for f in "${ZDOTDIR:-$HOME}/.zshrc" "$HOME/.bashrc" "$HOME/.bash_profile" "$HOME/.bash_login" "$HOME/.profile"; do forget "$f"; done
    rm -f "${XDG_CONFIG_HOME:-$HOME/.config}/fish/conf.d/__COMMAND__.fish"
    rm -f "${XDG_DATA_HOME:-$HOME/.local/share}/applications/__COMMAND__.desktop"
  fi

  # Only what the installer made, in case something else was put next to it
  for part in app node setup install.log bin; do rm -rf "${root:?}/${part:?}"; done
  rmdir "${root:?}" 2>/dev/null || true

  printf '%s\n' "__NAME__ is removed" "Your chats and accounts are still in $data" "Delete that folder too if you want nothing left"
}

main
exit
