import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { type Queryable, maybeOne, one } from './db.js';

const scryptAsync = promisify(scrypt) as (password: string, salt: Buffer, keylen: number, options: { N: number; r: number; p: number; maxmem: number }) => Promise<Buffer>;

export type Role = 'admin' | 'operator' | 'viewer';
export const ROLES: Role[] = ['admin', 'operator', 'viewer'];
export const ROLE_LABEL: Record<Role, string> = { admin: 'Verwaltung', operator: 'Bearbeitung', viewer: 'Lesen' };

export interface User {
  id: string;
  email: string;
  display_name: string;
  role: Role;
  is_test_account: boolean;
  disabled_at: Date | null;
}

const PARAMS = { N: 2 ** 15, r: 8, p: 1, maxmem: 96 * 1024 * 1024 };
export const MIN_PASSWORD_LENGTH = 12;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scryptAsync(password.normalize('NFKC'), salt, 32, PARAMS);
  return `scrypt$${PARAMS.N}$${PARAMS.r}$${PARAMS.p}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, n, r, p, salt, hash] = stored.split('$');
  if (scheme !== 'scrypt' || !n || !r || !p || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64');
  const actual = await scryptAsync(password.normalize('NFKC'), Buffer.from(salt, 'base64'), expected.length, { N: Number(n), r: Number(r), p: Number(p), maxmem: PARAMS.maxmem });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** Vergleichswert, der auch für unbekannte Konten geprüft wird, damit die Antwortzeit nichts verrät. */
let dummyHash: Promise<string> | undefined;
export function dummyPasswordHash(): Promise<string> {
  dummyHash ??= hashPassword(randomBytes(18).toString('base64'));
  return dummyHash;
}

export function validatePassword(password: string): string | null {
  if (password.length < MIN_PASSWORD_LENGTH) return `Das Kennwort braucht mindestens ${MIN_PASSWORD_LENGTH} Zeichen.`;
  if (password.length > 200) return 'Das Kennwort ist zu lang.';
  return null;
}

export function generatePassword(): string {
  return randomBytes(18).toString('base64url');
}

const normalizeEmail = (email: string) => email.trim().toLowerCase();

export interface NewUser {
  email: string;
  displayName?: string;
  role: Role;
  password: string;
  isTestAccount?: boolean;
  /**
   * Testkonto mit Verwaltungsrechten zulassen: nur außerhalb der Produktion, damit die Prüfinstanz die
   * Verwaltungsfunktionen in der Abnahmeumgebung prüfen kann.
   */
  allowAdminTestAccount?: boolean;
}

/** Legt ein Konto an oder setzt Rolle, Namen und Kennwort eines bestehenden Kontos neu. */
export async function upsertUser(q: Queryable, input: NewUser): Promise<User> {
  const email = normalizeEmail(input.email);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error('Ungültige E-Mail-Adresse.');
  if (!ROLES.includes(input.role)) throw new Error(`Unbekannte Rolle: ${String(input.role)}`);
  const problem = validatePassword(input.password);
  if (problem) throw new Error(problem);
  // Testkonten der Prüfinstanz erhalten in der Produktion nie Verwaltungsrechte.
  if (input.isTestAccount && input.role === 'admin' && !input.allowAdminTestAccount) throw new Error('Testkonten erhalten in der Produktion keine Verwaltungsrechte.');
  const hash = await hashPassword(input.password);
  const user = await one<User>(
    q,
    `insert into app_user (email, display_name, role, password_hash, is_test_account)
     values ($1, $2, $3, $4, $5)
     on conflict (email) do update set display_name = excluded.display_name, role = excluded.role, password_hash = excluded.password_hash,
       is_test_account = excluded.is_test_account, disabled_at = null, failed_logins = 0, locked_until = null
     returning id, email, display_name, role, is_test_account, disabled_at`,
    [email, input.displayName?.trim() || email.split('@')[0], input.role, hash, input.isTestAccount ?? false],
  );
  // Mit neuem Kennwort oder neuer Rolle enden bestehende Sitzungen des Kontos.
  await endSessions(q, user.id);
  return user;
}

async function endSessions(q: Queryable, userId: string): Promise<void> {
  await q.query('delete from app_session where user_id = $1', [userId]);
}

export async function setPassword(q: Queryable, userId: string, password: string): Promise<void> {
  const problem = validatePassword(password);
  if (problem) throw new Error(problem);
  await q.query('update app_user set password_hash = $2, failed_logins = 0, locked_until = null where id = $1', [userId, await hashPassword(password)]);
  await endSessions(q, userId);
}

export async function setDisabled(q: Queryable, userId: string, disabled: boolean): Promise<void> {
  await q.query('update app_user set disabled_at = case when $2 then now() else null end where id = $1', [userId, disabled]);
  if (disabled) await endSessions(q, userId);
}

export type UserRow = User & { created_at: Date; last_login_at: Date | null; locked_until: Date | null };

export async function listUsers(q: Queryable): Promise<UserRow[]> {
  return (await q.query<UserRow>('select id, email, display_name, role, is_test_account, disabled_at, created_at, last_login_at, locked_until from app_user order by email')).rows;
}

const MAX_FAILURES = 5;
const LOCK_MINUTES = 15;

export type LoginResult = { ok: true; user: User } | { ok: false; reason: 'invalid' | 'locked' };

/** Prüft Zugangsdaten. Nach fünf Fehlversuchen ist das Konto für 15 Minuten gesperrt. */
export async function authenticate(q: Queryable, emailInput: string, password: string): Promise<LoginResult> {
  const email = normalizeEmail(emailInput);
  const row = await maybeOne<User & { password_hash: string; locked_until: Date | null }>(
    q,
    'select id, email, display_name, role, is_test_account, disabled_at, password_hash, locked_until from app_user where email = $1',
    [email],
  );
  if (!row || row.disabled_at) {
    await verifyPassword(password, await dummyPasswordHash());
    return { ok: false, reason: 'invalid' };
  }
  if (row.locked_until && row.locked_until.getTime() > Date.now()) return { ok: false, reason: 'locked' };
  if (!(await verifyPassword(password, row.password_hash))) {
    await q.query(
      `update app_user set failed_logins = failed_logins + 1,
              locked_until = case when failed_logins + 1 >= $2 then now() + make_interval(mins => $3) else locked_until end
       where id = $1`,
      [row.id, MAX_FAILURES, LOCK_MINUTES],
    );
    return { ok: false, reason: 'invalid' };
  }
  await q.query('update app_user set failed_logins = 0, locked_until = null, last_login_at = now() where id = $1', [row.id]);
  return { ok: true, user: { id: row.id, email: row.email, display_name: row.display_name, role: row.role, is_test_account: row.is_test_account, disabled_at: row.disabled_at } };
}

export interface Session {
  user: User;
  csrf: string;
  expiresAt: Date;
}

const SESSION_HOURS = 12;
const IDLE_MINUTES = 120;
const tokenId = (token: string) => createHash('sha256').update(token).digest('hex');

/** Legt eine Sitzung an. In der Datenbank liegt nur der Hashwert des Sitzungstokens. */
export async function createSession(q: Queryable, userId: string): Promise<{ token: string; csrf: string; expiresAt: Date }> {
  const token = randomBytes(32).toString('base64url');
  const csrf = randomBytes(24).toString('base64url');
  const expiresAt = new Date(Date.now() + SESSION_HOURS * 3600_000);
  await q.query('insert into app_session (id, user_id, csrf_secret, expires_at) values ($1, $2, $3, $4)', [tokenId(token), userId, csrf, expiresAt]);
  await q.query('delete from app_session where expires_at < now()');
  return { token, csrf, expiresAt };
}

/**
 * Liest die Sitzung zum Token. Jede Anfrage des Nutzers verlängert die Frist bis zur Abmeldung wegen
 * Untätigkeit; Hintergrundabrufe der Oberfläche (touch = false) verlängern sie nicht.
 */
export async function readSession(q: Queryable, token: string | undefined, touch = true): Promise<Session | null> {
  if (!token || token.length > 200) return null;
  const row = await maybeOne<User & { csrf_secret: string; expires_at: Date }>(
    q,
    `update app_session s set last_seen_at = case when $3 then now() else s.last_seen_at end
     from app_user u
     where s.id = $1 and u.id = s.user_id and u.disabled_at is null and s.expires_at > now()
       and s.last_seen_at > now() - make_interval(mins => $2)
     returning u.id, u.email, u.display_name, u.role, u.is_test_account, u.disabled_at, s.csrf_secret, s.expires_at`,
    [tokenId(token), IDLE_MINUTES, touch],
  );
  if (!row) return null;
  return {
    user: { id: row.id, email: row.email, display_name: row.display_name, role: row.role, is_test_account: row.is_test_account, disabled_at: row.disabled_at },
    csrf: row.csrf_secret,
    expiresAt: row.expires_at,
  };
}

export async function destroySession(q: Queryable, token: string | undefined): Promise<void> {
  if (token) await q.query('delete from app_session where id = $1', [tokenId(token)]);
}

export function csrfMatches(session: Session, provided: unknown): boolean {
  if (typeof provided !== 'string') return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(session.csrf);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Nachvollziehbares Protokoll der Handlungen in der Oberfläche (wer, was, woran). */
export async function audit(q: Queryable, actor: string, action: string, subject?: { type: string; id: string }, detail: Record<string, unknown> = {}): Promise<void> {
  await q.query('insert into audit_event (actor, action, subject_type, subject_id, detail) values ($1, $2, $3, $4, $5)', [actor, action, subject?.type ?? null, subject?.id ?? null, JSON.stringify(detail)]);
}
