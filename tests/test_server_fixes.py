import json
import tempfile
import time
import unittest
from pathlib import Path

import app.server as server
from app.history import HistoryStore


class Health(unittest.TestCase):
    def test_grace_ok_then_stuck(self):
        hub = server.Hub()
        self.assertEqual(hub.health()[0], 200)
        hub.started -= server.HEALTH_MAX_AGE_SEC + 1
        self.assertEqual(hub.health()[0], 503)
        hub.publish({"updated_epoch": 1}, {})
        self.assertEqual(hub.health()[0], 200)
        hub.last_ok -= server.HEALTH_MAX_AGE_SEC + 1
        self.assertEqual(hub.health()[0], 503)


class History(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.path = Path(self.dir.name) / "history.json"

    def fill(self, h, n, venues=lambda i: ["A", "B"]):
        t0 = int(time.time() * 1000)
        for i in range(n):
            rows = [{"coin": "X", "gap_pct": float(i), "kimchi_pct": None}]
            quotes = {"X": [{"liquid": True, "venue": v, "price_n": 1.0 + i, "vol24h_usd": 1} for v in venues(i)]}
            h.record(t0 + i, rows, [], [], [], [], quotes)
        h.record_pair(t0, "Upbit|Binance", 1.5)

    def test_cap_gaps_and_reload(self):
        h = HistoryStore(self.path, 5)
        self.fill(h, 8, lambda i: ["A"] if i % 2 else ["A", "B"])
        got = h.get("X")
        self.assertEqual([p["gap"] for p in got], [3, 4, 5, 6, 7])
        self.assertEqual([sorted(p["prices"]) for p in got], [["A"], ["A", "B"], ["A"], ["A", "B"], ["A"]])
        self.assertIsNone(got[0]["kimchi"])
        self.assertEqual(h.previous("X")["g"], 7)
        self.assertIsNone(h.previous("nope"))
        h.save()
        json.loads(h.path.read_text())
        again = HistoryStore(self.path, 5)
        self.assertEqual(again.get("X"), got)
        self.assertEqual(again.pair_series("Upbit|Binance"), h.pair_series("Upbit|Binance"))

    def test_reads_old_file_and_leaves_it(self):
        old = {"cap": 160, "last_t": 2, "pairs": {}, "coins": {"X": [
            {"t": 1, "g": 1.5, "go": None, "gc": None, "f": None, "fc": None, "k": 2.0, "p": {"A": 3.0}},
            {"t": 2, "g": 1.6, "go": None, "gc": None, "f": None, "fc": None, "k": 2.1, "p": {"B": 3.0}}]}}
        self.path.write_text(json.dumps(old))
        h = HistoryStore(self.path, 160)
        self.assertEqual([p["prices"] for p in h.get("X")], [{"A": 3.0}, {"B": 3.0}])
        h.save()
        self.assertEqual(json.loads(self.path.read_text()), old)

    def test_broken_new_file_falls_back(self):
        self.path.with_name("history_v2.json").write_text('{"coins":')
        self.assertEqual(HistoryStore(self.path).get("X"), [])


if __name__ == "__main__":
    unittest.main()
