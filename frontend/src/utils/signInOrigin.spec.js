import { describe, it, expect } from 'vitest';
import { isStandardSignInOrigin, isRegisterableOrigin } from './signInOrigin.js';

describe('signInOrigin', () => {
  it('recognizes built-in origins', () => {
    expect(isStandardSignInOrigin('https://agnt.gg')).toBe(true);
    expect(isStandardSignInOrigin('https://www.agnt.gg')).toBe(true);
    expect(isStandardSignInOrigin('https://app.agnt.gg')).toBe(true);
    expect(isStandardSignInOrigin('https://alpha.agnt.gg')).toBe(true);
    expect(isStandardSignInOrigin('https://bravo.t1.agnt.gg')).toBe(true);
    expect(isStandardSignInOrigin('http://localhost:3333')).toBe(true);
    expect(isStandardSignInOrigin('http://127.0.0.1:5173')).toBe(true);
    expect(isStandardSignInOrigin('http://192.168.1.50:3333')).toBe(true);
    expect(isStandardSignInOrigin('http://10.0.0.8:3333')).toBe(true);
  });

  it('treats Tailscale and custom domains as non-standard origins', () => {
    expect(isStandardSignInOrigin('https://box.tailnet.ts.net')).toBe(false);
    expect(isStandardSignInOrigin('http://100.64.0.1:3333')).toBe(false);
    expect(isStandardSignInOrigin('https://agnt.example.com')).toBe(false);
    expect(isStandardSignInOrigin('http://localhost:4173')).toBe(false);
    expect(isStandardSignInOrigin('')).toBe(false);
  });

  it('validates registerable origins', () => {
    expect(isRegisterableOrigin('https://box.tailnet.ts.net')).toBe(true);
    expect(isRegisterableOrigin('https://agnt.example.com')).toBe(true);
    expect(isRegisterableOrigin('http://100.64.10.20:3333')).toBe(true);
    expect(isRegisterableOrigin('http://192.168.1.50:3333')).toBe(true);
    expect(isRegisterableOrigin('http://localhost:4173')).toBe(true);
    expect(isRegisterableOrigin('http://example.com')).toBe(false);
    expect(isRegisterableOrigin('javascript:alert(1)')).toBe(false);
    expect(isRegisterableOrigin('https://user:pass@box.tailnet.ts.net')).toBe(false);
  });
});
