"""Defesas da API: limites de pedidos, IP real de quem chama e cabeçalhos HTTP.

Tudo em memória, de propósito: a app corre num processo só (uvicorn sem workers)
numa NAS ARMv7, e um Redis só para isto seria mais uma peça a manter. Perde-se
o estado num reinício, o que num limite de tentativas não faz mal nenhum.
"""

import ipaddress
import time
from collections import deque

from fastapi import HTTPException, Request
from fastapi.responses import JSONResponse


# ─── IP de quem chama ───────────────────────────────────────────

def _is_private(ip: str) -> bool:
    try:
        addr = ipaddress.ip_address(ip)
    except ValueError:
        return False
    return addr.is_private or addr.is_loopback


def client_ip(request: Request) -> str | None:
    """IP real do cliente.

    O `X-Forwarded-For` só vale quando o pedido chega de uma rede privada (o
    reverse proxy da NAS, através do Docker). Vindo da internet é texto escrito
    por quem ataca e servia para fugir aos limites. Usa-se o ÚLTIMO elemento:
    é o que o nosso proxy acrescentou; os da esquerda vêm do cliente."""
    peer = request.client.host if request.client else None
    if peer and _is_private(peer):
        forwarded = request.headers.get("x-forwarded-for")
        if forwarded:
            last = forwarded.split(",")[-1].strip()
            try:
                ipaddress.ip_address(last)
                return last
            except ValueError:
                pass
    return peer


# ─── Limites de pedidos ─────────────────────────────────────────

class RateLimiter:
    """Janela deslizante: no máximo `limit` ocorrências em `window` segundos por chave."""

    def __init__(self, limit: int, window: float):
        self.limit = limit
        self.window = window
        self._hits: dict[str, deque] = {}
        self._last_sweep = time.monotonic()

    def _recent(self, key: str, now: float) -> deque:
        hits = self._hits.setdefault(key, deque())
        while hits and hits[0] <= now - self.window:
            hits.popleft()
        return hits

    def _sweep(self, now: float):
        # sem isto, cada IP que alguma vez passou ficava na memória para sempre
        if now - self._last_sweep < self.window:
            return
        self._last_sweep = now
        for key in [k for k, v in self._hits.items() if not v or v[-1] <= now - self.window]:
            del self._hits[key]

    def blocked(self, key: str) -> bool:
        return len(self._recent(key, time.monotonic())) >= self.limit

    def add(self, key: str):
        now = time.monotonic()
        self._sweep(now)
        self._recent(key, now).append(now)

    def hit(self, key: str) -> bool:
        """Conta um pedido. False quando já passou do limite (e aí não conta)."""
        if self.blocked(key):
            return False
        self.add(key)
        return True

    def reset(self, key: str):
        self._hits.pop(key, None)

    def retry_after(self, key: str) -> int:
        hits = self._hits.get(key)
        if not hits:
            return 0
        return max(1, int(hits[0] + self.window - time.monotonic()) + 1)


def too_many(limiter: RateLimiter, key: str) -> HTTPException:
    return HTTPException(
        status_code=429,
        detail="Too many attempts. Try again in a few minutes.",
        headers={"Retry-After": str(limiter.retry_after(key))},
    )


# Tentativas de login FALHADAS (as certas não contam). Por IP trava quem tenta
# muitas contas; por conta trava quem tenta a mesma conta de muitos IPs.
LOGIN_FAILS_IP = RateLimiter(10, 15 * 60)
LOGIN_FAILS_USER = RateLimiter(20, 60 * 60)
REGISTER_IP = RateLimiter(5, 60 * 60)
# Os eventos ficam na BD da NAS: sem tecto por dia, um script enchia o disco.
# O browser manda lotes de até 10, no máximo um a cada poucos segundos.
PULSE_IP = RateLimiter(40, 60)
PULSE_IP_DAY = RateLimiter(1500, 24 * 3600)
# Todas as tentativas de login, certas ou erradas: o bcrypt ocupa o CPU da NAS
# ~1 s por tentativa, e logins certos em série também deitavam o site abaixo.
LOGIN_IP = RateLimiter(30, 15 * 60)

# Rotas que vão buscar coisas fora (IMDb, TMDB): cada pedido nosso é um pedido
# deles, e quem abusar põe o IP da NAS numa lista negra (já aconteceu, com 403).
# Os três grupos, do mais caro para o mais barato:
#  - EXPENSIVE: um pedido pode virar dezenas/centenas de pedidos ao IMDb;
#  - HEAVY: um ou poucos pedidos fora, ou leituras grandes da BD;
#  - API: o resto.
EXPENSIVE_IP = RateLimiter(30, 60)
# a pesquisa é das caras, mas escreve-se letra a letra (350 ms de espera entre
# pedidos): grupo próprio, com folga para quem pesquisa muito
SEARCH_IP = RateLimiter(60, 60)
HEAVY_IP = RateLimiter(120, 60)
API_IP = RateLimiter(600, 60)

EXPENSIVE_PREFIXES = ("/api/recommendations", "/api/movies/lookup")
HEAVY_PREFIXES = (
    "/api/title/", "/api/tv/", "/api/tmdb-id/", "/api/anime-id/", "/api/upcoming",
    "/api/best-recent", "/api/movies", "/api/stats", "/api/snapshots", "/api/movie/",
)


# ─── Cabeçalhos ─────────────────────────────────────────────────

# `frame-src https:` e não uma lista: os servidores de vídeo mudam de domínio
# com frequência (ver WatchPlayer) e uma lista fechada partia o player sem aviso.
# `style-src 'unsafe-inline'` fica pelos estilos que o React e o Vite injectam;
# o que importa contra XSS é o `script-src 'self'`, sem inline.
PAGE_CSP = "; ".join([
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' data: https://fonts.gstatic.com",
    "img-src 'self' data: blob: https:",
    "media-src 'self' blob: https:",
    "connect-src 'self' https://fonts.googleapis.com https://fonts.gstatic.com",
    "frame-src https:",
    "worker-src 'self'",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
])
API_CSP = "default-src 'none'; frame-ancestors 'none'"

COMMON_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
}

# Respostas com dados de uma pessoa não podem ficar em cache nenhuma (browser
# partilhado, proxy pelo caminho).
PRIVATE_PREFIXES = ("/api/user", "/api/auth", "/api/admin")

MAX_BODY_BYTES = 256 * 1024


async def guard(request: Request, call_next):
    """Middleware único: tamanho do corpo, limite por IP e cabeçalhos de resposta."""
    # O caminho que o router usa de facto. `request.url.path` é reconstruído a
    # partir do cabeçalho Host, que o cliente controla: com um Host manipulado dava
    # um caminho diferente do servido e fugia-se aos limites (aviso do Starlette).
    path = request.scope.get("path", "")
    is_api = path.startswith("/api/")

    if request.method in ("POST", "PUT", "PATCH", "DELETE"):
        length = request.headers.get("content-length")
        if length is None:
            if request.headers.get("transfer-encoding"):
                return JSONResponse({"detail": "Length required"}, status_code=411)
        elif not length.isdigit() or int(length) > MAX_BODY_BYTES:
            return JSONResponse({"detail": "Request too large"}, status_code=413)

    if is_api:
        ip = client_ip(request) or "unknown"
        if path.startswith("/api/search"):
            limiter = SEARCH_IP
        elif path.startswith(EXPENSIVE_PREFIXES):
            limiter = EXPENSIVE_IP
        elif path.startswith(HEAVY_PREFIXES):
            limiter = HEAVY_IP
        else:
            limiter = API_IP
        if not limiter.hit(ip):
            return JSONResponse(
                {"detail": "Too many requests. Slow down."}, status_code=429,
                headers={"Retry-After": str(limiter.retry_after(ip))},
            )

    response = await call_next(request)

    for name, value in COMMON_HEADERS.items():
        response.headers.setdefault(name, value)
    response.headers.setdefault("Content-Security-Policy", API_CSP if is_api else PAGE_CSP)
    if path.startswith(PRIVATE_PREFIXES):
        response.headers["Cache-Control"] = "no-store"
    return response
