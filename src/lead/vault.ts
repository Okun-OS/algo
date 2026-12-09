import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { type Config } from '../config.js';
import { type Queryable, many, maybeOne } from '../db.js';
import { SecretValue } from '../util/redact.js';

/** Platz eines Geheimnisses: Produkt (oder übergreifend), Umgebung und Variablenname. */
export interface SecretRef {
  productId: string | null;
  env: 'acceptance' | 'production' | 'global';
  name: string;
}

export interface SecretInfo {
  name: string;
  env: string;
  provider: string | null;
  fingerprint: string;
  created_at: Date;
  rotated_at: Date | null;
  verified_at: Date | null;
  verify_result: string | null;
}

const KEY_VERSION = 1;

/**
 * Geschützte Ablage. Werte liegen ausschließlich mit AES-256-GCM verschlüsselt in der Datenbank;
 * der Platz (Produkt, Umgebung, Name) ist als Zusatzdaten gebunden, sodass ein Wert nicht an
 * einen anderen Platz kopiert werden kann. Nach außen gibt die Ablage nur Namen, Fingerabdruck
 * und Prüfergebnis heraus; der Wert selbst verlässt sie als SecretValue.
 */
export class Vault {
  readonly #key: Buffer;

  constructor(
    private readonly db: Queryable,
    key: Buffer,
  ) {
    if (key.length !== 32) throw new Error('Der Schlüssel der geschützten Ablage muss 32 Byte lang sein (base64 in OKUN_VAULT_KEY).');
    this.#key = key;
  }

  /** Lokal ohne OKUN_VAULT_KEY wird ein Schlüssel im Datenverzeichnis angelegt (nur Entwicklung). */
  static async fromConfig(cfg: Pick<Config, 'OKUN_VAULT_KEY' | 'OKUN_DATA_DIR' | 'OKUN_ENV'>, db: Queryable): Promise<Vault> {
    if (cfg.OKUN_VAULT_KEY) return new Vault(db, Buffer.from(cfg.OKUN_VAULT_KEY, 'base64'));
    if (cfg.OKUN_ENV !== 'local') throw new Error('OKUN_VAULT_KEY fehlt.');
    const file = join(cfg.OKUN_DATA_DIR, 'vault.key');
    try {
      return new Vault(db, Buffer.from((await readFile(file, 'utf8')).trim(), 'base64'));
    } catch {
      const key = randomBytes(32);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, key.toString('base64'), { mode: 0o600 });
      await chmod(file, 0o600);
      return new Vault(db, key);
    }
  }

  private aad(ref: SecretRef): Buffer {
    return Buffer.from(`${ref.productId ?? ''}|${ref.env}|${ref.name}`);
  }

  fingerprint(value: SecretValue): string {
    return createHmac('sha256', this.#key).update(value.reveal()).digest('hex').slice(0, 12);
  }

  async put(ref: SecretRef, value: SecretValue, provider?: string): Promise<{ fingerprint: string }> {
    if (value.length === 0) throw new Error(`Leerer Wert für ${ref.name}.`);
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#key, nonce);
    cipher.setAAD(this.aad(ref));
    const ciphertext = Buffer.concat([cipher.update(value.reveal(), 'utf8'), cipher.final(), cipher.getAuthTag()]);
    const fingerprint = this.fingerprint(value);
    await this.db.query(
      `insert into secret (product_id, env, name, provider, ciphertext, nonce, key_version, fingerprint)
       values ($1, $2, $3, $4, $5, $6, $7, $8)
       on conflict (coalesce(product_id::text, ''), env, name) do update set
         provider = coalesce(excluded.provider, secret.provider), ciphertext = excluded.ciphertext, nonce = excluded.nonce,
         key_version = excluded.key_version,
         rotated_at = case when secret.fingerprint <> excluded.fingerprint then now() else secret.rotated_at end,
         verified_at = case when secret.fingerprint <> excluded.fingerprint then null else secret.verified_at end,
         verify_result = case when secret.fingerprint <> excluded.fingerprint then null else secret.verify_result end,
         fingerprint = excluded.fingerprint`,
      [ref.productId, ref.env, ref.name, provider ?? null, ciphertext, nonce, KEY_VERSION, fingerprint],
    );
    return { fingerprint };
  }

  async get(ref: SecretRef): Promise<SecretValue | null> {
    const row = await maybeOne<{ ciphertext: Buffer; nonce: Buffer }>(
      this.db,
      `select ciphertext, nonce from secret where coalesce(product_id::text, '') = coalesce($1::text, '') and env = $2 and name = $3`,
      [ref.productId, ref.env, ref.name],
    );
    if (!row) return null;
    const tag = row.ciphertext.subarray(row.ciphertext.length - 16);
    const body = row.ciphertext.subarray(0, row.ciphertext.length - 16);
    const decipher = createDecipheriv('aes-256-gcm', this.#key, row.nonce);
    decipher.setAAD(this.aad(ref));
    decipher.setAuthTag(tag);
    try {
      return new SecretValue(Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8'));
    } catch {
      throw new Error(`Der Wert für ${ref.name} lässt sich mit dem aktuellen Schlüssel der Ablage nicht lesen.`);
    }
  }

  async has(ref: SecretRef): Promise<boolean> {
    return (await this.info(ref)) !== null;
  }

  async info(ref: SecretRef): Promise<SecretInfo | null> {
    const row = await maybeOne<SecretInfo>(
      this.db,
      `select name, env, provider, fingerprint, created_at, rotated_at, verified_at, verify_result from secret
       where coalesce(product_id::text, '') = coalesce($1::text, '') and env = $2 and name = $3`,
      [ref.productId, ref.env, ref.name],
    );
    return row ?? null;
  }

  /** Vermerkt das Ergebnis einer Funktionsprüfung (z. B. „Versandtest zugestellt“). */
  async recordCheck(ref: SecretRef, result: string): Promise<void> {
    await this.db.query(
      `update secret set verified_at = now(), verify_result = $4
       where coalesce(product_id::text, '') = coalesce($1::text, '') and env = $2 and name = $3`,
      [ref.productId, ref.env, ref.name, result.slice(0, 500)],
    );
  }

  /** Namen und Prüfstand, niemals Werte. */
  async list(productId: string | null, env?: string): Promise<SecretInfo[]> {
    return many<SecretInfo>(
      this.db,
      `select name, env, provider, fingerprint, created_at, rotated_at, verified_at, verify_result from secret
       where coalesce(product_id::text, '') = coalesce($1::text, '') and ($2::text is null or env = $2) order by env, name`,
      [productId, env ?? null],
    );
  }
}
