#!/usr/bin/env sh
cd "$(dirname "$0")/releases/v08-dynamic-modeling-905" || exit 1
exec python3 server.py "$@"
