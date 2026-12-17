# Backend FastAPI (multi-arch: corre em ARM64 da VM Oracle e em x86)
FROM python:3.12-slim

WORKDIR /app

# Ferramentas de build para bcrypt quando não há wheel
RUN apt-get update && apt-get install -y --no-install-recommends \
    gcc libffi-dev \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY . .

# A BD vive num volume persistente montado aqui (ver DB_PATH=/app/data/imdb_tracker.db)
RUN mkdir -p /app/data

# utilizador sem privilégios; o entrypoint larga o root depois de acertar o dono dos dados
RUN useradd --system --no-create-home --shell /usr/sbin/nologin app \
    && chown -R app:app /app
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh

EXPOSE 8000

ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000", "--no-server-header"]
