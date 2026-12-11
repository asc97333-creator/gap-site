"""Deposit / withdrawal status per coin per venue, from public endpoints only.

Refreshed in its own thread every WALLET_REFRESH_SEC (default 180s) so it never
slows the 45s price loop. A venue whose source cannot be read reports
state "error" / "unsupported" / "na"; coins then show 확인 불가, never a guess.

Per coin: {"d": True/False/None, "w": True/False/None,
           "nets": [[network, deposit_open, withdraw_open, withdraw_fee], ...], "note": str}
"d"/"w" are True when at least one network is open, False when every network is closed.
"""
from __future__ import annotations

import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone

import requests

WALLET_REFRESH_SEC = 180
KEEP_SEC = 900  # keep last good venue data this long through fetch failures
TIMEOUT = (6, 30)
KST = timezone(timedelta(hours=9))
UA = "Mozilla/5.0 (perp-gap-monitor; public wallet status)"

SOURCES = {
    "Upbit": "ccx.upbit.com/api/v1/status/wallet (업비트 입출금 현황 공개 데이터)",
    "Bithumb": "api.bithumb.com/public/assetsstatus/ALL",
    "Coinone": "api.coinone.co.kr/public/v2/currencies",
    "Korbit": "api.korbit.co.kr/v2/currencies",
    "Binance": "www.binance.com/bapi/capital/v1/public/capital/getNetworkCoinAll",
    "OKX": "www.okx.com/v2/asset/currency/status",
    "Bitget": "api.bitget.com/api/v2/spot/public/coins",
    "Gate": "api.gateio.ws/api/v4/spot/currencies",
    "KuCoin": "api.kucoin.com/api/v3/currencies",
    "HTX": "api.huobi.pro/v2/reference/currencies",
}
UNSUPPORTED = {
    "Bybit": "공개 API 없음 (API 키 필요)",
    "MEXC": "공개 API 없음 (API 키 필요)",
    "BingX": "공개 API 없음 (API 키 필요)",
    "Gopax": "공개 API에 입출금 상태 없음",
}
NA_REASON = "DEX: 온체인 브리지 입출금이라 해당 없음"


def _fee(x):
    try:
        v = float(x)
        return v if v == v else None
    except (TypeError, ValueError):
        return None


def _agg(nets):
    def one(i):
        vals = [n[i] for n in nets if n[i] is not None]
        if not vals:
            return None
        return any(vals)
    return one(1), one(2)


def _put(out, coin, nets, note=""):
    coin = (coin or "").upper().strip()
    if not coin:
        return
    d, w = _agg(nets)
    cur = out.get(coin)
    if cur:  # merge duplicates (e.g. Gate per-chain currency rows)
        nets = cur["nets"] + nets
        d, w = _agg(nets)
        note = cur["note"] or note
    out[coin] = {"d": d, "w": w, "nets": nets[:12], "note": note or ""}


def _get(s, url, **kw):
    r = s.get(url, timeout=TIMEOUT, **kw)
    r.raise_for_status()
    return r.json()


def f_upbit(s):
    out = {}
    for x in _get(s, "https://ccx.upbit.com/api/v1/status/wallet"):
        st = x.get("wallet_state")
        d, w = {
            "working": (True, True), "withdraw_only": (False, True), "deposit_only": (True, False),
            "paused": (False, False), "unsupported": (False, False),
        }.get(st, (None, None))
        _put(out, x.get("currency"), [[x.get("currency"), d, w, None]], (x.get("message") or "").strip("* "))
    return out


def f_bithumb(s):
    j = _get(s, "https://api.bithumb.com/public/assetsstatus/ALL")
    if j.get("status") != "0000":
        raise RuntimeError(f"status {j.get('status')}")
    out = {}
    for coin, x in (j.get("data") or {}).items():
        _put(out, coin, [[coin, x.get("deposit_status") == 1, x.get("withdrawal_status") == 1, None]])
    return out


def f_coinone(s):
    out = {}
    for x in _get(s, "https://api.coinone.co.kr/public/v2/currencies").get("currencies") or []:
        _put(out, x.get("symbol"), [[x.get("symbol"), x.get("deposit_status") == "normal",
                                      x.get("withdraw_status") == "normal", _fee(x.get("withdrawal_fee"))]])
    return out


def f_korbit(s):
    out = {}
    for x in _get(s, "https://api.korbit.co.kr/v2/currencies").get("data") or []:
        nets = [[n.get("name"), n.get("depositStatus") == "launched", n.get("withdrawalStatus") == "launched",
                 _fee(n.get("withdrawalTxFee"))] for n in x.get("networkList") or []]
        if not nets:
            nets = [[x.get("name", "").upper(), x.get("depositStatus") == "launched",
                     x.get("withdrawalStatus") == "launched", _fee(x.get("withdrawalTxFee"))]]
        _put(out, x.get("name"), nets)
    return out


def f_binance(s):
    out = {}
    for x in _get(s, "https://www.binance.com/bapi/capital/v1/public/capital/getNetworkCoinAll").get("data") or []:
        nets = [[n.get("network"), bool(n.get("depositEnable")), bool(n.get("withdrawEnable")), _fee(n.get("withdrawFee"))]
                for n in x.get("networkList") or []]
        if not nets:
            nets = [[x.get("coin"), bool(x.get("depositAllEnable")), bool(x.get("withdrawAllEnable")), None]]
        _put(out, x.get("coin"), nets)
    return out


def f_okx(s):
    out = {}
    seen = set()
    for page in range(1, 80):
        data = _get(s, "https://www.okx.com/v2/asset/currency/status", params={"page": page}).get("data") or []
        if not data:
            break
        for x in data:
            sym = x.get("symbol")
            if sym in seen:
                continue
            seen.add(sym)
            nets = {}
            for n in x.get("depositSubCurrencyList") or []:
                name = (n.get("symbol") or "").split("-", 1)[-1]
                nets.setdefault(name, [name, None, None, None])[1] = bool(n.get("rechargeable"))
            for n in x.get("withdrawSubCurrencyList") or []:
                name = (n.get("symbol") or "").split("-", 1)[-1]
                nets.setdefault(name, [name, None, None, None])[2] = bool(n.get("withdrawable"))
            for n in x.get("depositSubCurrencyList") or []:  # same list often carries both flags
                name = (n.get("symbol") or "").split("-", 1)[-1]
                if nets[name][2] is None and "withdrawable" in n:
                    nets[name][2] = bool(n.get("withdrawable"))
            _put(out, sym, list(nets.values()))
        time.sleep(0.15)
    if not out:
        raise RuntimeError("빈 응답")
    return out


def f_bitget(s):
    out = {}
    for x in _get(s, "https://api.bitget.com/api/v2/spot/public/coins").get("data") or []:
        nets = [[n.get("chain"), n.get("rechargeable") == "true", n.get("withdrawable") == "true", _fee(n.get("withdrawFee"))]
                for n in x.get("chains") or []]
        _put(out, x.get("coin"), nets)
    return out


def f_gate(s):
    out = {}
    for x in _get(s, "https://api.gateio.ws/api/v4/spot/currencies"):
        cur = x.get("currency") or ""
        base = cur.split("_")[0]
        if x.get("delisted"):
            continue
        nets = [[n.get("name"), not n.get("deposit_disabled"), not n.get("withdraw_disabled"), None]
                for n in x.get("chains") or []]
        if not nets:
            nets = [[x.get("chain") or base, not x.get("deposit_disabled"), not x.get("withdraw_disabled"), None]]
        _put(out, base, nets)
    return out


def f_kucoin(s):
    out = {}
    for x in _get(s, "https://api.kucoin.com/api/v3/currencies").get("data") or []:
        nets = [[n.get("chainName"), bool(n.get("isDepositEnabled")), bool(n.get("isWithdrawEnabled")),
                 _fee(n.get("withdrawalMinFee"))] for n in x.get("chains") or []]
        if nets:
            _put(out, x.get("currency"), nets)
    return out


def f_htx(s):
    out = {}
    for x in _get(s, "https://api.huobi.pro/v2/reference/currencies").get("data") or []:
        nets = [[n.get("displayName") or n.get("chain"), n.get("depositStatus") == "allowed",
                 n.get("withdrawStatus") == "allowed", _fee(n.get("transactFeeWithdraw"))]
                for n in x.get("chains") or []]
        note = "" if x.get("instStatus") in (None, "normal") else str(x.get("instStatus"))
        _put(out, x.get("currency"), nets, note)
    return out


FETCHERS = {
    "Upbit": f_upbit, "Bithumb": f_bithumb, "Coinone": f_coinone, "Korbit": f_korbit,
    "Binance": f_binance, "OKX": f_okx, "Bitget": f_bitget, "Gate": f_gate, "KuCoin": f_kucoin, "HTX": f_htx,
}


class WalletStore:
    def __init__(self):
        self.lock = threading.Lock()
        self.data = {}  # venue -> {"coins": {...}, "at": epoch, "error": str}

    def refresh_once(self, only=None):
        def run(item):
            venue, fn = item
            s = requests.Session()
            s.headers["User-Agent"] = UA
            s.headers["Accept"] = "application/json"
            t = time.time()
            err = ""
            tries = 8 if venue == "Bithumb" else 3  # Bithumb's edge returns sporadic 403s
            for attempt in range(tries):
                try:
                    coins = fn(s)
                    if not coins:
                        raise RuntimeError("빈 응답")
                    return venue, coins, "", time.time() - t
                except Exception as e:
                    err = str(e)[:160]
                    time.sleep(1.5 if venue == "Bithumb" else 2 + attempt * 3)
            return venue, None, err, time.time() - t

        with ThreadPoolExecutor(max_workers=len(FETCHERS)) as pool:
            items = [(v, f) for v, f in FETCHERS.items() if only is None or v in only]
            results = list(pool.map(run, items))
        now = time.time()
        with self.lock:
            for venue, coins, err, secs in results:
                cur = self.data.get(venue) or {}
                if coins:
                    self.data[venue] = {"coins": coins, "at": now, "error": "", "secs": round(secs, 1)}
                else:
                    keep = cur.get("coins") if cur.get("at") and now - cur["at"] <= KEEP_SEC else None
                    self.data[venue] = {"coins": keep, "at": cur.get("at"), "error": err, "secs": round(secs, 1)}
        return results

    def loop(self):
        last_full = 0.0
        while True:
            only = None
            if time.time() - last_full < WALLET_REFRESH_SEC:
                with self.lock:
                    only = {v for v, d in self.data.items() if d.get("error")}
                if not only:
                    time.sleep(60)
                    continue
            else:
                last_full = time.time()
            try:
                res = self.refresh_once(only)
                bad = [f"{v}: {e}" for v, c, e, _ in res if e]
                print(f"wallet refresh ok {sum(1 for r in res if not r[2])}/{len(res)}" + (" | " + " | ".join(bad) if bad else ""), flush=True)
            except Exception as e:
                print(f"wallet refresh failed: {e}", flush=True)
            time.sleep(60)  # failed venues are retried every minute; full refresh every WALLET_REFRESH_SEC

    def meta(self):
        out = {}
        with self.lock:
            for venue in FETCHERS:
                v = self.data.get(venue) or {}
                at = v.get("at")
                out[venue] = {
                    "state": "ok" if v.get("coins") else ("error" if v else "loading"),
                    "reason": ("" if v.get("coins") and not v.get("error") else
                               (("최근 갱신 실패, 이전 값 사용: " if v.get("coins") else "가져오기 실패: ") + v["error"]) if v.get("error") else
                               ("" if v.get("coins") else "수집 중")),
                    "source": SOURCES[venue],
                    "updated_kst": datetime.fromtimestamp(at, KST).strftime("%H:%M:%S") if at else None,
                    "coins": len(v.get("coins") or {}),
                }
        for venue, why in UNSUPPORTED.items():
            out[venue] = {"state": "unsupported", "reason": why, "source": "", "updated_kst": None, "coins": 0}
        return out

    def status(self, venue, coin, vtype=""):
        """Full status for one venue+coin. s fields are True/False/None (None = 확인 불가)."""
        if vtype == "DEX":
            return {"v": venue, "d": None, "w": None, "nets": [], "note": "", "why": NA_REASON, "na": True}
        if venue in UNSUPPORTED:
            return {"v": venue, "d": None, "w": None, "nets": [], "note": "", "why": UNSUPPORTED[venue]}
        with self.lock:
            v = self.data.get(venue)
            coins = (v or {}).get("coins")
        if venue not in FETCHERS:
            return {"v": venue, "d": None, "w": None, "nets": [], "note": "", "why": "상태 출처 없음"}
        if not coins:
            why = "수집 중" if not v else ("가져오기 실패" + (f": {v['error'][:60]}" if v.get("error") else ""))
            return {"v": venue, "d": None, "w": None, "nets": [], "note": "", "why": why}
        c = coins.get((coin or "").upper())
        if not c:
            return {"v": venue, "d": None, "w": None, "nets": [], "note": "", "why": "이 거래소 목록에 없는 코인"}
        return {"v": venue, "d": c["d"], "w": c["w"], "nets": c["nets"], "note": c["note"], "why": ""}


def _side(st, key):
    """Compact one-direction view: key 'w' (withdraw) or 'd' (deposit)."""
    idx = 2 if key == "w" else 1
    nets = [[n[0], n[idx], n[3] if key == "w" else None] for n in st["nets"]]
    return {"v": st["v"], "s": st[key], "nets": nets[:6], "why": st["why"], "note": st["note"], "na": bool(st.get("na"))}


def move_info(store: WalletStore, coin, from_venue, from_type, to_venue, to_type):
    """Cheap venue withdrawal -> expensive venue deposit."""
    out_st = _side(store.status(from_venue, coin, from_type), "w") if from_venue else None
    in_st = _side(store.status(to_venue, coin, to_type), "d") if to_venue else None
    vals = [x["s"] for x in (out_st, in_st) if x is not None]
    if any(v is False for v in vals):
        move = "blocked"
    elif vals and all(v is True for v in vals):
        move = "ok"
    else:
        move = "unknown"
    return {"out": out_st, "in": in_st, "move": move}


def attach(store: WalletStore, payload: dict):
    for key in ("price_all", "price_overseas", "price_cexdex"):
        for r in payload.get(key) or []:
            r["wallet"] = move_info(store, r.get("coin"), r.get("low_venue"), r.get("low_type"),
                                    r.get("high_venue"), r.get("high_type"))
    # price_domestic rows can be the same dict objects as price_all rows, so use a separate key.
    for r in payload.get("price_domestic") or []:
        k = r.get("kimchi_pct")
        v = r.get("kimchi_venue")
        if k is not None and k >= 0:  # domestic is expensive: coin must be deposited there
            r["wallet_dom"] = move_info(store, r.get("coin"), None, "", v, "DOMESTIC")
        else:
            r["wallet_dom"] = move_info(store, r.get("coin"), v, "DOMESTIC", None, "")
    payload["wallet_meta"] = store.meta()
