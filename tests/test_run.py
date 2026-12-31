"""Whole-run tests with a fake Amazon: python -m unittest discover tests

They cover the bug where one removed listing at the head of the queue was taken
for a robot check and stopped every run at the same place.
"""

import contextlib
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scraper"))
import bsr_scraper as bs  # noqa: E402

PRODUCT = """<span id="productTitle">Shirt</span><div id="detailBullets_feature_div"><ul>
<li><span class="a-list-item"><span class="a-text-bold">Best Sellers Rank:</span> #1,234 in Clothing, Shoes &amp; Jewelry</span></li></ul></div>"""


class FakeSession:
    removed, refused, visits = set(), set(), []

    def __init__(self, *_):
        self.page = mock.Mock(content=lambda: "<html></html>")

    def warm_up(self):
        pass

    def close(self):
        pass

    def get(self, url, *_):
        if "/dp/" not in url:
            return "<html></html>"
        asin = url.rsplit("/", 1)[1]
        self.visits.append(asin)
        if asin in self.removed:
            raise bs.Missing(url)
        if asin in self.refused or "ALL" in self.refused:
            raise bs.Blocked(url)
        return PRODUCT


class Run(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        base = Path(self.dir.name)
        self.out, self.watch = base / "shirts.json", base / "watch.json"
        now = bs.utc_now()
        # S00 was checked longest ago, so it is at the head of the queue.
        shirts = [{"asin": f"S{i:02d}", "first_seen": now, "bsr": 100 + i, "last_checked": f"2026-01-01T00:{i:02d}:00Z"} for i in range(12)]
        self.out.write_text(json.dumps({"last_updated": "before", "shirts": shirts}))
        self.watch.write_text(json.dumps({"items": []}))
        FakeSession.removed, FakeSession.refused, FakeSession.visits = set(), set(), []

    def run_once(self, *extra):
        FakeSession.visits.clear()
        args = bs.parse_args(["--out", str(self.out), "--watchlist", str(self.watch), "--debug-dir", str(Path(self.dir.name) / "debug"),
                              "--pages", "1", "--top-products", "0", "--min-delay", "0", "--max-delay", "0", "--backoff", "0", *extra])
        with mock.patch.object(bs, "AmazonSession", FakeSession), mock.patch.object(bs, "sync_playwright", contextlib.nullcontext), \
                contextlib.redirect_stdout(io.StringIO()):
            bs.run(args)
        return json.loads(self.out.read_text(encoding="utf-8"))

    def test_removed_listings_do_not_stop_the_run(self):
        FakeSession.removed = {"S00", "S01", "S02"}
        data = self.run_once()
        self.assertEqual((data["stats"]["checked"], data["stats"]["removed"], data["stats"]["blocked"]), (9, 3, False))
        self.assertEqual(data["count"], 12)  # one miss is not enough to drop a listing
        self.assertEqual(self.run_once()["count"], 9)

    def test_one_refused_listing_is_skipped_and_sent_to_the_back(self):
        FakeSession.refused = {"S00"}
        data = self.run_once("--max-products", "5")
        self.assertEqual((data["stats"]["checked"], data["stats"]["blocked"]), (4, False))
        self.run_once("--max-products", "5")
        self.assertNotIn("S00", FakeSession.visits)

    def test_real_robot_check_stops_and_keeps_data(self):
        FakeSession.refused = {"ALL"}
        data = self.run_once()
        self.assertEqual(FakeSession.visits, ["S00", "S00", "S01", "S01"])  # one retry each, then stop
        self.assertEqual((data["last_updated"], len(data["shirts"])), ("before", 12))
        self.run_once()
        self.assertEqual(FakeSession.visits[0], "S02")  # next run starts somewhere else

    def test_niche_searches_add_only_matching_shirts(self):
        def cards(html):
            return [{"asin": a, "title": title, "brand": "", "image": "", "price": "", "price_value": None, "url": "", "sponsored": False, "search_position": 1}
                    for a, title in (("DOG", "Corgi Dog Tee"), ("OTHER", "Plain Tee"), ("S05", "Plain Tee"))]

        def get(session, url, *_):
            return "dogs" if "k=dog" in url else FakeSession.original(session, url)

        FakeSession.original = FakeSession.get
        with mock.patch.object(bs, "parse_search_results", lambda html: cards(html) if html == "dogs" else []), mock.patch.object(FakeSession, "get", get), \
                mock.patch(f"{__name__}.PRODUCT", PRODUCT.replace(">Shirt<", ">Corgi Dog Tee<")):
            data = self.run_once()
        found = {s["asin"]: s for s in data["shirts"]}
        self.assertNotIn("OTHER", found)
        self.assertEqual(found["DOG"]["niches"], ["dogs"])
        self.assertEqual(found["S05"]["found_in"], ["dogs", "funny"])
        self.assertEqual([n["id"] for n in data["niches"]][:2], ["funny", "holidays"])


if __name__ == "__main__":
    unittest.main()
