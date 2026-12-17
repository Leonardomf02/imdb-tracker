"""Recolha de utilização e as contas que a secção de administração mostra.

Porquê recolher no cliente: o backend só vê chamadas à API, e a app é uma SPA —
mudar de secção, abrir um título ou pesquisar não gera navegação nenhuma que o
servidor consiga ver. Os eventos vêm daí em lote e são enriquecidos aqui com o
que só o servidor sabe (IP, user-agent, dispositivo).

Identidade: `visitor_id` (localStorage, persistente) responde a "quantas
pessoas", `session_id` (sessionStorage, por separador) responde a "quantas
visitas". São ids aleatórios gerados no browser — não há fingerprinting.

Datas: `ts` fica em UTC como no resto da app, mas `day`/`hour` são guardados em
hora local, que é o que faz sentido num painel lido por uma pessoa (o contentor
corre com TZ=Europe/Lisbon).
"""

import json
import logging
from datetime import datetime, timedelta, timezone

from database import get_connection

logger = logging.getLogger(__name__)

# Ao fim de um ano os eventos deixam de interessar e só ocupam espaço na NAS.
RETENTION_DAYS = 365

# Limites defensivos: o corpo do pedido vem do browser, não é de confiar.
MAX_EVENTS_PER_REQUEST = 30
MAX_TEXT = 200


def init_analytics():
    conn = get_connection()
    conn.executescript("""
        CREATE TABLE IF NOT EXISTS analytics_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            ts TEXT NOT NULL,
            day TEXT NOT NULL,
            hour INTEGER NOT NULL,
            visitor_id TEXT NOT NULL,
            session_id TEXT NOT NULL,
            user_id INTEGER,
            event TEXT NOT NULL,
            section TEXT,
            content_type TEXT,
            imdb_id TEXT,
            title TEXT,
            query TEXT,
            device TEXT,
            ip TEXT,
            user_agent TEXT,
            meta TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_events_day ON analytics_events(day);
        CREATE INDEX IF NOT EXISTS idx_events_event_day ON analytics_events(event, day);
        CREATE INDEX IF NOT EXISTS idx_events_visitor ON analytics_events(visitor_id);
        CREATE INDEX IF NOT EXISTS idx_events_user_ts ON analytics_events(user_id, ts DESC);

        -- Tempo visto por dia. O leitor já manda o progresso de 15 em 15 segundos;
        -- somar aqui é de graça e é a única forma de ter horas vistas por dia (a
        -- watch_progress só guarda o total acumulado por título).
        CREATE TABLE IF NOT EXISTS watch_daily (
            day TEXT NOT NULL,
            user_id INTEGER NOT NULL,
            seconds REAL NOT NULL DEFAULT 0,
            PRIMARY KEY (day, user_id)
        );
    """)
    conn.commit()
    conn.close()


def prune_old_events() -> int:
    """Apaga eventos fora da janela de retenção. Devolve quantos saíram."""
    cutoff = (datetime.now().astimezone() - timedelta(days=RETENTION_DAYS)).strftime("%Y-%m-%d")
    conn = get_connection()
    removed = conn.execute("DELETE FROM analytics_events WHERE day < ?", (cutoff,)).rowcount
    conn.commit()
    conn.close()
    if removed:
        logger.info(f"Analytics: {removed} eventos antigos apagados (< {cutoff})")
    return removed


def _clip(value, limit: int = MAX_TEXT) -> str | None:
    if value is None:
        return None
    text = str(value).strip()
    return text[:limit] if text else None


def device_from_user_agent(ua: str | None) -> str:
    """Telemóvel/tablet/computador a partir do user-agent.

    Chega para o painel (a divisão telemóvel vs computador) e evita arrastar uma
    biblioteca de parsing para uma imagem armv7."""
    if not ua:
        return "unknown"
    low = ua.lower()
    if "ipad" in low or ("tablet" in low and "mobile" not in low) or ("android" in low and "mobile" not in low):
        return "tablet"
    if any(k in low for k in ("iphone", "ipod", "android", "mobile", "windows phone")):
        return "mobile"
    if any(k in low for k in ("bot", "crawler", "spider", "curl", "wget", "python-httpx", "headlesschrome")):
        return "bot"
    return "desktop"


def record_events(events: list[dict], user_id: int | None, ip: str | None, user_agent: str | None) -> int:
    """Grava um lote de eventos do browser. Devolve quantos ficaram gravados."""
    if not events:
        return 0
    now = datetime.now(timezone.utc)
    local = now.astimezone()
    device = device_from_user_agent(user_agent)
    ua = _clip(user_agent, 300)
    rows = []
    for ev in events[:MAX_EVENTS_PER_REQUEST]:
        name = _clip(ev.get("event"), 40)
        visitor = _clip(ev.get("visitor_id"), 40)
        session = _clip(ev.get("session_id"), 40)
        if not name or not visitor or not session:
            continue
        meta = ev.get("meta")
        rows.append((
            now.isoformat(), local.strftime("%Y-%m-%d"), local.hour,
            visitor, session, user_id, name,
            _clip(ev.get("section"), 40), _clip(ev.get("content_type"), 20),
            _clip(ev.get("imdb_id"), 20), _clip(ev.get("title")),
            _clip(ev.get("query")), device, _clip(ip, 60), ua,
            json.dumps(meta)[:400] if isinstance(meta, dict) and meta else None,
        ))
    if not rows:
        return 0
    conn = get_connection()
    conn.executemany("""
        INSERT INTO analytics_events (
            ts, day, hour, visitor_id, session_id, user_id, event,
            section, content_type, imdb_id, title, query, device, ip, user_agent, meta
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    """, rows)
    conn.commit()
    conn.close()
    return len(rows)


def record_server_event(event: str, user_id: int | None, ip: str | None, user_agent: str | None, **fields):
    """Evento gerado pelo próprio servidor (login, registo).

    Estes não passam pelo browser de propósito: são os únicos que continuam a
    contar mesmo que um adblocker mate o envio dos outros."""
    record_events([{
        "event": event,
        "visitor_id": fields.pop("visitor_id", "server"),
        "session_id": fields.pop("session_id", "server"),
        **fields,
    }], user_id, ip, user_agent)


def add_watch_seconds(user_id: int, seconds: float):
    """Soma tempo visto ao dia de hoje (chamado a cada flush do leitor)."""
    if seconds <= 0:
        return
    day = datetime.now().astimezone().strftime("%Y-%m-%d")
    conn = get_connection()
    conn.execute("""
        INSERT INTO watch_daily (day, user_id, seconds) VALUES (?, ?, ?)
        ON CONFLICT(day, user_id) DO UPDATE SET seconds = watch_daily.seconds + excluded.seconds
    """, (day, user_id, seconds))
    conn.commit()
    conn.close()


# ─── Estatísticas para o painel ──────────────────────────────────

# Eventos que contam como "andou a ver páginas", por oposição a acções pontuais.
VIEW_EVENTS = ("visit", "section", "browse")
# Interpolado directamente no SQL: são constantes deste ficheiro, nunca entrada
# do utilizador. Escrito à mão porque o repr de um tuplo de um elemento traz uma
# vírgula a mais e dava SQL inválido se a lista encolhesse.
VIEW_EVENTS_SQL = "(" + ", ".join(f"'{e}'" for e in VIEW_EVENTS) + ")"


def get_admin_stats(days: int = 30) -> dict:
    """Tudo o que o painel mostra, numa só resposta.

    A tabela de eventos é pequena (uma mão-cheia de utilizadores), por isso vale
    mais uma chamada com tudo do que dez endpoints a acordar o disco da NAS."""
    conn = get_connection()
    local_today = datetime.now().astimezone()
    today = local_today.strftime("%Y-%m-%d")
    since = (local_today - timedelta(days=days - 1)).strftime("%Y-%m-%d")
    since_7 = (local_today - timedelta(days=6)).strftime("%Y-%m-%d")

    def one(sql, params=()):
        row = conn.execute(sql, params).fetchone()
        return row[0] if row and row[0] is not None else 0

    def rows(sql, params=()):
        return [dict(r) for r in conn.execute(sql, params).fetchall()]

    totals = {
        "visitors_today": one("SELECT COUNT(DISTINCT visitor_id) FROM analytics_events WHERE day = ?", (today,)),
        "visitors_7d": one("SELECT COUNT(DISTINCT visitor_id) FROM analytics_events WHERE day >= ?", (since_7,)),
        "visitors_range": one("SELECT COUNT(DISTINCT visitor_id) FROM analytics_events WHERE day >= ?", (since,)),
        "sessions_today": one("SELECT COUNT(DISTINCT session_id) FROM analytics_events WHERE day = ?", (today,)),
        "sessions_range": one("SELECT COUNT(DISTINCT session_id) FROM analytics_events WHERE day >= ?", (since,)),
        "views_range": one(
            f"SELECT COUNT(*) FROM analytics_events WHERE day >= ? AND event IN {VIEW_EVENTS_SQL}", (since,)),
        "events_range": one("SELECT COUNT(*) FROM analytics_events WHERE day >= ?", (since,)),
        "registered_users": one("SELECT COUNT(*) FROM users"),
        "active_users_range": one(
            "SELECT COUNT(DISTINCT user_id) FROM analytics_events WHERE day >= ? AND user_id IS NOT NULL", (since,)),
        "logins_range": one("SELECT COUNT(*) FROM analytics_events WHERE day >= ? AND event = 'login'", (since,)),
        "watch_hours_total": round(one("SELECT SUM(seconds_watched) FROM watch_progress") / 3600, 1),
        "watch_hours_range": round(one("SELECT SUM(seconds) FROM watch_daily WHERE day >= ?", (since,)) / 3600, 1),
        "titles_watched": one("SELECT COUNT(*) FROM watch_progress"),
        "titles_finished": one("SELECT COUNT(*) FROM watch_progress WHERE status = 'finished'"),
        "favorites": one("SELECT COUNT(*) FROM favorites"),
        "watchlist": one("SELECT COUNT(*) FROM watchlist"),
        "ratings": one("SELECT COUNT(*) FROM user_ratings"),
    }

    # Série diária: uma linha por dia do intervalo, mesmo nos dias sem nada, senão
    # o gráfico mente sobre a forma da curva.
    by_day = {r["day"]: r for r in rows(f"""
        SELECT day,
               COUNT(DISTINCT visitor_id) AS visitors,
               COUNT(DISTINCT session_id) AS sessions,
               SUM(CASE WHEN event IN {VIEW_EVENTS_SQL} THEN 1 ELSE 0 END) AS views,
               SUM(CASE WHEN event = 'watch' THEN 1 ELSE 0 END) AS plays
        FROM analytics_events WHERE day >= ? GROUP BY day
    """, (since,))}
    watch_by_day = {r["day"]: r["seconds"] for r in rows(
        "SELECT day, SUM(seconds) AS seconds FROM watch_daily WHERE day >= ? GROUP BY day", (since,))}

    daily = []
    for i in range(days):
        d = (local_today - timedelta(days=days - 1 - i)).strftime("%Y-%m-%d")
        base = by_day.get(d, {})
        daily.append({
            "day": d,
            "visitors": base.get("visitors", 0),
            "sessions": base.get("sessions", 0),
            "views": base.get("views", 0),
            "plays": base.get("plays", 0),
            "watch_hours": round(watch_by_day.get(d, 0) / 3600, 2),
        })

    hourly_raw = {r["hour"]: r["events"] for r in rows(
        "SELECT hour, COUNT(*) AS events FROM analytics_events WHERE day >= ? GROUP BY hour", (since,))}
    hourly = [{"hour": h, "events": hourly_raw.get(h, 0)} for h in range(24)]

    stats = {
        "range_days": days,
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "totals": totals,
        "daily": daily,
        "hourly": hourly,
        "sections": rows("""
            SELECT section, COUNT(*) AS views, COUNT(DISTINCT visitor_id) AS visitors
            FROM analytics_events
            WHERE day >= ? AND event = 'section' AND section IS NOT NULL
            GROUP BY section ORDER BY views DESC
        """, (since,)),
        "content_types": rows("""
            SELECT content_type, COUNT(*) AS events
            FROM analytics_events
            WHERE day >= ? AND content_type IS NOT NULL
            GROUP BY content_type ORDER BY events DESC
        """, (since,)),
        "devices": rows("""
            SELECT device, COUNT(DISTINCT session_id) AS sessions, COUNT(*) AS events
            FROM analytics_events WHERE day >= ? GROUP BY device ORDER BY sessions DESC
        """, (since,)),
        "top_viewed": rows("""
            SELECT imdb_id, MAX(title) AS title, COUNT(*) AS views,
                   COUNT(DISTINCT visitor_id) AS visitors
            FROM analytics_events
            WHERE day >= ? AND event = 'detail' AND imdb_id IS NOT NULL
            GROUP BY imdb_id ORDER BY views DESC LIMIT 12
        """, (since,)),
        "top_played": rows("""
            SELECT imdb_id, MAX(title) AS title, COUNT(*) AS plays,
                   COUNT(DISTINCT visitor_id) AS visitors
            FROM analytics_events
            WHERE day >= ? AND event = 'watch' AND imdb_id IS NOT NULL
            GROUP BY imdb_id ORDER BY plays DESC LIMIT 12
        """, (since,)),
        # Aqui não se filtra por data de propósito: é o acumulado de sempre, a
        # resposta a "o que é que esta gente anda mesmo a ver".
        "top_watched": rows("""
            SELECT imdb_id, MAX(title) AS title, content_type,
                   ROUND(SUM(seconds_watched) / 3600.0, 1) AS hours,
                   COUNT(DISTINCT user_id) AS users,
                   SUM(CASE WHEN status = 'finished' THEN 1 ELSE 0 END) AS finished
            FROM watch_progress GROUP BY imdb_id
            HAVING SUM(seconds_watched) > 0
            ORDER BY hours DESC LIMIT 12
        """),
        "top_searches": rows("""
            SELECT LOWER(query) AS query, COUNT(*) AS searches
            FROM analytics_events
            WHERE day >= ? AND event = 'search' AND query IS NOT NULL
            GROUP BY LOWER(query) ORDER BY searches DESC LIMIT 12
        """, (since,)),
        "users": rows("""
            SELECT u.id, u.username, u.display_name, u.created_at,
                   u.is_admin,
                   (SELECT MAX(ts) FROM analytics_events e WHERE e.user_id = u.id) AS last_seen,
                   (SELECT COUNT(DISTINCT session_id) FROM analytics_events e
                     WHERE e.user_id = u.id AND e.day >= ?) AS sessions,
                   (SELECT COUNT(*) FROM analytics_events e
                     WHERE e.user_id = u.id AND e.day >= ?) AS events,
                   (SELECT ROUND(COALESCE(SUM(seconds_watched), 0) / 3600.0, 1)
                      FROM watch_progress w WHERE w.user_id = u.id) AS watch_hours,
                   (SELECT COUNT(*) FROM favorites f WHERE f.user_id = u.id) AS favorites,
                   (SELECT COUNT(*) FROM watchlist w2 WHERE w2.user_id = u.id) AS watchlist,
                   (SELECT COUNT(*) FROM user_ratings r WHERE r.user_id = u.id) AS ratings
            FROM users u ORDER BY (last_seen IS NULL), last_seen DESC, u.id
        """, (since, since)),
        # Visitantes que nunca chegaram a entrar numa conta.
        "anonymous_visitors": one("""
            SELECT COUNT(DISTINCT visitor_id) FROM analytics_events
            WHERE day >= ? AND visitor_id NOT IN (
                SELECT DISTINCT visitor_id FROM analytics_events WHERE user_id IS NOT NULL
            )
        """, (since,)),
    }
    conn.close()
    return stats


def get_recent_events(before_id: int | None = None, limit: int = 50) -> dict:
    """Uma página das últimas acções, das mais recentes para as mais antigas.

    Paginado pelo id e não por OFFSET: enquanto se faz scroll entram eventos
    novos, e com OFFSET a página seguinte repetia os últimos já mostrados."""
    conn = get_connection()
    rows = [dict(r) for r in conn.execute("""
        SELECT e.id, e.ts, e.event, e.section, e.content_type, e.title, e.query,
               e.device, e.visitor_id, e.ip, u.username
        FROM analytics_events e LEFT JOIN users u ON u.id = e.user_id
        WHERE (? IS NULL OR e.id < ?)
        ORDER BY e.id DESC LIMIT ?
    """, (before_id, before_id, limit)).fetchall()]
    conn.close()
    return {
        "items": rows,
        "next_before": rows[-1]["id"] if len(rows) == limit else None,
    }
