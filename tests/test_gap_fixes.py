import json
import shutil
import subprocess
import random
import unittest
from pathlib import Path

from app.analyze import analyze, venue_pairs

ROOT = Path(__file__).resolve().parent.parent


def q(venue, vtype, price, coin="X", vol=5e6):
    return {"venue": venue, "vtype": vtype, "base": coin, "raw_symbol": coin, "price": price, "vol24h_usd": vol}


def run(quotes):
    return analyze(quotes, min_vol=2e5, suspect_gap=20)


def flagged(r):
    return {x["venue"] for x in r["unit_flags"]}


class Outliers(unittest.TestCase):
    base = [q("Binance", "CEX", 1.00), q("Bybit", "CEX", 1.06), q("OKX", "CEX", 1.00)]

    def test_one_bad_venue_does_not_hide_the_coin(self):
        r = run(self.base + [q("edgeX", "DEX", 1.40)])
        self.assertEqual([x["high_venue"] for x in r["price_all"]], ["Bybit"])
        self.assertAlmostEqual(r["price_all"][0]["gap_pct"], 6.0)
        self.assertEqual(flagged(r), {"edgeX"})
        self.assertEqual(r["suspects_all"], [])

    def test_clean_coin_unchanged(self):
        self.assertEqual(flagged(run(self.base)), set())

    def test_two_venues_stay_suspect(self):
        r = run([q("Binance", "CEX", 1.0), q("OKX", "CEX", 1.4)])
        self.assertEqual(r["price_all"], [])
        self.assertEqual(len(r["suspects_all"]), 1)

    def test_even_split_stays_suspect(self):
        r = run([q("Binance", "CEX", 1.0), q("OKX", "CEX", 1.01), q("Gate", "CEX", 1.5), q("MEXC", "CEX", 1.51)])
        self.assertEqual(len(r["suspects_all"]), 1)

    def test_ambiguous_ladder_stays_suspect(self):
        r = run([q("Binance", "CEX", 1.0), q("OKX", "CEX", 1.15), q("Gate", "CEX", 1.3)])
        self.assertEqual(len(r["suspects_all"]), 1)

    def test_domestic_premium_cannot_remove_overseas(self):
        dom = [q(v, "DOMESTIC", 1.3) for v in ("Upbit", "Bithumb", "Coinone", "Korbit")]
        r = run(dom + [q("Binance", "CEX", 1.0), q("OKX", "CEX", 1.03)])
        self.assertEqual(flagged(r), set())
        self.assertEqual(len(r["suspects_all"]), 1)
        self.assertEqual(len(r["price_overseas"]), 1)


class Pairs(unittest.TestCase):
    def test_next_pair_is_listed(self):
        r = run([q("MEXC", "CEX", .98), q("Binance", "CEX", 1.0), q("Upbit", "DOMESTIC", 1.05)])
        got = [(p["low_venue"], p["high_venue"], p["kind"]) for p in venue_pairs(r["by_coin"]["X"], 3, 20)]
        self.assertEqual(got, [("MEXC", "Upbit", "transfer"), ("Binance", "Upbit", "transfer")])

    def test_dex_to_domestic_is_not_tradable(self):
        r = run([q("edgeX", "DEX", 1.0), q("Upbit", "DOMESTIC", 1.05)])
        self.assertEqual(venue_pairs(r["by_coin"]["X"], 3, 20), [])
        r = run([q("edgeX", "DEX", 1.05), q("Upbit", "DOMESTIC", 1.0)])
        self.assertEqual(venue_pairs(r["by_coin"]["X"], 3, 20)[0]["kind"], "hedge")


@unittest.skipUnless(shutil.which("node") and (ROOT / "docs/live.js").exists(), "node or docs/live.js missing")
class SiteMatchesServer(unittest.TestCase):
    def test_same_result_in_browser_code(self):
        rnd = random.Random(7)
        venues = [("Binance", "CEX"), ("OKX", "CEX"), ("MEXC", "CEX"), ("Bybit", "CEX"), ("edgeX", "DEX"),
                  ("Aster", "DEX"), ("Upbit", "DOMESTIC"), ("Bithumb", "DOMESTIC")]
        quotes = []
        for i in range(600):
            p = rnd.uniform(.01, 500)
            for v, t in rnd.sample(venues, rnd.randint(2, 8)):
                m = rnd.choice([1, 1, 1, 1, 1, 1.12, 1.25, 1.4, .6, 10])
                quotes.append(q(v, t, p * m * rnd.uniform(.97, 1.03), f"C{i}", rnd.choice([1e5, 1e6, 5e6])))
        js = """
globalThis.GAP_LIVE_NO_AUTOSTART = true;
require(process.argv[1]);
const q = JSON.parse(require("fs").readFileSync(0, "utf8"));
const r = GapLive.analyze(q, 2e5, 20, "");
const pairs = {};
for (const [c, rows] of r.by_coin) pairs[c] = GapLive.venuePairs(rows, 0.5, 20);
console.log(JSON.stringify([r.price_all, r.price_overseas, r.suspects_all, r.unit_flags, r.price_domestic, pairs]));
"""
        out = subprocess.run(["node", "-e", js, str(ROOT / "docs/live.js")], input=json.dumps(quotes),
                             capture_output=True, text=True, check=True).stdout
        r = run(quotes)
        py = [r["price_all"], r["price_overseas"], r["suspects_all"], r["unit_flags"], r["price_domestic"],
              {c: venue_pairs(rows, 0.5, 20) for c, rows in r["by_coin"].items()}]
        self.assertGreater(len(r["unit_flags"]), 50)
        norm = lambda x: json.loads(json.dumps(x), parse_int=float, parse_float=lambda s: float(f"{float(s):.9g}"))
        self.assertEqual(norm(json.loads(out)), norm(py))
