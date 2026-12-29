"""HTTP server plus the refresh loop.

The process serves the Korean UI and `/api/snapshot`. A background thread
refetches venues every REFRESH_SEC seconds (default 45). The page polls
the snapshot and skips work when the ETag has not changed.
"""
from __future__ import annotations

import json
import signal
import statistics
import threading
import time
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from app.analyze import analyze, venue_pairs
from app.collect import collect_once
from app.config import (
    BIND, HEALTH_MAX_AGE_SEC, HISTORY_POINTS, HISTORY_SAVE_SEC, MIN_VOL_USD, PORT, REFRESH_SEC,
    STALE_REUSE_SEC, SUSPECT_GAP_PCT,
)
from app.history import HistoryStore
from app.wallet import WalletStore, attach as wallet_attach, move_info

ROOT = Path(__file__).resolve().parent.parent
STATIC = ROOT / "static"
KST = timezone(timedelta(hours=9))
HISTORY = HistoryStore(ROOT / "data" / "history.json", HISTORY_POINTS, save_sec=HISTORY_SAVE_SEC)
WALLET = WalletStore()
HEAT_COINS = 12
COIN_PAIR_MIN_GAP = 0.5
COIN_PAIR_LIMIT = 20
HEAT_VENUES = 12
KIMP_DOMESTIC = ("Upbit", "Bithumb", "Coinone", "Korbit")
KIMP_OVERSEAS = ("Binance", "Bybit", "OKX", "HTX", "Gate", "Bitget", "MEXC")
HEAT_PREFERRED = (
    "Binance", "Bybit", "OKX", "Bitget", "Gate", "MEXC", "BingX", "KuCoin", "HTX",
    "Upbit", "Bithumb", "Coinone", "Korbit", "Hyperliquid", "edgeX", "Lighter", "Aster", "dYdX",
)

_INITIAL = {
    "ok": False,
    "collecting": True,
    "updated_kst": None,
    "refresh_sec": REFRESH_SEC,
    "min_vol_usd": MIN_VOL_USD,
    "suspect_gap_pct": SUSPECT_GAP_PCT,
    "venues": [],
    "fx": None,
    "price_all": [],
    "price_overseas": [],
    "price_cexdex": [],
    "price_domestic": [],
    "funding_all": [],
    "funding_cexdex": [],
    "suspects_all": [],
    "suspects_overseas": [],
    "unit_flags": [],
    "names": {},
    "stats": {},
}


class Hub:
    def __init__(self):
        self.lock = threading.Lock()
        self.payload = dict(_INITIAL)
        self.body = json.dumps(self.payload, ensure_ascii=False).encode()
        self.etag = '"0"'
        self.by_coin = {}
        self.started = time.monotonic()
        self.last_ok = None

    def publish(self, payload: dict, by_coin: dict):
        body = json.dumps(payload, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode()
        etag = '"' + str(payload.get("updated_epoch") or "0") + '"'
        with self.lock:
            self.payload = payload
            self.body = body
            self.etag = etag
            self.by_coin = by_coin
            self.last_ok = time.monotonic()

    def health(self):
        """(HTTP status, body). 503 once no collect has finished for HEALTH_MAX_AGE_SEC."""
        with self.lock:
            now = time.monotonic()
            age = now - (self.started if self.last_ok is None else self.last_ok)
            ok = age <= HEALTH_MAX_AGE_SEC
            return (200 if ok else 503), {
                "ok": ok,
                "collected": self.last_ok is not None,
                "age_sec": round(age, 1),
                "max_age_sec": HEALTH_MAX_AGE_SEC,
                "updated_kst": self.payload.get("updated_kst"),
                "venues_ok": (self.payload.get("stats") or {}).get("venues_ok"),
            }

    def pairs(self, min_gap: float):
        """Every venue pair at or above min_gap, for coins that are not suspected collisions."""
        with self.lock:
            payload, by_coin = self.payload, self.by_coin
        suspects = {r["coin"] for r in payload.get("suspects_all") or []}
        out = []
        for coin, rows in by_coin.items():
            if coin not in suspects:
                out.extend(_with_move(venue_pairs(rows, min_gap, SUSPECT_GAP_PCT)))
        out.sort(key=lambda p: p["gap_pct"], reverse=True)
        return {
            "ok": True, "updated_kst": payload.get("updated_kst"), "updated_epoch": payload.get("updated_epoch"),
            "min_gap_pct": min_gap, "pairs": out,
        }

    def snapshot(self):
        with self.lock:
            return self.body, self.etag

    def coin(self, symbol: str):
        key = (symbol or "").strip()
        with self.lock:
            rows = self.by_coin.get(key) or self.by_coin.get(key.upper())
            if rows is None:
                return None
            payload = self.payload
            return {
                "ok": True,
                "coin": rows[0]["coin"] if rows else key,
                "name_ko": (payload.get("names") or {}).get(rows[0]["coin"] if rows else "", ""),
                "updated_kst": payload.get("updated_kst"),
                "fx": payload.get("fx"),
                "min_vol_usd": payload.get("min_vol_usd"),
                "quotes": rows,
                "pairs": _with_move(venue_pairs(rows, COIN_PAIR_MIN_GAP, SUSPECT_GAP_PCT)[:COIN_PAIR_LIMIT]),
                "wallet": _coin_wallet(rows),
                "wallet_meta": payload.get("wallet_meta") or {},
                "history": HISTORY.get(rows[0]["coin"] if rows else key),
                "history_cap": HISTORY.cap,
            }

    def kimp(self, domestic: str, overseas: str):
        if domestic not in KIMP_DOMESTIC or overseas not in KIMP_OVERSEAS:
            return None
        with self.lock:
            payload = self.payload
            by_coin = self.by_coin
            fx = (payload.get("fx") or {}).get("krw_per_usdt") or 0
            rows = _kimp_rows(by_coin, domestic, overseas, payload.get("names") or {}, fx)
            return {
                "ok": True,
                "domestic": domestic,
                "overseas": overseas,
                "updated_kst": payload.get("updated_kst"),
                "fx": payload.get("fx"),
                "rows": rows,
                "btc_history": HISTORY.pair_series(f"{domestic}|{overseas}"),
                "grades": {
                    "A": "국내 24시간 거래대금 5천만 달러 이상",
                    "B": "1천만 달러 이상",
                    "C": "100만 달러 이상",
                    "D": "20만 달러 이상",
                    "E": "20만 달러 미만",
                },
            }


def _with_move(pairs):
    for p in pairs:
        if p["kind"] == "transfer":
            p["move"] = move_info(WALLET, p["coin"], p["low_venue"], p["low_type"], p["high_venue"], p["high_type"])["move"]
    return pairs


def _coin_wallet(rows):
    seen = {}
    for q in rows:
        v = q.get("venue")
        if v and v not in seen:
            seen[v] = WALLET.status(v, q.get("coin"), q.get("vtype") or "")
    return seen


def _pick_venue(quotes, venue):
    hits = [q for q in quotes if q.get("venue") == venue and (q.get("price_n") or 0) > 0]
    if not hits:
        return None
    liquid = [q for q in hits if q.get("liquid")]
    return (liquid or hits)[0]


def _grade(vol):
    vol = vol or 0
    if vol >= 50_000_000:
        return "A"
    if vol >= 10_000_000:
        return "B"
    if vol >= 1_000_000:
        return "C"
    if vol >= 200_000:
        return "D"
    return "E"


def _kimp_rows(by_coin, domestic, overseas, names, fx):
    rows = []
    for coin, quotes in by_coin.items():
        dom = _pick_venue(quotes, domestic)
        ovs = _pick_venue(quotes, overseas)
        if not dom or not ovs or not ovs.get("price_n"):
            continue
        kimchi = (dom["price_n"] - ovs["price_n"]) / ovs["price_n"] * 100.0
        vol = dom.get("vol24h_usd") or 0
        rows.append({
            "coin": coin,
            "name_ko": names.get(coin) or dom.get("name_ko") or "",
            "price_krw": dom.get("price_krw"),
            "price_usd": dom["price_n"],
            "overseas_usd": ovs["price_n"],
            "overseas_krw": (ovs["price_n"] * fx) if fx else None,
            "kimchi_pct": kimchi,
            "change_pct": dom.get("change_pct"),
            "high_vs_pct": dom.get("high_vs_pct"),
            "low_vs_pct": dom.get("low_vs_pct"),
            "change_basis": dom.get("change_basis") or "",
            "grade": _grade(vol),
            "vol24h_usd": vol,
            "liquid": bool(dom.get("liquid") and ovs.get("liquid")),
            "wallet": (move_info(WALLET, coin, overseas, "CEX", domestic, "DOMESTIC") if kimchi >= 0
                       else move_info(WALLET, coin, domestic, "DOMESTIC", overseas, "CEX")),
        })
    rows.sort(key=lambda r: r["vol24h_usd"] or 0, reverse=True)
    return rows


def _record_btc_pairs(epoch_ms, by_coin):
    btc = by_coin.get("BTC") or []
    for domestic in KIMP_DOMESTIC:
        dom = _pick_venue(btc, domestic)
        if not dom:
            continue
        for overseas in KIMP_OVERSEAS:
            ovs = _pick_venue(btc, overseas)
            if not ovs or not ovs.get("price_n"):
                continue
            kimchi = (dom["price_n"] - ovs["price_n"]) / ovs["price_n"] * 100.0
            HISTORY.record_pair(epoch_ms, f"{domestic}|{overseas}", kimchi)
    HISTORY.save_due()


def _sub(a, b):
    if a is None or b is None:
        return None
    return a - b


def _attach_delta(rows, value_key, prev_key, out_key):
    for r in rows:
        prev = HISTORY.previous(r.get("coin") or "")
        r[out_key] = _sub(r.get(value_key), None if not prev else prev.get(prev_key))


def _heat(ranked, by_coin):
    picked = []
    cells = {}
    types = {}
    counts: dict[str, int] = {}
    for rec in ranked:
        if len(picked) >= HEAT_COINS:
            break
        liquid = [q for q in (by_coin.get(rec["coin"]) or []) if q.get("liquid")]
        if len(liquid) < 2:
            continue
        med = statistics.median([q["price_n"] for q in liquid])
        if med <= 0:
            continue
        cell = {}
        for q in liquid:
            cell[q["venue"]] = round((q["price_n"] - med) / med * 100.0, 3)
            types[q["venue"]] = q.get("vtype") or ""
            counts[q["venue"]] = counts.get(q["venue"], 0) + 1
        picked.append({"coin": rec["coin"], "name_ko": rec.get("name_ko") or ""})
        cells[rec["coin"]] = cell
    venues = [v for v in HEAT_PREFERRED if counts.get(v)]
    rest = sorted((v for v in counts if v not in venues), key=lambda v: (-counts[v], v))
    venues = (venues + rest)[:HEAT_VENUES]
    return {"coins": picked, "venues": venues, "types": {v: types.get(v, "") for v in venues}, "cells": cells}


def _annotate(payload, by_coin):
    _attach_delta(payload["price_all"], "gap_pct", "g", "gap_delta")
    _attach_delta(payload["price_overseas"], "gap_pct", "go", "gap_delta")
    _attach_delta(payload["price_cexdex"], "gap_pct", "gc", "gap_delta")
    _attach_delta(payload["price_domestic"], "kimchi_pct", "k", "kimchi_delta")
    _attach_delta(payload["funding_all"], "spread_8h_pct", "f", "fund_delta")
    _attach_delta(payload["funding_cexdex"], "spread_8h_pct", "fc", "fund_delta")
    for rows in (payload["price_all"], payload["price_overseas"], payload["price_cexdex"]):
        _attach_delta(rows, "kimchi_pct", "k", "kimchi_delta")
    HISTORY.record(
        payload["updated_epoch"],
        payload["price_all"],
        payload["price_overseas"],
        payload["price_cexdex"],
        payload["funding_all"],
        payload["funding_cexdex"],
        by_coin,
    )
    _record_btc_pairs(payload["updated_epoch"], by_coin)
    payload["heat"] = {
        "all": _heat(payload["price_all"], by_coin),
        "overseas": _heat(payload["price_overseas"], by_coin),
        "cexdex": _heat(payload["price_cexdex"], by_coin),
        "domestic": _heat(payload["price_domestic"], by_coin),
    }
    payload["history_cap"] = HISTORY.cap
    payload["history_points"] = HISTORY.count("BTC")


def _kst_now() -> str:
    return datetime.now(KST).strftime("%Y-%m-%d %H:%M:%S")


def _public_venue(v: dict, n_rows: int, stale: bool, age_sec) -> dict:
    return {
        "venue": v["venue"],
        "vtype": v["vtype"],
        "product": v["product"],
        "ok": bool(v["ok"] or stale),
        "stale": stale,
        "rows": n_rows,
        "secs": v.get("secs") or 0,
        "age_sec": None if age_sec is None else round(age_sec, 1),
        "error": "" if (v["ok"] and not stale) else (v.get("error") or ""),
    }


def _cycle(hub: Hub, last_good: dict, fx_cache: dict):
    started = time.time()
    raw = collect_once(fx_cache)
    quotes = []
    venues = []
    for v in raw["venues"]:
        rows = v["rows"]
        stale = False
        age = None
        if rows and v["ok"]:
            last_good[v["venue"]] = (rows, time.time())
        else:
            prev = last_good.get(v["venue"])
            if prev:
                age = time.time() - prev[1]
                if age <= STALE_REUSE_SEC and prev[0]:
                    rows = [dict(r, stale=True) for r in prev[0]]
                    stale = True
                else:
                    rows = []
            else:
                rows = []
        quotes.extend(rows)
        venues.append(_public_venue(v, len(rows), stale, 0 if v["ok"] and v["rows"] else age))

    kst = _kst_now()
    result = analyze(quotes, min_vol=MIN_VOL_USD, suspect_gap=SUSPECT_GAP_PCT, collected_kst=kst)
    elapsed = time.time() - started
    sleep_for = max(0.0, REFRESH_SEC - elapsed)
    now = time.time()
    fx = raw["fx"]
    payload = {
        "ok": True,
        "collecting": False,
        "updated_kst": kst,
        "updated_epoch": int(now * 1000),
        "server_epoch": int(now * 1000),
        "next_epoch": int((now + sleep_for) * 1000),
        "collect_sec": round(elapsed, 1),
        "refresh_sec": REFRESH_SEC,
        "min_vol_usd": MIN_VOL_USD,
        "suspect_gap_pct": SUSPECT_GAP_PCT,
        "fx": fx,
        "indicators": raw.get("indicators") or [],
        "long_short": raw.get("long_short") or [],
        "venues": venues,
        "names": result["names"],
        "price_all": result["price_all"],
        "price_overseas": result["price_overseas"],
        "price_cexdex": result["price_cexdex"],
        "price_domestic": result["price_domestic"],
        "funding_all": result["funding_all"],
        "funding_cexdex": result["funding_cexdex"],
        "suspects_all": result["suspects_all"],
        "suspects_overseas": result["suspects_overseas"],
        "unit_flags": result["unit_flags"],
        "stats": {
            "venues_ok": sum(1 for v in venues if v["ok"] and not v["stale"]),
            "venues_stale": sum(1 for v in venues if v["stale"]),
            "venues_total": len(venues),
            "quotes": result["n_quotes"],
            "price_coins": len(result["price_all"]),
            "funding_coins": len(result["funding_all"]),
            "suspects": len(result["suspects_all"]),
            "unit_flags": len(result["unit_flags"]),
            "domestic_coins": len(result["price_domestic"]),
            "max_gap_pct": result["price_all"][0]["gap_pct"] if result["price_all"] else None,
            "max_funding_8h": result["funding_all"][0]["spread_8h_pct"] if result["funding_all"] else None,
        },
    }
    _annotate(payload, result["by_coin"])
    try:
        wallet_attach(WALLET, payload)
    except Exception as e:
        print(f"wallet attach failed: {e}", flush=True)
    hub.publish(payload, result["by_coin"])
    ok = payload["stats"]["venues_ok"]
    rate = fx.get("krw_per_usdt")
    print(
        f"{kst} KST  venues {ok}/{len(venues)}  quotes {payload['stats']['quotes']}  "
        f"price {payload['stats']['price_coins']}  funding {payload['stats']['funding_coins']}  "
        f"suspect {payload['stats']['suspects']}  fx {rate} {fx.get('source') or ''}  "
        f"{elapsed:.1f}s",
        flush=True,
    )
    failed = [f"{v['venue']}({v['rows']}): {(v['error'] or '빈 응답')[:120]}" for v in venues if not v["ok"] or v["stale"]]
    if failed:
        print("  issues " + " | ".join(failed), flush=True)
    return sleep_for


def _loop(hub: Hub):
    last_good: dict = {}
    fx_cache: dict = {}
    while True:
        sleep_for = REFRESH_SEC
        try:
            sleep_for = _cycle(hub, last_good, fx_cache)
        except Exception as e:
            print(f"collect cycle failed: {e}", flush=True)
            sleep_for = min(REFRESH_SEC, 15)
        time.sleep(sleep_for)


_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".webp": "image/webp",
}


def _handler(hub: Hub):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt, *args):
            code = args[1] if len(args) > 1 else ""
            if str(code) in ("200", "304") and "/api/" in str(args[0] if args else ""):
                return
            super().log_message(fmt, *args)

        def _send(self, code, body: bytes, content_type: str, extra=None, etag=None):
            self.send_response(code)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-cache")
            if etag:
                self.send_header("ETag", etag)
            if extra:
                for k, v in extra.items():
                    self.send_header(k, v)
            self.end_headers()
            self.wfile.write(body)

        def _json(self, code, obj, etag=None):
            body = obj if isinstance(obj, (bytes, bytearray)) else json.dumps(
                obj, ensure_ascii=False, separators=(",", ":")
            ).encode()
            self._send(code, body, "application/json; charset=utf-8", etag=etag)

        def do_GET(self):
            parsed = urlparse(self.path)
            path = parsed.path
            if path == "/api/health":
                self._json(*hub.health())
                return
            if path == "/api/pairs":
                raw = (parse_qs(parsed.query).get("min_gap") or ["3"])[0]
                try:
                    min_gap = float(raw)
                except ValueError:
                    min_gap = -1.0
                if not 0.5 <= min_gap <= 100:
                    self._json(400, {"ok": False, "error": "min_gap은 0.5에서 100 사이 숫자여야 합니다"})
                    return
                self._json(200, hub.pairs(min_gap))
                return
            if path == "/api/snapshot":
                body, etag = hub.snapshot()
                if self.headers.get("If-None-Match") == etag:
                    self.send_response(304)
                    self.send_header("ETag", etag)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                self._send(200, body, "application/json; charset=utf-8", etag=etag)
                return
            if path == "/api/kimp":
                qs = parse_qs(parsed.query)
                domestic = (qs.get("domestic") or ["Upbit"])[0]
                overseas = (qs.get("overseas") or ["Binance"])[0]
                found = hub.kimp(domestic, overseas)
                if not found:
                    self._json(400, {"ok": False, "error": "기준 거래소를 확인해 주세요"})
                    return
                self._json(200, found)
                return
            if path == "/api/coin":
                qs = parse_qs(parsed.query)
                symbol = (qs.get("symbol") or [""])[0]
                if not symbol or len(symbol) > 64 or "/" in symbol or "\\" in symbol:
                    self._json(400, {"ok": False, "error": "잘못된 코인 이름"})
                    return
                found = hub.coin(symbol)
                if not found:
                    self._json(404, {"ok": False, "error": "이 코인의 시세가 없습니다"})
                    return
                self._json(200, found)
                return
            if path in ("/", "/index.html"):
                rel = "index.html"
            else:
                rel = path.lstrip("/")
            file = (STATIC / rel).resolve()
            if not str(file).startswith(str(STATIC.resolve())) or not file.is_file():
                self._send(404, "찾을 수 없습니다".encode(), "text/plain; charset=utf-8")
                return
            data = file.read_bytes()
            self._send(200, data, _TYPES.get(file.suffix, "application/octet-stream"))

    return Handler


def _on_term(signum, frame):
    raise KeyboardInterrupt


def main():
    signal.signal(signal.SIGTERM, _on_term)
    hub = Hub()
    threading.Thread(target=WALLET.loop, daemon=True, name="wallet").start()
    threading.Thread(target=_loop, args=(hub,), daemon=True, name="collector").start()
    server = ThreadingHTTPServer((BIND, PORT), _handler(hub))
    print(f"갭모니터  http://127.0.0.1:{PORT}  수집 주기 {REFRESH_SEC:.0f}초", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("종료", flush=True)
        HISTORY.save()
        server.server_close()


if __name__ == "__main__":
    main()
