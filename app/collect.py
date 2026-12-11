"""Pull public perpetual and domestic spot quotes.

Perpetual venues follow the batch prototype's field choices (mark vs last,
funding interval). Domestic venues are KRW spot: prices and 24h quote
volume are divided by a live KRW-per-USDT rate and tagged DOMESTIC / spot.
They do not invent a funding rate.
"""
from __future__ import annotations

import json
import time
from urllib.parse import quote
from concurrent.futures import ThreadPoolExecutor, as_completed

import requests

from app import wsutil
from app.config import DOMESTIC_MAX_AGE_SEC, USER_AGENT

TIMEOUT = (5, 22)
_EDGE_META = {"at": 0.0, "contracts": []}


class FetchOutcome:
    def __init__(self, rows, error=""):
        self.rows = rows or []
        self.error = error or ""

    @property
    def ok(self) -> bool:
        return not self.error


def _session() -> requests.Session:
    s = requests.Session()
    s.headers["User-Agent"] = USER_AGENT
    s.headers["Accept"] = "application/json"
    return s


def _get(session, url, **kw):
    r = session.get(url, timeout=TIMEOUT, **kw)
    r.raise_for_status()
    return r.json()


def _post(session, url, body):
    r = session.post(url, json=body, timeout=TIMEOUT)
    r.raise_for_status()
    return r.json()


def _f(x, default=None):
    try:
        if x is None or x == "":
            return default
        v = float(x)
    except (TypeError, ValueError):
        return default
    if v != v or v in (float("inf"), float("-inf")):
        return default
    return v


def _quote(*, venue, vtype, raw, base, price, ptype, fr, interval_h, vol, oi=None,
           mult_hint=None, product="perp", price_krw=None, name_ko="", next_funding_ms=None,
           change_pct=None, high_vs_pct=None, low_vs_pct=None, change_basis=""):
    if price is None or price <= 0:
        return None
    return {
        "venue": venue,
        "vtype": vtype,
        "product": product,
        "raw_symbol": raw,
        "base": base,
        "price": price,
        "price_type": ptype,
        "funding_raw": fr,
        "interval_h": interval_h,
        "vol24h_usd": vol if vol is not None else 0.0,
        "oi_usd": oi,
        "mult_hint": mult_hint,
        "price_krw": price_krw,
        "name_ko": name_ko or "",
        "next_funding_ms": next_funding_ms,
        "change_pct": change_pct,
        "high_vs_pct": high_vs_pct,
        "low_vs_pct": low_vs_pct,
        "change_basis": change_basis or "",
        "stale": False,
    }


def _keep(rows):
    return [r for r in rows if r]


# ---------- CEX perpetuals ----------

def _binance_like(session, venue, vtype, host):
    prem = _get(session, f"{host}/fapi/v1/premiumIndex")
    info = _get(session, f"{host}/fapi/v1/fundingInfo")
    fi = {x["symbol"]: x.get("fundingIntervalHours", 8) for x in info}
    tk = {x["symbol"]: _f(x.get("quoteVolume"), 0) for x in _get(session, f"{host}/fapi/v1/ticker/24hr")}
    rows = []
    for x in prem:
        s = x["symbol"]
        if not s.endswith("USDT") or "_" in s:
            continue
        rows.append(_quote(
            venue=venue, vtype=vtype, raw=s, base=s[:-4], price=_f(x.get("markPrice")),
            ptype="mark", fr=_f(x.get("lastFundingRate")), interval_h=_f(fi.get(s, 8), 8),
            vol=tk.get(s, 0), next_funding_ms=_f(x.get("nextFundingTime")),
        ))
    return _keep(rows)


def fetch_binance(session):
    # fapi.binance.com returns 451 from some regions. www.binance.com serves the same paths.
    last = None
    for host in ("https://fapi.binance.com", "https://www.binance.com"):
        try:
            rows = _binance_like(session, "Binance", "CEX", host)
            if rows:
                return FetchOutcome(rows)
        except Exception as e:
            last = e
    if last:
        raise last
    return FetchOutcome([], "바이낸스 시세가 비어 있습니다")


def fetch_aster(session):
    return FetchOutcome(_binance_like(session, "Aster", "DEX", "https://fapi.asterdex.com"))


# Symbols seen on any venue. Used when Bybit's REST host is geo-blocked and we
# have to subscribe on the public websocket, which needs a symbol list.
SYMBOL_HINTS: set[str] = set()


def _bybit_rest(session):
    info = {}
    cur = ""
    while True:
        j = _get(session, "https://api.bybit.com/v5/market/instruments-info",
                 params={"category": "linear", "limit": 1000, "cursor": cur})
        for x in j["result"]["list"]:
            info[x["symbol"]] = x
        cur = j["result"].get("nextPageCursor") or ""
        if not cur:
            break
    rows = []
    for x in _get(session, "https://api.bybit.com/v5/market/tickers", params={"category": "linear"})["result"]["list"]:
        s = x["symbol"]
        i = info.get(s)
        if not s.endswith("USDT") or not i or i.get("status") != "Trading" or i.get("contractType") != "LinearPerpetual":
            continue
        iv = (_f(i.get("fundingInterval")) or 480) / 60
        rows.append(_quote(
            venue="Bybit", vtype="CEX", raw=s, base=s[:-4], price=_f(x.get("markPrice")),
            ptype="mark", fr=_f(x.get("fundingRate")), interval_h=iv, vol=_f(x.get("turnover24h"), 0),
            next_funding_ms=_f(x.get("nextFundingTime")),
        ))
    return _keep(rows)


def _bybit_symbols(session):
    symbols = {s for s in SYMBOL_HINTS if s.endswith("USDT") and "_" not in s}
    try:
        prem = _get(session, "https://www.binance.com/fapi/v1/premiumIndex")
        for x in prem:
            s = x.get("symbol") or ""
            if s.endswith("USDT") and "_" not in s:
                symbols.add(s)
    except Exception:
        pass
    return sorted(symbols)


def _bybit_absorb(ss, buf, state, window):
    """Fold snapshots and deltas into ``state`` until ``window`` seconds pass with no frame."""
    end = time.time() + window
    while time.time() < end:
        ss.settimeout(max(0.01, end - time.time()))
        try:
            op, data, buf = wsutil.recv(ss, buf)
        except TimeoutError:
            break
        if op == 9:
            wsutil.pong(ss, data)
            continue
        if op != 1 or not data:
            continue
        try:
            msg = json.loads(data)
        except json.JSONDecodeError:
            continue
        kind = msg.get("type")
        if kind not in ("snapshot", "delta"):
            continue
        d = msg.get("data") or {}
        sym = d.get("symbol")
        if not sym:
            continue
        if kind == "snapshot":
            state[sym] = d
        else:
            state.setdefault(sym, {"symbol": sym}).update(d)
    return buf


def _bybit_ws(session):
    """Public v5 linear websocket.

    One symbol per subscribe: a missing name makes Bybit reject the whole
    args list. The snapshot carries mark price, funding rate, interval hours
    and 24h turnover.
    """
    symbols = _bybit_symbols(session)
    if not symbols:
        raise RuntimeError("바이빗 웹소켓에 넣을 심볼 목록이 없습니다")
    front = [s for s in ("BTCUSDT", "ETHUSDT", "SOLUSDT", "XRPUSDT", "DOGEUSDT", "1000PEPEUSDT") if s in symbols]
    symbols = front + [s for s in symbols if s not in front]
    ss, buf = wsutil.connect("stream.bybit.com", "/v5/public/linear", "https://www.bybit.com", timeout=20)
    state = {}
    try:
        for i in range(0, len(symbols), 25):
            for sym in symbols[i:i + 25]:
                wsutil.send_text(ss, json.dumps({"op": "subscribe", "args": [f"tickers.{sym}"]}))
            buf = _bybit_absorb(ss, buf, state, 0.12)
        buf = _bybit_absorb(ss, buf, state, 2.0)
    finally:
        try:
            ss.close()
        except Exception:
            pass
    rows = []
    for sym, d in state.items():
        if not sym.endswith("USDT"):
            continue
        iv = _f(d.get("fundingIntervalHour"))
        rows.append(_quote(
            venue="Bybit", vtype="CEX", raw=sym, base=sym[:-4], price=_f(d.get("markPrice")),
            ptype="mark", fr=_f(d.get("fundingRate")), interval_h=iv, vol=_f(d.get("turnover24h"), 0),
            oi=_f(d.get("openInterestValue")), next_funding_ms=_f(d.get("nextFundingTime")),
        ))
    if not rows:
        return FetchOutcome([], "바이빗 웹소켓 스냅샷이 비어 있습니다")
    return FetchOutcome(_keep(rows))


def fetch_bybit(session):
    try:
        rows = _bybit_rest(session)
        if rows:
            return FetchOutcome(rows)
    except Exception as e:
        err = str(e)
        blocked = any(code in err for code in ("403", "451", "CloudFront", "restricted"))
        if not blocked:
            # REST failed for another reason. Still try the public websocket once.
            pass
        try:
            return _bybit_ws(session)
        except Exception as ws_err:
            raise RuntimeError(f"REST {err[:120]} | WS {ws_err}") from ws_err
    return _bybit_ws(session)


def fetch_okx(session):
    tk = {x["instId"]: x for x in _get(session, "https://www.okx.com/api/v5/market/tickers", params={"instType": "SWAP"})["data"]}
    mk = {x["instId"]: _f(x.get("markPx")) for x in _get(session, "https://www.okx.com/api/v5/public/mark-price", params={"instType": "SWAP"})["data"]}
    fr = {x["instId"]: x for x in _get(session, "https://www.okx.com/api/v5/public/funding-rate", params={"instId": "ANY"})["data"]}
    rows = []
    for k, x in tk.items():
        if not k.endswith("-USDT-SWAP"):
            continue
        fx = fr.get(k)
        fv = iv = None
        if fx:
            fv = _f(fx.get("fundingRate"))
            a, b = _f(fx.get("fundingTime")), _f(fx.get("nextFundingTime"))
            iv = round((b - a) / 3.6e6, 2) if a and b else None
        last = _f(x.get("last"))
        mark = mk.get(k)
        rows.append(_quote(
            venue="OKX", vtype="CEX", raw=k, base=k.split("-")[0], price=mark or last,
            ptype="mark" if mark else "last", fr=fv, interval_h=iv,
            vol=(_f(x.get("volCcy24h"), 0) or 0) * (last or 0),
            next_funding_ms=_f(fx.get("nextFundingTime")) if fx else None,
        ))
    return FetchOutcome(_keep(rows))


def fetch_bitget(session):
    fr = {x["symbol"]: x for x in _get(session, "https://api.bitget.com/api/v2/mix/market/current-fund-rate", params={"productType": "USDT-FUTURES"})["data"]}
    rows = []
    for x in _get(session, "https://api.bitget.com/api/v2/mix/market/tickers", params={"productType": "USDT-FUTURES"})["data"]:
        s = x["symbol"]
        if not s.endswith("USDT"):
            continue
        g = fr.get(s, {})
        rows.append(_quote(
            venue="Bitget", vtype="CEX", raw=s, base=s[:-4], price=_f(x.get("markPrice")),
            ptype="mark", fr=_f(g.get("fundingRate"), _f(x.get("fundingRate"))),
            interval_h=_f(g.get("fundingRateInterval")), vol=_f(x.get("quoteVolume"), 0),
        ))
    return FetchOutcome(_keep(rows))


def fetch_gate(session):
    tk = {x["contract"]: _f(x.get("volume_24h_quote"), 0) for x in _get(session, "https://api.gateio.ws/api/v4/futures/usdt/tickers")}
    rows = []
    for x in _get(session, "https://api.gateio.ws/api/v4/futures/usdt/contracts"):
        if x.get("status") != "trading" or x.get("in_delisting") or x.get("type") != "direct":
            continue
        n = x["name"]
        rows.append(_quote(
            venue="Gate", vtype="CEX", raw=n, base=n.split("_")[0], price=_f(x.get("mark_price")),
            ptype="mark", fr=_f(x.get("funding_rate")),
            interval_h=(x.get("funding_interval") or 28800) / 3600, vol=tk.get(n, 0),
        ))
    return FetchOutcome(_keep(rows))


def fetch_mexc(session):
    fr = {x["symbol"]: x for x in _get(session, "https://contract.mexc.com/api/v1/contract/funding_rate")["data"]}
    rows = []
    data = _get(session, "https://contract.mexc.com/api/v1/contract/ticker")["data"]
    for x in data:
        s = x["symbol"]
        if not s.endswith("_USDT"):
            continue
        g = fr.get(s, {})
        rows.append(_quote(
            venue="MEXC", vtype="CEX", raw=s, base=s[:-5],
            price=_f(x.get("fairPrice")) or _f(x.get("lastPrice")),
            ptype="mark", fr=_f(x.get("fundingRate")), interval_h=_f(g.get("collectCycle")),
            vol=_f(x.get("amount24"), 0),
        ))
    return FetchOutcome(_keep(rows))


def fetch_bingx(session):
    tk = {x["symbol"]: _f(x.get("quoteVolume"), 0) for x in _get(session, "https://open-api.bingx.com/openApi/swap/v2/quote/ticker")["data"]}
    rows = []
    for x in _get(session, "https://open-api.bingx.com/openApi/swap/v2/quote/premiumIndex")["data"]:
        s = x["symbol"]
        if not s.endswith("-USDT"):
            continue
        rows.append(_quote(
            venue="BingX", vtype="CEX", raw=s, base=s[:-5], price=_f(x.get("markPrice")),
            ptype="mark", fr=_f(x.get("lastFundingRate")), interval_h=_f(x.get("fundingIntervalHours"), 8),
            vol=tk.get(s, 0),
        ))
    return FetchOutcome(_keep(rows))


def fetch_kucoin(session):
    rows = []
    for x in _get(session, "https://api-futures.kucoin.com/api/v1/contracts/active")["data"]:
        if x.get("quoteCurrency") != "USDT" or x.get("isInverse") or x.get("status") != "Open" or x.get("type") != "FFWCSX":
            continue
        b = x["baseCurrency"]
        b = "BTC" if b == "XBT" else b
        rows.append(_quote(
            venue="KuCoin", vtype="CEX", raw=x["symbol"], base=b, price=_f(x.get("markPrice")),
            ptype="mark", fr=_f(x.get("fundingFeeRate")),
            interval_h=(x.get("fundingRateGranularity") or 28800000) / 3.6e6,
            vol=_f(x.get("turnoverOf24h"), 0),
        ))
    return FetchOutcome(_keep(rows))


def fetch_htx(session):
    ci = {x["contract_code"]: x for x in _get(session, "https://api.hbdm.com/linear-swap-api/v1/swap_contract_info")["data"]}
    fr = {x["contract_code"]: x for x in _get(session, "https://api.hbdm.com/linear-swap-api/v1/swap_batch_funding_rate")["data"]}
    rows = []
    for x in _get(session, "https://api.hbdm.com/linear-swap-ex/market/detail/batch_merged")["ticks"]:
        c = x["contract_code"]
        if c not in ci or ci[c].get("contract_status") != 1 or not c.endswith("-USDT"):
            continue
        g = fr.get(c, {})
        ft = _f(g.get("funding_time"))
        # Bulk endpoint has no interval. Treat 00/08/16 UTC settlements as 8h.
        iv = 8 if ft and (int(ft / 1000) % 28800 == 0) else None
        rows.append(_quote(
            venue="HTX", vtype="CEX", raw=c, base=c[:-5], price=_f(x.get("close")),
            ptype="last", fr=_f(g.get("funding_rate")), interval_h=iv, vol=_f(x.get("trade_turnover"), 0),
        ))
    return FetchOutcome(_keep(rows))


# ---------- DEX perpetuals ----------

def fetch_hyperliquid(session):
    meta, ctx = _post(session, "https://api.hyperliquid.xyz/info", {"type": "metaAndAssetCtxs"})
    rows = []
    for u, c in zip(meta["universe"], ctx):
        if u.get("isDelisted"):
            continue
        n = u["name"]
        mh = None
        base = n
        # Lowercase k is Hyperliquid's 1000x prefix (kPEPE). KAITO stays KAITO.
        if len(n) > 1 and n[0] == "k" and n[1].isupper():
            mh = 1000
            base = n[1:]
        mark = _f(c.get("markPx"))
        oi = _f(c.get("openInterest"), 0) or 0
        rows.append(_quote(
            venue="Hyperliquid", vtype="DEX", raw=n, base=base, price=mark, ptype="mark",
            fr=_f(c.get("funding")), interval_h=1, vol=_f(c.get("dayNtlVlm"), 0),
            oi=(oi * mark) if mark else None, mult_hint=mh,
        ))
    return FetchOutcome(_keep(rows))


def fetch_dydx(session):
    rows = []
    markets = _get(session, "https://indexer.dydx.trade/v4/perpetualMarkets")["markets"]
    for k, x in markets.items():
        if x.get("status") != "ACTIVE":
            continue
        px = _f(x.get("oraclePrice"))
        oi = _f(x.get("openInterest"), 0) or 0
        rows.append(_quote(
            venue="dYdX", vtype="DEX", raw=k, base=k.split("-")[0], price=px, ptype="oracle",
            fr=_f(x.get("nextFundingRate")), interval_h=1, vol=_f(x.get("volume24H"), 0),
            oi=(oi * px) if px else None,
        ))
    return FetchOutcome(_keep(rows))


def fetch_lighter(session):
    fr = {
        x["symbol"]: x["rate"]
        for x in _get(session, "https://mainnet.zklighter.elliot.ai/api/v1/funding-rates")["funding_rates"]
        if x.get("exchange") == "lighter"
    }
    rows = []
    for x in _get(session, "https://mainnet.zklighter.elliot.ai/api/v1/orderBookDetails")["order_book_details"]:
        if x.get("market_type") != "perp" or x.get("status") != "active":
            continue
        s = x["symbol"]
        # This funding-rates payload is already on an 8h scale.
        rows.append(_quote(
            venue="Lighter", vtype="DEX", raw=s, base=s, price=_f(x.get("mark_price")), ptype="mark",
            fr=_f(fr.get(s)), interval_h=8, vol=_f(x.get("daily_quote_token_volume"), 0),
            oi=_f(x.get("open_interest_usd")),
        ))
    return FetchOutcome(_keep(rows))


def fetch_paradex(session):
    rows = []
    for x in _get(session, "https://api.prod.paradex.trade/v1/markets/summary", params={"market": "ALL"})["results"]:
        s = x["symbol"]
        if not s.endswith("-USD-PERP"):
            continue
        rows.append(_quote(
            venue="Paradex", vtype="DEX", raw=s, base=s.split("-")[0], price=_f(x.get("mark_price")),
            ptype="mark", fr=_f(x.get("funding_rate")),
            interval_h=(_f(x.get("funding_interval_minutes")) or 480) / 60,
            vol=_f(x.get("volume_24h"), 0),
        ))
    return FetchOutcome(_keep(rows))


def fetch_aevo(session):
    markets = [x for x in _get(session, "https://api.aevo.xyz/markets")
               if x.get("instrument_type") == "PERPETUAL" and x.get("is_active")]

    def one(m):
        s = _session()
        try:
            fr = _f(_get(s, "https://api.aevo.xyz/funding", params={"instrument_name": m["instrument_name"]}).get("funding_rate"))
        except Exception:
            fr = None
        try:
            st = _get(s, "https://api.aevo.xyz/statistics", params={
                "asset": m["underlying_asset"], "instrument_type": "PERPETUAL", "end_time": 0,
            })
            vol = _f(st.get("daily_volume"), 0)
        except Exception:
            vol = 0
        return _quote(
            venue="Aevo", vtype="DEX", raw=m["instrument_name"], base=m["underlying_asset"],
            price=_f(m.get("mark_price")), ptype="mark", fr=fr, interval_h=1, vol=vol or 0,
        )

    rows = []
    with ThreadPoolExecutor(max_workers=8) as pool:
        for row in pool.map(one, markets):
            if row:
                rows.append(row)
    return FetchOutcome(rows)


def fetch_extended(session):
    rows = []
    for x in _get(session, "https://api.starknet.extended.exchange/api/v1/info/markets")["data"]:
        if x.get("type") != "PERPETUAL" or x.get("status") != "ACTIVE":
            continue
        st = x.get("marketStats") or {}
        base = x.get("assetName") or x["name"].split("-")[0]
        rows.append(_quote(
            venue="Extended", vtype="DEX", raw=x["name"], base=base, price=_f(st.get("markPrice")),
            ptype="mark", fr=_f(st.get("fundingRate")), interval_h=1,
            vol=_f(st.get("dailyVolume"), 0), oi=_f(st.get("openInterest")),
        ))
    return FetchOutcome(_keep(rows))


def fetch_backpack(session):
    tk = {x["symbol"]: _f(x.get("quoteVolume"), 0) for x in _get(session, "https://api.backpack.exchange/api/v1/tickers")}
    rows = []
    for x in _get(session, "https://api.backpack.exchange/api/v1/markPrices"):
        s = x["symbol"]
        if not s.endswith("_PERP"):
            continue
        rows.append(_quote(
            venue="Backpack", vtype="DEX", raw=s, base=s.split("_")[0], price=_f(x.get("markPrice")),
            ptype="mark", fr=_f(x.get("fundingRate")), interval_h=1, vol=tk.get(s, 0),
        ))
    return FetchOutcome(_keep(rows))


def fetch_pacifica(session):
    rows = []
    for x in _get(session, "https://api.pacifica.fi/api/v1/info/prices")["data"]:
        mk = _f(x.get("mark"))
        oi = _f(x.get("open_interest"), 0) or 0
        rows.append(_quote(
            venue="Pacifica", vtype="DEX", raw=x["symbol"], base=x["symbol"], price=mk, ptype="mark",
            fr=_f(x.get("funding")), interval_h=1, vol=_f(x.get("volume_24h"), 0),
            oi=(oi * mk) if mk else None,
        ))
    return FetchOutcome(_keep(rows))


def _edgex_contracts(session):
    now = time.time()
    if _EDGE_META["contracts"] and now - _EDGE_META["at"] < 600:
        return _EDGE_META["contracts"]
    j = _get(session, "https://edgex-prod-v2.edgex.exchange/api/v2/public/meta/getMetaData")
    contracts = []
    for c in j["data"]["contractList"]:
        name = c.get("contractName") or ""
        if not c.get("enableDisplay") or not c.get("enableTrade"):
            continue
        if "TEST" in name or not name.endswith("USDC"):
            continue
        contracts.append({
            "id": c["contractId"],
            "name": name,
            "base": name[:-4],
            "interval_h": (_f(c.get("fundingRateIntervalMin")) or 240) / 60,
        })
    _EDGE_META["contracts"] = contracts
    _EDGE_META["at"] = now
    return contracts


def fetch_edgex(session):
    """edgeX v2 public ticker. One contract per request; metadata is cached."""
    contracts = _edgex_contracts(session)
    host = "https://edgex-prod-v2.edgex.exchange"

    def one(c):
        s = _session()
        j = _get(s, f"{host}/api/v2/public/quote/getTicker", params={"contractId": c["id"]})
        data = j.get("data") or []
        if not data:
            return None
        x = data[0]
        mark = _f(x.get("markPrice")) or _f(x.get("oraclePrice")) or _f(x.get("lastPrice"))
        oi = _f(x.get("openInterest"))
        return _quote(
            venue="edgeX", vtype="DEX", raw=c["name"], base=c["base"], price=mark,
            ptype="mark" if _f(x.get("markPrice")) else "last",
            fr=_f(x.get("fundingRate")), interval_h=c["interval_h"],
            vol=_f(x.get("value"), 0), next_funding_ms=_f(x.get("nextFundingTime")),
            oi=(oi * mark) if (oi is not None and mark) else None,
        )

    rows = []
    with ThreadPoolExecutor(max_workers=10) as pool:
        for row in pool.map(one, contracts):
            if row:
                rows.append(row)
    if not rows:
        return FetchOutcome([], "티커 응답이 비어 있습니다")
    return FetchOutcome(rows)


def fetch_drift(session):
    """Legacy Drift data hosts no longer resolve. The on-chain program is paused.
    Velocity (data.velocity.exchange) is a separate deployment and is not labeled Drift.
    """
    errors = []
    for url in ("https://data.api.drift.trade/contracts", "https://dlob.drift.trade/contracts"):
        try:
            r = session.get(url, timeout=(3, 6))
            r.raise_for_status()
            if "json" not in (r.headers.get("content-type") or "") and not r.text.lstrip().startswith(("{", "[")):
                errors.append(f"{url} non-json")
                continue
            return FetchOutcome([], "응답은 왔지만 무기한 시세 파서를 붙이지 못했습니다")
        except Exception as e:
            errors.append(f"{type(e).__name__}")
    return FetchOutcome([], "레거시 Drift 시세 호스트가 응답하지 않습니다 (프로그램 중지, DNS 실패). " + "; ".join(errors)[:140])


# ---------- Domestic KRW spot ----------

def _rate_ok(v):
    return v is not None and 800 <= v <= 4000


def fetch_fx(session=None):
    """KRW per 1 USDT, preferring a domestic USDT/KRW print over a bank USD fix."""
    s = session or _session()
    attempts = []

    def upbit():
        j = _get(s, "https://api.upbit.com/v1/ticker?markets=KRW-USDT")
        return _f(j[0].get("trade_price")), "Upbit", "KRW-USDT", "USDT"

    def bithumb():
        j = _get(s, "https://api.bithumb.com/public/ticker/USDT_KRW")
        return _f(j["data"].get("closing_price")), "Bithumb", "USDT_KRW", "USDT"

    def coinone():
        j = _get(s, "https://api.coinone.co.kr/public/v2/ticker_new/KRW/USDT")
        ticks = j.get("tickers") or []
        last = None
        for t in ticks:
            if str(t.get("target_currency", "")).upper() == "USDT":
                last = _f(t.get("last"))
                break
        if last is None and ticks:
            last = _f(ticks[0].get("last"))
        return last, "Coinone", "USDT/KRW", "USDT"

    def korbit():
        j = _get(s, "https://api.korbit.co.kr/v2/tickers", params={"symbol": "usdt_krw"})
        data = j.get("data") or []
        row = data[0] if data else {}
        return _f(row.get("close")), "Korbit", "usdt_krw", "USDT"

    def frankfurter():
        j = _get(s, "https://api.frankfurter.app/latest", params={"from": "USD", "to": "KRW"})
        return _f((j.get("rates") or {}).get("KRW")), "Frankfurter", "USD/KRW", "USD"

    for fn in (upbit, bithumb, coinone, korbit, frankfurter):
        try:
            rate, source, pair, kind = fn()
            if _rate_ok(rate):
                return {
                    "krw_per_usdt": rate,
                    "source": source,
                    "pair": pair,
                    "kind": kind,
                    "stale": False,
                }
            attempts.append(f"{fn.__name__}:rate {rate}")
        except Exception as e:
            attempts.append(f"{fn.__name__}:{type(e).__name__}")
    raise RuntimeError("환율을 가져오지 못했습니다 (" + "; ".join(attempts)[:180] + ")")


def _fresh(ts_ms, now_ms):
    if not ts_ms:
        return True
    return (now_ms - ts_ms) <= DOMESTIC_MAX_AGE_SEC * 1000


def _span_pct(last, extreme):
    if last is None or extreme is None or extreme == 0:
        return None
    return (last - extreme) / extreme * 100.0


def _domestic(venue, raw, base, price_krw, vol_krw, fx, name_ko="", ts_ms=None, now_ms=None,
              change_pct=None, high_krw=None, low_krw=None, change_basis=""):
    rate = fx["krw_per_usdt"]
    if price_krw is None or price_krw <= 0 or rate <= 0:
        return None
    if now_ms is not None and ts_ms and not _fresh(ts_ms, now_ms):
        return None
    return _quote(
        venue=venue, vtype="DOMESTIC", raw=raw, base=base, price=price_krw / rate,
        ptype="spot", fr=None, interval_h=None, vol=(vol_krw or 0) / rate,
        product="spot", price_krw=price_krw, name_ko=name_ko,
        change_pct=change_pct, high_vs_pct=_span_pct(price_krw, high_krw),
        low_vs_pct=_span_pct(price_krw, low_krw), change_basis=change_basis,
    )


def fetch_upbit(session, fx):
    markets = _get(session, "https://api.upbit.com/v1/market/all", params={"isDetails": "false"})
    names = {}
    krw = []
    for m in markets:
        market = m.get("market") or ""
        if not market.startswith("KRW-"):
            continue
        base = market.split("-", 1)[1]
        names[base] = m.get("korean_name") or ""
        krw.append(market)
    # Comma must stay a comma; requests would percent-encode params.
    url = "https://api.upbit.com/v1/ticker?markets=" + ",".join(krw)
    tickers = _get(session, url)
    now_ms = time.time() * 1000
    rows = []
    skipped = 0
    for x in tickers:
        market = x.get("market") or ""
        base = market.split("-", 1)[-1]
        ts = _f(x.get("trade_timestamp"))
        last = _f(x.get("trade_price"))
        chg = _f(x.get("signed_change_rate"))
        row = _domestic(
            "Upbit", market, base, last, _f(x.get("acc_trade_price_24h"), 0),
            fx, names.get(base, ""), ts_ms=ts, now_ms=now_ms,
            change_pct=(chg * 100.0) if chg is not None else None,
            high_krw=_f(x.get("high_price")), low_krw=_f(x.get("low_price")),
            change_basis="prev",
        )
        if row:
            rows.append(row)
        elif ts and not _fresh(ts, now_ms):
            skipped += 1
    note = f"체결 {skipped}종목은 6시간보다 오래되어 제외" if skipped else ""
    return FetchOutcome(rows, note if not rows else "")


def fetch_bithumb(session, fx):
    j = _get(session, "https://api.bithumb.com/public/ticker/ALL_KRW")
    rows = []
    for base, x in (j.get("data") or {}).items():
        if not isinstance(x, dict) or "closing_price" not in x:
            continue
        last = _f(x.get("closing_price"))
        row = _domestic(
            "Bithumb", f"{base}_KRW", base, last,
            _f(x.get("acc_trade_value_24H"), 0), fx,
            change_pct=_f(x.get("fluctate_rate_24H")),
            high_krw=_f(x.get("max_price")), low_krw=_f(x.get("min_price")),
            change_basis="prev",
        )
        if row:
            rows.append(row)
    return FetchOutcome(rows)


def fetch_coinone(session, fx):
    j = _get(session, "https://api.coinone.co.kr/public/v2/ticker_new/KRW")
    now_ms = time.time() * 1000
    rows = []
    skipped = 0
    for x in j.get("tickers") or []:
        if str(x.get("quote_currency", "")).upper() != "KRW":
            continue
        base = str(x.get("target_currency") or "").upper()
        if not base:
            continue
        ts = _f(x.get("timestamp"))
        last = _f(x.get("last"))
        first = _f(x.get("first"))
        chg = ((last - first) / first * 100.0) if last and first else None
        row = _domestic(
            "Coinone", f"{base}-KRW", base, last, _f(x.get("quote_volume"), 0),
            fx, ts_ms=ts, now_ms=now_ms,
            change_pct=chg, high_krw=_f(x.get("high")), low_krw=_f(x.get("low")),
            change_basis="open",
        )
        if row:
            rows.append(row)
        elif ts and not _fresh(ts, now_ms):
            skipped += 1
    if not rows and skipped:
        return FetchOutcome([], f"최근 체결이 6시간보다 오래된 종목만 {skipped}개")
    return FetchOutcome(rows)


def fetch_korbit(session, fx):
    j = _get(session, "https://api.korbit.co.kr/v2/tickers", params={"quote": "krw"})
    now_ms = time.time() * 1000
    rows = []
    skipped = 0
    for x in j.get("data") or []:
        sym = str(x.get("symbol") or "")
        if not sym.endswith("_krw"):
            continue
        base = sym[:-4].upper()
        ts = _f(x.get("lastTradedAt"))
        last = _f(x.get("close"))
        row = _domestic(
            "Korbit", sym, base, last, _f(x.get("quoteVolume"), 0),
            fx, ts_ms=ts, now_ms=now_ms,
            change_pct=_f(x.get("priceChangePercent")),
            high_krw=_f(x.get("high")), low_krw=_f(x.get("low")),
            change_basis="prev",
        )
        if row:
            rows.append(row)
        elif ts and not _fresh(ts, now_ms):
            skipped += 1
    if not rows:
        return FetchOutcome([], "최근 6시간 내 체결이 없습니다")
    return FetchOutcome(rows)


def fetch_gopax(session, fx):
    data = _get(session, "https://api.gopax.co.kr/tickers")
    now_ms = time.time() * 1000
    rows = []
    newest = 0.0
    for x in data:
        pair = str(x.get("tradingPairName") or "")
        if not pair.endswith("-KRW"):
            continue
        ts = _f(x.get("lastTraded")) or 0
        newest = max(newest, ts)
        base = pair.split("-")[0]
        row = _domestic(
            "Gopax", pair, base, _f(x.get("last")), _f(x.get("quoteVolume"), 0),
            fx, ts_ms=ts, now_ms=now_ms,
        )
        if row:
            rows.append(row)
    if rows:
        return FetchOutcome(rows)
    if newest:
        age_h = max(0, (now_ms - newest) / 3.6e6)
        return FetchOutcome([], f"가장 최근 체결이 {age_h:.0f}시간 전입니다. 오래된 시세라 갭에서 제외했습니다")
    return FetchOutcome([], "체결 시각이 있는 KRW 시세가 없습니다")


VENUES = [
    # name, vtype, product, needs_fx, fn
    ("Binance", "CEX", "perp", False, fetch_binance),
    ("Bybit", "CEX", "perp", False, fetch_bybit),
    ("OKX", "CEX", "perp", False, fetch_okx),
    ("Bitget", "CEX", "perp", False, fetch_bitget),
    ("Gate", "CEX", "perp", False, fetch_gate),
    ("MEXC", "CEX", "perp", False, fetch_mexc),
    ("BingX", "CEX", "perp", False, fetch_bingx),
    ("KuCoin", "CEX", "perp", False, fetch_kucoin),
    ("HTX", "CEX", "perp", False, fetch_htx),
    ("Hyperliquid", "DEX", "perp", False, fetch_hyperliquid),
    ("dYdX", "DEX", "perp", False, fetch_dydx),
    ("Aster", "DEX", "perp", False, fetch_aster),
    ("Lighter", "DEX", "perp", False, fetch_lighter),
    ("Paradex", "DEX", "perp", False, fetch_paradex),
    ("Aevo", "DEX", "perp", False, fetch_aevo),
    ("Extended", "DEX", "perp", False, fetch_extended),
    ("Backpack", "DEX", "perp", False, fetch_backpack),
    ("Pacifica", "DEX", "perp", False, fetch_pacifica),
    ("edgeX", "DEX", "perp", False, fetch_edgex),
    ("Drift", "DEX", "perp", False, fetch_drift),
    ("Upbit", "DOMESTIC", "spot", True, fetch_upbit),
    ("Bithumb", "DOMESTIC", "spot", True, fetch_bithumb),
    ("Coinone", "DOMESTIC", "spot", True, fetch_coinone),
    ("Korbit", "DOMESTIC", "spot", True, fetch_korbit),
    ("Gopax", "DOMESTIC", "spot", True, fetch_gopax),
]


def _run_one(spec, fx):
    name, vtype, product, needs_fx, fn = spec
    t0 = time.time()
    if needs_fx and not fx:
        return {
            "venue": name, "vtype": vtype, "product": product, "ok": False, "stale": False,
            "rows": [], "error": "환율이 없어 원화를 달러로 바꾸지 못했습니다", "secs": 0.0, "age_sec": None,
        }
    last = None
    for attempt in range(2):
        session = _session()
        try:
            outcome = fn(session, fx) if needs_fx else fn(session)
            return {
                "venue": name, "vtype": vtype, "product": product, "ok": outcome.ok,
                "stale": False, "rows": outcome.rows, "error": outcome.error,
                "secs": round(time.time() - t0, 1), "age_sec": 0 if outcome.rows else None,
            }
        except Exception as e:
            last = e
            if attempt == 0:
                time.sleep(1.2)
    return {
        "venue": name, "vtype": vtype, "product": product, "ok": False, "stale": False,
        "rows": [], "error": str(last)[:200], "secs": round(time.time() - t0, 1), "age_sec": None,
    }


def collect_once(fx_cache: dict | None = None) -> dict:
    """Fetch every venue once. ``fx_cache`` may hold the previous good FX rate."""
    fx_cache = fx_cache if fx_cache is not None else {}
    fx = None
    fx_error = ""
    try:
        fx = fetch_fx()
        fx_cache.clear()
        fx_cache.update(fx)
        fx_cache["fetched_at"] = time.time()
    except Exception as e:
        fx_error = str(e)[:200]
        prev = fx_cache.get("krw_per_usdt")
        age = time.time() - fx_cache.get("fetched_at", 0)
        if _f(prev) and age < 15 * 60:
            fx = dict(fx_cache)
            fx["stale"] = True
            fx["error"] = fx_error
        else:
            fx = None

    results = []
    with ThreadPoolExecutor(max_workers=10) as pool:
        futs = [pool.submit(_run_one, spec, fx) for spec in VENUES]
        for fut in as_completed(futs):
            results.append(fut.result())
    order = {name: i for i, (name, *_) in enumerate(VENUES)}
    results.sort(key=lambda r: order.get(r["venue"], 99))
    for v in results:
        for row in v["rows"]:
            raw = str(row.get("raw_symbol") or "")
            base = str(row.get("base") or "")
            if raw.endswith("USDT") and raw.isalnum():
                SYMBOL_HINTS.add(raw)
            if base.isalnum():
                SYMBOL_HINTS.add(base.upper() + "USDT")
    if fx is None:
        fx = {"krw_per_usdt": None, "source": "", "pair": "", "kind": "", "stale": False, "error": fx_error}
    try:
        indicators, ratios = fetch_market_strip(_session())
    except Exception:
        indicators, ratios = [], []
    return {"venues": results, "fx": fx, "indicators": indicators, "long_short": ratios}


_STRIP_CACHE = {"items": [], "ratios": []}


def fetch_market_strip(session):
    """Public Yahoo daily marks and Binance account long/short. Cached on failure."""
    specs = (
        ("BTC", "BTC-USD", "달러"),
        ("달러/원", "KRW=X", "원"),
        ("나스닥", "^IXIC", ""),
        ("S&P 500", "^GSPC", ""),
        ("코스피", "^KS11", ""),
        ("코스닥", "^KQ11", ""),
        ("금", "GC=F", "달러"),
    )
    items = []
    for label, symbol, unit in specs:
        try:
            j = _get(session, "https://query1.finance.yahoo.com/v8/finance/chart/" + quote(symbol, safe=""),
                     params={"interval": "1d", "range": "5d"})
            meta = j["chart"]["result"][0]["meta"]
            price = _f(meta.get("regularMarketPrice"))
            prev = _f(meta.get("chartPreviousClose") or meta.get("previousClose"))
            chg = ((price - prev) / prev * 100.0) if price and prev else None
            items.append({"label": label, "price": price, "change_pct": chg, "unit": unit, "source": "Yahoo"})
        except Exception as e:
            items.append({"label": label, "price": None, "change_pct": None, "unit": unit, "source": "Yahoo", "error": str(e)[:80]})
    ratios = []
    for sym in ("BTCUSDT", "ETHUSDT"):
        try:
            j = _get(session, "https://www.binance.com/futures/data/globalLongShortAccountRatio",
                     params={"symbol": sym, "period": "5m", "limit": 1})
            row = j[0] if isinstance(j, list) and j else {}
            ratios.append({
                "symbol": sym.replace("USDT", ""),
                "long_pct": (_f(row.get("longAccount")) or 0) * 100.0,
                "short_pct": (_f(row.get("shortAccount")) or 0) * 100.0,
                "ratio": _f(row.get("longShortRatio")),
                "source": "Binance",
            })
        except Exception:
            continue
    if any(i.get("price") for i in items):
        _STRIP_CACHE["items"] = items
        _STRIP_CACHE["ratios"] = ratios
    return _STRIP_CACHE["items"], _STRIP_CACHE["ratios"]
