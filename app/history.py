"""Recent gap, funding, kimchi, and per-venue prices for the line charts.

Points are kept as number arrays, one per field, instead of one dict per
point; the dict form took several times the memory. The file is rewritten
every ``save_sec`` seconds and on a normal stop, one coin at a time.

The file is ``history_v2.json`` next to the old ``history.json``. The old file
is read once when there is no new one, and never changed.
"""
from __future__ import annotations

import json
import math
import os
import threading
import time
from array import array
from pathlib import Path

MAX_VENUES = 14
KEEP_MS = 8 * 3600 * 1000
FIELDS = ("g", "go", "gc", "f", "fc", "k")
NAN = float("nan")


def _round(x, sig=6):
    if x is None:
        return None
    try:
        v = float(x)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(v):
        return None
    return float(f"{v:.{sig}g}")


def _in(x):
    v = _round(x, 12)
    return NAN if v is None else v


def _out(v):
    return None if v != v else v


class _Series:
    __slots__ = ("t", "fields", "prices")

    def __init__(self):
        self.t = array("q")
        self.fields = {k: array("d") for k in FIELDS}
        self.prices: dict[str, array] = {}

    def append(self, t: int, values: dict, prices: dict, cap: int):
        n = len(self.t)
        self.t.append(int(t))
        for k in FIELDS:
            self.fields[k].append(_in(values.get(k)))
        for venue, px in prices.items():
            if venue not in self.prices:
                self.prices[venue] = array("d", [NAN]) * n
            self.prices[venue].append(_in(px))
        for venue, col in self.prices.items():
            if len(col) == n:
                col.append(NAN)
        extra = n + 1 - cap
        if extra > 0:
            del self.t[:extra]
            for col in self.fields.values():
                del col[:extra]
            for venue in list(self.prices):
                col = self.prices[venue]
                del col[:extra]
                if venue not in prices and all(v != v for v in col):
                    del self.prices[venue]

    def point(self, i: int) -> dict:
        out = {"t": self.t[i]}
        for k in FIELDS:
            out[k] = _out(self.fields[k][i])
        out["p"] = {v: col[i] for v, col in self.prices.items() if col[i] == col[i]}
        return out

    def dump(self) -> dict:
        out = {"t": list(self.t)}
        for k in FIELDS:
            out[k] = [_out(v) for v in self.fields[k]]
        out["p"] = {venue: [_out(v) for v in col] for venue, col in self.prices.items()}
        return out

    @classmethod
    def parse(cls, raw: dict, cap: int) -> "_Series":
        s = cls()
        s.t = array("q", [int(t) for t in raw["t"]][-cap:])
        n = len(s.t)

        def col(vals):
            c = array("d", [_in(v) for v in vals][-cap:])
            if len(c) != n:
                raise ValueError("column length")
            return c

        s.fields = {k: col(raw[k]) for k in FIELDS}
        s.prices = {str(v): col(vals) for v, vals in raw["p"].items()}
        return s


class HistoryStore:
    def __init__(self, path: Path, cap: int = 160, save_sec: float = 300.0):
        self.old_path = Path(path)
        self.path = self.old_path.with_name(self.old_path.stem + "_v2.json")
        self.cap = max(2, int(cap))
        self.save_sec = float(save_sec)
        self.lock = threading.RLock()
        self.series: dict[str, _Series] = {}
        self.pairs: dict[str, list[dict]] = {}
        self.last_t = 0
        self.saved_at = time.monotonic()
        self.load()

    def load(self):
        for path, parse in ((self.path, self._parse_new), (self.old_path, self._parse_old)):
            try:
                raw = json.loads(path.read_text())
                series = parse(raw)
                pairs = raw.get("pairs")
                last_t = int(raw.get("last_t") or 0)
            except (OSError, ValueError, KeyError, TypeError, AttributeError):
                continue
            self.series = series
            self.pairs = pairs if isinstance(pairs, dict) else {}
            self.last_t = last_t
            return

    def _parse_new(self, raw):
        return {coin: _Series.parse(s, self.cap) for coin, s in raw["coins"].items()}

    def _parse_old(self, raw):
        out = {}
        coins = raw["coins"]
        for coin in list(coins):
            s = _Series()
            for p in coins.pop(coin):
                s.append(p["t"], p, p.get("p") or {}, self.cap)
            out[coin] = s
        return out

    def previous(self, coin: str):
        with self.lock:
            s = self.series.get(coin)
            return s.point(-1) if s and s.t else None

    def count(self, coin: str) -> int:
        with self.lock:
            s = self.series.get(coin)
            return len(s.t) if s else 0

    def get(self, coin: str) -> list[dict]:
        with self.lock:
            s = self.series.get(coin)
            points = [s.point(i) for i in range(len(s.t))] if s else []
        return [{
            "t": p["t"],
            "gap": p["g"],
            "gap_overseas": p["go"],
            "gap_cexdex": p["gc"],
            "fund": p["f"],
            "fund_cexdex": p["fc"],
            "kimchi": p["k"],
            "prices": p["p"],
        } for p in points]

    def record(self, epoch_ms: int, price_rows: list, overseas_rows: list, cexdex_rows: list,
               funding_rows: list, funding_cex_rows: list, by_coin: dict):
        epoch_ms = int(epoch_ms)
        if epoch_ms <= self.last_t:
            return
        by_price = {r["coin"]: r for r in price_rows}
        by_go = {r["coin"]: r.get("gap_pct") for r in overseas_rows}
        by_gc = {r["coin"]: r.get("gap_pct") for r in cexdex_rows}
        by_f = {r["coin"]: r.get("spread_8h_pct") for r in funding_rows}
        by_fc = {r["coin"]: r.get("spread_8h_pct") for r in funding_cex_rows}
        with self.lock:
            for coin in set(by_price) | set(by_f):
                price_row = by_price.get(coin) or {}
                quotes = [q for q in (by_coin.get(coin) or []) if q.get("liquid")]
                quotes.sort(key=lambda q: q.get("vol24h_usd") or 0, reverse=True)
                prices = {}
                for q in quotes[:MAX_VENUES]:
                    px = _round(q.get("price_n"))
                    if px is not None:
                        prices[q["venue"]] = px
                self.series.setdefault(coin, _Series()).append(epoch_ms, {
                    "g": _round(price_row.get("gap_pct"), 5),
                    "go": _round(by_go.get(coin), 5),
                    "gc": _round(by_gc.get(coin), 5),
                    "f": _round(by_f.get(coin), 5),
                    "fc": _round(by_fc.get(coin), 5),
                    "k": _round(price_row.get("kimchi_pct"), 5),
                }, prices, self.cap)
            cutoff = epoch_ms - KEEP_MS
            for coin in [c for c, s in self.series.items() if not s.t or s.t[-1] < cutoff]:
                del self.series[coin]
            self.last_t = epoch_ms

    def record_pair(self, epoch_ms: int, key: str, kimchi):
        epoch_ms = int(epoch_ms)
        with self.lock:
            bucket = self.pairs.setdefault(key, [])
            if bucket and bucket[-1].get("t") == epoch_ms:
                return
            bucket.append({"t": epoch_ms, "k": _round(kimchi, 5)})
            if len(bucket) > self.cap:
                del bucket[:len(bucket) - self.cap]

    def pair_series(self, key: str) -> list[dict]:
        with self.lock:
            return [{"t": p.get("t"), "kimchi": p.get("k")} for p in self.pairs.get(key) or []]

    def save_due(self):
        if time.monotonic() - self.saved_at < self.save_sec:
            return
        try:
            self.save()
        except OSError as e:  # a full disk must not stop price collection
            self.saved_at = time.monotonic()
            print(f"history save failed: {e}", flush=True)

    def save(self):
        with self.lock:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.path.with_suffix(".json.tmp")
            compact = {"ensure_ascii": False, "separators": (",", ":")}
            with open(tmp, "w", encoding="utf-8") as f:
                f.write(f'{{"v":2,"cap":{self.cap},"last_t":{self.last_t},"pairs":{json.dumps(self.pairs, **compact)},"coins":{{')
                for i, (coin, s) in enumerate(self.series.items()):
                    f.write(("," if i else "") + json.dumps(coin, ensure_ascii=False) + ":" + json.dumps(s.dump(), **compact))
                f.write("}}")
            os.replace(tmp, self.path)
            self.saved_at = time.monotonic()
