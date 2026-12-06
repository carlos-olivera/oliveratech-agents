#!/bin/sh
# Container entrypoint. Railway (and most orchestrators) mount volumes owned by root, so a process that
# runs as an unprivileged user cannot write to OT_DATA_DIR. When started as root this script fixes the
# ownership of the data directory and then drops privileges to the `node` user before running the worker;
# when started as a non-root user (for example `docker run --user`) it just runs the command.
set -eu

DATA_DIR="${OT_DATA_DIR:-/data}"

if [ "$(id -u)" = "0" ]; then
  mkdir -p "$DATA_DIR"
  chown node:node "$DATA_DIR"
  exec setpriv --reuid=node --regid=node --init-groups -- "$@"
fi

exec "$@"
