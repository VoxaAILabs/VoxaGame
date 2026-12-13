/**
 * Runespire Vale (圣符峡谷) — Procedural CanvasTexture Atlas & Ground Sigil Decals
 *
 * Zero external image dependencies. Generates deterministic weathered mossy basalt
 * ground detail, cracked gilded-rune flagstone pavers, dark reflective river
 * caustics, and high-contrast arcane spell sigils for all 15 Western heroes.
 */

import * as THREE from "three";

export interface RunespireTextureBundle {
  readonly basaltDetail: THREE.CanvasTexture;
  readonly roadFlagstone: THREE.CanvasTexture;
  readonly riverWater: THREE.CanvasTexture;
  readonly riverCaustic: THREE.CanvasTexture;
  readonly softGlow: THREE.CanvasTexture;
  readonly sparkEmber: THREE.CanvasTexture;
  readonly softShadow: THREE.CanvasTexture;
  getDecal(key: string): THREE.CanvasTexture;
  dispose(): void;
}

function createRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function makeCanvas(size: number): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("Failed to acquire 2D canvas context for Runespire procedural textures");
  }
  return { canvas, ctx };
}

function configureTexture(
  canvas: HTMLCanvasElement,
  repeat: boolean,
  repeatScale = 1,
  srgb = true,
): THREE.CanvasTexture {
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.wrapS = repeat ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
  tex.wrapT = repeat ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
  if (repeat && repeatScale !== 1) {
    tex.repeat.set(repeatScale, repeatScale);
  }
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  return tex;
}

/**
 * High-detail neutral-luminance basalt rock grain + subtle damp moss micro-mottling.
 * Multiplies cleanly over vertex-colored terrain without darkening into mud.
 */
function buildBasaltDetailTexture(): THREE.CanvasTexture {
  const size = 256;
  const { canvas, ctx } = makeCanvas(size);
  const rand = createRng(4109);

  ctx.fillStyle = "#d8dedb";
  ctx.fillRect(0, 0, size, size);

  for (let i = 0; i < 180; i++) {
    const x = rand() * size;
    const y = rand() * size;
    const r = 10 + rand() * 34;
    const lum = 186 + Math.floor(rand() * 54);
    const tintG = lum + (rand() > 0.55 ? 8 : 0);
    const alpha = 0.08 + rand() * 0.14;
    for (let ox = -1; ox <= 1; ox++) {
      for (let oy = -1; oy <= 1; oy++) {
        const px = x + ox * size;
        const py = y + oy * size;
        if (px + r < 0 || px - r > size || py + r < 0 || py - r > size) continue;
        const grad = ctx.createRadialGradient(px, py, 1, px, py, r);
        grad.addColorStop(0, `rgba(${lum}, ${tintG}, ${lum}, ${alpha})`);
        grad.addColorStop(1, `rgba(${lum}, ${tintG}, ${lum}, 0)`);
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(px, py, r, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  ctx.strokeStyle = "rgba(38, 46, 52, 0.22)";
  ctx.lineWidth = 1.2;
  for (let i = 0; i < 42; i++) {
    let x = rand() * size;
    let y = rand() * size;
    ctx.beginPath();
    ctx.moveTo(x, y);
    for (let step = 0; step < 5; step++) {
      x += (rand() - 0.5) * 26;
      y += (rand() - 0.5) * 26;
      ctx.lineTo(x, y);
    }
    ctx.stroke();
  }

  for (let i = 0; i < 420; i++) {
    const x = rand() * size;
    const y = rand() * size;
    const w = 1 + rand() * 2.4;
    ctx.fillStyle = rand() > 0.45 ? "rgba(255, 252, 240, 0.14)" : "rgba(22, 28, 32, 0.2)";
    ctx.fillRect(x, y, w, w);
  }

  return configureTexture(canvas, true, 18, true);
}

/**
 * Weathered cracked flagstone pavers with subtle inlaid antique-gold rune trim.
 */
function buildRoadFlagstoneTexture(): THREE.CanvasTexture {
  const size = 256;
  const { canvas, ctx } = makeCanvas(size);
  const rand = createRng(7712);

  ctx.fillStyle = "#2b3036";
  ctx.fillRect(0, 0, size, size);

  const rows = 4;
  const cols = 4;
  const cellH = size / rows;
  const cellW = size / cols;

  for (let r = 0; r < rows; r++) {
    const offset = (r % 2) * (cellW * 0.5);
    for (let c = -1; c <= cols; c++) {
      const bx = c * cellW + offset;
      const by = r * cellH;
      const pad = 3.5;
      const shade = 74 + Math.floor(rand() * 24);
      const warm = Math.floor(rand() * 6);
      ctx.fillStyle = `rgb(${shade + warm}, ${shade + 2}, ${shade + 7})`;
      ctx.fillRect(bx + pad, by + pad, cellW - pad * 2, cellH - pad * 2);

      ctx.strokeStyle = "rgba(218, 224, 232, 0.22)";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(bx + pad, by + cellH - pad);
      ctx.lineTo(bx + pad, by + pad);
      ctx.lineTo(bx + cellW - pad, by + pad);
      ctx.stroke();

      if (rand() > 0.45) {
        ctx.strokeStyle = "rgba(22, 26, 32, 0.48)";
        ctx.lineWidth = 1.1;
        ctx.beginPath();
        ctx.moveTo(bx + pad + rand() * 14, by + pad + rand() * 16);
        ctx.lineTo(bx + cellW * 0.5 + (rand() - 0.5) * 14, by + cellH * 0.5 + (rand() - 0.5) * 14);
        ctx.lineTo(bx + cellW - pad - rand() * 12, by + cellH - pad - rand() * 12);
        ctx.stroke();
      }
    }
  }

  ctx.strokeStyle = "rgba(217, 164, 67, 0.42)";
  ctx.lineWidth = 2;
  ctx.strokeRect(4, 122, size - 8, 12);
  ctx.fillStyle = "rgba(245, 206, 114, 0.55)";
  for (let i = 0; i < 4; i++) {
    const cx = 32 + i * 64;
    ctx.beginPath();
    ctx.moveTo(cx, 120);
    ctx.lineTo(cx + 8, 128);
    ctx.lineTo(cx, 136);
    ctx.lineTo(cx - 8, 128);
    ctx.closePath();
    ctx.fill();
  }

  return configureTexture(canvas, true, 1, true);
}

/**
 * Deep midnight arcane river surface with cool cerulean depth swells.
 */
function buildRiverWaterTexture(): THREE.CanvasTexture {
  const size = 256;
  const { canvas, ctx } = makeCanvas(size);
  const rand = createRng(9021);

  const baseGrad = ctx.createLinearGradient(0, 0, size, size);
  baseGrad.addColorStop(0, "#102740");
  baseGrad.addColorStop(0.5, "#193c5e");
  baseGrad.addColorStop(1, "#102740");
  ctx.fillStyle = baseGrad;
  ctx.fillRect(0, 0, size, size);

  for (let i = 0; i < 95; i++) {
    const x = rand() * size;
    const y = rand() * size;
    const rx = 18 + rand() * 44;
    const ry = 4 + rand() * 9;
    const alpha = 0.08 + rand() * 0.16;
    ctx.fillStyle = rand() > 0.4 ? `rgba(110, 202, 255, ${alpha})` : `rgba(12, 24, 42, ${alpha + 0.08})`;
    for (let ox = -1; ox <= 1; ox++) {
      ctx.beginPath();
      ctx.ellipse(x + ox * size, y, rx, ry, 0.18, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  return configureTexture(canvas, true, 1, true);
}

/**
 * Luminous silver-sapphire caustic ribbons layered over the dark river.
 */
function buildRiverCausticTexture(): THREE.CanvasTexture {
  const size = 256;
  const { canvas, ctx } = makeCanvas(size);
  const rand = createRng(5531);

  ctx.clearRect(0, 0, size, size);

  for (let i = 0; i < 38; i++) {
    const y0 = rand() * size;
    ctx.strokeStyle = `rgba(130, 220, 255, ${0.14 + rand() * 0.24})`;
    ctx.lineWidth = 1.2 + rand() * 2.4;
    ctx.beginPath();
    for (let x = 0; x <= size; x += 16) {
      const wave = Math.sin((x / size) * Math.PI * 4 + i * 1.3) * 8;
      if (x === 0) ctx.moveTo(x, y0 + wave);
      else ctx.lineTo(x, y0 + wave);
    }
    ctx.stroke();
  }

  for (let i = 0; i < 28; i++) {
    const x = rand() * size;
    const y = rand() * size;
    const r = 2 + rand() * 4;
    const grad = ctx.createRadialGradient(x, y, 0, x, y, r * 2.5);
    grad.addColorStop(0, "rgba(186, 242, 255, 0.65)");
    grad.addColorStop(1, "rgba(110, 202, 255, 0)");
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(x, y, r * 2.5, 0, Math.PI * 2);
    ctx.fill();
  }

  return configureTexture(canvas, true, 1, true);
}

function buildRadialTexture(inner: string, mid: string, outer: string, size = 128): THREE.CanvasTexture {
  const { canvas, ctx } = makeCanvas(size);
  const half = size * 0.5;
  const grad = ctx.createRadialGradient(half, half, 0, half, half, half);
  grad.addColorStop(0, inner);
  grad.addColorStop(0.45, mid);
  grad.addColorStop(1, outer);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);
  return configureTexture(canvas, false, 1, true);
}

function drawPolygon(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  r: number,
  sides: number,
  rot: number,
): void {
  ctx.beginPath();
  for (let i = 0; i <= sides; i++) {
    const a = rot + (i / sides) * Math.PI * 2;
    const x = cx + Math.cos(a) * r;
    const y = cy + Math.sin(a) * r;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.closePath();
}

/**
 * Generates crisp white/alpha ground magic circle & combat sigil textures tinted
 * at runtime by each skill's or zone's colorHex.
 */
function buildDecalTexture(rawKey: string): THREE.CanvasTexture {
  const key = rawKey.toLowerCase();
  const size = 256;
  const { canvas, ctx } = makeCanvas(size);
  const c = size * 0.5;

  ctx.clearRect(0, 0, size, size);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  const bg = ctx.createRadialGradient(c, c, 8, c, c, c * 0.96);
  bg.addColorStop(0, "rgba(255,255,255,0.28)");
  bg.addColorStop(0.62, "rgba(255,255,255,0.12)");
  bg.addColorStop(0.88, "rgba(255,255,255,0.34)");
  bg.addColorStop(1, "rgba(255,255,255,0)");
  ctx.fillStyle = bg;
  ctx.beginPath();
  ctx.arc(c, c, c * 0.96, 0, Math.PI * 2);
  ctx.fill();

  ctx.strokeStyle = "rgba(255,255,255,0.92)";
  ctx.lineWidth = 5;
  ctx.beginPath();
  ctx.arc(c, c, c * 0.88, 0, Math.PI * 2);
  ctx.stroke();

  ctx.strokeStyle = "rgba(255,255,255,0.55)";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(c, c, c * 0.78, 0, Math.PI * 2);
  ctx.stroke();

  ctx.strokeStyle = "rgba(255,255,255,0.85)";
  ctx.lineWidth = 2.4;
  for (let i = 0; i < 24; i++) {
    const a = (i / 24) * Math.PI * 2;
    const inner = i % 2 === 0 ? c * 0.77 : c * 0.81;
    ctx.beginPath();
    ctx.moveTo(c + Math.cos(a) * inner, c + Math.sin(a) * inner);
    ctx.lineTo(c + Math.cos(a) * c * 0.87, c + Math.sin(a) * c * 0.87);
    ctx.stroke();
  }

  if (key.includes("ice") || key.includes("frost")) {
    ctx.strokeStyle = "rgba(255,255,255,0.95)";
    ctx.lineWidth = 4;
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * Math.PI * 2;
      ctx.beginPath();
      ctx.moveTo(c, c);
      ctx.lineTo(c + Math.cos(a) * c * 0.76, c + Math.sin(a) * c * 0.76);
      ctx.stroke();
      const bx = c + Math.cos(a) * c * 0.48;
      const by = c + Math.sin(a) * c * 0.48;
      ctx.beginPath();
      ctx.moveTo(bx + Math.cos(a + 0.65) * 18, by + Math.sin(a + 0.65) * 18);
      ctx.lineTo(bx, by);
      ctx.lineTo(bx + Math.cos(a - 0.65) * 18, by + Math.sin(a - 0.65) * 18);
      ctx.stroke();
    }
    drawPolygon(ctx, c, c, c * 0.42, 6, 0);
    ctx.stroke();
  } else if (key.includes("crack") || key.includes("fire") || key.includes("magma") || key.includes("slam")) {
    ctx.strokeStyle = "rgba(255,255,255,0.96)";
    ctx.lineWidth = 4.5;
    for (let i = 0; i < 8; i++) {
      const baseA = (i / 8) * Math.PI * 2 + 0.2;
      ctx.beginPath();
      ctx.moveTo(c + Math.cos(baseA) * 12, c + Math.sin(baseA) * 12);
      ctx.lineTo(c + Math.cos(baseA + 0.14) * c * 0.42, c + Math.sin(baseA + 0.14) * c * 0.42);
      ctx.lineTo(c + Math.cos(baseA - 0.08) * c * 0.66, c + Math.sin(baseA - 0.08) * c * 0.66);
      ctx.lineTo(c + Math.cos(baseA + 0.06) * c * 0.85, c + Math.sin(baseA + 0.06) * c * 0.85);
      ctx.stroke();
    }
    ctx.fillStyle = "rgba(255,255,255,0.72)";
    ctx.beginPath();
    ctx.arc(c, c, 24, 0, Math.PI * 2);
    ctx.fill();
  } else if (key.includes("wave") || key.includes("vortex") || key.includes("tide")) {
    ctx.strokeStyle = "rgba(255,255,255,0.92)";
    ctx.lineWidth = 4;
    for (let arm = 0; arm < 4; arm++) {
      const base = (arm / 4) * Math.PI * 2;
      ctx.beginPath();
      for (let t = 0; t <= 28; t++) {
        const u = t / 28;
        const r = 10 + u * c * 0.72;
        const a = base + u * Math.PI * 1.45;
        const px = c + Math.cos(a) * r;
        const py = c + Math.sin(a) * r;
        if (t === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.stroke();
    }
  } else if (key.includes("bolt") || key.includes("storm") || key.includes("thunder")) {
    ctx.strokeStyle = "rgba(255,255,255,0.96)";
    ctx.lineWidth = 4;
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * Math.PI * 2;
      ctx.beginPath();
      ctx.moveTo(c, c);
      ctx.lineTo(c + Math.cos(a + 0.16) * c * 0.34, c + Math.sin(a + 0.16) * c * 0.34);
      ctx.lineTo(c + Math.cos(a - 0.16) * c * 0.56, c + Math.sin(a - 0.16) * c * 0.56);
      ctx.lineTo(c + Math.cos(a) * c * 0.82, c + Math.sin(a) * c * 0.82);
      ctx.stroke();
    }
    drawPolygon(ctx, c, c, c * 0.58, 3, -Math.PI / 2);
    ctx.stroke();
    drawPolygon(ctx, c, c, c * 0.58, 3, Math.PI / 2);
    ctx.stroke();
  } else if (key.includes("clock") || key.includes("chrono") || key.includes("time")) {
    ctx.strokeStyle = "rgba(255,255,255,0.94)";
    ctx.lineWidth = 3.5;
    ctx.beginPath();
    ctx.arc(c, c, c * 0.54, 0, Math.PI * 2);
    ctx.stroke();
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * Math.PI * 2;
      ctx.beginPath();
      ctx.moveTo(c + Math.cos(a) * c * 0.54, c + Math.sin(a) * c * 0.54);
      ctx.lineTo(c + Math.cos(a) * c * 0.75, c + Math.sin(a) * c * 0.75);
      ctx.stroke();
    }
    ctx.lineWidth = 5;
    ctx.beginPath();
    ctx.moveTo(c, c);
    ctx.lineTo(c, c - c * 0.64);
    ctx.moveTo(c, c);
    ctx.lineTo(c + c * 0.42, c + c * 0.16);
    ctx.stroke();
  } else if (key.includes("cut") || key.includes("ink") || key.includes("wind") || key.includes("sunwheel")) {
    ctx.strokeStyle = "rgba(255,255,255,0.95)";
    ctx.lineWidth = 6;
    ctx.beginPath();
    ctx.arc(c, c, c * 0.64, -Math.PI * 0.75, -Math.PI * 0.08);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(c, c, c * 0.64, Math.PI * 0.25, Math.PI * 0.92);
    ctx.stroke();
    drawPolygon(ctx, c, c, c * 0.36, 4, Math.PI / 4);
    ctx.lineWidth = 3;
    ctx.stroke();
  } else if (key.includes("leaf") || key.includes("wood") || key.includes("root")) {
    ctx.strokeStyle = "rgba(255,255,255,0.92)";
    ctx.lineWidth = 3.5;
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2;
      ctx.save();
      ctx.translate(c, c);
      ctx.rotate(a);
      ctx.beginPath();
      ctx.moveTo(0, -14);
      ctx.quadraticCurveTo(22, -46, 0, -c * 0.76);
      ctx.quadraticCurveTo(-22, -46, 0, -14);
      ctx.stroke();
      ctx.restore();
    }
  } else if (key.includes("gear") || key.includes("bell")) {
    ctx.strokeStyle = "rgba(255,255,255,0.94)";
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.arc(c, c, c * 0.56, 0, Math.PI * 2);
    ctx.stroke();
    drawPolygon(ctx, c, c, c * 0.74, 8, Math.PI / 8);
    ctx.stroke();
    ctx.lineWidth = 7;
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2;
      ctx.beginPath();
      ctx.moveTo(c + Math.cos(a) * c * 0.55, c + Math.sin(a) * c * 0.55);
      ctx.lineTo(c + Math.cos(a) * c * 0.85, c + Math.sin(a) * c * 0.85);
      ctx.stroke();
    }
  } else {
    ctx.strokeStyle = "rgba(255,255,255,0.95)";
    ctx.lineWidth = 3.6;
    drawPolygon(ctx, c, c, c * 0.74, 3, -Math.PI / 2);
    ctx.stroke();
    drawPolygon(ctx, c, c, c * 0.74, 3, Math.PI / 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(c, c, c * 0.36, 0, Math.PI * 2);
    ctx.stroke();
  }

  return configureTexture(canvas, false, 1, true);
}

export function createRunespireTextures(): RunespireTextureBundle {
  const basaltDetail = buildBasaltDetailTexture();
  const roadFlagstone = buildRoadFlagstoneTexture();
  const riverWater = buildRiverWaterTexture();
  const riverCaustic = buildRiverCausticTexture();
  const softGlow = buildRadialTexture(
    "rgba(255,255,255,1)",
    "rgba(255,255,255,0.42)",
    "rgba(255,255,255,0)",
    128,
  );
  const sparkEmber = buildRadialTexture(
    "rgba(255,250,220,1)",
    "rgba(255,180,72,0.7)",
    "rgba(255,80,12,0)",
    64,
  );
  const softShadow = buildRadialTexture(
    "rgba(5,8,14,0.68)",
    "rgba(6,10,16,0.34)",
    "rgba(6,10,16,0)",
    128,
  );

  const decalCache = new Map<string, THREE.CanvasTexture>();

  return {
    basaltDetail,
    roadFlagstone,
    riverWater,
    riverCaustic,
    softGlow,
    sparkEmber,
    softShadow,
    getDecal(key: string): THREE.CanvasTexture {
      const norm = (key || "arcane").toLowerCase();
      let tex = decalCache.get(norm);
      if (!tex) {
        tex = buildDecalTexture(norm);
        decalCache.set(norm, tex);
      }
      return tex;
    },
    dispose(): void {
      basaltDetail.dispose();
      roadFlagstone.dispose();
      riverWater.dispose();
      riverCaustic.dispose();
      softGlow.dispose();
      sparkEmber.dispose();
      softShadow.dispose();
      for (const tex of decalCache.values()) {
        tex.dispose();
      }
      decalCache.clear();
    },
  };
}
