// Adapted from gradients.sh (MIT). See public/starcast/gradients/LICENSE.txt.
export type Rgb = readonly [number, number, number];
export type Oklab = readonly [number, number, number];

function srgbToLinear(c: number): number {
  return c <= 0.040_45 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/** sRGB (0-1, gamma encoded) to OKLab. */
export function srgbToOklab(rgb: Rgb): Oklab {
  const r = srgbToLinear(rgb[0]);
  const g = srgbToLinear(rgb[1]);
  const b = srgbToLinear(rgb[2]);
  const l = Math.cbrt(
    0.412_221_470_8 * r + 0.536_332_536_3 * g + 0.051_445_992_9 * b
  );
  const m = Math.cbrt(
    0.211_903_498_2 * r + 0.680_699_545_1 * g + 0.107_396_956_6 * b
  );
  const s = Math.cbrt(
    0.088_302_461_9 * r + 0.281_718_837_6 * g + 0.629_978_700_5 * b
  );
  return [
    0.210_454_255_3 * l + 0.793_617_785 * m - 0.004_072_046_8 * s,
    1.977_998_495_1 * l - 2.428_592_205 * m + 0.450_593_709_9 * s,
    0.025_904_037_1 * l + 0.782_771_766_2 * m - 0.808_675_766 * s,
  ];
}

/** Integer hash of the seed to a stable offset in noise space. */
export function seedOffset(seed: number): readonly [number, number] {
  let h = Math.imul(seed ^ 0x9e_37_79_b9, 0x85_eb_ca_6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2_b2_ae_35);
  h ^= h >>> 16;
  const x = (h & 0xff_ff) / 0xff_ff;
  const y = ((h >>> 16) & 0xff_ff) / 0xff_ff;
  return [x * 97 - 48.5, y * 97 - 48.5];
}
