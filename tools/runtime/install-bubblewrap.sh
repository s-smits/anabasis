#!/bin/sh
set -eu
version=0.13.1
digest=0e85c8702248b8dd64144f594147553650cdd0e4c951690345faace79c217c4d
sudo apt-get install -y build-essential curl libcap-dev meson ninja-build pkg-config xz-utils
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$work"
archive="bubblewrap-$version.tar.xz"
curl -fsSL "https://github.com/containers/bubblewrap/releases/download/v$version/$archive" -o "$archive"
printf '%s  %s\n' "$digest" "$archive" | sha256sum -c -
tar -xf "$archive"
meson setup build "bubblewrap-$version" --buildtype=release -Dman=disabled -Dbash_completion=disabled -Dzsh_completion=disabled -Dtests=false
meson compile -C build
build/bwrap --help | grep -q -- --overlay-src
next=$(sudo mktemp /usr/local/bin/.bwrap.XXXXXXXX)
sudo install -m 0755 build/bwrap "$next"
sudo mv -Tf "$next" /usr/local/bin/bwrap
bwrap --version
