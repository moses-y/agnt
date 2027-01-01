import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';

const env = vi.hoisted(() => ({ socket: null }));
vi.mock('@/composables/useRealtimeSync.js', () => ({
  getRealtimeSocket: () => env.socket,
  ensureRealtimeConnected: vi.fn(),
}));
vi.mock('@/tt.config.js', () => ({ API_CONFIG: { BASE_URL: '/api' } }));

import BrowserStreamView from './BrowserStreamView.vue';

let handlers;
let wrapper;
let images;

const receive = (name, body) => {
  for (const fn of handlers.get(name) || []) fn(body);
};
const response = (body, status = 200) => ({
  ok: status === 200,
  status,
  json: async () => body,
});

beforeEach(() => {
  vi.stubGlobal('localStorage', { getItem: () => 'fixture-token' });
  handlers = new Map();
  images = [];
  env.socket = {
    connected: true,
    on: vi.fn((name, fn) => {
      if (!handlers.has(name)) handlers.set(name, new Set());
      handlers.get(name).add(fn);
    }),
    off: vi.fn((name, fn) => handlers.get(name)?.delete(fn)),
    emit: vi.fn((name, payload, ack) => {
      if (name === 'browser:watching') ack?.({ ok: true });
    }),
  };
  vi.stubGlobal('Image', class {
    constructor() {
      this.width = 800;
      this.height = 600;
      images.push(this);
    }
    set src(v) {
      this.value = v;
    }
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    drawImage: vi.fn(),
  });
  vi.stubGlobal('fetch', vi.fn(async (url, opts) => (
    url.endsWith('/view-capabilities')
      ? response({ protocolVersion: 2 })
      : opts?.method === 'POST'
        ? response({ instanceId: 'i', viewerId: 'v', streamId: 's1', url: 'https://example.org' })
        : response({})
  )));
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function mountPaintedStream() {
  wrapper = mount(BrowserStreamView, { props: { launch: false } });
  await flushPromises();
  receive('authenticated', { success: true, userId: 'alice' });
  await flushPromises();
  receive('browser:frame', { instanceId: 'i', streamId: 's1', frameId: 1, data: 'IMG' });
  images[0].onload();
  await flushPromises();
  const canvas = wrapper.find('canvas').element;
  vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
    left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600,
  });
  return wrapper.find('canvas');
}

describe('BrowserStreamView wheel scroll direction', () => {
  it('preserves positive deltaY (scroll down) and deltaX (scroll right) for CDP mouseWheel', async () => {
    const canvas = await mountPaintedStream();
    canvas.element.dispatchEvent(new WheelEvent('wheel', {
      clientX: 200, clientY: 150, deltaX: 30, deltaY: 120, cancelable: true,
    }));
    await flushPromises();

    expect(env.socket.emit).toHaveBeenCalledWith('browser:input', {
      instanceId: 'i',
      method: 'Input.dispatchMouseEvent',
      params: expect.objectContaining({
        type: 'mouseWheel',
        x: 200,
        y: 150,
        deltaX: 30,
        deltaY: 120,
      }),
    });
  });

  it('preserves negative deltaY (scroll up) for CDP mouseWheel', async () => {
    const canvas = await mountPaintedStream();
    canvas.element.dispatchEvent(new WheelEvent('wheel', {
      clientX: 200, clientY: 150, deltaX: 0, deltaY: -120, cancelable: true,
    }));
    await flushPromises();

    expect(env.socket.emit).toHaveBeenCalledWith('browser:input', {
      instanceId: 'i',
      method: 'Input.dispatchMouseEvent',
      params: expect.objectContaining({
        type: 'mouseWheel',
        x: 200,
        y: 150,
        deltaX: 0,
        deltaY: -120,
      }),
    });
  });
});
