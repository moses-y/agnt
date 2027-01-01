import { describe, expect, it, afterAll } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { mediaTools } from './tools/mediaTools.js';
import {
  captureComputerImages,
  clearEphemeralModelImages,
  appendComputerImages,
  observationImages,
} from '../computerUse/observationImages.js';
import { createLlmAdapter } from './llmAdapters.js';

const tempFiles = [];

async function writeTempPng(name, width, height, pixelFn) {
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
  const filePath = path.join(os.tmpdir(), `agnt-view-image-${Date.now()}-${name}.png`);
  await sharp(raw, { raw: { width, height, channels: 3 } }).png().toFile(filePath);
  tempFiles.push(filePath);
  return filePath;
}

afterAll(async () => {
  await Promise.all(tempFiles.map((f) => fs.unlink(f).catch(() => {})));
});

describe('view_image — Layer 1 direct multi-image context + Layer 2 telemetry', () => {
  it('inspects two images side-by-side with telemetry, EL-Zone false color, and diff heatmap', async () => {
    const passA = await writeTempPng('pass-a', 120, 80, (x) => (x < 60 ? [200, 120, 40] : [25, 45, 95]));
    const passB = await writeTempPng('pass-b', 120, 80, (x) => (x < 60 ? [110, 90, 60] : [25, 45, 95]));

    const rawResult = await mediaTools.view_image.execute({
      images: [
        { source: passA, label: 'Pass 19' },
        { source: passB, label: 'Pass 18' },
      ],
      falseColor: true,
      diffMap: true,
      regions: [{ name: 'warm_half', x: 0, y: 0, width: 0.5, height: 1.0 }],
    }, null, {});

    const context = {};
    const stripped = captureComputerImages(rawResult, 'view_image', 'call-view-1', context);
    const parsed = JSON.parse(stripped);

    expect(parsed.success).toBe(true);
    expect(parsed.count).toBe(2);
    expect(parsed.modelImages).toBeUndefined();
    expect(parsed.modelImageCount).toBe(4); // Pass 19, Pass 18, False Color, Diff Heatmap
    expect(context.computerImages).toHaveLength(4);
    expect(context.computerImages.every((img) => img.kind === 'view_image' && img.toolCallId === 'call-view-1')).toBe(true);

    expect(parsed.images[0].telemetry.color.leftRightSplit.deltaB).toBeGreaterThan(30);
    expect(parsed.images[0].telemetry.regions[0].name).toBe('warm_half');
    expect(parsed.comparison.primaryLabel).toBe('Pass 19');
    expect(parsed.comparison.referenceLabel).toBe('Pass 18');
    expect(parsed.comparison.mae).toBeGreaterThan(0.05);
    expect(parsed.overlays.map((o) => o.type)).toEqual(['false_color_el_zone', 'diff_heatmap']);
    // Base64 image data must never leak into the JSON text returned to history
    expect(stripped).not.toContain(context.computerImages[0].data);
  });

  it('supports telemetry-only mode without injecting pixels into context', async () => {
    const file = await writeTempPng('telemetry-only', 80, 60, () => [35, 35, 40]);
    const rawResult = await mediaTools.view_image.execute({
      image: file,
      includePixels: false,
    }, null, {});
    const context = {};
    const stripped = captureComputerImages(rawResult, 'view_image', 'call-tel', context);
    const parsed = JSON.parse(stripped);

    expect(parsed.success).toBe(true);
    expect(parsed.modelImageCount).toBe(0);
    expect(context.computerImages).toEqual([]);
    expect(parsed.images[0].telemetry.photometry.keyClass).toBe('low-key');
  });

  it('evicts previous-round view_image pixels while retaining current-round eager calls and computer screenshots', async () => {
    const file = await writeTempPng('lifecycle', 40, 40, () => [90, 90, 90]);
    const raw1 = await mediaTools.view_image.execute({ image: file }, null, {});
    const raw2 = await mediaTools.view_image.execute({ image: file }, null, {});
    const context = {};

    captureComputerImages(raw1, 'view_image', 'round-1-call', context);
    captureComputerImages(raw2, 'view_image', 'round-2-eager', context);
    expect(context.computerImages).toHaveLength(2);

    // Round 2 starts with round-2-eager in its toolCalls: round-1-call is evicted, round-2-eager survives
    clearEphemeralModelImages(context, new Set(['round-2-eager']));
    expect(context.computerImages).toHaveLength(1);
    expect(context.computerImages[0].toolCallId).toBe('round-2-eager');

    // Round 3 runs unrelated tools: round-2-eager is evicted
    clearEphemeralModelImages(context, new Set(['edit-file-3']));
    expect(context.computerImages).toHaveLength(0);

    // Computer screenshots are NOT evicted by clearEphemeralModelImages
    const tinyPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9ZdU0v8AAAAASUVORK5CYII=';
    captureComputerImages(JSON.stringify({ success: true, modelImages: observationImages(tinyPng) }), 'computer_observe', 'shot-1', context);
    clearEphemeralModelImages(context, new Set(['other-call']));
    expect(context.computerImages).toHaveLength(1);
  });

  it('delivers ALL view_image attachments natively across OpenAI, Anthropic (folded), and Gemini transports', async () => {
    const fileA = await writeTempPng('wire-a', 40, 30, () => [200, 60, 40]);
    const fileB = await writeTempPng('wire-b', 40, 30, () => [40, 60, 200]);

    const rawResult = await mediaTools.view_image.execute({
      images: [
        { source: fileA, label: 'Warm' },
        { source: fileB, label: 'Cool' },
      ],
    }, null, {});

    const context = {};
    const content = captureComputerImages(rawResult, 'view_image', 'view-wire', context);
    expect(context.computerImages).toHaveLength(2);

    const call = { id: 'view-wire', type: 'function', function: { name: 'view_image', arguments: '{}' } };
    const result = { role: 'tool', name: 'view_image', tool_call_id: 'view-wire', content };
    const baseHistory = [{ role: 'system', content: 'test' }, { role: 'user', content: 'compare' }, { role: 'assistant', content: '', tool_calls: [call] }];

    // OpenAI Responses
    const openaiSeen = [];
    const openaiAdapter = await createLlmAdapter('openai', { responses: { create: async (p) => { openaiSeen.push(p); return { output: [], output_text: 'ok' }; } } }, 'gpt-5.2');
    await openaiAdapter.call([...baseHistory, ...openaiAdapter.formatToolResults([result])], [], context);
    const inputImages = openaiSeen[0].input.at(-1).content.filter((part) => part.type === 'input_image');
    expect(inputImages).toHaveLength(2);

    // Anthropic (folded into matching tool_result)
    const anthSeen = [];
    const anthHistory = [
      { role: 'system', content: 'test' },
      { role: 'user', content: 'compare' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'view-wire', name: 'view_image', input: {} }] },
    ];
    const anthAdapter = await createLlmAdapter('anthropic', { messages: { create: async (p) => { anthSeen.push(p); return { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }; } } }, 'claude-sonnet-4-5-20250929');
    await anthAdapter.call([...anthHistory, ...anthAdapter.formatToolResults([result])], [], context);
    const toolResult = anthSeen[0].messages.at(-1).content.find((b) => b.type === 'tool_result' && b.tool_use_id === 'view-wire');
    const anthImages = toolResult.content.filter((b) => b.type === 'image');
    expect(anthImages).toHaveLength(2);

    // Gemini (inlineData)
    const gemSeen = [];
    const gemHistory = [
      { role: 'system', content: 'test' },
      { role: 'user', content: 'compare' },
      { role: 'assistant', parts: [{ functionCall: { name: 'view_image', args: {} } }] },
    ];
    const gemAdapter = await createLlmAdapter('gemini', { models: { generateContent: async (p) => { gemSeen.push(p); return { text: 'ok', candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }], usageMetadata: {} }; } } }, 'gemini-2.5-pro');
    await gemAdapter.call([...gemHistory, ...gemAdapter.formatToolResults([result])], [], context);
    const gemInline = gemSeen[0].contents.flatMap((m) => m.parts).filter((p) => p.inlineData);
    expect(gemInline).toHaveLength(2);

    // Non-vision fallback emits explicit telemetry notice without crashing
    const fallback = appendComputerImages([], context.computerImages, 'openai', false);
    expect(fallback[0].content).toContain('Direct image inspection (2 images');
    expect(fallback[0].content).toContain('deterministic telemetry');
  });
});
