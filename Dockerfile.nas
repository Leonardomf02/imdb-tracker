# Imagem do Cinespot para a NAS QNAP (TS-431KX, ARMv7).
#
# Uma imagem só: o FastAPI serve a API e o build do React na mesma porta.
#
# A NAS usa páginas de memória de 32K. O Debian compila quase tudo alinhado a 64K
# (compatível), mas a zlib e a bzip2 vêm a 4K e o kernel recusa-as com
# "ELF load command address/offset not page-aligned". O Python carrega as duas
# (módulos zlib/bz2, descompressão das respostas do httpx), por isso recompilamo-las.
#
# Construir e exportar no formato que a Container Station aceita:
#   ./build-nas.sh

# --- 1) frontend: corre na arquitetura nativa (é só ficheiros estáticos) ---
FROM --platform=$BUILDPLATFORM node:20-alpine AS frontend
WORKDIR /front
COPY frontend/package*.json ./
RUN npm ci
COPY frontend/ ./
# vazio = mesma origem: o frontend chama /api do próprio servidor que o serviu
ENV VITE_API_URL=""
RUN npm run build

# --- 2) builder armv7: bibliotecas realinhadas + wheels ---
FROM python:3.12-slim AS builder
# 64K (0x10000) é o alinhamento com que vêm a libc e as restantes bibliotecas que
# já funcionam na NAS — logo, comprovadamente aceite por um kernel de páginas 32K.
ENV ALIGN="-Wl,-z,max-page-size=0x10000"

RUN apt-get update && apt-get install -y --no-install-recommends \
        build-essential curl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /src

RUN curl -fsSL https://zlib.net/fossils/zlib-1.3.1.tar.gz -o zlib.tar.gz \
    && tar xzf zlib.tar.gz && cd zlib-1.3.1 \
    && CFLAGS="-O2 -fPIC $ALIGN" LDFLAGS="$ALIGN" ./configure --prefix=/patched \
    && make -j"$(nproc)" && make install

# o Makefile da bzip2 não usa LDFLAGS, daí o flag ir no CFLAGS
RUN curl -fsSL https://sourceware.org/pub/bzip2/bzip2-1.0.8.tar.gz -o bzip2.tar.gz \
    && tar xzf bzip2.tar.gz && cd bzip2-1.0.8 \
    && make -f Makefile-libbz2_so CFLAGS="-O2 -fPIC -D_FILE_OFFSET_BITS=64 $ALIGN" \
    && mkdir -p /patched/lib && cp libbz2.so.1.0.8 /patched/lib/

COPY backend/requirements.txt .
RUN pip wheel --no-cache-dir -r requirements.txt -w /wheels

# --- 3) runtime armv7: sem compilador, com as bibliotecas corrigidas ---
FROM python:3.12-slim AS runtime
WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends tzdata \
    && rm -rf /var/lib/apt/lists/*

# sem isto o contentor corre em UTC e as datas/horas ficam desfasadas de Portugal
ENV TZ=Europe/Lisbon
RUN ln -snf /usr/share/zoneinfo/$TZ /etc/localtime && echo $TZ > /etc/timezone

# substituir as duas bibliotecas mal alinhadas pelas versões de 64K
COPY --from=builder /patched/lib/libz.so.1.3.1 /usr/lib/arm-linux-gnueabihf/libz.so.1.3.1
COPY --from=builder /patched/lib/libbz2.so.1.0.8 /usr/lib/arm-linux-gnueabihf/libbz2.so.1.0.4

COPY --from=builder /wheels /wheels
COPY backend/requirements.txt ./
RUN pip install --no-cache-dir --no-index --find-links=/wheels -r requirements.txt \
    && rm -rf /wheels

COPY backend/*.py ./
COPY --from=frontend /front/dist ./static

# a BD vive no volume, fora da imagem (137 MB que não têm de viajar a cada versão)
ENV DB_PATH=/data/imdb_tracker.db
ENV STATIC_DIR=/app/static
RUN mkdir -p /data

# utilizador sem privilégios; o entrypoint larga o root depois de acertar o dono de /data
RUN useradd --system --no-create-home --shell /usr/sbin/nologin app
COPY backend/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh

EXPOSE 8000
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
# --no-server-header: não anunciar o servidor e a versão a quem anda a sondar
CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000", "--no-server-header"]
