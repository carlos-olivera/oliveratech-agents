import { describe, expect, it } from 'vitest';
import { normalizeDomain } from '../src/mcp/normalize.js';

describe('normalizeDomain', () => {
  it.each([
    ['MIEMPRESA.COM', 'miempresa.com'],
    ['www.miempresa.com/', 'miempresa.com'],
    ['mailto:ana@miempresa.com', 'miempresa.com'],
    ['https://user:pw@miempresa.com:443/x', 'miempresa.com'],
    ['  WWW.MiEmpresa.com.?lang=es  ', 'miempresa.com'],
    ['sub.miempresa.com.bo', 'sub.miempresa.com.bo'],
    ['xn--empresa-9za.bo', 'xn--empresa-9za.bo'],
  ])('normalizes %s to %s', (input, expected) => {
    expect(normalizeDomain(input)).toBe(expected);
  });

  it.each([
    '192.168.0.1',
    'localhost',
    'miempresa',
    '-bad.com',
    'bad-.com',
    'miempresa..com',
    'a'.repeat(64) + '.com',
    '',
    '   ',
    42,
    null,
  ])('refuses %j', (input) => {
    expect(normalizeDomain(input)).toBeNull();
  });

  it.todo('decide whether to encode Unicode labels such as ñandú.bo before validation');
});
