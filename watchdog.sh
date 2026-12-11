#!/usr/bin/env bash
# Keeps gap-site server (127.0.0.1:8080) and a Pinggy free SSH tunnel (port 443, no account) alive.
# Cloudflare quick tunnel doesn't work here: outbound TCP/UDP 7844 is blocked. Pinggy free tunnels expire after 60 min -> URL changes on each restart.
cd /workspace/gap_site
while true; do
  if ! curl -sf -m 5 http://127.0.0.1:8080/api/health >/dev/null; then
    pkill -f "python -m app.server" 2>/dev/null; sleep 1
    echo "$(date '+%F %T') restarting server" >> watchdog.log
    BIND=127.0.0.1 PORT=8080 nohup ./run.sh >> server.log 2>&1 &
    sleep 8
  fi
  if ! pgrep -f "R0:127.0.0.1:8080 a.pinggy.io" >/dev/null; then
    echo "$(date '+%F %T') restarting tunnel" >> watchdog.log
    : > tunnel.log
    nohup ssh -p 443 -o StrictHostKeyChecking=accept-new -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -o ExitOnForwardFailure=yes -R0:127.0.0.1:8080 a.pinggy.io > tunnel.log 2>&1 < /dev/null &
    sleep 12
    grep -o 'https://[a-z0-9-]*\.free\.pinggy\.net' tunnel.log | tail -1 > tunnel_url.txt
    grep -o 'https://[a-z0-9-]*\.run\.pinggy-free\.link' tunnel.log | tail -1 > tunnel_url_alt.txt
    echo "$(date '+%F %T') tunnel url $(cat tunnel_url.txt) | $(cat tunnel_url_alt.txt)" >> watchdog.log
  fi
  sleep 15
done
