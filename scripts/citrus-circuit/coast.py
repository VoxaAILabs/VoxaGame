"""Offline seamless limestone and needle cutout generator. Requires Pillow and NumPy."""

from math import cos, pi, sin
from pathlib import Path
from random import Random

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

OUT = Path(__file__).resolve().parents[2] / "packages/engines/three-3d/templates/citrus-circuit/assets/high-detail"
OUT.mkdir(parents=True, exist_ok=True)
random = Random(1907)
rand = random.uniform


def bough():
    im = Image.new("RGBA", (1024, 1024))
    draw = ImageDraw.Draw(im)

    def twig(x, y, angle, size, depth):
        a = angle + rand(-0.22, 0.22)
        end = (x + size * cos(a), y + size * sin(a))
        draw.line([(x, y), end], fill=(119, 88, 53, 255), width=1 + depth * 2)
        if depth:
            for i in range(5):
                q = 0.32 + i * 0.162
                t = (1 if i % 2 else -1) * rand(0.32, 1.025) * (1.34 - q)
                twig(
                    x + q * (end[0] - x), y + q * (end[1] - y), a + t, size * rand(0.38, 0.592), depth - 1
                )
        else:
            for j in range(16):
                q = rand(0.05, 1.04)
                t = a + rand(-1, 1) * (1.2 - q * 0.65)
                length = rand(0.38, 1.28) * size
                light = rand(0.49, 1.12) * (0.66 + 0.37 * q) * (0.82 + (0.75 - y / 1024) * 0.38)
                color = tuple(int(c * light) for c in (174, 192, 79))
                sx, sy = x + q * size * cos(a), y + q * size * sin(a)
                draw.line(
                    [(sx, sy), (sx + length * cos(t), sy + length * sin(t))],
                    fill=color + (255,),
                    width=random.choice([1, 2, 2, 3]),
                )

    for j in range(9):
        twig(509, 920, -pi / 2 + (j - 4) * 0.228, rand(254, 334) * (1 - abs(j - 4) * 0.063), 3)
    im.filter(ImageFilter.GaussianBlur(.53)).save(OUT / "pinea.webp", quality=95, method=6)


def stone():
    rng = np.random.default_rng(914)
    n = 2048
    y, x = np.mgrid[:n, :n].astype("f") / n

    def layer(u, v, s, t):
        grid = rng.standard_normal((t, s), dtype="f")
        ix, iy = np.floor(u * s).astype("i"), np.floor(v * t).astype("i")
        fx, fy = u * s - ix, v * t - iy
        a, b = fx * fx * (3 - 2 * fx), fy * fy * (3 - 2 * fy)
        return (
            (1 - b) * ((1 - a) * grid[iy % t, ix % s] + a * grid[iy % t, (ix + 1) % s])
            + b * ((1 - a) * grid[(iy + 1) % t, ix % s] + a * grid[(iy + 1) % t, (ix + 1) % s])
        ).astype("f")

    def fbm(u, v, f, count):
        return sum(0.58**i * layer(u, v, f << i, f << i) for i in range(count))

    warp = fbm(x, y, 5, 8)
    coarse = fbm(x, y, 3, 7)
    u = x + 0.014 * warp + 0.028 * coarse
    v = y + 0.006 * warp + 0.017 * coarse
    flakes = fbm(u, v, 32, 6)
    beds = layer(u, v, 12, 53) + 0.42 * layer(u, v, 23, 150)
    fracture = abs(layer(u, v, 9, 5) + flakes * 0.036)
    shade = np.clip(0.5 + coarse * 0.17 + flakes * 0.042 + beds * 0.057, 0, 1)
    value = 0.83 + 0.092 * warp + 0.071 * beds + 0.095 * flakes + 0.068 * rng.standard_normal(x.shape)
    value -= 0.5 * np.exp(-fracture * 38) + 0.25 * np.exp(-fracture * 6)
    value *= 0.82 + 0.19 * np.clip(2 + beds, 0, 1)
    pixels = np.stack(
        [value * (0.93 + 0.08 * shade), value * (0.9 - 0.05 * shade), value * (0.87 - 0.18 * shade)], 2
    )
    Image.fromarray(np.clip(pixels * 255, 0, 255).astype("uint8")).save(
        OUT / "karst.webp", quality=91, method=6
    )


bough()
stone()
