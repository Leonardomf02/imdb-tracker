"""Localidade aproximada de um IP (cidade, região, país) para o painel de admin.

Base local em vez de um serviço online: os IPs de quem visita o site não saem
da NAS, não há limites de pedidos nem chaves, e continua a funcionar se o
serviço deixar de existir. A base é a DB-IP "IP to City Lite" (gratuita, licença
CC BY 4.0 — daí o crédito no painel), actualizada todos os meses; é descarregada
sozinha para ao lado da BD (~130 MB) e refrescada quando tem mais de 35 dias.

Precisão: cidade quase sempre certa em ligações fixas; em dados móveis é
normalmente a cidade do operador (em Portugal, muitas vezes Lisboa ou Porto).
"""

import asyncio
import gzip
import ipaddress
import logging
import os
import shutil
import time
from datetime import date

import httpx
import maxminddb

logger = logging.getLogger(__name__)

GEO_PATH = os.path.join(
    os.path.dirname(os.getenv("DB_PATH", "")) or os.path.dirname(__file__),
    "dbip-city-lite.mmdb",
)
SOURCE_URL = "https://download.db-ip.com/free/dbip-city-lite-{month}.mmdb.gz"
MAX_AGE = 35 * 86400
CACHE_LIMIT = 5000

_reader = None
_cache: dict[str, dict | None] = {}
_refreshing = False


def _open(path: str):
    global _reader
    # MODE_MMAP é o leitor em Python puro: a extensão em C nunca é carregada, e
    # assim não há mais uma biblioteca nativa a alinhar para as páginas de 32K da NAS.
    _reader = maxminddb.open_database(path, mode=maxminddb.MODE_MMAP)
    _cache.clear()


def _months_to_try() -> list[str]:
    # O ficheiro do mês sai no dia 1; nos primeiros dias pode ainda não existir.
    today = date.today()
    prev = date(today.year - (today.month == 1), (today.month - 2) % 12 + 1, 1)
    return [today.strftime("%Y-%m"), prev.strftime("%Y-%m")]


def _download(month: str, gz_path: str):
    with httpx.stream("GET", SOURCE_URL.format(month=month), timeout=120.0, follow_redirects=True) as r:
        r.raise_for_status()
        with open(gz_path, "wb") as f:
            for chunk in r.iter_bytes(1 << 20):
                f.write(chunk)


def _refresh_blocking():
    fresh = os.path.exists(GEO_PATH) and time.time() - os.path.getmtime(GEO_PATH) < MAX_AGE
    if fresh:
        if _reader is None:
            _open(GEO_PATH)
        return

    gz_tmp, tmp = GEO_PATH + ".gz.part", GEO_PATH + ".part"
    try:
        for month in _months_to_try():
            try:
                _download(month, gz_tmp)
                break
            except httpx.HTTPError as e:
                logger.warning(f"base de {month} indisponível ({e})")
        else:
            raise RuntimeError("nenhuma base disponível")
        with gzip.open(gz_tmp, "rb") as src, open(tmp, "wb") as dst:
            shutil.copyfileobj(src, dst, 1 << 20)
        maxminddb.open_database(tmp, mode=maxminddb.MODE_MMAP).close()  # ficheiro válido?
        os.replace(tmp, GEO_PATH)
        logger.info(f"base actualizada ({os.path.getsize(GEO_PATH) // 1048576} MB)")
    except Exception as e:
        logger.error(f"actualização falhou: {e}")
    finally:
        for p in (gz_tmp, tmp):
            if os.path.exists(p):
                os.remove(p)

    if os.path.exists(GEO_PATH):
        _open(GEO_PATH)   # a nova, ou a antiga se a actualização falhou


async def refresh():
    """Garante uma base carregada e com menos de 35 dias. Corre fora do event loop
    (descomprimir 130 MB numa NAS ARM demora) e nunca duas vezes em paralelo."""
    global _refreshing
    if _refreshing:
        return
    _refreshing = True
    try:
        await asyncio.to_thread(_refresh_blocking)
    finally:
        _refreshing = False


def _name(names: dict | None) -> str | None:
    if not names:
        return None
    return names.get("pt-BR") or names.get("en")


def locate(ip: str | None) -> dict | None:
    """{"place": "Braga, Portugal", "country": "PT"} ou None quando não se sabe."""
    if not ip:
        return None
    if ip in _cache:
        return _cache[ip]
    try:
        addr = ipaddress.ip_address(ip)
    except ValueError:
        return None
    if addr.is_private or addr.is_loopback:
        result = {"place": "rede local", "country": None}
    elif _reader is None:
        return None   # base ainda a descarregar: não fica em cache
    else:
        rec = _reader.get(ip) or {}
        city = _name((rec.get("city") or {}).get("names"))
        subs = rec.get("subdivisions") or []
        region = _name(subs[0].get("names")) if subs else None
        country = _name((rec.get("country") or {}).get("names"))
        parts = [city, region if region and region != city else None, country]
        place = ", ".join(p for p in parts if p)
        result = {"place": place or None, "country": (rec.get("country") or {}).get("iso_code")} if place else None
    if len(_cache) >= CACHE_LIMIT:
        _cache.clear()
    _cache[ip] = result
    return result
