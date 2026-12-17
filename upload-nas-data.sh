#!/usr/bin/env bash
# Põe ficheiros na pasta de DADOS do contentor (o volume), não na de imagens.
#
#   ./upload-nas-data.sh backend/anime-list-full.json
#
# O deploy-nas.sh envia para /Web/cinespot, que é onde ficam os .tar à espera de
# serem importados. Aqui o destino é /Container/cinespot/data, que é o volume
# montado em /data dentro do contentor — onde vive a base de dados e a tabela do
# AniList. Não dá para reaproveitar o outro script porque o `source .env.nas`
# dele fixa NAS_DEST e passa à frente de qualquer variável de ambiente.
#
# Credenciais: .env.nas, tal como o deploy-nas.sh.
set -euo pipefail

cd "$(dirname "$0")"
[ -f .env.nas ] && source .env.nas

FICHEIRO="${1:?falta o ficheiro a enviar}"
[ -f "$FICHEIRO" ] || { echo "não existe: $FICHEIRO"; exit 1; }

NAS_HOST="${NAS_HOST:?falta NAS_HOST}"
NAS_USER="${NAS_USER:?falta NAS_USER}"
NAS_PASS="${NAS_PASS:?falta NAS_PASS}"
DEST="${DATA_DEST:-/Container/cinespot/data}"

# sem -k: a password da NAS vai nestes pedidos
CURL="curl -s --max-time 1800"
urlenc() { printf '%s' "$1" | sed 's|/|%2F|g'; }

echo "-> entrar em $NAS_HOST"
BASE=""; SID=""
# só HTTPS: em HTTP a password da NAS seguia legível pela rede
for porta in ${NAS_PORT:-443 2030}; do
  tentativa="https://$NAS_HOST:$porta"
  sid=$($CURL --max-time 20 -X POST "$tentativa/cgi-bin/authLogin.cgi" \
          -d "user=$NAS_USER" -d "pwd=$(printf '%s' "$NAS_PASS" | base64)" 2>/dev/null \
        | sed -n 's/.*<authSid><!\[CDATA\[\([^]]*\)\]\].*/\1/p') || true
  if [ -n "$sid" ]; then BASE="$tentativa"; SID="$sid"; echo "   sessão aberta em $tentativa"; break; fi
done
[ -n "$SID" ] || { echo "login falhou"; exit 1; }

API="$BASE/cgi-bin/filemanager/utilRequest.cgi"

# Confirmar que a pasta existe antes de escrever: se o caminho estiver errado, a
# API cria-o em silêncio e o ficheiro vai parar a um sítio que o contentor não lê.
echo "-> confirmar $DEST"
$CURL -G "$API" --data-urlencode "func=get_list" --data-urlencode "sid=$SID" \
  --data-urlencode "path=$DEST" --data-urlencode "limit=1" | grep -q '"total"' \
  || { echo "   $DEST não existe ou não está acessível"; exit 1; }
echo "   existe"

mb=$(( $(wc -c <"$FICHEIRO") / 1048576 ))
echo "-> $(basename "$FICHEIRO") (${mb} MB)"
$CURL -X POST "$API?func=upload&type=standard&sid=$SID&dest_path=$(urlenc "$DEST")&overwrite=1&progress=x" \
  -F "file=@$FICHEIRO;filename=$(basename "$FICHEIRO")" | grep -q '"status": 1' \
  || { echo "   FALHOU"; exit 1; }
echo "   enviado"

echo "-> confirmar que ficou lá"
$CURL -G "$API" --data-urlencode "func=get_list" --data-urlencode "sid=$SID" \
  --data-urlencode "path=$DEST" --data-urlencode "limit=200" \
  | python3 -c "
import json,sys
alvo='$(basename "$FICHEIRO")'
try: d=json.load(sys.stdin)
except Exception: print('   (não deu para ler a listagem)'); sys.exit()
for f in d.get('datas',[]):
    if f.get('filename')==alvo:
        print(f\"   {f['filename']}  {int(f.get('filesize',0))//1048576} MB  {f.get('epochmt','')}\")
        break
else: print('   NÃO aparece na listagem')
"
