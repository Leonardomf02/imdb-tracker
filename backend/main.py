import asyncio
import logging
from contextlib import asynccontextmanager
import random
import re
import secrets
import time
from typing import Annotated, Literal

import os

try:
    from dotenv import load_dotenv
    load_dotenv()
except ImportError:
    pass

import httpx
from fastapi import FastAPI, HTTPException, Query, Path, Depends, Header, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field
from apscheduler.schedulers.asyncio import AsyncIOScheduler
import jwt
from datetime import datetime, timedelta, timezone

import anime_ids
import geo
from scraper import scrape_content, fetch_upcoming
from recommender import (
    get_recommendations, search_imdb, lookup_movies_by_ids, get_title_full_details,
    get_upcoming_from_likes, fetch_best_recent,
)
from database import (
    init_db, save_snapshot, get_latest_snapshot, get_top_movers,
    get_snapshot_history, get_movie_history,
    create_user, get_user_by_username, get_user_by_id, verify_password, delete_user,
    add_favorite, remove_favorite, get_favorites,
    add_to_watchlist, remove_from_watchlist, get_watchlist,
    rate_movie, remove_rating, get_user_ratings,
    get_movies_by_ids,
    get_user_preferences, save_user_preferences, skip_onboarding,
    get_tmdb_mapping, save_tmdb_mapping,
    upsert_watch_progress, get_watching, get_watch_stats, delete_watch_progress,
    FINISHED_FRACTION,
    add_pinned_upcoming, remove_pinned_upcoming, get_pinned_upcoming, list_is_full,
    sync_admins, is_admin,
)
from analytics import (
    init_analytics, prune_old_events, record_events, record_server_event,
    add_watch_seconds, get_admin_stats, get_recent_events,
)
from security import (
    guard, client_ip, too_many,
    LOGIN_IP, LOGIN_FAILS_IP, LOGIN_FAILS_USER, REGISTER_IP, PULSE_IP, PULSE_IP_DAY,
)

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s"
)
logger = logging.getLogger(__name__)

# Nunca um valor por omissão escrito aqui: o repositório é público, e com o
# segredo à vista qualquer pessoa assinava um token de admin. Sem a variável
# gera-se um aleatório — as sessões caem a cada reinício, mas ninguém entra.
JWT_SECRET = os.environ.get("JWT_SECRET", "")
if len(JWT_SECRET) < 32:
    logger.warning("JWT_SECRET em falta ou curto (< 32 caracteres) — a usar um aleatório; "
                   "as sessões não sobrevivem a um reinício")
    JWT_SECRET = secrets.token_hex(32)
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
    init_analytics()
    prune_old_events()

    # Quem é admin vem do ambiente (ADMIN_USERS=nome1,nome2), não da BD à mão.
    admins = [n.strip() for n in os.environ.get("ADMIN_USERS", "").split(",") if n.strip()]
    if admins:
        logger.info(f"Admins: {', '.join(sync_admins(admins)) or 'nenhum (contas inexistentes)'}")

    # Tabela TMDB→AniList para o player de anime. Se falhar, o anime cai no
    # caminho TMDB de sempre em vez de deixar de abrir.
    try:
        await anime_ids.load()
    except Exception as e:
        logger.error(f"anime-lists load failed: {e}")

    # Do initial scrape if no data exists; flag stale data for a background refresh.
    stale_threshold = datetime.now(timezone.utc) - timedelta(hours=12)
    needs_refresh = False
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
            continue
        # Data exists — refresh it if it's older than the threshold (server was offline)
        try:
            if datetime.fromisoformat(existing["scraped_at"]) < stale_threshold:
                needs_refresh = True
        except (ValueError, TypeError):
            needs_refresh = True

    # Localidade dos IPs no painel: carrega/descarrega a base em segundo plano
    # (a primeira vez são 60 MB) e revê-a uma vez por dia. Até estar pronta o
    # painel mostra só o IP.
    geo_task = asyncio.create_task(geo.refresh())
    scheduler.add_job(geo.refresh, "interval", hours=24, id="geo_refresh")

    # Schedule scraping every 6 hours
    scheduler.add_job(scheduled_scrape, "interval", hours=6, id="scrape_moviemeter")
    scheduler.start()
    logger.info("Scheduler started - scraping every 6 hours")

    # Refresh stale data in the background so startup isn't blocked
    if needs_refresh:
        logger.info("Existing data is stale — scheduling an immediate background refresh")
        scheduler.add_job(scheduled_scrape, "date",
                          run_date=datetime.now(timezone.utc) + timedelta(seconds=1),
                          id="startup_refresh")
    
    yield

    geo_task.cancel()
    scheduler.shutdown()


# /docs e /openapi.json desligados por omissão: são o mapa completo da API para
# quem anda à procura de onde atacar. ENABLE_DOCS=1 liga-os para desenvolver.
_docs = os.environ.get("ENABLE_DOCS") == "1"
app = FastAPI(
    title="IMDb Popularity Tracker",
    description="Track which movies are rising the most in IMDb's popularity rankings",
    version="2.0.0",
    lifespan=lifespan,
    docs_url="/docs" if _docs else None,
    redoc_url=None,
    openapi_url="/openapi.json" if _docs else None,
)

CORS_ORIGINS = [
    "http://localhost:3000", "http://127.0.0.1:3000",
    "http://localhost:5173", "http://127.0.0.1:5173",
]
# Production frontend URL(s) from env (FRONTEND_URL ou ALLOWED_ORIGINS, separadas por vírgula)
for _var in ("FRONTEND_URL", "ALLOWED_ORIGINS"):
    CORS_ORIGINS += [o.strip() for o in os.environ.get(_var, "").split(",") if o.strip()]

app.add_middleware(
    CORSMiddleware,
    allow_origins=CORS_ORIGINS,
    # Subdomínios de preview do Cloudflare Pages (*.pages.dev)
    allow_origin_regex=r"^https://([a-z0-9-]+\.)*pages\.dev$",
    # A sessão vai no cabeçalho Authorization, não em cookies: não há credenciais
    # do browser a partilhar com outras origens.
    allow_credentials=False,
    allow_methods=["GET", "POST", "PUT", "DELETE"],
    allow_headers=["Authorization", "Content-Type"],
)
# Registado depois do CORS para ficar por fora dele: um 429 ou 413 também leva
# os cabeçalhos de segurança.
app.middleware("http")(guard)

IMDB_ID_PATTERN = r"^tt\d{5,12}$"
ImdbId = Annotated[str, Path(pattern=IMDB_ID_PATTERN)]
ContentType = Literal["movie", "series", "anime"]
HideCountries = Annotated[str, Query(max_length=100, description="Comma-separated ISO country codes to hide (e.g. IN)")]


# ─── Sessão ─────────────────────────────────────────────────────

def create_token(user_id: int, username: str) -> str:
    now = datetime.now(timezone.utc)
    payload = {
        "sub": str(user_id),
        "username": username,
        "iat": now,
        "exp": now + timedelta(hours=JWT_EXPIRE_HOURS),
    }
    return jwt.encode(payload, JWT_SECRET, algorithm=JWT_ALGORITHM)


def _user_from_token(authorization: str | None) -> dict | None:
    """A conta do token, ou None se o token for inválido ou a conta já não existir.

    A conta é sempre lida da BD pelo id: um token de uma conta apagada deixa de
    servir logo, e nunca abre uma conta nova que tenha ficado com o mesmo nome."""
    if not authorization or not authorization.startswith("Bearer "):
        return None
    token = authorization.split(" ", 1)[1]
    try:
        payload = jwt.decode(token, JWT_SECRET, algorithms=[JWT_ALGORITHM], options={"require": ["exp", "sub"]})
        user = get_user_by_id(int(payload["sub"]))
    except (jwt.InvalidTokenError, ValueError, TypeError):
        return None
    if not user:
        return None
    return {"id": user["id"], "username": user["username"]}


def get_current_user(authorization: str | None = Header(None)) -> dict:
    user = _user_from_token(authorization)
    if not user:
        raise HTTPException(status_code=401, detail="Not authenticated")
    return user


def get_optional_user(authorization: str | None = Header(None)) -> dict | None:
    """Like get_current_user but returns None instead of 401 if not logged in."""
    return _user_from_token(authorization)


def get_admin_user(current_user: dict = Depends(get_current_user)) -> dict:
    """Como get_current_user, mas 403 a quem não for admin.

    O estado de admin é lido da BD e não do token, de propósito: tirar o admin a
    alguém tem efeito no pedido seguinte, sem esperar que o token expire."""
    if not is_admin(current_user["id"]):
        raise HTTPException(status_code=403, detail="Admin only")
    return current_user


# ─── Origin-country filtering (e.g. hide Bollywood / India) ──────
# The frontend passes hide_countries=IN (comma-separated ISO codes) when the
# user turns on "hide Indian movies". A title is dropped if ANY of its origin
# countries is in the hide set, so co-productions involving India are hidden too.

def parse_hide_countries(hide_countries: str) -> set[str]:
    return {c.strip().upper() for c in (hide_countries or "").split(",") if c.strip()}


def drop_hidden_countries(movies: list[dict], hide: set[str]) -> list[dict]:
    if not hide:
        return movies
    return [m for m in movies if not (set(m.get("countries") or []) & hide)]


@app.get("/api/movies")
async def get_movies(
    sort_by: str = Query("biggest_gainers", description="Sort by: biggest_gainers, rank, rating, most_voted"),
    limit: int = Query(5000, ge=1, le=5000),
    max_rank: int = Query(5000, ge=1, le=5000, description="Only include movies with current_rank <= max_rank"),
    content_type: ContentType = Query("movie", description="Content type: movie, series, anime"),
    hide_countries: HideCountries = "",
):
    """Get titles from IMDb popularity chart."""
    snapshot = get_latest_snapshot(content_type)
    if not snapshot:
        raise HTTPException(status_code=404, detail="No data available. Try triggering a scrape first.")

    # IMDb only exposes ONE global popularity meter (all titles mixed together),
    # so anime/series sit at sparse global ranks (#7, #65, #152...). We number each
    # title by its popularity position WITHIN its own content type (1 = most popular
    # of its type) and expose it as `type_rank`. This is the real "Top N of this
    # type": the badge reads #1, #2, #3... and `max_rank` ("top N") filters on it.
    # The snapshot already comes ordered by global rank ascending.
    by_popularity = snapshot["movies"]
    for pos, m in enumerate(by_popularity, 1):
        m["type_rank"] = pos
    movies = drop_hidden_countries(by_popularity[:max_rank], parse_hide_countries(hide_countries))

    if sort_by == "biggest_gainers":
        movies.sort(key=lambda m: m["position_change"], reverse=True)
    elif sort_by == "rank":
        movies.sort(key=lambda m: m["type_rank"])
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
    hide_countries: HideCountries = "",
):
    """Search IMDb directly for any movie/series/anime by title."""
    results = await search_imdb(q, limit=limit)
    results = drop_hidden_countries(results, parse_hide_countries(hide_countries))
    return {"results": results, "total": len(results)}


@app.get("/api/title/{imdb_id}/details")
async def title_details(imdb_id: ImdbId):
    """Full details for the title detail modal: plot, image gallery, popularity rank."""
    details = await get_title_full_details(imdb_id)
    if not details:
        raise HTTPException(status_code=404, detail="Title not found")
    return details


@app.get("/api/movie/{imdb_id}/history")
async def get_movie_rank_history(imdb_id: ImdbId, limit: int = Query(30, ge=1, le=100)):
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
    content_type: ContentType = Query("movie", description="Content type: movie, series, anime"),
    _admin: dict = Depends(get_admin_user),
):
    """Manually trigger a new scrape for a specific content type.

    Só admin: cada chamada são centenas de pedidos ao IMDb a partir do IP da NAS."""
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
    content_type: ContentType = Query("movie", description="Content type: movie, series, anime"),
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

async def _resolve_tmdb(imdb_id: str) -> dict:
    """Resolve an IMDb ID to its TMDB ID and media type. Cached in SQLite.

    Raises HTTPException on missing key / lookup failure / not found.
    """
    if not re.match(IMDB_ID_PATTERN, imdb_id):
        raise HTTPException(status_code=400, detail="Invalid IMDb ID")

    cached = get_tmdb_mapping(imdb_id)
    if cached:
        if not cached.get("tmdb_id"):
            raise HTTPException(status_code=404, detail="Not found on TMDB")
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


@app.get("/api/tmdb-id/{imdb_id}")
async def get_tmdb_id(imdb_id: ImdbId):
    """Resolve an IMDb ID to its TMDB ID and media type. Cached in SQLite."""
    return await _resolve_tmdb(imdb_id)


@app.get("/api/anime-id/{imdb_id}")
async def get_anime_id(
    imdb_id: ImdbId,
    season: int = Query(1, ge=1, le=1000),
    episode: int = Query(1, ge=1, le=100000),
):
    """AniList id e número de episódio para um episódio pedido em coordenadas TMDB.

    Os servidores de anime indexam por AniList, onde cada temporada é uma entrada
    com episódios a começar no 1 — ver `anime_ids`. Devolve `anilist_id: null`
    quando o título não está mapeado, e aí o player continua pelo TMDB.
    """
    resolved = await _resolve_tmdb(imdb_id)
    mapped = anime_ids.resolve(resolved["tmdb_id"], season, episode)
    if not mapped:
        return {"anilist_id": None, "mal_id": None, "episode": episode}
    return mapped


def _pick_trailer(videos: list[dict]) -> dict | None:
    """Pick the best YouTube trailer from a TMDB videos list.

    Prefers official trailers, then any trailer, then teasers, newest first.
    """
    youtube = [v for v in videos if v.get("site") == "YouTube" and v.get("key")]
    if not youtube:
        return None

    def score(v):
        kind = (v.get("type") or "").lower()
        return (
            kind == "trailer",
            bool(v.get("official")),
            kind in ("trailer", "teaser"),
            v.get("published_at") or "",
        )

    return max(youtube, key=score)


@app.get("/api/title/{imdb_id}/trailer")
async def title_trailer(imdb_id: ImdbId):
    """Resolve a YouTube trailer for a title via TMDB. Returns the YouTube key."""
    resolved = await _resolve_tmdb(imdb_id)
    tmdb_id, media_type = resolved["tmdb_id"], resolved["media_type"]

    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            resp = await client.get(
                f"https://api.themoviedb.org/3/{media_type}/{tmdb_id}/videos",
                params={"api_key": TMDB_API_KEY},
            )
            resp.raise_for_status()
            data = resp.json()
    except httpx.HTTPError as e:
        logger.error(f"TMDB videos lookup failed for {imdb_id}: {e}")
        raise HTTPException(status_code=502, detail="TMDB lookup failed")

    trailer = _pick_trailer(data.get("results") or [])
    if not trailer:
        raise HTTPException(status_code=404, detail="No trailer found")

    return {
        "youtube_key": trailer["key"],
        "name": trailer.get("name", ""),
        "site": trailer["site"],
    }


# ─── Onde ver (serviços legais, dados JustWatch via TMDB) ────────
# O TMDB devolve todos os países de uma vez; guarda-se a resposta inteira por
# título (12h) e escolhe-se o país à saída, para que mudar de país não volte a
# perguntar. Os dados são do JustWatch — a TMDB pede que isso venha creditado.
_PROVIDERS_CACHE: dict[str, tuple[float, dict]] = {}
_PROVIDERS_TTL = 12 * 3600
_PROVIDER_LOGO_BASE = "https://image.tmdb.org/t/p/w92"
# Ordem em que as categorias aparecem: primeiro o que já se paga ou é grátis.
_PROVIDER_KINDS = ("flatrate", "free", "ads", "rent", "buy")


@app.get("/api/title/{imdb_id}/providers")
async def title_providers(
    imdb_id: ImdbId,
    region: Annotated[str, Query(pattern=r"^[A-Za-z]{2}$")] = "PT",
):
    """Serviços onde o título está disponível legalmente num país (ISO 3166-1)."""
    region = region.upper()
    now = time.monotonic()
    entry = _PROVIDERS_CACHE.get(imdb_id)
    if entry and now - entry[0] < _PROVIDERS_TTL:
        all_regions = entry[1]
    else:
        resolved = await _resolve_tmdb(imdb_id)
        try:
            async with httpx.AsyncClient(timeout=10.0) as client:
                resp = await client.get(
                    f"https://api.themoviedb.org/3/{resolved['media_type']}/{resolved['tmdb_id']}/watch/providers",
                    params={"api_key": TMDB_API_KEY},
                )
                resp.raise_for_status()
                all_regions = resp.json().get("results") or {}
        except httpx.HTTPError as e:
            logger.error(f"TMDB watch providers lookup failed for {imdb_id}: {e}")
            raise HTTPException(status_code=502, detail="TMDB lookup failed")
        _PROVIDERS_CACHE[imdb_id] = (now, all_regions)

    country = all_regions.get(region) or {}
    groups = {}
    for kind in _PROVIDER_KINDS:
        items = sorted(country.get(kind) or [], key=lambda p: p.get("display_priority", 999))
        groups[kind] = [
            {
                "id": p["provider_id"],
                "name": p.get("provider_name", ""),
                "logo_url": f"{_PROVIDER_LOGO_BASE}{p['logo_path']}" if p.get("logo_path") else None,
            }
            for p in items
            if p.get("provider_id")
        ]

    return {
        "region": region,
        # Página do TMDB com os links diretos para cada serviço nesse país.
        "link": country.get("link"),
        **groups,
    }


@app.get("/api/tv/{imdb_id}/seasons")
async def tv_seasons(imdb_id: ImdbId):
    """List a series' seasons (with episode counts) for the in-player selector."""
    resolved = await _resolve_tmdb(imdb_id)
    if resolved["media_type"] != "tv":
        raise HTTPException(status_code=400, detail="Not a series")
    tmdb_id = resolved["tmdb_id"]

    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            resp = await client.get(
                f"https://api.themoviedb.org/3/tv/{tmdb_id}",
                params={"api_key": TMDB_API_KEY},
            )
            resp.raise_for_status()
            data = resp.json()
    except httpx.HTTPError as e:
        logger.error(f"TMDB tv lookup failed for {imdb_id}: {e}")
        raise HTTPException(status_code=502, detail="TMDB lookup failed")

    seasons = [
        {
            "season_number": s["season_number"],
            "name": s.get("name"),
            "episode_count": s.get("episode_count", 0),
        }
        for s in data.get("seasons", [])
        if s.get("episode_count", 0) > 0 and s.get("season_number", 0) >= 1
    ]
    return {"tmdb_id": tmdb_id, "seasons": seasons}


@app.get("/api/tv/{imdb_id}/season/{season_number}")
async def tv_episodes(imdb_id: ImdbId, season_number: Annotated[int, Path(ge=0, le=1000)]):
    """List a single season's episodes (number + title) for the in-player selector."""
    resolved = await _resolve_tmdb(imdb_id)
    if resolved["media_type"] != "tv":
        raise HTTPException(status_code=400, detail="Not a series")
    tmdb_id = resolved["tmdb_id"]

    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            resp = await client.get(
                f"https://api.themoviedb.org/3/tv/{tmdb_id}/season/{season_number}",
                params={"api_key": TMDB_API_KEY},
            )
            resp.raise_for_status()
            data = resp.json()
    except httpx.HTTPError as e:
        logger.error(f"TMDB season lookup failed for {imdb_id} s{season_number}: {e}")
        raise HTTPException(status_code=502, detail="TMDB lookup failed")

    still_base = "https://image.tmdb.org/t/p/w300"
    episodes = [
        {
            "episode_number": e["episode_number"],
            "name": e.get("name"),
            "overview": e.get("overview") or "",
            "runtime": e.get("runtime"),
            "still_url": (still_base + e["still_path"]) if e.get("still_path") else None,
        }
        for e in data.get("episodes", [])
    ]
    return {"season_number": season_number, "episodes": episodes}


# ─── Auth helpers ────────────────────────────────────────────────

class LoginBody(BaseModel):
    # Largo de propósito: contas antigas podem ter nomes fora da regra nova.
    username: str = Field(min_length=1, max_length=30)
    password: str = Field(min_length=1, max_length=128)


class RegisterBody(BaseModel):
    username: str = Field(max_length=30)
    password: str = Field(max_length=128)


# Só letras, números e . _ - : sem espaços nem caracteres parecidos com outros
# (um "о" cirílico passava por "o" e fazia-se passar por outra conta).
USERNAME_RE = re.compile(r"^[A-Za-z0-9_.-]{3,30}$")
MIN_PASSWORD = 8


class RatingBody(BaseModel):
    score: float = Field(ge=0, le=10)


# ─── Auth endpoints ──────────────────────────────────────────────

@app.post("/api/auth/register")
async def register(body: RegisterBody, request: Request):
    ip = client_ip(request) or "unknown"
    # conta só as contas criadas: enganar-se no formulário não bloqueia ninguém
    if REGISTER_IP.blocked(ip):
        raise too_many(REGISTER_IP, ip)
    if not USERNAME_RE.match(body.username):
        raise HTTPException(status_code=400, detail="Username must be 3-30 characters: letters, numbers, dot, dash or underscore.")
    if len(body.password) < MIN_PASSWORD:
        raise HTTPException(status_code=400, detail=f"Password must have at least {MIN_PASSWORD} characters.")
    if len(body.password.encode()) > 72:
        raise HTTPException(status_code=400, detail="Password is too long (max 72 bytes).")
    # bcrypt é lento de propósito — fora do event loop, senão pára o site inteiro
    user = await run_in_threadpool(create_user, body.username, body.password)
    if not user:
        raise HTTPException(status_code=409, detail="Username already exists")
    REGISTER_IP.add(ip)
    record_server_event("register", user["id"], ip, request.headers.get("user-agent"))
    token = create_token(user["id"], user["username"])
    return {"token": token, "user": {"id": user["id"], "username": user["username"], "display_name": user["display_name"]}}


@app.post("/api/auth/login")
async def login(body: LoginBody, request: Request):
    ip = client_ip(request) or "unknown"
    name_key = body.username.lower()
    if not LOGIN_IP.hit(ip):
        raise too_many(LOGIN_IP, ip)
    if LOGIN_FAILS_IP.blocked(ip):
        raise too_many(LOGIN_FAILS_IP, ip)
    if LOGIN_FAILS_USER.blocked(name_key):
        raise too_many(LOGIN_FAILS_USER, name_key)

    user = get_user_by_username(body.username)
    ok = await run_in_threadpool(verify_password, body.password, user["password_hash"] if user else None)
    if not user or not ok:
        LOGIN_FAILS_IP.add(ip)
        LOGIN_FAILS_USER.add(name_key)
        # fica no painel: é assim que se vê alguém a tentar adivinhar passwords
        record_server_event("login_failed", None, ip, request.headers.get("user-agent"), title=body.username)
        raise HTTPException(status_code=401, detail="Invalid credentials")

    LOGIN_FAILS_IP.reset(ip)
    record_server_event("login", user["id"], ip, request.headers.get("user-agent"))
    token = create_token(user["id"], user["username"])
    return {"token": token, "user": {"id": user["id"], "username": user["username"], "display_name": user["display_name"]}}


@app.get("/api/user/me")
async def get_me(current_user: dict = Depends(get_current_user)):
    user = get_user_by_id(current_user["id"])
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
        "is_admin": bool(user["is_admin"]),
        "favorites": favs,
        "watchlist": watch,
        "ratings": ratings,
        "preferences": prefs,
    }


class LookupBody(BaseModel):
    imdb_ids: list[Annotated[str, Field(pattern=IMDB_ID_PATTERN)]] = Field(default_factory=list, max_length=200)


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
    genres: list[Annotated[str, Field(max_length=40)]] = Field(default_factory=list, max_length=30)
    decades: list[Annotated[str, Field(max_length=20)]] = Field(default_factory=list, max_length=10)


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
    content_type: ContentType = Query("movie"),
    limit: int = Query(100, ge=1, le=500),
    hide_countries: HideCountries = "",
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

    hide = parse_hide_countries(hide_countries)
    matched = [
        m for m in snapshot["movies"]
        if matches_genres(m.get("genres")) and matches_year(m.get("year"))
        and m.get("imdb_id") not in fav_set
        and not (hide and set(m.get("countries") or []) & hide)
    ]

    # Shuffle all matched movies, then stable-sort by rating tier (whole number)
    # so good movies appear first but order within each tier is always different
    random.shuffle(matched)
    matched.sort(key=lambda m: -int(m["rating"] or 0))

    return {"movies": matched[:limit], "total_matched": len(matched)}


# ─── Best recent movies (already watchable online) ──────────────

_BEST_RECENT_CACHE: dict[str, tuple[float, list[dict]]] = {}
_BEST_RECENT_TTL = 6 * 3600  # 6h — release/availability data changes slowly


async def _get_best_recent_cached() -> list[dict]:
    now = time.monotonic()
    entry = _BEST_RECENT_CACHE.get("movie")
    if entry and now - entry[0] < _BEST_RECENT_TTL:
        return entry[1]
    items = await fetch_best_recent()
    if items:
        _BEST_RECENT_CACHE["movie"] = (now, items)
    return items


@app.get("/api/best-recent")
async def get_best_recent(
    hide_countries: HideCountries = "",
):
    """Best recent movies that are already available to watch online (digital/TV
    release has happened) — not films that are still only in cinemas."""
    items = await _get_best_recent_cached()
    items = drop_hidden_countries(items, parse_hide_countries(hide_countries))
    return {"movies": items, "total": len(items)}


def ensure_room(user_id: int, table: str, imdb_id: str):
    if list_is_full(user_id, table, imdb_id):
        raise HTTPException(status_code=400, detail="List limit reached.")


# ─── Favorites endpoints ────────────────────────────────────────

@app.post("/api/user/favorites/{imdb_id}")
async def add_fav(imdb_id: ImdbId, current_user: dict = Depends(get_current_user)):
    ensure_room(current_user["id"], "favorites", imdb_id)
    add_favorite(current_user["id"], imdb_id)
    return {"status": "ok"}


@app.delete("/api/user/favorites/{imdb_id}")
async def remove_fav(imdb_id: ImdbId, current_user: dict = Depends(get_current_user)):
    remove_favorite(current_user["id"], imdb_id)
    return {"status": "ok"}


# ─── Watchlist endpoints ────────────────────────────────────────

@app.post("/api/user/watchlist/{imdb_id}")
async def add_watch(imdb_id: ImdbId, current_user: dict = Depends(get_current_user)):
    ensure_room(current_user["id"], "watchlist", imdb_id)
    add_to_watchlist(current_user["id"], imdb_id)
    return {"status": "ok"}


@app.delete("/api/user/watchlist/{imdb_id}")
async def remove_watch(imdb_id: ImdbId, current_user: dict = Depends(get_current_user)):
    remove_from_watchlist(current_user["id"], imdb_id)
    return {"status": "ok"}


# ─── Rating endpoints ───────────────────────────────────────────

@app.post("/api/user/ratings/{imdb_id}")
async def rate(imdb_id: ImdbId, body: RatingBody, current_user: dict = Depends(get_current_user)):
    ensure_room(current_user["id"], "user_ratings", imdb_id)
    rate_movie(current_user["id"], imdb_id, body.score)
    return {"status": "ok", "score": body.score}


@app.delete("/api/user/ratings/{imdb_id}")
async def unrate(imdb_id: ImdbId, current_user: dict = Depends(get_current_user)):
    remove_rating(current_user["id"], imdb_id)
    return {"status": "ok"}


# ─── Recommendation endpoints ───────────────────────────────────

class RecommendBody(BaseModel):
    query: str = Field("", max_length=500)
    content_type: ContentType = "movie"
    limit: int = Field(20, ge=1, le=100)
    exclude_ids: list[Annotated[str, Field(max_length=20)]] = Field(default_factory=list, max_length=2000)
    hide_countries: list[Annotated[str, Field(max_length=5)]] = Field(default_factory=list, max_length=20)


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
        hide_countries=body.hide_countries,
    )
    logger.info(f"Recommendation result: {len(result.get('recommendations',[]))} recs, sources={result.get('sources',[])}")
    return result


# ─── Upcoming releases ──────────────────────────────────────────

_UPCOMING_CACHE: dict[str, tuple[float, list[dict]]] = {}
_UPCOMING_TTL = 6 * 3600  # 6h — matches the scrape cadence


async def _get_upcoming_cached(content_type: str) -> list[dict]:
    now = time.monotonic()
    entry = _UPCOMING_CACHE.get(content_type)
    if entry and now - entry[0] < _UPCOMING_TTL:
        return entry[1]
    items = await fetch_upcoming(content_type)
    if items:
        _UPCOMING_CACHE[content_type] = (now, items)
    return items


@app.get("/api/upcoming")
async def get_upcoming(
    content_type: ContentType = Query("movie", description="Content type: movie, series, anime"),
    hide_countries: HideCountries = "",
    current_user: dict | None = Depends(get_optional_user),
):
    """Upcoming titles, ordered: saved (pinned) first, then upcoming seasons of
    the series the user follows ('from your list'), then the globally most-
    anticipated titles. Pinned titles stay on top even if they leave the feed."""
    items = await _get_upcoming_cached(content_type)
    # Drop hidden-origin titles from the global feed (pinned/from-list are the
    # user's own picks and stay). Cache holds the full feed; filter per request.
    items = drop_hidden_countries(items, parse_hide_countries(hide_countries))
    pinned_ids = set(get_pinned_upcoming(current_user["id"], content_type)) if current_user else set()

    # Upcoming seasons of followed series/anime (keyed by the show's IMDb ID)
    from_list: list[dict] = []
    if current_user:
        from_list = await get_upcoming_from_likes(current_user["id"], content_type)
    fl_ids = {m["imdb_id"] for m in from_list}

    # Drop feed entries already covered by a "from your list" item
    items = [m for m in items if m["imdb_id"] not in fl_ids]
    for m in items:
        m["pinned"] = m["imdb_id"] in pinned_ids
    for m in from_list:
        m["pinned"] = m["imdb_id"] in pinned_ids

    feed_ids = {m["imdb_id"] for m in items} | fl_ids

    # Pinned titles in neither the feed nor the from-list → fetch and prepend
    extra: list[dict] = []
    missing = [iid for iid in pinned_ids if iid not in feed_ids]
    if missing:
        extra = await lookup_movies_by_ids(missing)
        for m in extra:
            m["pinned"] = True
            m.setdefault("release_date", None)

    pinned_fl = [m for m in from_list if m["pinned"]]
    unpinned_fl = [m for m in from_list if not m["pinned"]]
    pinned_feed = [m for m in items if m["pinned"]]
    rest = [m for m in items if not m["pinned"]]

    ordered = extra + pinned_fl + pinned_feed + unpinned_fl + rest
    return {"items": ordered, "pinned_ids": list(pinned_ids)}


@app.post("/api/user/upcoming/{imdb_id}")
async def pin_upcoming(
    imdb_id: ImdbId,
    content_type: ContentType = Query("movie", description="Content type: movie, series, anime"),
    current_user: dict = Depends(get_current_user),
):
    ensure_room(current_user["id"], "pinned_upcoming", imdb_id)
    add_pinned_upcoming(current_user["id"], imdb_id, content_type)
    return {"status": "ok"}


@app.delete("/api/user/upcoming/{imdb_id}")
async def unpin_upcoming(imdb_id: ImdbId, current_user: dict = Depends(get_current_user)):
    remove_pinned_upcoming(current_user["id"], imdb_id)
    return {"status": "ok"}


# ─── Watch progress / Currently watching ────────────────────────

class WatchProgressBody(BaseModel):
    imdb_id: str = Field(pattern=IMDB_ID_PATTERN)
    content_type: ContentType = "movie"
    title: str | None = Field(default=None, max_length=300)
    # vai parar a um <img src>: só https, nada de javascript: ou data:
    poster_url: str | None = Field(default=None, max_length=1000, pattern=r"^https://")
    year: int | None = Field(default=None, ge=1800, le=2200)
    position_sec: float = Field(0, ge=0, le=7 * 86400)
    duration_sec: float = Field(0, ge=0, le=7 * 86400)
    season: int | None = Field(default=None, ge=0, le=1000)
    episode: int | None = Field(default=None, ge=0, le=100000)
    watched_delta: float = Field(0, ge=0, le=86400)


# Uma série só pode ficar marcada como vista no último episódio dela, e só se já
# tiver acabado de sair. Sem isto, acabar o episódio 3 da S1 do Castlevania punha
# a série toda em "Finished" — e o mesmo a uma série a meio, com temporadas por
# estrear. O TMDB é consultado uma vez por título (12h) e só quando o episódio
# está mesmo a acabar, que é o único momento em que a resposta pode mudar algo.
_TV_END_CACHE: dict[str, tuple[float, tuple[int, int] | None]] = {}
_TV_END_TTL = 12 * 3600

# Estados do TMDB em que já não vem mais nada; "Returning Series", "In Production"
# e "Planned" ficam de fora de propósito — uma série a dar nunca está acabada.
_TV_DONE_STATUS = {"Ended", "Canceled"}


async def _series_last_episode(imdb_id: str) -> tuple[int, int] | None:
    """(última temporada, último episódio) de uma série que já acabou de sair.

    `None` quando a série ainda está a dar, quando não é série, ou quando o TMDB
    não respondeu — em qualquer desses casos não existe "último episódio", e
    acabar um episódio não fecha a série."""
    now = time.monotonic()
    entry = _TV_END_CACHE.get(imdb_id)
    if entry and now - entry[0] < _TV_END_TTL:
        return entry[1]

    result: tuple[int, int] | None = None
    try:
        resolved = await _resolve_tmdb(imdb_id)
        if resolved["media_type"] == "tv":
            async with httpx.AsyncClient(timeout=10.0) as client:
                resp = await client.get(
                    f"https://api.themoviedb.org/3/tv/{resolved['tmdb_id']}",
                    params={"api_key": TMDB_API_KEY},
                )
                resp.raise_for_status()
                data = resp.json()
            if data.get("status") in _TV_DONE_STATUS:
                seasons = [
                    s for s in data.get("seasons", [])
                    if s.get("episode_count", 0) > 0 and s.get("season_number", 0) >= 1
                ]
                if seasons:
                    last = max(seasons, key=lambda s: s["season_number"])
                    result = (last["season_number"], last["episode_count"])
    except (HTTPException, httpx.HTTPError, KeyError, ValueError) as e:
        logger.warning(f"Series completion lookup failed for {imdb_id}: {e}")
        return None   # falha não fica em cache: a próxima tentativa volta a tentar

    _TV_END_CACHE[imdb_id] = (now, result)
    return result


@app.put("/api/user/watch-progress")
async def update_watch_progress(body: WatchProgressBody, current_user: dict = Depends(get_current_user)):
    ensure_room(current_user["id"], "watch_progress", body.imdb_id)
    # Só vale a pena perguntar ao TMDB quando o episódio está a acabar: em
    # qualquer outra posição o estado é "watching" de qualquer maneira.
    can_finish = True
    at_end = bool(body.duration_sec) and body.position_sec >= body.duration_sec * FINISHED_FRACTION
    if at_end and body.content_type in ("series", "anime"):
        last = await _series_last_episode(body.imdb_id)
        can_finish = bool(last and body.season == last[0] and body.episode == last[1])

    result = upsert_watch_progress(
        current_user["id"],
        imdb_id=body.imdb_id,
        content_type=body.content_type,
        title=body.title,
        poster_url=body.poster_url,
        year=body.year,
        position_sec=body.position_sec,
        duration_sec=body.duration_sec,
        season=body.season,
        episode=body.episode,
        watched_delta=body.watched_delta,
        can_finish=can_finish,
    )
    # O mesmo flush alimenta o "horas vistas por dia" do painel — a watch_progress
    # só guarda o acumulado por título, não dá para reconstruir a série diária.
    add_watch_seconds(current_user["id"], body.watched_delta)
    return {"status": "ok", **result}


@app.get("/api/user/watching")
async def get_currently_watching(current_user: dict = Depends(get_current_user)):
    return {
        "items": get_watching(current_user["id"]),
        "stats": get_watch_stats(current_user["id"]),
    }


@app.delete("/api/user/watching/{imdb_id}")
async def remove_currently_watching(imdb_id: ImdbId, current_user: dict = Depends(get_current_user)):
    delete_watch_progress(current_user["id"], imdb_id)
    return {"status": "ok"}


# ─── Utilização e administração ─────────────────────────────────


class PulseEvent(BaseModel):
    event: str = Field(max_length=40)
    visitor_id: str = Field(max_length=40)
    session_id: str = Field(max_length=40)
    section: str | None = Field(default=None, max_length=40)
    content_type: str | None = Field(default=None, max_length=20)
    imdb_id: str | None = Field(default=None, max_length=20)
    title: str | None = Field(default=None, max_length=200)
    query: str | None = Field(default=None, max_length=200)
    meta: dict[str, str | int | float | bool | None] | None = Field(default=None, max_length=20)


SERVER_ONLY_EVENTS = {"login", "login_failed", "register", "account_deleted"}


class PulseBody(BaseModel):
    events: list[PulseEvent] = Field(default_factory=list, max_length=30)


# Nome propositadamente neutro: um caminho com "analytics" ou "track" é apanhado
# pelas listas de bloqueio dos adblockers e por DNS filtrado, e o painel ficava
# a mentir precisamente para quem usa a app com mais cuidado.
@app.post("/api/pulse")
async def pulse(body: PulseBody, request: Request, current_user: dict | None = Depends(get_optional_user)):
    """Recebe eventos de utilização do browser. Funciona com ou sem sessão."""
    ip = client_ip(request) or "unknown"
    if not PULSE_IP.hit(ip):
        raise too_many(PULSE_IP, ip)
    if not PULSE_IP_DAY.hit(ip):
        raise too_many(PULSE_IP_DAY, ip)
    # Os eventos que só o servidor gera não se aceitam do browser: senão
    # qualquer um escrevia "iniciou sessão" ou "apagou a conta" no painel.
    saved = record_events(
        [e.model_dump() for e in body.events if e.event not in SERVER_ONLY_EVENTS],
        current_user["id"] if current_user else None,
        ip,
        request.headers.get("user-agent"),
    )
    return {"saved": saved}


@app.get("/api/admin/stats")
async def admin_stats(
    days: int = Query(30, ge=1, le=365),
    _admin: dict = Depends(get_admin_user),
):
    return get_admin_stats(days)


@app.get("/api/admin/recent")
async def admin_recent(
    before: int | None = Query(None, ge=1, description="id do último evento já mostrado"),
    limit: int = Query(50, ge=1, le=200),
    _admin: dict = Depends(get_admin_user),
):
    """Últimas acções, uma página de cada vez (para o scroll infinito do painel)."""
    page = get_recent_events(before, limit)
    for item in page["items"]:
        item["geo"] = geo.locate(item.get("ip"))
    return page


@app.delete("/api/admin/users/{user_id}")
async def admin_delete_user(
    user_id: Annotated[int, Path(ge=1)],
    request: Request,
    admin: dict = Depends(get_admin_user),
):
    """Apaga uma conta e tudo o que é dela. Admins não se apagam por aqui: o
    admin vem de ADMIN_USERS, e uma conta admin apagada podia ser registada de
    novo por outra pessoa com o mesmo nome."""
    if user_id == admin["id"]:
        raise HTTPException(status_code=400, detail="Não podes apagar a tua própria conta.")
    target = get_user_by_id(user_id)
    if not target:
        raise HTTPException(status_code=404, detail="Conta não encontrada.")
    if target["is_admin"]:
        raise HTTPException(status_code=400, detail="Contas de admin não se apagam aqui (tira-a primeiro de ADMIN_USERS).")
    delete_user(user_id)
    logger.info(f"Admin {admin['username']} apagou a conta {target['username']} (id {user_id})")
    record_server_event("account_deleted", admin["id"], client_ip(request),
                        request.headers.get("user-agent"), title=target["username"])
    return {"status": "ok", "deleted": target["username"]}


# ─── Frontend ───────────────────────────────────────────────────
# Na imagem da NAS o backend também serve o build do React, para a app viver toda
# numa porta só (sem CORS e sem mixed content). Tem de ficar no fim do ficheiro:
# um mount em "/" apanha tudo o que as rotas acima não apanharam.

STATIC_DIR = os.environ.get("STATIC_DIR", "")
if STATIC_DIR and os.path.isdir(STATIC_DIR):
    import mimetypes

    from fastapi.staticfiles import StaticFiles
    from starlette.exceptions import HTTPException as StarletteHTTPException

    # numa imagem sem /etc/mime.types isto pode faltar, e o Safari ignora um
    # manifest que venha como text/plain — a app deixa de ser instalável
    mimetypes.add_type("application/manifest+json", ".webmanifest")

    # Os ficheiros em /assets/ levam o hash do conteúdo no nome, por isso podem
    # ficar guardados para sempre. Tudo o resto — index.html e sw.js à cabeça —
    # tem de ser revalidado, senão a app instalada fica presa numa versão antiga.
    IMMUTABLE = "public, max-age=31536000, immutable"

    class SPAStaticFiles(StaticFiles):
        """Ficheiro inexistente → index.html, para os links directos abrirem a app."""

        async def get_response(self, path, scope):
            try:
                response = await super().get_response(path, scope)
            except StarletteHTTPException as exc:
                # um /api/... desconhecido continua a ser 404, não a página inicial
                if exc.status_code == 404 and not path.startswith("api/"):
                    response = await super().get_response("index.html", scope)
                else:
                    raise
            immutable = path.lstrip("/").startswith("assets/")
            response.headers["Cache-Control"] = IMMUTABLE if immutable else "no-cache"
            return response

    app.mount("/", SPAStaticFiles(directory=STATIC_DIR, html=True), name="frontend")
    logger.info(f"Serving frontend from {STATIC_DIR}")
