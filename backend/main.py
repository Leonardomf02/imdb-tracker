import logging
from contextlib import asynccontextmanager
import random

import os

try:
    from dotenv import load_dotenv
    load_dotenv()
except ImportError:
    pass

import httpx
from fastapi import FastAPI, HTTPException, Query, Depends, Header
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field
from apscheduler.schedulers.asyncio import AsyncIOScheduler
import jwt
from datetime import datetime, timedelta, timezone

from scraper import scrape_content
from recommender import get_recommendations, search_imdb, lookup_movies_by_ids
from database import (
    init_db, save_snapshot, get_latest_snapshot, get_top_movers,
    get_snapshot_history, get_movie_history,
    create_user, get_user_by_username, verify_password,
    add_favorite, remove_favorite, get_favorites,
    add_to_watchlist, remove_from_watchlist, get_watchlist,
    rate_movie, remove_rating, get_user_ratings,
    get_movies_by_ids,
    get_user_preferences, save_user_preferences, skip_onboarding,
    get_tmdb_mapping, save_tmdb_mapping,
)

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s"
)
logger = logging.getLogger(__name__)

JWT_SECRET = os.environ.get("JWT_SECRET", "imdb-tracker-secret-key-change-in-production")
JWT_ALGORITHM = "HS256"
JWT_EXPIRE_HOURS = 72

TMDB_API_KEY = os.environ.get("TMDB_API_KEY", "")
TMDB_FIND_URL = "https://api.themoviedb.org/3/find/{imdb_id}"

scheduler = AsyncIOScheduler()


async def scheduled_scrape():
    """Run the scraper for all content types and save results to database."""
    for ct in ("movie", "series", "anime"):
        try:
            logger.info(f"Starting scheduled scrape for {ct}...")
            items = await scrape_content(ct)
            if items:
                snapshot_id = save_snapshot(items, ct)
                logger.info(f"Scrape complete for {ct}. Snapshot ID: {snapshot_id}, Count: {len(items)}")
            else:
                logger.warning(f"Scheduled scrape returned no items for {ct}")
        except Exception as e:
            logger.error(f"Scheduled scrape failed for {ct}: {e}")


@asynccontextmanager
async def lifespan(app: FastAPI):
    init_db()
    
    # Do initial scrape if no data exists for any content type
    for ct in ("movie", "series", "anime"):
        existing = get_latest_snapshot(ct)
        if not existing:
            logger.info(f"No existing data found for {ct}. Running initial scrape...")
            try:
                items = await scrape_content(ct)
                if items:
                    save_snapshot(items, ct)
                    logger.info(f"Initial scrape for {ct}: {len(items)} items saved")
            except Exception as e:
                logger.error(f"Initial scrape failed for {ct}: {e}")
    
    # Schedule scraping every 6 hours
    scheduler.add_job(scheduled_scrape, "interval", hours=6, id="scrape_moviemeter")
    scheduler.start()
    logger.info("Scheduler started - scraping every 6 hours")
    
    yield
    
    scheduler.shutdown()


app = FastAPI(
    title="IMDb Popularity Tracker",
    description="Track which movies are rising the most in IMDb's popularity rankings",
    version="2.0.0",
    lifespan=lifespan,
)

CORS_ORIGINS = [
    "http://localhost:3000", "http://127.0.0.1:3000",
    "http://localhost:5173", "http://127.0.0.1:5173",
]
# Add production frontend URL from env var (e.g. https://myapp.vercel.app)
if os.environ.get("FRONTEND_URL"):
    CORS_ORIGINS.append(os.environ["FRONTEND_URL"])

app.add_middleware(
    CORSMiddleware,
    allow_origins=CORS_ORIGINS,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/api/movies")
async def get_movies(
    sort_by: str = Query("biggest_gainers", description="Sort by: biggest_gainers, rank, rating, most_voted"),
    limit: int = Query(5000, ge=1, le=5000),
    max_rank: int = Query(5000, ge=1, le=5000, description="Only include movies with current_rank <= max_rank"),
    content_type: str = Query("movie", description="Content type: movie, series, anime"),
):
    """Get titles from IMDb popularity chart."""
    snapshot = get_latest_snapshot(content_type)
    if not snapshot:
        raise HTTPException(status_code=404, detail="No data available. Try triggering a scrape first.")
    
    movies = [m for m in snapshot["movies"] if m["current_rank"] <= max_rank]
    
    if sort_by == "biggest_gainers":
        movies.sort(key=lambda m: m["position_change"], reverse=True)
    elif sort_by == "rank":
        movies.sort(key=lambda m: m["current_rank"])
    elif sort_by == "rating":
        movies.sort(key=lambda m: m["rating"] or 0, reverse=True)
    elif sort_by == "most_voted":
        movies.sort(key=lambda m: m.get("vote_count") or 0, reverse=True)
    
    return {
        "scraped_at": snapshot["scraped_at"],
        "total_movies": len(snapshot["movies"]),
        "movies": movies[:limit],
    }


@app.get("/api/search")
async def search_titles(
    q: str = Query(..., min_length=2, max_length=200, description="Search query"),
    limit: int = Query(20, ge=1, le=50),
):
    """Search IMDb directly for any movie/series/anime by title."""
    results = await search_imdb(q, limit=limit)
    return {"results": results, "total": len(results)}


@app.get("/api/movie/{imdb_id}/history")
async def get_movie_rank_history(imdb_id: str, limit: int = Query(30, ge=1, le=100)):
    """Get the ranking history for a specific movie."""
    history = get_movie_history(imdb_id, limit=limit)
    if not history:
        raise HTTPException(status_code=404, detail="Movie not found in tracked data")
    return {"imdb_id": imdb_id, "history": history}


@app.get("/api/snapshots")
async def get_snapshots(limit: int = Query(30, ge=1, le=100)):
    """Get the history of scraping snapshots."""
    snapshots = get_snapshot_history(limit=limit)
    return {"count": len(snapshots), "snapshots": snapshots}


@app.post("/api/scrape")
async def trigger_scrape(
    content_type: str = Query("movie", description="Content type: movie, series, anime"),
):
    """Manually trigger a new scrape for a specific content type."""
    try:
        items = await scrape_content(content_type)
        if not items:
            raise HTTPException(status_code=500, detail=f"Scrape returned no items for {content_type}")
        snapshot_id = save_snapshot(items, content_type)
        return {
            "status": "success",
            "snapshot_id": snapshot_id,
            "movies_count": len(items),
            "content_type": content_type,
        }
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Manual scrape failed for {content_type}: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/api/stats")
async def get_stats(
    content_type: str = Query("movie", description="Content type: movie, series, anime"),
):
    """Get summary statistics about the current top gainers."""
    snapshot = get_latest_snapshot(content_type)
    if not snapshot:
        return {"has_data": False}
    
    movies = snapshot["movies"]
    rated_movies = [m for m in movies if m["rating"]]
    
    biggest_gainer = max(movies, key=lambda m: m["position_change"]) if movies else None
    
    avg_change = round(sum(m["position_change"] for m in movies) / max(len(movies), 1))
    max_change = max((m["position_change"] for m in movies), default=0)
    min_change = min((m["position_change"] for m in movies), default=0)
    
    return {
        "has_data": True,
        "scraped_at": snapshot["scraped_at"],
        "total_movies": len(movies),
        "biggest_gainer": biggest_gainer,
        "avg_change": avg_change,
        "max_change": max_change,
        "min_change": min_change,
        "avg_rating": round(sum(m["rating"] for m in rated_movies) / max(len(rated_movies), 1), 1),
    }


# ─── TMDB lookup (for embed player) ──────────────────────────────

@app.get("/api/tmdb-id/{imdb_id}")
async def get_tmdb_id(imdb_id: str):
    """Resolve an IMDb ID to its TMDB ID and media type. Cached in SQLite."""
    if not imdb_id.startswith("tt"):
        raise HTTPException(status_code=400, detail="Invalid IMDb ID")

    cached = get_tmdb_mapping(imdb_id)
    if cached:
        return cached

    if not TMDB_API_KEY:
        raise HTTPException(
            status_code=503,
            detail="TMDB_API_KEY not configured. Watch feature unavailable.",
        )

    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            resp = await client.get(
                TMDB_FIND_URL.format(imdb_id=imdb_id),
                params={"api_key": TMDB_API_KEY, "external_source": "imdb_id"},
            )
            resp.raise_for_status()
            data = resp.json()
    except httpx.HTTPError as e:
        logger.error(f"TMDB lookup failed for {imdb_id}: {e}")
        raise HTTPException(status_code=502, detail="TMDB lookup failed")

    if data.get("movie_results"):
        tmdb_id = data["movie_results"][0]["id"]
        media_type = "movie"
    elif data.get("tv_results"):
        tmdb_id = data["tv_results"][0]["id"]
        media_type = "tv"
    else:
        save_tmdb_mapping(imdb_id, None, None)
        raise HTTPException(status_code=404, detail="Not found on TMDB")

    save_tmdb_mapping(imdb_id, tmdb_id, media_type)
    return {"tmdb_id": tmdb_id, "media_type": media_type}


# ─── Auth helpers ────────────────────────────────────────────────

class AuthBody(BaseModel):
    username: str = Field(min_length=3, max_length=30)
    password: str = Field(min_length=4, max_length=128)


class RatingBody(BaseModel):
    score: float = Field(ge=0, le=10)


def create_token(user_id: int, username: str) -> str:
    payload = {
        "sub": str(user_id),
        "username": username,
        "exp": datetime.now(timezone.utc) + timedelta(hours=JWT_EXPIRE_HOURS),
    }
    return jwt.encode(payload, JWT_SECRET, algorithm=JWT_ALGORITHM)


def get_current_user(authorization: str | None = Header(None)) -> dict:
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Not authenticated")
    token = authorization.split(" ", 1)[1]
    try:
        payload = jwt.decode(token, JWT_SECRET, algorithms=[JWT_ALGORITHM])
        return {"id": int(payload["sub"]), "username": payload["username"]}
    except jwt.ExpiredSignatureError:
        raise HTTPException(status_code=401, detail="Token expired")
    except jwt.InvalidTokenError:
        raise HTTPException(status_code=401, detail="Invalid token")


# ─── Auth endpoints ──────────────────────────────────────────────

@app.post("/api/auth/register")
async def register(body: AuthBody):
    user = create_user(body.username, body.password)
    if not user:
        raise HTTPException(status_code=409, detail="Username already exists")
    token = create_token(user["id"], user["username"])
    return {"token": token, "user": {"id": user["id"], "username": user["username"], "display_name": user["display_name"]}}


@app.post("/api/auth/login")
async def login(body: AuthBody):
    user = get_user_by_username(body.username)
    if not user or not verify_password(body.password, user["password_hash"]):
        raise HTTPException(status_code=401, detail="Invalid credentials")
    token = create_token(user["id"], user["username"])
    return {"token": token, "user": {"id": user["id"], "username": user["username"], "display_name": user["display_name"]}}


@app.get("/api/user/me")
async def get_me(current_user: dict = Depends(get_current_user)):
    user = get_user_by_username(current_user["username"])
    if not user:
        raise HTTPException(status_code=404, detail="User not found")
    favs = get_favorites(user["id"])
    watch = get_watchlist(user["id"])
    ratings = get_user_ratings(user["id"])
    prefs = get_user_preferences(user["id"])
    return {
        "id": user["id"],
        "username": user["username"],
        "display_name": user["display_name"],
        "favorites": favs,
        "watchlist": watch,
        "ratings": ratings,
        "preferences": prefs,
    }


class LookupBody(BaseModel):
    imdb_ids: list[str] = Field(default_factory=list, max_length=200)


@app.post("/api/movies/lookup")
async def movies_lookup(body: LookupBody):
    """Look up full movie data for a list of IMDb IDs."""
    if not body.imdb_ids:
        return {"movies": []}
    # Cap at 200 to prevent abuse
    ids = body.imdb_ids[:200]
    movies = await lookup_movies_by_ids(ids)
    return {"movies": movies}


# ─── User Preferences endpoints ─────────────────────────────────

class PreferencesBody(BaseModel):
    genres: list[str] = Field(default_factory=list, max_length=20)
    decades: list[str] = Field(default_factory=list)


@app.put("/api/user/preferences")
async def update_preferences(body: PreferencesBody, current_user: dict = Depends(get_current_user)):
    prefs = save_user_preferences(current_user["id"], body.genres, body.decades)
    return {"status": "ok", "preferences": prefs}


@app.post("/api/user/preferences/skip")
async def skip_prefs(current_user: dict = Depends(get_current_user)):
    skip_onboarding(current_user["id"])
    return {"status": "ok"}


# ─── For You (preference-based) endpoint ────────────────────────

DECADE_RANGES = {
    "Before 1980": (0, 1979),
    "1980s": (1980, 1989),
    "1990s": (1990, 1999),
    "2000s": (2000, 2009),
    "2010s": (2010, 2019),
    "2020s": (2020, 2029),
}


@app.get("/api/movies/for-you")
async def get_for_you(
    content_type: str = Query("movie"),
    limit: int = Query(100, ge=1, le=500),
    current_user: dict = Depends(get_current_user),
):
    """Get movies matching user's genre + decade preferences (including favorites), sorted by rating."""
    prefs = get_user_preferences(current_user["id"])
    if not prefs or (not prefs.get("genres") and not prefs.get("decades")):
        raise HTTPException(status_code=400, detail="No preferences set. Update your preferences first.")

    snapshot = get_latest_snapshot(content_type)
    if not snapshot:
        raise HTTPException(status_code=404, detail="No data available.")

    pref_genres = set(prefs.get("genres") or [])
    pref_decades = prefs.get("decades") or []

    # Also incorporate genres from user's favorites
    fav_ids = get_favorites(current_user["id"])
    if fav_ids:
        fav_movies = get_movies_by_ids(fav_ids)
        for m in fav_movies:
            if m.get("content_type") == content_type and m.get("genres"):
                pref_genres.update(m["genres"])

    year_ranges = [DECADE_RANGES[d] for d in pref_decades if d in DECADE_RANGES]

    fav_set = set(fav_ids)

    def matches_year(year):
        if not year_ranges:
            return True
        if not year:
            return False
        return any(lo <= year <= hi for lo, hi in year_ranges)

    def matches_genres(genres):
        if not pref_genres:
            return True
        if not genres:
            return False
        return bool(pref_genres & set(genres))

    matched = [
        m for m in snapshot["movies"]
        if matches_genres(m.get("genres")) and matches_year(m.get("year"))
        and m.get("imdb_id") not in fav_set
    ]

    # Shuffle all matched movies, then stable-sort by rating tier (whole number)
    # so good movies appear first but order within each tier is always different
    random.shuffle(matched)
    matched.sort(key=lambda m: -int(m["rating"] or 0))

    return {"movies": matched[:limit], "total_matched": len(matched)}


# ─── Favorites endpoints ────────────────────────────────────────

@app.post("/api/user/favorites/{imdb_id}")
async def add_fav(imdb_id: str, current_user: dict = Depends(get_current_user)):
    add_favorite(current_user["id"], imdb_id)
    return {"status": "ok"}


@app.delete("/api/user/favorites/{imdb_id}")
async def remove_fav(imdb_id: str, current_user: dict = Depends(get_current_user)):
    remove_favorite(current_user["id"], imdb_id)
    return {"status": "ok"}


# ─── Watchlist endpoints ────────────────────────────────────────

@app.post("/api/user/watchlist/{imdb_id}")
async def add_watch(imdb_id: str, current_user: dict = Depends(get_current_user)):
    add_to_watchlist(current_user["id"], imdb_id)
    return {"status": "ok"}


@app.delete("/api/user/watchlist/{imdb_id}")
async def remove_watch(imdb_id: str, current_user: dict = Depends(get_current_user)):
    remove_from_watchlist(current_user["id"], imdb_id)
    return {"status": "ok"}


# ─── Rating endpoints ───────────────────────────────────────────

@app.post("/api/user/ratings/{imdb_id}")
async def rate(imdb_id: str, body: RatingBody, current_user: dict = Depends(get_current_user)):
    rate_movie(current_user["id"], imdb_id, body.score)
    return {"status": "ok", "score": body.score}


@app.delete("/api/user/ratings/{imdb_id}")
async def unrate(imdb_id: str, current_user: dict = Depends(get_current_user)):
    remove_rating(current_user["id"], imdb_id)
    return {"status": "ok"}


# ─── Recommendation endpoints ───────────────────────────────────

class RecommendBody(BaseModel):
    query: str = Field("", max_length=500)
    content_type: str = Field("movie")
    limit: int = Field(20, ge=1, le=100)
    exclude_ids: list[str] = Field(default_factory=list)


def get_optional_user(authorization: str | None = Header(None)) -> dict | None:
    """Like get_current_user but returns None instead of 401 if not logged in."""
    if not authorization or not authorization.startswith("Bearer "):
        return None
    token = authorization.split(" ", 1)[1]
    try:
        payload = jwt.decode(token, JWT_SECRET, algorithms=[JWT_ALGORITHM])
        return {"id": int(payload["sub"]), "username": payload["username"]}
    except (jwt.ExpiredSignatureError, jwt.InvalidTokenError):
        return None


@app.post("/api/recommendations")
async def recommend(body: RecommendBody, current_user: dict | None = Depends(get_optional_user)):
    """Get personalized recommendations based on user taste or a custom query."""
    user_id = current_user["id"] if current_user else None
    logger.info(f"Recommendation request: query='{body.query}' content_type='{body.content_type}' user_id={user_id}")
    result = await get_recommendations(
        user_id=user_id,
        query=body.query.strip(),
        content_type=body.content_type,
        limit=body.limit,
        exclude_ids=body.exclude_ids,
    )
    logger.info(f"Recommendation result: {len(result.get('recommendations',[]))} recs, sources={result.get('sources',[])}")
    return result
