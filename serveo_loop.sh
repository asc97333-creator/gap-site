#!/usr/bin/env bash
# Keeps a Serveo tunnel (port 443) to 127.0.0.1:8080 alive. Anonymous tunnels expire after ~10 min; URL changes on restart.
cd /workspace/gap_site
while true; do
  ssh -p 443 -i tunnel_key -o StrictHostKeyChecking=accept-new -o ServerAliveInterval=20 -o ServerAliveCountMax=3 -o ExitOnForwardFailure=yes -R 80:127.0.0.1:8080 serveo.net > serveo.log 2>&1 < /dev/null &
  sp=$!
  sleep 8
  url=$(grep -o 'https://[a-z0-9.-]*serveousercontent\.com' serveo.log | tail -1)
  [ -n "$url" ] && echo "$url" > serveo_url.txt && echo "$(date '+%F %T') serveo url $url" >> serveo_loop.log
  wait $sp
  echo "$(date '+%F %T') serveo tunnel ended" >> serveo_loop.log
  sleep 3
done
