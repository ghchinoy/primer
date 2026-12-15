/**
 * @jest-environment node
 */

import {
  ensureInternalApiSecret,
  INTERNAL_API_HEADER,
  INTERNAL_API_SECRET_ENV,
  internalApiHeaders,
  isInternalApiRequest,
} from '../internalApiAuth';

const SECRET = 'a'.repeat(64);
let original: string | undefined;

beforeEach(() => {
  original = process.env[INTERNAL_API_SECRET_ENV];
  delete process.env[INTERNAL_API_SECRET_ENV];
});

afterEach(() => {
  if (original === undefined) delete process.env[INTERNAL_API_SECRET_ENV];
  else process.env[INTERNAL_API_SECRET_ENV] = original;
});

describe('ensureInternalApiSecret', () => {
  it('generates a strong random secret when none is set', () => {
    const secret = ensureInternalApiSecret();
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(process.env[INTERNAL_API_SECRET_ENV]).toBe(secret);
    // Stable once set.
    expect(ensureInternalApiSecret()).toBe(secret);
  });

  it('keeps an operator-provided secret', () => {
    process.env[INTERNAL_API_SECRET_ENV] = SECRET;
    expect(ensureInternalApiSecret()).toBe(SECRET);
  });

  it('replaces a secret that is too short to be safe', () => {
    process.env[INTERNAL_API_SECRET_ENV] = 'short';
    const secret = ensureInternalApiSecret();
    expect(secret).not.toBe('short');
    expect(secret.length).toBeGreaterThanOrEqual(32);
  });
});

describe('internalApiHeaders', () => {
  it('sends the secret in the internal header', () => {
    process.env[INTERNAL_API_SECRET_ENV] = SECRET;
    expect(internalApiHeaders()).toEqual({ [INTERNAL_API_HEADER]: SECRET });
  });

  it('sends nothing when no secret is configured', () => {
    expect(internalApiHeaders()).toEqual({});
  });
});

describe('isInternalApiRequest', () => {
  it('accepts the correct secret', () => {
    expect(isInternalApiRequest({ [INTERNAL_API_HEADER]: SECRET }, SECRET)).toBe(true);
  });

  it.each([
    ['no header', {}],
    ['empty header', { [INTERNAL_API_HEADER]: '' }],
    ['wrong secret, same length', { [INTERNAL_API_HEADER]: 'b'.repeat(64) }],
    ['wrong length', { [INTERNAL_API_HEADER]: SECRET.slice(1) }],
    ['repeated header (array)', { [INTERNAL_API_HEADER]: [SECRET, SECRET] }],
    ['secret in another header', { authorization: `Bearer ${SECRET}` }],
  ])('rejects %s', (_label, headers) => {
    expect(isInternalApiRequest(headers as any, SECRET)).toBe(false);
  });

  it('fails closed when no secret is configured', () => {
    expect(isInternalApiRequest({ [INTERNAL_API_HEADER]: '' }, undefined)).toBe(false);
    expect(isInternalApiRequest({ [INTERNAL_API_HEADER]: 'anything' })).toBe(false);
  });

  it('round-trips with internalApiHeaders', () => {
    ensureInternalApiSecret();
    expect(isInternalApiRequest(internalApiHeaders())).toBe(true);
  });
});
