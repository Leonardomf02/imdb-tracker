#!/usr/bin/env bash
# Envia para a NAS QNAP o .tar da imagem (e, com --bd, a base de dados).
# O import na Container Station é manual — ver DEPLOY-NAS.md.
#
#   ./deploy-nas.sh /tmp/cinespot-nas.tar          # só a imagem
#   ./deploy-nas.sh /tmp/cinespot-nas.tar --bd     # imagem + backend/imdb_tracker.db
#
# Credenciais: .env.nas (ver .env.nas.example) ou variáveis de ambiente.
set -euo pipefail

cd "$(dirname "$0")"
[ -f .env.nas ] && source .env.nas

TAR="${1:?falta o caminho do .tar (ex: /tmp/cinespot-nas.tar)}"
[ -f "$TAR" ] || { echo "não existe: $TAR"; exit 1; }
ENVIAR_BD=false
[ "${2:-}" = "--bd" ] && ENVIAR_BD=true

NAS_HOST="${NAS_HOST:?falta NAS_HOST}"
NAS_USER="${NAS_USER:?falta NAS_USER}"
NAS_PASS="${NAS_PASS:?falta NAS_PASS}"
NAS_DEST="${NAS_DEST:-/Web/cinespot}"

# Sem -k: a password da NAS vai neste pedido, e sem validar o certificado
# qualquer pessoa no caminho (Wi-Fi público, por exemplo) podia ficar com ela.
CURL="curl -s --max-time 3600"

urlenc() { printf '%s' "$1" | sed 's|/|%2F|g'; }

# O painel da NAS já mudou de porta uma vez (443 -> 2030), por isso procura-se
# em vez de assumir. NAS_PORT no .env.nas passa à frente da procura.
# Só HTTPS: em HTTP a password seguia legível pela rede.
echo "-> procurar o painel em $NAS_HOST"
BASE=""
SID=""
for porta in ${NAS_PORT:-443 2030}; do
  tentativa="https://$NAS_HOST:$porta"
  sid=$($CURL --max-time 20 -X POST "$tentativa/cgi-bin/authLogin.cgi" \
          -d "user=$NAS_USER" -d "pwd=$(printf '%s' "$NAS_PASS" | base64)" 2>/dev/null \
        | sed -n 's/.*<authSid><!\[CDATA\[\([^]]*\)\]\].*/\1/p') || true
  if [ -n "$sid" ]; then BASE="$tentativa"; SID="$sid"; echo "   sessão aberta em $tentativa"; break; fi
done
[ -n "$SID" ] || {
  echo "login falhou em todas as portas."
  echo "A API do File Station tem de estar acessível de fora — ver DEPLOY-NAS.md."
  exit 1
}

API="$BASE/cgi-bin/filemanager/utilRequest.cgi"

echo "-> pasta $NAS_DEST"
$CURL -G "$API" --data-urlencode "func=createdir" --data-urlencode "sid=$SID" \
  --data-urlencode "dest_path=$(dirname "$NAS_DEST")" \
  --data-urlencode "dest_folder=$(basename "$NAS_DEST")" >/dev/null

enviar() { # $1 = ficheiro local
  local f="$1" mb
  mb=$(( $(wc -c <"$f") / 1048576 ))
  echo "-> $(basename "$f") (${mb} MB) — demora"
  $CURL -X POST "$API?func=upload&type=standard&sid=$SID&dest_path=$(urlenc "$NAS_DEST")&overwrite=1&progress=x" \
    -F "file=@$f;filename=$(basename "$f")" | grep -q '"status": 1' \
    || { echo "   FALHOU: $f"; exit 1; }
  echo "   enviado"
}

enviar "$TAR"
$ENVIAR_BD && enviar backend/imdb_tracker.db

echo
echo "pronto. Falta importar na Container Station — ver DEPLOY-NAS.md"
