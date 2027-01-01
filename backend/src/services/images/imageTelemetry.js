/**
 * Deterministic visual telemetry, image preparation, and diagnostic overlays
 * backed by libvips (`sharp`). Gives multimodal models grounded measurements
 * (photometry, Ansel Adams zones, CIELAB color split, focus/noise, framing
 * margins, pairwise SSIM/Wasserstein diffs) alongside native pixels.
 */
import sharp from 'sharp';

export const DEFAULT_MAX_MODEL_BYTES = 4_200_000;
export const DEFAULT_MAX_MODEL_DIM = 3072;
export const DEFAULT_ANALYSIS_WIDTH = 640;
export const DEFAULT_OVERLAY_WIDTH = 960;

const CELL_NAMES = [
  'top-left', 'top-center', 'top-right',
  'mid-left', 'center', 'mid-right',
  'bottom-left', 'bottom-center', 'bottom-right',
];

const MIME_BY_FORMAT = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};

const round = (value, digits = 4) => {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
};

function srgbToLinear(c) {
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function rgbToLab(r8, g8, b8) {
  const r = srgbToLinear(r8 / 255);
  const g = srgbToLinear(g8 / 255);
  const b = srgbToLinear(b8 / 255);
  // sRGB D65 -> XYZ
  const x = (r * 0.4124564 + g * 0.3575761 + b * 0.1804375) / 0.95047;
  const y = (r * 0.2126729 + g * 0.7151522 + b * 0.0721750);
  const z = (r * 0.0193339 + g * 0.1191920 + b * 0.9503041) / 1.08883;
  const f = (t) => (t > 0.008856 ? Math.cbrt(t) : (7.787 * t) + (16 / 116));
  const fx = f(x);
  const fy = f(y);
  const fz = f(z);
  return {
    L: (116 * fy) - 16,
    a: 500 * (fx - fy),
    b: 200 * (fy - fz),
  };
}

/**
 * Resolve a crop or region box specified either in normalized coordinates
 * (all values in [0..1], with width/height > 0) or integer pixel coordinates.
 */
export function resolvePixelRect(box, imgWidth, imgHeight) {
  if (!box || typeof box !== 'object') return null;
  const rawX = Number(box.x ?? 0);
  const rawY = Number(box.y ?? 0);
  const rawW = Number(box.width ?? box.w ?? 0);
  const rawH = Number(box.height ?? box.h ?? 0);
  if (![rawX, rawY, rawW, rawH].every(Number.isFinite) || rawW <= 0 || rawH <= 0) {
    return null;
  }
  const normalized = rawX >= 0 && rawY >= 0 && rawW <= 1 && rawH <= 1 && (rawX + rawW) <= 1.0001 && (rawY + rawH) <= 1.0001;
  const left = Math.max(0, Math.min(imgWidth - 1, Math.round(normalized ? rawX * imgWidth : rawX)));
  const top = Math.max(0, Math.min(imgHeight - 1, Math.round(normalized ? rawY * imgHeight : rawY)));
  const width = Math.max(1, Math.min(imgWidth - left, Math.round(normalized ? rawW * imgWidth : rawW)));
  const height = Math.max(1, Math.min(imgHeight - top, Math.round(normalized ? rawH * imgHeight : rawH)));
  return { left, top, width, height };
}

function percentileFromHist(hist, total, p) {
  const target = Math.min(total - 1, Math.max(0, Math.floor(p * total)));
  let acc = 0;
  for (let i = 0; i < hist.length; i++) {
    acc += hist[i];
    if (acc > target) return i / (hist.length - 1);
  }
  return 1;
}

function wasserstein1D(histA, totalA, histB, totalB) {
  const bins = histA.length;
  let cdfA = 0;
  let cdfB = 0;
  let dist = 0;
  for (let i = 0; i < bins; i++) {
    cdfA += histA[i] / totalA;
    cdfB += histB[i] / totalB;
    dist += Math.abs(cdfA - cdfB);
  }
  return dist / bins;
}

async function decodeRgbGrid(buffer, maxWidth = DEFAULT_ANALYSIS_WIDTH, exactSize = null) {
  const meta = await sharp(buffer).metadata();
  const origW = meta.width || 1;
  const origH = meta.height || 1;
  let pipeline = sharp(buffer).rotate().removeAlpha().toColorspace('srgb');
  if (exactSize) {
    pipeline = pipeline.resize(exactSize.width, exactSize.height, { fit: 'fill', kernel: 'lanczos3' });
  } else if (origW > maxWidth) {
    pipeline = pipeline.resize(maxWidth, null, { fit: 'inside', withoutEnlargement: true });
  }
  const { data, info } = await pipeline.raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height, meta };
}

/**
 * Prepare an image buffer for direct multimodal model consumption:
 * - Applies optional lossless crop
 * - Preserves original bytes verbatim when already within provider byte & dimension limits
 * - Downscales / re-encodes cleanly when oversized
 */
export async function prepareModelImage(buffer, {
  maxBytes = DEFAULT_MAX_MODEL_BYTES,
  maxDimension = DEFAULT_MAX_MODEL_DIM,
  crop = null,
} = {}) {
  const meta = await sharp(buffer).metadata();
  const originalWidth = meta.width || 1;
  const originalHeight = meta.height || 1;
  const origFormat = (meta.format || 'png').toLowerCase();
  const origMime = MIME_BY_FORMAT[origFormat] || 'image/png';

  const cropRect = crop ? resolvePixelRect(crop, originalWidth, originalHeight) : null;
  const needsCrop = Boolean(cropRect);
  const needsResize = !needsCrop && (originalWidth > maxDimension || originalHeight > maxDimension);
  const supportedDirect = ['image/png', 'image/jpeg', 'image/webp'].includes(origMime);

  if (!needsCrop && !needsResize && supportedDirect && buffer.length <= maxBytes) {
    return {
      buffer,
      base64: buffer.toString('base64'),
      mimeType: origMime,
      width: originalWidth,
      height: originalHeight,
      originalWidth,
      originalHeight,
      downscaled: false,
      cropped: false,
      cropRect: null,
    };
  }

  const workingW = cropRect ? cropRect.width : originalWidth;
  const workingH = cropRect ? cropRect.height : originalHeight;
  let targetDim = Math.min(maxDimension, Math.max(workingW, workingH));
  let downscaled = workingW > maxDimension || workingH > maxDimension;

  // Prefer lossless PNG when it fits; fall back to high-quality JPEG if over provider byte limit.
  const renderCandidate = async (dim, asJpeg, quality = 90) => {
    let p = sharp(buffer).rotate();
    if (cropRect) p = p.extract(cropRect);
    if (workingW > dim || workingH > dim) {
      p = p.resize(dim, dim, { fit: 'inside', withoutEnlargement: true });
    }
    p = asJpeg
      ? p.flatten({ background: { r: 0, g: 0, b: 0 } }).jpeg({ quality, mozjpeg: true })
      : p.png({ compressionLevel: 6 });
    const { data, info } = await p.toBuffer({ resolveWithObject: true });
    return { data, width: info.width, height: info.height, mimeType: asJpeg ? 'image/jpeg' : 'image/png' };
  };

  let out = await renderCandidate(targetDim, false);
  if (out.data.length > maxBytes) {
    out = await renderCandidate(targetDim, true, 90);
  }
  while (out.data.length > maxBytes && targetDim > 640) {
    targetDim = Math.round(targetDim * 0.78);
    downscaled = true;
    out = await renderCandidate(targetDim, true, 85);
  }

  return {
    buffer: out.data,
    base64: out.data.toString('base64'),
    mimeType: out.mimeType,
    width: out.width,
    height: out.height,
    originalWidth,
    originalHeight,
    downscaled,
    cropped: needsCrop,
    cropRect,
  };
}

function classifyKey(meanLum, p05, p50, stdLum) {
  if (p05 > 0.14 && stdLum < 0.14) return 'washed-out';
  if (meanLum < 0.28 && p50 < 0.24) return 'low-key';
  if (meanLum > 0.65 && p50 > 0.62) return 'high-key';
  return 'mid-key';
}

function scanPhotometryAndColor(data, width, height) {
  const total = width * height;
  const lum = new Float32Array(total);
  const labB = new Float32Array(total);
  const lumHist = new Uint32Array(256);
  const zoneCounts = new Uint32Array(11);

  let sumLum = 0;
  let sumLumSq = 0;
  let clipped = 0;
  let crushed = 0;
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let sumL = 0;
  let sumA = 0;
  let sumLabB = 0;
  let sumChroma = 0;
  let warmCount = 0;
  let coolCount = 0;
  let leftB = 0;
  let leftCount = 0;
  let rightB = 0;
  let rightCount = 0;
  const midX = width >> 1;

  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    for (let x = 0; x < width; x++) {
      const idx = rowOff + x;
      const p = idx * 3;
      const r = data[p];
      const g = data[p + 1];
      const b = data[p + 2];

      const yVal = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
      lum[idx] = yVal;
      sumLum += yVal;
      sumLumSq += yVal * yVal;
      lumHist[Math.min(255, Math.max(0, Math.round(yVal * 255)))]++;
      zoneCounts[Math.min(10, Math.floor(yVal * 10.9999))]++;

      if (yVal >= 0.985 || r >= 252 || g >= 252 || b >= 252) clipped++;
      if (yVal <= 0.015) crushed++;

      sumR += r;
      sumG += g;
      sumB += b;

      const lab = rgbToLab(r, g, b);
      labB[idx] = lab.b;
      sumL += lab.L;
      sumA += lab.a;
      sumLabB += lab.b;
      sumChroma += Math.hypot(lab.a, lab.b);
      if (lab.b > 6) warmCount++;
      else if (lab.b < -6) coolCount++;

      if (x < midX) {
        leftB += lab.b;
        leftCount++;
      } else {
        rightB += lab.b;
        rightCount++;
      }
    }
  }

  const meanLum = sumLum / total;
  const stdLum = Math.sqrt(Math.max(0, (sumLumSq / total) - (meanLum * meanLum)));
  const p01 = percentileFromHist(lumHist, total, 0.01);
  const p05 = percentileFromHist(lumHist, total, 0.05);
  const p10 = percentileFromHist(lumHist, total, 0.10);
  const p25 = percentileFromHist(lumHist, total, 0.25);
  const p50 = percentileFromHist(lumHist, total, 0.50);
  const p75 = percentileFromHist(lumHist, total, 0.75);
  const p90 = percentileFromHist(lumHist, total, 0.90);
  const p95 = percentileFromHist(lumHist, total, 0.95);
  const p99 = percentileFromHist(lumHist, total, 0.99);

  const p01Lin = Math.max(srgbToLinear(p01), 1e-4);
  const p99Lin = Math.max(srgbToLinear(p99), 1e-4);
  const dynamicRangeStops = Math.max(0, Math.log2(p99Lin / p01Lin));
  const zones = {};
  for (let z = 0; z <= 10; z++) {
    zones[`z${z}`] = round((zoneCounts[z] / total) * 100, 1);
  }
  const leftMeanB = leftCount > 0 ? leftB / leftCount : 0;
  const rightMeanB = rightCount > 0 ? rightB / rightCount : 0;

  return {
    lum,
    labB,
    meanLum,
    photometry: {
      keyClass: classifyKey(meanLum, p05, p50, stdLum),
      meanLum: round(meanLum, 4),
      stdLum: round(stdLum, 4),
      dynamicRangeStops: round(dynamicRangeStops, 2),
      clippedPct: round((clipped / total) * 100, 2),
      crushedPct: round((crushed / total) * 100, 2),
      percentiles: {
        p01: round(p01, 3),
        p05: round(p05, 3),
        p10: round(p10, 3),
        p25: round(p25, 3),
        p50: round(p50, 3),
        p75: round(p75, 3),
        p90: round(p90, 3),
        p95: round(p95, 3),
        p99: round(p99, 3),
      },
      zones,
    },
    color: {
      meanRgb: [round(sumR / total, 1), round(sumG / total, 1), round(sumB / total, 1)],
      meanLab: { L: round(sumL / total, 2), a: round(sumA / total, 2), b: round(sumLabB / total, 2) },
      meanChroma: round(sumChroma / total, 2),
      warmPct: round((warmCount / total) * 100, 1),
      coolPct: round((coolCount / total) * 100, 1),
      neutralPct: round(((total - warmCount - coolCount) / total) * 100, 1),
      leftRightSplit: {
        leftMeanB: round(leftMeanB, 2),
        rightMeanB: round(rightMeanB, 2),
        deltaB: round(leftMeanB - rightMeanB, 2),
      },
    },
  };
}

function computeSharpnessAndNoise(lum, width, height) {
  const lapAbs = new Float32Array(width * height);
  let lapSum = 0;
  let lapSqSum = 0;
  let edgePixels = 0;
  let innerCount = 0;
  const smoothResiduals = [];

  for (let y = 1; y < height - 1; y++) {
    const rowOff = y * width;
    for (let x = 1; x < width - 1; x++) {
      const idx = rowOff + x;
      const l = lum[idx - 1];
      const r = lum[idx + 1];
      const u = lum[idx - width];
      const d = lum[idx + width];
      const lap = (4 * lum[idx]) - l - r - u - d;
      lapSum += lap;
      lapSqSum += lap * lap;
      lapAbs[idx] = Math.abs(lap);
      innerCount++;

      const grad = Math.hypot(r - l, d - u);
      if (grad > 0.08) edgePixels++;
      else if (((x + y) & 3) === 0) smoothResiduals.push(Math.abs(lap));
    }
  }

  const lapMean = innerCount > 0 ? lapSum / innerCount : 0;
  const laplacianVar = innerCount > 0 ? Math.max(0, (lapSqSum / innerCount) - (lapMean * lapMean)) : 0;
  const edgeDensityPct = innerCount > 0 ? (edgePixels / innerCount) * 100 : 0;

  let estimatedNoiseFloor = 0;
  if (smoothResiduals.length > 0) {
    smoothResiduals.sort((a, b) => a - b);
    estimatedNoiseFloor = smoothResiduals[Math.floor(smoothResiduals.length * 0.5)] * 1.4826;
  }

  return {
    lapAbs,
    sharpness: {
      laplacianVar: round(laplacianVar * 1000, 4),
      edgeDensityPct: round(edgeDensityPct, 2),
      estimatedNoiseFloor: round(estimatedNoiseFloor * 100, 3),
    },
  };
}

function computeGrid3x3(lum, labB, lapAbs, width, height) {
  const grid3x3 = {};
  for (let gy = 0; gy < 3; gy++) {
    const y0 = Math.floor((gy * height) / 3);
    const y1 = Math.floor(((gy + 1) * height) / 3);
    for (let gx = 0; gx < 3; gx++) {
      const x0 = Math.floor((gx * width) / 3);
      const x1 = Math.floor(((gx + 1) * width) / 3);
      const cellHist = new Uint32Array(256);
      let cLum = 0;
      let cB = 0;
      let cLap = 0;
      let cCount = 0;
      for (let y = y0; y < y1; y++) {
        const ro = y * width;
        for (let x = x0; x < x1; x++) {
          const i = ro + x;
          const v = lum[i];
          cLum += v;
          cB += labB[i];
          cLap += lapAbs[i];
          cellHist[Math.min(255, Math.round(v * 255))]++;
          cCount++;
        }
      }
      const n = Math.max(1, cCount);
      grid3x3[CELL_NAMES[gy * 3 + gx]] = {
        meanLum: round(cLum / n, 3),
        p95Lum: round(percentileFromHist(cellHist, n, 0.95), 3),
        meanB: round(cB / n, 2),
        sharpness: round((cLap / n) * 100, 3),
      };
    }
  }
  return grid3x3;
}

function computeFramingBorders(lum, lapAbs, width, height) {
  const stripY = Math.max(2, Math.round(height * 0.03));
  const stripX = Math.max(2, Math.round(width * 0.03));
  const measureStrip = (x0, y0, x1, y1) => {
    let sLum = 0;
    let sEdge = 0;
    let count = 0;
    for (let y = y0; y < y1; y++) {
      const ro = y * width;
      for (let x = x0; x < x1; x++) {
        const i = ro + x;
        sLum += lum[i];
        if (lapAbs[i] > 0.06) sEdge++;
        count++;
      }
    }
    const n = Math.max(1, count);
    return { meanLum: round(sLum / n, 3), edgePct: round((sEdge / n) * 100, 2) };
  };

  const borders = {
    top: measureStrip(0, 0, width, stripY),
    bottom: measureStrip(0, height - stripY, width, height),
    left: measureStrip(0, 0, stripX, height),
    right: measureStrip(width - stripX, 0, width, height),
  };
  const interior = measureStrip(stripX, stripY, Math.max(stripX + 1, width - stripX), Math.max(stripY + 1, height - stripY));
  const edgeContactAlerts = Object.entries(borders)
    .filter(([, b]) => b.edgePct > Math.max(8.0, interior.edgePct * 1.15))
    .map(([side]) => side);

  return { borders, interiorEdgePct: interior.edgePct, edgeContactAlerts };
}

function computeRegionStats(regions, { lum, labB, lapAbs, width, height, origW, origH, meanLum }) {
  if (!Array.isArray(regions) || regions.length === 0) return [];
  const regionStats = [];
  const sx = width / origW;
  const sy = height / origH;
  for (const region of regions.slice(0, 12)) {
    const rect = resolvePixelRect(region, origW, origH);
    if (!rect) continue;
    const gx0 = Math.max(0, Math.min(width - 1, Math.floor(rect.left * sx)));
    const gy0 = Math.max(0, Math.min(height - 1, Math.floor(rect.top * sy)));
    const gx1 = Math.max(gx0 + 1, Math.min(width, Math.ceil((rect.left + rect.width) * sx)));
    const gy1 = Math.max(gy0 + 1, Math.min(height, Math.ceil((rect.top + rect.height) * sy)));
    const rHist = new Uint32Array(256);
    let rLum = 0;
    let rClip = 0;
    let rLap = 0;
    let rLabB = 0;
    let rCount = 0;
    for (let y = gy0; y < gy1; y++) {
      const ro = y * width;
      for (let x = gx0; x < gx1; x++) {
        const i = ro + x;
        const v = lum[i];
        rLum += v;
        if (v >= 0.985) rClip++;
        rLap += lapAbs[i];
        rLabB += labB[i];
        rHist[Math.min(255, Math.round(v * 255))]++;
        rCount++;
      }
    }
    const n = Math.max(1, rCount);
    const marginsPx = {
      top: rect.top,
      bottom: Math.max(0, origH - (rect.top + rect.height)),
      left: rect.left,
      right: Math.max(0, origW - (rect.left + rect.width)),
    };
    const regionMeanLum = rLum / n;
    regionStats.push({
      name: String(region.name || `region_${regionStats.length + 1}`),
      pixelRect: rect,
      marginsPx,
      touchesEdge: Object.entries(marginsPx).filter(([, px]) => px <= 2).map(([side]) => side),
      meanLum: round(regionMeanLum, 3),
      p95Lum: round(percentileFromHist(rHist, n, 0.95), 3),
      clippedPct: round((rClip / n) * 100, 2),
      meanB: round(rLabB / n, 2),
      sharpness: round((rLap / n) * 100, 3),
      vsFrameLumDelta: round(regionMeanLum - meanLum, 3),
    });
  }
  return regionStats;
}

/**
 * Compute comprehensive deterministic visual telemetry on an image buffer.
 */
export async function computeImageTelemetry(buffer, {
  regions = [],
  maxAnalysisWidth = DEFAULT_ANALYSIS_WIDTH,
} = {}) {
  const { data, width, height, meta } = await decodeRgbGrid(buffer, maxAnalysisWidth);
  const origW = meta.width || width;
  const origH = meta.height || height;

  const { lum, labB, meanLum, photometry, color } = scanPhotometryAndColor(data, width, height);
  const { lapAbs, sharpness } = computeSharpnessAndNoise(lum, width, height);
  const grid3x3 = computeGrid3x3(lum, labB, lapAbs, width, height);
  const framing = computeFramingBorders(lum, lapAbs, width, height);
  const regionStats = computeRegionStats(regions, { lum, labB, lapAbs, width, height, origW, origH, meanLum });

  return {
    dimensions: {
      width: origW,
      height: origH,
      aspectRatio: round(origW / Math.max(1, origH), 3),
      format: meta.format || 'unknown',
      channels: meta.channels || 3,
      hasAlpha: Boolean(meta.hasAlpha),
      bytes: buffer.length,
    },
    photometry,
    color,
    sharpness,
    grid3x3,
    framing,
    ...(regionStats.length > 0 ? { regions: regionStats } : {}),
  };
}

/**
 * Deterministic pairwise comparison between two images (e.g., Pass N vs Pass N-1,
 * or Render vs Film Reference). Computes MAE, RMSE, PSNR, SSIM, luminance/color
 * deltas, 1D Wasserstein histogram distances, and most-changed 3x3 cells.
 */
export async function compareImages(primaryBuffer, referenceBuffer, {
  maxAnalysisWidth = DEFAULT_ANALYSIS_WIDTH,
} = {}) {
  const a = await decodeRgbGrid(primaryBuffer, maxAnalysisWidth);
  const b = await decodeRgbGrid(referenceBuffer, maxAnalysisWidth, { width: a.width, height: a.height });
  const { width, height } = a;
  const total = width * height;

  const BINS = 64;
  const histLumA = new Uint32Array(BINS);
  const histLumB = new Uint32Array(BINS);
  const histAA = new Uint32Array(BINS);
  const histAB = new Uint32Array(BINS);
  const histBA = new Uint32Array(BINS);
  const histBB = new Uint32Array(BINS);

  let absDiffSum = 0;
  let sqDiffSum = 0;
  let sumLumA = 0;
  let sumLumB = 0;
  let sumLumASq = 0;
  let sumLumBSq = 0;
  let sumLumAB = 0;
  let sumLabAA = 0;
  let sumLabAB = 0;
  let sumLabBA = 0;
  let sumLabBB = 0;

  const cellDiff = new Float64Array(9);
  const cellLumDelta = new Float64Array(9);
  const cellCount = new Uint32Array(9);

  const clampBin = (val, min, max) => Math.min(BINS - 1, Math.max(0, Math.floor(((val - min) / (max - min)) * (BINS - 1))));

  for (let y = 0; y < height; y++) {
    const gy = Math.min(2, Math.floor((y * 3) / height));
    const ro = y * width;
    for (let x = 0; x < width; x++) {
      const gx = Math.min(2, Math.floor((x * 3) / width));
      const cIdx = gy * 3 + gx;
      const idx = ro + x;
      const p = idx * 3;

      const rA = a.data[p];
      const gA = a.data[p + 1];
      const bA = a.data[p + 2];
      const rB = b.data[p];
      const gB = b.data[p + 1];
      const bB = b.data[p + 2];

      const dR = Math.abs(rA - rB) / 255;
      const dG = Math.abs(gA - gB) / 255;
      const dB = Math.abs(bA - bB) / 255;
      const pixMae = (dR + dG + dB) / 3;
      absDiffSum += pixMae;
      sqDiffSum += (dR * dR + dG * dG + dB * dB) / 3;

      const lA = (0.2126 * rA + 0.7152 * gA + 0.0722 * bA) / 255;
      const lB = (0.2126 * rB + 0.7152 * gB + 0.0722 * bB) / 255;
      sumLumA += lA;
      sumLumB += lB;
      sumLumASq += lA * lA;
      sumLumBSq += lB * lB;
      sumLumAB += lA * lB;

      cellDiff[cIdx] += pixMae;
      cellLumDelta[cIdx] += (lA - lB);
      cellCount[cIdx]++;

      const labA = rgbToLab(rA, gA, bA);
      const labB = rgbToLab(rB, gB, bB);
      sumLabAA += labA.a;
      sumLabAB += labB.a;
      sumLabBA += labA.b;
      sumLabBB += labB.b;

      histLumA[clampBin(lA, 0, 1)]++;
      histLumB[clampBin(lB, 0, 1)]++;
      histAA[clampBin(labA.a, -100, 100)]++;
      histAB[clampBin(labB.a, -100, 100)]++;
      histBA[clampBin(labA.b, -100, 100)]++;
      histBB[clampBin(labB.b, -100, 100)]++;
    }
  }

  const mae = absDiffSum / total;
  const mse = sqDiffSum / total;
  const rmse = Math.sqrt(mse);
  const psnrDb = mse <= 1e-12 ? 99.99 : Math.min(99.99, 10 * Math.log10(1 / mse));

  const muA = sumLumA / total;
  const muB = sumLumB / total;
  const varA = Math.max(0, (sumLumASq / total) - (muA * muA));
  const varB = Math.max(0, (sumLumBSq / total) - (muB * muB));
  const covAB = (sumLumAB / total) - (muA * muB);
  const C1 = 0.01 * 0.01;
  const C2 = 0.03 * 0.03;
  const ssim = ((2 * muA * muB + C1) * (2 * covAB + C2)) / ((muA * muA + muB * muB + C1) * (varA + varB + C2));

  const lumEMD = wasserstein1D(histLumA, total, histLumB, total);
  const aEMD = wasserstein1D(histAA, total, histAB, total);
  const bEMD = wasserstein1D(histBA, total, histBB, total);

  const changedCells = CELL_NAMES.map((cell, i) => ({
    cell,
    mae: round(cellDiff[i] / Math.max(1, cellCount[i]), 4),
    lumDelta: round(cellLumDelta[i] / Math.max(1, cellCount[i]), 4),
  })).sort((x, y) => y.mae - x.mae).slice(0, 3);

  return {
    mae: round(mae, 4),
    rmse: round(rmse, 4),
    psnrDb: round(psnrDb, 2),
    ssim: round(ssim, 4),
    luminanceDelta: round(muA - muB, 4),
    contrastDelta: round(Math.sqrt(varA) - Math.sqrt(varB), 4),
    warmthDeltaB: round((sumLabBA - sumLabBB) / total, 2),
    tintDeltaA: round((sumLabAA - sumLabAB) / total, 2),
    histogramDistance: {
      luminance: round(lumEMD, 4),
      labA: round(aEMD, 4),
      labB: round(bEMD, 4),
      combined: round((lumEMD + aEMD + bEMD) / 3, 4),
    },
    topChangedCells: changedCells,
  };
}

/**
 * Generate a cinema EL-Zone / IRE false-color exposure map PNG buffer.
 */
export async function renderFalseColorMap(buffer, { maxWidth = DEFAULT_OVERLAY_WIDTH } = {}) {
  const { data, width, height } = await decodeRgbGrid(buffer, maxWidth);
  const out = Buffer.allocUnsafe(width * height * 3);

  for (let i = 0, p = 0; i < width * height; i++, p += 3) {
    const r = data[p];
    const g = data[p + 1];
    const b = data[p + 2];
    const y = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;

    let cr; let cg; let cb;
    if (y >= 0.985 || r >= 252 || g >= 252 || b >= 252) {
      cr = 238; cg = 28; cb = 36;      // Hard clip >= 98.5% -> Red
    } else if (y >= 0.90) {
      cr = 248; cg = 130; cb = 26;     // Near clip 90-98.5% -> Orange
    } else if (y >= 0.75) {
      cr = 245; cg = 216; cb = 46;     // Bright highlight 75-90% -> Yellow
    } else if (y >= 0.55) {
      cr = 172; cg = 172; cb = 176;    // High midtone 55-75% -> Light Gray
    } else if (y >= 0.40) {
      cr = 52; cg = 196; cb = 86;      // Middle gray 40-55% -> Cinema Green
    } else if (y >= 0.25) {
      cr = 90; cg = 90; cb = 96;       // Low midtone 25-40% -> Dark Gray
    } else if (y >= 0.10) {
      cr = 24; cg = 178; cb = 212;     // Shadow 10-25% -> Cyan
    } else if (y >= 0.02) {
      cr = 26; cg = 78; cb = 196;      // Deep shadow 2-10% -> Navy Blue
    } else {
      cr = 78; cg = 22; cb = 130;      // Crushed < 2% -> Violet
    }
    out[p] = cr;
    out[p + 1] = cg;
    out[p + 2] = cb;
  }

  const pngBuffer = await sharp(out, { raw: { width, height, channels: 3 } })
    .png({ compressionLevel: 6 })
    .toBuffer();

  return {
    buffer: pngBuffer,
    base64: pngBuffer.toString('base64'),
    mimeType: 'image/png',
    width,
    height,
    legend: 'Violet:<2% crushed | Blue:2-10% deep shadow | Cyan:10-25% shadow | DarkGray:25-40% | Green:40-55% mid-gray | LightGray:55-75% | Yellow:75-90% bright | Orange:90-98.5% near-clip | Red:>=98.5% clipped',
  };
}

/**
 * Generate a perceptual pixel-diff heatmap PNG comparing primaryBuffer against referenceBuffer.
 */
export async function renderDiffHeatmap(primaryBuffer, referenceBuffer, { maxWidth = DEFAULT_OVERLAY_WIDTH } = {}) {
  const a = await decodeRgbGrid(primaryBuffer, maxWidth);
  const b = await decodeRgbGrid(referenceBuffer, maxWidth, { width: a.width, height: a.height });
  const { width, height } = a;
  const out = Buffer.allocUnsafe(width * height * 3);

  let maxDelta = 0;
  let sumDelta = 0;

  for (let i = 0, p = 0; i < width * height; i++, p += 3) {
    const d = (Math.abs(a.data[p] - b.data[p]) + Math.abs(a.data[p + 1] - b.data[p + 1]) + Math.abs(a.data[p + 2] - b.data[p + 2])) / (3 * 255);
    if (d > maxDelta) maxDelta = d;
    sumDelta += d;

    const baseGray = (0.2126 * a.data[p] + 0.7152 * a.data[p + 1] + 0.0722 * a.data[p + 2]) * 0.28;
    // Boost subtle changes for visual clarity
    const t = Math.min(1, (d * 3.0) ** 0.65);
    // Magma-inspired ramp: black -> purple -> crimson -> orange -> bright yellow
    const hr = Math.min(255, Math.round(255 * Math.min(1, t * 1.9)));
    const hg = Math.min(255, Math.round(255 * Math.max(0, (t - 0.35) * 1.55)));
    const hb = Math.min(255, Math.round(255 * Math.sin(t * Math.PI) * 0.7));

    out[p] = Math.min(255, Math.round(baseGray * (1 - t * 0.75) + hr * t));
    out[p + 1] = Math.min(255, Math.round(baseGray * (1 - t * 0.75) + hg * t));
    out[p + 2] = Math.min(255, Math.round(baseGray * (1 - t * 0.75) + hb * t));
  }

  const pngBuffer = await sharp(out, { raw: { width, height, channels: 3 } })
    .png({ compressionLevel: 6 })
    .toBuffer();

  return {
    buffer: pngBuffer,
    base64: pngBuffer.toString('base64'),
    mimeType: 'image/png',
    width,
    height,
    maxDelta: round(maxDelta, 4),
    meanDelta: round(sumDelta / Math.max(1, width * height), 4),
    legend: 'Dark grayscale: unchanged | Purple/Red: moderate delta | Orange/Yellow: large pixel change',
  };
}
