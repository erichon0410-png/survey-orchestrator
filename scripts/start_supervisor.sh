#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")/.."
exec node scripts/start_supervisor.mjs "$@"
