#!/usr/bin/env bash
# Keeps gap-site server (127.0.0.1:8080) and a Pinggy free SSH tunnel (port 443, no account) alive.
# Cloudflare quick tunnel doesn't work here: outbound TCP/UDP 7844 is blocked. Pinggy free tunnels expire after 60 min -> URL changes on each restart.
cd /workspace/gap_site

# PIDs of this folder's server only. Other bots on this machine are never matched.
server_pids() {
  local p
  for p in $(pgrep -f 'python[0-9.]* -m app\.server'); do
    [[ "$(readlink "/proc/$p/cwd")" == "$(pwd -P)" ]] && echo "$p"
  done
}

stop_server() {
  local pids i
  pids=$(server_pids)
  [[ -z "$pids" ]] && return
  kill $pids 2>/dev/null
  for i in 1 2 3 4 5 6 7 8 9 10; do
    [[ -z "$(server_pids)" ]] && return
    sleep 1
  done
  kill -9 $(server_pids) 2>/dev/null
}

while true; do
  # /api/health answers 503 when no collect has finished for 5 minutes, so a stuck collector is restarted too.
  code=$(curl -s -o /dev/null -w '%{http_code}' -m 5 http://127.0.0.1:8080/api/health)
  if [[ "$code" != 200 ]]; then
    echo "$(date '+%F %T') restarting server (health $code)" >> watchdog.log
    stop_server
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
