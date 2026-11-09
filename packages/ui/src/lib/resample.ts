/**
 * Resize RGBA pixels with a separable filter, like libvips or Photoshop do. Canvas drawImage
 * shrinks with a 2×2 filter (Safari ignores imageSmoothingQuality), which skips pixels when a
 * phone photo shrinks 2–3×: soft and jagged at once. Photos are opaque, so alpha comes out 255.
 *
 * Self-contained on purpose: the photo worker is built from this function's source text, so it
 * must not use anything from outside its body.
 */
export function resizeRgba(
  src: Uint8ClampedArray,
  sw: number,
  sh: number,
  dw: number,
  dh: number,
  out: Uint8ClampedArray = new Uint8ClampedArray(dw * dh * 4),
  /** A part of a larger image: where the sw × sh box starts, and the larger image's width. */
  at: { x: number; y: number; stride: number } = { x: 0, y: 0, stride: sw },
): Uint8ClampedArray {
  // Lanczos, 3 lobes: the filter libvips and sharp use by default.
  const A = 3;
  const kernel = (x: number): number => {
    if (x === 0) return 1;
    if (x <= -A || x >= A) return 0;
    const px = Math.PI * x;
    return (A * Math.sin(px) * Math.sin(px / A)) / (px * px);
  };
  // For each output pixel along one axis: the first source pixel and the weights, in 14-bit fixed point.
  const weights = (srcLen: number, dstLen: number): { start: Int32Array; count: Int32Array; w: Int16Array; taps: number } => {
    const scale = dstLen / srcLen;
    const stretch = scale < 1 ? 1 / scale : 1; // widen the filter when shrinking, so every source pixel counts
    const radius = A * stretch;
    const taps = Math.ceil(radius) * 2 + 1;
    const start = new Int32Array(dstLen);
    const count = new Int32Array(dstLen);
    const w = new Int16Array(dstLen * taps);
    const f = new Float64Array(taps);
    for (let i = 0; i < dstLen; i++) {
      const center = (i + 0.5) / scale - 0.5;
      const lo = Math.max(0, Math.ceil(center - radius));
      const hi = Math.min(srcLen - 1, Math.floor(center + radius));
      let sum = 0;
      for (let j = lo; j <= hi; j++) {
        const v = kernel((j - center) / stretch);
        f[j - lo] = v;
        sum += v;
      }
      let total = 0;
      for (let j = 0; j <= hi - lo; j++) {
        const q = Math.round((f[j]! / sum) * 16384);
        w[i * taps + j] = q;
        total += q;
      }
      // Rounding error goes to the centre tap, so flat areas stay exactly flat.
      const mid = i * taps + Math.min(hi - lo, Math.max(0, Math.round(center) - lo));
      w[mid] = w[mid]! + 16384 - total;
      start[i] = lo;
      count[i] = hi - lo + 1;
    }
    return { start, count, w, taps };
  };

  // Horizontal pass: sw × sh → dw × sh, into packed RGB. Pixels are read as one 32-bit word (RGBA, little-endian).
  const H = weights(sw, dw);
  const src32 = new Uint32Array(src.buffer, src.byteOffset, src.byteLength >> 2);
  const mid = new Uint8ClampedArray(dw * sh * 3);
  for (let y = 0; y < sh; y++) {
    const row = (at.y + y) * at.stride + at.x;
    const orow = y * dw * 3;
    for (let x = 0; x < dw; x++) {
      const s = row + H.start[x]!;
      const n = H.count[x]!;
      const wi = x * H.taps;
      let r = 0;
      let g = 0;
      let b = 0;
      for (let k = 0; k < n; k++) {
        const wk = H.w[wi + k]!;
        const v = src32[s + k]!;
        r += (v & 255) * wk;
        g += ((v >>> 8) & 255) * wk;
        b += ((v >>> 16) & 255) * wk;
      }
      const o = orow + x * 3;
      mid[o] = (r + 8192) >> 14;
      mid[o + 1] = (g + 8192) >> 14;
      mid[o + 2] = (b + 8192) >> 14;
    }
  }

  // Vertical pass: dw × sh → dw × dh. Whole rows at a time, so memory is read in order.
  const V = weights(sh, dh);
  const stride = dw * 3;
  const acc = new Int32Array(stride);
  for (let y = 0; y < dh; y++) {
    const s = V.start[y]!;
    const n = V.count[y]!;
    const wi = y * V.taps;
    acc.fill(8192);
    for (let k = 0; k < n; k++) {
      const wk = V.w[wi + k]!;
      const base = (s + k) * stride;
      for (let i = 0; i < stride; i++) acc[i]! += mid[base + i]! * wk;
    }
    let o = y * dw * 4;
    for (let i = 0; i < stride; i += 3) {
      out[o] = acc[i]! >> 14;
      out[o + 1] = acc[i + 1]! >> 14;
      out[o + 2] = acc[i + 2]! >> 14;
      out[o + 3] = 255;
      o += 4;
    }
  }
  return out;
}
