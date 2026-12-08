#!/bin/sh
set -eu
src="$(dirname "$0")/../src/linux"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
wayland-scanner client-header "$src/hyprland-lock-notify-v1.xml" "$tmp/lock.h"
wayland-scanner private-code "$src/hyprland-lock-notify-v1.xml" "$tmp/lock.c"
cc -std=c11 -O2 -Wall -Wextra -Werror -I"$tmp" "$src/hypr-lock.c" "$tmp/lock.c" $(pkg-config --cflags --libs wayland-client) -o "$1"
