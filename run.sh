#!/usr/bin/env bash
# Start the live gap monitor. No API keys. Opens on http://127.0.0.1:8080
set -euo pipefail
cd "$(dirname "$0")"
if [[ ! -x .venv/bin/python ]]; then
  rm -rf .venv
  python3 -m venv .venv
fi
# shellcheck disable=SC1091
source .venv/bin/activate
python -m pip install -q -r requirements.txt
exec python -m app.server
