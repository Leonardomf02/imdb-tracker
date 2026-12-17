import logging
from datetime import date, timedelta
from typing import Optional

import httpx

logger = logging.getLogger(__name__)

GRAPHQL_URL = "https://caching.graphql.imdb.com/"

HEADERS = {
    "Content-Type": "application/json",
    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    "Accept": "application/json",
    "Accept-Language": "en-US,en;q=0.5",
    # IMDb started rejecting the GraphQL endpoint with 403 unless the request
    # looks like it came from the site itself.
    "Origin": "https://www.imdb.com",
    "Referer": "https://www.imdb.com/",
}

# Use advancedTitleSearch to scan a broad range of movies sorted by current
# popularity.  This lets us discover movies that made *huge* jumps (e.g.
# from rank 80 000 to rank 2 000) which the small 100-movie chart can't show.
SEARCH_QUERY_TEMPLATE = """
query PopularTitles($first: Int!, $after: String) {
  advancedTitleSearch(
    first: $first
    after: $after
    sort: {sortBy: POPULARITY sortOrder: ASC}
    constraints: {%s}
  ) {
    edges {
      node {
        title {
          id
          titleText { text }
          originalTitleText { text }
          releaseYear { year }
          releaseDate { year month day }
          ratingsSummary { aggregateRating voteCount }
          runtime { seconds }
          primaryImage { url width height }
          titleGenres { genres { genre { text } } }
          certificate { rating }
          countriesOfOrigin { countries { id } }
          meterRanking { currentRank rankChange { changeDirection difference } }
        }
      }
    }
    pageInfo { hasNextPage endCursor }
    total
  }
}
"""

CONTENT_CONSTRAINTS = {
    "movie": 'titleTypeConstraint: {anyTitleTypeIds: ["movie"]}',
    "series": 'titleTypeConstraint: {anyTitleTypeIds: ["tvSeries", "tvMiniSeries"]}',
    "anime": 'titleTypeConstraint: {anyTitleTypeIds: ["tvSeries", "tvMiniSeries"]}, genreConstraint: {allGenreIds: ["Animation"]}, originCountryConstraint: {anyCountries: ["JP"]}',
}

# How many movies to scan from the popularity list (pages of 200)
# We scan the top 5000 to capture a wider range of movies.
SCAN_PAGES = 25  # 25 × 200 = 5 000 movies scanned
PAGE_SIZE = 200
MAX_RANK = 5000


def parse_title_node(title: dict) -> Optional[dict]:
    """Parse a single title node from the advancedTitleSearch response."""
    try:
        title_id = title.get("id", "")
        name = title.get("titleText", {}).get("text", "Unknown")
        original_name = title.get("originalTitleText", {}).get("text", name)

        release_year_obj = title.get("releaseYear") or {}
        year = release_year_obj.get("year")

        rating_obj = title.get("ratingsSummary") or {}
        rating = rating_obj.get("aggregateRating")
        vote_count = rating_obj.get("voteCount", 0)

        runtime_obj = title.get("runtime") or {}
        runtime_seconds = runtime_obj.get("seconds")
        runtime_minutes = runtime_seconds // 60 if runtime_seconds else None

        poster_obj = title.get("primaryImage") or {}
        poster_url = poster_obj.get("url", "")
        poster_width = poster_obj.get("width")
        poster_height = poster_obj.get("height")

        genres_obj = title.get("titleGenres") or {}
        genres = []
        if genres_obj.get("genres"):
            genres = [g.get("genre", {}).get("text", "") for g in genres_obj["genres"]]

        meter_ranking = title.get("meterRanking") or {}
        current_rank = meter_ranking.get("currentRank")
        rank_change = meter_ranking.get("rankChange") or {}

        change_direction = rank_change.get("changeDirection", "FLAT")
        difference = rank_change.get("difference", 0)

        if change_direction == "DOWN":
            position_change = -difference
        elif change_direction == "UP":
            position_change = difference
        else:
            position_change = 0

        certificate_obj = title.get("certificate") or {}
        certificate = certificate_obj.get("rating", "")

        countries_obj = (title.get("countriesOfOrigin") or {}).get("countries") or []
        countries = [c.get("id") for c in countries_obj if c.get("id")]

        # Keep only the precision IMDb actually knows: "2026", "2026-06" or
        # "2026-06-04". Defaulting missing month/day to 01 would fake an exact
        # date (and render as Jan 1), so we stop at the last known part.
        release_obj = title.get("releaseDate") or {}
        release_date = None
        if release_obj.get("year"):
            release_date = f"{release_obj['year']:04d}"
            if release_obj.get("month"):
                release_date += f"-{release_obj['month']:02d}"
                if release_obj.get("day"):
                    release_date += f"-{release_obj['day']:02d}"

        return {
            "imdb_id": title_id,
            "title": name,
            "original_title": original_name,
            "year": year,
            "rating": rating,
            "vote_count": vote_count,
            "runtime_minutes": runtime_minutes,
            "poster_url": poster_url,
            "poster_width": poster_width,
            "poster_height": poster_height,
            "genres": genres,
            "certificate": certificate,
            "countries": countries,
            "current_rank": current_rank,
            "position_change": position_change,
            "change_direction": change_direction,
            "release_date": release_date,
        }
    except Exception as e:
        logger.error(f"Error parsing title node: {e}")
        return None


def is_released(item: dict, today: str) -> bool:
    """A title counts as released once its known release date has passed.

    IMDb reports partial dates ("2027", "2027-06"), so compare on the prefix we
    have: "2027" >= "2026" already tells us it is in the future. A title with no
    date at all but a future year is also unreleased.
    """
    release_date = item.get("release_date")
    if release_date:
        return release_date <= today[: len(release_date)]
    year = item.get("year")
    return year is None or year <= int(today[:4])


async def scrape_content(content_type: str = "movie") -> list[dict]:
    """Scan IMDb titles sorted by popularity and return the top gainers.

    Unreleased titles are excluded: they can't be watched yet and they live in
    the Upcoming feed instead."""
    today = date.today().isoformat()
    base = CONTENT_CONSTRAINTS.get(content_type, CONTENT_CONSTRAINTS["movie"])
    constraints = f'{base}, releaseDateConstraint: {{releaseDateRange: {{end: "{today}"}}}}'
    query = SEARCH_QUERY_TEMPLATE % constraints

    all_movies: list[dict] = []
    total_scanned = 0
    cursor = None

    async with httpx.AsyncClient(timeout=30.0) as client:
        for page in range(1, SCAN_PAGES + 1):
            variables: dict = {"first": PAGE_SIZE}
            if cursor:
                variables["after"] = cursor

            try:
                response = await client.post(
                    GRAPHQL_URL,
                    json={"query": query, "variables": variables},
                    headers=HEADERS,
                )
                response.raise_for_status()
            except Exception as e:
                logger.error(f"HTTP error on page {page} for {content_type}: {e}")
                break

            data = response.json()
            if "errors" in data:
                logger.error(f"GraphQL error on page {page} for {content_type}: {data['errors'][0].get('message', '')[:200]}")
                break

            search = data.get("data", {}).get("advancedTitleSearch", {})
            edges = search.get("edges", [])
            if not edges:
                break

            total_scanned += len(edges)

            for edge in edges:
                title_node = edge.get("node", {}).get("title", {})
                item = parse_title_node(title_node)
                if (item and item["current_rank"] is not None
                        and item["current_rank"] <= MAX_RANK
                        and is_released(item, today)):
                    all_movies.append(item)

            page_info = search.get("pageInfo", {})
            cursor = page_info.get("endCursor")
            if not page_info.get("hasNextPage"):
                break

            if page % 10 == 0:
                logger.info(f"Scraping progress: page {page}/{SCAN_PAGES}, scanned {total_scanned} {content_type}, found {len(all_movies)} movies")

    if not all_movies:
        logger.warning(f"No movies found for {content_type}")
        return []

    all_movies.sort(key=lambda m: m["position_change"], reverse=True)

    logger.info(
        f"Scraped {total_scanned} {content_type} titles total. "
        f"Returning {len(all_movies)} movies."
    )
    return all_movies


async def scrape_moviemeter() -> list[dict]:
    """Backward-compatible wrapper."""
    return await scrape_content("movie")


# ── Upcoming / Most Anticipated releases ─────────────────────────

# Same shape as the popularity scan, but adds releaseDate (used to display the
# estreia date) and asks for unreleased titles only. Sorting by POPULARITY
# surfaces the most-anticipated/buzzed titles first.
UPCOMING_QUERY_TEMPLATE = """
query UpcomingTitles($first: Int!, $after: String) {
  advancedTitleSearch(
    first: $first
    after: $after
    sort: {sortBy: POPULARITY sortOrder: ASC}
    constraints: {%s}
  ) {
    edges {
      node {
        title {
          id
          titleText { text }
          originalTitleText { text }
          releaseYear { year }
          releaseDate { year month day }
          ratingsSummary { aggregateRating voteCount }
          runtime { seconds }
          primaryImage { url width height }
          titleGenres { genres { genre { text } } }
          certificate { rating }
          countriesOfOrigin { countries { id } }
          meterRanking { currentRank }
        }
      }
    }
    pageInfo { hasNextPage endCursor }
  }
}
"""


async def fetch_upcoming(content_type: str = "movie", limit: int = 60) -> list[dict]:
    """Fetch the most-anticipated unreleased titles of a given content type.

    Filters to titles releasing from tomorrow onwards and orders them by IMDb
    popularity (the buzz/anticipation signal)."""
    start = (date.today() + timedelta(days=1)).isoformat()
    base = CONTENT_CONSTRAINTS.get(content_type, CONTENT_CONSTRAINTS["movie"])
    constraints = f'{base}, releaseDateConstraint: {{releaseDateRange: {{start: "{start}"}}}}'
    query = UPCOMING_QUERY_TEMPLATE % constraints

    items: list[dict] = []
    cursor = None
    async with httpx.AsyncClient(timeout=30.0) as client:
        # A couple of pages of 100 is plenty for an anticipation feed.
        for _ in range(3):
            variables: dict = {"first": 100}
            if cursor:
                variables["after"] = cursor
            try:
                response = await client.post(
                    GRAPHQL_URL,
                    json={"query": query, "variables": variables},
                    headers=HEADERS,
                )
                response.raise_for_status()
            except Exception as e:
                logger.error(f"HTTP error fetching upcoming {content_type}: {e}")
                break

            data = response.json()
            if "errors" in data:
                logger.error(f"GraphQL error fetching upcoming {content_type}: {data['errors'][0].get('message', '')[:200]}")
                break

            search = data.get("data", {}).get("advancedTitleSearch", {})
            edges = search.get("edges", [])
            if not edges:
                break

            for edge in edges:
                title_node = edge.get("node", {}).get("title", {})
                item = parse_title_node(title_node)
                # Keep only titles with a poster and a known release date
                if item and item.get("release_date") and item.get("poster_url"):
                    items.append(item)

            if len(items) >= limit:
                break
            page_info = search.get("pageInfo", {})
            cursor = page_info.get("endCursor")
            if not page_info.get("hasNextPage"):
                break

    items.sort(key=lambda m: m["release_date"])
    logger.info(f"Fetched {len(items)} upcoming {content_type} titles")
    return items[:limit]
