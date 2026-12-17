#!/usr/bin/env python3
"""Gera os ícones e os ecrãs de arranque da app (PWA) a partir de um só desenho.

    python3 scripts/gen-pwa-assets.py

Escreve em frontend/public/ (icon.svg, icons/, splash/) e actualiza, dentro do
frontend/index.html, o bloco de <link rel="apple-touch-startup-image"> entre os
marcadores pwa:splash. Correr de novo sempre que o desenho mudar.

O iOS não sabe gerar o ecrã de arranque a partir do manifest como o Android: ou
lhe damos uma imagem com o tamanho exacto do ecrã do aparelho, ou mostra branco.
Daí a tabela de aparelhos — a mesma que o pwa-asset-generator mantém, já que a
Apple retirou a tabela original da documentação em Setembro de 2026.

Precisa de rsvg-convert (brew install librsvg).
"""

import re
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PUBLIC = ROOT / "frontend" / "public"
INDEX_HTML = ROOT / "frontend" / "index.html"

BG = "#09090b"          # igual ao --bg do CSS e ao background_color do manifest
ACCENT = "#a855f7"

# (portrait_w, portrait_h, scale) — uma entrada por classe de ecrã, não por modelo
APPLE_SCREENS = [
    (2064, 2752, 2),   # iPad Pro 13"
    (2048, 2732, 2),   # iPad Pro 12.9" / iPad Air 13"
    (1668, 2420, 2),   # iPad Pro 11" (5ª-6ª ger.)
    (1668, 2388, 2),   # iPad Pro 11" (1ª-4ª ger.)
    (1668, 2224, 2),   # iPad Pro 10.5" / iPad Air 10.5"
    (1640, 2360, 2),   # iPad Air 11" / iPad 11"
    (1620, 2160, 2),   # iPad 10.2"
    (1536, 2048, 2),   # iPad 9.7" / iPad mini 7.9"
    (1488, 2266, 2),   # iPad mini 8.3"
    (1320, 2868, 3),   # iPhone 17 Pro Max / 16 Pro Max
    (1260, 2736, 3),   # iPhone Air
    (1290, 2796, 3),   # iPhone 16 Plus / 15 Pro Max / 15 Plus / 14 Pro Max
    (1284, 2778, 3),   # iPhone 14 Plus / 13 Pro Max / 12 Pro Max
    (1242, 2688, 3),   # iPhone 11 Pro Max / XS Max
    (1242, 2208, 3),   # iPhone 8 Plus / 7 Plus / 6s Plus
    (1206, 2622, 3),   # iPhone 17 Pro / 17 / 16 Pro
    (1179, 2556, 3),   # iPhone 16 / 15 Pro / 15 / 14 Pro
    (1170, 2532, 3),   # iPhone 16e / 14 / 13 Pro / 13 / 12
    (1125, 2436, 3),   # iPhone 11 Pro / XS / X
    (1080, 2340, 3),   # iPhone 13 mini / 12 mini
    (828, 1792, 2),    # iPhone 11 / XR
    (750, 1334, 2),    # iPhone SE 4.7" / 8 / 7 / 6s
    (640, 1136, 2),    # iPhone SE 4" / iPod touch
]


def symbol(cx, cy, r, glow=True):
    """O símbolo da marca: um disco roxo com o play recortado."""
    k = r / 132  # o desenho original foi feito com raio 132
    parts = []
    if glow:
        parts.append(f'<circle cx="{cx}" cy="{cy}" r="{r * 1.74:.1f}" fill="url(#glow)"/>')
    parts.append(
        f'<circle cx="{cx}" cy="{cy}" r="{r * 1.136:.1f}" fill="none" '
        f'stroke="{ACCENT}" stroke-opacity="0.22" stroke-width="{6 * k:.1f}"/>'
    )
    parts.append(f'<circle cx="{cx}" cy="{cy}" r="{r:.1f}" fill="url(#spot)"/>')
    # triângulo play, nas proporções do desenho original (relativas ao raio)
    x1, y1 = cx - 33 * k, cy - 60.5 * k
    x2, y2 = cx + 76 * k, cy
    x3, y3 = cx - 33 * k, cy + 60.5 * k
    parts.append(
        f'<path d="M{x1:.1f} {y1:.1f} L{x2:.1f} {y2:.1f} L{x3:.1f} {y3:.1f} Z" '
        f'fill="#0b0912" stroke="#0b0912" stroke-width="{18 * k:.1f}" stroke-linejoin="round"/>'
    )
    return "\n  ".join(parts)


DEFS = f"""  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#1c1436"/>
      <stop offset="0.55" stop-color="#110d1d"/>
      <stop offset="1" stop-color="{BG}"/>
    </linearGradient>
    <radialGradient id="glow" cx="0.5" cy="0.5" r="0.5">
      <stop offset="0" stop-color="{ACCENT}" stop-opacity="0.38"/>
      <stop offset="0.6" stop-color="{ACCENT}" stop-opacity="0.10"/>
      <stop offset="1" stop-color="{ACCENT}" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="spot" x1="0.12" y1="0" x2="0.88" y2="1">
      <stop offset="0" stop-color="#e9d5ff"/>
      <stop offset="0.45" stop-color="{ACCENT}"/>
      <stop offset="1" stop-color="#6d28d9"/>
    </linearGradient>
  </defs>"""


def icon_svg(symbol_ratio=0.516):
    """Ícone quadrado. symbol_ratio = diâmetro do disco / lado do ícone.

    0.516 é o desenho normal; para o ícone maskable usa-se menos, porque o
    Android corta até 20% de cada lado e só garante o círculo central.
    """
    r = 512 * symbol_ratio / 2
    return f"""<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512">
{DEFS}
  <rect width="512" height="512" fill="url(#bg)"/>
  {symbol(256, 256, r)}
</svg>
"""


def splash_svg(w, h, scale):
    """Ecrã de arranque: fundo da app com o símbolo ao centro."""
    r = min(w, h) * 0.115
    # o glow por cima de um fundo chapado é o que pesa no PNG; a esta escala não
    # se nota, e sem ele o ficheiro fica em poucos KB
    return f"""<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w} {h}" width="{w}" height="{h}">
{DEFS}
  <rect width="{w}" height="{h}" fill="{BG}"/>
  {symbol(w / 2, h / 2, r, glow=False)}
</svg>
"""


def render(svg_text, out_path, w, h):
    out_path.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(
        ["rsvg-convert", "-w", str(w), "-h", str(h), "-o", str(out_path)],
        input=svg_text.encode(), check=True,
    )


def splash_links():
    """Os <link> do iOS, na forma que a Apple espera.

    Em paisagem os valores de device-width/device-height continuam a ser os do
    retrato (é assim que o WebKit os reporta); só muda a orientação e a imagem.
    """
    lines = []
    for w, h, s in APPLE_SCREENS:
        dw, dh = w // s, h // s
        for orient, (iw, ih) in (("portrait", (w, h)), ("landscape", (h, w))):
            lines.append(
                f'    <link rel="apple-touch-startup-image" href="/splash/apple-splash-{iw}x{ih}.png"\n'
                f'          media="(device-width: {dw}px) and (device-height: {dh}px) '
                f'and (-webkit-device-pixel-ratio: {s}) and (orientation: {orient})" />'
            )
    return "\n".join(lines)


def update_index_html():
    start, end = "<!-- pwa:splash:start -->", "<!-- pwa:splash:end -->"
    html = INDEX_HTML.read_text()
    if start not in html or end not in html:
        sys.exit(f"marcadores {start} / {end} em falta no index.html")
    block = f"{start}\n{splash_links()}\n    {end}"
    html = re.sub(re.escape(start) + r".*?" + re.escape(end), block, html, flags=re.S)
    INDEX_HTML.write_text(html)


def main():
    if not shutil.which("rsvg-convert"):
        sys.exit("falta o rsvg-convert — brew install librsvg")

    (PUBLIC / "icon.svg").write_text(icon_svg())

    icons = PUBLIC / "icons"
    normal, maskable = icon_svg(), icon_svg(symbol_ratio=0.42)
    render(normal, icons / "icon-192.png", 192, 192)
    render(normal, icons / "icon-512.png", 512, 512)
    render(maskable, icons / "icon-maskable-192.png", 192, 192)
    render(maskable, icons / "icon-maskable-512.png", 512, 512)
    # o iOS ignora os ícones do manifest e usa este; 180 é o tamanho máximo que usa
    render(normal, icons / "apple-touch-icon.png", 180, 180)
    render(normal, icons / "favicon-32.png", 32, 32)
    render(normal, icons / "favicon-96.png", 96, 96)

    total = 0
    for w, h, s in APPLE_SCREENS:
        for iw, ih in ((w, h), (h, w)):
            out = PUBLIC / "splash" / f"apple-splash-{iw}x{ih}.png"
            render(splash_svg(iw, ih, s), out, iw, ih)
            total += out.stat().st_size

    update_index_html()
    print(f"7 ícones + {len(APPLE_SCREENS) * 2} ecrãs de arranque ({total // 1024} KB)")


if __name__ == "__main__":
    main()
