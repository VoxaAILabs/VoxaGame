"""Run with Blender 5.3 -b --factory-startup -t 10 --python-exit-code 1 -P scripts/citrus-circuit/paddock.py.

Coordinates here are game metres, Y up, nose towards negative Z. Keep the mesh
names in sync with paddock.ts. Needs gltfpack 1.3.0 and cwebp on PATH for the offline map bake.
"""

import subprocess
import tempfile
from math import copysign, cos, exp, pi, sin, sqrt, tau
from pathlib import Path
from random import Random

import bpy
import numpy as np
from mathutils import Vector as V

OUT = Path(__file__).resolve().parents[2] / "packages/engines/three-3d/templates/citrus-circuit/assets"
OUT.mkdir(exist_ok=True)
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
rng = Random(7450)
rand = rng.uniform
parts = {}
materials = {}


def rgb(hexcode):
    return V(tuple((((hexcode >> shift) & 255) / 255) ** 2.2 for shift in (16, 8, 0)))


def bell(x):
    return exp(-x * x)


def signed(x, n):
    return copysign(abs(x) ** n, x)


def axis(p):
    return (p[0], -p[2], p[1])


class Surface:
    def __init__(self, name, finish, pivot=(0, 0, 0)):
        parts[name] = self
        self.name, self.finish, self.pivot = name, finish, V(pivot)
        self.xyz, self.faces, self.colors, self.uv, self.normals = [], [], [], [], []

    def add(self, point, color, uv=(0, 0)):
        self.xyz.append(axis(V(point) - self.pivot))
        self.colors.extend((*color, 1))
        self.uv.append(uv)

    def patch(self, pos, color, m, n, flip=False):
        start = len(self.xyz)
        for j in range(n + 1):
            v = j / n
            for i in range(m + 1):
                u = i / m
                p = pos(u, v)
                self.add(p, color(u, v, p) if callable(color) else rgb(color), (u, v))
                if i and j:
                    b = start + (j - 1) * (m + 1) + i - 1
                    face = (b, b + m + 1, b + m + 2, b + 1)
                    self.faces.append(face[::-1] if flip else face)

    def cushion(self, color, c, radii, tilt=0, exponent=1, m=24):
        def pos(u, v):
            a, b = u * tau, (v - 0.5) * pi
            x = signed(cos(b) * sin(a), exponent) * radii[0]
            y = signed(sin(b), exponent) * radii[1]
            return (
                c[0] + cos(tilt) * x - sin(tilt) * y,
                c[1] + cos(tilt) * y + sin(tilt) * x,
                c[2] - signed(cos(b) * cos(a), exponent) * radii[2],
            )

        self.patch(pos, color, m, m // 2)

    def rail(self, color, path, radius, n=24, m=8, guide=(0, 0, 1)):
        def pos(u, v):
            c = V(path(v))
            tangent = (V(path(v + 0.0001)) - V(path(v - 0.0001))).normalized()
            a = tangent.cross(V(guide)).normalized()
            b = tangent.cross(a)
            r = radius(v) if callable(radius) else radius
            return c + r * (a * cos(tau * u) + b * sin(tau * u))

        self.patch(pos, color, m, n, True)

    def groom(self, pos, shade, count, size, flow):
        """Swept guard hairs. Transfer the underlying skin normal for a soft continuous coat."""
        for _ in range(count):
            u, v = rand(0.001, 0.999), rand(0.045, 0.955)
            p = V(pos(u, v))
            a = (V(pos(u + 0.0003, v)) - p).normalized()
            b = (V(pos(u, v + 0.0003)) - p).normalized()
            normal = b.cross(a).normalized()
            direction, length = flow(p, u, v)
            if length < 0.01:
                continue
            direction = V(direction)
            tangent = (direction - normal * direction.dot(normal)).normalized()
            width = normal.cross(tangent).normalized()
            h = size * length * rand(0.53, 1.18)
            w = width * h * rand(0.019, 0.055)
            drift = (tangent + width * rand(-0.18, 0.18)) * h
            tip = normal * h * rand(0.19, 0.59)
            col = shade(u, v, p) * rand(0.58, 1.47)
            off = len(self.xyz)
            for point, strength in [
                (p - w - normal * 0.002, 0.52),
                (p + w - normal * 0.002, 0.52),
                (p + drift * 0.43 + tip * 0.72 - w * 0.66, 0.94),
                (p + drift * 0.43 + tip * 0.72 + w * 0.66, 0.94),
                (p + drift + tip, 1.14),
            ]:
                self.add(point, col * strength)
                self.normals.append(axis((normal + width * rand(-0.123, 0.123)).normalized()))
            self.faces.extend(((off, off + 1, off + 3, off + 2), (off + 2, off + 3, off + 4)))

    def emit(self):
        mesh = bpy.data.meshes.new(self.name)
        mesh.from_pydata(self.xyz, [], self.faces)
        mesh.polygons.foreach_set("use_smooth", np.ones(len(self.faces), dtype=bool))
        col = mesh.color_attributes.new("Tint", "FLOAT_COLOR", "POINT")
        col.data.foreach_set("color", np.asarray(self.colors, dtype="f"))
        if self.normals:
            mesh.normals_split_custom_set_from_vertices(self.normals)
        else:
            uv = mesh.uv_layers.new()
            ix = np.empty(len(mesh.loops), dtype="i")
            mesh.loops.foreach_get("vertex_index", ix)
            uv.data.foreach_set("uv", np.asarray(self.uv, dtype="f")[ix].ravel())
        obj = self.obj = bpy.data.objects.new(self.name, mesh)
        obj.location = axis(self.pivot)
        scene.collection.objects.link(obj)
        if self.finish not in materials:
            mat = materials[self.finish] = bpy.data.materials.new(self.finish)
            mat.diffuse_color = (1, 1, 1, 1)
        mesh.materials.append(materials[self.finish])
        if self.name.startswith(("Pelt", "Enamel", "Tail")):
            obj.modifiers.new("Limit surface", "SUBSURF").levels = 1


def driver(i):
    hero, dog, rabbit = i == 0, i == 3, i == 1
    scale = 1 if hero else 0.91
    ochre = rgb([0x99705D, 0xEEE2D5, 0xE56928, 0xE99B45][i])
    dark = rgb([0x3E2928, 0xC2A998, 0x512927, 0x974927][i])
    ivory = rgb(0xFFEBCD)
    pivot = (0, 2.005, -0.08)
    face = Surface(f"Pelt{i}", "Face" if hero else "Velvet", pivot)
    ears = Surface(f"Ears{i}", "Velvet", pivot)
    tufts = Surface(f"Whiskers{i}", "Hair", pivot)
    detail = Surface(f"Detail{i}", "Hide", pivot)
    eye = Surface(f"Iris{i}", "Lacquer", pivot)
    lights = Surface(f"Glints{i}", "Spark", pivot)

    # The muzzle grows out of a continuous cheek plane. Narrow bridge and
    # paired masseter lobes push the mask up towards the temples.
    def head(u, v):
        a, b = (u - 0.5) * tau, (v - 0.5) * pi
        y = 0.498 * sin(b)
        width = 0.585 + 0.099 * bell((y + 0.126) / 0.145) - 0.042 * y
        x = width * sin(a) * cos(b) * scale
        z = -0.53 * cos(a) * cos(b)
        front = max(0, cos(a))
        muzzle = 0.239 * bell((y + 0.211) / 0.159) * bell(x / 0.228)
        z -= front * (
            muzzle
            + 0.057 * bell((y + 0.194) / 0.145) * bell((abs(x) - 0.265) / 0.14)
            + 0.043 * bell((y - 0.165) / 0.108) * bell((abs(x) - 0.206) / 0.157)
        )
        y -= 0.039 * bell(x / 0.25) * bell((y + 0.355) / 0.115) * front
        return (x, y + pivot[1], z + pivot[2])

    def colors(u, v, p):
        x, y, z = abs(p[0]), p[1] - pivot[1], p[2] - pivot[2]
        y += 0.011 * sin(63 * x + z * 16) + 0.006 * sin(122 * x - y * 23)
        strand = 0.9 + 0.13 * sin(31 * x + 17 * z + sin(24 * y)) + 0.06 * cos(y * 71 + 5 * x)
        if hero:
            base = ochre.lerp(dark, min(0.85, 0.25 + 0.66 * bell(x / 0.073) * max(0, -z * 2)))
            if z < 0.12:
                brow = bell((y - 0.162 - 0.17 * x) / 0.099) * bell((x - 0.31) / 0.254)
                base = base.lerp(ivory, min(1, 1.87 * brow))
                mask = abs(y + 0.089 - 0.095 * x)
                if x > 0.065 and mask < 0.158 + 0.043 * bell((x - 0.32) / 0.22) - 0.09 * max(0, z + 0.28):
                    base = dark * (0.81 + 0.56 * x)
        else:
            base = ochre.lerp(dark, 0.18 + 0.14 * max(0, y))
            if z < -0.3 and bell((x - 0.196) / 0.061) * bell((y - 0.154) / 0.056) > 0.36:
                base = ivory
        if z < 0.09 and y < -0.054 - 0.174 * min(1, x * 3.8) + 0.128 * max(0, x - 0.36) + (
            0.121 if not hero else 0
        ):
            base = ivory * (0.71 + 0.24 * bell(x / 0.25))
        return base * strand * (0.58 + 0.42 * min(1, (y + 0.52) * 3.8))

    face.patch(head, colors, 112 if hero else 60, 66 if hero else 38)

    def comb(p, u, v):
        x, y = p[0], p[1] - pivot[1]
        breadth = min(1, abs(x) * 2.1)
        return (
            (x * 2, 0.23 + 1.5 * y + 0.16 * sin(x * 26 + y * 16), 0.92),
            0.24 + 1.06 * breadth**2 + 0.42 * max(0, y),
        )

    tufts.groom(head, colors, 25600 if hero else 4100, 0.077, comb)
    for s in [-1, 1]:

        def ear(u, v):
            a = tau * (u - 0.5)
            w = (0.205 if not rabbit else 0.124) * (1 - v**1.47) ** 0.48
            x = s * (0.365 + v * (0.148 if not rabbit else 0.189)) + sin(a) * w
            y = 2.261 + (0.431 if not rabbit else 0.686) * v - 0.024 * sin(a) ** 2
            z = (
                -0.105
                + 0.128 * v
                - 0.127 * cos(a) * (1 - v**2) ** 0.64
                + 0.108 * max(0, cos(a)) ** 2 * sin(v * pi) ** 0.57
            )
            return x, y, z

        def lining(u, v, p):
            if (
                abs(u - 0.5) < 0.157
                and 0.11 < v < 0.886
                and abs(u - 0.5) < 0.16 * sin((v - 0.11) * 4.04) ** 0.38
            ):
                return rgb(0x694139 if hero else 0xAD6653) * (0.55 + v * 0.61)
            return ivory if (hero and abs(u - 0.5) < 0.31) else ochre * 0.72

        ears.patch(ear, lining, 44, 25)
        tufts.groom(ear, lining, 1700 if hero else 440, 0.063, lambda p, u, v: ((s * 0.29, 1, 0.38), 1))
        cx = s * (0.214 if hero else 0.193)

        # One corneal surface. The graduated iris is embedded in the eye,
        # eliminating intersections between the pupil, iris and sclera.
        def cornea(u, v, p):
            dx = (p[0] - cx + s * 0.01) / 0.089
            dy = (p[1] - 2.017) / 0.089
            r = sqrt(dx * dx + dy * dy)
            if r > 0.97:
                return rgb(0x2A1914)
            if r < 0.708:
                return rgb(0x100B0E)
            return rgb(0xC77634) * (0.41 + 0.28 * cos(42 * r) + 0.34 * max(0, -dy) + rand(0, 0.18))

        eye.cushion(cornea, (cx, 2.013, -0.596), (0.109, 0.101, 0.091), 0, 1, 52)
        lights.cushion(0xFFF8EB, (cx + 0.009, 2.048, -0.683), (0.014, 0.016, 0.008), m=12)
        lights.cushion(0xACCBEA, (cx - 0.034, 1.979, -0.677), (0.006, 0.006, 0.005), m=10)
        if hero:
            for row in range(3):
                detail.rail(
                    0xD7B599,
                    lambda v: (
                        s * (0.19 + 0.394 * v),
                        1.789 - row * 0.037 + 0.044 * sin(v * 2) - 0.12 * v * v * row / 2,
                        -0.687 + 0.07 * row - 0.134 * v,
                    ),
                    lambda v: 0.0021 * (1 - v),
                    12,
                    5,
                    guide=(0, 1, 0),
                )
    detail.cushion(0x211514, (0, 1.814, -0.804), (0.096, 0.064, 0.063), 0, 0.82, 32)
    for s in [-1, 1]:
        eye.cushion(0x080608, (s * 0.05, 1.798, -0.856), (0.022, 0.016, 0.009), s * 0.46, m=14)

    def smile(v):
        t = 2 * v - 1
        return (0.24 * t, 1.679 + 0.065 * t * t - 0.023 * t + 0.008 * sin(6 * t), -0.72 + 0.196 * t * t)

    detail.rail(0x321915, smile, lambda v: 0.0086 * sin(max(0, min(1, v)) * pi) ** 0.36, 34)
    if dog:
        detail.cushion(0x381416, (0, 1.69, -0.724), (0.138, 0.08, 0.032))
        detail.cushion(0xF17779, (0, 1.658, -0.742), (0.08, 0.04, 0.028))
    if hero:
        goggles(pivot, detail)
    outfit(i, ochre, dark, ivory)


def goggles(pivot, hide):
    silver = Surface("Beading", "Nickel", pivot)
    glass = Surface("Visors", "Glass", pivot)
    hide.rail(
        0x492922,
        lambda v: (0.62 * sin(tau * v), 2.084 + 0.07 * cos(tau * v), 0.468 * cos(tau * v) - 0.066),
        0.069,
        72,
        12,
        (0, 1, 0),
    )
    for h in (-1, 1):
        silver.rail(0xBB8752, lambda v: (0.11 * h, 2.091 + 0.125 * v, 0.482), 0.013, 4)
        silver.rail(0xBF9458, lambda v: (0.22 * v - 0.11, 2.154 + 0.062 * h, 0.482), 0.013, 8)
        for j in range(11):
            hide.rail(
                0xD9AB7B,
                lambda v: (
                    h * (0.156 + 0.031 * j + 0.02 * v),
                    2.19,
                    0.45 - 0.76 * (0.156 + 0.031 * j + 0.02 * v) ** 2,
                ),
                0.003,
                2,
                4,
            )

        def frame(v, r=1, d=0):
            a = tau * v
            x = 0.242 + 0.208 * signed(cos(a), 0.811) * r
            y = 0.04 + 0.153 * signed(sin(a), 0.852) * r + 0.16 * (x - 0.24) + 0.02 * cos(2 * a)
            return (h * x, 2.006 + y, -0.727 + 0.697 * x * x + d)

        hide.rail(0x462D25, lambda v: frame(v, 1.064, 0.034), 0.054, 56, 12)
        silver.rail(0xADC1CD, lambda v: frame(v, 1.03, -0.019), 0.018, 64, 12)
        silver.rail(0xFCE3B2, lambda v: frame(v, 0.93, -0.02), 0.007, 64, 6)
        silver.cushion(0x957D64, (h * 0.484, 2.112, -0.528), (0.052, 0.067, 0.038), m=16, exponent=0.32)
        silver.cushion(0xEBE7DC, (h * 0.494, 2.134, -0.56), (0.013, 0.013, 0.011), m=10)
        glass.patch(lambda u, v: frame(u, v, -0.022 - 0.054 * (1 - v * v)), 0x7EB7EC, 56, 12, h < 0)
    silver.rail(0x927B6D, lambda v: (0.122 * v - 0.061, 2.074, -0.733), 0.031, 8)
    silver.rail(0xB6A694, lambda v: (0.128 * v - 0.064, 2.007, -0.729), 0.014, 8)


def outfit(i, ochre, dark, ivory):
    hero = i == 0
    coat = Surface(f"Coat{i}", "Velvet")
    tufts = Surface(f"Guard{i}", "Hair")
    suede = Surface(f"Mittens{i}", "Hide")
    silk = Surface(f"Silk{i}", "Silk")
    rim = Surface(f"Helm{i}", "Hide", (0, 1.133, -0.499))
    spokes = Surface(f"Hub{i}", "Nickel", rim.pivot)
    scarf = [0xC42A29, 0xF4B028, 0x365296, 0x257648][i]

    def torso(u, v):
        a, b = tau * u, (v - 0.5) * pi
        return (
            0.469 * cos(b) * sin(a),
            1.081 + 0.573 * sin(b),
            0.079 - 0.403 * cos(b) * cos(a) - 0.12 * v,
        )

    def flank(u, v, p):
        return ochre.lerp(ivory, bell(p[0] / 0.35) * max(0, cos(u * tau)) ** 4) * (0.62 + 0.4 * v)

    coat.patch(torso, flank, 46, 24)
    tufts.groom(torso, flank, 3500 if hero else 680, 0.083, lambda p, u, v: ((p[0], -1, 0.55), 1))
    for s in [-1, 1]:
        # Padded seat back and rolled piping around the driver.
        suede.cushion(0x302329, (s * 0.37, 0.774, 0.504), (0.148, 0.414, 0.159), -0.1 * s, 0.67)
        suede.rail(
            0x684034,
            lambda v: (s * (0.438 - 0.09 * v), 0.781 + 0.394 * v, 0.43 + 0.102 * v * v),
            0.016,
            18,
        )

        def haunch(u, v):
            a, b = tau * u, pi * (v - 0.5)
            return (
                s * (0.39 + 0.064 * v) + 0.147 * cos(b) * sin(a),
                0.696 + 0.295 * sin(b),
                0.117 - 0.389 * cos(b) * cos(a) - 0.131 * v,
            )

        def thigh(u, v, p):
            return ochre * (0.23 + v * 0.59)

        coat.patch(haunch, thigh, 32, 24)
        tufts.groom(
            haunch, thigh, 2300 if hero else 430, 0.065, lambda p, u, v: ((0.4 * s, -0.76, -0.67), 1)
        )

        def arm(u, v):
            a = u * tau
            r = 0.16 * sin(v * pi) ** 0.36
            return (
                s * (0.283 + 0.216 * sin(v * pi)) + r * sin(a),
                1.325 - 0.134 * v - r * cos(a) + 0.027 * sin(tau * v),
                0.126 - 0.612 * v + 0.09 * sin(tau * v),
            )

        coat.patch(arm, lambda u, v, p: ochre * (0.86 - 0.55 * v**3), 32, 26)
        tufts.groom(
            arm,
            lambda u, v, p: ochre * (0.84 - 0.58 * v**3),
            2700 if hero else 420,
            0.079,
            lambda p, u, v: ((s, -0.56, 0.33), 1),
        )
        tint = 0x624135 if hero else 0xE4C9A4
        suede.cushion(tint, (s * 0.318, 1.205, -0.444), (0.113, 0.118, 0.122), s * 0.31)
        for k in range(3):
            suede.cushion(
                tint,
                (s * (0.316 - 0.018 * k), 1.173 + k * 0.052, -0.539),
                (0.09, 0.038, 0.055),
                s * 0.44,
                m=16,
            )
        suede.cushion(tint, (s * 0.242, 1.23, -0.499), (0.056, 0.078, 0.047), s * 0.49, m=16)
        spokes.rail(0x9A8779, lambda v: (s * v * 0.299, 1.133 + 0.048 * v, -0.513), 0.031, 5)
    rim.rail(
        0x21191B,
        lambda v: (0.334 * cos(tau * v), 1.133 + 0.268 * sin(tau * v), -0.499 + 0.044 * sin(tau * v)),
        0.041,
        54,
        12,
    )
    spokes.cushion(0xB1A195, (0, 1.133, -0.503), (0.094, 0.09, 0.052))
    rim.cushion(0x21181A, (0, 1.133, -0.54), (0.079, 0.073, 0.047))
    for j in range(4):

        def folds(u, v):
            a, b = u * tau, v * tau
            r = 0.403 + 0.039 * sin(b) + 0.021 * sin(4 * a + b) + 0.012 * cos(7 * a - 2 * b + j)
            return (
                sin(a) * r,
                1.422
                + 0.042 * j
                + 0.058 * cos(b)
                - 0.132 * max(0, cos(a)) ** 4
                + 0.047 * sin(2 * a + j * 0.54),
                -0.011 - r * cos(a),
            )

        silk.patch(folds, lambda u, v, p: rgb(scarf) * (0.64 + 0.24 * sin(tau * v) + 0.056 * j), 64, 12)

    tail = Surface(f"Tail{i}", "Velvet", (-0.29, 0.862, 0.54))
    fringe = Surface(f"Brush{i}", "Hair", tail.pivot)

    def plume(u, v):
        a = u * tau
        width = (0.249 if hero else 0.182) * sin(pi * v) ** 0.49
        if i == 1:
            return (-0.14 + width * sin(a), 0.961 + v * 0.42, 0.69 - width * cos(a))
        return (
            -0.27 - (0.482 if hero else 0.396) * v + width * sin(a),
            0.887 + (0.869 if hero else 0.536) * v - 0.078 * sin(v * tau) + width * cos(a) * 0.51,
            0.474 + 0.654 * v - width * cos(a) + 0.083 * sin(v * pi),
        )

    def rings(u, v, p):
        t = v + 0.018 * sin(7 * tau * u + 5 * v)
        if hero:
            return (dark * 0.56 if cos(t * 7.6 * pi) > 0.056 else ochre.lerp(ivory, 0.32)) * (
                0.37 + 0.54 * v
            )
        return ivory if t > 0.61 or i == 1 else ochre

    tail.patch(plume, rings, 44, 51)
    fringe.groom(plume, rings, 8600 if hero else 1080, 0.094, lambda p, u, v: ((-0.4, 0.95, 0.47), 1))


def car():
    # One shared pressed shell with a continuous return into the grille recess.
    paint = Surface("Enamel", "Paint")
    black = Surface("Intake", "Hide")
    trim = Surface("Fasteners", "Nickel")

    def cowl(u, v):
        a = u * tau
        width = 0.343 + 0.2 * v
        top = 0.549 + 0.801 * v - 0.372 * v * v
        low = 0.153 + 0.056 * v
        return (
            width * signed(sin(a), 0.644),
            low + (top - low) * (0.5 + 0.5 * signed(cos(a), 0.644)),
            -1.549 + 1.331 * v,
        )

    def lacquer(u, v, p):
        return rgb(0xFFCCA3) * (0.32 + 0.68 * min(1, max(0, (p[1] - 0.14) * 1.85)))

    paint.patch(cowl, lacquer, 96, 56)
    for side in [-1, 1]:
        for t in (0.18, 0.32, 0.65, 0.749):
            p = cowl(side * 0.131, t)
            trim.cushion(0xB18666, p, (0.013, 0.013, 0.013), m=12)
        # Pressed shut line along the raised nose.
        black.rail(0x78412A, lambda v: cowl(side * 0.142, 0.04 + v * 0.81), 0.0028, 38, 6, (0, 1, 0))

    def lip(u, v):
        a, b = u * tau, v * pi
        return (
            (0.297 + 0.047 * cos(b)) * signed(sin(a), 0.644),
            0.351 + (0.151 + 0.048 * cos(b)) * signed(cos(a), 0.644),
            -1.548 - 0.044 * sin(b) + 0.009 * cos(b),
        )

    paint.patch(lip, lacquer, 96, 16, True)
    black.cushion(0x0E0B0D, (0, 0.347, -1.529), (0.299, 0.162, 0.028), 0, 0.52, 52)
    for j in range(-3, 4):
        for k in range(-7, 8):
            x, y = (k + 0.5 * (j % 2)) * 0.04, j * 0.035
            if (x / 0.235) ** 4 + (y / 0.124) ** 4 > 1:
                continue
            trim.rail(
                0x504440,
                lambda v: (x + 0.023 * sin(tau * v), 0.35 + y + 0.023 * cos(tau * v), -1.565),
                0.0029,
                6,
                4,
            )
    for side in [-1, 1]:
        paint.cushion(0xFFDEC6, (side * 0.286, 0.368, -1.678), (0.043, 0.043, 0.043), m=18)
        paint.rail(
            0xF6CDA9,
            lambda v: (
                side * (0.345 + 0.065 * sin(pi * v) - 0.059 * v**3),
                0.234 + 0.134 * v - 0.063 * sin(pi * v),
                -1.23 - 0.448 * v,
            ),
            0.042,
            26,
            12,
            (0, 1, 0),
        )
        trim.cushion(0x836857, (side * 0.351, 0.227, -1.277), (0.048, 0.057, 0.051), m=16)
        trim.cushion(0xE5D0B4, (side * 0.39, 0.225, -1.297), (0.024, 0.028, 0.029), m=12)

        def pod(u, v):
            a = tau * u
            arch = sin(pi * v) ** 0.14
            return (
                side * 0.749 + 0.183 * signed(sin(a), 0.33) * arch,
                0.405 + 0.094 * v + 0.163 * signed(cos(a), 0.39) * arch,
                -0.494 + 1.029 * v,
            )

        paint.patch(pod, lacquer, 44, 26)
        for j in range(4):
            trim.cushion(
                0x9F7358, (side * 0.93, 0.409 + 0.014 * j, -0.314 + 0.193 * j), (0.01, 0.014, 0.013), m=10
            )
        paint.cushion(0xF8C6A4, (side * 0.524, 0.501, 0.175), (0.059, 0.239, 0.709), m=40, exponent=0.55)
        black.cushion(0x2A2320, (side * 0.489, 0.602, 0.27), (0.071, 0.271, 0.667), m=36, exponent=0.61)
        for j in range(4):
            black.rail(
                0x231B1D,
                lambda v: (side * (0.216 + 0.09 * v), 0.792 - j * 0.035, 1.294 + 0.025 * v - j * 0.004),
                0.013,
                6,
            )
        for j in range(5):
            trim.cushion(0xBFB7A6, (side * 0.553, 0.676, 0.006 + j * 0.139), (0.018, 0.016, 0.016), m=10)
    paint.rail(
        0xFFDEC6,
        lambda v: (0.572 * v - 0.286, 0.368 + 0.024 * sin(pi * v), -1.678 - 0.022 * sin(pi * v)),
        0.042,
        24,
        14,
    )


def bake():
    """Bake occlusion in the assembled cockpit. Derive the other channels from a
    seeded, swept fibre height field in the exact same unwrap as the Cycles pass."""
    n = 2048
    scene.render.engine = "CYCLES"
    scene.cycles.samples = 8
    obj = parts["Pelt0"].obj
    for key, part in parts.items():
        part.obj.hide_render = key.endswith(("1", "2", "3")) or part.finish in ("Glass", "Hair")
    bpy.context.view_layer.objects.active = obj
    obj.select_set(True)
    skin = materials["Face"]
    skin.use_nodes = True
    tree = skin.node_tree
    node = tree.nodes.new("ShaderNodeTexImage")
    image = bpy.data.images.new("Occlusion", n, n, alpha=False, float_buffer=True)
    image.colorspace_settings.name = "Non-Color"
    node.image = image
    tree.nodes.active = node
    bpy.ops.object.bake(type="AO", margin=6)
    data = np.empty(n * n * 4, dtype="f")
    image.pixels.foreach_get(data)
    ao = data.reshape((n, n, 4))[:, :, 0].copy()
    tree.nodes.remove(node)
    for part in parts.values():
        part.obj.hide_render = False
    print("AO percentiles", np.percentile(ao, [2, 10, 50, 80, 99]))
    y, x = np.mgrid[:n, :n].astype("f") / n
    gen = np.random.default_rng(43)

    def noise(w, h, x, y):
        grid = gen.standard_normal((h, w), dtype="f")
        i, j = (x * w).astype("i"), (y * h).astype("i")
        a, b = x * w - i, y * h - j
        return (
            (1 - b) * ((1 - a) * grid[j % h, i % w] + a * grid[j % h, (i + 1) % w])
            + b * ((1 - a) * grid[(j + 1) % h, i % w] + a * grid[(j + 1) % h, (i + 1) % w])
        ).astype("f")

    u = abs(x - 0.5)
    v = y - 0.098 * np.sin((y - 0.407) * 5) * np.sin(u * 6) + 0.005 * noise(21, 34, x, y)
    v += 0.002 * noise(49, 65, x, v)
    ridge = 0.57 * noise(64, 740, u, v) + 0.27 * noise(178, 1460, u, v) + 0.21 * noise(33, 180, u, v)
    dy, dx = np.gradient(ridge)

    def save(name, r, g, b):
        data = np.stack((r, g, b, np.ones_like(r)), 2).astype("f")
        image.pixels.foreach_set(np.clip(data, 0, 1).ravel())
        with tempfile.TemporaryDirectory() as folder:
            image.filepath_raw = folder + "/source.png"
            image.file_format = "PNG"
            image.save()
            subprocess.run(
                ["cwebp", "-quiet", "-q", "94", image.filepath_raw, "-o", str(OUT / (name + ".webp"))],
                check=True,
            )

    haze = 0.857 + 0.18 * ridge
    save("roan", haze, haze, haze)
    save("nap", 0.5 - 0.29 * dx, 0.5 - 0.32 * dy, 0.974 - 0.06 * dy**2)
    save("occlusion", 0.19 + 0.81 * ao, 0.83 + ridge * 0.097, 0.81 * ao)


for index in range(4):
    driver(index)
car()
for part in parts.values():
    part.emit()
bake()
with tempfile.TemporaryDirectory() as folder:
    raw = str(Path(folder) / "paddock.glb")
    bpy.ops.export_scene.gltf(
        filepath=raw,
        export_format="GLB",
        export_apply=True,
        export_vertex_color="ACTIVE",
        export_yup=True,
        export_animations=False,
    )
    # Floating-point positions and UVs keep animation pivots in game metres.
    subprocess.run(
        [
            "gltfpack",
            "-cc",
            "-kn",
            "-km",
            "-kv",
            "-vpf",
            "-vtf",
            "-vp",
            "16",
            "-i",
            raw,
            "-o",
            str(OUT / "paddock.glb"),
        ],
        check=True,
    )
