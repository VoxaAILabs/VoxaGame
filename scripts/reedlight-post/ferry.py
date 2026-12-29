"""Rebuild the Reedlight crew in Blender 5.3. Y points up and the nose faces -Z.

The surface and fibre tools are adapted from the Citrus Circuit art build.
The shaft bore runs along X through the origin of Mitt.
"""
import hashlib
import json
import subprocess
import tempfile
from math import copysign, cos, exp, pi, sin, sqrt, tau
from pathlib import Path
from random import Random

import bpy
import numpy as np
from mathutils import Vector as V

OUT = Path(__file__).resolve().parents[2] / "packages/engines/three-3d/templates/reedlight-post/assets/models"
OUT.mkdir(exist_ok=True)
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
rng = Random(5481)
rand = rng.uniform
parts = {}
materials = {}


def rgb(hexcode):
    return V(tuple((((hexcode >> shift) & 255) / 255) ** 2.2 for shift in (16, 8, 0)))


def bell(x):
    return exp(-x * x)


def signed(x, n):
    return copysign(abs(x) ** n, x)


def smooth(lo, hi, value):
    t = max(0, min(1, (value - lo) / (hi - lo)))
    return t * t * (3 - 2 * t)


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

    def groom(self, pos, shade, count, size, flow, span=(0.045, 0.955)):
        """Swept guard hairs. Transfer the underlying skin normal for a soft continuous coat."""
        for _ in range(count):
            u, v = rand(0.001, 0.999), rand(*span)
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


def sculpt():
    pivot = (0, .635, -.045)
    face = Surface("Pelt", "Face", pivot)
    velvet = Surface("Guard", "Hair", pivot)
    detail = Surface("Mask", "Hide", pivot)
    body = Surface("Coat", "Wool")
    pile = Surface("Pile", "Hair")
    bib = Surface("Kerchief", "Knit")
    boots = Surface("Hocks", "Hide")
    caramel, amber, walnut = rgb(0xB16B39), rgb(0xEBA060), rgb(0x6E3826)

    def head(u, v):
        a, b = (u - .5) * tau, (v - .5) * pi
        y = .304 * signed(sin(b), .86)
        cheek = bell((y + .089) / .12)
        x = (.354 + .028 * cheek - .15 * y) * signed(sin(a) * cos(b), .88)
        bridge = bell(x / .226) * bell((y + .04) / .193)
        z = -.042 - .322 * signed(cos(a) * cos(b), .86)
        z -= max(0, cos(a)) * (.115 * bridge + .052 * cheek)
        z += .015 * bell((abs(x) - .236) / .079) * bell((y - .041) / .064) * max(0, cos(a))
        return x, y + .661, z

    def face_color(u, v, p):
        x, y, z = p
        side = abs(x)
        shade = caramel.lerp(amber, .31 + .11 * cos(u * 14 + v * 16) + .15 * bell((y - .84) / .13))
        shade = shade.lerp(rgb(0xF4BA78), .75 * bell((y - .504) / .112))
        shade = shade.lerp(walnut, .89 * smooth(.293, .46, -z) * bell((y - .602) / .188))
        if z < -.14:
            shade = shade.lerp(rgb(0x5D301D), .64 * bell((side - .239) / .082) * bell((y - .708) / .068))
            shade = shade.lerp(rgb(0xFF8F60), .53 * bell((side - .288) / .066) * bell((y - .622) / .041))
        return shade * (.6 + .4 * smooth(.368, .53, y))

    face.patch(head, face_color, 104, 63)
    velvet.groom(head, face_color, 3450, .042, lambda p, u, v: (
        (p.x * .85, -.35 + .56 * smooth(.7, .895, p.y), .42),
        .24 + .68 * smooth(-.35, -.13, p.z)))

    def torso(u, v):
        a, b = (u - .5) * tau, (v - .5) * pi
        y = signed(sin(b), .74)
        r = (.342 - y * .071) * signed(cos(b), .74)
        return r * sin(a), .296 + .296 * y, .059 - r * 1.04 * cos(a)

    def coat(u, v, p):
        c = caramel.lerp(amber, .26 + .21 * cos(v * 5.3))
        c = c.lerp(rgb(0xE9AA68), .82 * smooth(.065, .262, -p[2]))
        return c * (.58 + .42 * bell((p[1] - .24) / .186))

    body.patch(torso, coat, 52, 34)
    pile.groom(torso, coat, 1560, .047, lambda p, u, v: ((p.x * .34, -.55, .33), .86))
    for side in [-1, 1]:
        for i in range(3):
            boots.cushion(0x713D2A, (side * (.146 + .052 * i), .057, -.234 + .013 * i), (.039, .046, .055), m=14)
        boots.cushion(0x945335, (side * .206, .074, -.119), (.119, .074, .149), tilt=side * .11, m=22)
        body.cushion(0xB9733B, (side * .245, .139, .029), (.134, .135, .202), tilt=-side * .18)

    # The muzzle has a wide, blunt nasal plane and two soft jowls.
    def snout(u, v):
        a, b = (u - .5) * tau, (v - .5) * pi
        x = signed(sin(a) * cos(b), .79)
        return (.219 * x, .583 + .133 * signed(sin(b), .69) + .016 * x*x,
                -.421 - .145 * signed(cos(a) * cos(b), .60) + .015 * bell(x / .145))

    def mask(u, v, p):
        f = smooth(.464, .692, p[1])
        return rgb(0xC17A4B).lerp(rgb(0x502B24), .83 * f + .12)

    detail.patch(snout, mask, 56, 28)
    velvet.groom(snout, mask, 710, .018, lambda p, u, v: ((p.x, -.075, .06), .69))
    detail.rail(0x361C19, lambda t: (0, .604 - t * .078, -.554 + .003 * t), .005, 10)
    for s in [-1, 1]:
        detail.cushion(0x321E19, (s*.099, .657, -.553), (.042, .015, .011), s * .48, .84)
        detail.rail(0x311B17, lambda t: (s * .096*t, .532 - .013 * sin(t*pi) + .004 * t,
                                       -.55 - .012 * sin(t*1.82)), lambda t: .008 * (1 - .63*t*t))
        for i in range(3):
            x = .124 + .024 * sin(i * 2.4)
            detail.cushion(0x5D3425, (s*x, .582 + i*.014, -.558 + .008 * sin(i * 2.4)), (.006, .006, .009), m=10)
            detail.rail(0xE9B780, lambda t: (s*(.143+.171*t), .572+i*.016 + .019*t*(i-1)-.027*t*t,
                                             -.545 + t*(.084 - .033*i)), lambda t: .0026*(1-.82*t), 9, 5)
        # Wet, dark eyes. Pivots sit at the corneas so blinks keep the lids attached.
        eye_pivot = (s*.236, .706, -.277)
        name = "L" if s == -1 else "R"
        eye = Surface("Eye"+name, "Glass", eye_pivot)
        light = Surface("Shine"+name, "Spark", eye_pivot)
        eye.cushion(0x3F2118, eye_pivot, (.061, .062, .055), m=36)
        eye.cushion(0x1B1010, (s*.243,.713,-.289), (.055,.054,.053), m=32)
        light.cushion(0xFFFDF4, (s*.257-.012, .738, -.331 - s*.004), (.015,.015,.011), m=18)
        light.cushion(0xFFDAA8, (s*.276, .697, -.328), (.006,.006,.007), m=12)
        detail.rail(0x814528, lambda t: (s*(.198+.078*t), .79+.013*sin(t*pi)-.018*t,
                                          -.306+.055*t), lambda t: .003+.011*sin(t*pi), 16)
        ear = Surface("Ear"+name, "Wool", (s*.284,.844,.052))
        def shell(u,v):
            a = tau*u
            r = sin(pi*v)**.81
            depth = -.049*cos(pi*v) + .067*bell(v/.23)
            return s*.304 + .078*sin(a)*r + s*.41*depth, .875+.099*cos(a)*r + .023*sin(a)*s, .028+depth
        ear.patch(shell, lambda u,v,p: rgb(0x5F2B20).lerp(rgb(0xDD9356), smooth(.20,.35,v)), 36, 20, True)
    def scarf(u,v):
        a,b = u*tau, v*tau
        r = .334 + .036*cos(b) + .014*sin(a*3)
        return r*sin(a), .365 + .056*sin(b)+.028*cos(a+2), .044 - r*cos(a)
    bib.patch(scarf, 0xFFFFFF, 60, 16, True)
    for j in range(48):
        bib.rail(0xB1A58B,lambda t: scarf((j+t*.59)/48,.096),.0023,4,5,(0,1,0))
    bib.cushion(0xFFEFDA, (.323,.331,-.086), (.071,.068,.069))
    for i in [0,1]:
        bib.rail(0xFFF3DD, lambda t: (.336+t*(.059+i*.035), .342-t*(.176-i*.065), -.08+.165*t-.096*i*t),
                 lambda t: .019+.022*sin(t*pi), 16)

    # Fitted peaked cap with rolled piping, a gilt envelope badge and a curved bill.
    hat = Surface("Crown", "Twill", pivot)
    braid = Surface("Badge", "Brass", pivot)
    def crown(u,v):
        a = u*tau
        r = (.296+.059*sin(v*pi))*(1-v**6)**.48
        return r*sin(a), .85+v*.193-.069*sin(a)*r+.026*cos(a)*v, -.028-r*cos(a)-.047*v
    hat.patch(crown, lambda u,v,p: rgb(0x153742).lerp(rgb(0x197470),smooth(.21,.29,v)),56,28)
    hat.cushion(0x133539,(0,.865,-.273),(.291,.036,.168),exponent=.86,m=46)
    braid.cushion(0xEDAD50,(0,1.056,-.079),(.035,.015,.035))
    for v in [.065,.234]:
        braid.rail(0xEBB35F,lambda u:crown(u,v),.007,56,8,(0,1,0))
    braid.cushion(0xF2B855,(0,.948,-.407),(.076,.05,.019),exponent=.54)
    for s in [-1,1]:
        hat.rail(0x653620,lambda t:(s*.069*t,.939+.035*t,-.426+.004*t*t),.005,10)
        braid.cushion(0xE6A949,(s*.316,.89,-.092),(.021,.019,.021))

    # Passengers cradle a folded letter with a pressed wax seal.
    mail = Surface("Dispatch","Hide")
    mail.cushion(0xFFF1C7,(0,.214,-.307),(.221,.126,.027),exponent=.25)
    mail.cushion(0xC53728,(0,.197,-.341),(.039,.039,.014))
    for s in [-1,1]:
        mail.rail(0xC2834E,lambda t:(s*.213*t,.201+.126*t,-.335),.005,10)
        mail.cushion(0xAD6133,(s*.252,.222,-.21),(.092,.091,.158),s*.31)
        for j in range(3):
            mail.cushion(0x783E29,(s*(.186+.009*j),.185+.032*j,-.338),(.066,.024,.039),s*.27,m=16)

    # A palm heel and three curled fingers around the varnished grip.
    paw = Surface("Mitt","Hide")
    paw.cushion(0x965331,(0,.037,-.046),(.102,.062,.052),exponent=.84)
    for i in [-1,0,1]:
        def knuckle(t):
            a = -.69 + 3.86*t
            return i*.053, .058*cos(a), .058*sin(a)
        paw.rail(0x82452B,knuckle,.029,24,12,(1,0,0))
        paw.cushion(0x81412C,knuckle(1),(.029,.029,.029),m=16)
    paw.cushion(0x713725,(0,-.035,-.054),(.069,.038,.032))

def bake():
    """Bake occlusion in the assembled crew. Derive the other channels from a
    seeded, swept fibre height field in the exact same unwrap as the Cycles pass."""
    n = 640
    scene.render.engine = "CYCLES"
    scene.cycles.samples = 48
    obj = parts["Pelt"].obj
    # The captain folds the ears down at runtime. A fixed ear shadow would
    # leave two dark marks at the bare-headed passengers' ear positions.
    for key, part in parts.items():
        part.obj.hide_render = key in ("Mitt", "Dispatch", "Crown", "Badge", "EarL", "EarR") or part.finish == "Hair"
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
    ridge = 0.57 * noise(64, 372, u, v) + 0.27 * noise(178, 661, u, v) + 0.21 * noise(33, 180, u, v)
    dy, dx = np.gradient(ridge)

    def save(name, r, g, b):
        data = np.stack((r, g, b, np.ones_like(r)), 2).astype("f")
        image.pixels.foreach_set(np.clip(data, 0, 1).ravel())
        with tempfile.TemporaryDirectory() as folder:
            image.filepath_raw = folder + "/source.png"
            image.file_format = "PNG"
            image.save()
            subprocess.run(
                ["cwebp", "-quiet", "-q", "87", image.filepath_raw, "-o", str(OUT / (name + ".webp"))],
                check=True,
            )

    haze = 0.926 + 0.123 * ridge
    save("honey", haze, haze, haze)
    save("bristle", 0.5 - 0.29 * dx, 0.5 - 0.32 * dy, 0.974 - 0.06 * dy**2)
    save("shade", 0.19 + 0.81 * ao, 0.83 + ridge * 0.097, 0.81 * ao)


sculpt()
for part in parts.values():
    part.emit()
bake()
with tempfile.TemporaryDirectory() as folder:
    raw = str(Path(folder) / "capybara.glb")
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
            str(OUT / "capybara.glb"),
        ],
        check=True,
    )

manifest = OUT.parents[1] / "src/assets.manifest.json"
assets = json.loads(manifest.read_text())
assets["slots"][0]["adoptedHash"] = hashlib.sha256((OUT / "capybara.glb").read_bytes()).hexdigest()
manifest.write_text(json.dumps(assets, indent=2, ensure_ascii=False) + "\n")
