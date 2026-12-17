"""
Enhanced Recommendation Engine v7.0 — Deep Algorithmic Discovery
=============================================================
Pure algorithmic engine that produces high-quality recommendations
through deep multi-degree expansion and smart scoring:

1. IMDb moreLikeThis (collaborative filtering — 1st degree, 50 results)
2. Genre-aware Seed Expansion (2nd-degree — 15 seeds × 50 = 750 results)
3. Cross-path Consensus (movies found in multiple expansion paths get boosted)
4. TMDb recommendations + similar (optional multi-source fusion)
5. Genre Coherence Scoring (penalizes off-genre results)
6. Sequel/Spinoff Penalty (avoids franchise pollution)
7. Personalized re-ranking (user genre/era preferences)
8. Quality filtering + already-seen removal

The deep expansion strategy means:
- Searching "The Girl Next Door" finds 50 direct similar movies
- Then the 8 best genre-matching results are expanded (200 more)
- Movies found through multiple paths are "consensus" hits → boosted
- Total pool of ~250 candidates, scored and ranked
- "Generate More" returns next batch from the same deep pool
"""

import asyncio
import json
import logging
import os
import random
import re
import urllib.parse
from collections import defaultdict

import httpx

from datetime import date, timedelta

from database import get_connection, get_movies_by_ids, get_tmdb_mapping, save_tmdb_mapping

logger = logging.getLogger(__name__)

# ── Configuration ────────────────────────────────────────────────

TMDB_API_KEY = os.environ.get("TMDB_API_KEY", "")
TMDB_BASE = "https://api.themoviedb.org/3"
TMDB_IMG = "https://image.tmdb.org/t/p/w500"

# TMDb numeric genre_id → name
TMDB_GENRES = {
    28: "Action", 12: "Adventure", 16: "Animation", 35: "Comedy",
    80: "Crime", 99: "Documentary", 18: "Drama", 10751: "Family",
    14: "Fantasy", 36: "History", 27: "Horror", 10402: "Music",
    9648: "Mystery", 10749: "Romance", 878: "Sci-Fi", 10770: "TV Movie",
    53: "Thriller", 10752: "War", 37: "Western",
}

MIN_RATING = 4.5   # Minimum IMDb/TMDb rating to include
MIN_VOTES = 300    # Minimum votes to apply quality filter

MAX_TASTE_SEEDS = 25       # taste mode samples up to this many seeds across the whole list
TASTE_DIVERSITY = 0.5      # 0 = pure weight (focused), 1 = pure genre coverage (diverse)
DISLIKE_THRESHOLD = 3      # ratings <= this count as negative signal

# In-memory cache for moreLikeThis results (cleared on restart). Sampling the
# whole taste list means many seed lookups; caching makes repeat calls and
# "Generate More" cheap. Values are copied on read to avoid cross-call mutation.
_MLT_CACHE: dict[tuple[str, int], tuple] = {}
_MLT_CACHE_MAX = 4000

# ── IMDb endpoints ───────────────────────────────────────────────

GRAPHQL_URL = "https://caching.graphql.imdb.com/"
HEADERS = {
    "Content-Type": "application/json",
    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
                  "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    "Accept": "application/json",
    "Accept-Language": "en-US,en;q=0.5",
    # IMDb started rejecting the GraphQL endpoint with 403 unless the request
    # looks like it came from the site itself.
    "Origin": "https://www.imdb.com",
    "Referer": "https://www.imdb.com/",
}

SUGGEST_URL = "https://v3.sg.media-imdb.com/suggestion/x/{query}.json"

MORE_LIKE_THIS_QUERY = """
query MoreLikeThis($id: ID!, $first: Int!) {
  title(id: $id) {
    id
    titleText { text }
    releaseYear { year }
    ratingsSummary { aggregateRating voteCount }
    titleGenres { genres { genre { text } } }
    primaryImage { url width height }
    moreLikeThisTitles(first: $first) {
      edges {
        node {
          id
          titleText { text }
          originalTitleText { text }
          releaseYear { year }
          ratingsSummary { aggregateRating voteCount }
          runtime { seconds }
          primaryImage { url width height }
          titleGenres { genres { genre { text } } }
          certificate { rating }
          titleType { id }
          countriesOfOrigin { countries { id } }
        }
      }
    }
  }
}
"""

TITLE_DETAILS_QUERY = """
query TitleDetails($id: ID!) {
  title(id: $id) {
    id
    titleText { text }
    originalTitleText { text }
    releaseYear { year }
    ratingsSummary { aggregateRating voteCount }
    runtime { seconds }
    primaryImage { url width height }
    titleGenres { genres { genre { text } } }
    certificate { rating }
    titleType { id }
    countriesOfOrigin { countries { id } }
  }
}
"""

FULL_DETAILS_QUERY = """
query FullDetails($id: ID!) {
  title(id: $id) {
    id
    titleText { text }
    originalTitleText { text }
    releaseYear { year }
    ratingsSummary { aggregateRating voteCount }
    runtime { seconds }
    primaryImage { url width height }
    titleGenres { genres { genre { text } } }
    certificate { rating }
    titleType { id text }
    countriesOfOrigin { countries { id } }
    plot { plotText { plainText } }
    meterRanking { currentRank }
    principalCredits(filter: {categories: ["director", "creator"]}) {
      category { text }
      credits { name { id nameText { text } } }
    }
    images(first: 18) {
      edges { node { url width height caption { plainText } } }
    }
  }
}
"""


# ── IMDb API helpers ─────────────────────────────────────────────

async def _imdb_suggest(term: str, client: httpx.AsyncClient) -> list[dict]:
    """Use IMDb suggestion/autocomplete API to find titles by name."""
    encoded = urllib.parse.quote(term.strip().lower())
    url = SUGGEST_URL.format(query=encoded)
    try:
        resp = await client.get(url, headers={"User-Agent": HEADERS["User-Agent"]})
        resp.raise_for_status()
        data = resp.json()
        return [e for e in data.get("d", []) if e.get("id", "").startswith("tt")]
    except Exception as e:
        logger.warning(f"IMDb suggest failed for '{term}': {e}")
        return []


def _copy_mlt(cached: tuple) -> tuple:
    """Return a fresh copy of a cached (seed, recs) tuple so downstream
    mutation (match_score, pops) never corrupts the cache."""
    seed, recs = cached
    return (dict(seed) if seed else None, [dict(r) for r in recs])


async def _imdb_more_like_this(
    imdb_id: str, client: httpx.AsyncClient, count: int = 30
) -> tuple[dict | None, list[dict]]:
    """
    Fetch moreLikeThisTitles for a given IMDb ID.
    Returns (seed_title_info, list_of_similar_titles).
    """
    cache_key = (imdb_id, count)
    if cache_key in _MLT_CACHE:
        return _copy_mlt(_MLT_CACHE[cache_key])
    try:
        resp = await client.post(
            GRAPHQL_URL,
            json={
                "query": MORE_LIKE_THIS_QUERY,
                "variables": {"id": imdb_id, "first": count},
            },
            headers=HEADERS,
        )
        resp.raise_for_status()
        data = resp.json()
        title_data = (data.get("data") or {}).get("title") or {}

        seed = _parse_gql_title(title_data) if title_data else None
        edges = ((title_data.get("moreLikeThisTitles") or {}).get("edges") or [])
        recs = []
        for edge in edges:
            node = edge.get("node") or {}
            parsed = _parse_gql_title(node)
            if parsed:
                recs.append(parsed)

        if len(_MLT_CACHE) < _MLT_CACHE_MAX:
            _MLT_CACHE[cache_key] = (seed, recs)
        return _copy_mlt((seed, recs))
    except Exception as e:
        logger.warning(f"IMDb moreLikeThis failed for {imdb_id}: {e}")
        return None, []


def _parse_gql_title(node: dict) -> dict | None:
    """Parse a GraphQL title node into our standard format."""
    imdb_id = node.get("id")
    if not imdb_id:
        return None

    title = (node.get("titleText") or {}).get("text", "Unknown")
    original_title = (node.get("originalTitleText") or {}).get("text", title)
    year = (node.get("releaseYear") or {}).get("year")
    rating_obj = node.get("ratingsSummary") or {}
    rating = rating_obj.get("aggregateRating")
    vote_count = rating_obj.get("voteCount", 0)

    runtime_obj = node.get("runtime") or {}
    runtime_seconds = runtime_obj.get("seconds")
    runtime_minutes = runtime_seconds // 60 if runtime_seconds else None

    img = node.get("primaryImage") or {}
    poster_url = img.get("url")
    poster_width = img.get("width")
    poster_height = img.get("height")

    genre_objs = ((node.get("titleGenres") or {}).get("genres") or [])
    genres = [g["genre"]["text"] for g in genre_objs if g.get("genre", {}).get("text")]

    certificate = (node.get("certificate") or {}).get("rating", "")

    title_type = (node.get("titleType") or {}).get("id", "")
    countries_obj = (node.get("countriesOfOrigin") or {}).get("countries") or []
    countries = [c.get("id") for c in countries_obj if c.get("id")]

    return {
        "imdb_id": imdb_id,
        "title": title,
        "original_title": original_title,
        "year": year,
        "rating": rating,
        "vote_count": vote_count or 0,
        "runtime_minutes": runtime_minutes,
        "poster_url": poster_url,
        "poster_width": poster_width,
        "poster_height": poster_height,
        "genres": genres,
        "certificate": certificate,
        "title_type": title_type,
        "countries": countries,
        "current_rank": None,
        "position_change": 0,
        "change_direction": "",
        "content_type": "",
    }


async def _imdb_title_details(imdb_id: str, client: httpx.AsyncClient) -> dict | None:
    """Fetch full details for a single IMDb title via GraphQL."""
    try:
        resp = await client.post(
            GRAPHQL_URL,
            json={
                "query": TITLE_DETAILS_QUERY,
                "variables": {"id": imdb_id},
            },
            headers=HEADERS,
        )
        resp.raise_for_status()
        data = resp.json()
        title_data = (data.get("data") or {}).get("title") or {}
        return _parse_gql_title(title_data) if title_data else None
    except Exception as e:
        logger.warning(f"IMDb title details failed for {imdb_id}: {e}")
        return None


async def get_title_full_details(imdb_id: str) -> dict | None:
    """Fetch full details for a title (plot + image gallery + popularity rank).

    Used by the title detail modal. Builds on _parse_gql_title and adds the
    fields that only the detail view needs."""
    async with httpx.AsyncClient(timeout=15.0) as client:
        try:
            resp = await client.post(
                GRAPHQL_URL,
                json={"query": FULL_DETAILS_QUERY, "variables": {"id": imdb_id}},
                headers=HEADERS,
            )
            resp.raise_for_status()
            data = resp.json()
            title_data = (data.get("data") or {}).get("title") or {}
        except Exception as e:
            logger.warning(f"Full details failed for {imdb_id}: {e}")
            return None

    parsed = _parse_gql_title(title_data) if title_data else None
    if not parsed:
        return None

    parsed["plot"] = ((title_data.get("plot") or {}).get("plotText") or {}).get("plainText") or ""
    parsed["title_type_text"] = (title_data.get("titleType") or {}).get("text", "")
    parsed["current_rank"] = (title_data.get("meterRanking") or {}).get("currentRank")

    # Directors (movies) / creators (series), for the credit line in the modal.
    directors, creators = [], []
    for group in (title_data.get("principalCredits") or []):
        cat = ((group.get("category") or {}).get("text") or "").lower()
        names = []
        for credit in (group.get("credits") or []):
            name = ((credit.get("name") or {}).get("nameText") or {}).get("text")
            if name and name not in names:
                names.append(name)
        if "director" in cat:
            directors = names
        elif "creator" in cat:
            creators = names
    parsed["directors"] = directors
    parsed["creators"] = creators

    images = []
    poster = parsed.get("poster_url")
    for edge in ((title_data.get("images") or {}).get("edges") or []):
        node = edge.get("node") or {}
        url = node.get("url")
        if not url or url == poster:
            continue
        images.append({
            "url": url,
            "width": node.get("width"),
            "height": node.get("height"),
            "caption": ((node.get("caption") or {}).get("plainText")) or "",
        })
    parsed["images"] = images
    return parsed


MAX_QUERY_PARTS = 5


async def _resolve_title_ids(query: str, client: httpx.AsyncClient) -> list[dict]:
    """
    Split a query by connectors (and, e, comma, etc.) and resolve each part
    to an IMDb title via the suggestion API.
    """
    parts = re.split(r"\band\b|\be\b|,|/|\+", query, flags=re.IGNORECASE)
    if len(parts) == 1 and len(query.strip()) > 2:
        parts = [query.strip()]
    # Cada parte é um pedido ao IMDb: sem tecto, "a,b,c,…" com 500 caracteres
    # fazia centenas de pedidos a partir de um só.
    parts = parts[:MAX_QUERY_PARTS]

    results = []
    seen_ids = set()
    for part in parts:
        part = part.strip()
        if len(part) < 2:
            continue
        suggestions = await _imdb_suggest(part, client)
        if not suggestions:
            continue
        best = suggestions[0]
        imdb_id = best["id"]
        if imdb_id in seen_ids:
            continue
        seen_ids.add(imdb_id)
        results.append({
            "imdb_id": imdb_id,
            "title": best.get("l", "Unknown"),
            "year": best.get("y"),
        })
    return results


# ── IMDb direct search (for frontend search bar) ────────────────

async def search_imdb(query: str, limit: int = 20) -> list[dict]:
    """
    Search IMDb directly by title name.
    Returns a list of fully-resolved movie/series objects with posters, ratings, etc.
    Uses IMDb suggestion API for fast matching, then fetches full details via GraphQL.
    """
    if not query or len(query.strip()) < 2:
        return []

    async with httpx.AsyncClient(timeout=15.0) as client:
        # Step 1: Get suggestions from IMDb autocomplete
        suggestions = await _imdb_suggest(query.strip(), client)
        if not suggestions:
            return []

        # Limit to requested amount
        suggestions = suggestions[:limit]

        # Step 2: Fetch full details for each via GraphQL (in parallel)
        tasks = [_imdb_title_details(s["id"], client) for s in suggestions]
        details = await asyncio.gather(*tasks)

        results = []
        for sug, detail in zip(suggestions, details):
            if detail and detail.get("imdb_id"):
                # Ensure we have at least basic info
                detail["current_rank"] = None
                detail["position_change"] = 0
                detail["change_direction"] = ""
                detail["content_type"] = ""
                results.append(detail)
            else:
                # Fallback: build a minimal object from suggestion data
                img = sug.get("i") or {}
                results.append({
                    "imdb_id": sug["id"],
                    "title": sug.get("l", "Unknown"),
                    "original_title": sug.get("l", "Unknown"),
                    "year": sug.get("y"),
                    "rating": None,
                    "vote_count": 0,
                    "runtime_minutes": None,
                    "poster_url": img.get("imageUrl", ""),
                    "poster_width": img.get("width"),
                    "poster_height": img.get("height"),
                    "genres": [],
                    "certificate": "",
                    "current_rank": None,
                    "position_change": 0,
                    "change_direction": "",
                    "content_type": "",
                })

        return results


async def lookup_movies_by_ids(imdb_ids: list[str]) -> list[dict]:
    """
    Look up movie data for a list of IMDb IDs.
    First checks the local DB, then fetches any missing from IMDb GraphQL.
    Returns movies in the same order as the input IDs.
    """
    from database import get_movies_by_ids

    if not imdb_ids:
        return []

    # Step 1: Get what we have in DB
    db_movies = get_movies_by_ids(imdb_ids)
    found = {m["imdb_id"]: m for m in db_movies}

    # Step 2: Find missing IDs
    missing_ids = [iid for iid in imdb_ids if iid not in found]

    # Step 3: Fetch missing from IMDb GraphQL
    if missing_ids:
        async with httpx.AsyncClient(timeout=15.0) as client:
            tasks = [_imdb_title_details(iid, client) for iid in missing_ids]
            details = await asyncio.gather(*tasks)
            for detail in details:
                if detail and detail.get("imdb_id"):
                    detail["current_rank"] = None
                    detail["position_change"] = 0
                    detail["change_direction"] = ""
                    detail["content_type"] = ""
                    found[detail["imdb_id"]] = detail

    # Return in original order, skip any that failed completely
    return [found[iid] for iid in imdb_ids if iid in found]


# ── TMDb helpers (optional — activated when TMDB_API_KEY is set) ─

async def _tmdb_find_id(imdb_id: str, client: httpx.AsyncClient) -> int | None:
    """Convert IMDb ID → TMDb ID via /find endpoint."""
    if not TMDB_API_KEY:
        return None
    try:
        resp = await client.get(
            f"{TMDB_BASE}/find/{imdb_id}",
            params={"api_key": TMDB_API_KEY, "external_source": "imdb_id"},
        )
        resp.raise_for_status()
        data = resp.json()
        for key in ("movie_results", "tv_results"):
            results = data.get(key) or []
            if results:
                return results[0]["id"]
        return None
    except Exception as e:
        logger.debug(f"TMDb find failed for {imdb_id}: {e}")
        return None


async def _tmdb_recommendations(tmdb_id: int, client: httpx.AsyncClient) -> list[dict]:
    """Fetch TMDb recommendations (community collaborative filtering)."""
    if not TMDB_API_KEY or not tmdb_id:
        return []
    try:
        resp = await client.get(
            f"{TMDB_BASE}/movie/{tmdb_id}/recommendations",
            params={"api_key": TMDB_API_KEY, "language": "en-US"},
        )
        resp.raise_for_status()
        return resp.json().get("results", [])[:20]
    except Exception as e:
        logger.debug(f"TMDb recommendations failed for {tmdb_id}: {e}")
        return []


async def _tmdb_similar(tmdb_id: int, client: httpx.AsyncClient) -> list[dict]:
    """Fetch TMDb similar (content-based: genres + keywords)."""
    if not TMDB_API_KEY or not tmdb_id:
        return []
    try:
        resp = await client.get(
            f"{TMDB_BASE}/movie/{tmdb_id}/similar",
            params={"api_key": TMDB_API_KEY, "language": "en-US"},
        )
        resp.raise_for_status()
        return resp.json().get("results", [])[:20]
    except Exception as e:
        logger.debug(f"TMDb similar failed for {tmdb_id}: {e}")
        return []


async def _tmdb_resolve(imdb_id: str, client: httpx.AsyncClient) -> tuple[int | None, str | None]:
    """Resolve an IMDb ID to (tmdb_id, media_type), using the SQLite cache."""
    cached = get_tmdb_mapping(imdb_id)
    if cached:
        return cached["tmdb_id"], cached["media_type"]
    if not TMDB_API_KEY:
        return None, None
    try:
        r = await client.get(
            f"{TMDB_BASE}/find/{imdb_id}",
            params={"api_key": TMDB_API_KEY, "external_source": "imdb_id"},
        )
        r.raise_for_status()
        data = r.json()
    except Exception:
        return None, None
    if data.get("movie_results"):
        tmdb_id, media_type = data["movie_results"][0]["id"], "movie"
    elif data.get("tv_results"):
        tmdb_id, media_type = data["tv_results"][0]["id"], "tv"
    else:
        save_tmdb_mapping(imdb_id, None, None)
        return None, None
    save_tmdb_mapping(imdb_id, tmdb_id, media_type)
    return tmdb_id, media_type


async def _tmdb_next_season(imdb_id: str, tmdb_id: int, client: httpx.AsyncClient) -> dict | None:
    """If a TV show has an unaired upcoming episode, return it as an upcoming
    item (keyed by the show's IMDb ID). This is what surfaces 'Season N is
    coming' for series the user already follows."""
    try:
        r = await client.get(
            f"{TMDB_BASE}/tv/{tmdb_id}",
            params={"api_key": TMDB_API_KEY, "language": "en-US"},
        )
        r.raise_for_status()
        d = r.json()
    except Exception:
        return None

    nxt = d.get("next_episode_to_air") or {}
    air = nxt.get("air_date")
    if not air or air < date.today().isoformat():
        return None

    season = nxt.get("season_number")
    name = d.get("name") or ""
    poster = d.get("poster_path")
    genres = [g["name"] for g in (d.get("genres") or []) if g.get("name")]
    return {
        "imdb_id": imdb_id,
        "title": f"{name} — Season {season}" if season else name,
        "original_title": name,
        "year": int(air[:4]) if air[:4].isdigit() else None,
        "rating": None,
        "vote_count": 0,
        "runtime_minutes": None,
        "poster_url": f"{TMDB_IMG}{poster}" if poster else None,
        "poster_width": 500 if poster else None,
        "poster_height": 750 if poster else None,
        "genres": genres,
        "certificate": "",
        "current_rank": None,
        "position_change": 0,
        "change_direction": "",
        "content_type": "",
        "release_date": air,
        "season": season,
        "from_list": True,
    }


async def get_upcoming_from_likes(user_id: int, content_type: str, limit: int = 20) -> list[dict]:
    """Upcoming seasons of the series/anime the user follows (favorites,
    watchlist, or rated >= 6). Returns [] for the movie tab (a 'next season'
    is a series concept) or when TMDb isn't configured."""
    if not TMDB_API_KEY or content_type == "movie":
        return []

    conn = get_connection()
    fav = [r["imdb_id"] for r in conn.execute(
        "SELECT imdb_id FROM favorites WHERE user_id = ? ORDER BY added_at DESC", (user_id,))]
    watch = [r["imdb_id"] for r in conn.execute(
        "SELECT imdb_id FROM watchlist WHERE user_id = ? ORDER BY added_at DESC", (user_id,))]
    rated = [r["imdb_id"] for r in conn.execute(
        "SELECT imdb_id FROM user_ratings WHERE user_id = ? AND score >= 6 ORDER BY rated_at DESC", (user_id,))]
    conn.close()

    liked = list(dict.fromkeys(fav + watch + rated))
    if not liked:
        return []

    meta = {m["imdb_id"]: m for m in get_movies_by_ids(liked)}
    def ct(iid: str) -> str | None:
        return (meta.get(iid) or {}).get("content_type")

    # Anime metadata is explicit; series includes titles we don't have metadata for.
    if content_type == "anime":
        candidates = [i for i in liked if ct(i) == "anime"]
    else:
        candidates = [i for i in liked if ct(i) in ("series", None)]
    candidates = candidates[:40]
    if not candidates:
        return []

    async with httpx.AsyncClient(timeout=15.0) as client:
        resolved = await asyncio.gather(*[_tmdb_resolve(i, client) for i in candidates])
        tv = [(iid, tid) for iid, (tid, mt) in zip(candidates, resolved) if mt == "tv" and tid]
        seasons = await asyncio.gather(*[_tmdb_next_season(iid, tid, client) for iid, tid in tv])

    seen: set[str] = set()
    out: list[dict] = []
    for s in seasons:
        if not s or s["imdb_id"] in seen:
            continue
        seen.add(s["imdb_id"])
        out.append(s)
    out.sort(key=lambda m: m["release_date"])
    return out[:limit]


# ── Best recent movies that are already watchable online ─────────

async def fetch_best_recent(
    limit: int = 100,
    window_days: int = 460,   # ~15 months of "recent"
    vote_floor: int = 500,    # enough TMDb votes to be a real, recognizable film
    pages: int = 5,
) -> list[dict]:
    """Best recent movies that are ALREADY available to watch online.

    Availability gate: TMDb `with_release_type=4|6` (Digital or TV) plus
    `release_date.lte=today` — i.e. the movie has a digital/TV release that has
    already happened. This excludes films still cinema-only (e.g. released two
    weeks ago) while keeping streaming originals (they get a digital/TV date on
    day one). `primary_release_date` keeps them genuinely recent (no re-released
    classics).

    TMDb is used only for the discovery/availability gate; the rating, vote
    count, genres, poster and countries all come from IMDb (via title details)
    so this section reads identically to the rest of the app."""
    if not TMDB_API_KEY:
        return []

    today = date.today()
    gte = (today - timedelta(days=window_days)).isoformat()
    lte = today.isoformat()

    candidates: list[dict] = []
    seen: set[int] = set()
    async with httpx.AsyncClient(timeout=20.0) as client:
        for page in range(1, pages + 1):
            try:
                r = await client.get(
                    f"{TMDB_BASE}/discover/movie",
                    params={
                        "api_key": TMDB_API_KEY,
                        "language": "en-US",
                        "region": "US",
                        "sort_by": "vote_average.desc",
                        "primary_release_date.gte": gte,
                        "primary_release_date.lte": lte,
                        "release_date.lte": lte,
                        "with_release_type": "4|6",
                        "vote_count.gte": vote_floor,
                        "page": page,
                    },
                )
                r.raise_for_status()
                results = r.json().get("results", [])
            except Exception as e:
                logger.warning(f"TMDb discover (best recent) failed on page {page}: {e}")
                break
            for m in results:
                if m.get("id") and m["id"] not in seen:
                    seen.add(m["id"])
                    candidates.append(m)
            if not results:
                break

        # Resolve each TMDb id → IMDb id, then pull the IMDb title details so the
        # rating/votes/genres match imdb.com exactly (both steps parallel).
        imdb_ids = await asyncio.gather(
            *[_tmdb_get_imdb_id(m["id"], client) for m in candidates]
        )
        pairs = [(m, iid) for m, iid in zip(candidates, imdb_ids) if iid]
        details = await asyncio.gather(
            *[_imdb_title_details(iid, client) for _, iid in pairs]
        )

    movies: list[dict] = []
    for (disc, iid), det in zip(pairs, details):
        if not det or not det.get("imdb_id"):
            continue
        movie = dict(det)
        movie["content_type"] = "movie"
        # Keep TMDb's release date for "recent" ordering/display; year stays IMDb's.
        movie["release_date"] = disc.get("release_date") or None
        # Cache the mapping so the Watch player resolves instantly later.
        save_tmdb_mapping(iid, disc["id"], "movie")
        movies.append(movie)

    # The pool is curated by rating (best films); display it newest-first so the
    # release dates read top-to-bottom instead of jumping around. Rating breaks ties.
    movies.sort(key=lambda m: (m.get("release_date") or "", m.get("rating") or 0), reverse=True)

    logger.info(f"Best recent: {len(movies)} watchable movies from {len(candidates)} candidates")
    return movies[:limit]


async def _tmdb_get_imdb_id(tmdb_id: int, client: httpx.AsyncClient) -> str | None:
    """Get IMDb ID for a TMDb movie via /movie/{id}/external_ids."""
    if not TMDB_API_KEY or not tmdb_id:
        return None
    try:
        resp = await client.get(
            f"{TMDB_BASE}/movie/{tmdb_id}/external_ids",
            params={"api_key": TMDB_API_KEY},
        )
        resp.raise_for_status()
        imdb_id = resp.json().get("imdb_id")
        return imdb_id if imdb_id and imdb_id.startswith("tt") else None
    except Exception:
        return None


def _parse_tmdb_result(item: dict, source_tag: str = "tmdb") -> dict:
    """Convert a TMDb result to our standard format."""
    year = None
    release = item.get("release_date", "")
    if release and len(release) >= 4:
        try:
            year = int(release[:4])
        except ValueError:
            pass

    genre_ids = item.get("genre_ids", [])
    genres = [TMDB_GENRES[gid] for gid in genre_ids if gid in TMDB_GENRES]

    poster_path = item.get("poster_path")
    poster_url = f"{TMDB_IMG}{poster_path}" if poster_path else None

    return {
        "imdb_id": None,
        "tmdb_id": item.get("id"),
        "title": item.get("title", "Unknown"),
        "original_title": item.get("original_title", item.get("title", "")),
        "year": year,
        "rating": item.get("vote_average"),
        "vote_count": item.get("vote_count", 0),
        "runtime_minutes": None,
        "poster_url": poster_url,
        "poster_width": 500 if poster_url else None,
        "poster_height": 750 if poster_url else None,
        "genres": genres,
        "certificate": "",
        "title_type": "movie",  # TMDb results here come from /movie/ endpoints
        "countries": [],
        "current_rank": None,
        "position_change": 0,
        "change_direction": "",
        "content_type": "",
        "_source": source_tag,
    }


async def _fetch_tmdb_for_seeds(
    resolved: list[dict],
    client: httpx.AsyncClient,
) -> list[dict]:
    """
    Fetch TMDb recommendations + similar for resolved seeds.
    Returns list of parsed TMDb movie dicts.
    """
    if not TMDB_API_KEY:
        return []

    all_tmdb: list[dict] = []

    for ref in resolved[:3]:  # Limit to 3 seeds
        imdb_id = ref.get("imdb_id")
        if not imdb_id:
            continue

        tmdb_id = await _tmdb_find_id(imdb_id, client)
        if not tmdb_id:
            continue

        # Parallel fetch: recommendations + similar
        recs_task = _tmdb_recommendations(tmdb_id, client)
        similar_task = _tmdb_similar(tmdb_id, client)
        results = await asyncio.gather(recs_task, similar_task, return_exceptions=True)

        recs = results[0] if not isinstance(results[0], Exception) else []
        similar = results[1] if not isinstance(results[1], Exception) else []

        for item in recs:
            all_tmdb.append(_parse_tmdb_result(item, "tmdb_rec"))
        for item in similar:
            all_tmdb.append(_parse_tmdb_result(item, "tmdb_similar"))

    logger.info(f"TMDb fetched {len(all_tmdb)} candidates from {len(resolved[:3])} seeds")
    return all_tmdb


# ── Title matching utilities ─────────────────────────────────────

def _normalize_title(title: str) -> str:
    """Normalize title for fuzzy matching across sources."""
    return re.sub(r'[^\w\s]', '', title.lower()).strip()


def _title_key(title: str, year: int | None) -> str:
    """Create a matching key from title + year."""
    return f"{_normalize_title(title)}|{year or '?'}"


SERIES_TYPES = {"tvSeries", "tvMiniSeries"}


def _matches_content_type(movie: dict, content_type: str) -> bool:
    """Whether a recommendation matches the requested content type.

    IMDb's moreLikeThis (and TMDb fusion) mixes movies, series and anime, so we
    filter the final pool by type. Anime mirrors the scraper's definition:
    Japanese-origin animation (any title type, so anime films count too)."""
    genres = movie.get("genres") or []
    countries = movie.get("countries") or []
    title_type = movie.get("title_type") or ""

    if content_type == "anime":
        return "Animation" in genres and "JP" in countries
    if content_type == "series":
        return title_type in SERIES_TYPES
    # "movie": anything that isn't a series (films, incl. anime films)
    return title_type not in SERIES_TYPES


def _franchise_key(title: str) -> frozenset:
    """Significant words of a title's base name (before any subtitle separator),
    used to detect franchise siblings — e.g. 'Jujutsu Kaisen' and
    'Jujutsu Kaisen: Hidden Inventory' share the key {jujutsu, kaisen}."""
    _STOP = {'the', 'a', 'an', 'of', 'and', 'in', 'on', 'at', 'to', 'for',
             'is', 'no', 'wa', 'ga', 'season', 'movie', 'part'}
    base = re.split(r'[:\-–—]', title, maxsplit=1)[0]
    return frozenset(
        w for w in re.findall(r'[a-z0-9]+', base.lower())
        if w not in _STOP and len(w) > 1
    )


def _same_franchise(key_a: frozenset, key_b: frozenset) -> bool:
    """True if two franchise keys denote the same franchise (smaller ⊆ larger)."""
    if not key_a or not key_b:
        return False
    smaller, larger = (key_a, key_b) if len(key_a) <= len(key_b) else (key_b, key_a)
    return smaller <= larger


async def _merge_tmdb_into_scores(
    tmdb_results: list[dict],
    score_map: dict[str, float],
    rec_map: dict[str, dict],
    exclude_ids: set[str],
    client: httpx.AsyncClient,
):
    """
    Merge TMDb results into existing IMDb score/rec maps.
    Phase 1: Boost existing IMDb results that TMDb also found.
    Phase 2: Inject NEW movies from TMDb that IMDb didn't find.
    """
    # Build lookup: title_key → imdb_id (from existing IMDb results)
    imdb_lookup: dict[str, str] = {}
    for iid, movie in rec_map.items():
        for field in ("title", "original_title"):
            t = movie.get(field, "")
            if t:
                key = _title_key(t, movie.get("year"))
                imdb_lookup[key] = iid

    matched = 0
    unmatched: list[dict] = []

    for tmdb_movie in tmdb_results:
        found = False
        for field in ("title", "original_title"):
            t = tmdb_movie.get(field, "")
            if not t:
                continue
            key = _title_key(t, tmdb_movie.get("year"))
            if key in imdb_lookup:
                iid = imdb_lookup[key]
                if iid not in exclude_ids:
                    source = tmdb_movie.get("_source", "tmdb")
                    boost = 1.5 if source == "tmdb_rec" else 0.8
                    score_map[iid] = score_map.get(iid, 0) + boost
                    matched += 1
                found = True
                break
        if not found and tmdb_movie.get("tmdb_id"):
            unmatched.append(tmdb_movie)

    # Phase 2: Inject NEW movies from TMDb (up to 15 to limit API calls)
    injected = 0
    if unmatched:
        # Prioritize tmdb_rec over tmdb_similar
        unmatched.sort(key=lambda m: (0 if m.get("_source") == "tmdb_rec" else 1))
        to_resolve = unmatched[:15]

        # Batch resolve TMDb IDs → IMDb IDs
        resolve_tasks = [
            _tmdb_get_imdb_id(m["tmdb_id"], client) for m in to_resolve
        ]
        imdb_ids = await asyncio.gather(*resolve_tasks)

        # Fetch full details from IMDb for resolved IDs
        fetch_tasks = []
        fetch_indices = []
        for i, imdb_id in enumerate(imdb_ids):
            if imdb_id and imdb_id not in exclude_ids and imdb_id not in rec_map:
                fetch_tasks.append(_imdb_title_details(imdb_id, client))
                fetch_indices.append(i)

        if fetch_tasks:
            details = await asyncio.gather(*fetch_tasks)
            for idx, movie in zip(fetch_indices, details):
                if not movie or not movie.get("imdb_id"):
                    continue
                iid = movie["imdb_id"]
                if iid in rec_map or iid in exclude_ids:
                    continue
                source = to_resolve[idx].get("_source", "tmdb")
                base_score = 0.3 if source == "tmdb_rec" else 0.15
                score_map[iid] = base_score
                rec_map[iid] = movie
                movie["_expansion_only"] = True
                movie["_tmdb_injected"] = True
                injected += 1

    logger.info(
        f"TMDb merge: {matched} boosted, {injected} injected "
        f"(from {len(unmatched)} unmatched / {len(tmdb_results)} total)"
    )


# ── Sequel/Spinoff Detection ─────────────────────────────────────

def _sequel_penalty(title: str) -> float:
    """Return a score multiplier: 1.0 = no penalty, lower = sequel/spinoff."""
    t = title.strip()
    # "Presents:" spinoffs (American Pie Presents: ...) — worst quality
    if re.search(r'\bPresents\b', t, re.IGNORECASE):
        return 0.15
    # Alternate/extended cuts (She's Out of My League: Extended Ending)
    if re.search(r':\s*(Extended|Alternate|Director.s)\b', t, re.IGNORECASE):
        return 0.2
    # Bootleg/Unrated versions
    if re.search(r'\b(Bootleg|Unrated)\b', t, re.IGNORECASE):
        return 0.2
    # Direct number sequels at end: "Movie 2", "Movie 3"
    if re.search(r'\s+\d\s*$', t):
        return 0.3
    # Roman numeral sequels: "Movie II", "Movie III"
    if re.search(r'\s+(II|III|IV|V|VI|VII|VIII)\s*$', t):
        return 0.3
    # "Part 2", "Part Two", etc.
    if re.search(r'\bPart\s+([\dIVXivx]+|\w+)\s*$', t, re.IGNORECASE):
        return 0.3
    # Subtitle sequels: "Reloaded", "Revolutions", etc.
    if re.search(r':\s*.*(Reloaded|Revolutions|Returns|Resurrection|Rises|Awakens|Unleashed|Strikes Back)', t, re.IGNORECASE):
        return 0.5
    # Franchise sequels by name: "American Wedding", "American Reunion"
    if re.search(r'\b(Wedding|Reunion)\s*$', t, re.IGNORECASE):
        return 0.4
    return 1.0


def _genre_overlap_score(movie_genres: list[str], seed_genres: list[str]) -> float:
    """Overlap coefficient between movie genres and seed genres. Returns 0.0-1.0.
    Uses min(len(a), len(b)) as denominator instead of union (Jaccard),
    so a movie with [Comedy] matching seed [Comedy, Drama, Romance] gets 1.0."""
    if not movie_genres or not seed_genres:
        return 0.5
    set_a = set(movie_genres)
    set_b = set(seed_genres)
    intersection = len(set_a & set_b)
    smaller = min(len(set_a), len(set_b))
    return (intersection / smaller) if smaller else 0.5


def _pick_expansion_seeds(
    first_degree: list[dict],
    seed_genres: list[str],
    exclude_ids: set[str],
    count: int = 10,
    seed_titles: list[str] | None = None,
) -> list[dict]:
    """Pick top count 1st-degree results for 2nd-degree expansion.
    Uses moreLikeThis rank as the primary signal (IMDb's own relevance),
    filtering out sequels, same-title-as-seed, and franchise siblings."""
    _STOP = {'the', 'a', 'an', 'of', 'and', 'in', 'on', 'at', 'to', 'for', 'is'}
    def sig_words(title):
        return [w for w in re.findall(r'[a-z0-9]+', title.lower()) if w not in _STOP and len(w) > 1]

    seed_title_set = {t.lower().strip() for t in (seed_titles or [])}
    picked = []
    picked_words = []
    seen = set()
    for m in first_degree:
        iid = m["imdb_id"]
        if iid in exclude_ids or iid in seen:
            continue
        seen.add(iid)
        title = m.get("title", "")
        if title.lower().strip() in seed_title_set:
            continue
        if _sequel_penalty(title) < 0.5:
            continue
        if not set(m.get("genres", [])) & set(seed_genres):
            continue
        # Franchise dedup: skip if too similar to already-picked seed
        words = sig_words(title)
        is_dup = False
        for pw in picked_words:
            common = set(words) & set(pw)
            shorter = min(len(words), len(pw))
            if shorter > 0 and len(common) / shorter >= 0.5:
                is_dup = True
                break
        if is_dup:
            continue
        picked.append(m)
        picked_words.append(words)
        if len(picked) >= count:
            break
    return picked


# ── Seed Expansion (2nd-degree discovery) ────────────────────────

async def _expand_seeds(
    first_degree: list[dict],
    seed_genres: list[str],
    exclude_ids: set[str],
    client: httpx.AsyncClient,
    top_n: int = 10,
    count: int = 25,
    seed_titles: list[str] | None = None,
) -> dict[str, tuple[float, dict]]:
    """
    2nd-degree expansion with genre-aware seed selection.
    Picks top_n 1st-degree results that best match seed genres,
    then fetches moreLikeThis for each. Movies appearing in multiple
    expansion paths get consensus boosts (hidden gems).
    Consensus is capped at 3 paths to prevent romcom inflation.
    """
    seeds = _pick_expansion_seeds(
        first_degree, seed_genres, exclude_ids, count=top_n,
        seed_titles=seed_titles,
    )

    if not seeds:
        return {}

    # Fetch moreLikeThis in parallel for all expansion seeds
    tasks = [_imdb_more_like_this(s["imdb_id"], client, count=count) for s in seeds]
    results = await asyncio.gather(*tasks, return_exceptions=True)

    expansion: dict[str, tuple[float, dict]] = {}
    path_counts: dict[str, int] = {}
    # Only exclude the ORIGINAL query seed, not expansion seeds
    # This allows 1st-degree results like American Pie to get consensus boosts

    for result in results:
        if isinstance(result, Exception):
            continue
        _, recs = result
        for rank, r in enumerate(recs):
            iid = r["imdb_id"]
            if iid in exclude_ids:
                continue
            # Position score (lower for later ranks)
            pos_score = 0.5 / (1 + rank * 0.15)
            if iid in expansion:
                # Consensus: cap at 3 total paths to prevent inflation
                old_score, _ = expansion[iid]
                paths = path_counts.get(iid, 1)
                if paths < 3:
                    expansion[iid] = (old_score + 0.25 + pos_score * 0.3, r)
                    path_counts[iid] = paths + 1
            else:
                expansion[iid] = (0.5 + pos_score, r)
                path_counts[iid] = 1

    logger.info(f"Seed expansion found {len(expansion)} 2nd-degree candidates from {len(seeds)} seeds")
    return expansion


# ── User Profile & Personalized Re-ranking ───────────────────────

def _build_user_profile(user_id: int) -> dict:
    """
    Build a preference profile from user's favorites, ratings, and watchlist.
    Returns {genre_weights, avg_year, seen_ids, fav_ids, watch_ids, rating_map}.
    """
    conn = get_connection()

    fav_ids = {r["imdb_id"] for r in conn.execute(
        "SELECT imdb_id FROM favorites WHERE user_id = ?", (user_id,)
    ).fetchall()}

    watch_ids = {r["imdb_id"] for r in conn.execute(
        "SELECT imdb_id FROM watchlist WHERE user_id = ?", (user_id,)
    ).fetchall()}

    rating_rows = conn.execute(
        "SELECT imdb_id, score FROM user_ratings WHERE user_id = ?", (user_id,)
    ).fetchall()
    rating_map = {r["imdb_id"]: r["score"] for r in rating_rows}

    seen_ids = fav_ids | watch_ids | set(rating_map.keys())

    if not seen_ids:
        conn.close()
        return {
            "genre_weights": {},
            "avg_year": None,
            "seen_ids": seen_ids,
            "seen_titles": [],
            "fav_ids": fav_ids,
            "watch_ids": watch_ids,
            "rating_map": rating_map,
        }

    # Get genre/year data from our DB for movies the user interacted with
    placeholders = ",".join("?" * len(seen_ids))
    rows = conn.execute(f"""
        SELECT DISTINCT imdb_id, title, genres, year FROM movies
        WHERE imdb_id IN ({placeholders})
        ORDER BY id DESC
    """, list(seen_ids)).fetchall()
    conn.close()

    genre_weights: dict[str, float] = defaultdict(float)
    years: list[int] = []
    seen_titles: list[str] = []
    seen_imdb_for_genres: set[str] = set()

    for row in rows:
        iid = row["imdb_id"]
        if iid in seen_imdb_for_genres:
            continue  # Only count each movie once (latest snapshot)
        seen_imdb_for_genres.add(iid)

        if row["title"]:
            seen_titles.append(row["title"])

        # Weight: favorites=3, high ratings=score/3, watchlist=1
        weight = 1.0
        if iid in fav_ids:
            weight = 3.0
        elif iid in rating_map and rating_map[iid] >= 6:
            weight = rating_map[iid] / 3.0

        genres_str = row["genres"] or "[]"
        try:
            genres = json.loads(genres_str) if genres_str.startswith("[") else [genres_str]
        except (json.JSONDecodeError, TypeError):
            genres = []

        for g in genres:
            g = str(g).strip()
            if g:
                genre_weights[g] += weight

        if row["year"]:
            years.append(row["year"])

    # Normalize genre weights to 0-1
    if genre_weights:
        max_w = max(genre_weights.values())
        genre_weights = {g: w / max_w for g, w in genre_weights.items()}

    avg_year = sum(years) / len(years) if years else None

    return {
        "genre_weights": dict(genre_weights),
        "avg_year": avg_year,
        "seen_ids": seen_ids,
        "seen_titles": seen_titles,
        "fav_ids": fav_ids,
        "watch_ids": watch_ids,
        "rating_map": rating_map,
    }


def _personalization_boost(movie: dict, profile: dict) -> float:
    """
    Calculate a personalization multiplier based on user profile.
    Returns 0.8 - 1.2 (1.0 = neutral).
    """
    if not profile or not profile.get("genre_weights"):
        return 1.0

    boost = 1.0
    genres = movie.get("genres", [])
    genre_weights = profile["genre_weights"]

    # Genre affinity
    if genres and genre_weights:
        genre_score = sum(genre_weights.get(g, 0) for g in genres)
        genre_score /= max(len(genres), 1)
        # Map 0-1 → 0.9-1.15
        boost *= 0.9 + genre_score * 0.25

    # Era preference: slight boost for movies from similar era
    avg_year = profile.get("avg_year")
    movie_year = movie.get("year")
    if avg_year and movie_year:
        year_diff = abs(movie_year - avg_year)
        if year_diff <= 10:
            boost *= 1.03
        elif year_diff > 30:
            boost *= 0.97

    return max(0.8, min(1.2, boost))


# ── Core scoring helpers ─────────────────────────────────────────

def _score_first_degree(
    recs: list[dict],
    score_map: dict[str, float],
    rec_map: dict[str, dict],
    seed_genres: list[str] | None = None,
    seed_weight: float = 1.0,
) -> list[dict]:
    """Score first-degree moreLikeThis results with genre affinity. Returns all recs for expansion.

    `seed_weight` scales the contribution so a favourite-derived seed counts
    more than a watchlist one. Dampened with sqrt so heavy seeds don't dominate.
    Accumulating across seeds also gives cross-seed consensus: a title suggested
    by several of your seeds adds up and rises to the top."""
    w = seed_weight ** 0.5
    all_recs = []
    for rank, r in enumerate(recs):
        pos_score = 1.0 / (1 + rank * 0.1)
        iid = r["imdb_id"]

        # Genre affinity: genre-matching movies score higher
        genre_factor = 1.0
        if seed_genres:
            overlap = _genre_overlap_score(r.get("genres", []), seed_genres)
            genre_factor = 0.75 + overlap * 0.25  # 0.75 for no overlap, 1.0 for full

        if iid not in score_map:
            score_map[iid] = 0
            rec_map[iid] = r
        score_map[iid] += (1.0 + pos_score) * genre_factor * w
        all_recs.append(r)
    return all_recs


def _apply_expansion(
    expansion: dict[str, tuple[float, dict]],
    score_map: dict[str, float],
    rec_map: dict[str, dict],
    seed_genres: list[str] | None = None,
):
    """Merge 2nd-degree expansion results into score/rec maps.
    Genre-weights the confirmation boost so blockbusters with wrong genres
    don't inflate above targeted genre-matching discoveries."""
    for iid, (exp_score, movie) in expansion.items():
        if iid in score_map:
            # Genre-weighted confirmation boost
            genre_wt = 1.0
            if seed_genres:
                overlap = _genre_overlap_score(movie.get("genres", []), seed_genres)
                genre_wt = 0.5 + overlap * 0.5  # 0.5 for no overlap, 1.0 for full
            score_map[iid] += exp_score * 0.4 * genre_wt
        else:
            # New discovery from depth 2
            score_map[iid] = exp_score
            rec_map[iid] = movie
            movie["_expansion_only"] = True


def _build_final_list(
    score_map: dict[str, float],
    rec_map: dict[str, dict],
    exclude_ids: set[str],
    profile: dict,
    limit: int,
    seed_genres: list[str] | None = None,
    seed_titles: list[str] | None = None,
    content_type: str = "movie",
    seen_titles: list[str] | None = None,
    hide_countries: set[str] | None = None,
) -> list[dict]:
    """Apply content-type filter, quality filters, genre coherence, sequel penalty,
    franchise dedup, personalization, and return top results.
    Reserves ~30% of slots for expansion-only discoveries.
    Titles whose origin countries intersect `hide_countries` are dropped outright."""
    _STOP = {'the', 'a', 'an', 'of', 'and', 'in', 'on', 'at', 'to', 'for', 'is'}

    def _sig_words(title: str) -> list[str]:
        return [w for w in re.findall(r'[a-z0-9]+', title.lower())
                if w not in _STOP and len(w) > 1]

    # Build a set of seed title words for same-title filtering
    seed_title_words = set()
    if seed_titles:
        for t in seed_titles:
            seed_title_words.add(t.lower().strip())

    # Franchise keys to exclude: anything from a franchise the user already has
    # (favorites/ratings/watchlist) or that was used as a query seed. Liking one
    # Jujutsu Kaisen entry should hide every other Jujutsu Kaisen title.
    excluded_franchises = [
        k for k in (_franchise_key(t) for t in (list(seen_titles or []) + list(seed_titles or [])))
        if k
    ]

    scored_recs = []
    for iid in score_map:
        if iid in exclude_ids:
            continue
        movie = rec_map[iid]

        # Content-type filter: keep only movies/series/anime as requested
        if not _matches_content_type(movie, content_type):
            continue

        # Origin-country filter (e.g. hide Bollywood / India)
        if hide_countries and set(movie.get("countries") or []) & hide_countries:
            continue

        # Skip same-title-as-seed movies (e.g. "The Girl Next Door (2007)")
        title = movie.get("title", "")
        title_lower = title.lower().strip()
        if title_lower in seed_title_words:
            continue

        # Skip titles from a franchise the user already interacted with
        cand_franchise = _franchise_key(title)
        if cand_franchise and any(_same_franchise(cand_franchise, fk) for fk in excluded_franchises):
            continue

        is_discovery = movie.get("_expansion_only", False)

        # Quality filter: skip low-rated titles with enough votes
        rating = movie.get("rating")
        votes = movie.get("vote_count", 0)
        if rating is not None and rating < MIN_RATING and votes >= MIN_VOTES:
            continue
        # Skip very obscure titles (< 500 votes for all, < 1000 for discoveries)
        if votes < 500:
            continue
        if is_discovery and votes < 1000:
            continue
        # Skip expansion-only movies with zero genre overlap with seed
        if is_discovery and seed_genres and not set(movie.get("genres", [])) & set(seed_genres):
            continue

        # Sequel/spinoff penalty
        sp = _sequel_penalty(title)
        # Franchise sequel penalty: penalize movies containing seed title as substring
        for st in seed_title_words:
            if len(st) > 3 and st in title_lower and title_lower != st:
                sp *= 0.3
                break

        # Genre coherence: penalizes genre-mismatched results
        gc = 1.0
        if seed_genres:
            overlap = _genre_overlap_score(movie.get("genres", []), seed_genres)
            if is_discovery:
                gc = 0.50 + overlap * 0.50
            else:
                gc = 0.65 + overlap * 0.35

        # Personalized re-ranking
        pers = _personalization_boost(movie, profile)

        final_score = score_map[iid] * sp * gc * pers
        scored_recs.append((final_score, movie, is_discovery))

    # Add random jitter (±20%) so similarly-scored movies swap positions each time
    scored_recs = [
        (s * random.uniform(0.80, 1.20), m, d) for s, m, d in scored_recs
    ]
    scored_recs.sort(key=lambda x: -x[0])

    # Franchise dedup: skip movies whose title is too similar to an already-picked movie
    def _franchise_filter(candidates):
        result = []
        taken_words = []
        for item in candidates:
            words = _sig_words(item[1].get("title", ""))
            is_dup = False
            for tw in taken_words:
                common = set(words) & set(tw)
                shorter = min(len(words), len(tw))
                if shorter > 0 and len(common) / shorter >= 0.5:
                    is_dup = True
                    break
            if not is_dup:
                result.append(item)
                taken_words.append(words)
        return result

    # Split into main pool and discoveries, apply franchise dedup to each
    main_pool = _franchise_filter([(s, m) for s, m, d in scored_recs if not d])
    discovery_pool = _franchise_filter([(s, m) for s, m, d in scored_recs if d])

    # Reserve ~50% of slots for discoveries (more exposure for deep finds)
    discovery_slots = max(limit // 2, min(len(discovery_pool), 4))
    main_slots = limit - discovery_slots

    # Interleave: 1 main, 1 discovery (balanced exposure)
    result = []
    main_idx = 0
    disc_idx = 0
    main_used = 0
    disc_used = 0

    while len(result) < limit:
        added = False
        # Add 1 from main
        if main_idx < len(main_pool) and main_used < main_slots:
            result.append(main_pool[main_idx])
            main_idx += 1
            main_used += 1
            added = True
        # Add 1 discovery
        if disc_idx < len(discovery_pool) and disc_used < discovery_slots:
            result.append(discovery_pool[disc_idx])
            disc_idx += 1
            disc_used += 1
            added = True
        if not added:
            break

    # Fill remaining from either pool
    while len(result) < limit and main_idx < len(main_pool):
        result.append(main_pool[main_idx])
        main_idx += 1
    while len(result) < limit and disc_idx < len(discovery_pool):
        result.append(discovery_pool[disc_idx])
        disc_idx += 1

    # Match score: rank-based so it decays smoothly (100% → ~62%) instead of
    # cratering to single digits. The interleaving puts deep "discovery" picks
    # mid-list; their raw scores are low, but they're still good suggestions, so
    # a position-based score reads honestly ("how relevant in this ranked list")
    # rather than showing a scary "3% match".
    final = result[:limit]
    n = max(len(final) - 1, 1)
    for idx, (score, rec) in enumerate(final):
        rec["match_score"] = round(100 - (idx / n) * 38)
        rec.pop("_source", None)
        rec.pop("tmdb_id", None)
        rec.pop("_expansion_only", None)
        rec.pop("_tmdb_injected", None)

    return [r for _, r in final]


# ── Taste seed selection (whole-list, weighted, genre-covering) ──

def _select_taste_seeds(
    candidate_ids: list[str],
    weight_fn,
    genres_fn,
    max_seeds: int = MAX_TASTE_SEEDS,
    diversity: float = TASTE_DIVERSITY,
) -> list[str]:
    """Pick seeds from the user's WHOLE taste list, greedily balancing each
    title's weight (favourite > high rating > watchlist) against genre coverage.

    Without coverage, a list dominated by one nicho (e.g. shounen anime) would
    only ever seed that nicho. The coverage term down-weights genres already
    represented among picked seeds, so every facet of the user's taste gets a
    seed. `diversity` in [0,1] blends the two: 0 = pure weight (focused),
    1 = pure coverage (diverse), 0.5 = balanced."""
    selected: list[str] = []
    genre_count: dict[str, int] = defaultdict(int)
    remaining = list(dict.fromkeys(candidate_ids))  # de-dupe, keep order

    while remaining and len(selected) < max_seeds:
        def score(iid: str) -> tuple:
            w = max(weight_fn(iid), 0.1)
            gs = genres_fn(iid) or []
            cover = 1.0
            if gs:
                rep = sum(genre_count[g] for g in gs) / len(gs)
                cover = 1.0 / (1.0 + rep)
            blended = (w ** (1.0 - diversity)) * (cover ** diversity)
            return (blended, w, iid)  # deterministic tie-break on weight then id

        best = max(remaining, key=score)
        selected.append(best)
        remaining.remove(best)
        for g in (genres_fn(best) or []):
            genre_count[g] += 1

    return selected


# ── Main recommendation function ────────────────────────────────

async def get_recommendations(
    user_id: int | None = None,
    query: str = "",
    content_type: str = "movie",
    limit: int = 20,
    exclude_ids: list[str] | None = None,
    hide_countries: list[str] | None = None,
) -> dict:

    based_on: list[dict] = []
    sources_used: list[str] = []
    already_seen = set(exclude_ids or [])
    hide_set = {c.strip().upper() for c in (hide_countries or []) if c.strip()}

    async with httpx.AsyncClient(timeout=20.0) as client:

        # ═══ QUERY MODE ═══════════════════════════════════════════
        if query:
            # 1) Resolve query parts to IMDb IDs
            resolved = await _resolve_title_ids(query, client)

            if not resolved:
                return {
                    "recommendations": [],
                    "reason": "Could not find matching titles",
                    "based_on": [],
                    "sources": [],
                }

            seed_imdb_ids: set[str] = set()
            score_map: dict[str, float] = {}
            rec_map: dict[str, dict] = {}

            sources_used.append("IMDb")

            # 2) Fetch 1st-degree moreLikeThis for each seed (parallel)
            seed_tasks = [
                _imdb_more_like_this(ref["imdb_id"], client, count=50)
                for ref in resolved
            ]
            seed_results = await asyncio.gather(*seed_tasks, return_exceptions=True)

            first_degree_all: list[dict] = []
            seed_genres: list[str] = []
            for result in seed_results:
                if isinstance(result, Exception):
                    continue
                seed, recs = result
                if seed:
                    based_on.append({
                        "imdb_id": seed["imdb_id"],
                        "title": seed["title"],
                        "year": seed.get("year"),
                        "rating": seed.get("rating"),
                        "genres": seed.get("genres", []),
                    })
                    seed_imdb_ids.add(seed["imdb_id"])
                    for g in seed.get("genres", []):
                        if g not in seed_genres:
                            seed_genres.append(g)
                first_degree_all.extend(
                    _score_first_degree(recs, score_map, rec_map, seed_genres=seed_genres)
                )

            # 3) Deep Seed Expansion: 2nd-degree via top 1st-degree results
            seed_titles = [b["title"] for b in based_on]
            expansion = await _expand_seeds(
                first_degree_all, seed_genres, seed_imdb_ids, client,
                top_n=20, count=50, seed_titles=seed_titles,
            )
            _apply_expansion(expansion, score_map, rec_map, seed_genres=seed_genres)

            # TMDb multi-source fusion (optional)
            if TMDB_API_KEY:
                tmdb_results = await _fetch_tmdb_for_seeds(resolved, client)
                if tmdb_results:
                    sources_used.append("TMDb")
                    await _merge_tmdb_into_scores(
                        tmdb_results, score_map, rec_map, seed_imdb_ids, client
                    )

            # Build user profile (for personalization + already-seen removal)
            profile = _build_user_profile(user_id) if user_id else {}
            seen_ids = profile.get("seen_ids", set())
            exclude = seed_imdb_ids | seen_ids | already_seen

            # Final list with quality filter + personalization + genre coherence
            seed_titles = [b["title"] for b in based_on]
            recommendations = _build_final_list(
                score_map, rec_map, exclude, profile, limit,
                seed_genres=seed_genres,
                seed_titles=seed_titles,
                content_type=content_type,
                seen_titles=profile.get("seen_titles", []),
                hide_countries=hide_set,
            )

            reason_titles = ", ".join(b["title"] for b in based_on[:5])
            return {
                "recommendations": recommendations,
                "reason": f"Similar to {reason_titles}",
                "based_on": based_on,
                "sources": sources_used,
            }

        # ═══ TASTE MODE ═══════════════════════════════════════════
        if user_id:
            profile = _build_user_profile(user_id)
            fav_ids = profile.get("fav_ids", set())
            watch_ids = profile.get("watch_ids", set())
            rating_map = profile.get("rating_map", {})

            if not fav_ids and not watch_ids and not rating_map:
                return {
                    "recommendations": [],
                    "reason": "Add favorites, watchlist items, or ratings to get recommendations",
                    "based_on": [],
                    "sources": [],
                }

            seen_ids = profile.get("seen_ids", set())
            user_exclude = fav_ids | watch_ids | set(rating_map.keys())
            disliked_ids = {iid for iid, s in rating_map.items() if s <= DISLIKE_THRESHOLD}

            # Per-title metadata (content_type + genres) for the WHOLE list
            meta = {m["imdb_id"]: m for m in get_movies_by_ids(list(seen_ids))}

            def _weight_fn(iid: str) -> float:
                if iid in fav_ids:
                    return 3.0
                s = rating_map.get(iid)
                if s is not None and s >= 6:
                    return s / 3.0
                if iid in watch_ids:
                    return 1.0
                return 0.6  # rated 4-5: mild positive

            def _genres_fn(iid: str) -> list[str]:
                g = (meta.get(iid) or {}).get("genres")
                return g if isinstance(g, list) else []

            # Seed pool: same content type as requested (fall back to the whole
            # list if the user has nothing of that type), minus disliked titles.
            pool = [iid for iid in seen_ids if iid not in disliked_ids]
            typed = [iid for iid in pool
                     if (meta.get(iid) or {}).get("content_type") == content_type]
            candidate_ids = typed if typed else pool

            # Sample seeds across the whole list: weighted + genre-covering
            seed_ids = _select_taste_seeds(candidate_ids, _weight_fn, _genres_fn)

            # Core genres = the user's dominant tastes (for coherence/affinity).
            gw = profile.get("genre_weights", {})
            seed_genres = [g for g, w in sorted(gw.items(), key=lambda x: -x[1]) if w >= 0.25][:8]

            score_map: dict[str, float] = {}
            rec_map: dict[str, dict] = {}

            # ── Algorithm: IMDb + expansion ──
            sources_used.append("IMDb")

            seed_tasks = [
                _imdb_more_like_this(iid, client, count=40)
                for iid in seed_ids
            ]
            seed_results = await asyncio.gather(*seed_tasks, return_exceptions=True)

            first_degree_all: list[dict] = []
            for iid, result in zip(seed_ids, seed_results):
                if isinstance(result, Exception):
                    continue
                seed, recs = result
                if seed:
                    based_on.append({
                        "imdb_id": seed["imdb_id"],
                        "title": seed["title"],
                        "year": seed.get("year"),
                        "rating": seed.get("rating"),
                        "genres": seed.get("genres", []),
                    })
                    if not seed_genres:
                        for g in seed.get("genres", []):
                            if g not in seed_genres:
                                seed_genres.append(g)
                first_degree_all.extend(
                    _score_first_degree(
                        recs, score_map, rec_map,
                        seed_genres=seed_genres, seed_weight=_weight_fn(iid),
                    )
                )

            # Show only the heaviest seeds as UI tags (the whole list still drives results)
            based_on.sort(key=lambda b: -_weight_fn(b["imdb_id"]))
            based_on = based_on[:8]

            seed_titles_taste = [b["title"] for b in based_on]
            expansion = await _expand_seeds(
                first_degree_all,
                seed_genres,
                user_exclude,
                client,
                top_n=20, count=50, seed_titles=seed_titles_taste,
            )
            _apply_expansion(expansion, score_map, rec_map, seed_genres=seed_genres)

            if TMDB_API_KEY and seed_ids:
                tmdb_seeds = [{"imdb_id": iid} for iid in seed_ids[:3]]
                tmdb_results = await _fetch_tmdb_for_seeds(tmdb_seeds, client)
                if tmdb_results:
                    sources_used.append("TMDb")
                    await _merge_tmdb_into_scores(
                        tmdb_results, score_map, rec_map, user_exclude, client
                    )

            seed_titles = [b["title"] for b in based_on]
            recommendations = _build_final_list(
                score_map, rec_map, user_exclude | already_seen, profile, limit,
                seed_genres=seed_genres,
                seed_titles=seed_titles,
                content_type=content_type,
                seen_titles=profile.get("seen_titles", []),
                hide_countries=hide_set,
            )

            return {
                "recommendations": recommendations,
                "reason": "Based on your taste",
                "based_on": based_on,
                "sources": sources_used,
            }

    return {
        "recommendations": [],
        "reason": "Provide a search query or sign in",
        "based_on": [],
        "sources": [],
    }
