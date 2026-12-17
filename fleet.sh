#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")"
case "${1:-}" in
  start|up)
    docker compose --profile parallel up -d browser-03 browser-04
    for port in 3013 3014; do
      curl -fsS --retry 15 --retry-connrefused --retry-delay 1 --max-time 2 "http://127.0.0.1:$port/wd/status" >/dev/null
    done ;;
  stop|down) exec node scripts/stop_fleet.mjs ;;
  restart) bash ./fleet.sh stop && bash ./fleet.sh start ;;
  status|probe) exec node scripts/fleet_status.mjs ;;
  *) echo "Usage: ./fleet.sh {start|stop|restart|status|probe}" >&2; exit 1 ;;
esac
