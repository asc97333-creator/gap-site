"""Ring buffer of gap, funding, kimchi, and per-venue prices.

The file is rewritten each collect so a restart keeps the recent line charts.
Only ranked coins are stored, and only the highest-volume venues, so the
file stays small.
"""
from __future__ import annotations

import json
import os
from pathlib import Path

MAX_VENUES = 14
KEEP_MS = 8 * 3600 * 1000


def _round(x, sig=6):
    if x is None:
        return None
    try:
        v = float(x)
    except (TypeError, ValueError):
        return None
    if v != v or v in (float("inf"), float("-inf")):
        return None
    return float(f"{v:.{sig}g}")


class HistoryStore:
    def __init__(self, path: Path, cap: int = 160):
        self.path = Path(path)
        self.cap = max(2, int(cap))
        self.series: dict[str, list[dict]] = {}
        self.pairs: dict[str, list[dict]] = {}
        self.last_t = 0
        self.load()

    def load(self):
        try:
            raw = json.loads(self.path.read_text())
        except (OSError, json.JSONDecodeError):
            self.series = {}
            self.last_t = 0
            return
        coins = raw.get("coins") if isinstance(raw, dict) else None
        pairs = raw.get("pairs") if isinstance(raw, dict) else None
        self.series = coins if isinstance(coins, dict) else {}
        self.pairs = pairs if isinstance(pairs, dict) else {}
        self.last_t = int(raw.get("last_t") or 0) if isinstance(raw, dict) else 0

    def previous(self, coin: str):
        rows = self.series.get(coin) or []
        return rows[-1] if rows else None

    def count(self, coin: str) -> int:
        return len(self.series.get(coin) or [])

    def get(self, coin: str) -> list[dict]:
        out = []
        for p in self.series.get(coin) or []:
            out.append({
                "t": p.get("t"),
                "gap": p.get("g"),
                "gap_overseas": p.get("go"),
                "gap_cexdex": p.get("gc"),
                "fund": p.get("f"),
                "fund_cexdex": p.get("fc"),
                "kimchi": p.get("k"),
                "prices": p.get("p") or {},
            })
        return out

    def record(self, epoch_ms: int, price_rows: list, overseas_rows: list, cexdex_rows: list,
               funding_rows: list, funding_cex_rows: list, by_coin: dict):
        epoch_ms = int(epoch_ms)
        if epoch_ms <= self.last_t:
            return
        by_go = {r["coin"]: r.get("gap_pct") for r in overseas_rows}
        by_gc = {r["coin"]: r.get("gap_pct") for r in cexdex_rows}
        by_f = {r["coin"]: r.get("spread_8h_pct") for r in funding_rows}
        by_fc = {r["coin"]: r.get("spread_8h_pct") for r in funding_cex_rows}
        coins = {r["coin"] for r in price_rows} | set(by_f)
        for coin in coins:
            price_row = next((r for r in price_rows if r["coin"] == coin), None)
            quotes = [q for q in (by_coin.get(coin) or []) if q.get("liquid")]
            quotes.sort(key=lambda q: q.get("vol24h_usd") or 0, reverse=True)
            prices = {}
            for q in quotes[:MAX_VENUES]:
                px = _round(q.get("price_n"))
                if px is not None:
                    prices[q["venue"]] = px
            point = {
                "t": epoch_ms,
                "g": _round(price_row.get("gap_pct") if price_row else None, 5),
                "go": _round(by_go.get(coin), 5),
                "gc": _round(by_gc.get(coin), 5),
                "f": _round(by_f.get(coin), 5),
                "fc": _round(by_fc.get(coin), 5),
                "k": _round(price_row.get("kimchi_pct") if price_row else None, 5),
                "p": prices,
            }
            bucket = self.series.setdefault(coin, [])
            bucket.append(point)
            if len(bucket) > self.cap:
                del bucket[:len(bucket) - self.cap]
        cutoff = epoch_ms - KEEP_MS
        stale = [c for c, rows in self.series.items() if not rows or (rows[-1].get("t") or 0) < cutoff]
        for c in stale:
            del self.series[c]
        self.last_t = epoch_ms
        self.save()

    def record_pair(self, epoch_ms: int, key: str, kimchi):
        epoch_ms = int(epoch_ms)
        bucket = self.pairs.setdefault(key, [])
        if bucket and bucket[-1].get("t") == epoch_ms:
            return
        bucket.append({"t": epoch_ms, "k": _round(kimchi, 5)})
        if len(bucket) > self.cap:
            del bucket[:len(bucket) - self.cap]

    def pair_series(self, key: str) -> list[dict]:
        return [{"t": p.get("t"), "kimchi": p.get("k")} for p in self.pairs.get(key) or []]

    def save(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        payload = {"cap": self.cap, "last_t": self.last_t, "coins": self.series, "pairs": self.pairs}
        tmp = self.path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")))
        os.replace(tmp, self.path)
