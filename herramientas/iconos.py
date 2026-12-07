#!/usr/bin/env python3
"""Genera los iconos de la app (corchea blanca sobre fondo granate). Uso: python3 herramientas/iconos.py"""
import math
import os
from PIL import Image, ImageDraw

AQUI = os.path.dirname(os.path.abspath(__file__))
SALIDA = os.path.join(AQUI, '..', 'iconos')
VINO = (122, 31, 61, 255)
BLANCO = (255, 255, 255, 255)

# Geometría en un lienzo de 512 × 512
CABEZA = dict(cx=214, cy=352, rx=70, ry=52, giro=-22)
PALO = (258, 118, 282, 350)
BANDERA = [  # (inicio, control1, control2, fin) en curvas cúbicas, cerrada
    ((282, 118), (290, 170), (352, 188), (362, 246)),
    ((362, 246), (370, 290), (352, 322), (336, 340)),
    ((336, 340), (348, 304), (348, 270), (322, 248)),
    ((322, 248), (304, 232), (286, 226), (282, 224)),
]


def bezier(p0, p1, p2, p3, n=40):
    for i in range(n + 1):
        t = i / n
        a, b, c, d = (1 - t) ** 3, 3 * (1 - t) ** 2 * t, 3 * (1 - t) * t ** 2, t ** 3
        yield (a * p0[0] + b * p1[0] + c * p2[0] + d * p3[0], a * p0[1] + b * p1[1] + c * p2[1] + d * p3[1])


def puntos_bandera():
    pts = []
    for tramo in BANDERA:
        pts.extend(bezier(*tramo))
    return pts


def puntos_cabeza(n=120):
    c, g = CABEZA, math.radians(CABEZA['giro'])
    for i in range(n):
        t = 2 * math.pi * i / n
        x, y = c['rx'] * math.cos(t), c['ry'] * math.sin(t)
        yield (c['cx'] + x * math.cos(g) - y * math.sin(g), c['cy'] + x * math.sin(g) + y * math.cos(g))


def dibujar(tam, redondeado):
    k = 4  # sobremuestreo para suavizar bordes
    lado = 512 * k
    img = Image.new('RGBA', (lado, lado), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    if redondeado:
        d.rounded_rectangle((0, 0, lado - 1, lado - 1), radius=112 * k, fill=VINO)
    else:
        d.rectangle((0, 0, lado, lado), fill=VINO)
    esc = lambda pts: [(x * k, y * k) for x, y in pts]
    d.polygon(esc(puntos_cabeza()), fill=BLANCO)
    d.rectangle(tuple(v * k for v in PALO), fill=BLANCO)
    d.polygon(esc(puntos_bandera()), fill=BLANCO)
    return img.resize((tam, tam), Image.LANCZOS)


def svg():
    c = CABEZA
    trazo = f"M{BANDERA[0][0][0]} {BANDERA[0][0][1]}" + ''.join(
        f"C{a[0]} {a[1]} {b[0]} {b[1]} {e[0]} {e[1]}" for _, a, b, e in BANDERA) + 'Z'
    x0, y0, x1, y1 = PALO
    return (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">'
        '<rect width="512" height="512" rx="112" fill="#7a1f3d"/>'
        '<g fill="#fff">'
        f'<ellipse cx="{c["cx"]}" cy="{c["cy"]}" rx="{c["rx"]}" ry="{c["ry"]}" transform="rotate({c["giro"]} {c["cx"]} {c["cy"]})"/>'
        f'<rect x="{x0}" y="{y0}" width="{x1 - x0}" height="{y1 - y0}"/>'
        f'<path d="{trazo}"/>'
        '</g></svg>\n'
    )


if __name__ == '__main__':
    os.makedirs(SALIDA, exist_ok=True)
    dibujar(192, True).save(os.path.join(SALIDA, 'icono-192.png'), optimize=True)
    dibujar(512, True).save(os.path.join(SALIDA, 'icono-512.png'), optimize=True)
    # «maskable» y Apple: fondo a sangre (el sistema recorta la forma); la nota ya cae en la zona segura
    dibujar(512, False).save(os.path.join(SALIDA, 'icono-maskable-512.png'), optimize=True)
    dibujar(180, False).convert('RGB').save(os.path.join(SALIDA, 'apple-touch-icon.png'), optimize=True)
    with open(os.path.join(SALIDA, 'icono.svg'), 'w', encoding='utf-8') as f:
        f.write(svg())
    print('Iconos generados en', os.path.normpath(SALIDA))
