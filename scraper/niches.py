"""Niche tabs: which shirts belong to which niche, and which extra searches to run."""

import json
import re
from pathlib import Path
from urllib.parse import quote_plus

CONFIG = Path(__file__).resolve().parent / "niches.json"
MAIN = "funny"  # the niche of the main search


def load_niches(path=CONFIG):
    niches = json.loads(Path(path).read_text(encoding="utf-8"))["niches"]
    for niche in niches:
        niche["regex"] = re.compile(rf"(?<!\w)(?:{niche['match']})(?!\w)", re.I)
    return niches


def classify(rec, niches):
    """Ids of the niches a shirt belongs to, in tab order."""
    text = f"{rec.get('title') or ''} {rec.get('brand') or ''}".replace("\u2019", "'")
    # Listings saved before niches existed all came from the main search.
    main = MAIN in (rec.get("found_in") or [MAIN])
    return [n["id"] for n in niches if n["regex"].search(text) or (main and n["id"] == MAIN)]


def search_term(niche, today):
    """The Amazon search for this niche today, or None when it has none."""
    spec = niche.get("search")
    if not spec or isinstance(spec, str):
        return spec or None
    if "daily" in spec:
        return spec["daily"][today.toordinal() % len(spec["daily"])]
    stamp = today.strftime("%m-%d")
    return next((term for until, term in spec["until"] if stamp <= until), None)


def search_url(base, term):
    """The main search URL with its keywords swapped (same seller filter and order)."""
    return re.sub(r"([?&]k=)[^&]*", lambda m: m.group(1) + quote_plus(term), base, count=1)
