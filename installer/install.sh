#!/bin/sh
# Installs __NAME__ on Mac or Linux, or updates it. No sudo and no Node.js needed.
#
#   curl -fsSL __SOURCE__/install.sh | sh
#
# Everything goes into ~/.local/share/__COMMAND__:
#   node/   a private copy of Node.js from nodejs.org
#   app/    __NAME__ itself, and its packages from npm
#   bin/    the "__COMMAND__" command (one line in your shell's settings adds it to PATH)
# On Linux it also adds __NAME__ to the app menu. To remove it all: __COMMAND__ uninstall
#
# This file is a template. installer/build.mjs fills in the names, the version and the checksums.

set -eu

say() { printf '%s\n' "$*"; }
step() { say "  $*"; }
stop() {
  say "" >&2
  say "The __NAME__ setup stopped: $*" >&2
  exit 1
}

download() { # address, file
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 3 --connect-timeout 30 -o "$2" "$1"
  elif command -v wget >/dev/null 2>&1; then
    wget -q -t 3 -T 30 -O "$2" "$1"
  else
    stop "it needs curl or wget. Install one of them and run the command again."
  fi || stop "couldn't download $1. Check your internet connection and run the command again."
}

check() { # file, SHA-256, address
  if command -v sha256sum >/dev/null 2>&1; then sum=$(sha256sum <"$1"); else sum=$(shasum -a 256 <"$1"); fi
  [ "${sum%% *}" = "$2" ] || stop "the download from $3 is damaged. Run the command again."
}

unpack() { # file, folder
  mkdir -p "$2"
  tar -xzf "$1" -C "$2" || stop "couldn't unpack $1. Check that the disk isn't full."
}

# Process numbers of the copy that runs from this folder, and no other Node.js program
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

close_app() {
  [ -n "$(running)" ] || return 0
  step "Closing __NAME__"
  if command -v curl >/dev/null 2>&1; then
    curl -fsS -m 5 -o /dev/null -X POST -H 'Content-Type: application/json' -d '{}' \
      "http://127.0.0.1:${STAYEMBER_PORT:-3220}/api/shutdown" 2>/dev/null || true
  fi
  tries=0
  while [ -n "$(running)" ] && [ "$tries" -lt 5 ]; do sleep 1; tries=$((tries + 1)); done
  for pid in $(running); do kill "$pid" 2>/dev/null || true; done
}

add_to_path() {
  line="export PATH=\"\$PATH:$bin\" # Added by __NAME__"
  case ${SHELL:-} in
    */zsh) rc=${ZDOTDIR:-$HOME}/.zshrc ;;
    */bash)
      rc=$HOME/.bashrc
      if [ "$os" = darwin ]; then # Terminal on a Mac reads only the first of these
        rc=$HOME/.bash_profile
        for f in "$HOME/.bash_profile" "$HOME/.bash_login" "$HOME/.profile"; do
          if [ -f "$f" ]; then rc=$f; break; fi
        done
      fi ;;
    */fish)
      rc=${XDG_CONFIG_HOME:-$HOME/.config}/fish/conf.d/__COMMAND__.fish
      line="set -gx PATH \$PATH \"$bin\" # Added by __NAME__" ;;
    *) rc=$HOME/.profile ;;
  esac
  if [ -f "$rc" ] && grep -qF "$line" "$rc"; then return 0; fi
  mkdir -p "$(dirname "$rc")"
  if [ -s "$rc" ] && [ -n "$(tail -c 1 "$rc")" ]; then printf '\n' >>"$rc"; fi
  printf '%s\n' "$line" >>"$rc" || step "Couldn't change $rc. Add $bin to your PATH yourself."
}

add_to_menu() {
  [ "$os" = linux ] || return 0
  menu=${XDG_DATA_HOME:-$HOME/.local/share}/applications
  mkdir -p "$menu"
  cat >"$menu/__COMMAND__.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=__NAME__
Exec="$bin/__COMMAND__" app
Icon=$root/app/public/favicon.svg
Terminal=false
Categories=Utility;
EOF
}

main() {
  source=${STAYEMBER_SOURCE:-__SOURCE__}
  source=${source%/}
  version=__VERSION__
  node_version=__NODE_VERSION__
  [ -n "${HOME:-}" ] || stop "your home folder isn't set (HOME)."
  root=${STAYEMBER_INSTALL_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/__COMMAND__}
  bin=$root/bin
  work=$root/setup
  log=$root/install.log

  if [ "$(id -u)" = 0 ] && [ -n "${SUDO_USER:-}" ]; then
    stop "run it without sudo. It installs only for you and needs no admin rights."
  fi
  case $(uname -s) in
    Darwin) os=darwin ;;
    Linux) os=linux ;;
    *) stop "this installer is for Mac and Linux." ;;
  esac
  case $(uname -m) in
    arm64 | aarch64) arch=arm64 ;;
    x86_64 | amd64) arch=x64 ;;
    *) stop "it needs a 64-bit Intel, AMD or ARM processor." ;;
  esac
  # A terminal running under Rosetta says Intel on an Apple silicon Mac
  if [ "$os" = darwin ] && [ "$(sysctl -n hw.optional.arm64 2>/dev/null || true)" = 1 ]; then arch=arm64; fi
  if [ "$os" = linux ] && ! getconf GNU_LIBC_VERSION >/dev/null 2>&1; then
    stop "this Linux doesn't use glibc (Alpine, for example), and the Node.js download needs it. Run __NAME__ from the source code instead."
  fi
  case $os-$arch in
    darwin-arm64) node_sha=__NODE_DARWIN_ARM64__ ;;
    darwin-x64) node_sha=__NODE_DARWIN_X64__ ;;
    linux-arm64) node_sha=__NODE_LINUX_ARM64__ ;;
    linux-x64) node_sha=__NODE_LINUX_X64__ ;;
  esac

  say ""
  if [ -f "$root/app/package.json" ]; then say "Updating __NAME__"; else say "Installing __NAME__"; fi
  rm -rf "${root:?}/setup"
  mkdir -p "$work" "$bin"
  trap 'rm -rf "${root:?}/setup"' EXIT
  trap 'exit 130' INT TERM HUP

  # 1. Node.js, only when it's missing or a different version is needed
  node_dir=$root/node
  if [ "$("$node_dir/bin/node" --version 2>/dev/null || true)" != "v$node_version" ]; then
    step "Downloading Node.js (about 55 MB)"
    folder=node-v$node_version-$os-$arch
    url=https://nodejs.org/dist/v$node_version/$folder.tar.gz
    download "$url" "$work/node.tar.gz"
    check "$work/node.tar.gz" "$node_sha" "$url"
    unpack "$work/node.tar.gz" "$work/node"
    node_dir=$work/node/$folder
    "$node_dir/bin/node" --version >/dev/null 2>"$log" || stop "Node.js $node_version doesn't run on this system, which is probably too old. Details: $log"
    # "npm install -g" from this copy (used to add Claude Code) goes to ~/.local, so it isn't
    # lost when this copy of Node.js is replaced.
    printf 'prefix=${HOME}/.local\n' >"$node_dir/lib/node_modules/npm/npmrc"
  fi

  # 2. The app and its packages, prepared next to the old version so a failed update changes nothing
  step "Downloading __NAME__ $version"
  download "$source/__FILE__" "$work/app.tar.gz"
  check "$work/app.tar.gz" __SHA256__ "$source/__FILE__"
  unpack "$work/app.tar.gz" "$work/app"
  step "Downloading the packages it uses (can take a few minutes)"
  # No package scripts: none are needed, and ffmpeg is fetched on the first audio or video file.
  (cd "$work/app" && PATH="$node_dir/bin:$PATH" npm ci --omit=dev --ignore-scripts --no-audit --no-fund --no-update-notifier) >"$log" 2>&1 </dev/null ||
    stop "couldn't download the packages. Check your internet connection and run the command again. Details: $log"
  printf '%s\n' "$source" >"$work/app/installer/source.txt"

  # 3. The command. Written under another name first, because an update may be running from it.
  cat >"$work/command" <<'EOF'
#!/bin/sh
self=$0
while [ -L "$self" ]; do
  to=$(readlink "$self")
  case $to in /*) self=$to ;; *) self=$(dirname "$self")/$to ;; esac
done
root=$(cd "$(dirname "$self")/.." && pwd) || exit 1
case ${1:-} in
  update | uninstall) exec sh "$root/app/installer/$1.sh" ;;
esac
PATH="$PATH:$root/node/bin:$HOME/.local/bin"
export PATH
exec "$root/node/bin/node" "$root/app/bin/__BIN__" "$@"
EOF
  chmod 755 "$work/command"

  # 4. Stop the copy that is running from this folder, if any, then swap in the new one
  close_app
  if [ "$node_dir" != "$root/node" ]; then
    if [ -d "$root/node" ]; then mv "$root/node" "$work/old-node"; fi
    mv "$node_dir" "$root/node"
  fi
  if [ -d "$root/app" ]; then mv "$root/app" "$work/old-app"; fi
  if ! mv "$work/app" "$root/app"; then
    if [ -d "$work/old-app" ]; then mv "$work/old-app" "$root/app"; fi
    stop "couldn't write to $root."
  fi
  mv -f "$work/command" "$bin/__COMMAND__"

  new_window=
  case ":$PATH:" in *":$bin:"*) ;; *) new_window=1 ;; esac
  if [ -z "${STAYEMBER_NO_SYSTEM_CHANGES:-}" ]; then
    if [ -n "$new_window" ]; then add_to_path; fi
    add_to_menu
  fi

  say ""
  say "__NAME__ $version is ready"
  if [ -n "$new_window" ]; then say "  Open a new terminal window first, so it knows the command"; fi
  say "  Open the app: __COMMAND__ app"
  say "  Use it in the terminal: __COMMAND__"
  say "  Update or remove it: __COMMAND__ update, __COMMAND__ uninstall"
  say ""
  "$bin/__COMMAND__" app </dev/null || step "__NAME__ didn't open by itself. Type this to see why: __COMMAND__ serve"
}

# Called on the last line, so a download that was cut off does nothing
main
