import * as THREE from "three";

/**
 * Hand-drafted 3072x3072 (8x8 grid of 384px cells with 6px bleed gutters)
 * Franco-Belgian ligne-claire & gouache architectural texture atlas.
 * 100% procedural, zero external URLs, zero CJK / legacy strings.
 */
export function createPaintAtlas(): THREE.CanvasTexture {
  const cellSize = 384;
  const pad = 6;
  const canvas = document.createElement("canvas");
  canvas.width = cellSize * 8;
  canvas.height = cellSize * 8;
  const g = canvas.getContext("2d", { alpha: true });
  if (!g) throw new Error("2D canvas context unavailable for paint atlas");

  let seed = 88421;
  const r = (): number => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed / 4294967296;
  };

  const ink = "#1a1518";
  const sepia = "#3b272c";
  const rust = "#7c3f2f";
  const gold = "#f0b443";
  const ivory = "#fff1d0";
  const vermilion = "#c93b28";
  const verdigris = "#2f8b8a";

  const fill = (col: string | CanvasGradient, x = 0, y = 0, w = 256, h = 256): void => {
    g.fillStyle = col;
    g.fillRect(x, y, w, h);
  };

  const drawPath = (d: string, strokeCol: string | null = ink, lineWidth = 2, fillCol?: string): void => {
    const p = new Path2D(d);
    if (fillCol) {
      g.fillStyle = fillCol;
      g.fill(p);
    }
    if (strokeCol && lineWidth > 0) {
      g.lineWidth = lineWidth;
      g.strokeStyle = strokeCol;
      g.stroke(p);
    }
  };

  const circle = (
    x: number,
    y: number,
    radius: number,
    fillCol: string | null,
    strokeCol: string | null = ink,
    lineWidth = 1.5,
  ): void => {
    g.beginPath();
    g.arc(x, y, radius, 0, Math.PI * 2);
    if (fillCol) {
      g.fillStyle = fillCol;
      g.fill();
    }
    if (strokeCol && lineWidth > 0) {
      g.strokeStyle = strokeCol;
      g.lineWidth = lineWidth;
      g.stroke();
    }
  };

  const rivet = (x: number, y: number, rad = 3): void => {
    circle(x, y + 1.1, rad + 1, "rgba(26,21,24,0.45)", null, 0);
    circle(x, y, rad, "#e7dac4", "rgba(42,27,36,0.55)", 1);
    circle(x - rad * 0.35, y - rad * 0.35, rad * 0.38, "#ffffff", null, 0);
  };

  const label = (
    text: string,
    x: number,
    y: number,
    size: number,
    col: string,
    font = "Georgia, serif",
    maxWidth = 240,
  ): void => {
    g.fillStyle = col;
    g.textAlign = "center";
    g.textBaseline = "alphabetic";
    g.font = `bold ${size}px ${font}`;
    g.fillText(text, x, y, maxWidth);
  };

  const patina = (strength = 1): void => {
    const count = Math.floor(strength * 420);
    for (let j = 0; j < count; j++) {
      const x = r() * 256;
      const y = r() * 256;
      fill(r() < 0.36 ? "rgba(74,40,36,0.09)" : "rgba(255,245,218,0.14)", x, y, 0.8 + r() * 2.2, 2 + r() * 10);
      if (r() < 0.065) {
        drawPath(`M${x} ${y}l-11 4.5m5 0-6 2.8m3-1-4 2.5`, "rgba(38,24,33,0.18)", 0.85);
      }
    }
  };

  const tile = (index: number, draw: () => void): void => {
    const col = index % 8;
    const row = Math.floor(index / 8);
    const ox = col * cellSize;
    const oy = row * cellSize;
    const inner = cellSize - pad * 2;
    g.save();
    g.translate(ox + pad, oy + pad);
    g.scale(inner / 256, inner / 256);
    g.beginPath();
    g.rect(0, 0, 256, 256);
    g.clip();
    g.lineJoin = "round";
    g.lineCap = "round";
    draw();
    g.restore();

    // Edge-extrude bleed gutters to eliminate any bilinear/mip border seam
    g.drawImage(canvas, ox + pad, oy, 1, cellSize, ox, oy, pad, cellSize);
    g.drawImage(canvas, ox + cellSize - pad - 1, oy, 1, cellSize, ox + cellSize - pad, oy, pad, cellSize);
    g.drawImage(canvas, ox, oy + pad, cellSize, 1, ox, oy, cellSize, pad);
    g.drawImage(canvas, ox, oy + cellSize - pad - 1, cellSize, 1, ox, oy + cellSize - pad, cellSize, pad);
  };

  // 0: Pure base white (tinted cleanly by instance color)
  tile(0, () => fill("#ffffff"));

  // 1: Warm hand-brushed limestone stucco with gouache mottling
  tile(1, () => {
    fill("#fcf8f0");
    patina(2.8);
    for (let j = 0; j < 26; j++) {
      fill("rgba(88,52,40,0.06)", r() * 256, r() * 256, 3 + r() * 14, 5 + r() * 42);
    }
  });

  // 2: Sun-baked variegated ashlar limestone courses with rich ochre/rose block shifts, rain streaks & moss flecks
  tile(2, () => {
    fill("#6c544e");
    const blocks = ["#fff4df", "#ecd4ba", "#f7e5cc", "#dfc0a4", "#e9cca9", "#f4dfc2", "#d8bda6"];
    for (let row = 0; row < 8; row++) {
      const courseH = row % 3 === 0 ? 36 : 30;
      const y = row * 32;
      for (let col = -1; col < 4; col++) {
        const x = col * 64 + (row % 2) * 32;
        const shade = blocks[Math.floor(r() * blocks.length)]!;
        fill(shade, x + 1.4, y + 1.4, 61.2, Math.min(29.4, courseH - 2.2));
        fill("rgba(255,250,236,0.72)", x + 2, y + 1.4, 59.0, 2.5);
        fill("rgba(82,48,38,0.22)", x + 1.5, y + 27.2, 60.5, 3.2);
        if (r() < 0.36) {
          drawPath(`M${x + 4} ${y + 18}l13 -3 4 -5 5 1 3 -4`, "rgba(68,38,34,0.36)", 1.05);
        }
        // Subtle weathered moss / verdigris moisture patina in select lower mortar joints
        if (r() < 0.16) {
          fill("rgba(56,102,82,0.18)", x + 6 + r() * 34, y + 24, 14 + r() * 18, 6);
        }
      }
    }
    // Broad ochre watercolor washes + vertical rain-runoff stains breaking up brick tiling
    for (let k = 0; k < 28; k++) {
      const bx = r() * 256;
      const by = r() * 256;
      const grad = g.createRadialGradient(bx, by, 2, bx, by, 18 + r() * 38);
      grad.addColorStop(0, r() < 0.55 ? "rgba(176,108,56,0.16)" : "rgba(68,46,56,0.13)");
      grad.addColorStop(1, "rgba(176,108,56,0)");
      fill(grad, bx - 52, by - 52, 104, 104);
    }
    for (let s = 0; s < 14; s++) {
      const sx = r() * 256;
      const sy = r() * 90;
      fill(r() < 0.65 ? "rgba(74,48,46,0.14)" : "rgba(56,96,76,0.12)", sx, sy, 2 + r() * 7, 36 + r() * 120);
    }
    patina(1.9);
  });

  // 3: Riveted brass/iron girder hull plates with patina streaks & inspection seams
  tile(3, () => {
    fill("#fbf7f1");
    fill("#8c7878", 0, 0, 256, 2.5);
    fill("#5e4b52", 0, 0, 2.5, 256);
    fill("rgba(56,36,40,0.28)", 2.5, 0, 3.5, 256);
    fill("rgba(56,36,40,0.28)", 0, 2.5, 256, 5);
    fill("#ffffff", 252.5, 0, 3.5, 256);
    for (const x of [10, 246]) {
      for (let y = 12; y < 256; y += 46) rivet(x, y, 2.6);
    }
    for (let x = 44; x < 230; x += 42) {
      for (const y of [10, 246]) rivet(x, y, 2.4);
    }
    for (let j = 0; j < 18; j++) {
      fill("rgba(122,68,48,0.08)", r() * 256, 4, 1.2 + r() * 7, Math.pow(r(), 2.8) * 175);
    }
    drawPath("M2 82h7l10 6v56l-12 5H0M256 214h-7l-9 -6v-26l11-4h5", "rgba(86,58,64,0.48)", 1.4);
    patina(1.8);
  });

  // 4: Scalloped fish-scale terracotta shingles with sunlit rims
  tile(4, () => {
    fill("#664e52");
    for (let row = 0; row < 7; row++) {
      for (let col = -1; col < 4; col++) {
        g.save();
        g.translate(col * 64 + (row % 2) * 32, (5 - row) * 42.67);
        const shade = ["#fff5e6", "#f3e2d3", "#e7cfc1"][Math.floor(r() * 3)]!;
        drawPath("M0 -25V8Q32 70 64 8V-25", "#5a4248", 2.2, shade);
        drawPath("M3 7Q32 62 61 7", "#fff8e4", 2);
        g.restore();
      }
    }
    patina(1.0);
  });

  // 5: Dressed harbor flagstone paving
  tile(5, () => {
    fill("#8c746c");
    for (let row = 0; row < 4; row++) {
      for (let col = -1; col < 3; col++) {
        const x = col * 85.33 + (row % 2) * 42;
        const y = row * 64;
        const shade = ["#fff4e4", "#f5e6d8", "#e8d6cc", "#efe5da"][Math.floor(r() * 4)]!;
        fill(shade, x + 1.4, y + 1.4, 82.4, 61.2);
        drawPath(`M${x + 2} ${y + 60}v-58h79`, "#fff9ee", 1.8);
        if (r() < 0.28) {
          drawPath(`M${x + 2} ${y + 49}l12 -3 3 -5 5 1 3 -4`, "rgba(82,48,46,0.38)", 0.9);
        }
      }
    }
    patina(2.2);
  });

  // 6: Weathered cedar deck planking with warm woodgrain
  tile(6, () => {
    fill("#58454c");
    for (let j = 0; j < 6; j++) {
      const x = j * 42.667;
      fill("#eedbc8", x + 1.2, 0, 40.2, 256);
      fill("#fffaf0", x + 1.2, 0, 2.2, 256);
      for (let k = 0; k < 18; k++) {
        fill("rgba(76,48,34,0.11)", x + r() * 40, r() * 256, 0.8 + r() * 1.8, 12 + r() * 110);
      }
      rivet(x + 7, 13, 2);
      rivet(x + 34, 13, 2);
    }
    patina(1.6);
  });

  // 7: Decorative diagonal brass lattice cornice frieze
  tile(7, () => {
    fill("#e0cab6");
    for (const y of [4, 38, 210, 244]) {
      fill("#4b3c44", 0, y, 256, 8);
      fill("#fffaf0", 0, y + 8, 256, 5.5);
    }
    for (let x = 0; x < 256; x += 64) {
      drawPath(`M${x} 128l32-70 32 70 -32 70Z`, "#765d4f", 4, "#fff4e2");
      rivet(x + 32, 128, 10.5);
    }
  });

  // 8..15: Eight richly drafted recessed arched fanlights, observatory lancets & shop bay windows.
  // Balanced graphic-novel lighting: ~60% deep peacock-blue/slate sky-reflective glass (8,9,11,12),
  // ~40% lively warm honey-amber mullioned windows (10,13,14) + organic split casement (15)!
  for (let j = 0; j < 8; j++) {
    tile(8 + j, () => {
      const arched = j < 4;
      const fullyLit = j === 2 || j === 5 || j === 6;
      const halfLit = j === 7;
      const draped = j === 1 || j === 3 || j === 5;
      const storefront = j >= 6;
      fill("#f7efe1");
      if (arched) {
        drawPath("M26 250V100A102 92 0 0 1 230 100V250Z", ink, 7, "#3a2933");
      } else {
        fill(ink, 7, 2, 242, 251);
        fill("#875b46", 12, 5, 232, 245);
        fill("#2e2531", 19, 13, 218, 231);
      }
      const winPath = arched ? "M42 232V102A86 78 0 0 1 214 102V232Z" : "M30 234V20H226V234Z";
      g.save();
      g.clip(new Path2D(winPath));

      const drawPaneFill = (isWarm: boolean, px = 0, pw = 256) => {
        const grad = g.createLinearGradient(0, 18, 0, 232);
        if (isWarm) {
          // Lively cozy amber-honey interior glow behind dark wrought-iron muntins
          grad.addColorStop(0, "#8c4224");
          grad.addColorStop(0.4, "#eb9432");
          grad.addColorStop(0.82, "#ffd470");
          grad.addColorStop(1, "#f2bc54");
        } else {
          // Deep luminous peacock-blue & marine slate shadow glass
          grad.addColorStop(0, "#122032");
          grad.addColorStop(0.45, "#20465a");
          grad.addColorStop(0.78, "#2b5e6e");
          grad.addColorStop(1, "#112434");
        }
        fill(grad, px, 0, pw, 256);
      };

      if (halfLit) {
        drawPaneFill(false, 0, 128);
        drawPaneFill(true, 128, 128);
      } else {
        drawPaneFill(fullyLit, 0, 256);
      }

      // Crisp diagonal graphic-novel cerulean skylight reflection slashes
      drawPath(
        "M78 0h52L20 256H0ZM212 0h18L106 256H88Z",
        null,
        0,
        fullyLit ? "rgba(255,248,224,0.16)" : "rgba(182,232,245,0.20)",
      );
      if (draped) {
        drawPath(
          "M14 24Q86 74 62 156L84 254H0V0M242 24Q170 74 194 156L172 254H256V0",
          "#241d29",
          2.2,
          j === 1 ? "#2b4d5a" : "#3a2e42",
        );
        fill("#b88948", 40, 152, 22, 4.5);
        fill("#b88948", 194, 152, 22, 4.5);
      }
      // Interior furniture / bookshelf depth silhouettes at bottom of panes
      for (let k = 0; k < 6; k++) {
        fill("rgba(28,22,34,0.62)", r() * 224, 186 + r() * 44, 14 + r() * 38, 54);
      }
      for (const x of storefront ? [64, 192] : [85, 171]) {
        fill("#251d28", x - 2.2, arched ? 100 : 0, 4.6, 252);
      }
      for (const y of storefront ? [68, 156] : [98, 160, 212]) {
        fill(ink, 0, y, 256, 5.2);
      }
      if (arched) {
        for (let ray = -3; ray <= 3; ray++) {
          drawPath(`M128 100l${ray * 39} -94`, ink, 4.2);
        }
      }
      fill(ink, 122, 0, 12, 256);
      fill("#b68456", 124, 0, 3.2, 256);
      g.restore();

      drawPath(winPath, "#181524", 5.4);
      if (arched) {
        drawPath("M18 110C18 -30 238 -30 238 110 M36 230V103A92 85 0 0 1 220 103V230", "#996044", 4);
        for (const x of [7, 221]) {
          fill("#3c2c38", x, 94, 28, 143);
          fill("#b5865a", x + 5, 107, 7, 124);
          for (const y of [95, 104, 217, 227]) fill("#e2bc7e", x - 3, y, 34, 4);
        }
        drawPath("M107 6L120 37H136L149 6Z", ink, 3, "#cfa068");
      }
      fill(ink, 1, 233, 254, 18);
      fill("#ba8154", 1, 235, 254, 8);
      patina(0.35);
    });
  }

  // 16: Alpha-cutout wrought-iron scrollwork balcony railing
  tile(16, () => {
    for (const x of [0, 128, 256]) {
      fill("#2d232b", x - 6, 0, 12, 256);
      fill("#9c7952", x - 3, 0, 3.5, 256);
      for (const y of [26, 194, 219]) circle(x, y, 9, "#be9059", ink, 4);
    }
    for (const x of [64, 192]) {
      circle(x, 130, 54, null, ink, 7.5);
      circle(x, 130, 47, null, "#ba8654", 2.2);
      drawPath(`M${x} 21v212m0-150l29 47 -29 42 -29-42Z`, ink, 6);
      circle(x, 130, 9.5, "#d27c3a", ink, 5);
    }
    for (const y of [7, 46, 206, 241]) fill(ink, 0, y, 256, 8);
  });

  // 17: Alpha-cutout cross-braced structural iron lattice truss
  tile(17, () => {
    for (let x = -8; x < 8; x++) {
      drawPath(`M${x * 32} 0l256 256m0-256-256 256`, ink, 6);
    }
    for (const y of [4, 244]) fill("#3a2d35", 0, y, 256, 8);
  });

  // 18: Grand Celestial Brasswind Roman-Numeral Clock Dial (original inscription)
  tile(18, () => {
    circle(128, 128, 127, "#8e513e", ink, 3);
    circle(128, 128, 119, gold, ink, 2);
    circle(128, 128, 114, ivory, ink, 4);
    for (let i = 0; i < 60; i++) {
      g.save();
      g.translate(128, 128);
      g.rotate((i * Math.PI) / 30);
      fill(ink, -1.2, -110, 2.4, i % 5 ? 6 : 12);
      if (i % 5 === 0) {
        const romans = ["XII", "I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X", "XI"];
        label(romans[i / 5]!, 0, -76, 20, ink);
      }
      g.restore();
    }
    circle(128, 128, 70, null, rust, 2);
    circle(128, 128, 63, null, rust, 1.2);
    // Inner 8-point compass rose star
    for (let k = 0; k < 8; k++) {
      g.save();
      g.translate(128, 128);
      g.rotate((k * Math.PI) / 4);
      drawPath("M0 -50 L6 -12 L0 0 L-6 -12 Z", ink, 1.4, k % 2 === 0 ? "#d98c2e" : "#2f8b8a");
      g.restore();
    }
    label("BRASSWIND", 128, 106, 10, rust);
    circle(128, 128, 12, gold, ink, 2.5);
    patina(0.45);
  });

  // 19: Standing-seam verdigris copper / sheet roofing
  tile(19, () => {
    fill("#f4e2cb");
    for (let x = 0; x < 256; x += 32) {
      fill("#6b4a42", x, 0, 2, 256);
      fill("#fff7e8", x + 2, 0, 3, 256);
      rivet(x + 15, 18, 2.5);
      rivet(x + 16, 236, 2.5);
    }
    patina(1.1);
  });

  // 20: Heavy cast-bronze beveled gear-spoke & machined plate with brushed metallic wear & hex bolts
  tile(20, () => {
    fill("#e8d0be");
    drawPath("M10 56L44 18H212L246 56V200L212 238H44L10 200Z", "#4c3234", 7, "#bd9382");
    drawPath("M20 62L49 28H207L236 62V194L207 228H49L20 194Z", "#78534d", 3.5, "#cba694");
    drawPath("M16 60L47 24H209L240 60", "#fff3dc", 5.5);
    // Brushed metallic oil-patina streaks for rich close-up industrial depth
    for (let k = 0; k < 28; k++) {
      fill(k % 2 === 0 ? "rgba(56,30,28,0.14)" : "rgba(255,244,218,0.18)", r() * 230, r() * 240, 14 + r() * 44, 1.5 + r() * 3);
    }
    for (const x of [48, 206]) {
      for (const y of [54, 202]) {
        rivet(x, y, 11.5);
        circle(x, y, 6.2, null, "#3a2426", 2.2);
      }
    }
    patina(2.2);
  });

  // 21: Crisp crimson-and-ivory striped canvas awning
  tile(21, () => {
    fill("#fff6de");
    for (let x = 0; x < 256; x += 128) {
      fill(vermilion, x, 0, 64, 256);
      fill("#ee6642", x + 3, 0, 5, 256);
      fill("#8c241e", x + 55, 0, 4.5, 256);
    }
    for (const y of [16, 238]) fill("rgba(26,21,24,0.38)", 0, y, 256, 3.5);
    patina(0.8);
  });

  // 22: Stitched dirigible envelope fabric gores
  tile(22, () => {
    fill("#fff8eb");
    for (let x = 0; x < 256; x += 64) {
      fill("rgba(148,116,104,0.48)", x, 0, 2.2, 256);
      fill("#ffffff", x + 2.2, 0, 3, 256);
    }
    for (const y of [8, 17, 235, 244]) fill("rgba(54,38,48,0.5)", 0, y, 256, 2.2);
    patina(1.6);
  });

  // 23: Louvered wooden air-intake shutters & vents
  tile(23, () => {
    fill("#ccb8a8");
    for (let y = 6; y < 248; y += 26) {
      fill("#34252f", 10, y, 236, 15);
      fill("#ffefcf", 10, y + 15, 236, 5);
    }
  });

  // 24..31: Eight pure-heraldic shop & guild emblem medallions (100% locale-universal, zero CJK/French!)
  const emblemBgs = ["#1b5c5b", "#b23226", "#1f475e", "#2b4f44", "#8e3424", "#1b556b", "#a64028", "#274c4c"];
  for (let i = 0; i < 8; i++) {
    tile(24 + i, () => {
      fill(ink);
      fill(gold, 5, 10, 246, 236);
      fill(emblemBgs[i]!, 10, 16, 236, 224);
      drawPath("M18 28H238M18 228H238", gold, 3);
      for (const x of [30, 226]) {
        for (const y of [42, 214]) circle(x, y, 5, gold, ink, 1.5);
      }
      g.save();
      g.translate(128, 128);
      if (i === 0) {
        // Winged Express Envelope
        drawPath("M-64 -26 H64 V34 H-64 Z", ink, 4, ivory);
        drawPath("M-64 -26 L0 12 L64 -26", ink, 4);
        circle(0, 6, 13, vermilion, ink, 3);
        drawPath("M-66 -4 L-96 -28 L-88 8 L-66 12 Z M66 -4 L96 -28 L88 8 L66 12 Z", ink, 3, gold);
      } else if (i === 1) {
        // Steaming Teacup
        drawPath("M-52 -10 H44 C44 42 -52 42 -52 -10 Z", ink, 4, ivory);
        drawPath("M42 -2 C72 -2 72 28 38 28", ivory, 7);
        drawPath("M-66 42 H58", gold, 7);
        drawPath("M-20 -26 Q-32 -48 -14 -64 M8 -26 Q-4 -48 14 -64", gold, 5);
      } else if (i === 2) {
        // Compass Star
        circle(0, 0, 56, null, gold, 4);
        drawPath("M0 -64 L16 -16 L64 0 L16 16 L0 64 L-16 16 L-64 0 L-16 -16 Z", ink, 3.5, ivory);
        circle(0, 0, 14, vermilion, ink, 3);
      } else if (i === 3) {
        // Clockwork Cogwheel
        circle(0, 0, 48, gold, ink, 4);
        for (let k = 0; k < 8; k++) {
          g.save();
          g.rotate((k * Math.PI) / 4);
          fill(gold, -10, -64, 20, 20);
          g.strokeStyle = ink;
          g.lineWidth = 3;
          g.strokeRect(-10, -64, 20, 20);
          g.restore();
        }
        circle(0, 0, 22, emblemBgs[i]!, ink, 4);
      } else if (i === 4) {
        // Astrolabe Sun
        circle(0, 0, 54, null, gold, 4);
        circle(0, 0, 34, null, ivory, 3);
        circle(0, 0, 18, gold, ink, 3);
        drawPath("M-68 0 H68 M0 -68 V68", gold, 3.5);
      } else if (i === 5) {
        // Sky-Anchor & Wings
        drawPath("M0 -56 V48 M-36 -28 H36 M-48 22 Q0 68 48 22", gold, 7);
        circle(0, -48, 12, null, ivory, 4);
      } else if (i === 6) {
        // Botanical Aqueduct Leaf
        drawPath("M0 58 C-54 20 -52 -42 0 -64 C52 -42 54 20 0 58 Z", ink, 4, "#8cc470");
        drawPath("M0 54 V-52 M0 16 L-24 -2 M0 0 L24 -18", ivory, 4);
      } else {
        // Harbor Bell & Lantern
        drawPath("M0 -56 C-34 -52 -42 2 -54 34 H54 C42 2 34 -52 0 -56 Z", ink, 4, gold);
        circle(0, 44, 12, ivory, ink, 3);
        drawPath("M-58 34 H58", ink, 5);
      }
      g.restore();
      patina(0.6);
    });
  }

  // 32: Cross-seamed heavy riveted hull boiler plate
  tile(32, () => {
    fill("#fff7ef");
    drawPath("M0 128H256M128 0V256", "rgba(76,50,52,0.58)", 1.8);
    for (let x = 8; x < 256; x += 16) {
      rivet(x, 120, 1.7);
      rivet(x, 136, 1.7);
    }
    patina(1.8);
  });

  // 33: Painted aquamarine aqueduct canal & cascading waterfall foam bands
  tile(33, () => {
    const grad = g.createLinearGradient(0, 0, 256, 0);
    grad.addColorStop(0, "#46a7a8");
    grad.addColorStop(0.5, "#74d2c9");
    grad.addColorStop(1, "#46a7a8");
    fill(grad);
    for (let k = 0; k < 22; k++) {
      const x = r() * 230;
      const y = r() * 256;
      fill(r() < 0.55 ? "rgba(255,252,240,0.68)" : "rgba(35,105,112,0.34)", x, y, 4 + r() * 14, 18 + r() * 58);
    }
    for (let row = 0; row < 4; row++) {
      const y = row * 64 + 16;
      drawPath(`M0 ${y} Q64 ${y - 14} 128 ${y} T256 ${y}`, "rgba(255,250,234,0.75)", 3.5);
    }
  });

  // 34: Express Sky-Mail Parcel Crate (stitched wood + brass corners + crimson wax seal)
  tile(34, () => {
    fill("#dca66c");
    for (let y = 0; y < 256; y += 42) {
      drawPath(`M0 ${y}H256`, sepia, 2.5);
    }
    // Leather courier straps
    fill("#6c3b28", 52, 0, 22, 256);
    fill("#6c3b28", 182, 0, 22, 256);
    fill("#6c3b28", 0, 114, 256, 28);
    // Brass border & corners
    drawPath("M8 8H248V248H8Z", gold, 10);
    for (const x of [24, 232]) {
      for (const y of [24, 232]) rivet(x, y, 8);
    }
    // Iconic crimson wax seal
    circle(128, 128, 34, vermilion, ink, 4);
    circle(128, 128, 24, "#df533c", "#ffd884", 2.5);
    label("★", 128, 141, 34, ivory);
  });

  // 35: Brass Gear-Ring Navigable Gate Enamel Chevron Trim
  tile(35, () => {
    fill("#e89d24");
    for (let x = -64; x < 320; x += 64) {
      drawPath(`M${x} 256 L${x + 32} 0 H${x + 62} L${x + 30} 256 Z`, ink, 3, "#ffe494");
    }
    fill(vermilion, 0, 0, 256, 26);
    fill(vermilion, 0, 230, 256, 26);
    drawPath("M0 26H256M0 230H256", ink, 4);
  });

  // 36: Graphic-novel heraldic fluttering pennant cloth (crimson + marigold + ivory chevron)
  tile(36, () => {
    fill(vermilion);
    fill(gold, 0, 72, 256, 112);
    fill(ivory, 0, 104, 256, 48);
    drawPath("M0 72H256M0 184H256M0 104H256M0 152H256", ink, 3.5);
    drawPath("M22 128 L76 86 L76 170 Z", ink, 3, verdigris);
    patina(0.6);
  });

  // 37: Artisanal wrought-iron ribbed amber-orange lantern glass (rich radial warmth, zero flat white-yellow disc!)
  tile(37, () => {
    const grad = g.createLinearGradient(0, 0, 0, 256);
    grad.addColorStop(0, "#8f3d16");
    grad.addColorStop(0.24, "#df7b24");
    grad.addColorStop(0.52, "#ffcb60");
    grad.addColorStop(0.76, "#e37e26");
    grad.addColorStop(1, "#7c3214");
    fill(grad);
    for (let x = 0; x < 256; x += 32) {
      fill("rgba(30,20,24,0.82)", x, 0, 5, 256);
      fill("rgba(255,235,180,0.28)", x + 6, 0, 4, 256);
    }
    for (const y of [26, 128, 230]) {
      fill("rgba(30,20,24,0.78)", 0, y - 5, 256, 10);
    }
  });

  // 38: Deep reflective peacock-blue nautical glass porthole (for viaduct arches!)
  tile(38, () => {
    circle(128, 128, 126, "#462f26", ink, 6);
    circle(128, 128, 114, "#c88732", ink, 4);
    const glassGrad = g.createRadialGradient(96, 86, 8, 128, 128, 96);
    glassGrad.addColorStop(0, "#4ca9b2");
    glassGrad.addColorStop(0.45, "#1f6170");
    glassGrad.addColorStop(0.85, "#123442");
    glassGrad.addColorStop(1, "#0c202c");
    circle(128, 128, 96, null, null, 0);
    g.fillStyle = glassGrad;
    g.fill();
    // Crisp hand-inked diagonal skylight specular reflection slashes
    g.save();
    g.beginPath();
    g.arc(128, 128, 92, 0, Math.PI * 2);
    g.clip();
    drawPath("M56 32 L110 32 L46 184 L18 184 Z", null, 0, "rgba(218,248,255,0.42)");
    drawPath("M126 32 L148 32 L86 184 L68 184 Z", null, 0, "rgba(255,250,235,0.25)");
    g.restore();
    circle(128, 128, 96, null, ink, 5);
    for (let i = 0; i < 8; i++) {
      const a = (i * Math.PI) / 4;
      rivet(128 + Math.cos(a) * 106, 128 + Math.sin(a) * 106, 5.5);
    }
  });

  // 39: Cathedral & Observatory Peacock-Blue Stained-Glass Rose Oculus
  tile(39, () => {
    circle(128, 128, 124, "#36262f", ink, 5);
    circle(128, 128, 112, "#c68c3e", ink, 4);
    const rg = g.createRadialGradient(128, 128, 12, 128, 128, 102);
    rg.addColorStop(0, "#7dd4d0");
    rg.addColorStop(0.45, "#246c7b");
    rg.addColorStop(0.85, "#153b4c");
    rg.addColorStop(1, "#0e2230");
    circle(128, 128, 102, null, null, 0);
    g.fillStyle = rg;
    g.fill();
    for (let i = 0; i < 12; i++) {
      const a = (i * Math.PI) / 6;
      drawPath(`M128 128 L${128 + Math.cos(a) * 102} ${128 + Math.sin(a) * 102}`, ink, 4.5);
      circle(128 + Math.cos(a + Math.PI / 12) * 70, 128 + Math.sin(a + Math.PI / 12) * 70, 13, i % 3 === 0 ? "#e8b658" : "#3a8c96", ink, 3);
    }
    circle(128, 128, 44, null, "#d9a24c", 4.5);
    circle(128, 128, 22, "#f2c66d", ink, 4);
  });

  // 40: Ribbed Verdigris Copper Dome Paneling with Raised Brass Seam Ribs
  tile(40, () => {
    fill("#dcece6");
    for (let x = 0; x < 256; x += 32) {
      fill("#3c5e5c", x, 0, 4, 256);
      fill("#f6fffb", x + 4, 0, 3, 256);
      fill("rgba(28,64,66,0.12)", x + 22, 0, 10, 256);
      for (let y = 24; y < 256; y += 64) {
        rivet(x + 16, y, 2.2);
      }
    }
    for (const y of [64, 128, 192]) {
      fill("rgba(42,68,66,0.34)", 0, y, 256, 3);
      fill("rgba(255,252,240,0.45)", 0, y + 3, 256, 2);
    }
    patina(1.2);
  });

  // 41: Large-scale weathered ochre/rose/sandstone coursed masonry with rain streaks & carved stringcourses
  tile(41, () => {
    fill("#664e4a");
    const largeShades = ["#f5dfbe", "#e5c39c", "#efd3b2", "#d8b08d", "#fae8cc", "#cca689"];
    const rowHeights = [46, 38, 44, 36, 48, 44];
    let y = 0;
    for (let row = 0; row < rowHeights.length; row++) {
      const h = rowHeights[row]!;
      const offset = (row % 2) * 42;
      for (let col = -1; col < 4; col++) {
        const w = col % 2 === 0 ? 84 : 64;
        const x = col * 74 + offset;
        fill(largeShades[Math.floor(r() * largeShades.length)]!, x + 1.5, y + 1.5, w - 3, h - 3);
        fill("rgba(255,250,236,0.65)", x + 2, y + 1.5, w - 4, 2.5);
        fill("rgba(62,36,34,0.25)", x + 1.5, y + h - 4, w - 3, 3.2);
      }
      y += h;
    }
    // Rain-wash streaks & weathered verdigris moss drips under cornice belt
    fill("#513a3c", 0, 124, 256, 7);
    fill("#fff5e2", 0, 131, 256, 4);
    for (let k = 0; k < 22; k++) {
      const sx = r() * 256;
      fill(k % 3 === 0 ? "rgba(52,98,82,0.19)" : "rgba(74,44,38,0.16)", sx, 132, 3 + r() * 8, 22 + r() * 95);
    }
    patina(2.2);
  });

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.NoColorSpace;
  tex.anisotropy = 8;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Tileable 512x512 object-space watercolor wash + Franco-Belgian graphite hatching
 * & cold-press paper texture.
 */
export function createPaperWash(): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = 512;
  canvas.height = 512;
  const g = canvas.getContext("2d");
  if (!g) throw new Error("2D canvas context unavailable for paper wash");

  let seed = 419;
  const r = (): number => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed / 4294967296;
  };

  g.fillStyle = "#dfdfdf";
  g.fillRect(0, 0, 512, 512);

  // Soft mottled gouache wash strokes
  for (let i = 0; i < 1200; i++) {
    const x = r() * 512;
    const y = r() * 512;
    g.fillStyle = r() < 0.42 ? "rgba(56,34,42,0.075)" : "rgba(255,252,244,0.24)";
    g.beginPath();
    g.ellipse(x, y, 0.9 + r() * 6.5, 1.2 + r() * 25, r() * 0.35, 0, Math.PI * 2);
    g.fill();
  }

  // Subtle diagonal sepia-graphite pen cross-hatching clusters
  for (let i = 0; i < 110; i++) {
    const x = r() * 512;
    const y = r() * 512;
    const len = 4 + r() * 14;
    const strokes = 3 + Math.floor(r() * 4);
    for (let k = 0; k < strokes; k++) {
      g.beginPath();
      g.moveTo(x + 3 * r(), y + k * 2.6);
      g.lineTo(x + len * (0.65 + 0.35 * r()), y + k * 2.6 - len * 0.66);
      g.strokeStyle = "rgba(40,28,38,0.36)";
      g.lineWidth = 0.6 + r() * 0.65;
      g.stroke();
    }
  }

  // Fine cold-press watercolor paper tooth
  for (let i = 0; i < 3000; i++) {
    g.fillStyle = r() < 0.5 ? "rgba(74,56,68,0.18)" : "rgba(255,253,246,0.48)";
    g.fillRect(r() * 512, r() * 512, 0.8 + r() * 1.4, 1 + r() * 2.2);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.anisotropy = 8;
  tex.needsUpdate = true;
  return tex;
}
