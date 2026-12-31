"""Niche tests (no browser, no network): python -m unittest discover tests"""

import sys
import unittest
from datetime import date, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scraper"))
from bsr_scraper import SEARCH_URL, build_queue, parse_args, searches  # noqa: E402
from niches import classify, load_niches, search_term, search_url  # noqa: E402

NICHES = load_niches()


def tags(title, brand="", found_in=("dogs",)):
    return classify({"title": title, "brand": brand, "found_in": list(found_in)}, NICHES)


class Classify(unittest.TestCase):
    def test_tags(self):
        self.assertEqual(tags("Funny Corgi Dog Mom T-Shirt"), ["funny", "family", "dogs"])
        self.assertEqual(tags("Nurse Crew", "RV Camping Tees"), ["jobs", "camping"])
        self.assertEqual(tags("Happy Father\u2019s Day"), ["holidays", "family"])

    def test_whole_words_only(self):
        self.assertEqual(tags("Hotdog Person Momentum Campus Sonic Radar"), [])

    def test_main_search_is_always_funny(self):
        self.assertEqual(tags("Plain Shirt", found_in=["funny"]), ["funny"])
        self.assertEqual(classify({"title": "Saved before niches"}, NICHES), ["funny"])


class Searches(unittest.TestCase):
    def test_every_day_of_the_year_has_terms(self):
        by_id = {n["id"]: n for n in NICHES}
        for i in range(366):
            day = date(2028, 1, 1) + timedelta(days=i)
            self.assertTrue(search_term(by_id["holidays"], day), day)
            self.assertTrue(search_term(by_id["jobs"], day), day)
        self.assertEqual(search_term(by_id["holidays"], date(2027, 1, 5)), "valentines day shirt")
        self.assertEqual(search_term(by_id["holidays"], date(2027, 9, 5)), "halloween shirt")

    def test_urls(self):
        self.assertEqual(search_url(SEARCH_URL, "dog lover shirt"), SEARCH_URL.replace("k=funny+shirt", "k=dog+lover+shirt"))
        found = searches(parse_args(["--pages", "3"]), NICHES, date(2027, 1, 5))
        self.assertEqual([(s, p) for s, _, p in found], [("funny", 3), ("holidays", 1), ("dogs", 1), ("jobs", 1), ("camping", 1)])


class NewCap(unittest.TestCase):
    def test_new_listings_leave_room_for_rechecks(self):
        tracked = {f"N{i}": {"asin": f"N{i}", "search_position": i + 1} for i in range(5)}
        tracked["OLD"] = {"asin": "OLD", "last_checked": "2026-01-01T00:00:00Z"}
        self.assertEqual([r["asin"] for r in build_queue(tracked, 0, new=2)], ["N0", "N1", "OLD", "N2", "N3", "N4"])


if __name__ == "__main__":
    unittest.main()
