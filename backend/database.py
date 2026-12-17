import os
import sqlite3
import json
import logging
from datetime import datetime, timezone
from pathlib import Path

import bcrypt

logger = logging.getLogger(__name__)

# Em produção (Docker), aponta para um volume persistente: DB_PATH=/app/data/imdb_tracker.db
DB_PATH = Path(os.getenv("DB_PATH", Path(__file__).parent / "imdb_tracker.db"))


def get_connection() -> sqlite3.Connection:
    conn = sqlite3.connect(str(DB_PATH))
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA foreign_keys=ON")
    return conn


def init_db():
    conn = get_connection()
    conn.executescript("""
        CREATE TABLE IF NOT EXISTS snapshots (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            scraped_at TEXT NOT NULL,
            movie_count INTEGER NOT NULL,
            content_type TEXT NOT NULL DEFAULT 'movie'
        );
        
        CREATE TABLE IF NOT EXISTS movies (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            snapshot_id INTEGER NOT NULL,
            imdb_id TEXT NOT NULL,
            title TEXT NOT NULL,
            original_title TEXT,
            year INTEGER,
            rating REAL,
            vote_count INTEGER,
            runtime_minutes INTEGER,
            poster_url TEXT,
            poster_width INTEGER,
            poster_height INTEGER,
            genres TEXT,
            certificate TEXT,
            countries TEXT,
            current_rank INTEGER NOT NULL,
            position_change INTEGER NOT NULL DEFAULT 0,
            change_direction TEXT NOT NULL DEFAULT 'FLAT',
            content_type TEXT NOT NULL DEFAULT 'movie',
            FOREIGN KEY (snapshot_id) REFERENCES snapshots(id) ON DELETE CASCADE
        );
        
        CREATE INDEX IF NOT EXISTS idx_movies_snapshot ON movies(snapshot_id);
        CREATE INDEX IF NOT EXISTS idx_movies_imdb_id ON movies(imdb_id);
        CREATE INDEX IF NOT EXISTS idx_movies_position_change ON movies(position_change DESC);
        CREATE INDEX IF NOT EXISTS idx_snapshots_scraped_at ON snapshots(scraped_at DESC);

        CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT NOT NULL UNIQUE,
            password_hash TEXT NOT NULL,
            display_name TEXT,
            created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS favorites (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            imdb_id TEXT NOT NULL,
            added_at TEXT NOT NULL,
            FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
            UNIQUE(user_id, imdb_id)
        );

        CREATE TABLE IF NOT EXISTS watchlist (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            imdb_id TEXT NOT NULL,
            added_at TEXT NOT NULL,
            FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
            UNIQUE(user_id, imdb_id)
        );

        CREATE TABLE IF NOT EXISTS user_ratings (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            imdb_id TEXT NOT NULL,
            score REAL NOT NULL CHECK(score >= 0 AND score <= 10),
            rated_at TEXT NOT NULL,
            FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
            UNIQUE(user_id, imdb_id)
        );
    """)

    # Migration: add content_type columns to existing tables
    for table in ("snapshots", "movies"):
        try:
            conn.execute(f"ALTER TABLE {table} ADD COLUMN content_type TEXT NOT NULL DEFAULT 'movie'")
        except sqlite3.OperationalError:
            pass

    # Migration: add countries column (JSON list of ISO codes) for origin filtering
    try:
        conn.execute("ALTER TABLE movies ADD COLUMN countries TEXT")
    except sqlite3.OperationalError:
        pass

    # Migration: add user_preferences table
    conn.execute("""
        CREATE TABLE IF NOT EXISTS user_preferences (
            user_id INTEGER PRIMARY KEY,
            genres TEXT NOT NULL DEFAULT '[]',
            decades TEXT NOT NULL DEFAULT '[]',
            onboarding_done INTEGER NOT NULL DEFAULT 0,
            updated_at TEXT NOT NULL DEFAULT '',
            FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        )
    """)

    # Migration: rename decade_start/decade_end to decades
    try:
        conn.execute("ALTER TABLE user_preferences ADD COLUMN decades TEXT NOT NULL DEFAULT '[]'")
    except sqlite3.OperationalError:
        pass

    conn.execute("""
        CREATE TABLE IF NOT EXISTS tmdb_cache (
            imdb_id TEXT PRIMARY KEY,
            tmdb_id INTEGER,
            media_type TEXT,
            cached_at TEXT NOT NULL
        )
    """)

    # Watch progress (powers the "Currently Watching" section + watch-time stats)
    conn.execute("""
        CREATE TABLE IF NOT EXISTS watch_progress (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            imdb_id TEXT NOT NULL,
            content_type TEXT NOT NULL DEFAULT 'movie',
            title TEXT,
            poster_url TEXT,
            year INTEGER,
            position_sec REAL NOT NULL DEFAULT 0,
            duration_sec REAL NOT NULL DEFAULT 0,
            season INTEGER,
            episode INTEGER,
            seconds_watched REAL NOT NULL DEFAULT 0,
            status TEXT NOT NULL DEFAULT 'watching',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
            UNIQUE(user_id, imdb_id)
        )
    """)
    conn.execute("CREATE INDEX IF NOT EXISTS idx_watch_progress_user ON watch_progress(user_id, updated_at DESC)")

    # Pinned upcoming releases (always shown on top of the Upcoming section)
    conn.execute("""
        CREATE TABLE IF NOT EXISTS pinned_upcoming (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            imdb_id TEXT NOT NULL,
            content_type TEXT,
            added_at TEXT NOT NULL,
            FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
            UNIQUE(user_id, imdb_id)
        )
    """)
    # Migration: older pins predate the content_type column. Add it and backfill
    # from the scraped movie metadata so pins land in the right tab.
    try:
        conn.execute("ALTER TABLE pinned_upcoming ADD COLUMN content_type TEXT")
    except sqlite3.OperationalError:
        pass
    conn.execute("""
        UPDATE pinned_upcoming SET content_type = (
            SELECT content_type FROM movies m
            WHERE m.imdb_id = pinned_upcoming.imdb_id
            ORDER BY m.id DESC LIMIT 1
        ) WHERE content_type IS NULL
    """)

    # Migration: flag de administrador. Fica na BD e não no token: assim tirar ou
    # dar admin tem efeito no pedido seguinte, sem ninguém ter de voltar a entrar.
    try:
        conn.execute("ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0")
    except sqlite3.OperationalError:
        pass

    # Migração 1 (27/09/2026): até aqui uma série ficava "finished" ao acabar
    # QUALQUER episódio, porque a regra só olhava para a posição dentro do
    # episódio. Os estados de série guardados não têm como estar certos, por isso
    # voltam todos a "watching"; a regra nova (último episódio de uma série já
    # terminada) volta a marcá-los quando for verdade. `user_version` garante que
    # isto corre uma vez e não apaga um "finished" legítimo em cada arranque.
    if conn.execute("PRAGMA user_version").fetchone()[0] < 1:
        conn.execute("""
            UPDATE watch_progress SET status = 'watching'
            WHERE status = 'finished' AND content_type IN ('series', 'anime')
        """)
        conn.execute("PRAGMA user_version = 1")

    conn.commit()
    conn.close()
    logger.info("Database initialized")


def sync_admins(usernames: list[str]) -> list[str]:
    """Põe a flag de admin exactamente nas contas indicadas (as outras perdem-na).

    Vem de uma variável de ambiente para o dono não ter de mexer na BD à mão, e
    para a lista ser a mesma coisa em qualquer sítio onde a app corra.

    Comparação exacta, com maiúsculas: com LOWER(), registar o nome de um admin
    com outras maiúsculas (o UNIQUE do SQLite distingue-as) dava admin a um estranho no arranque
    seguinte."""
    conn = get_connection()
    conn.execute("UPDATE users SET is_admin = 0 WHERE is_admin = 1")
    promoted = []
    for name in usernames:
        cursor = conn.execute(
            "UPDATE users SET is_admin = 1 WHERE username = ?", (name,)
        )
        if cursor.rowcount:
            promoted.append(name)
        else:
            logger.warning(f"ADMIN_USERS: não existe nenhuma conta '{name}'")
    conn.commit()
    conn.close()
    return promoted


def is_admin(user_id: int) -> bool:
    conn = get_connection()
    row = conn.execute("SELECT is_admin FROM users WHERE id = ?", (user_id,)).fetchone()
    conn.close()
    return bool(row and row["is_admin"])


def get_tmdb_mapping(imdb_id: str) -> dict | None:
    conn = get_connection()
    row = conn.execute(
        "SELECT tmdb_id, media_type FROM tmdb_cache WHERE imdb_id = ?",
        (imdb_id,),
    ).fetchone()
    conn.close()
    if not row or row["tmdb_id"] is None:
        return None
    return {"tmdb_id": row["tmdb_id"], "media_type": row["media_type"]}


def save_tmdb_mapping(imdb_id: str, tmdb_id: int | None, media_type: str | None):
    conn = get_connection()
    now = datetime.now(timezone.utc).isoformat()
    conn.execute(
        """INSERT INTO tmdb_cache (imdb_id, tmdb_id, media_type, cached_at) VALUES (?, ?, ?, ?)
           ON CONFLICT(imdb_id) DO UPDATE SET
               tmdb_id = excluded.tmdb_id,
               media_type = excluded.media_type,
               cached_at = excluded.cached_at""",
        (imdb_id, tmdb_id, media_type, now),
    )
    conn.commit()
    conn.close()


def save_snapshot(movies: list[dict], content_type: str = "movie") -> int:
    conn = get_connection()
    now = datetime.now(timezone.utc).isoformat()
    
    cursor = conn.execute(
        "INSERT INTO snapshots (scraped_at, movie_count, content_type) VALUES (?, ?, ?)",
        (now, len(movies), content_type)
    )
    snapshot_id = cursor.lastrowid
    
    for movie in movies:
        conn.execute(
            """INSERT INTO movies (
                snapshot_id, imdb_id, title, original_title, year,
                rating, vote_count, runtime_minutes, poster_url,
                poster_width, poster_height, genres, certificate, countries,
                current_rank, position_change, change_direction, content_type
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (
                snapshot_id,
                movie["imdb_id"],
                movie["title"],
                movie["original_title"],
                movie["year"],
                movie["rating"],
                movie["vote_count"],
                movie["runtime_minutes"],
                movie["poster_url"],
                movie.get("poster_width"),
                movie.get("poster_height"),
                json.dumps(movie["genres"]),
                movie["certificate"],
                json.dumps(movie.get("countries") or []),
                movie["current_rank"],
                movie["position_change"],
                movie["change_direction"],
                content_type,
            )
        )
    
    conn.commit()
    conn.close()
    logger.info(f"Saved snapshot {snapshot_id} with {len(movies)} movies")
    return snapshot_id


def get_latest_snapshot(content_type: str = "movie") -> dict | None:
    conn = get_connection()
    row = conn.execute(
        "SELECT * FROM snapshots WHERE content_type = ? ORDER BY scraped_at DESC LIMIT 1",
        (content_type,)
    ).fetchone()
    
    if not row:
        conn.close()
        return None
    
    snapshot = dict(row)
    movies = conn.execute(
        "SELECT * FROM movies WHERE snapshot_id = ? ORDER BY current_rank ASC",
        (snapshot["id"],)
    ).fetchall()
    
    snapshot["movies"] = [_row_to_movie(m) for m in movies]
    conn.close()
    return snapshot


def get_top_movers(limit: int = 20, direction: str = "up") -> list[dict]:
    conn = get_connection()
    
    latest = conn.execute(
        "SELECT id FROM snapshots ORDER BY scraped_at DESC LIMIT 1"
    ).fetchone()
    
    if not latest:
        conn.close()
        return []
    
    if direction == "up":
        movies = conn.execute(
            """SELECT * FROM movies 
               WHERE snapshot_id = ? AND position_change > 0
               ORDER BY position_change DESC 
               LIMIT ?""",
            (latest["id"], limit)
        ).fetchall()
    else:
        movies = conn.execute(
            """SELECT * FROM movies 
               WHERE snapshot_id = ? AND position_change < 0
               ORDER BY position_change ASC 
               LIMIT ?""",
            (latest["id"], limit)
        ).fetchall()
    
    conn.close()
    return [_row_to_movie(m) for m in movies]


def get_snapshot_history(limit: int = 30) -> list[dict]:
    conn = get_connection()
    rows = conn.execute(
        "SELECT * FROM snapshots ORDER BY scraped_at DESC LIMIT ?",
        (limit,)
    ).fetchall()
    conn.close()
    return [dict(r) for r in rows]


def get_movie_history(imdb_id: str, limit: int = 30) -> list[dict]:
    conn = get_connection()
    rows = conn.execute(
        """SELECT m.*, s.scraped_at 
           FROM movies m 
           JOIN snapshots s ON m.snapshot_id = s.id
           WHERE m.imdb_id = ?
           ORDER BY s.scraped_at DESC
           LIMIT ?""",
        (imdb_id, limit)
    ).fetchall()
    conn.close()
    return [_row_to_movie(dict(r)) for r in rows]


# ─── User Auth ───────────────────────────────────────────────────

def create_user(username: str, password: str, display_name: str | None = None) -> dict | None:
    """None quando o nome já existe — também com outras maiúsculas, para ninguém
    se fazer passar por outra conta ("Joao" ao lado de "joao")."""
    conn = get_connection()
    taken = conn.execute(
        "SELECT 1 FROM users WHERE LOWER(username) = LOWER(?)", (username,)
    ).fetchone()
    if taken:
        conn.close()
        return None
    now = datetime.now(timezone.utc).isoformat()
    password_hash = bcrypt.hashpw(password.encode(), bcrypt.gensalt()).decode()
    try:
        cursor = conn.execute(
            "INSERT INTO users (username, password_hash, display_name, created_at) VALUES (?, ?, ?, ?)",
            (username, password_hash, display_name or username, now),
        )
        conn.commit()
        user_id = cursor.lastrowid
    except sqlite3.IntegrityError:
        conn.close()
        return None
    conn.close()
    return {"id": user_id, "username": username, "display_name": display_name or username, "created_at": now}


def get_user_by_username(username: str) -> dict | None:
    conn = get_connection()
    row = conn.execute("SELECT * FROM users WHERE username = ?", (username,)).fetchone()
    conn.close()
    return dict(row) if row else None


def get_user_by_id(user_id: int) -> dict | None:
    conn = get_connection()
    row = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
    conn.close()
    return dict(row) if row else None


# Hash de uma password qualquer, para o login gastar o mesmo tempo quando a conta
# não existe — senão a demora da resposta dizia que nomes de conta existem.
_DUMMY_HASH = bcrypt.hashpw(b"not-a-real-password", bcrypt.gensalt()).decode()


def verify_password(plain: str, hashed: str | None) -> bool:
    try:
        return bcrypt.checkpw(plain.encode(), (hashed or _DUMMY_HASH).encode()) and hashed is not None
    except ValueError:
        # o bcrypt 5 recusa passwords com mais de 72 bytes em vez de as cortar
        return False


# Tudo o que pertence a uma conta. As tabelas têm ON DELETE CASCADE, mas as mais
# antigas podem ter nascido antes disso — apaga-se explicitamente.
USER_TABLES = (
    "favorites", "watchlist", "user_ratings", "user_preferences",
    "watch_progress", "pinned_upcoming",
)


def delete_user(user_id: int) -> dict | None:
    """Apaga a conta e os dados dela. Devolve a conta apagada, ou None se não existir.

    Os eventos de utilização ficam, mas deixam de apontar para a conta: as visitas
    aconteceram e continuam a contar no painel, só já não se sabe de quem foram."""
    conn = get_connection()
    row = conn.execute("SELECT id, username, is_admin FROM users WHERE id = ?", (user_id,)).fetchone()
    if not row:
        conn.close()
        return None
    with conn:
        for table in USER_TABLES:
            conn.execute(f"DELETE FROM {table} WHERE user_id = ?", (user_id,))
        conn.execute("DELETE FROM watch_daily WHERE user_id = ?", (user_id,))
        conn.execute("UPDATE analytics_events SET user_id = NULL WHERE user_id = ?", (user_id,))
        conn.execute("DELETE FROM users WHERE id = ?", (user_id,))
    conn.close()
    return dict(row)


# ─── Tecto por lista ─────────────────────────────────────────────

# Máximo de títulos por conta em cada lista. Folgado para uso normal (a conta
# mais cheia tem ~100 favoritos), mas sem ele um script com uma conta qualquer
# enchia a BD da NAS de linhas — cada pedido é barato e há 600 por minuto.
MAX_ITEMS_PER_LIST = 3000
_LIST_TABLES = {"favorites", "watchlist", "user_ratings", "pinned_upcoming", "watch_progress"}


def list_is_full(user_id: int, table: str, imdb_id: str) -> bool:
    """True se acrescentar este título passava do tecto (actualizar um que já lá está não conta)."""
    assert table in _LIST_TABLES
    conn = get_connection()
    exists = conn.execute(
        f"SELECT 1 FROM {table} WHERE user_id = ? AND imdb_id = ?", (user_id, imdb_id)
    ).fetchone()
    count = 0 if exists else conn.execute(
        f"SELECT COUNT(*) FROM {table} WHERE user_id = ?", (user_id,)
    ).fetchone()[0]
    conn.close()
    return count >= MAX_ITEMS_PER_LIST


# ─── Favorites ───────────────────────────────────────────────────

def add_favorite(user_id: int, imdb_id: str) -> bool:
    conn = get_connection()
    now = datetime.now(timezone.utc).isoformat()
    try:
        conn.execute("INSERT INTO favorites (user_id, imdb_id, added_at) VALUES (?, ?, ?)", (user_id, imdb_id, now))
        conn.commit()
    except sqlite3.IntegrityError:
        conn.close()
        return False
    conn.close()
    return True


def remove_favorite(user_id: int, imdb_id: str) -> bool:
    conn = get_connection()
    cursor = conn.execute("DELETE FROM favorites WHERE user_id = ? AND imdb_id = ?", (user_id, imdb_id))
    conn.commit()
    deleted = cursor.rowcount > 0
    conn.close()
    return deleted


def get_favorites(user_id: int) -> list[str]:
    conn = get_connection()
    rows = conn.execute("SELECT imdb_id FROM favorites WHERE user_id = ? ORDER BY added_at DESC", (user_id,)).fetchall()
    conn.close()
    return [r["imdb_id"] for r in rows]


# ─── Watchlist ───────────────────────────────────────────────────

def add_to_watchlist(user_id: int, imdb_id: str) -> bool:
    conn = get_connection()
    now = datetime.now(timezone.utc).isoformat()
    try:
        conn.execute("INSERT INTO watchlist (user_id, imdb_id, added_at) VALUES (?, ?, ?)", (user_id, imdb_id, now))
        conn.commit()
    except sqlite3.IntegrityError:
        conn.close()
        return False
    conn.close()
    return True


def remove_from_watchlist(user_id: int, imdb_id: str) -> bool:
    conn = get_connection()
    cursor = conn.execute("DELETE FROM watchlist WHERE user_id = ? AND imdb_id = ?", (user_id, imdb_id))
    conn.commit()
    deleted = cursor.rowcount > 0
    conn.close()
    return deleted


def get_watchlist(user_id: int) -> list[str]:
    conn = get_connection()
    rows = conn.execute("SELECT imdb_id FROM watchlist WHERE user_id = ? ORDER BY added_at DESC", (user_id,)).fetchall()
    conn.close()
    return [r["imdb_id"] for r in rows]


# ─── Ratings ─────────────────────────────────────────────────────

def rate_movie(user_id: int, imdb_id: str, score: float) -> bool:
    conn = get_connection()
    now = datetime.now(timezone.utc).isoformat()
    conn.execute(
        """INSERT INTO user_ratings (user_id, imdb_id, score, rated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT(user_id, imdb_id) DO UPDATE SET score = excluded.score, rated_at = excluded.rated_at""",
        (user_id, imdb_id, score, now),
    )
    conn.commit()
    conn.close()
    return True


def remove_rating(user_id: int, imdb_id: str) -> bool:
    conn = get_connection()
    conn.execute("DELETE FROM user_ratings WHERE user_id = ? AND imdb_id = ?", (user_id, imdb_id))
    conn.commit()
    conn.close()
    return True


def get_user_ratings(user_id: int) -> dict[str, float]:
    conn = get_connection()
    rows = conn.execute("SELECT imdb_id, score FROM user_ratings WHERE user_id = ? ORDER BY rated_at DESC", (user_id,)).fetchall()
    conn.close()
    return {r["imdb_id"]: r["score"] for r in rows}


def _row_to_movie(row) -> dict:
    movie = dict(row)
    if isinstance(movie.get("genres"), str):
        movie["genres"] = json.loads(movie["genres"])
    if isinstance(movie.get("countries"), str):
        movie["countries"] = json.loads(movie["countries"]) if movie["countries"] else []
    return movie


def get_movies_by_ids(imdb_ids: list[str]) -> list[dict]:
    """Look up movie data from the DB for a list of imdb_ids (latest snapshot each)."""
    if not imdb_ids:
        return []
    conn = get_connection()
    placeholders = ",".join("?" * len(imdb_ids))
    rows = conn.execute(f"""
        SELECT m.* FROM movies m
        INNER JOIN (
            SELECT imdb_id, MAX(id) as max_id
            FROM movies
            WHERE imdb_id IN ({placeholders})
            GROUP BY imdb_id
        ) latest ON m.id = latest.max_id
    """, list(imdb_ids)).fetchall()
    conn.close()
    return [_row_to_movie(r) for r in rows]


# ─── User Preferences ───────────────────────────────────────────

def get_user_preferences(user_id: int) -> dict | None:
    conn = get_connection()
    row = conn.execute("SELECT * FROM user_preferences WHERE user_id = ?", (user_id,)).fetchone()
    conn.close()
    if not row:
        return None
    prefs = dict(row)
    prefs["genres"] = json.loads(prefs["genres"]) if prefs["genres"] else []
    prefs["decades"] = json.loads(prefs.get("decades") or "[]") if prefs.get("decades") else []
    # Remove legacy fields
    prefs.pop("decade_start", None)
    prefs.pop("decade_end", None)
    return prefs


def save_user_preferences(user_id: int, genres: list[str], decades: list[str]) -> dict:
    conn = get_connection()
    now = datetime.now(timezone.utc).isoformat()
    genres_json = json.dumps(genres)
    decades_json = json.dumps(decades)
    conn.execute("""
        INSERT INTO user_preferences (user_id, genres, decades, onboarding_done, updated_at)
        VALUES (?, ?, ?, 1, ?)
        ON CONFLICT(user_id) DO UPDATE SET
            genres = excluded.genres,
            decades = excluded.decades,
            onboarding_done = 1,
            updated_at = excluded.updated_at
    """, (user_id, genres_json, decades_json, now))
    conn.commit()
    conn.close()
    return {"genres": genres, "decades": decades, "onboarding_done": 1}


def skip_onboarding(user_id: int):
    conn = get_connection()
    now = datetime.now(timezone.utc).isoformat()
    conn.execute("""
        INSERT INTO user_preferences (user_id, onboarding_done, updated_at)
        VALUES (?, 1, ?)
        ON CONFLICT(user_id) DO UPDATE SET onboarding_done = 1, updated_at = excluded.updated_at
    """, (user_id, now))
    conn.commit()
    conn.close()


# ─── Watch Progress ──────────────────────────────────────────────

# A title counts as finished once playback passes this fraction of its runtime.
FINISHED_FRACTION = 0.92


def upsert_watch_progress(
    user_id: int,
    imdb_id: str,
    content_type: str = "movie",
    title: str | None = None,
    poster_url: str | None = None,
    year: int | None = None,
    position_sec: float = 0,
    duration_sec: float = 0,
    season: int | None = None,
    episode: int | None = None,
    watched_delta: float = 0,
    can_finish: bool = True,
) -> dict:
    """Create/update a watch-progress row, accumulating watched seconds.

    `watched_delta` is the playback time elapsed since the last update (already
    sanitised client-side) and is added to the running total. Status flips to
    'finished' once the position passes FINISHED_FRACTION of the duration — e,
    em séries, só quando `can_finish` diz que este é o último episódio (ver
    `_series_last_episode` em main.py). Sem isso, acabar o episódio 3 da S1
    marcava a série toda como vista.
    """
    conn = get_connection()
    now = datetime.now(timezone.utc).isoformat()
    at_end = bool(duration_sec) and position_sec >= duration_sec * FINISHED_FRACTION
    status = "finished" if at_end and can_finish else "watching"
    conn.execute("""
        INSERT INTO watch_progress (
            user_id, imdb_id, content_type, title, poster_url, year,
            position_sec, duration_sec, season, episode,
            seconds_watched, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id, imdb_id) DO UPDATE SET
            content_type = excluded.content_type,
            title = COALESCE(excluded.title, watch_progress.title),
            poster_url = COALESCE(excluded.poster_url, watch_progress.poster_url),
            year = COALESCE(excluded.year, watch_progress.year),
            position_sec = excluded.position_sec,
            duration_sec = excluded.duration_sec,
            season = excluded.season,
            episode = excluded.episode,
            seconds_watched = watch_progress.seconds_watched + ?,
            status = excluded.status,
            updated_at = excluded.updated_at
    """, (
        user_id, imdb_id, content_type, title, poster_url, year,
        position_sec, duration_sec, season, episode,
        max(watched_delta, 0), status, now, now,
        max(watched_delta, 0),
    ))
    conn.commit()
    conn.close()
    return {"status": status}


def get_watching(user_id: int) -> list[dict]:
    conn = get_connection()
    rows = conn.execute(
        "SELECT * FROM watch_progress WHERE user_id = ? ORDER BY updated_at DESC",
        (user_id,),
    ).fetchall()
    conn.close()
    return [dict(r) for r in rows]


def get_watch_stats(user_id: int) -> dict:
    conn = get_connection()
    row = conn.execute("""
        SELECT
            COALESCE(SUM(seconds_watched), 0) AS total_seconds,
            COUNT(*) AS total_titles,
            COALESCE(SUM(CASE WHEN status = 'finished' THEN 1 ELSE 0 END), 0) AS finished,
            COALESCE(SUM(CASE WHEN status = 'watching' THEN 1 ELSE 0 END), 0) AS in_progress
        FROM watch_progress WHERE user_id = ?
    """, (user_id,)).fetchone()
    conn.close()
    return {
        "total_seconds": round(row["total_seconds"]),
        "total_hours": round(row["total_seconds"] / 3600, 1),
        "total_titles": row["total_titles"],
        "finished": row["finished"],
        "in_progress": row["in_progress"],
    }


def delete_watch_progress(user_id: int, imdb_id: str) -> bool:
    conn = get_connection()
    cursor = conn.execute(
        "DELETE FROM watch_progress WHERE user_id = ? AND imdb_id = ?", (user_id, imdb_id)
    )
    conn.commit()
    deleted = cursor.rowcount > 0
    conn.close()
    return deleted


# ─── Pinned Upcoming ─────────────────────────────────────────────

def add_pinned_upcoming(user_id: int, imdb_id: str, content_type: str | None = None) -> bool:
    conn = get_connection()
    now = datetime.now(timezone.utc).isoformat()
    try:
        conn.execute(
            "INSERT INTO pinned_upcoming (user_id, imdb_id, content_type, added_at) VALUES (?, ?, ?, ?)",
            (user_id, imdb_id, content_type, now),
        )
        conn.commit()
    except sqlite3.IntegrityError:
        conn.close()
        return False
    conn.close()
    return True


def remove_pinned_upcoming(user_id: int, imdb_id: str) -> bool:
    conn = get_connection()
    cursor = conn.execute(
        "DELETE FROM pinned_upcoming WHERE user_id = ? AND imdb_id = ?", (user_id, imdb_id)
    )
    conn.commit()
    deleted = cursor.rowcount > 0
    conn.close()
    return deleted


def get_pinned_upcoming(user_id: int, content_type: str | None = None) -> list[str]:
    """Pinned IMDb IDs for a user. When content_type is given, only pins of that
    type are returned (a saved series shouldn't show under the Anime tab)."""
    conn = get_connection()
    if content_type:
        rows = conn.execute(
            "SELECT imdb_id FROM pinned_upcoming WHERE user_id = ? AND content_type = ? ORDER BY added_at DESC",
            (user_id, content_type),
        ).fetchall()
    else:
        rows = conn.execute(
            "SELECT imdb_id FROM pinned_upcoming WHERE user_id = ? ORDER BY added_at DESC",
            (user_id,),
        ).fetchall()
    conn.close()
    return [r["imdb_id"] for r in rows]
