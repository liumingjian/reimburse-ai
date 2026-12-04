import { decode, loadCv, paperQuad, warp, type Cv, type Mat, type Point } from '../paper';

// OCR-specific image preprocessing (#481). Kept separate from `../paper.ts` so `print/straighten.ts` keeps natural
// photo pixels untouched while local OCR gets safe perspective flattening, small-angle deskew, illumination
// normalisation and faint-print contrast enhancement.

export type TextBox = { corners: readonly [Point, Point, Point, Point] };

// Bounds for small-angle text-line deskew (degrees). Below MIN_SKEW_DEG, flat images skip affine resampling; above
// MAX_SKEW_DEG, orientation is handled by the 90/270-degree rotation path first.
const MIN_SKEW_DEG = 1.2;
const MAX_SKEW_DEG = 18;
const MAX_CANDIDATE_ANGLE_DEG = 22;
const MIN_SKEW_BOXES = 3;
const MAX_SKEW_MAD_DEG = 4;

const EDGE_MARGIN_PX = 2;
const FULL_FRAME_SHARE = 0.95;
const SHADOW_SPLIT_MAX_SHARE = 0.92;

// Clean-image bypass thresholds for illumination/contrast preprocessing: evenly lit, high-contrast scans and screenshots
// skip filtering completely so they pay zero degradation and minimal overhead.
const BG_ESTIMATE_MAX_SIDE = 256;
const CLEAN_BG_SPREAD_MAX = 22;
const CLEAN_BG_P10_MIN = 175;
const DARK_MODE_BG_P90_MAX = 100;
const CLEAN_INK_CONTRAST_MIN = 85;
const FAINT_INK_STRETCH_THRESHOLD = 95;
const MIN_VISIBLE_INK_DEFICIT = 4;
const TARGET_PAPER_WHITE = 250;
const MIN_BG_FLOOR = 24;

function quadArea(corners: readonly [Point, Point, Point, Point]): number {
  let sum = 0;
  for (let i = 0; i < 4; i += 1) {
    const a = corners[i]!;
    const b = corners[(i + 1) % 4]!;
    sum += a.x * b.y - b.x * a.y;
  }
  return Math.abs(sum) / 2;
}

function isAxisAligned(corners: readonly [Point, Point, Point, Point], maxDeg = 1): boolean {
  const [tl, tr, br, bl] = corners;
  const topDeg = Math.abs((Math.atan2(tr.y - tl.y, tr.x - tl.x) * 180) / Math.PI);
  const bottomDeg = Math.abs((Math.atan2(br.y - bl.y, br.x - bl.x) * 180) / Math.PI);
  return topDeg <= maxDeg && bottomDeg <= maxDeg;
}

function touchesBorder(p: Point, width: number, height: number): boolean {
  return p.x <= EDGE_MARGIN_PX || p.y <= EDGE_MARGIN_PX || p.x >= width - 1 - EDGE_MARGIN_PX || p.y >= height - 1 - EDGE_MARGIN_PX;
}

// Perspective correction for OCR (`paperQuad` + `warp` from `../paper.ts`), guarded against two cases where warping
// hurts rather than helps:
// 1. Already full-frame axis-aligned scans/screenshots (avoid pointless bicubic resampling).
// 2. Full-frame shadowed photos where Otsu splits a bright half from a shadowed half, leaving >= 2 quad corners pinned
//    to the image border while discarding a large portion of the page.
export function flattenPaperForOcr(cv: Cv, photo: Mat): Mat | null {
  const quad = paperQuad(cv, photo);
  if (!quad) return null;
  const totalArea = photo.rows * photo.cols;
  if (totalArea <= 0) return null;
  const areaShare = quadArea(quad) / totalArea;
  if (areaShare >= FULL_FRAME_SHARE && isAxisAligned(quad)) return null;
  const borderCorners = quad.filter((p) => touchesBorder(p, photo.cols, photo.rows)).length;
  if (borderCorners >= 2 && areaShare < SHADOW_SPLIT_MAX_SHARE) return null;
  return warp(cv, photo, quad);
}

// Dominant small-angle skew (degrees, positive = clockwise in y-down image coords, matching OpenCV `getRotationMatrix2D`
// CCW correction angle) estimated from horizontal elongated text boxes. Returns 0 when the page is already level or the
// evidence is too sparse or inconsistent to rotate safely.
export function estimateSkewFromBoxes(boxes: readonly TextBox[]): number {
  const samples: { angle: number; weight: number }[] = [];
  for (const { corners } of boxes) {
    const [tl, tr, br, bl] = corners;
    const dx = (tr.x - tl.x + (br.x - bl.x)) / 2;
    const dy = (tr.y - tl.y + (br.y - bl.y)) / 2;
    const width = Math.hypot(dx, dy);
    const height = (Math.hypot(bl.x - tl.x, bl.y - tl.y) + Math.hypot(br.x - tr.x, br.y - tr.y)) / 2;
    if (width < 40 || height <= 0 || width < height * 2.2) continue;
    const angle = (Math.atan2(dy, dx) * 180) / Math.PI;
    if (Math.abs(angle) > MAX_CANDIDATE_ANGLE_DEG) continue;
    samples.push({ angle, weight: width });
  }
  if (samples.length < MIN_SKEW_BOXES) return 0;

  samples.sort((a, b) => a.angle - b.angle);
  const totalWeight = samples.reduce((sum, s) => sum + s.weight, 0);
  let cumulative = 0;
  let median = samples[0]!.angle;
  for (const s of samples) {
    cumulative += s.weight;
    if (cumulative >= totalWeight / 2) {
      median = s.angle;
      break;
    }
  }

  // Consistency check: weighted median absolute deviation from median must stay tight.
  const deviations = samples.map((s) => ({ dev: Math.abs(s.angle - median), weight: s.weight })).sort((a, b) => a.dev - b.dev);
  let devCum = 0;
  let mad = 0;
  for (const d of deviations) {
    devCum += d.weight;
    if (devCum >= totalWeight / 2) {
      mad = d.dev;
      break;
    }
  }
  if (mad > MAX_SKEW_MAD_DEG) return 0;

  // Weighted trimmed mean of inliers around the median for sub-degree accuracy.
  const inliers = samples.filter((s) => Math.abs(s.angle - median) <= Math.max(2, mad * 2));
  const inlierWeight = inliers.reduce((sum, s) => sum + s.weight, 0);
  const estimate = inlierWeight > 0 ? inliers.reduce((sum, s) => sum + s.angle * s.weight, 0) / inlierWeight : median;
  const abs = Math.abs(estimate);
  if (abs < MIN_SKEW_DEG || abs > MAX_SKEW_DEG) return 0;
  return estimate;
}

// Rotates `src` counter-clockwise by `angleDeg` (cancelling a clockwise skew of `angleDeg`), expanding canvas bounds so
// edge text is never cropped and replicating border pixels to avoid dark corner triangles.
export function deskewMat(cv: Cv, src: Mat, angleDeg: number): Mat {
  const rad = (Math.abs(angleDeg) * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const newW = Math.max(1, Math.ceil(src.cols * cos + src.rows * sin));
  const newH = Math.max(1, Math.ceil(src.rows * cos + src.cols * sin));
  const matrix = cv.getRotationMatrix2D(new cv.Point(src.cols / 2, src.rows / 2), angleDeg, 1);
  matrix.data64F[2] = (matrix.data64F[2] ?? 0) + (newW - src.cols) / 2;
  matrix.data64F[5] = (matrix.data64F[5] ?? 0) + (newH - src.rows) / 2;
  const out = new cv.Mat();
  try {
    cv.warpAffine(src, out, matrix, new cv.Size(newW, newH), cv.INTER_CUBIC, cv.BORDER_REPLICATE, new cv.Scalar());
    return out;
  } finally {
    matrix.delete();
  }
}

function quantileFromHistogram(hist: Uint32Array, total: number, q: number): number {
  if (total <= 0) return 0;
  const target = total * q;
  let sum = 0;
  for (let i = 0; i < 256; i += 1) {
    sum += hist[i] ?? 0;
    if (sum >= target) return i;
  }
  return 255;
}

// Smooth local paper background surface for a single-channel image: downscale, morphological close (bridges dark ink
// strokes without halo dips), Gaussian smooth, and upscale back to original size.
function estimateBackground(cv: Cv, channel: Mat): Mat {
  const maxSide = Math.max(channel.rows, channel.cols);
  const scale = Math.min(1, BG_ESTIMATE_MAX_SIDE / Math.max(1, maxSide));
  const smallW = Math.max(16, Math.round(channel.cols * scale));
  const smallH = Math.max(16, Math.round(channel.rows * scale));
  const small = new cv.Mat();
  const closed = new cv.Mat();
  const blurred = new cv.Mat();
  const kernel = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(15, 15));
  const bg = new cv.Mat();
  try {
    cv.resize(channel, small, new cv.Size(smallW, smallH), 0, 0, cv.INTER_AREA);
    cv.morphologyEx(small, closed, cv.MORPH_CLOSE, kernel);
    cv.GaussianBlur(closed, blurred, new cv.Size(15, 15), 0);
    cv.resize(blurred, bg, new cv.Size(channel.cols, channel.rows), 0, 0, cv.INTER_LINEAR);
    return bg;
  } finally {
    small.delete();
    closed.delete();
    blurred.delete();
    kernel.delete();
  }
}

// Illumination normalisation and contrast enhancement for shadowed, unevenly lit, or faint thermal / dot-matrix paper
// photos. Returns null when the input is already evenly lit and high contrast (screenshots, clean scans, well-lit
// photos) so clean inputs remain pixel-identical.
export function enhanceForOcr(cv: Cv, paper: Mat): Mat | null {
  const { rows, cols } = paper;
  if (rows < 32 || cols < 32) return null;

  const gray = new cv.Mat();
  cv.cvtColor(paper, gray, cv.COLOR_RGB2GRAY);
  let grayBg: Mat | null = null;
  try {
    grayBg = estimateBackground(cv, gray);
    const bgHist = new Uint32Array(256);
    const diffHist = new Uint32Array(256);
    const marginY = Math.floor(rows * 0.03);
    const marginX = Math.floor(cols * 0.03);
    let innerCount = 0;
    const grayData = gray.data;
    const bgData = grayBg.data;

    for (let y = marginY; y < rows - marginY; y += 1) {
      const rowOffset = y * cols;
      for (let x = marginX; x < cols - marginX; x += 1) {
        const idx = rowOffset + x;
        const b = bgData[idx] ?? 255;
        const g = grayData[idx] ?? 255;
        bgHist[b] = (bgHist[b] ?? 0) + 1;
        const diff = b > g ? b - g : 0;
        diffHist[diff] = (diffHist[diff] ?? 0) + 1;
        innerCount += 1;
      }
    }

    const bgP10 = quantileFromHistogram(bgHist, innerCount, 0.1);
    const bgP90 = quantileFromHistogram(bgHist, innerCount, 0.9);
    const bgSpread = bgP90 - bgP10;
    const p99Diff = quantileFromHistogram(diffHist, innerCount, 0.99);

    // Blank image, dark-mode screenshot (bright text on dark UI), or already clean high-contrast scan: keep untouched.
    if (p99Diff < 2 || bgP90 < DARK_MODE_BG_P90_MAX) return null;
    if (bgSpread < CLEAN_BG_SPREAD_MAX && bgP10 >= CLEAN_BG_P10_MIN && p99Diff >= CLEAN_INK_CONTRAST_MIN) return null;

    // Estimate per-channel illumination maps so uneven shadows and warm/cool colour casts both flatten cleanly.
    const channels = new cv.MatVector();
    const out = new cv.Mat(rows, cols, cv.CV_8UC3);
    const bgs: Mat[] = [];
    try {
      cv.split(paper, channels);
      for (let c = 0; c < 3; c += 1) {
        const ch = channels.get(c);
        try {
          bgs.push(estimateBackground(cv, ch));
        } finally {
          ch.delete();
        }
      }

      const src = paper.data;
      const dst = out.data;
      const bgR = bgs[0]!.data;
      const bgG = bgs[1]!.data;
      const bgB = bgs[2]!.data;
      const normDeficitHist = new Uint32Array(256);
      const pixelCount = rows * cols;
      // Measure ink contrast in the central interior (excluding outer 12% border where desk edges or rotated canvas
      // corner triangles sit, so border artefacts never mask genuinely faint print).
      const coreMarginY = Math.floor(rows * 0.12);
      const coreMarginX = Math.floor(cols * 0.12);
      let coreCount = 0;

      // Pass 1: multiplicative background division cancels cast shadows while restoring local ink contrast.
      for (let i = 0; i < pixelCount; i += 1) {
        const p = i * 3;
        const nr = Math.min(255, Math.round(((src[p] ?? 0) * TARGET_PAPER_WHITE) / Math.max(MIN_BG_FLOOR, bgR[i] ?? 255)));
        const ng = Math.min(255, Math.round(((src[p + 1] ?? 0) * TARGET_PAPER_WHITE) / Math.max(MIN_BG_FLOOR, bgG[i] ?? 255)));
        const nb = Math.min(255, Math.round(((src[p + 2] ?? 0) * TARGET_PAPER_WHITE) / Math.max(MIN_BG_FLOOR, bgB[i] ?? 255)));
        dst[p] = nr;
        dst[p + 1] = ng;
        dst[p + 2] = nb;

        const y = Math.floor(i / cols);
        const x = i - y * cols;
        if (y >= coreMarginY && y < rows - coreMarginY && x >= coreMarginX && x < cols - coreMarginX) {
          const lum = (nr * 77 + ng * 150 + nb * 29) >> 8;
          const deficit = TARGET_PAPER_WHITE > lum ? TARGET_PAPER_WHITE - lum : 0;
          normDeficitHist[deficit] = (normDeficitHist[deficit] ?? 0) + 1;
          coreCount += 1;
        }
      }

      // Pass 2: smooth contrast stretch only when normalized ink is genuinely faint (thermal / dot-matrix prints).
      const strongDeficit = quantileFromHistogram(normDeficitHist, coreCount, 0.995);
      if (strongDeficit >= MIN_VISIBLE_INK_DEFICIT && strongDeficit < FAINT_INK_STRETCH_THRESHOLD) {
        const whitePoint = TARGET_PAPER_WHITE - Math.max(3, Math.min(10, strongDeficit * 0.22));
        const blackPoint = Math.max(0, TARGET_PAPER_WHITE - strongDeficit * 1.15);
        const span = Math.max(4, whitePoint - blackPoint);
        const lut = new Uint8Array(256);
        for (let v = 0; v < 256; v += 1) {
          if (v >= whitePoint) lut[v] = 255;
          else if (v <= blackPoint) lut[v] = 16;
          else lut[v] = Math.round(16 + ((v - blackPoint) / span) * 239);
        }
        for (let j = 0; j < dst.length; j += 1) dst[j] = lut[dst[j] ?? 255] ?? 255;
      }

      return out;
    } finally {
      for (const bg of bgs) bg.delete();
      channels.delete();
    }
  } finally {
    grayBg?.delete();
    gray.delete();
  }
}

const VISION_MAX_SIDE = 2048;
const VISION_JPEG_QUALITY = 88;

let visionCvPromise: Promise<Cv> | null = null;
function visionCv(): Promise<Cv> {
  visionCvPromise ??= loadCv().catch((error: unknown) => {
    visionCvPromise = null;
    throw error;
  });
  return visionCvPromise;
}

// Prepares an uploaded photo for multimodal vision fallback (#482): applies EXIF orientation, crops/straightens the
// paper quad when a sheet stands out over a desk background (without applying destructive contrast filters), caps the
// long edge to `VISION_MAX_SIDE`, and encodes clean JPEG bytes.
export async function prepareImageForVision(bytes: Uint8Array): Promise<Uint8Array> {
  const cv = await visionCv();
  const photo = await decode(cv, bytes);
  const flat = flattenPaperForOcr(cv, photo) ?? photo;
  try {
    const { default: sharp } = await import('sharp');
    let pipeline = sharp(Buffer.from(flat.data), { raw: { width: flat.cols, height: flat.rows, channels: 3 } });
    if (Math.max(flat.cols, flat.rows) > VISION_MAX_SIDE) {
      pipeline = pipeline.resize({ width: VISION_MAX_SIDE, height: VISION_MAX_SIDE, fit: 'inside', withoutEnlargement: true });
    }
    const jpeg = await pipeline.jpeg({ quality: VISION_JPEG_QUALITY }).toBuffer();
    return new Uint8Array(jpeg);
  } finally {
    if (flat !== photo) flat.delete();
    photo.delete();
  }
}
