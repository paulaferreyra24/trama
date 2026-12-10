#!/bin/sh
# Runs the server and Caddy side by side. If either stops, the container exits and Render
# starts it again.
set -eu

: "${DATABASE_URL:?set DATABASE_URL to the PostgreSQL connection string}"
# Neon's pooled host goes through PgBouncer, which drops LISTEN/NOTIFY (ADR-0010):
# connect to the direct host instead.
DATABASE_URL=$(printf '%s' "$DATABASE_URL" | sed 's/-pooler\././')
export DATABASE_URL

HOST=127.0.0.1 PORT=4000 TRUST_PROXY=true node apps/server/src/main.ts &
server=$!
caddy run --config /etc/caddy/Caddyfile --adapter caddyfile &
caddy=$!

trap 'kill "$server" "$caddy" 2>/dev/null; exit 0' TERM INT
while kill -0 "$server" 2>/dev/null && kill -0 "$caddy" 2>/dev/null; do
	sleep 2
done
echo "start.sh: a process stopped, exiting" >&2
kill "$server" "$caddy" 2>/dev/null || true
exit 1
