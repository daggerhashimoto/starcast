// The glass ribbon is a picture. This splits it into full glass, low glass, empty glass and the
// green light behind it, so the gauge can show any mix of them.
export const PLATE = { width: 1672, height: 941 };

// The bright edge of the ribbon in the picture: x for every 20 px of y, from y = 60 to y = 940.
const edge = [
  1669, 1669, 1669, 1663, 1657, 1651, 1643, 1636, 1627, 1617, 1606, 1595, 1582, 1569, 1555, 1539,
  1523, 1505, 1486, 1465, 1443, 1420, 1395, 1368, 1338, 1307, 1273, 1239, 1202, 1165, 1128, 1092,
  1054, 1018, 984, 951, 919, 889, 860, 833, 806, 781, 757, 734, 712,
];
const FIRST = 60;
const STEP = 20;
/** How deep the glass is, measured straight in from the edge: [y, depth]. */
const depths = [
  [60, 14],
  [200, 34],
  [280, 40],
  [360, 48],
  [440, 57],
  [520, 60],
  [600, 52],
  [680, 60],
  [760, 60],
  [840, 66],
  [940, 74],
];

const along = (table: number[][], at: number) => {
  let i = 1;
  while (i < table.length - 1 && table[i][0] < at) i++;
  const [a, from] = table[i - 1];
  const [b, to] = table[i];
  return from + (to - from) * Math.max(0, Math.min(1, (at - a) / (b - a)));
};
const edgeTable = edge.map((x, i) => [FIRST + i * STEP, x]);
export const edgeAt = (y: number) => along(edgeTable, y);
export const depthAt = (y: number) => along(depths, y);
const ramp = (from: number, to: number, v: number) => {
  const x = Math.max(0, Math.min(1, (v - from) / (to - from)));
  return x * x * (3 - 2 * x);
};

export interface Layers {
  full: HTMLCanvasElement;
  low: HTMLCanvasElement;
  empty: HTMLCanvasElement;
  light: HTMLCanvasElement;
}
function layer(width = PLATE.width, height = PLATE.height) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

let ready: Promise<Layers | null> | undefined;
export function loadPlate() {
  return (ready ??= split().catch(() => null));
}

async function split(): Promise<Layers> {
  const image = new Image();
  image.src = "/starcast/arc.png";
  await image.decode();
  const { width: W, height: H } = PLATE;
  const source = layer();
  const reader = source.getContext("2d", { willReadFrequently: true })!;
  reader.drawImage(image, 0, 0);
  // The picture has a star painted on it. The star belongs to the moving front now, so cover the
  // painted one with the piece of glass just above it.
  const patch = layer(120, 120);
  const cover = patch.getContext("2d")!;
  // The curve is a little steeper up there, so turn the piece to match.
  cover.translate(60, 60);
  cover.rotate((3.6 * Math.PI) / 180);
  cover.drawImage(source, -1429.6, -472);
  cover.resetTransform();
  const soft = cover.createRadialGradient(60, 60, 20, 60, 60, 44);
  soft.addColorStop(0, "#000");
  soft.addColorStop(1, "#0000");
  cover.globalCompositeOperation = "destination-in";
  cover.fillStyle = soft;
  cover.fillRect(0, 0, 120, 120);
  reader.drawImage(patch, 1378 - 60, 512 - 60);

  const from = reader.getImageData(0, 0, W, H).data;
  const names = ["full", "low", "empty", "light"] as const;
  const out = Object.fromEntries(names.map((n) => [n, new ImageData(W, H)])) as Record<
    (typeof names)[number],
    ImageData
  >;
  // Black becomes transparent, so the layers can sit on any dark background without blending.
  const put = (to: ImageData, i: number, r: number, g: number, b: number, strength: number) => {
    const top = Math.max(r, g, b);
    if (top * strength < 1) return;
    to.data[i] = (r / top) * 255;
    to.data[i + 1] = (g / top) * 255;
    to.data[i + 2] = (b / top) * 255;
    to.data[i + 3] = Math.min(255, top * strength);
  };
  for (let y = 0; y < H; y++) {
    const x0 = edgeAt(y);
    const slope = (edgeAt(y + 8) - edgeAt(y - 8)) / 16;
    const facing = 1 / Math.hypot(1, slope);
    const depth = depthAt(y);
    for (let x = Math.max(0, Math.floor(x0 - 150)); x < W; x++) {
      const i = (y * W + x) * 4;
      const d = (x - x0) * facing;
      // Take the dust from a little lower down where the painted star's long ray crosses it.
      const isRay = d < -5 && Math.abs(y - 512) < 9;
      const j = isRay ? ((y + 20) * W + Math.max(0, x - 27)) * 4 : i;
      let r = from[j];
      let g = from[j + 1];
      let b = from[j + 2];
      const inGlass = 1 - ramp(depth + 6, depth + 20, d);
      if (inGlass < 1) put(out.light, i, r, g, b, 1 - inGlass);
      if (inGlass <= 0) continue;
      const lightness = 0.3 * r + 0.59 * g + 0.11 * b;
      const onEdge = ramp(-6, -2, d) * (1 - ramp(3, 7, d));
      const inside = ramp(2, 9, d) * (1 - ramp(depth - 8, depth + 8, d));
      // Empty glass keeps its shape and its thin edge, and loses its light.
      const dim = 0.17 + 0.2 * onEdge;
      put(
        out.empty,
        i,
        (lightness * 0.72 + r * 0.28) * dim + 9 * inside,
        (lightness * 0.72 + g * 0.28) * dim + 15 * inside,
        (lightness * 0.72 + b * 0.28) * dim + 14 * inside,
        inGlass,
      );
      // Full glass gets a body of light, so it reads as filled even where the picture is dark.
      r = Math.min(255, r + 10 * inside);
      g = Math.min(255, g + 74 * inside);
      b = Math.min(255, b + 40 * inside);
      put(out.full, i, r, g, b, inGlass);
      const top = Math.max(r, g, b, 1);
      const white = Math.min(r, g, b) / top;
      put(
        out.low,
        i,
        top,
        top * (white + (1 - white) * 0.6),
        top * (white + (1 - white) * 0.3),
        inGlass,
      );
    }
  }
  const layers = Object.fromEntries(
    names.map((name) => {
      const canvas = layer();
      canvas.getContext("2d")!.putImageData(out[name], 0, 0);
      return [name, canvas];
    }),
  ) as unknown as Layers;
  // The light behind the glass is only a soft gradient, so a quarter of the pixels is plenty.
  const small = layer(W / 2, Math.ceil(H / 2));
  small.getContext("2d")!.drawImage(layers.light, 0, 0, W / 2, H / 2);
  return { ...layers, light: small };
}
