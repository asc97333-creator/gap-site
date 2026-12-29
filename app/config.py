"""Runtime settings. Public market data only; no API keys."""
import os

PORT = int(os.environ.get("PORT", "8080"))
BIND = os.environ.get("BIND", "0.0.0.0")
REFRESH_SEC = float(os.environ.get("REFRESH_SEC", "45"))
MIN_VOL_USD = float(os.environ.get("MIN_VOL_USD", "200000"))
SUSPECT_GAP_PCT = float(os.environ.get("SUSPECT_GAP_PCT", "20"))
# Reuse the previous good payload when a venue blips, then drop it.
STALE_REUSE_SEC = float(os.environ.get("STALE_REUSE_SEC", "180"))
# Domestic last-trade older than this is not a live spot price.
DOMESTIC_MAX_AGE_SEC = float(os.environ.get("DOMESTIC_MAX_AGE_SEC", str(6 * 3600)))
USER_AGENT = "perp-gap-monitor/1.0 (public market data)"
# In-memory and on-disk points per coin. At a 45s refresh, 160 points is about 2 hours.
HISTORY_POINTS = int(os.environ.get("HISTORY_POINTS", "160"))
# The chart file is written this often, and once more on a normal stop.
HISTORY_SAVE_SEC = float(os.environ.get("HISTORY_SAVE_SEC", "300"))
# No finished collect for this long means the collector is stuck; /api/health then answers 503.
HEALTH_MAX_AGE_SEC = float(os.environ.get("HEALTH_MAX_AGE_SEC", str(max(300.0, REFRESH_SEC * 4))))
