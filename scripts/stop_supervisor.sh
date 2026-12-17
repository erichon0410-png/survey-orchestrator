#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")/.."
exec node scripts/stop_fleet.mjs --supervisor-only
