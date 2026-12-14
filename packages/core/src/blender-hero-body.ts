/** Fixed Blender bodywork, in metres. +Y points forward and exports as -Z. */
export const HERO_BODY_PYTHON = String.raw`
    mat_lens = make_pbr_material("TailLens_Smoke", (0.33, 0.018, 0.013), roughness=0.09, alpha=0.32, coat=1.0)
    mat_black = make_pbr_material("Recess_Satin", (0.009, 0.012, 0.017), roughness=0.74)
    mats = [mat_paint, mat_glass, mat_carbon, mat_head, mat_tail, mat_alloy, mat_lens, mat_black]

    # Section loft. The outer skin follows the wheel opening, then returns inwards
    # 35 cm to the tub. No solid chassis passes through the tyres or cockpit.
    def bell(t):
        return math.exp(-t*t)

    def section(y):
        rear = bell((y + 1.36) / 0.65)
        front = bell((y - 1.38) / 0.59)
        nose = max(0, (y - 1.4) / 0.86) ** 2
        w = 0.93 + 0.124*rear + 0.099*front - 0.112*nose - 0.027*bell((y+2.08)/0.17)
        shoulder = 0.784 + 0.152*rear + 0.067*front - 0.322*nose + 0.06*bell((y+2.08)/0.23)
        deck = 0.765 + 0.092*bell((y+1.96)/0.64) - 0.30*nose
        dy = min(abs(y-1.38), abs(y+1.36))
        arch = 0.138 + 0.185*max(0,(-1.83-y)/0.25)
        if dy < 0.423:
            arch = 0.36 + math.sqrt(max(0, 0.423**2-dy**2))
        elif dy < 0.47:
            arch = max(arch, 0.138 + 0.222 * ((0.47-dy)/0.047)**2)
        return w, shoulder, deck, arch

    def strip(bm, rows, material, closed=False):
        prev = None
        for i, points in enumerate(rows):
            row = [bm.verts.new(p) for p in points]
            if prev:
                for j in range(len(row) if closed else len(row)-1):
                    k = (j + 1) % len(row)
                    f = bm.faces.new((prev[j], prev[k], row[k], row[j]))
                    f.material_index = material(i, j)
            prev = row

    def line(bm, start, end, width, mat):
        v = Vector(end) - Vector(start)
        euler = v.to_track_quat('Z','Y').to_euler()
        bm_add_box(bm, (Vector(start)+Vector(end))*0.5, (width,width,v.length+width*0.3), mat, euler)

    body = bmesh.new()
    trim = bmesh.new()
    n = 72 + subsurf_levels * 38
    ys = sorted(set([-2.08 + 4.34*i/n for i in range(n+1)] +
                    [cy + 0.423*math.cos(j*math.pi/48) for cy in (-1.36,1.38) for j in range(49)]))
    for side in (-1,1):
        panels = []
        for y in ys:
            w, belt, deck, arch = section(y)
            # Separate the inner tub, rolled arch lip and crisp upper belt crease.
            controls = [(0.635, 0.13), (0.635, arch), (w-0.044, arch), (w-0.008, arch+0.008),
                        (w,arch+0.035), (w-0.011,arch+0.051),
                        (w-0.035,arch+(belt-arch)*0.62), (w-0.008,belt-0.084),
                        (w,belt-0.042), (w-0.016,belt-0.016), (w-0.051,belt),
                        (w-0.108,belt+0.005), (w-0.19,deck+0.02), (0.72,deck)]
            row = []
            for j in range(len(controls)-1):
                a,b = controls[j],controls[j+1]
                for k in range(3):
                    t = k/3
                    row.append((side*(a[0]+(b[0]-a[0])*t),y,a[1]+(b[1]-a[1])*t))
            row.append((side*0.72,y,deck))
            panels.append(row)
        strip(body, panels, lambda i,j: 7 if j < 6 else (2 if j < 9 else 0))
        for cy in (-1.36, 1.38):
            # Beaded reveal above the tyre, converging into the sill.
            rows = []
            for k in range(57):
                a = math.pi*k/56
                y = cy + 0.427*math.cos(a)
                x = side * (section(y)[0] + 0.003)
                rows.append([(x,cy+r*math.cos(a),0.36+r*math.sin(a)) for r in (0.419,0.435)])
            strip(trim, rows, lambda i,j: 2)
        bm_add_box(trim,(side*0.932,0,0.145),(0.12,1.82,0.07),2)
        # Inset door perimeter, flush handle and side heat exchanger blades.
        for yy in (-0.71,0.79):
            x = side*(section(yy)[0]+0.002)
            line(trim,(x,yy,0.21),(x,yy,0.758),0.012,7)
        bm_add_box(trim,(side*0.927,-0.5,0.702),(0.034,0.19,0.025),5)
        for k in range(4):
            bm_add_box(trim,(side*0.943,-0.803,0.33+k*0.068),(0.08,0.165,0.033),2,(0.11,0,0))
        bm_add_box(trim,(side*0.645,2.178,0.534),(0.39,0.078,0.057),3,(0,side*0.1,side*-0.16))
    for start,end in [(-2.08,-1.22),(1.06,2.26)]:
        strip(body, [[(0.72*x/16,y,section(y)[2]+0.018*(1-(x/16)**2)) for x in range(-16,17)]
                     for y in [start]+[v for v in ys if start < v < end]+[end]], lambda i,j: 0)
    bm_add_box(trim,(0,0,0.137),(1.29,4.15,0.045),2)
    bm_add_box(trim,(0,2.22,0.298),(1.62,0.08,0.36),7)
    bm_add_box(trim,(0,2.24,0.13),(1.76,0.28,0.045),2)
    create_mesh_object("Chassis_Body",body,material=mats)

    # A separate bowed laminated canopy, painted roof, windscreen surround and B pillars.
    glass = bmesh.new()
    panes = []
    for i in range(73):
        y = -1.26+2.36*i/72
        z = 0.79+0.473*min(1,max(0,min((y+1.26)/0.81,(1.10-y)/0.85))) - 0.025*(y+0.09)**2
        z = max(section(y)[2]+0.028,z)
        edge = 0.88 - (z-0.78)*0.455
        row = [(-0.888,y,section(y)[2]-0.02),(-edge-0.026,y,z-0.05)]
        for k in range(-16,17):
            row.append((edge*k/16,y,z+0.049*(1-(k/16)**2)))
        row.extend([(edge+0.026,y,z-0.05),(0.888,y,section(y)[2]-0.02)])
        panes.append(row)
    strip(glass, panes, lambda i,j: 0 if i in (1,2,24,25,45,46,71,72) or j in (1,34) or (25<i<46 and 2<=j<=33) else 1)
    canopy = create_mesh_object("Canopy_Laminated",glass,material=mats)
    canopy.modifiers.new("Lamination","SOLIDIFY").thickness=0.009

    # Tail stack. The recessed backing sits behind two offset, open grille layers.
    rear = bmesh.new()
    light = bmesh.new()
    # The rear clamshell wraps around both corners and closes the backlight seal.
    bm_add_box(rear,(0,-1.263,0.833),(1.744,0.057,0.066),2)
    bm_add_box(rear,(0,-2.074,0.577),(1.761,0.042,0.548),7)
    # The trailing edge kicks up towards each shoulder. Short swept
    # sections meet the wheel valance without blocking the tyre contact patch.
    for z,span,thick,sweep in [(0.843,0.944,0.078,0.029),(0.602,0.903,0.046,0.024),(0.311,0.814,0.049,0.056)]:
        bands = []
        for j in range(-16,17):
            t = j / 16
            x = span*t
            y = -2.255 + 0.054*t**4
            level = z + sweep*t**2
            bands.append([(x,y+0.012,level-thick/2),(x,y,level),(x,y+0.022,level+thick/2),
                          (x,-2.034,level+thick/2-0.021),(x,-2.034,level-thick/2)])
        strip(rear,bands,lambda i,j: 2 if z < 0.4 and j < 2 else 0,True)
    for side in (-1,1):
        rows = []
        for z,x,y,w in [(0.265,0.739,-2.158,0.054),(0.378,0.84,-2.229,0.073),
                        (0.575,0.933,-2.236,0.121),(0.668,0.959,-2.23,0.117),
                        (0.827,0.954,-2.207,0.113),(0.888,0.928,-2.159,0.1)]:
            rows.append([(side*(x-w),y,z),(side*(x-0.039),y,z),(side*x,y+0.055,z),
                         (side*(x+0.006),-2.045,z),(side*(x-w),-2.038,z)])
        strip(rear,rows,lambda i,j: 0,True)
        line(rear,(side*0.795,-2.243,0.378),(side*0.865,-2.246,0.562),0.025,2)
        bm_add_box(rear,(side*0.556,-2.151,0.712),(0.638,0.126,0.176),7)
        for k in range(3):
            x=side*(0.345+0.19*k)
            bm_add_box(light,(x,-2.237,0.715+k*0.009),(0.154,0.043,0.043),4,(0,-side*0.135,0))
            line(light,(x+side*0.066,-2.237,0.722+k*0.009),(x+side*0.026,-2.237,0.662),0.022,4)
        bm_add_box(light,(side*0.551,-2.268,0.714),(0.652,0.022,0.16),6)
        bm_add_box(rear,(side*0.46,-2.01,0.982),(0.055,0.16,0.302),2,(0.27,0,0))
        bm_add_box(rear,(side*0.924,-2.10,1.11),(0.028,0.307,0.126),0,(0.12,side*0.18,0))
        bm_add_revolved_profile(rear,[(0.088,-0.13),(0.094,0.11),(0.071,0.11),(0.068,-0.13)],
                                32,"Y",(side*0.699,-2.192,0.225),5)
        for k in range(12):
            x = side*(0.252+0.047*k)
            line(rear,(x,-2.172,0.337),(x+side*0.052,-2.172,0.58),0.014,2)
            line(rear,(x,-2.138,0.58),(x+side*0.052,-2.138,0.337),0.012,5)
        for z in (0.393,0.464,0.535):
            bm_add_box(rear,(side*0.543,-2.185,z),(0.607,0.028,0.009),2)
    strip(rear, [[(0.93*t, y+0.075*t*t, z+0.034*t*t) for y,z in
                 [(-2.245,1.127),(-2.141,1.13),(-1.958,1.09),(-2.123,1.085),(-2.245,1.113)]]
                 for t in [j/16 for j in range(-16,17)]],lambda i,j: 2,True)
    bm_add_box(rear,(0,-2.165,0.461),(0.503,0.129,0.218),2)
    bm_add_box(rear,(0,-2.237,0.466),(0.421,0.022,0.131),5)
    for k in range(-3,4):
        if abs(k)<=1:
            bm_add_box(rear,(0.15*k,-2.247,0.467),(0.014,0.01,0.062),7,(0,0.28,0))
        bm_add_box(rear,(k*0.17,-2.076,0.186),(0.025,0.53,0.148),2,(-0.23,0,0))
    bm_add_box(rear,(0,-2.074,0.195),(1.715,0.428,0.048),2,(-0.25,0,0))
    create_mesh_object("Aero_Panel_Seams",trim,material=mats,smooth=False)
    create_mesh_object("Rear_Diffuser_Grille",rear,material=mats,smooth=False)
    lenses = create_mesh_object("Tail_Lenses",light,material=mats,smooth=False)
    bevel = lenses.modifiers.new("MachinedEdges","BEVEL")
    bevel.width = 0.006
    bevel.segments = 1
    bevel.limit_method = "ANGLE"
`;
