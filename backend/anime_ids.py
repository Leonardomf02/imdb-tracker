"""TMDB → AniList, que é o que os players de anime querem.

O TMDB junta um anime inteiro numa série com temporadas; o AniList — a base que
as bibliotecas de anime usam — trata cada temporada como uma entrada própria,
com os episódios a começar no 1. Pedir anime por `/tv/{tmdb}/{season}/{episode}`
por isso não falha com erro: serve outra coisa. Medido em 26/09/2026, o Demon
Slayer S1E1 devolvia um clip de 2:21 rotulado "S1 E1", e a S2 do Frieren dava
ecrã preto em todos os servidores.

A tabela do Fribb resolve os dois casos, porque traz a temporada TMDB de cada
entrada AniList e, quando o TMDB mete várias temporadas dentro de uma só,
o deslocamento a subtrair ao número do episódio:

    {"anilist_id": 182255, "themoviedb_id": {"tv": 209867},
     "season": {"tmdb": 1}, "episode_offset": {"tmdb": 28}}

Frieren S2E1 é, para o TMDB, temporada 1 episódio 29. 29 − 28 = 1.
"""

import json
import logging
import os
import time

import httpx

logger = logging.getLogger(__name__)

SOURCE_URL = "https://raw.githubusercontent.com/Fribb/anime-lists/master/anime-list-full.json"
# Ao lado da base de dados, que em produção é o volume persistente: sem isto, a
# tabela ficaria dentro da imagem e os 7 MB voltavam a ser descarregados sempre
# que o contentor fosse recriado.
CACHE_PATH = os.getenv("ANIME_LIST_PATH") or os.path.join(
    os.path.dirname(os.getenv("DB_PATH", "")) or os.path.dirname(__file__),
    "anime-list-full.json",
)
# A tabela muda quando estreia uma temporada nova. Uma semana é mais do que
# suficiente, e o ficheiro em disco serve de rede se o download falhar.
MAX_AGE_SEC = 7 * 24 * 3600
DOWNLOAD_TIMEOUT = 60.0

# tmdb_id -> [{"anilist", "mal", "season", "offset"}], ordenado por offset desc
_index: dict[int, list[dict]] | None = None


def _tmdb_id(entry: dict) -> int | None:
    v = entry.get("themoviedb_id")
    if isinstance(v, dict):
        v = v.get("tv") or v.get("movie")
    return v if isinstance(v, int) else None


def _build_index(rows: list[dict]) -> dict[int, list[dict]]:
    index: dict[int, list[dict]] = {}
    for entry in rows:
        tmdb = _tmdb_id(entry)
        anilist = entry.get("anilist_id")
        if not tmdb or not anilist:
            continue
        season = entry.get("season")
        offset = entry.get("episode_offset")
        index.setdefault(tmdb, []).append({
            "anilist": anilist,
            "mal": entry.get("mal_id"),
            "season": season.get("tmdb") if isinstance(season, dict) else season,
            "offset": offset.get("tmdb", 0) if isinstance(offset, dict) else (offset or 0),
        })
    # Maior deslocamento primeiro: a escolha abaixo quer a última temporada que
    # já começou antes do episódio pedido.
    for entries in index.values():
        entries.sort(key=lambda e: e["offset"], reverse=True)
    return index


async def _download() -> list[dict] | None:
    try:
        async with httpx.AsyncClient(timeout=DOWNLOAD_TIMEOUT, follow_redirects=True) as client:
            resp = await client.get(SOURCE_URL)
            resp.raise_for_status()
            rows = resp.json()
    except (httpx.HTTPError, ValueError) as e:
        logger.warning(f"anime-lists download failed: {e}")
        return None
    try:
        with open(CACHE_PATH, "w") as f:
            json.dump(rows, f)
    except OSError as e:
        logger.warning(f"anime-lists cache write failed: {e}")
    return rows


def _read_cache() -> list[dict] | None:
    try:
        with open(CACHE_PATH) as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


async def load(force: bool = False) -> int:
    """Carrega a tabela para memória. Devolve quantos títulos ficaram indexados."""
    global _index

    fresh = (
        not force
        and os.path.exists(CACHE_PATH)
        and time.time() - os.path.getmtime(CACHE_PATH) < MAX_AGE_SEC
    )
    rows = _read_cache() if fresh else (await _download() or _read_cache())
    if not rows:
        logger.warning("anime-lists unavailable; anime will fall back to TMDB ids")
        _index = {}
        return 0

    _index = _build_index(rows)
    logger.info(f"anime-lists: {len(_index)} TMDB ids mapped to AniList")
    return len(_index)


def resolve(tmdb_id: int, season: int, episode: int) -> dict | None:
    """TMDB + temporada + episódio → AniList id e o episódio dentro dessa entrada.

    Devolve None quando o título não está na tabela; nesse caso quem chama deve
    continuar a usar o caminho TMDB, que para anime dá o que der mas é tudo o
    que resta.
    """
    if not _index:
        return None
    entries = _index.get(tmdb_id)
    if not entries:
        return None

    # Só as entradas desta temporada TMDB. Quando nenhuma declara temporada
    # (séries de entrada única, como One Piece), servem todas.
    same_season = [e for e in entries if e["season"] == season]
    if not same_season:
        same_season = [e for e in entries if e["season"] is None]
    if not same_season:
        return None

    # Já ordenadas por deslocamento decrescente: a primeira que começa antes
    # deste episódio é a temporada AniList a que ele pertence.
    for entry in same_season:
        if episode > entry["offset"]:
            return {
                "anilist_id": entry["anilist"],
                "mal_id": entry["mal"],
                "episode": episode - entry["offset"],
            }
    return None
