/* Seitenaufbau der Oberfläche. Alle eingesetzten Werte werden maskiert; nur ausdrücklich als
 * Safe gekennzeichnete Bausteine gelangen unverändert in die Seite. Inhalte aus externen Quellen
 * (Webseiten, Anbietertexte, Fehlermeldungen) sind damit immer Daten und nie Markup oder Skript. */

export class Safe {
  constructor(readonly value: string) {}
  toString(): string {
    return this.value;
  }
}

export function esc(value: unknown): string {
  return String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

function render(value: unknown): string {
  if (value === null || value === undefined || value === false || value === true) return '';
  if (value instanceof Safe) return value.value;
  if (Array.isArray(value)) return value.map(render).join('');
  if (value instanceof Date) return esc(fmtDateTime(value));
  return esc(value);
}

export function html(strings: TemplateStringsArray, ...values: unknown[]): Safe {
  let out = strings[0] ?? '';
  values.forEach((v, i) => {
    out += render(v) + (strings[i + 1] ?? '');
  });
  return new Safe(out);
}

/** Fester Baustein dieses Programms ohne Maskierung – niemals für Werte aus Daten oder Eingaben. */
export const raw = (fixed: string): Safe => new Safe(fixed);

export const join = (parts: unknown[], separator: Safe | string = ''): Safe => new Safe(parts.map(render).join(render(separator)));

const TZ = 'Europe/Berlin';
const dateTime = new Intl.DateTimeFormat('de-DE', { timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
const dateOnly = new Intl.DateTimeFormat('de-DE', { timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric' });

export function fmtDateTime(d: Date | string | null | undefined): string {
  if (!d) return '–';
  const date = typeof d === 'string' ? new Date(d) : d;
  return Number.isNaN(date.getTime()) ? '–' : dateTime.format(date).replace(',', '');
}

export function fmtDate(d: Date | string | null | undefined): string {
  if (!d) return '–';
  const date = typeof d === 'string' ? new Date(d) : d;
  return Number.isNaN(date.getTime()) ? '–' : dateOnly.format(date);
}

export function fmtAge(d: Date | null | undefined, now = Date.now()): string {
  if (!d) return '–';
  const minutes = Math.max(0, Math.round((now - d.getTime()) / 60_000));
  if (minutes < 1) return 'gerade eben';
  if (minutes < 60) return `vor ${minutes} Min.`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `vor ${hours} Std.`;
  return `vor ${Math.round(hours / 24)} Tagen`;
}

export const fmtPct = (v: number | null | undefined, digits = 1): string => (v === null || v === undefined ? 'n. v.' : `${(v * 100).toLocaleString('de-DE', { minimumFractionDigits: digits, maximumFractionDigits: digits })} %`);

export type Tone = 'neutral' | 'gut' | 'warn' | 'schlecht' | 'info';

export const badge = (text: string, tone: Tone = 'neutral'): Safe => html`<span class="marke marke-${tone}">${text}</span>`;

export interface Column<T> {
  title: string;
  cell: (row: T) => unknown;
  /** Zahlen und Daten rechtsbündig. */
  num?: boolean;
}

/** Tabelle in einem waagerecht rollbaren Rahmen, damit sie auf schmalen Bildschirmen nichts überdeckt. */
export function table<T>(columns: Column<T>[], rows: T[], empty = 'Keine Einträge.'): Safe {
  if (rows.length === 0) return html`<p class="leer">${empty}</p>`;
  return html`<div class="tabelle-rahmen" tabindex="0" role="region" aria-label="Tabelle"><table>
    <thead><tr>${columns.map((c) => html`<th scope="col"${c.num ? raw(' class="zahl"') : ''}>${c.title}</th>`)}</tr></thead>
    <tbody>${rows.map((r) => html`<tr>${columns.map((c) => html`<td${c.num ? raw(' class="zahl"') : ''}>${c.cell(r)}</td>`)}</tr>`)}</tbody>
  </table></div>`;
}

export interface NavItem {
  href: string;
  label: string;
  /** Mindestrolle; ohne Angabe für alle angemeldeten Nutzer. */
  role?: 'operator' | 'admin';
}

export const NAV: NavItem[] = [
  { href: '/', label: 'Übersicht' },
  { href: '/markt', label: 'Markt' },
  { href: '/empfehlungen', label: 'Empfehlungen' },
  { href: '/signale', label: 'Signale' },
  { href: '/quellen', label: 'Quellen' },
  { href: '/datenbedarf', label: 'Datenbedarf' },
  { href: '/auftraege', label: 'Aufträge' },
  { href: '/produkte', label: 'Produkte' },
  { href: '/pruefung', label: 'Prüfung' },
  { href: '/verwaltung', label: 'Verwaltung', role: 'admin' },
];

export interface PageContext {
  title: string;
  path: string;
  user?: { display_name: string; role: 'admin' | 'operator' | 'viewer'; is_test_account: boolean };
  csrf?: string;
  /** Aufträge, die auf eine Freigabe oder Übernahme warten. */
  waiting?: number;
  flash?: { tone: Tone; text: string } | null;
  version: string;
  envLabel: string;
  simulation?: boolean;
}

const rank = { viewer: 0, operator: 1, admin: 2 } as const;

export function layout(ctx: PageContext, body: Safe): string {
  const active = (href: string) => (href === '/' ? ctx.path === '/' : ctx.path === href || ctx.path.startsWith(`${href}/`));
  const nav = ctx.user
    ? html`<nav class="haupt" aria-label="Hauptnavigation"><ul>
        ${NAV.filter((n) => !n.role || rank[ctx.user!.role] >= rank[n.role]).map(
          (n) => html`<li><a href="${n.href}"${active(n.href) ? raw(' aria-current="page"') : ''}>${n.label}${n.href === '/auftraege' && ctx.waiting ? html` <span class="zaehler" title="Aufträge warten auf Freigabe oder Übernahme">${ctx.waiting}</span>` : ''}</a></li>`,
        )}
      </ul></nav>`
    : '';
  const account = ctx.user
    ? html`<div class="konto"><a class="konto-name" href="/konto" title="Mein Konto">${ctx.user.display_name}</a>${ctx.user.is_test_account ? html` ${badge('Testkonto', 'info')}` : ''}
        <form method="post" action="/abmelden"><input type="hidden" name="_csrf" value="${ctx.csrf ?? ''}"><button type="submit" class="knopf knopf-still">Abmelden</button></form></div>`
    : '';
  const page = html`<!doctype html>
<html lang="de">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${ctx.title} · OKUN Intelligence</title>
<link rel="stylesheet" href="/assets/app.css?v=${ctx.version}">
<script src="/assets/app.js?v=${ctx.version}" defer></script>
</head>
<body>
<a class="sprung" href="#hauptinhalt">Zum Inhalt springen</a>
${ctx.simulation ? html`<div class="banner-simulation" role="status">Simulation eingeschaltet: Simulationsprodukte arbeiten mit nachgebildeten Anbietern (keine echten Zugänge, Buchungen oder Kosten). Alle anderen Produkte arbeiten mit den echten Anbietern.</div>` : ''}
<header class="kopf">
  <div class="kopf-zeile">
    <a class="logo" href="/">OKUN Intelligence</a>
    <span class="umgebung" title="Umgebung dieser Instanz">${ctx.envLabel}</span>
    ${account}
  </div>
  ${nav}
</header>
<main id="hauptinhalt">
  ${ctx.flash ? html`<div class="hinweis hinweis-${ctx.flash.tone}" role="status">${ctx.flash.text}</div>` : ''}
  <h1>${ctx.title}</h1>
  ${body}
</main>
<footer class="fuss">OKUN Intelligence · Version ${ctx.version.slice(0, 12)}</footer>
</body>
</html>`;
  return page.value;
}

/** Verstecktes Feld mit dem Formularschutz der Sitzung. */
export const csrfField = (csrf: string): Safe => html`<input type="hidden" name="_csrf" value="${csrf}">`;

export function section(title: string, body: unknown, opts: { id?: string; hint?: unknown } = {}): Safe {
  return html`<section class="block"${opts.id ? new Safe(` id="${esc(opts.id)}"`) : ''}><h2>${title}</h2>${opts.hint ? html`<p class="erlaeuterung">${opts.hint}</p>` : ''}${body}</section>`;
}

export const definitionList = (rows: [string, unknown][]): Safe =>
  html`<dl class="werte">${rows.filter(([, v]) => v !== null && v !== undefined && v !== '').map(([k, v]) => html`<div><dt>${k}</dt><dd>${v}</dd></div>`)}</dl>`;
