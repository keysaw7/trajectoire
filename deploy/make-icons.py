#!/usr/bin/env python3
"""Dessine les icônes de Trajectoire (sans dépendance) : l'orbe irisé du logo.

    python3 deploy/make-icons.py

Reprend la marque de la barre latérale (style.css, .brand-mark) : un dégradé conique
« iris » et un reflet blanc en haut à gauche. Écrit dans icons/ :
  favicon-32.png, favicon-64.png   onglet du navigateur (fond transparent)
  apple-touch-icon.png (180)       écran d'accueil iPhone/iPad (fond plein)
  icon-192.png, icon-512.png       app installée (manifeste : Android, partage)
"""
import math
import os
import struct
import zlib

# var(--iris), thème clair : conic-gradient(from 210deg, …)
IRIS = [(0x78, 0xB2, 0xFF), (0xA6, 0x94, 0xFF), (0xF2, 0x96, 0xD6), (0xFF, 0xBE, 0x87), (0x76, 0xDE, 0xCE), (0x78, 0xB2, 0xFF)]
IRIS_FROM = 210
INK = (0x12, 0x11, 0x19)  # fond sombre de l'app


def iris(t):
    """Couleur à la position t (0..1) le long du dégradé conique."""
    seg = t * (len(IRIS) - 1)
    i = min(int(seg), len(IRIS) - 2)
    f = seg - i
    a, b = IRIS[i], IRIS[i + 1]
    return tuple(a[k] + (b[k] - a[k]) * f for k in range(3))


def mix(a, b, f):
    return tuple(x * (1 - f) + y * f for x, y in zip(a, b))


MEAN = tuple(sum(c[k] for c in IRIS[:-1]) / (len(IRIS) - 1) for k in range(3))
DOT_STEP = 1 / 15  # pas de la trame de points, en fraction du diamètre


def dot_cover(u, v):
    """Pointillisme des bulles validées : trame hexagonale, taille des points modulée par deux ondes."""
    row = round(v / (DOT_STEP * 0.866))
    cy = row * DOT_STEP * 0.866
    shift = DOT_STEP / 2 if row % 2 else 0
    cx = round((u - shift) / DOT_STEP) * DOT_STEP + shift
    wave = 0.5 + 0.25 * math.sin(cx * 9 + cy * 4) + 0.25 * math.sin(cy * 11 - cx * 5 + 1.3)
    radius = DOT_STEP * (0.16 + 0.26 * wave)
    d = math.hypot(u - cx, v - cy)
    return max(0.0, min(1.0, (radius - d) / (DOT_STEP * 0.06) + 0.5)), cx, cy


def orb_color(u, v, dots=False):
    """Couleur de l'orbe au point (u, v) de son carré (0..1), reflet compris."""
    ang = math.degrees(math.atan2(u - 0.5, -(v - 0.5)))  # 0° en haut, sens horaire, comme CSS
    rgb = iris(((ang - IRIS_FROM) % 360) / 360)
    if dots:
        # le centre du dégradé conique est adouci, puis la trame de points colorés par-dessus
        rgb = mix(MEAN, rgb, min(1.0, math.hypot(u - 0.5, v - 0.5) / 0.42) ** 0.8)
        cover, cx, cy = dot_cover(u, v)
        if cover:
            dang = math.degrees(math.atan2(cx - 0.5, -(cy - 0.5)))
            dot = iris(((dang - IRIS_FROM + 120) % 360) / 360)
            rgb = mix(rgb, mix(dot, (255, 255, 255), 0.18), 0.75 * cover)
    # radial-gradient(circle at 32% 30%, rgba(255,255,255,.75), transparent 42%) — taille farthest-corner
    reach = 0.42 * math.hypot(1 - 0.32, 1 - 0.30)
    d = math.hypot(u - 0.32, v - 0.30)
    a = 0.75 * max(0.0, 1 - d / reach)
    return tuple(c * (1 - a) + 255 * a for c in rgb)


def render(size, orb_ratio=1.0, background=None, glow=False, dots=False, ss=4):
    """Image RGBA (liste de lignes d'octets), suréchantillonnée ss×ss pour des bords nets."""
    rows = []
    r_orb = orb_ratio / 2
    for y in range(size):
        row = bytearray([0])  # filtre PNG « aucun »
        for x in range(size):
            acc = [0.0, 0.0, 0.0, 0.0]
            for sy in range(ss):
                for sx in range(ss):
                    px = (x + (sx + 0.5) / ss) / size
                    py = (y + (sy + 0.5) / ss) / size
                    if background:
                        col, alpha = list(background), 1.0
                        if glow:  # halo irisé derrière l'orbe, comme autour de l'objectif
                            g = max(0.0, 1 - math.hypot(px - 0.5, py - 0.5) / 0.62)
                            col = [c * (1 - 0.28 * g) + h * 0.28 * g for c, h in zip(col, (0xA6, 0x94, 0xFF))]
                    else:
                        col, alpha = [0, 0, 0], 0.0
                    dist = math.hypot(px - 0.5, py - 0.5)
                    if dist <= r_orb:
                        u = (px - 0.5) / orb_ratio + 0.5
                        v = (py - 0.5) / orb_ratio + 0.5
                        col, alpha = list(orb_color(u, v, dots)), 1.0
                    for k in range(3):
                        acc[k] += col[k] * alpha
                    acc[3] += alpha
            n = ss * ss
            a = acc[3] / n
            if a > 0:
                row += bytes(round(acc[k] / acc[3]) for k in range(3)) + bytes([round(a * 255)])
            else:
                row += b'\x00\x00\x00\x00'
        rows.append(bytes(row))
    return rows


def write_png(path, size, rows):
    def chunk(kind, data):
        return struct.pack('>I', len(data)) + kind + data + struct.pack('>I', zlib.crc32(kind + data) & 0xFFFFFFFF)
    raw = b''.join(rows)
    png = (b'\x89PNG\r\n\x1a\n'
           + chunk(b'IHDR', struct.pack('>IIBBBBB', size, size, 8, 6, 0, 0, 0))
           + chunk(b'IDAT', zlib.compress(raw, 9))
           + chunk(b'IEND', b''))
    with open(path, 'wb') as f:
        f.write(png)


def main():
    out = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'icons')
    os.makedirs(out, exist_ok=True)
    jobs = [
        ('favicon-32.png', 32, dict(orb_ratio=0.94)),
        ('favicon-64.png', 64, dict(orb_ratio=0.94)),
        ('apple-touch-icon.png', 180, dict(orb_ratio=0.66, background=INK, glow=True, dots=True, ss=3)),
        ('icon-192.png', 192, dict(orb_ratio=0.66, background=INK, glow=True, dots=True, ss=3)),
    ('icon-512.png', 512, dict(orb_ratio=0.66, background=INK, glow=True, dots=True, ss=2)),
    ]
    for name, size, opts in jobs:
        path = os.path.join(out, name)
        write_png(path, size, render(size, **opts))
        print(f'{name}  {size}×{size}  {os.path.getsize(path)} octets')


if __name__ == '__main__':
    main()
