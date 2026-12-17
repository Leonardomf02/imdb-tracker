#!/usr/bin/env bash
# Constrói a imagem do Cinespot para a NAS QNAP, verifica que nenhuma biblioteca
# usada pela app fica mal alinhada (a NAS usa páginas de 32K) e exporta no formato
# clássico que a Container Station consegue importar.
set -euo pipefail

cd "$(dirname "$0")"
# etiqueta com versão: reutilizar ":latest" faz a Container Station ficar com a
# imagem antiga em cache e o contentor arranca com a versão errada
IMG=${IMG:-cinespot:v1}
SAIDA=${1:-/tmp/cinespot-nas.tar}
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

echo "-> build armv7"
docker buildx build --platform linux/arm/v7 -f Dockerfile.nas -t "$IMG" --load .

echo "-> verificar alinhamento das bibliotecas (tem de ser >= 32K)"
cid=$(docker create --platform linux/arm/v7 "$IMG")
docker export "$cid" -o "$TMP/rootfs.tar"
docker rm "$cid" >/dev/null

python3 - "$TMP/rootfs.tar" <<'PY'
import struct, sys, tarfile
LIMITE = 0x8000
# bibliotecas que a app carrega mesmo (as outras não são executadas)
CRITICAS = ("libz.so", "libbz2.so", "libc.so", "libssl.so", "libcrypto.so",
            "liblzma.so", "libzstd.so", "libpython", "libuuid.so", "cpython-312")

def alinhamento(d):
    if len(d) < 52 or d[:4] != b"\x7fELF" or d[4] != 1:
        return None
    phoff = struct.unpack_from("<I", d, 28)[0]
    ent = struct.unpack_from("<H", d, 42)[0]
    num = struct.unpack_from("<H", d, 44)[0]
    m = 0
    for i in range(num):
        b = phoff + i * ent
        if b + 32 > len(d):
            break
        if struct.unpack_from("<I", d, b)[0] == 1:
            m = max(m, struct.unpack_from("<I", d, b + 28)[0])
    return m

maus = []
with tarfile.open(sys.argv[1]) as t:
    for m in t:
        if not m.isfile() or not any(c in m.name for c in CRITICAS):
            continue
        f = t.extractfile(m)
        if not f:
            continue
        a = alinhamento(f.read(65536))
        if a is not None and a < LIMITE:
            maus.append((m.name, a))

if maus:
    print("   FALHA - estas ainda estão abaixo de 32K:")
    for n, a in maus:
        print(f"     {a//1024}K  {n}")
    sys.exit(1)
print("   OK - todas as bibliotecas usadas pela app estão >= 32K")
PY

echo "-> exportar e converter para o formato clássico (Container Station)"
# "docker save" em vez do exporter do buildx: o driver "docker" (OrbStack/Docker
# Desktop sem containerd) recusa "--output type=docker", e a imagem já foi carregada
# pelo build acima
docker save "$IMG" -o "$TMP/oci.tar"
python3 scripts/para-formato-classico.py "$TMP/oci.tar" "$SAIDA" "$TMP/conv"

echo "-> validar que o ficheiro carrega"
docker image rm -f "$IMG" >/dev/null 2>&1 || true
docker load -i "$SAIDA" | tail -1

echo
echo "pronto: $SAIDA"
