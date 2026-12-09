import { describe, expect, it } from 'vitest';
import util from 'node:util';
import { Redactor, SecretValue, redactPatterns } from '../../src/util/redact.js';

describe('Schutz von Zugangsdaten', () => {
  it('gibt einen geheimen Wert in keiner Darstellung preis', () => {
    const s = new SecretValue('re_AbCdEfGh123456789012345678');
    expect(String(s)).toBe('[geheim]');
    expect(JSON.stringify({ key: s })).toBe('{"key":"[geheim]"}');
    expect(util.inspect(s)).not.toContain('AbCdEf');
    expect(`${s}`).not.toContain('AbCdEf');
    expect(s.reveal()).toBe('re_AbCdEfGh123456789012345678');
  });

  it('schwärzt registrierte Werte und bekannte Schlüsselmuster', () => {
    const r = new Redactor();
    r.register('ganz-geheimes-kennwort');
    expect(r.redact('Fehler bei Anmeldung mit ganz-geheimes-kennwort.')).not.toContain('ganz-geheimes-kennwort');
    const line = redactPatterns('RESEND_API_KEY=re_123456789abcdefghijklmnop und postgres://user:passwort@host/db');
    expect(line).not.toContain('re_123456789abcdefghijklmnop');
    expect(line).not.toContain('passwort');
    expect(line).toContain('RESEND_API_KEY');
  });
});
