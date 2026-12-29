"""Normalize symbols and rank price / funding gaps.

The rules match the batch prototype:

* Strip 1000 / 10000 / 100000 / 1000000 / 1M prefixes and lowercase ``k``
  kilo prefixes (kPEPE = 1000 PEPE). ``KAITO`` is left alone.
* XBT -> BTC. Price used for gaps is price / multiplier.
* A venue under ``min_vol`` USD of 24h notional is left out of rankings.
* A liquid price that is a power of ten away from the coin's liquid median
  (within 5%) is a unit mismatch and is left out of rankings.
* Price gap is (max - min) / min. When it is above ``suspect_gap`` percent and
  a clear majority of venues agree with each other, only the venues that
  disagree are left out (flag "튀는 가격"). Without a clear majority the coin is
  listed as a suspected ticker collision instead of a ranking row.
* Funding is scaled to an 8h percent: raw * 8 / interval_hours * 100.
  Simple APR is that 8h percent times 3 * 365.
* CEX-vs-DEX gap uses only CEX and DEX legs (domestic spot is not a side).
* Domestic spot has no funding. It enters the all-venue price gap and a
  separate kimchi premium versus the median overseas price.
* Funding rankings use perpetual venues only. A domestic print cannot by
  itself push a coin into the funding suspect bucket; that bucket follows
  the overseas (CEX+DEX) price gap, which is the prototype rule when every
  venue is a perpetual.
"""
from __future__ import annotations

import math
import re
import statistics
from collections import defaultdict

_PREFIX = re.compile(r"^(1000000|100000|10000|1000|1M)(?=[A-Z])")
_KILO = re.compile(r"^k(?=[A-Z])")


def normalize_symbol(base, hint=None) -> tuple[str, float]:
    b = str(base).strip()
    mult = 1.0
    if _KILO.match(b):
        mult = 1000.0
        b = b[1:]
    b = b.upper()
    mm = _PREFIX.match(b)
    if mm:
        token = mm.group(1)
        mult = max(mult, 1e6 if token in ("1M", "1000000") else float(token))
        b = b[len(token):]
    h = _f(hint)
    if h is not None and h > 0:
        mult = max(mult, h)
    if b == "XBT":
        b = "BTC"
    return b, mult


def _ms(x):
    v = _f(x)
    if v is None:
        return None
    if v < 1e11:
        return None
    if v < 1e12:
        v *= 1000.0
    return v


def _f(x):
    if x is None or x is False:
        return None
    if isinstance(x, str) and not x.strip():
        return None
    try:
        v = float(x)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(v):
        return None
    return v


def _num(x):
    v = _f(x)
    return v


def prepare(quotes: list[dict], min_vol: float) -> list[dict]:
    """Copy quotes into normalized rows. Drops non-positive prices."""
    rows = []
    for q in quotes:
        price = _f(q.get("price"))
        if price is None or price <= 0:
            continue
        coin, mult = normalize_symbol(q.get("base"), q.get("mult_hint"))
        if not coin:
            continue
        price_n = price / mult
        if not math.isfinite(price_n) or price_n <= 0:
            continue
        vol = _f(q.get("vol24h_usd")) or 0.0
        interval = _f(q.get("interval_h"))
        raw_f = _f(q.get("funding_raw"))
        f8 = apr = None
        if raw_f is not None and interval is not None and interval > 0:
            f8 = raw_f * 8.0 / interval * 100.0
            apr = f8 * 3.0 * 365.0
        stale = bool(q.get("stale"))
        rows.append({
            "venue": q.get("venue") or "",
            "vtype": q.get("vtype") or "",
            "product": q.get("product") or ("spot" if q.get("vtype") == "DOMESTIC" else "perp"),
            "raw_symbol": q.get("raw_symbol") or "",
            "base": q.get("base") or "",
            "coin": coin,
            "name_ko": q.get("name_ko") or "",
            "price": price,
            "price_n": price_n,
            "price_krw": _f(q.get("price_krw")),
            "price_type": q.get("price_type") or "",
            "mult": mult,
            "funding_raw": raw_f,
            "interval_h": interval,
            "f8_pct": f8,
            "f_apr_pct": apr,
            "vol24h_usd": vol,
            "oi_usd": _f(q.get("oi_usd")),
            "liquid": (not stale) and vol >= min_vol,
            "stale": stale,
            "flag": "",
            "next_funding_ms": _ms(q.get("next_funding_ms")),
            "change_pct": _f(q.get("change_pct")),
            "high_vs_pct": _f(q.get("high_vs_pct")),
            "low_vs_pct": _f(q.get("low_vs_pct")),
            "change_basis": q.get("change_basis") or "",
        })
    return rows


def _unit_flag(price, median):
    if median is None or median <= 0 or price <= 0:
        return ""
    ratio = price / median
    k = round(math.log10(ratio))
    if k != 0 and abs(ratio / (10 ** k) - 1) < 0.05:
        return f"unit_x10^{k}"
    return ""


def apply_unit_flags(rows: list[dict]) -> list[dict]:
    """Flag liquid rows whose price is ~10^k times the coin median. Returns them."""
    buckets: dict[str, list[float]] = defaultdict(list)
    for r in rows:
        if r["liquid"]:
            buckets[r["coin"]].append(r["price_n"])
    medians = {c: statistics.median(vs) for c, vs in buckets.items() if vs}
    flagged = []
    for r in rows:
        if not r["liquid"]:
            r["flag"] = ""
            continue
        flag = _unit_flag(r["price_n"], medians.get(r["coin"]))
        r["flag"] = flag
        if flag:
            r["liquid"] = False
            flagged.append(r)
    return flagged


def _spread_pct(rows) -> float:
    prices = [r["price_n"] for r in rows]
    return (max(prices) - min(prices)) / min(prices) * 100.0


def _n_venues(rows) -> int:
    return len({r["venue"] for r in rows})


def _majority(rows: list[dict], limit_pct: float):
    """The one price window (max/min within limit) holding over half the venues, else None.

    Two equally large windows mean nobody can tell which side is right.
    """
    srt = sorted(rows, key=lambda r: r["price_n"])
    best, best_n, tie = None, 0, False
    j = 0
    prev_j = 0
    for i in range(len(srt)):
        j = max(j, i)
        while j < len(srt) and (srt[j]["price_n"] - srt[i]["price_n"]) / srt[i]["price_n"] * 100.0 <= limit_pct:
            j += 1
        if j == prev_j:
            continue  # contained in the previous window
        prev_j = j
        n = _n_venues(srt[i:j])
        if n > best_n:
            best, best_n, tie = srt[i:j], n, False
        elif n == best_n:
            tie = True
    if best is None or tie or best_n < 2 or best_n * 2 <= _n_venues(rows):
        return None
    return best


def _outliers(rows: list[dict], limit_pct: float) -> list[dict]:
    """Rows to leave out so one bad venue does not hide the whole coin.

    Overseas venues are settled among themselves first, so a real domestic
    premium can never vote the overseas prices out.
    """
    if len(rows) < 3 or _spread_pct(rows) <= limit_pct:
        return []
    dropped = []
    overseas = [r for r in rows if r["vtype"] != "DOMESTIC"]
    settled = True
    if len(overseas) >= 2 and _spread_pct(overseas) > limit_pct:
        kept = _majority(overseas, limit_pct)
        if kept is None:
            settled = False
        else:
            ids = {id(r) for r in kept}
            dropped = [r for r in overseas if id(r) not in ids]
    gone = {id(r) for r in dropped}
    rest = [r for r in rows if id(r) not in gone]
    if _spread_pct(rest) <= limit_pct:
        return dropped
    kept = _majority(rest, limit_pct)
    if kept is None:
        return dropped
    ids = {id(r) for r in kept}
    extra = [r for r in rest if id(r) not in ids]
    if settled and any(r["vtype"] != "DOMESTIC" for r in extra):
        return dropped
    if not settled and not any(r["vtype"] != "DOMESTIC" for r in kept):
        return dropped
    return dropped + extra


def apply_outlier_flags(rows: list[dict], limit_pct: float) -> list[dict]:
    flagged = []
    for group in _group([r for r in rows if r["liquid"]]).values():
        bad = _outliers(group, limit_pct)
        if not bad:
            continue
        ids = {id(r) for r in bad}
        med = statistics.median([r["price_n"] for r in group if id(r) not in ids])
        for r in bad:
            r["liquid"] = False
            r["flag"] = f"튀는 가격 {(r['price_n'] - med) / med * 100.0:+.0f}%"
            flagged.append(r)
    return flagged


def pair_kind(low_type: str, high_type: str) -> str:
    """hedge: rich leg can be shorted. transfer: the coin has to move. "": neither works."""
    types = (low_type, high_type)
    if "DEX" in types:
        return "" if high_type == "DOMESTIC" else "hedge"
    if "DOMESTIC" in types:
        return "transfer"
    return "hedge"


def venue_pairs(rows: list[dict], min_gap: float, max_gap: float) -> list[dict]:
    """Every usable buy/sell venue pair of one coin, widest first.

    The ranking row only has the cheapest and richest venue. When that pair
    cannot be traded, the next one is here.
    """
    srt = sorted((r for r in rows if r["liquid"]), key=lambda r: r["price_n"])
    out = []
    for i, lo in enumerate(srt):
        for hi in srt[i + 1:]:
            if lo["venue"] == hi["venue"]:
                continue
            gap = (hi["price_n"] - lo["price_n"]) / lo["price_n"] * 100.0
            if gap < min_gap or gap > max_gap:
                continue
            kind = pair_kind(lo["vtype"], hi["vtype"])
            if not kind:
                continue
            out.append({
                "coin": lo["coin"],
                "kind": kind,
                "gap_pct": gap,
                "low_venue": lo["venue"],
                "low_type": lo["vtype"],
                "low_price": lo["price_n"],
                "low_symbol": lo["raw_symbol"],
                "high_venue": hi["venue"],
                "high_type": hi["vtype"],
                "high_price": hi["price_n"],
                "high_symbol": hi["raw_symbol"],
                "min_leg_vol": min(lo["vol24h_usd"], hi["vol24h_usd"]),
            })
    out.sort(key=lambda p: p["gap_pct"], reverse=True)
    return out


def _argmin(rows, key):
    best = rows[0]
    best_v = key(best)
    for r in rows[1:]:
        v = key(r)
        if v < best_v:
            best, best_v = r, v
    return best


def _argmax(rows, key):
    best = rows[0]
    best_v = key(best)
    for r in rows[1:]:
        v = key(r)
        if v > best_v:
            best, best_v = r, v
    return best


def _kimchi(rows: list[dict]) -> dict:
    dom = [r for r in rows if r["vtype"] == "DOMESTIC"]
    overseas = [r for r in rows if r["vtype"] in ("CEX", "DEX")]
    out = {
        "kimchi_pct": None,
        "kimchi_venue": "",
        "kimchi_price": None,
        "kimchi_price_krw": None,
        "overseas_ref": None,
        "n_domestic": len({r["venue"] for r in dom}),
        "n_overseas": len({r["venue"] for r in overseas}),
    }
    if not dom or not overseas:
        return out
    ref = _argmax(dom, lambda r: r["vol24h_usd"])
    med = statistics.median([r["price_n"] for r in overseas])
    if med <= 0:
        return out
    out.update({
        "kimchi_pct": (ref["price_n"] - med) / med * 100.0,
        "kimchi_venue": ref["venue"],
        "kimchi_price": ref["price_n"],
        "kimchi_price_krw": ref["price_krw"],
        "overseas_ref": med,
    })
    return out


def _cexdex_price(rows: list[dict]):
    cex = [r for r in rows if r["vtype"] == "CEX"]
    dex = [r for r in rows if r["vtype"] == "DEX"]
    blank = {
        "cexdex_gap_pct": None,
        "cexdex_buy_venue": "",
        "cexdex_buy_type": "",
        "cexdex_buy_price": None,
        "cexdex_sell_venue": "",
        "cexdex_sell_type": "",
        "cexdex_sell_price": None,
    }
    if not cex or not dex:
        return blank
    # Cheaper leg is the buy, richer leg is the sell. Pick the wider of the
    # two directions (DEX rich vs CEX rich).
    pairs = (
        (_argmax(dex, lambda r: r["price_n"]), _argmin(cex, lambda r: r["price_n"])),
        (_argmax(cex, lambda r: r["price_n"]), _argmin(dex, lambda r: r["price_n"])),
    )
    sell, buy = max(pairs, key=lambda p: (p[0]["price_n"] - p[1]["price_n"]) / p[1]["price_n"])
    gap = (sell["price_n"] - buy["price_n"]) / buy["price_n"] * 100.0
    return {
        "cexdex_gap_pct": gap,
        "cexdex_buy_venue": buy["venue"],
        "cexdex_buy_type": buy["vtype"],
        "cexdex_buy_price": buy["price_n"],
        "cexdex_sell_venue": sell["venue"],
        "cexdex_sell_type": sell["vtype"],
        "cexdex_sell_price": sell["price_n"],
    }


def _price_record(coin: str, rows: list[dict], kimchi: dict, suspect_at: float) -> dict:
    lo = _argmin(rows, lambda r: r["price_n"])
    hi = _argmax(rows, lambda r: r["price_n"])
    gap = (hi["price_n"] - lo["price_n"]) / lo["price_n"] * 100.0
    name = next((r["name_ko"] for r in rows if r.get("name_ko")), "")
    rec = {
        "coin": coin,
        "name_ko": name,
        "n_venues": len({r["venue"] for r in rows}),
        "low_venue": lo["venue"],
        "low_type": lo["vtype"],
        "low_price": lo["price_n"],
        "low_leg_vol": lo["vol24h_usd"],
        "high_venue": hi["venue"],
        "high_type": hi["vtype"],
        "high_price": hi["price_n"],
        "high_leg_vol": hi["vol24h_usd"],
        "gap_pct": gap,
        "suspect": gap > suspect_at,
    }
    rec.update(_cexdex_price(rows))
    rec.update(kimchi)
    return rec


def _as_cexdex_row(rec: dict) -> dict | None:
    if rec["cexdex_gap_pct"] is None:
        return None
    out = dict(rec)
    out["low_venue"] = rec["cexdex_buy_venue"]
    out["low_type"] = rec["cexdex_buy_type"]
    out["low_price"] = rec["cexdex_buy_price"]
    out["high_venue"] = rec["cexdex_sell_venue"]
    out["high_type"] = rec["cexdex_sell_type"]
    out["high_price"] = rec["cexdex_sell_price"]
    out["gap_pct"] = rec["cexdex_gap_pct"]
    out["n_venues"] = 2
    out["suspect"] = False
    return out


def _funding_record(coin: str, rows: list[dict], price_suspect: bool) -> dict | None:
    usable = [r for r in rows if r["f8_pct"] is not None]
    if len({r["venue"] for r in usable}) < 2:
        return None
    hi = _argmax(usable, lambda r: r["f8_pct"])  # short the high funding
    lo = _argmin(usable, lambda r: r["f8_pct"])  # long the low funding
    spread = hi["f8_pct"] - lo["f8_pct"]
    basis = (hi["price_n"] - lo["price_n"]) / lo["price_n"] * 100.0
    name = next((r["name_ko"] for r in rows if r.get("name_ko")), "")
    cex = [r for r in usable if r["vtype"] == "CEX"]
    dex = [r for r in usable if r["vtype"] == "DEX"]
    cd_spread = cd_basis = None
    cd_short = cd_long = ""
    cd_short_type = cd_long_type = ""
    cd_short_f = cd_long_f = None
    cd_short_px = cd_long_px = None
    if cex and dex:
        pairs = (
            (_argmax(dex, lambda r: r["f8_pct"]), _argmin(cex, lambda r: r["f8_pct"])),
            (_argmax(cex, lambda r: r["f8_pct"]), _argmin(dex, lambda r: r["f8_pct"])),
        )
        short, long_ = max(pairs, key=lambda p: p[0]["f8_pct"] - p[1]["f8_pct"])
        cd_spread = short["f8_pct"] - long_["f8_pct"]
        cd_basis = (short["price_n"] - long_["price_n"]) / long_["price_n"] * 100.0
        cd_short, cd_long = short["venue"], long_["venue"]
        cd_short_type, cd_long_type = short["vtype"], long_["vtype"]
        cd_short_f, cd_long_f = short["f8_pct"], long_["f8_pct"]
        cd_short_px, cd_long_px = short["price_n"], long_["price_n"]
    return {
        "coin": coin,
        "name_ko": name,
        "n_venues": len({r["venue"] for r in usable}),
        "short_venue": hi["venue"],
        "short_type": hi["vtype"],
        "short_f8_pct": hi["f8_pct"],
        "short_price": hi["price_n"],
        "long_venue": lo["venue"],
        "long_type": lo["vtype"],
        "long_f8_pct": lo["f8_pct"],
        "long_price": lo["price_n"],
        "spread_8h_pct": spread,
        "spread_apr_pct": spread * 3.0 * 365.0,
        "entry_basis_pct": basis,
        "short_leg_vol": hi["vol24h_usd"],
        "long_leg_vol": lo["vol24h_usd"],
        "min_leg_vol": min(hi["vol24h_usd"], lo["vol24h_usd"]),
        "cexdex_spread_8h_pct": cd_spread,
        "cexdex_entry_basis_pct": cd_basis,
        "cexdex_short": cd_short,
        "cexdex_short_type": cd_short_type,
        "cexdex_short_f8": cd_short_f,
        "cexdex_short_price": cd_short_px,
        "cexdex_long": cd_long,
        "cexdex_long_type": cd_long_type,
        "cexdex_long_f8": cd_long_f,
        "cexdex_long_price": cd_long_px,
        "price_suspect": price_suspect,
    }


def _group(rows: list[dict]) -> dict[str, list[dict]]:
    g: dict[str, list[dict]] = defaultdict(list)
    for r in rows:
        g[r["coin"]].append(r)
    return g


def _split_price(groups, kimchi_by_coin, suspect_at):
    ok, sus = [], []
    for coin, rows in groups.items():
        if len({r["venue"] for r in rows}) < 2:
            continue
        rec = _price_record(coin, rows, kimchi_by_coin.get(coin) or _kimchi([]), suspect_at)
        (sus if rec["suspect"] else ok).append(rec)
    ok.sort(key=lambda r: r["gap_pct"], reverse=True)
    sus.sort(key=lambda r: r["gap_pct"], reverse=True)
    return ok, sus


def analyze(quotes: list[dict], *, min_vol: float, suspect_gap: float, collected_kst: str = "") -> dict:
    rows = prepare(quotes, min_vol)
    names = {}
    for r in rows:
        if r["name_ko"] and r["coin"] not in names:
            names[r["coin"]] = r["name_ko"]
    for r in rows:
        if not r["name_ko"]:
            r["name_ko"] = names.get(r["coin"], "")
    flagged = apply_unit_flags(rows)
    flagged += apply_outlier_flags(rows, suspect_gap)
    liquid = [r for r in rows if r["liquid"]]
    kimchi_by_coin = {c: _kimchi(rs) for c, rs in _group(liquid).items()}

    all_groups = _group(liquid)
    overseas = [r for r in liquid if r["vtype"] in ("CEX", "DEX")]
    ov_groups = _group(overseas)

    price_all, suspects_all = _split_price(all_groups, kimchi_by_coin, suspect_gap)
    price_overseas, suspects_overseas = _split_price(ov_groups, kimchi_by_coin, suspect_gap)

    def cexdex_table(ok_rows):
        out = []
        for rec in ok_rows:
            shaped = _as_cexdex_row(rec)
            if shaped is not None:
                out.append(shaped)
        out.sort(key=lambda r: r["gap_pct"], reverse=True)
        return out

    domestic_rows = []
    for rec in price_all:
        if rec["kimchi_pct"] is None:
            continue
        domestic_rows.append(rec)
    domestic_rows.sort(key=lambda r: abs(r["kimchi_pct"]), reverse=True)

    suspect_coins = {r["coin"] for r in suspects_overseas}
    funding_all = []
    for coin, rs in ov_groups.items():
        rec = _funding_record(coin, rs, coin in suspect_coins)
        if rec is None or rec["price_suspect"]:
            continue
        funding_all.append(rec)
    funding_all.sort(key=lambda r: r["spread_8h_pct"], reverse=True)

    funding_cexdex = []
    for rec in funding_all:
        if rec["cexdex_spread_8h_pct"] is None:
            continue
        shaped = dict(rec)
        shaped["short_venue"] = rec["cexdex_short"]
        shaped["short_type"] = rec["cexdex_short_type"]
        shaped["short_f8_pct"] = rec["cexdex_short_f8"]
        shaped["short_price"] = rec["cexdex_short_price"]
        shaped["long_venue"] = rec["cexdex_long"]
        shaped["long_type"] = rec["cexdex_long_type"]
        shaped["long_f8_pct"] = rec["cexdex_long_f8"]
        shaped["long_price"] = rec["cexdex_long_price"]
        shaped["spread_8h_pct"] = rec["cexdex_spread_8h_pct"]
        shaped["spread_apr_pct"] = rec["cexdex_spread_8h_pct"] * 3.0 * 365.0
        shaped["entry_basis_pct"] = rec["cexdex_entry_basis_pct"]
        shaped["n_venues"] = 2
        funding_cexdex.append(shaped)
    funding_cexdex.sort(key=lambda r: r["spread_8h_pct"], reverse=True)

    # Funding rows hidden because the overseas price gap looks like a collision.
    funding_hidden = []
    for coin, rs in ov_groups.items():
        if coin not in suspect_coins:
            continue
        rec = _funding_record(coin, rs, True)
        if rec is not None:
            funding_hidden.append(rec)

    by_coin: dict[str, list[dict]] = defaultdict(list)
    for r in rows:
        by_coin[r["coin"]].append(r)
    for coin, rs in by_coin.items():
        rs.sort(key=lambda r: r["price_n"])

    return {
        "collected_kst": collected_kst,
        "price_all": price_all,
        "price_overseas": price_overseas,
        "price_cexdex": cexdex_table(price_overseas),
        "price_domestic": domestic_rows,
        "funding_all": funding_all,
        "funding_cexdex": funding_cexdex,
        "funding_hidden": funding_hidden,
        "suspects_all": suspects_all,
        "suspects_overseas": suspects_overseas,
        "unit_flags": [
            {
                "coin": r["coin"],
                "name_ko": r["name_ko"],
                "venue": r["venue"],
                "vtype": r["vtype"],
                "raw_symbol": r["raw_symbol"],
                "price_n": r["price_n"],
                "flag": r["flag"],
                "vol24h_usd": r["vol24h_usd"],
            }
            for r in flagged
        ],
        "by_coin": by_coin,
        "names": names,
        "n_quotes": len(rows),
    }
