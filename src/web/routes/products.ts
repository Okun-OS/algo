import { many } from '../../db.js';
import { ENV_LABEL, type Order } from '../../lead/orders.js';
import { ACTION_CLASSES, ACTION_LABEL, type Env } from '../../lead/policy.js';
import { type Product, getProduct, isSimulated, listProducts, parseProduct, registerProduct } from '../../lead/products.js';
import { GLOBAL_SECRETS } from '../../lead/runtime.js';
import { type SecretInfo } from '../../lead/vault.js';
import { audit } from '../../users.js';
import { SecretValue } from '../../util/redact.js';
import { type Safe, badge, csrfField, definitionList, fmtDateTime, html, section, table } from '../html.js';
import { type Web } from '../server.js';
import { httpsLink, statusBadge } from './orders.js';

const AREA: Record<string, string> = { systems: 'OKUN Systems', workforce: 'OKUN Workforce', growth: 'OKUN Growth' };
const SOURCE: Record<string, string> = { ablage: 'geschützte Ablage', wert: 'fester Wert', hosting: 'stellt die Plattform bereit' };
const ENVS: Env[] = ['acceptance', 'production'];

/** Stand eines Platzes in der geschützten Ablage – Name, Fingerabdruck und Prüfergebnis, niemals der Wert. */
export function secretState(info: SecretInfo | undefined): Safe {
  if (!info) return badge('fehlt', 'schlecht');
  return html`${badge('hinterlegt', 'gut')} <span class="klein">Fingerabdruck <code>${info.fingerprint}</code>${info.rotated_at ? html`, erneuert ${fmtDateTime(info.rotated_at)}` : html`, seit ${fmtDateTime(info.created_at)}`}</span>`;
}

export const checkState = (info: SecretInfo | undefined): string => (info?.verified_at ? `${info.verify_result ?? 'geprüft'} (${fmtDateTime(info.verified_at)})` : info ? 'noch nicht geprüft' : '–');

const EXAMPLE = `schluessel: beispiel-portal
name: Beispiel-Portal
bereich: systems
repository: organisation/beispiel-portal
verantwortlich: name@example.org
hosting:
  anbieter: railway
umgebungen:
  acceptance: {}
variablen:
  - name: DATABASE_URL
    quelle: hosting
funktionstest:
  schritte:
    - name: Startseite antwortet
      pfad: /healthz
      erwartet:
        status: 200`;

export function registerProductRoutes(web: Web): void {
  const { app, db } = web;
  const vault = web.lead.vault;

  app.get('/produkte', { config: { funktion: 'produkte.liste' } }, async (req, reply) => {
    const user = web.user(req);
    const products = await listProducts(db);
    const body = html`
      <p class="erlaeuterung">Jedes Produkt ist mit Repository, Hosting-Projekt, Umgebungen, Domain, verantwortlicher Person und erlaubten Aktionen beschrieben. Aufträge und Zugänge gelten immer für genau ein Produkt und eine Umgebung.</p>
      ${table<Product>(
        [
          { title: 'Produkt', cell: (p) => html`<a href="/produkte/${p.key}">${p.name}</a>${p.spec.testprodukt ? html` ${badge('Testprodukt', 'info')}` : ''}` },
          { title: 'Bereich', cell: (p) => (p.area ? (AREA[p.area] ?? p.area) : 'übergreifend') },
          { title: 'Repository', cell: (p) => html`<code>${p.repo}</code>` },
          { title: 'Hosting', cell: (p) => `${p.hosting_provider}${p.hosting_project_ref ? '' : ' (Projekt noch nicht zugeordnet)'}` },
          { title: 'Adressen', cell: (p) => html`${ENVS.filter((e) => p.envs[e]?.base_url).map((e) => html`<div>${ENV_LABEL[e]}: ${httpsLink(p.envs[e]?.base_url)}</div>`)}` },
          { title: 'Verantwortlich', cell: (p) => p.responsible },
        ],
        products,
        'Noch kein Produkt registriert.',
      )}
      ${
        user.role === 'admin' && !web.testLocked(user)
          ? section(
              'Produkt registrieren oder Beschreibung aktualisieren',
              html`<form method="post" action="/produkte" class="formular">${csrfField(req.session!.csrf)}
                <label for="beschreibung">Produktbeschreibung (YAML)</label>
                <textarea id="beschreibung" name="beschreibung" rows="16" spellcheck="false" required placeholder="${EXAMPLE}"></textarea>
                <button type="submit" class="knopf knopf-haupt">Speichern</button>
              </form>`,
              { hint: 'Die Beschreibung enthält Namen und Zuordnungen, niemals Werte von Zugängen. Vom Agenten ermittelte Verweise (Projekt, Dienst, Adresse) bleiben beim Aktualisieren erhalten.' },
            )
          : ''
      }`;
    return web.page(req, reply, 'Produkte', body);
  });

  app.post('/produkte', { config: { funktion: 'produkte.registrieren', rolle: 'admin', ohneTestkonto: true } }, async (req, reply) => {
    return web.act(reply, '/produkte', async () => {
      const spec = parseProduct(String((req.body as { beschreibung?: string }).beschreibung ?? ''));
      const product = await registerProduct(db, spec);
      await audit(db, web.user(req).email, 'produkt.registriert', { type: 'product', id: product.id }, { schluessel: product.key });
      return { message: `Produkt „${product.name}“ gespeichert.`, back: `/produkte/${product.key}` };
    });
  });

  app.get('/produkte/:key', { config: { funktion: 'produkte.detail' } }, async (req, reply) => {
    const product = await getProduct(db, (req.params as { key: string }).key);
    if (!product) return reply.callNotFound();
    const user = web.user(req);
    const csrf = req.session!.csrf;
    const admin = user.role === 'admin' && !web.testLocked(user);
    const secrets = await vault.list(product.id);
    const find = (env: string, name: string) => secrets.find((s) => s.env === env && s.name === name);
    const envs = ENVS.filter((e) => product.envs[e]);
    const orders = await many<Order>(db, `select * from orders where product_id = $1 and ($2 or not is_test) order by no desc limit 10`, [product.id, user.is_test_account]);
    // Derselbe Name kann je Umgebung eigens beschrieben sein; in der Auswahl erscheint er einmal.
    const vaultVariables = [...new Map(product.spec.variablen.filter((v) => v.quelle === 'ablage').map((v) => [v.name, v])).values()];
    const rows = envs.flatMap((env) => product.spec.variablen.filter((v) => !v.umgebungen || v.umgebungen.includes(env)).map((v) => ({ env, v, info: find(env, v.name) })));

    const simulationBox = !isSimulated(product)
      ? ''
      : html`<div class="kasten kasten-warn" id="simulation">
          <p><strong>Simulationsprodukt.</strong> Aufträge für dieses Produkt arbeiten mit nachgebildeten Anbietern: Es entstehen keine echten Zugänge, Buchungen oder Kosten. Anmeldung auf den nachgebildeten Seiten: beliebige E-Mail-Adresse, Kennwort „simulation“.</p>
          ${
            !web.lead.simulation
              ? html`<p>In dieser Instanz ist die Simulation nicht eingeschaltet; Aufträge für dieses Produkt melden ein benanntes Hindernis.</p>`
              : user.role !== 'viewer'
                ? html`<form method="post" action="/produkte/${product.key}/simulation" class="inline" data-bestaetigen="Simulation zurücksetzen? Offene Aufträge dieses Produkts werden abgebrochen.">${csrfField(csrf)}
                    <button type="submit" class="knopf">Simulation zurücksetzen</button> <span class="klein">Die nachgebildeten Anbieter beginnen neu, z. B. wieder im kostenlosen Tarif.</span></form>`
                : ''
          }
        </div>`;

    const body = html`
      ${simulationBox}
      ${section(
        'Zuordnung',
        definitionList([
          ['Schlüssel', html`<code>${product.key}</code>`],
          ['Bereich', product.area ? (AREA[product.area] ?? product.area) : 'übergreifend'],
          ['Repository', html`<code>${product.repo}</code> (Standardbranch <code>${product.default_branch}</code>)`],
          ['Verantwortlich', product.responsible],
          ['Hosting', `${product.hosting_provider}${product.hosting_project_ref ? ` · Projekt ${product.hosting_project_ref}` : ' · Projekt wird beim ersten Auftrag ermittelt oder angelegt'}`],
          ['DNS-Anbieter', product.dns_provider],
          ['Erlaubte Aktionen', product.spec.erlaubte_aktionen ? html`<ul>${product.spec.erlaubte_aktionen.map((a) => html`<li>${ACTION_LABEL[a]}</li>`)}</ul>` : `alle ${ACTION_CLASSES.length} Aktionsarten nach den Freigaberegeln`],
          ['Testprodukt der Prüfinstanz', product.spec.testprodukt ? 'ja' : null],
        ]),
      )}
      ${section(
        'Umgebungen',
        table(
          [
            { title: 'Umgebung', cell: (e) => ENV_LABEL[e] },
            { title: 'Adresse', cell: (e) => httpsLink(product.envs[e]?.base_url) },
            { title: 'Eigene Domain', cell: (e) => product.envs[e]?.domain ?? '–' },
            { title: 'Hosting-Umgebung', cell: (e) => product.envs[e]?.hosting_env_ref ?? 'noch nicht zugeordnet' },
            { title: 'Dienst', cell: (e) => product.envs[e]?.service_ref ?? 'noch nicht zugeordnet' },
          ],
          envs,
        ),
      )}
      ${section(
        'Projektvariablen und Zugänge',
        html`${table(
          [
            { title: 'Variable', cell: (r) => html`<code>${r.v.name}</code>` },
            { title: 'Umgebung', cell: (r) => ENV_LABEL[r.env] },
            { title: 'Herkunft', cell: (r) => SOURCE[r.v.quelle] ?? r.v.quelle },
            { title: 'Ablage', cell: (r) => (r.v.quelle === 'ablage' ? secretState(r.info) : '–') },
            { title: 'Prüfergebnis', cell: (r) => (r.v.quelle === 'ablage' ? checkState(r.info) : '–') },
          ],
          rows,
          'Keine Variablen beschrieben.',
        )}
        ${
          admin && vaultVariables.length
            ? html`<h3>Wert hinterlegen oder erneuern</h3>
                <form method="post" action="/produkte/${product.key}/geheimnis" class="formular kompakt" autocomplete="off">${csrfField(csrf)}
                  <label for="g-name">Variable<select id="g-name" name="name">${vaultVariables.map((v) => html`<option value="${v.name}">${v.name}</option>`)}</select></label>
                  <label for="g-umgebung">Umgebung<select id="g-umgebung" name="umgebung">${envs.map((e) => html`<option value="${e}">${ENV_LABEL[e]}</option>`)}</select></label>
                  <label for="g-wert">Wert<input id="g-wert" name="wert" type="password" autocomplete="off" spellcheck="false" required></label>
                  <button type="submit" class="knopf">In die Ablage übernehmen</button>
                </form>`
            : ''
        }`,
        { hint: 'Angezeigt werden Namen, Fingerabdruck und Prüfergebnis – niemals Werte. Fehlt ein Zugang, ermittelt der Leitagent im Auftrag den benötigten Zugang und richtet ihn ein oder übergibt an dich.' },
      )}
      ${
        product.spec.integrationen.length
          ? section(
              'Angebundene Dienste',
              table(
                [
                  { title: 'Dienst', cell: (i) => (i.art === 'resend' ? 'Resend' : 'Meta') },
                  { title: 'Zweck', cell: (i) => i.zweck },
                  { title: 'Variable', cell: (i) => html`<code>${i.variable}</code>` },
                  { title: 'Berechtigung', cell: (i) => (i.art === 'resend' ? i.berechtigung : i.berechtigungen.join(', ') || '–') },
                ],
                product.spec.integrationen,
              ),
            )
          : ''
      }
      ${section(
        'Funktionstest nach dem Deployment',
        product.spec.funktionstest
          ? html`<ol>${product.spec.funktionstest.schritte.map((s) => html`<li>${s.name} <span class="klein">(${s.methode} <code>${s.pfad}</code>)</span></li>`)}</ol>`
          : html`<p class="hinweis hinweis-warn">Für dieses Produkt ist kein Funktionstest beschrieben. Ohne ihn schließt der Leitagent keinen Auftrag ab.</p>`,
      )}
      ${section(
        'Letzte Aufträge',
        table(
          [
            { title: 'Nr.', cell: (o) => html`<a href="/auftraege/${o.no}">${o.no}</a>`, num: true },
            { title: 'Auftrag', cell: (o) => o.title },
            { title: 'Umgebung', cell: (o) => ENV_LABEL[o.target_env] },
            { title: 'Status', cell: (o) => statusBadge(o.status) },
          ],
          orders,
          'Noch keine Aufträge für dieses Produkt.',
        ),
      )}`;
    return web.page(req, reply, product.name, body);
  });

  app.post('/produkte/:key/simulation', { config: { funktion: 'produkte.simulation', rolle: 'operator' } }, async (req, reply) => {
    const product = await getProduct(db, (req.params as { key: string }).key);
    if (!product) return reply.callNotFound();
    return web.act(reply, `/produkte/${product.key}`, async () => {
      const simulation = web.lead.simulation;
      if (!simulation?.active) throw new Error('Die Simulation läuft nur im Prozess der Hintergrundaufgaben (Start mit --mit-worker und OKUN_SIMULATION=1).');
      const user = web.user(req);
      await simulation.reset(product.key, user.email);
      await audit(db, user.email, 'simulation.zurueckgesetzt', { type: 'product', id: product.id });
      return 'Simulation zurückgesetzt: Die nachgebildeten Anbieter beginnen neu.';
    });
  });

  app.post('/produkte/:key/geheimnis', { config: { funktion: 'produkte.zugang', rolle: 'admin', ohneTestkonto: true } }, async (req, reply) => {
    const product = await getProduct(db, (req.params as { key: string }).key);
    if (!product) return reply.callNotFound();
    return web.act(reply, `/produkte/${product.key}`, async () => {
      const body = req.body as { name?: string; umgebung?: string; wert?: string };
      const variable = product.spec.variablen.find((v) => v.name === body.name && v.quelle === 'ablage');
      const env = ENVS.find((e) => e === body.umgebung && product.envs[e]);
      const value = typeof body.wert === 'string' ? body.wert.trim() : '';
      if (!variable || !env) throw new Error('Unbekannte Variable oder Umgebung.');
      if (!value) throw new Error('Bitte den Wert eintragen.');
      const integration = product.spec.integrationen.find((i) => i.variable === variable.name);
      const { fingerprint } = await vault.put({ productId: product.id, env, name: variable.name }, new SecretValue(value), integration?.art);
      await audit(db, web.user(req).email, 'zugang.hinterlegt', { type: 'product', id: product.id }, { name: variable.name, umgebung: env, fingerabdruck: fingerprint });
      return `Wert für ${variable.name} (${ENV_LABEL[env]}) in die geschützte Ablage übernommen.`;
    });
  });

  app.get('/verwaltung/zugaenge', { config: { funktion: 'verwaltung.zugaenge', rolle: 'admin' } }, async (req, reply) => {
    const user = web.user(req);
    const secrets = await vault.list(null, 'global');
    const names = Object.keys(GLOBAL_SECRETS) as (keyof typeof GLOBAL_SECRETS)[];
    const body = html`
      <p class="erlaeuterung">Übergreifende Zugänge des Leitagenten. Sie liegen verschlüsselt in der geschützten Ablage; angezeigt werden Name, Fingerabdruck und Prüfergebnis.</p>
      ${table(
        [
          { title: 'Name', cell: (n) => html`<code>${n}</code>` },
          { title: 'Wofür', cell: (n) => GLOBAL_SECRETS[n] },
          { title: 'Ablage', cell: (n) => secretState(secrets.find((s) => s.name === n)) },
          { title: 'Prüfergebnis', cell: (n) => checkState(secrets.find((s) => s.name === n)) },
        ],
        names,
      )}
      ${
        web.testLocked(user)
          ? ''
          : html`<form method="post" action="/verwaltung/zugaenge" class="formular kompakt" autocomplete="off">${csrfField(req.session!.csrf)}
              <label for="z-name">Zugang<select id="z-name" name="name">${names.map((n) => html`<option value="${n}">${n}</option>`)}</select></label>
              <label for="z-wert">Wert<input id="z-wert" name="wert" type="password" autocomplete="off" spellcheck="false" required></label>
              <button type="submit" class="knopf">In die Ablage übernehmen</button>
            </form>`
      }
      <p><a href="/verwaltung">Zurück zur Verwaltung</a></p>`;
    return web.page(req, reply, 'Übergreifende Zugänge', body);
  });

  app.post('/verwaltung/zugaenge', { config: { funktion: 'verwaltung.zugaenge', rolle: 'admin', ohneTestkonto: true } }, async (req, reply) =>
    web.act(reply, '/verwaltung/zugaenge', async () => {
      const body = req.body as { name?: string; wert?: string };
      const name = Object.keys(GLOBAL_SECRETS).find((n) => n === body.name);
      const value = typeof body.wert === 'string' ? body.wert.trim() : '';
      if (!name) throw new Error('Unbekannter Zugang.');
      if (!value) throw new Error('Bitte den Wert eintragen.');
      const { fingerprint } = await vault.put({ productId: null, env: 'global', name }, new SecretValue(value));
      await audit(db, web.user(req).email, 'zugang.hinterlegt', undefined, { name, umgebung: 'global', fingerabdruck: fingerprint });
      return `Wert für ${name} in die geschützte Ablage übernommen.`;
    }),
  );
}
