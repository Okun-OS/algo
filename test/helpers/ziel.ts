import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';

/* Geprüftes Ziel der Tests: eine kleine Anwendung, deren Fehler sich gezielt ein- und ausschalten lassen,
 * samt Prüfkatalog. So lässt sich belegen, dass die Prüfinstanz jede Fehlerart findet – und nichts meldet,
 * wo kein Fehler ist. */

export type Defect =
  /** Die Startseite ist 1200 Bildpunkte breit: horizontales Scrollen auf kleineren Bildschirmen. */
  | 'ueberlauf'
  /** Die Schaltfläche „Bestellen“ (unterhalb des sichtbaren Bereichs) liegt nach dem Rollen unter einer fest stehenden Leiste. */
  | 'verdeckt'
  /** Auf der Startseite liegt ein Verweis über einem anderen. */
  | 'ueberlappung'
  /** Das Eingabefeld im Formular hat keine Beschriftung. */
  | 'beschriftung'
  /** Das gemeinsame Seitengerüst vergibt eine Kennung doppelt (betrifft jede Seite). */
  | 'kennung'
  /** Die Startseite verweist auf eine Seite, die es nicht gibt. */
  | 'verweis'
  /** Ein Skript der Startseite bricht mit einem Fehler ab. */
  | 'konsole'
  /** Die Schnittstelle antwortet mit einem Serverfehler. */
  | 'serverfehler'
  /** Die Begrüßung auf der Startseite fehlt. */
  | 'text'
  /** Die Ansicht zeigt eine andere Farbe als in der freigegebenen Referenz. */
  | 'farbe'
  /** Das Speichern des Formulars antwortet mit einem Serverfehler. */
  | 'speichern';

export const ACCOUNT = { email: 'pruefkonto@beispiel.test', password: 'Nur-fuer-Pruefungen-2026' };

const page = (title: string, body: string, layoutDefect: boolean): string => `<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>
<style>body{font-family:sans-serif;margin:16px}nav a{margin-right:12px}label{display:block}button{padding:8px 12px}</style></head>
<body><nav id="navigation"><a href="/">Start</a><a href="/formular">Formular</a><a href="/ansicht">Ansicht</a></nav>${layoutDefect ? '<div id="navigation"></div>' : ''}
<main><h1>${title}</h1>${body}</main></body></html>`;

export class TargetSite {
  url = '';
  version = 'v1';
  defects = new Set<Defect>();
  /** Die nächsten Aufrufe von /wackelig, die mit einem Serverfehler antworten. */
  flaky = 0;
  /** Gespeicherte Formulareingaben. */
  saved: string[] = [];
  /** Alle Aufrufe in der Reihenfolge ihres Eingangs („GET /pfad?abfrage“). */
  seen: string[] = [];
  private server!: Server;

  async start(): Promise<this> {
    this.server = createServer((req, res) => void this.handle(req, res).catch(() => res.writeHead(500).end()));
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((r) => this.server.close(r));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', this.url);
    this.seen.push(`${req.method} ${url.pathname}${url.search}`);
    const d = this.defects;
    const html = (status: number, title: string, body: string, headers: Record<string, string> = {}) => res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...headers }).end(page(title, body, d.has('kennung')));
    const json = (status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    const redirect = (to: string, headers: Record<string, string> = {}) => res.writeHead(303, { location: to, ...headers }).end();
    const signedIn = /(?:^|; )sitzung=ok(?:;|$)/.test(req.headers.cookie ?? '');
    const form = async (): Promise<URLSearchParams> => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
    };

    if (url.pathname === '/healthz') return void json(200, { status: 'ok', version: this.version });
    if (url.pathname === '/api/wert') return void (d.has('serverfehler') ? json(500, { ok: false }) : json(200, { ok: true, wert: 42 }));
    if (url.pathname === '/api/ich') return void (signedIn ? json(200, { konto: ACCOUNT.email }) : json(401, { fehler: 'Anmeldung erforderlich.' }));

    if (url.pathname === '/' && req.method === 'GET') {
      return void html(
        200,
        'Startseite',
        `${d.has('text') ? '' : '<p>Willkommen im Testziel.</p>'}
         <p>Hinweis: <a href="/formular">Zum Formular mit allen Angaben der Bestellung<br>öffnen</a> · <a href="/ansicht">Zur Ansicht</a></p>
         ${d.has('ueberlappung') ? '<p style="position:relative"><a href="/formular">Angaben der Bestellung ändern</a><a href="/ansicht" style="position:absolute;left:0;top:0">Ansicht zeigen</a></p>' : ''}
         ${d.has('ueberlauf') ? '<div style="width:1200px;background:#eee">Breiter Inhalt</div>' : ''}
         ${d.has('verweis') ? '<p><a href="/gibt-es-nicht">Weitere Angaben</a></p>' : ''}
         ${d.has('konsole') ? '<script>throw new Error("Auswertung kaputt")</script>' : ''}
         <div style="height:1400px"></div>
         <p><button type="button">Bestellen</button></p>
         ${d.has('verdeckt') ? '<div class="leiste" style="position:fixed;left:0;right:0;bottom:0;height:60%;background:#fffc"></div>' : ''}`,
      );
    }
    if (url.pathname === '/formular' && req.method === 'GET') {
      const note = url.searchParams.get('gespeichert');
      return void html(
        200,
        'Formular',
        `${note ? `<p role="status">Gespeichert: ${note.replace(/[<>&"]/g, '')}</p>` : ''}
         <form method="post" action="/formular">${d.has('beschriftung') ? '<input name="name">' : '<label for="name">Name</label><input id="name" name="name">'}
         <button type="submit">Speichern</button></form>`,
      );
    }
    if (url.pathname === '/formular' && req.method === 'POST') {
      if (!signedIn) return void redirect('/anmelden');
      if (d.has('speichern')) return void html(500, 'Fehler', '<p>Interner Fehler.</p>');
      const name = (await form()).get('name') ?? '';
      this.saved.push(name);
      return void redirect(`/formular?gespeichert=${encodeURIComponent(name)}`);
    }
    if (url.pathname === '/ansicht') return void html(200, 'Ansicht', `<div id="kasten" style="width:300px;height:200px;background:${d.has('farbe') ? '#c0392b' : '#1f6feb'}"></div>`);
    if (url.pathname === '/wackelig') {
      if (this.flaky > 0) {
        this.flaky -= 1;
        return void html(500, 'Fehler', '<p>Vorübergehender Fehler.</p>');
      }
      return void html(200, 'Wackelig', '<p>Stabil.</p>');
    }
    if (url.pathname === '/anmelden' && req.method === 'GET') {
      return void html(200, 'Anmelden', '<form method="post" action="/anmelden"><label for="email">E-Mail</label><input id="email" name="email" type="email"><label for="kennwort">Kennwort</label><input id="kennwort" name="kennwort" type="password"><button type="submit">Anmelden</button></form>');
    }
    if (url.pathname === '/anmelden' && req.method === 'POST') {
      const body = await form();
      if (body.get('email') === ACCOUNT.email && body.get('kennwort') === ACCOUNT.password) return void redirect('/intern', { 'set-cookie': 'sitzung=ok; Path=/; HttpOnly' });
      return void html(401, 'Anmelden', '<p>Zugangsdaten stimmen nicht.</p>');
    }
    if (url.pathname === '/intern') return void (signedIn ? html(200, 'Interner Bereich', '<p>Nur für angemeldete Konten.</p>') : redirect('/anmelden'));
    return void html(404, 'Nicht gefunden', '<p>Diese Seite gibt es nicht.</p>');
  }
}

export const TARGET = 'testziel';

export const SETTINGS = `ziel: ${TARGET}
name: Testziel
intervalle: { rauchtest_minuten: 60, vollstaendig_stunden: 24 }
ansichten:
  mobil: { breite: 390, hoehe: 844 }
  desktop: { breite: 1440, hoehe: 900 }
versionspfad: /healthz
anmeldung:
  pruefpfad: /api/ich
  schritte:
    - oeffne: /anmelden
    - fuelle: { feld: E-Mail, wert: $konto.email }
    - fuelle: { feld: Kennwort, wert: $konto.kennwort }
    - klick: { knopf: Anmelden }
    - erwarte_url: /intern
`;

export const FUNCTIONS = `funktionen:
  - { schluessel: start, name: Startseite, kritikalitaet: 1 }
  - { schluessel: formular, name: Formular speichern, kritikalitaet: 2 }
  - { schluessel: intern, name: Interner Bereich, kritikalitaet: 2 }
  - { schluessel: schnittstelle, name: Schnittstelle, kritikalitaet: 1 }
  - { schluessel: ansicht, name: Ansicht, kritikalitaet: 3 }
  - { schluessel: wackelig, name: Wackelige Seite, kritikalitaet: 3 }
`;

export const CASES = `faelle:
  - id: start
    titel: Startseite begrüßt und führt zum Formular
    funktionen: [start]
    erwartet: Die Startseite zeigt die Begrüßung und verweist auf das Formular.
    schritte:
      - oeffne: /
      - erwarte_text: Willkommen im Testziel.
      - klick: { link: Formular }
      - erwarte_url: /formular

  - id: formular
    titel: Formular speichert die Eingabe
    funktionen: [formular]
    konto: nutzer
    schreibend: true
    umgebungen: [acceptance, local]
    ansichten: [desktop]
    schritte:
      - oeffne: /formular
      - fuelle: { feld: Name, wert: 'Prüfung $lauf' }
      - klick: { knopf: Speichern }
      - erwarte_text: 'Gespeichert: Prüfung $lauf'
    aufraeumen:
      - oeffne: /formular?gespeichert=aufgeraeumt

  - id: intern
    titel: Der interne Bereich ist nur angemeldet erreichbar
    funktionen: [intern]
    konto: nutzer
    ansichten: [desktop]
    schritte:
      - oeffne: /intern
      - erwarte_text: Nur für angemeldete Konten.

  - id: schnittstelle
    titel: Die Schnittstelle liefert den Wert
    funktionen: [schnittstelle]
    art: schnittstelle
    schritte:
      - anfrage: { pfad: /api/wert }
      - erwarte: { status: 200, json: { ok: true, wert: 42 } }

  - id: ansicht
    titel: Die Ansicht entspricht der freigegebenen Referenzansicht
    funktionen: [ansicht]
    ansichten: [desktop]
    schritte:
      - oeffne: /ansicht
      - aufnahme: kasten

  - id: wackelig
    titel: Die wackelige Seite antwortet
    funktionen: [wackelig]
    ansichten: [desktop]
    schritte:
      - oeffne: /wackelig
      - erwarte_text: Stabil.
`;

// Jede Testdatei lädt dieses Modul für sich; nach ihren Tests verschwinden die angelegten Kataloge wieder.
const created: string[] = [];
afterAll(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Legt den Prüfkatalog des Testziels in einem eigenen Verzeichnis an und liefert das Verzeichnis der Kataloge. */
export function writeCatalog(overrides: { target?: string; settings?: string; functions?: string; cases?: string } = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'okun-katalog-'));
  created.push(root);
  const target = overrides.target ?? TARGET;
  mkdirSync(join(root, target, 'katalog'), { recursive: true });
  writeFileSync(join(root, target, 'einstellungen.yaml'), overrides.settings ?? SETTINGS);
  writeFileSync(join(root, target, 'funktionen.yaml'), overrides.functions ?? FUNCTIONS);
  writeFileSync(join(root, target, 'katalog', '10-faelle.yaml'), overrides.cases ?? CASES);
  return root;
}
