import { describe, expect, it } from 'vitest';
import sharp from 'sharp';
import {
  prepareModelImage,
  computeImageTelemetry,
  compareImages,
  renderFalseColorMap,
  renderDiffHeatmap,
  resolvePixelRect,
} from './imageTelemetry.js';

async function makePng(width, height, pixelFn) {
  const raw = Buffer.allocUnsafe(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixelFn(x, y, width, height);
      const p = (y * width + x) * 3;
      raw[p] = r;
      raw[p + 1] = g;
      raw[p + 2] = b;
    }
  }
  return sharp(raw, { raw: { width, height, channels: 3 } }).png().toBuffer();
}

describe('imageTelemetry — deterministic Layer 2 visual probes', () => {
  it('classifies low-key chiaroscuro vs washed-out flat exposure accurately', async () => {
    const lowKey = await makePng(120, 80, (x, y) => (x > 95 && y < 20 ? [255, 240, 200] : [20, 18, 16]));
    const washedOut = await makePng(120, 80, () => [118, 118, 120]);

    const lowStats = await computeImageTelemetry(lowKey);
    const washedStats = await computeImageTelemetry(washedOut);

    expect(lowStats.photometry.keyClass).toBe('low-key');
    expect(lowStats.photometry.meanLum).toBeLessThan(0.2);
    expect(lowStats.photometry.clippedPct).toBeGreaterThan(1);
    expect(lowStats.photometry.dynamicRangeStops).toBeGreaterThan(4);

    expect(washedStats.photometry.keyClass).toBe('washed-out');
    expect(washedStats.photometry.stdLum).toBeLessThan(0.01);
    expect(washedStats.photometry.zones.z5).toBeGreaterThan(95);
  });

  it('quantifies warm-left vs cool-right CIELAB color split', async () => {
    const split = await makePng(120, 80, (x, _y, w) => (x < w / 2 ? [220, 145, 55] : [45, 105, 195]));
    const stats = await computeImageTelemetry(split);

    expect(stats.color.warmPct).toBeGreaterThan(40);
    expect(stats.color.coolPct).toBeGreaterThan(40);
    expect(stats.color.leftRightSplit.leftMeanB).toBeGreaterThan(20);
    expect(stats.color.leftRightSplit.rightMeanB).toBeLessThan(-20);
    expect(stats.color.leftRightSplit.deltaB).toBeGreaterThan(45);
  });

  it('distinguishes sharp high-frequency detail from flat/blurry frames', async () => {
    const sharpImg = await makePng(120, 80, (x, y) => (((x >> 1) + (y >> 1)) % 2 === 0 ? [220, 220, 220] : [30, 30, 30]));
    const flatImg = await makePng(120, 80, () => [120, 120, 120]);

    const sharpStats = await computeImageTelemetry(sharpImg);
    const flatStats = await computeImageTelemetry(flatImg);

    expect(sharpStats.sharpness.laplacianVar).toBeGreaterThan(100);
    expect(sharpStats.sharpness.edgeDensityPct).toBeGreaterThan(30);
    expect(flatStats.sharpness.laplacianVar).toBe(0);
  });

  it('detects named-region edge contact and localized brightness delta vs frame', async () => {
    const spotlight = await makePng(200, 100, (x, y) => (
      x >= 80 && x < 120 && y >= 40 && y < 70 ? [230, 225, 210] : [22, 22, 24]
    ));

    const stats = await computeImageTelemetry(spotlight, {
      regions: [
        { name: 'compass', x: 0.4, y: 0.4, width: 0.2, height: 0.3 },
        { name: 'clipped_prop', x: 0, y: 0, width: 40, height: 20 },
      ],
    });

    expect(stats.regions).toHaveLength(2);
    const compass = stats.regions.find((r) => r.name === 'compass');
    const clippedProp = stats.regions.find((r) => r.name === 'clipped_prop');

    expect(compass.touchesEdge).toEqual([]);
    expect(compass.marginsPx).toEqual({ top: 40, bottom: 30, left: 80, right: 80 });
    expect(compass.vsFrameLumDelta).toBeGreaterThan(0.6);

    expect(clippedProp.touchesEdge).toEqual(['top', 'left']);
  });

  it('computes accurate pairwise SSIM, Wasserstein distance, and pinpoints changed 3x3 cells', async () => {
    const base = await makePng(120, 90, () => [40, 42, 45]);
    const edited = await makePng(120, 90, (x, y) => (x >= 80 && y >= 60 ? [210, 180, 120] : [40, 42, 45]));

    const identical = await compareImages(base, base);
    expect(identical.mae).toBe(0);
    expect(identical.ssim).toBeCloseTo(1, 3);
    expect(identical.histogramDistance.combined).toBe(0);

    const diff = await compareImages(edited, base);
    expect(diff.mae).toBeGreaterThan(0.05);
    expect(diff.luminanceDelta).toBeGreaterThan(0.05);
    expect(diff.histogramDistance.luminance).toBeGreaterThan(0.04);
    expect(diff.topChangedCells[0].cell).toBe('bottom-right');
    expect(diff.topChangedCells[0].lumDelta).toBeGreaterThan(0.4);
  });

  it('generates valid EL-Zone false-color and diff heatmap PNG overlays', async () => {
    const a = await makePng(90, 60, (x) => (x < 30 ? [5, 5, 5] : x < 60 ? [120, 120, 120] : [255, 255, 255]));
    const b = await makePng(90, 60, (x) => (x < 30 ? [5, 5, 5] : x < 60 ? [200, 90, 40] : [255, 255, 255]));

    const fc = await renderFalseColorMap(a);
    const fcMeta = await sharp(fc.buffer).metadata();
    expect(fc.mimeType).toBe('image/png');
    expect(fcMeta.width).toBe(90);
    expect(fcMeta.height).toBe(60);
    expect(fc.legend).toContain('Red:>=98.5%');

    const dm = await renderDiffHeatmap(a, b);
    const dmMeta = await sharp(dm.buffer).metadata();
    expect(dm.mimeType).toBe('image/png');
    expect(dmMeta.width).toBe(90);
    expect(dmMeta.height).toBe(60);
    expect(dm.maxDelta).toBeGreaterThan(0.2);
  });

  it('prepareModelImage preserves native bytes when small and crops cleanly when requested', async () => {
    const img = await makePng(100, 80, (x, y) => [x * 2, y * 3, 90]);
    const native = await prepareModelImage(img);
    expect(native.downscaled).toBe(false);
    expect(native.cropped).toBe(false);
    expect(native.buffer.equals(img)).toBe(true);

    const cropped = await prepareModelImage(img, { crop: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 } });
    expect(cropped.cropped).toBe(true);
    expect(cropped.width).toBe(50);
    expect(cropped.height).toBe(40);
    expect(cropped.originalWidth).toBe(100);
    expect(cropped.originalHeight).toBe(80);
  });

  it('resolvePixelRect handles both normalized and integer pixel rectangles safely', () => {
    expect(resolvePixelRect({ x: 0.1, y: 0.2, width: 0.5, height: 0.5 }, 200, 100))
      .toEqual({ left: 20, top: 20, width: 100, height: 50 });
    expect(resolvePixelRect({ x: 15, y: 10, width: 50, height: 40 }, 200, 100))
      .toEqual({ left: 15, top: 10, width: 50, height: 40 });
    expect(resolvePixelRect({ x: 0, y: 0, width: 0, height: 10 }, 200, 100)).toBeNull();
  });
});
