#!/usr/bin/env bash
set -euo pipefail

scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
export TMPDIR="$scratch"

# Follow the runner, merge command and Git. Anonymous local IPC is used for child stdio.
trace() {
  strace -f -e trace=socket,listen -o "$scratch/syscalls" "$@"
}
check_offline() {
  awk '/socket\(AF_/ && !/socket\(AF_(UNIX|LOCAL),/ { print; found = 1 }
       /listen\(/ { print; found = 1 }
       END { exit found ? 1 : 0 }' "$scratch/syscalls"
}

# Prove the tracer sees an Internet socket in a child, without binding or contacting a peer.
trace sh -c 'python3 -c "import socket; socket.socket().close()"'
if check_offline; then
  echo 'Socket detection control failed' >&2
  exit 1
fi
trace node --test packages/bench/test/mechanics.test.ts
check_offline
