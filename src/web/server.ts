import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cookie from '@fastify/cookie';
import formbody from '@fastify/formbody';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyBaseLogger, type FastifyInstance, type FastifyReply, type FastifyRequest, LogController } from 'fastify';
import { type Config } from '../config.js';
import { type Db } from '../db.js';
import { type Lead } from '../lead/runtime.js';
import { type LoadedRuleset } from '../radar/rules.js';
import { type Role, type Session, type User, audit, authenticate, createSession, csrfMatches, destroySession, readSession } from '../users.js';
import { type Log, errorMessage } from '../util/log.js';
import { type PageContext, type Safe, type Tone, html, layout } from './html.js';

declare module 'fastify' {
  interface FastifyRequest {
    session: Session | null;
  }
  interface FastifyContextConfig {
    /** Schlüssel der Funktion im Funktionsverzeichnis der Prüfinstanz (qa/funktionen.yaml). */
    funktion?: string;
    /** Ohne Anmeldung erreichbar. */
    offen?: boolean;
    /** Mindestrolle (Standard: jede angemeldete Person). */
    rolle?: Role;
    /**
     * In der Produktion für Testkonten der Prüfinstanz gesperrt: Die Funktion verändert echte Daten. In der
     * Abnahmeumgebung und lokal prüft die Prüfinstanz sie mit Testkonten (§11).
     */
    ohneTestkonto?: boolean;
  }
}

export interface WebDeps {
  cfg: Config;
  db: Db;
  log: Log;
  lead: Lead;
  ruleset: LoadedRuleset;
  simulation?: boolean;
}

export interface Web extends WebDeps {
  app: FastifyInstance;
  /** Ursprung, unter dem die Oberfläche erreichbar ist (für Cookies und die Herkunftsprüfung). */
  origin: string | null;
  page(req: FastifyRequest, reply: FastifyReply, title: string, body: Safe, status?: number): FastifyReply;
  flash(reply: FastifyReply, tone: Tone, text: string): void;
  /** Führt eine Aktion aus und leitet zurück; Fehler erscheinen als Hinweis auf der Zielseite. */
  act(reply: FastifyReply, backTo: string, fn: () => Promise<string | void | { message: string; back: string }>): Promise<FastifyReply>;
  user(req: FastifyRequest): User;
  /** Testkonto in der Produktion: Funktionen, die echte Daten verändern, sind gesperrt. */
  testLocked(user: Pick<User, 'is_test_account'>): boolean;
  /** Prüft, ob die Anmeldung der Anfrage noch besteht (für lang laufende Verbindungen wie die Live-Ansicht). */
  sessionAlive(req: FastifyRequest, touch: boolean): Promise<boolean>;
  /** Registrierte Routen mit Funktionsschlüssel (Grundlage der Abdeckungsprüfung). */
  routes: { method: string; url: string; funktion: string | null; offen: boolean }[];
}

const RANK: Record<Role, number> = { viewer: 0, operator: 1, admin: 2 };
const ENV_LABEL: Record<Config['OKUN_ENV'], string> = { local: 'Lokal', acceptance: 'Abnahme', production: 'Produktion' };
const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const ASSETS: Record<string, string> = { 'app.css': 'text/css; charset=utf-8', 'app.js': 'text/javascript; charset=utf-8', 'live.js': 'text/javascript; charset=utf-8' };

const safeEqual = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** Nur eigene Pfade als Ziel einer Weiterleitung nach der Anmeldung. */
export function localPath(target: unknown): string {
  return typeof target === 'string' && /^\/(?![/\\])[\w\-./?=&%]*$/.test(target) ? target : '/';
}

export async function buildServer(deps: WebDeps): Promise<Web> {
  const { cfg, db, log } = deps;
  const secure = cfg.OKUN_BASE_URL?.startsWith('https://') ?? false;
  const sessionCookie = secure ? '__Host-okun' : 'okun_sitzung';
  const origin = cfg.OKUN_BASE_URL ? new URL(cfg.OKUN_BASE_URL).origin : null;
  const app: FastifyInstance = Fastify({ loggerInstance: log as unknown as FastifyBaseLogger, trustProxy: true, bodyLimit: 6 * 1024 * 1024, logController: new LogController({ disableRequestLogging: cfg.NODE_ENV === 'test' }) });
  await app.register(cookie);
  await app.register(formbody);
  await app.register(websocket, { options: { maxPayload: 64 * 1024 } });

  const assets = new Map<string, Buffer>();
  for (const name of Object.keys(ASSETS)) assets.set(name, await readFile(path.join(PUBLIC_DIR, name)));

  const cookieOptions = { path: '/', httpOnly: true, sameSite: 'lax' as const, secure };
  const routes: Web['routes'] = [];
  app.addHook('onRoute', (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    for (const method of methods) {
      if (method === 'HEAD' || method === 'OPTIONS') continue;
      routes.push({ method, url: route.url, funktion: route.config?.funktion ?? null, offen: route.config?.offen ?? false });
    }
  });

  app.decorateRequest('session', null);

  app.addHook('onRequest', async (req, reply) => {
    // Die Live-Ansicht verbindet sich per WebSocket mit dieser Instanz; ältere Browser brauchen dafür die ausdrückliche Angabe.
    const host = origin ? new URL(origin).host : typeof req.headers.host === 'string' && /^[\w.-]+(:\d{1,5})?$/.test(req.headers.host) ? req.headers.host : null;
    const socketSource = host ? ` ${secure ? 'wss' : 'ws'}://${host}` : '';
    // Die Abschottung des Fensters beachten Browser nur über HTTPS und auf dem eigenen Rechner. Unter einer anderen
    // unverschlüsselten Adresse (etwa zwischen Containern) ignorieren sie die Angabe und melden auf jeder Seite einen Fehler.
    const isolatable = secure || (host !== null && /^(localhost|[\w-]+\.localhost|127(\.\d{1,3}){3})(:\d{1,5})?$/.test(host));
    reply.headers({
      'content-security-policy': `default-src 'self'; img-src 'self' data: blob:; style-src 'self'; script-src 'self'; connect-src 'self'${socketSource}; frame-ancestors 'none'; form-action 'self'; base-uri 'none'; object-src 'none'`,
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
      ...(isolatable ? { 'cross-origin-opener-policy': 'same-origin' } : {}),
      ...(secure ? { 'strict-transport-security': 'max-age=31536000; includeSubDomains' } : {}),
    });
  });

  app.addHook('preHandler', async (req, reply) => {
    const config = req.routeOptions.config;
    // Hintergrundabrufe der Oberfläche halten die Anmeldung nicht künstlich offen.
    req.session = await readSession(db, req.cookies[sessionCookie], req.headers['x-okun-hintergrund'] !== '1');
    if (config.offen) return;
    reply.header('cache-control', 'no-store');
    const isPage = req.method === 'GET' && !req.url.startsWith('/api/') && !req.ws;
    if (!req.session) {
      if (isPage) return reply.redirect(`/anmelden?weiter=${encodeURIComponent(localPath(req.url))}`, 303);
      return reply.code(401).send({ fehler: 'Anmeldung erforderlich.' });
    }
    const { user } = req.session;
    const testLocked = Boolean(config.ohneTestkonto) && web.testLocked(user);
    const forbidden = (config.rolle && RANK[user.role] < RANK[config.rolle]) || testLocked;
    if (forbidden) {
      if (req.ws || req.url.startsWith('/api/')) return reply.code(403).send({ fehler: 'Für diese Funktion fehlt die Berechtigung.' });
      return web.page(req, reply, 'Keine Berechtigung', html`<p>Für diese Funktion fehlt deinem Konto die Berechtigung${testLocked ? ' (Testkonten der Prüfinstanz sind hier in der Produktion gesperrt)' : ''}.</p><p><a href="/">Zur Übersicht</a></p>`, 403);
    }
    // Schreibende Aufrufe gelten nur mit dem Formularschutz der Sitzung.
    if (req.method !== 'GET' && req.method !== 'HEAD' && !req.ws) {
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (!csrfMatches(req.session, body._csrf ?? req.headers['x-csrf-token'])) {
        return web.page(req, reply, 'Formular abgelaufen', html`<p>Das Formular ist abgelaufen oder stammt nicht aus dieser Sitzung. Bitte die Seite neu laden und erneut absenden.</p><p><a href="/">Zur Übersicht</a></p>`, 403);
      }
    }
    return undefined;
  });

  app.setNotFoundHandler(async (req, reply) => {
    req.session = await readSession(db, req.cookies[sessionCookie]);
    if (req.url.startsWith('/api/')) return reply.code(404).send({ fehler: 'Nicht gefunden.' });
    return web.page(req, reply, 'Seite nicht gefunden', html`<p>Diese Seite gibt es nicht (mehr).</p><p><a href="/">Zur Übersicht</a></p>`, 404);
  });

  app.setErrorHandler(async (err: Error & { statusCode?: number }, req, reply) => {
    const status = err.statusCode && err.statusCode >= 400 && err.statusCode < 500 ? err.statusCode : 500;
    const ref = randomBytes(4).toString('hex');
    if (status >= 500) log.error({ ref, url: req.routeOptions.url, err: errorMessage(err) }, 'Fehler in der Oberfläche');
    if (req.url.startsWith('/api/')) return reply.code(status).send({ fehler: status >= 500 ? `Interner Fehler (Kennung ${ref}).` : errorMessage(err) });
    const text = status >= 500 ? html`<p>Die Anfrage konnte nicht verarbeitet werden. Kennung für die Fehlersuche: <code>${ref}</code></p>` : html`<p>${errorMessage(err)}</p>`;
    return web.page(req, reply, status >= 500 ? 'Fehler' : 'Anfrage nicht möglich', html`${text}<p><a href="/">Zur Übersicht</a></p>`, status);
  });

  const web: Web = {
    ...deps,
    app,
    origin,
    routes,
    user(req) {
      if (!req.session) throw new Error('Anmeldung erforderlich.');
      return req.session.user;
    },
    testLocked(user) {
      return user.is_test_account && cfg.OKUN_ENV === 'production';
    },
    async sessionAlive(req, touch) {
      return (await readSession(db, req.cookies[sessionCookie], touch)) !== null;
    },
    flash(reply, tone, text) {
      reply.setCookie('okun_hinweis', Buffer.from(JSON.stringify({ tone, text: text.slice(0, 600) })).toString('base64url'), { ...cookieOptions, maxAge: 60 });
    },
    async act(reply, backTo, fn) {
      let target = backTo;
      try {
        const result = await fn();
        const message = typeof result === 'object' ? result.message : result;
        if (typeof result === 'object') target = result.back;
        if (message) web.flash(reply, 'gut', message);
      } catch (err) {
        log.warn({ err: errorMessage(err) }, 'Aktion in der Oberfläche abgelehnt');
        web.flash(reply, 'schlecht', errorMessage(err));
      }
      return reply.redirect(target, 303);
    },
    page(req, reply, title, body, status = 200) {
      let flash: PageContext['flash'] = null;
      const rawFlash = req.cookies.okun_hinweis;
      if (rawFlash) {
        try {
          const parsed = JSON.parse(Buffer.from(rawFlash, 'base64url').toString('utf8')) as { tone?: string; text?: string };
          if (typeof parsed.text === 'string' && ['gut', 'warn', 'schlecht', 'info', 'neutral'].includes(String(parsed.tone))) flash = { tone: parsed.tone as Tone, text: parsed.text };
        } catch {
          /* unlesbarer Hinweis wird verworfen */
        }
        reply.clearCookie('okun_hinweis', cookieOptions);
      }
      const ctx: PageContext = {
        title,
        path: req.url.split('?')[0] ?? '/',
        user: req.session?.user,
        csrf: req.session?.csrf,
        waiting: (reply as FastifyReply & { waiting?: number }).waiting,
        flash,
        version: cfg.OKUN_VERSION,
        envLabel: ENV_LABEL[cfg.OKUN_ENV],
        simulation: deps.simulation,
      };
      return reply.code(status).type('text/html; charset=utf-8').send(layout(ctx, body));
    },
  };

  // Zähler der wartenden Aufträge für die Navigation.
  app.addHook('preHandler', async (req, reply) => {
    if (!req.session || req.method !== 'GET' || req.ws || req.url.startsWith('/api/') || req.url.startsWith('/assets/')) return;
    const row = await db.query<{ n: number }>(`select count(*) as n from orders where status in ('waiting_approval', 'waiting_user') and not is_test`);
    (reply as FastifyReply & { waiting?: number }).waiting = row.rows[0]?.n ?? 0;
  });

  app.get('/assets/:name', { config: { offen: true } }, async (req, reply) => {
    const name = (req.params as { name: string }).name;
    const body = assets.get(name);
    if (!body) return reply.code(404).send('nicht gefunden');
    return reply.header('cache-control', 'public, max-age=3600').type(ASSETS[name]!).send(body);
  });

  app.get('/healthz', { config: { offen: true, funktion: 'betrieb.zustand' } }, async (_req, reply) => {
    try {
      await db.query('select 1');
      return await reply.send({ status: 'ok', version: cfg.OKUN_VERSION, umgebung: cfg.OKUN_ENV });
    } catch {
      return reply.code(503).send({ status: 'datenbank_nicht_erreichbar', version: cfg.OKUN_VERSION, umgebung: cfg.OKUN_ENV });
    }
  });

  app.get('/anmelden', { config: { offen: true, funktion: 'anmeldung' } }, async (req, reply) => {
    const weiter = localPath((req.query as { weiter?: string }).weiter);
    if (req.session) return reply.redirect(weiter, 303);
    // Ein bereits ausgegebenes Formular bleibt gültig, wenn die Seite erneut geladen wird (zweiter Tab, Zurück-Taste).
    const known = req.cookies.okun_vor;
    const pre = known && /^[A-Za-z0-9_-]{24}$/.test(known) ? known : randomBytes(18).toString('base64url');
    reply.setCookie('okun_vor', pre, { ...cookieOptions, maxAge: 1800 });
    return web.page(
      req,
      reply,
      'Anmelden',
      html`<form method="post" action="/anmelden" class="formular schmal">
        <input type="hidden" name="_vor" value="${pre}"><input type="hidden" name="weiter" value="${weiter}">
        <label for="email">E-Mail-Adresse</label><input id="email" name="email" type="email" autocomplete="username" required autofocus>
        <label for="kennwort">Kennwort</label><input id="kennwort" name="kennwort" type="password" autocomplete="current-password" required>
        <button type="submit" class="knopf knopf-haupt">Anmelden</button>
      </form>`,
    );
  });

  app.post('/anmelden', { config: { offen: true, funktion: 'anmeldung' } }, async (req, reply) => {
    const body = (req.body ?? {}) as { email?: string; kennwort?: string; _vor?: string; weiter?: string };
    const pre = req.cookies.okun_vor;
    const back = `/anmelden?weiter=${encodeURIComponent(localPath(body.weiter))}`;
    if (!pre || typeof body._vor !== 'string' || !safeEqual(pre, body._vor)) {
      web.flash(reply, 'schlecht', 'Das Anmeldeformular ist abgelaufen. Bitte erneut versuchen.');
      return reply.redirect(back, 303);
    }
    const result = await authenticate(db, String(body.email ?? ''), String(body.kennwort ?? ''));
    if (!result.ok) {
      await audit(db, String(body.email ?? '').slice(0, 200), 'anmeldung.abgelehnt', undefined, { grund: result.reason });
      web.flash(reply, 'schlecht', result.reason === 'locked' ? 'Das Konto ist nach mehreren Fehlversuchen vorübergehend gesperrt. Bitte in 15 Minuten erneut versuchen.' : 'E-Mail-Adresse oder Kennwort stimmen nicht.');
      return reply.redirect(back, 303);
    }
    const session = await createSession(db, result.user.id);
    await audit(db, result.user.email, 'anmeldung', { type: 'user', id: result.user.id });
    reply.clearCookie('okun_vor', cookieOptions);
    reply.setCookie(sessionCookie, session.token, { ...cookieOptions, expires: session.expiresAt });
    return reply.redirect(localPath(body.weiter), 303);
  });

  app.post('/abmelden', { config: { funktion: 'anmeldung' } }, async (req, reply) => {
    await destroySession(db, req.cookies[sessionCookie]);
    reply.clearCookie(sessionCookie, cookieOptions);
    web.flash(reply, 'info', 'Du bist abgemeldet.');
    return reply.redirect('/anmelden', 303);
  });

  return web;
}

/** Herkunftsprüfung für WebSocket-Verbindungen: nur Seiten dieser Instanz dürfen sich verbinden. */
export function sameOrigin(web: Pick<Web, 'origin'>, req: FastifyRequest): boolean {
  const header = req.headers.origin;
  if (typeof header !== 'string') return false;
  if (web.origin) return header === web.origin;
  try {
    return new URL(header).host === req.headers.host;
  } catch {
    return false;
  }
}
