import { inspect } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addEvent, getEvents } from '../../src/lead/orders.js';
import { parseProduct, registerProduct } from '../../src/lead/products.js';
import { createOrder } from '../../src/lead/orders.js';
import { Vault } from '../../src/lead/vault.js';
import { createLogger } from '../../src/util/log.js';
import { SecretValue, globalRedactor } from '../../src/util/redact.js';
import { type TestDb, createTestDb } from '../helpers/db.js';

const PRODUCT = `
schluessel: ablage-test
name: Ablagetest
repository: okun/ablage-test
verantwortlich: Prüfperson
hosting: { anbieter: railway }
umgebungen: { acceptance: {}, production: {} }
variablen:
  - { name: RESEND_API_KEY, quelle: ablage }
`;

describe('Geschützte Ablage', () => {
  let t: TestDb;
  let vault: Vault;
  let productId: string;
  const value = 're_Ablagewert0123456789abcd';

  beforeAll(async () => {
    t = await createTestDb();
    vault = new Vault(t.db, Buffer.alloc(32, 3));
    productId = (await registerProduct(t.db, parseProduct(PRODUCT))).id;
  });
  afterAll(() => t.drop());

  it('speichert Werte nur verschlüsselt und gibt sie ausschließlich als geschützte Hülle heraus', async () => {
    const ref = { productId, env: 'acceptance' as const, name: 'RESEND_API_KEY' };
    await vault.put(ref, new SecretValue(value), 'resend');
    const raw = await t.db.query(`select encode(ciphertext, 'escape') as c, row_to_json(s)::text as j from secret s`);
    expect(raw.rows[0]!.j).not.toContain(value);
    expect(raw.rows[0]!.c).not.toContain(value);
    const read = (await vault.get(ref))!;
    expect(read.reveal()).toBe(value);
    expect(String(read)).toBe('[geheim]');
    expect(JSON.stringify({ read })).toBe('{"read":"[geheim]"}');
    expect(inspect(read)).toBe('[geheim]');
    expect(`${read}`).not.toContain(value);
  });

  it('nennt nach außen nur Name, Umgebung, Fingerabdruck und Prüfergebnis', async () => {
    const ref = { productId, env: 'acceptance' as const, name: 'RESEND_API_KEY' };
    await vault.recordCheck(ref, 'Versandtest an delivered@resend.dev: zugestellt');
    const list = await vault.list(productId);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ name: 'RESEND_API_KEY', env: 'acceptance', provider: 'resend', verify_result: 'Versandtest an delivered@resend.dev: zugestellt' });
    expect(list[0]!.fingerprint).toMatch(/^[0-9a-f]{12}$/);
    expect(JSON.stringify(list)).not.toContain(value);
  });

  it('trennt Umgebungen und Produkte: Ein Wert gilt nur an seinem Platz', async () => {
    expect(await vault.get({ productId, env: 'production', name: 'RESEND_API_KEY' })).toBeNull();
    expect(await vault.get({ productId: null, env: 'global', name: 'RESEND_API_KEY' })).toBeNull();
    // Ein an einen anderen Platz kopierter Datensatz lässt sich nicht entschlüsseln.
    await t.db.query(`insert into secret (product_id, env, name, provider, ciphertext, nonce, key_version, fingerprint)
                      select product_id, 'production', name, provider, ciphertext, nonce, key_version, fingerprint from secret`);
    await expect(vault.get({ productId, env: 'production', name: 'RESEND_API_KEY' })).rejects.toThrow('lässt sich mit dem aktuellen Schlüssel der Ablage nicht lesen');
  });

  it('setzt das Prüfergebnis zurück, sobald der Wert wechselt', async () => {
    const ref = { productId, env: 'acceptance' as const, name: 'RESEND_API_KEY' };
    await vault.put(ref, new SecretValue(value));
    expect((await vault.info(ref))!.verify_result).not.toBeNull();
    await vault.put(ref, new SecretValue('re_NeuerWert0123456789abcdef'));
    const info = (await vault.info(ref))!;
    expect(info.verify_result).toBeNull();
    expect(info.rotated_at).not.toBeNull();
    await expect(vault.put(ref, new SecretValue(''))).rejects.toThrow('Leerer Wert');
  });

  it('liest mit einem anderen Schlüssel nichts', async () => {
    const other = new Vault(t.db, Buffer.alloc(32, 4));
    await expect(other.get({ productId, env: 'acceptance', name: 'RESEND_API_KEY' })).rejects.toThrow();
    expect(() => new Vault(t.db, Buffer.alloc(16))).toThrow('32 Byte');
  });

  it('schwärzt bekannte und musterhafte Zugangswerte in Protokolleinträgen des Auftrags und in Betriebsprotokollen', async () => {
    const order = await createOrder(t.db, { title: 'Schwärzung', goal: 'Prüfen', acceptanceCriteria: 'geschwärzt', kind: 'development', product: 'ablage-test', targetEnv: 'acceptance', createdBy: 'Prüfperson' });
    const known = new SecretValue('ein-registrierter-wert-123');
    await addEvent(t.db, order.id, null, 'test', 'probe', `Anbieter meldet: ungültig ${known.reveal()} und sk-ant-api03-ABCDEFGHIJKLMNOPQRST`, { antwort: `Bearer ${known.reveal()}`, token: 'EAAabcdefghijklmnopqrstuvwxyz0123456789' });
    const stored = JSON.stringify(await getEvents(t.db, order.id));
    expect(stored).not.toContain(known.reveal());
    expect(stored).not.toContain('sk-ant-api03');
    expect(stored).not.toContain('EAAabcdefghijklmnopqrstuvwxyz0123456789');
    expect(stored).toContain('[geheim]');
    expect(globalRedactor.redact(`postgres://nutzer:kennwort123@db.intern:5432/okun`)).toBe('postgres://nutzer:[geheim]@db.intern:5432/okun');
    // Jede Protokollzeile läuft vor der Ausgabe durch die Schwärzung.
    const lines: string[] = [];
    const log = createLogger('info', { write: (line: string) => void lines.push(line) });
    log.info({ wert: known.reveal(), huelle: known }, `Zugang ${known.reveal()}`);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('"wert":"[geheim]"');
    expect(lines.join('')).not.toContain(known.reveal());
  });
});
