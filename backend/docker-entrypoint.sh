#!/bin/sh
# Arranca a app sem privilégios de root: se alguém descobrir uma falha na app,
# fica preso a um utilizador que só consegue escrever na pasta dos dados.
#
# A pasta de dados vem da NAS (volume) e pode ter outro dono; acerta-se aqui,
# como root, antes de largar os privilégios. Se mesmo assim não der para
# escrever (ACLs da partilha, por exemplo), arranca como root com um aviso em
# vez de deixar a app em baixo.
set -e

DATA_DIR=$(dirname "${DB_PATH:-/data/imdb_tracker.db}")
mkdir -p "$DATA_DIR"
chown -R app:app "$DATA_DIR" 2>/dev/null || true

DROP="setpriv --reuid=app --regid=app --clear-groups"
if $DROP test -w "$DATA_DIR" && { [ ! -e "$DB_PATH" ] || $DROP test -w "$DB_PATH"; }; then
  exec $DROP "$@"
fi

echo "AVISO: $DATA_DIR não é gravável pelo utilizador 'app' — a correr como root" >&2
exec "$@"
