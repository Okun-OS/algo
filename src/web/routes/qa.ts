import { many, maybeOne } from '../../db.js';
import { STATUS_LABEL } from '../../lead/orders.js';
import { getProduct } from '../../lead/products.js';
import { type Catalog, QA_ENVS, type QaEnv, SELF_TARGET, type Scope, coverage, criticality, isSmoke, listTargets, loadCatalog } from '../../qa/catalog.js';
import {
  type FindingListRow,
  type ReferenceRow,
  type ResultRow,
  type RunRow,
  accountState,
  decideReference,
  describeRun,
  dirOf,
  envLabel,
  getRun,
  handOver,
  listFindings,
  listReferences,
  listRuns,
  requestRun,
  rolesOf,
  runResults,
  setFindingStatus,
  storeAccount,
} from '../../qa/service.js';
import { type User, audit } from '../../users.js';
import { errorMessage } from '../../util/log.js';
import { SecretValue } from '../../util/redact.js';
import { type Safe, type Tone, badge, csrfField, definitionList, fmtAge, fmtDateTime, html, join, section, table } from '../html.js';
import { ORDER_STATUS_TONE } from '../labels.js';
import { type Web } from '../server.js';

/* Seiten der Prüfinstanz (§11): Läufe mit Belegen, Befunde und ihre Aufträge, Referenzansichten,
 * Abdeckung des Prüfkatalogs und die Testkonten, mit denen die Prüfinstanz arbeitet. */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const RUN_STATUS: Record<RunRow['status'], [string, Tone]> = {
  queued: ['wartet', 'info'],
  running: ['läuft', 'info'],
  passed: ['bestanden', 'gut'],
  failed: ['Fehler gefunden', 'schlecht'],
  error: ['nicht ausführbar', 'warn'],
};
const RESULT_STATUS: Record<ResultRow['status'], [string, Tone]> = { pass: ['bestanden', 'gut'], fail: ['fehlgeschlagen', 'schlecht'], error: ['nicht ausführbar', 'warn'], skipped: ['nicht geprüft', 'neutral'] };
const FINDING_STATUS: Record<FindingListRow['status'], [string, Tone]> = { open: ['offen', 'schlecht'], fixed: ['behoben', 'gut'], ignored: ['zurückgestellt', 'neutral'] };
const TRIGGER: Record<RunRow['trigger'], string> = { release: 'nach Veröffentlichung', schedule: 'regelmäßig', manual: 'von Hand', recheck: 'erneute Prüfung' };
const SCOPE: Record<Scope, string> = { rauchtest: 'Rauchtest', vollstaendig: 'vollständig', auswahl: 'Auswahl' };
const CRITICALITY: Record<number, string> = { 1: '1 · kritisch', 2: '2 · wichtig', 3: '3 · ergänzend' };
const REFERENCE_KIND: Record<string, string> = { vorschlag: 'Vorschlag', abweichung: 'Abweichung' };

export const runBadge = (status: RunRow['status']): Safe => badge(RUN_STATUS[status][0], RUN_STATUS[status][1]);

const seconds = (ms: number | null): string => (ms === null ? '–' : `${(ms / 1000).toLocaleString('de-DE', { maximumFractionDigits: 1 })} s`);

/** Testkonten der Prüfinstanz verändern keine echten Daten: Läufe, Befunde, Referenzen und Zugänge bleiben Personen vorbehalten. */
function assertPerson(user: User): void {
  if (user.is_test_account) throw new Error('Testkonten der Prüfinstanz dürfen nur Testdaten verändern.');
}

export function registerQaRoutes(web: Web): void {
  const { app, db, cfg, log } = web;
  const dir = dirOf({ cfg });
  const qa = { cfg, db, log, vault: web.lead.vault };

  async function catalogs(): Promise<{ target: string; catalog: Catalog | null; error: string | null }[]> {
    const out: { target: string; catalog: Catalog | null; error: string | null }[] = [];
    for (const target of await listTargets(dir)) {
      try {
        out.push({ target, catalog: await loadCatalog(target, dir), error: null });
      } catch (err) {
        out.push({ target, catalog: null, error: errorMessage(err) });
      }
    }
    return out;
  }

  /** Umgebungen, in denen ein Ziel von dieser Instanz aus geprüft werden kann. */
  async function envsOf(target: string): Promise<{ env: QaEnv; baseUrl: string | null }[]> {
    const product = await getProduct(db, target);
    const out: { env: QaEnv; baseUrl: string | null }[] = [];
    for (const env of ['production', 'acceptance'] as const) if (product?.envs[env]) out.push({ env, baseUrl: product.envs[env]?.base_url ?? null });
    // Lokal prüft die Instanz sich selbst unter ihrer eigenen Adresse.
    if (cfg.OKUN_ENV === 'local' && target === SELF_TARGET) out.push({ env: 'local', baseUrl: cfg.OKUN_BASE_URL ?? `http://127.0.0.1:${cfg.PORT}` });
    return out;
  }

  app.get('/pruefung', { config: { funktion: 'pruefung.uebersicht' } }, async (req, reply) => {
    const user = web.user(req);
    const csrf = req.session!.csrf;
    const person = !user.is_test_account;
    const all = (req.query as { befunde?: string }).befunde === 'alle';
    const [cats, runs, findings, proposals, latest] = await Promise.all([
      catalogs(),
      listRuns(db, 20),
      listFindings(db, { status: all ? undefined : 'open', limit: 100 }),
      maybeOne<{ n: number }>(db, `select count(*)::int as n from qa_reference where status = 'proposed'`),
      many<RunRow>(db, `select distinct on (target, env) * from qa_run order by target, env, requested_at desc`),
    ]);

    const targetBlocks: Safe[] = [];
    const accountRows: { name: string; target: string; env: QaEnv; role: string; present: boolean }[] = [];
    const startable: { target: string; name: string; envs: QaEnv[] }[] = [];
    for (const c of cats) {
      if (!c.catalog) {
        targetBlocks.push(html`<h3><code>${c.target}</code></h3><p class="hinweis hinweis-schlecht">Der Prüfkatalog ist ungültig und wird nicht ausgeführt: <span class="mehrzeilig">${c.error}</span></p>`);
        continue;
      }
      const { settings } = c.catalog;
      const product = await getProduct(db, c.target);
      const envs = await envsOf(c.target);
      const report = coverage(c.catalog, c.target === SELF_TARGET ? web.routes : null);
      const gaps = report.functionsWithoutCase.length + report.unknownFunctions.length + report.routesWithoutFunction.length;
      const reduced = new Set([...report.partial.map((x) => x.funktion), ...report.limited.map((x) => x.funktion)]).size;
      startable.push({ target: c.target, name: settings.name, envs: envs.filter((e) => e.baseUrl).map((e) => e.env) });
      for (const e of envs) for (const a of await accountState(qa, c.target, e.env, rolesOf(c.catalog, e.env))) accountRows.push({ name: settings.name, target: c.target, env: e.env, ...a });
      targetBlocks.push(html`
        <h3>${settings.name} <code>${c.target}</code></h3>
        ${definitionList([
          ['Prüfkatalog', html`${c.catalog.functions.length} Funktionen, ${c.catalog.cases.length} Prüffälle, davon ${c.catalog.cases.filter((x) => isSmoke(c.catalog!, x)).length} im Rauchtest · <a href="/pruefung/abdeckung#${c.target}">${gaps ? `${gaps} Funktion(en) ohne Prüffall` : 'jede Funktion hat einen Prüffall'}${reduced ? `, ${reduced} nur eingeschränkt geprüft` : ''}</a>`],
          ['Regelmäßige Prüfung der Live-Version', `Rauchtest alle ${settings.intervalle.rauchtest_minuten} Minuten, vollständiger Lauf alle ${settings.intervalle.vollstaendig_stunden} Stunden und nach jeder Veröffentlichung (Vorschlag)`],
          ['Bildschirmgrößen', `${Object.entries(settings.ansichten).map(([name, v]) => `${name} ${v.breite}×${v.hoehe}`).join(', ')} (Vorschlag)`],
          ['Browser', `${settings.browser.join(', ')} (Vorschlag)`],
          ['Bestätigte Fehler', settings.direkte_uebergabe ? 'gehen direkt als freigegebener Auftrag an Claude Code' : 'werden als Befund geführt und von Hand übergeben'],
          ['Produkt', product ? html`<a href="/produkte/${product.key}">${product.name}</a>` : html`${badge('nicht registriert', 'warn')} Ohne registriertes Produkt gibt es keine regelmäßigen Läufe und keine Übergabe an Claude Code.`],
        ])}
        ${table(
          [
            { title: 'Umgebung', cell: (e) => envLabel(e.env) },
            { title: 'Adresse', cell: (e) => e.baseUrl ?? 'noch nicht bekannt' },
            {
              title: 'Letzter Lauf',
              cell: (e) => {
                const run = latest.find((r) => r.target === c.target && r.env === e.env);
                return run ? html`${runBadge(run.status)} <a href="/pruefung/laeufe/${run.id}">${fmtDateTime(run.requested_at)}</a><br><span class="klein">${describeRun(run)}</span>` : 'noch kein Lauf';
              },
            },
          ],
          envs,
          'Für dieses Ziel ist noch keine Umgebung bekannt. Sie entsteht mit der Registrierung des Produkts und dem ersten Auftrag.',
        )}`);
    }

    const findingActions = (f: FindingListRow): Safe | string => {
      if (user.role === 'viewer' || !person) return '–';
      const active = f.order_status !== null && f.order_status !== 'done' && f.order_status !== 'cancelled';
      const button = (action: string, label: string, confirm?: string) =>
        html`<form method="post" action="/pruefung/befunde/${f.id}/${action}" class="inline"${confirm ? html` data-bestaetigen="${confirm}"` : ''}>${csrfField(csrf)}<button type="submit" class="knopf knopf-klein">${label}</button></form>`;
      return join(
        [
          f.status === 'open' && !active ? button('uebergeben', 'An Claude Code übergeben', 'Für diesen Befund einen freigegebenen Entwicklungsauftrag anlegen?') : '',
          f.status === 'open' ? button('zurueckstellen', 'Zurückstellen') : '',
          f.status !== 'open' ? button('oeffnen', 'Wieder öffnen') : '',
        ],
        ' ',
      );
    };

    const body = html`
      <p class="erlaeuterung">Die Prüfinstanz prüft die veröffentlichte Software im Browser und über ihre Schnittstellen: vollständige Abläufe, Rückmeldungen, Darstellung auf mehreren Bildschirmgrößen und Verweise. Bestätigte Fehler gehen mit Schritten zur Reproduktion als Auftrag an Claude Code; der Auftrag bleibt offen, bis die Prüfung auf der veröffentlichten Version besteht.</p>
      ${section('Geprüfte Ziele', targetBlocks.length ? join(targetBlocks) : html`<p class="leer">Es ist kein Prüfkatalog hinterlegt (Verzeichnis <code>qa/</code>).</p>`, { id: 'ziele' })}
      ${section(
        all ? 'Befunde' : 'Offene Befunde',
        html`${table(
          [
            { title: 'Befund', cell: (f) => html`${f.title}<br><span class="klein">Prüffall <code>${f.case_id}</code> · Funktion <code>${f.function_key}</code>${f.detail.lauf ? html` · <a href="/pruefung/laeufe/${f.detail.lauf}">Belege</a>` : ''}</span>` },
            { title: 'Stand', cell: (f) => badge(FINDING_STATUS[f.status][0], FINDING_STATUS[f.status][1]) },
            { title: 'Umgebung', cell: (f) => (f.env ? envLabel(f.env) : '–') },
            { title: 'Festgestellt', cell: (f) => html`${f.occurrences}-mal<br><span class="klein">zuerst ${fmtDateTime(f.first_seen_at)}, zuletzt ${fmtAge(f.last_seen_at)}</span>` },
            { title: 'Auftrag', cell: (f) => (f.order_no ? html`<a href="/auftraege/${f.order_no}">Auftrag ${f.order_no}</a> ${badge(STATUS_LABEL[f.order_status!], ORDER_STATUS_TONE[f.order_status!] ?? 'neutral')}` : 'kein Auftrag') },
            { title: 'Aktion', cell: findingActions },
          ],
          findings,
          all ? 'Bisher kein Befund.' : 'Kein offener Befund.',
        )}
        <p class="klein">${all ? html`<a href="/pruefung">Nur offene Befunde zeigen</a>` : html`<a href="/pruefung?befunde=alle">Auch behobene und zurückgestellte Befunde zeigen</a>`}</p>`,
        { id: 'befunde', hint: 'Wiederholte Funde desselben Fehlers werden demselben offenen Auftrag zugeordnet.' },
      )}
      ${section(
        'Letzte Läufe',
        table(
          [
            { title: 'Angefordert', cell: (r) => html`<a href="/pruefung/laeufe/${r.id}">${fmtDateTime(r.requested_at)}</a>` },
            { title: 'Ziel', cell: (r) => r.target },
            { title: 'Umgebung', cell: (r) => envLabel(r.env) },
            { title: 'Anlass', cell: (r) => `${TRIGGER[r.trigger]} · ${SCOPE[r.scope]}` },
            { title: 'Version', cell: (r) => r.version?.slice(0, 12) ?? '–' },
            { title: 'Status', cell: (r) => runBadge(r.status) },
            { title: 'Ergebnis', cell: (r) => describeRun(r) },
          ],
          runs,
          'Noch kein Prüflauf.',
        ),
        { id: 'laeufe' },
      )}
      ${section(
        'Referenzansichten',
        html`<p>${proposals?.n ? html`${badge(`${proposals.n} offen`, 'warn')} Ansichten warten auf die Freigabe als Referenz.` : 'Keine Ansicht wartet auf eine Freigabe.'} <a href="/pruefung/referenzen">Referenzansichten ansehen</a> · <a href="/pruefung/muster">Musterseite der Bedienelemente</a></p>`,
        { hint: 'Visuelle Prüfungen vergleichen Aufnahmen mit freigegebenen Referenzansichten. Eine neue oder abweichende Ansicht wird erst nach deiner Freigabe zur Referenz.' },
      )}
      ${
        user.role !== 'viewer'
          ? section(
              'Prüflauf starten',
              !person
                ? html`<p class="leer">Testkonten der Prüfinstanz können keine Prüfläufe anfordern: Ein Prüffall löst keinen weiteren Lauf aus.</p>`
                : startable.some((s) => s.envs.length)
                ? html`<form method="post" action="/pruefung/laeufe" class="formular kompakt">${csrfField(csrf)}
                    <label for="p-ziel">Ziel<select id="p-ziel" name="ziel">${startable.filter((s) => s.envs.length).map((s) => html`<option value="${s.target}">${s.name}</option>`)}</select></label>
                    <label for="p-umgebung">Umgebung<select id="p-umgebung" name="umgebung">${QA_ENVS.filter((e) => startable.some((s) => s.envs.includes(e))).map((e) => html`<option value="${e}">${envLabel(e)}</option>`)}</select></label>
                    <label for="p-umfang">Umfang<select id="p-umfang" name="umfang"><option value="rauchtest">Rauchtest (kritische Funktionen)</option><option value="vollstaendig">Vollständig (alle Prüffälle)</option></select></label>
                    <button type="submit" class="knopf">Prüflauf anfordern</button>
                  </form>`
                : html`<p class="leer">Für kein Ziel ist eine Adresse bekannt. Zuerst das Produkt registrieren und einrichten.</p>`,
              { id: 'starten', hint: 'Den Lauf führt der Dienst der Prüfinstanz aus („okun qa dienst“ oder Start mit „--mit-pruefung“). Testkonten können keine Läufe anfordern.' },
            )
          : ''
      }
      ${section(
        'Testkonten der Prüfinstanz',
        html`${table(
          [
            { title: 'Ziel', cell: (a) => a.name },
            { title: 'Umgebung', cell: (a) => envLabel(a.env) },
            { title: 'Rolle', cell: (a) => html`<code>${a.role}</code>` },
            { title: 'Zugangsdaten', cell: (a) => (a.present ? badge('hinterlegt', 'gut') : badge('fehlen', 'warn')) },
          ],
          accountRows,
          'Der Prüfkatalog braucht keine Testkonten oder es ist noch keine Umgebung bekannt.',
        )}
        ${
          user.role === 'admin' && !web.testLocked(user) && startable.length
            ? html`<h3>Zugangsdaten eines Testkontos hinterlegen</h3>
                <form method="post" action="/pruefung/konten" class="formular kompakt" autocomplete="off">${csrfField(csrf)}
                  <label for="k-ziel">Ziel<select id="k-ziel" name="ziel">${startable.map((s) => html`<option value="${s.target}">${s.name}</option>`)}</select></label>
                  <label for="k-umgebung">Umgebung<select id="k-umgebung" name="umgebung"><option value="acceptance">Abnahme</option><option value="production">Produktion</option></select></label>
                  <label for="k-rolle">Rolle<input id="k-rolle" name="rolle" required maxlength="30" pattern="[a-z][a-z0-9_\\-]*" autocomplete="off"></label>
                  <label for="k-email">E-Mail-Adresse des Testkontos<input id="k-email" name="email" type="email" required autocomplete="off"></label>
                  <label for="k-kennwort">Kennwort des Testkontos<input id="k-kennwort" name="kennwort" type="password" required autocomplete="new-password" spellcheck="false"></label>
                  <button type="submit" class="knopf">In die Ablage übernehmen</button>
                </form>`
            : ''
        }`,
        {
          id: 'konten',
          hint: 'Abläufe mit Schreibzugriffen laufen mit eigens angelegten Testkonten: Sie verändern nur Testdaten; in der Produktion sind Funktionen gesperrt, die echte Daten verändern. Das Konto selbst legst du im geprüften System an (Verwaltung › Konto anlegen, Haken „Testkonto“); hier hinterlegst du seine Zugangsdaten. Angezeigt wird nur, ob sie vorliegen. Lokal stehen sie in der Umgebung des Prozesses (OKUN_QA_<ROLLE>_EMAIL, OKUN_QA_<ROLLE>_KENNWORT).',
        },
      )}`;
    return web.page(req, reply, 'Prüfung', body);
  });

  app.post('/pruefung/laeufe', { config: { funktion: 'pruefung.lauf_starten', rolle: 'operator' } }, async (req, reply) =>
    web.act(reply, '/pruefung', async () => {
      const user = web.user(req);
      // Ein Prüffall darf keinen weiteren Lauf auslösen: Testkonten fordern keine Läufe an.
      if (user.is_test_account) throw new Error('Testkonten der Prüfinstanz können keine Prüfläufe anfordern.');
      const body = req.body as { ziel?: string; umgebung?: string; umfang?: string };
      const target = String(body.ziel ?? '');
      const env = QA_ENVS.find((e) => e === body.umgebung);
      const scope: Scope = body.umfang === 'vollstaendig' ? 'vollstaendig' : 'rauchtest';
      const catalog = await loadCatalog(target, dir);
      if (!catalog) throw new Error('Für dieses Ziel ist kein Prüfkatalog hinterlegt.');
      if (!env || !(await envsOf(target)).some((e) => e.env === env && e.baseUrl)) throw new Error('Für diese Umgebung ist keine Adresse bekannt.');
      const id = await requestRun(qa, { target, env, scope, trigger: 'manual', requestedBy: user.email });
      await audit(db, user.email, 'prueflauf.angefordert', { type: 'qa_run', id }, { ziel: target, umgebung: env, umfang: scope });
      return { message: `Prüflauf für ${catalog.settings.name} (${envLabel(env)}) angefordert.`, back: `/pruefung/laeufe/${id}` };
    }),
  );

  app.get('/pruefung/laeufe/:id', { config: { funktion: 'pruefung.lauf' } }, async (req, reply) => {
    const run = await getRun(db, (req.params as { id: string }).id);
    if (!run) return reply.callNotFound();
    const results = await runResults(db, run.id);
    const order = run.order_id ? await maybeOne<{ no: number; title: string }>(db, 'select no, title from orders where id = $1', [run.order_id]) : undefined;
    const waiting = run.status === 'queued' && Date.now() - run.requested_at.getTime() > 3 * 60_000;
    const open = run.status === 'queued' || run.status === 'running';
    const notable = results.filter((r) => r.status !== 'pass' || r.unstable || (r.detail.aufnahmen ?? []).some((a) => a.stand !== 'gleich'));

    const evidence = (r: ResultRow): Safe => {
      const images = r.artifacts.filter((a) => a.kind !== 'log');
      const failures = r.detail.fehler ?? [];
      return html`<details class="pruef-detail"${r.status === 'fail' ? html` open` : ''}>
        <summary>${badge(RESULT_STATUS[r.status][0], RESULT_STATUS[r.status][1])} <code>${r.case_id}</code>${r.viewport !== '-' ? ` · ${r.viewport}` : ''} – ${r.title}${r.unstable ? html` ${badge('erst in der Wiederholung bestanden', 'warn')}` : ''}</summary>
        ${r.message ? html`<p>${r.message}</p>` : ''}
        ${failures.length ? html`<h4>Tatsächliches Ergebnis</h4><ul class="eintraege">${failures.map((f) => html`<li>${f.message}${f.expected ? html`<br><span class="klein">Erwartet: ${f.expected}</span>` : ''}</li>`)}</ul>` : ''}
        ${(r.detail.schritte ?? []).length ? html`<h4>Schritte zur Reproduktion</h4><ol class="eintraege">${(r.detail.schritte ?? []).map((s) => html`<li>${s}</li>`)}</ol>` : ''}
        ${(r.detail.protokoll ?? []).length ? html`<h4>Bereinigtes Protokoll</h4><ul class="eintraege klein">${(r.detail.protokoll ?? []).map((l) => html`<li>${l}</li>`)}</ul>` : ''}
        ${
          images.length
            ? html`<h4>Aufnahmen</h4><ul class="pruef-bilder">${images.map(
                (a) => html`<li><a href="/pruefung/belege/${a.id}"><img src="/pruefung/belege/${a.id}" alt="${a.kind === 'diff' ? 'Abweichung zur Referenzansicht' : 'Aufnahme'}: ${a.name}, ${r.case_id}, ${r.viewport}" loading="lazy"></a><span class="klein">${a.kind === 'diff' ? 'Abweichung' : a.name === 'fehler' ? 'Zeitpunkt des Fehlers' : `Ansicht „${a.name}“`}</span></li>`,
              )}</ul>`
            : ''
        }
      </details>`;
    };

    const body = html`<div id="lauf"${open ? html` data-aktualisieren="5"` : ''}>
      ${waiting ? html`<p class="hinweis hinweis-warn">Der Lauf wartet seit ${fmtAge(run.requested_at).replace('vor ', '')} auf die Prüfinstanz. Läuft ihr Dienst („okun qa dienst“ oder Start mit „--mit-pruefung“)?</p>` : ''}
      ${section(
        'Lauf',
        definitionList([
          ['Status', html`${runBadge(run.status)} ${describeRun(run)}`],
          ['Ziel', html`${run.target} · ${envLabel(run.env)} · ${run.base_url}`],
          ['Geprüfte Version', run.version ?? 'unbekannt'],
          ['Anlass', `${TRIGGER[run.trigger]} · ${SCOPE[run.scope]}${run.cases ? ` (${run.cases.join(', ')})` : ''}`],
          ['Auftrag', order ? html`<a href="/auftraege/${order.no}">Auftrag ${order.no} · ${order.title}</a>` : null],
          ['Angefordert', `${fmtDateTime(run.requested_at)} von ${run.requested_by}`],
          ['Ausgeführt', run.started_at ? `${fmtDateTime(run.started_at)}${run.finished_at ? ` bis ${fmtDateTime(run.finished_at)}` : ''}` : null],
          ['Befunde', (run.summary.befunde ?? []).length ? html`<ul>${(run.summary.befunde ?? []).map((b) => html`<li>${b.titel}${b.neu ? html` ${badge('neu', 'info')}` : ''}${b.auftrag ? html` → <a href="/auftraege/${b.auftrag}">Auftrag ${b.auftrag}</a>` : ' · kein Auftrag'}</li>`)}</ul>` : null],
          ['Referenzansichten', run.summary.referenzen_offen ? html`${run.summary.referenzen_offen} Ansicht(en) ohne freigegebene Referenz · <a href="/pruefung/referenzen">zur Freigabe</a>` : null],
        ]),
      )}
      ${notable.length ? section('Auffälligkeiten mit Belegen', join(notable.map(evidence)), { id: 'auffaelligkeiten' }) : ''}
      ${section(
        'Alle Prüfungen',
        table(
          [
            { title: 'Prüffall', cell: (r) => html`<code>${r.case_id}</code><br><span class="klein">${r.title}</span>` },
            { title: 'Bildschirm', cell: (r) => (r.viewport === '-' ? 'Schnittstelle' : r.viewport) },
            { title: 'Ergebnis', cell: (r) => html`${badge(RESULT_STATUS[r.status][0], RESULT_STATUS[r.status][1])}${r.unstable ? html` ${badge('instabil', 'warn')}` : ''}` },
            { title: 'Durchläufe', cell: (r) => r.attempts, num: true },
            { title: 'Dauer', cell: (r) => seconds(r.duration_ms), num: true },
            { title: 'Meldung', cell: (r) => r.message ?? '' },
          ],
          results,
          open ? 'Noch keine Ergebnisse.' : 'Der Lauf hat keine Prüfung ausgeführt.',
        ),
        { id: 'ergebnisse' },
      )}
    </div>
    <p><a href="/pruefung">Zur Prüfung</a></p>`;
    return web.page(req, reply, `Prüflauf vom ${fmtDateTime(run.requested_at)}`, body);
  });

  app.get('/pruefung/belege/:id', { config: { funktion: 'pruefung.lauf' } }, async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const artifact = UUID.test(id) ? await maybeOne<{ content_type: string; data: Buffer }>(db, 'select content_type, data from qa_artifact where id = $1', [id]) : undefined;
    if (!artifact) return reply.callNotFound();
    // Belege werden nur als Bild oder Text ausgeliefert, nie als aktive Inhalte.
    const type = artifact.content_type === 'image/png' ? 'image/png' : 'text/plain; charset=utf-8';
    return reply.header('content-disposition', 'inline').type(type).send(artifact.data);
  });

  app.post('/pruefung/befunde/:id/:aktion', { config: { funktion: 'pruefung.befund', rolle: 'operator' } }, async (req, reply) =>
    web.act(reply, '/pruefung#befunde', async () => {
      const { id, aktion } = req.params as { id: string; aktion: string };
      const user = web.user(req);
      assertPerson(user);
      if (aktion === 'uebergeben') {
        const order = await handOver({ db, cfg }, id, user.email);
        await audit(db, user.email, 'befund.uebergeben', { type: 'qa_finding', id }, { auftrag: order.no });
        return { message: `Der Befund ist als Auftrag ${order.no} an den Leitagenten übergeben.`, back: `/auftraege/${order.no}` };
      }
      if (aktion !== 'zurueckstellen' && aktion !== 'oeffnen') throw new Error('Unbekannte Aktion.');
      await setFindingStatus(db, id, aktion === 'oeffnen' ? 'open' : 'ignored');
      await audit(db, user.email, `befund.${aktion}`, { type: 'qa_finding', id });
      return aktion === 'oeffnen' ? 'Der Befund ist wieder offen.' : 'Der Befund ist zurückgestellt: Er erzeugt keinen Auftrag, bis er wieder geöffnet wird.';
    }),
  );

  app.get('/pruefung/referenzen', { config: { funktion: 'pruefung.referenzen' } }, async (req, reply) => {
    const user = web.user(req);
    const csrf = req.session!.csrf;
    const mayDecide = user.role !== 'viewer' && !user.is_test_account;
    const [proposals, approved] = await Promise.all([listReferences(db, 'proposed'), listReferences(db, 'approved')]);
    const label = (r: ReferenceRow) => html`<code>${r.case_id}</code> · Ansicht „${r.shot}“ · ${r.viewport} · ${r.browser} · ${envLabel(r.env)} · Bild ${r.width}×${r.height}`;
    const image = (r: ReferenceRow, kind: 'vorschlag' | 'abweichung' | 'referenz', id: string = r.id) =>
      html`<li><a href="/pruefung/referenzen/${id}/bild${kind === 'abweichung' ? '?art=abweichung' : ''}"><img src="/pruefung/referenzen/${id}/bild${kind === 'abweichung' ? '?art=abweichung' : ''}" alt="${REFERENCE_KIND[kind] ?? 'Freigegebene Referenz'}: ${r.case_id}, ${r.shot}, ${r.viewport}" loading="lazy"></a><span class="klein">${REFERENCE_KIND[kind] ?? 'Freigegebene Referenz'}</span></li>`;
    const body = html`
      ${section(
        'Zur Freigabe',
        proposals.length
          ? join(
              proposals.map((p) => {
                const current = approved.find((a) => a.target === p.target && a.env === p.env && a.case_id === p.case_id && a.shot === p.shot && a.viewport === p.viewport && a.browser === p.browser);
                return html`<article class="pruef-referenz">
                  <h3>${label(p)}</h3>
                  <p class="klein">${current ? (p.ratio !== null ? `Weicht in ${(p.ratio * 100).toLocaleString('de-DE', { maximumFractionDigits: 2 })} % der Bildpunkte von der freigegebenen Referenz ab.` : 'Weicht von der freigegebenen Referenz ab (andere Bildgröße).') : 'Für diese Ansicht gibt es noch keine freigegebene Referenz.'} Aufgenommen ${fmtDateTime(p.created_at)}${p.run_id ? html` · <a href="/pruefung/laeufe/${p.run_id}">zum Lauf</a>` : ''}</p>
                  <ul class="pruef-bilder">${image(p, 'vorschlag')}${current ? image(current, 'referenz', current.id) : ''}${p.has_diff ? image(p, 'abweichung') : ''}</ul>
                  ${
                    mayDecide
                      ? html`<form method="post" action="/pruefung/referenzen/${p.id}" class="zeile">${csrfField(csrf)}
                          <button type="submit" name="entscheidung" value="freigeben" class="knopf knopf-haupt">Als Referenz freigeben</button>
                          <button type="submit" name="entscheidung" value="verwerfen" class="knopf">Verwerfen</button>
                        </form>`
                      : ''
                  }
                </article>`;
              }),
            )
          : html`<p class="leer">Keine Ansicht wartet auf eine Freigabe.</p>`,
        { id: 'vorschlaege', hint: 'Mit der Freigabe ersetzt der Vorschlag die bisherige Referenz. Verwirfst du ihn, bleibt die bisherige Referenz gültig und die Abweichung gilt weiter als Fehler.' },
      )}
      ${section(
        'Freigegebene Referenzansichten',
        table(
          [
            { title: 'Ansicht', cell: (r) => html`<a href="/pruefung/referenzen/${r.id}/bild">${label(r)}</a>` },
            { title: 'Ziel', cell: (r) => r.target },
            { title: 'Freigegeben', cell: (r) => `${fmtDateTime(r.approved_at)} von ${r.approved_by ?? '–'}` },
          ],
          approved,
          'Noch keine freigegebene Referenzansicht.',
        ),
        { id: 'freigegeben' },
      )}
      <p><a href="/pruefung">Zur Prüfung</a></p>`;
    return web.page(req, reply, 'Referenzansichten', body);
  });

  app.get('/pruefung/referenzen/:id/bild', { config: { funktion: 'pruefung.referenzen' } }, async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const diff = (req.query as { art?: string }).art === 'abweichung';
    const row = UUID.test(id) ? await maybeOne<{ image: Buffer; diff: Buffer | null }>(db, 'select image, diff from qa_reference where id = $1', [id]) : undefined;
    const data = diff ? row?.diff : row?.image;
    if (!data) return reply.callNotFound();
    return reply.header('content-disposition', 'inline').type('image/png').send(data);
  });

  app.post('/pruefung/referenzen/:id', { config: { funktion: 'pruefung.referenzen', rolle: 'operator' } }, async (req, reply) =>
    web.act(reply, '/pruefung/referenzen', async () => {
      const user = web.user(req);
      assertPerson(user);
      const decision = (req.body as { entscheidung?: string }).entscheidung;
      if (decision !== 'freigeben' && decision !== 'verwerfen') throw new Error('Unbekannte Entscheidung.');
      const id = (req.params as { id: string }).id;
      const ref = await decideReference(db, id, decision === 'freigeben', user.email);
      await audit(db, user.email, decision === 'freigeben' ? 'referenz.freigegeben' : 'referenz.verworfen', { type: 'qa_reference', id }, { ziel: ref.target, umgebung: ref.env, fall: ref.case_id, ansicht: ref.shot, bildschirm: ref.viewport, bild: ref.image_hash.slice(0, 16) });
      return decision === 'freigeben' ? `Ansicht „${ref.shot}“ (${ref.viewport}) ist als Referenz freigegeben.` : `Vorschlag für „${ref.shot}“ (${ref.viewport}) verworfen.`;
    }),
  );

  app.get('/pruefung/abdeckung', { config: { funktion: 'pruefung.abdeckung' } }, async (req, reply) => {
    const blocks: Safe[] = [];
    for (const c of await catalogs()) {
      if (!c.catalog) {
        blocks.push(section(c.target, html`<p class="hinweis hinweis-schlecht">Der Prüfkatalog ist ungültig: <span class="mehrzeilig">${c.error}</span></p>`, { id: c.target }));
        continue;
      }
      const catalog = c.catalog;
      const report = coverage(catalog, c.target === SELF_TARGET ? web.routes : null);
      const gap = (title: string, items: string[]) => (items.length ? html`<div class="kasten kasten-schlecht"><p><strong>${title}</strong></p><ul>${items.map((i) => html`<li><code>${i}</code></li>`)}</ul></div>` : '');
      const rows = catalog.functions
        .map((f) => ({ f, cases: catalog.cases.filter((x) => x.funktionen.includes(f.schluessel)) }))
        .sort((a, b) => a.f.kritikalitaet - b.f.kritikalitaet || a.f.schluessel.localeCompare(b.f.schluessel));
      blocks.push(
        section(
          catalog.settings.name,
          html`${report.ok ? html`<p class="hinweis hinweis-gut">Jede Funktion hat mindestens einen Prüffall.</p>` : ''}
          ${gap('Funktionen ohne Prüffall', report.functionsWithoutCase)}
          ${gap('Routen der Oberfläche ohne Funktionsschlüssel', report.routesWithoutFunction)}
          ${gap('Funktionsschlüssel, die im Funktionsverzeichnis fehlen', report.unknownFunctions)}
          ${report.unused.length ? html`<p class="hinweis hinweis-warn">Im Verzeichnis, aber von keiner Route genutzt: ${report.unused.join(', ')}</p>` : ''}
          ${report.partial.length || report.limited.length ? html`<p class="hinweis hinweis-warn">Fehlende Testabdeckung: ${report.partial.length} Funktion(en) prüft der Katalog nur teilweise, ${report.limited.length} nicht auf der Live-Version. Die Begründung steht jeweils in der Tabelle.</p>` : ''}
          ${table(
            [
              { title: 'Funktion', cell: (r) => html`${r.f.name}<br><span class="klein"><code>${r.f.schluessel}</code></span>${r.f.einschraenkung ? html`<br><span class="klein">${badge('nur teilweise geprüft', 'warn')} ${r.f.einschraenkung}</span>` : ''}` },
              { title: 'Kritikalität', cell: (r) => CRITICALITY[r.f.kritikalitaet] ?? r.f.kritikalitaet },
              { title: 'Prüffälle', cell: (r) => (r.cases.length ? join(r.cases.map((x) => html`<code>${x.id}</code>${isSmoke(catalog, x) ? ' (Rauchtest)' : ''}`), ', ') : badge('kein Prüffall', 'schlecht')) },
              {
                title: 'Geprüft in',
                cell: (r) => {
                  const envs = QA_ENVS.filter((e) => r.cases.some((x) => !x.umgebungen || x.umgebungen.includes(e)));
                  return r.cases.length === 0 ? '–' : envs.includes('production') ? envs.map(envLabel).join(', ') : html`${envs.map(envLabel).join(', ')} ${badge('nicht auf der Live-Version', 'warn')}`;
                },
              },
            ],
            rows,
          )}
          <p class="klein">Reihenfolge der Ausführung: nach Kritikalität (Vorschlag), innerhalb einer Stufe nach Kennung. ${catalog.cases.length} Prüffälle, höchste Kritikalität je Fall: ${[1, 2, 3].map((k) => `${catalog.cases.filter((x) => criticality(catalog, x) === k).length}× Stufe ${k}`).join(', ')}.</p>`,
          { id: c.target, hint: c.target === SELF_TARGET ? 'Die Funktionen dieser Anwendung ergeben sich aus den Routen der Oberfläche: Eine neue Route ohne Funktionsschlüssel oder ohne Prüffall erscheint hier als Lücke und lässt die automatische Prüfung „okun qa abdeckung“ scheitern.' : 'Funktionsverzeichnis und Prüffälle dieses Ziels werden im Prüfkatalog gepflegt.' },
        ),
      );
    }
    return web.page(req, reply, 'Abdeckung des Prüfkatalogs', html`${blocks.length ? join(blocks) : html`<p class="leer">Es ist kein Prüfkatalog hinterlegt.</p>`}<p><a href="/pruefung">Zur Prüfung</a></p>`);
  });

  app.post('/pruefung/konten', { config: { funktion: 'pruefung.konten', rolle: 'admin', ohneTestkonto: true } }, async (req, reply) =>
    web.act(reply, '/pruefung#konten', async () => {
      const user = web.user(req);
      const body = req.body as { ziel?: string; umgebung?: string; rolle?: string; email?: string; kennwort?: string };
      const env = body.umgebung === 'production' ? 'production' : body.umgebung === 'acceptance' ? 'acceptance' : null;
      if (!env) throw new Error('Umgebung: Abnahme oder Produktion.');
      const target = String(body.ziel ?? '');
      const role = String(body.rolle ?? '').trim();
      await storeAccount(qa, target, env, role, String(body.email ?? '').trim(), new SecretValue(String(body.kennwort ?? '')));
      await audit(db, user.email, 'pruefkonto.hinterlegt', { type: 'product', id: target }, { umgebung: env, rolle: role });
      return `Zugangsdaten des Testkontos (${role}, ${envLabel(env)}) in die geschützte Ablage übernommen.`;
    }),
  );

  /* Musterseite: alle Bausteine der Oberfläche mit festem Inhalt – Grundlage der Referenzansichten. */
  app.get('/pruefung/muster', { config: { funktion: 'pruefung.muster' } }, async (req, reply) => {
    const tones: Tone[] = ['neutral', 'gut', 'warn', 'schlecht', 'info'];
    const body = html`
      <p class="erlaeuterung">Diese Seite zeigt die Bausteine der Oberfläche mit festem Inhalt. Die Prüfinstanz vergleicht sie auf jeder Bildschirmgröße mit der freigegebenen Referenzansicht; die Formulare hier senden nichts ab.</p>
      ${section('Marken und Hinweise', html`<p>${join(tones.map((t) => badge(`Marke ${t}`, t)), ' ')}</p>${join(tones.filter((t) => t !== 'neutral').map((t) => html`<div class="hinweis hinweis-${t}">Hinweis der Art „${t}“ mit einem Satz, der auf schmalen Bildschirmen umbricht.</div>`))}<div class="kasten kasten-warn"><p><strong>Kasten mit Warnung.</strong> Erläuternder Text in einem hervorgehobenen Kasten.</p></div>`)}
      ${section(
        'Schaltflächen und Verweise',
        html`<p class="zeile"><button type="button" class="knopf knopf-haupt">Hauptaktion</button> <button type="button" class="knopf">Aktion</button> <button type="button" class="knopf knopf-klein">Kleine Aktion</button> <button type="button" class="knopf knopf-gefahr">Folgenreiche Aktion</button> <button type="button" class="knopf knopf-still">Stille Aktion</button></p>
        <p><a href="/pruefung">Verweis innerhalb der Anwendung</a></p>`,
      )}
      ${section(
        'Formular',
        html`<form method="get" action="/pruefung/muster" class="formular">
          <label for="m-text">Textfeld</label><input id="m-text" name="text" value="Beispielwert" autocomplete="off">
          <label for="m-auswahl">Auswahl</label><select id="m-auswahl" name="auswahl"><option>Erste Möglichkeit</option><option>Zweite Möglichkeit</option></select>
          <label for="m-lang">Mehrzeiliger Text</label><textarea id="m-lang" name="lang" rows="3">Erste Zeile
Zweite Zeile</textarea>
          <label class="inline" for="m-haken"><input id="m-haken" name="haken" type="checkbox" value="1" checked> Kästchen mit Beschriftung</label>
          <button type="submit" class="knopf knopf-haupt">Absenden (ohne Wirkung)</button>
        </form>`,
      )}
      ${section(
        'Tabelle und Werte',
        html`${table(
          [
            { title: 'Bezeichnung', cell: (r) => r.name },
            { title: 'Stand', cell: (r) => badge(r.state, r.tone) },
            { title: 'Anteil', cell: (r) => r.share, num: true },
            { title: 'Beschreibung', cell: (r) => r.text },
          ],
          [
            { name: 'Erster Eintrag', state: 'bestanden', tone: 'gut' as Tone, share: '12,5 %', text: 'Kurzer Text.' },
            { name: 'Zweiter Eintrag mit längerer Bezeichnung', state: 'offen', tone: 'warn' as Tone, share: '100,0 %', text: 'Ein längerer beschreibender Text, der in schmalen Spalten umbricht und die Tabelle waagerecht rollbar macht.' },
            { name: 'Dritter Eintrag', state: 'fehlgeschlagen', tone: 'schlecht' as Tone, share: '0,0 %', text: 'https://beispiel.test/ein/sehr/langer/pfad/ohne/leerzeichen/der/umbrechen/muss' },
          ],
        )}
        ${definitionList([
          ['Bezeichnung', 'Wert'],
          ['Längere Bezeichnung eines Werts', 'Ein Wert mit etwas mehr Text, damit der Umbruch sichtbar wird.'],
          ['Kennung', html`<code>abc-123</code>`],
        ])}
        <ul class="kacheln"><li><a href="/pruefung/muster"><span class="kachel-wert">42</span><span class="kachel-titel">Kachel mit Zahl</span></a></li><li><a href="/pruefung/muster"><span class="kachel-wert">7</span><span class="kachel-titel">Zweite Kachel</span></a></li></ul>
        <p class="leer">Leerer Zustand: Keine Einträge.</p>`,
      )}`;
    return web.page(req, reply, 'Musterseite', body);
  });
}
