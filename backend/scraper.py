import logging
from typing import Optional

import httpx

logger = logging.getLogger(__name__)

GRAPHQL_URL = "https://caching.graphql.imdb.com/"

HEADERS = {
    "Content-Type": "application/json",
    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    "Accept": "application/json",
    "Accept-Language": "en-US,en;q=0.5",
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
          ratingsSummary { aggregateRating voteCount }
          runtime { seconds }
          primaryImage { url width height }
          titleGenres { genres { genre { text } } }
          certificate { rating }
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
            "current_rank": current_rank,
            "position_change": position_change,
            "change_direction": change_direction,
        }
    except Exception as e:
        logger.error(f"Error parsing title node: {e}")
        return None


async def scrape_content(content_type: str = "movie") -> list[dict]:
    """Scan IMDb titles sorted by popularity and return the top gainers."""
    constraints = CONTENT_CONSTRAINTS.get(content_type, CONTENT_CONSTRAINTS["movie"])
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
                        and item["current_rank"] <= MAX_RANK):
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
