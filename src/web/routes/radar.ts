import { many, maybeOne } from '../../db.js';
import { enqueue } from '../../jobs.js';
import { listProducts } from '../../lead/products.js';
import { confirmCandidate, ignoreCandidate } from '../../radar/discovery.js';
import { type AnalogOutcome } from '../../radar/evaluate.js';
import { type ImportKind, IMPORT_COLUMNS, IMPORT_LABEL, importCsv } from '../../radar/imports.js';
import { getEvaluation, verifyEvaluation } from '../../radar/pipeline.js';
import { dataGaps, marketOverview, radarCounts, recentSignals, recommendations, sourceStatus } from '../../radar/report.js';
import { DATA_REQUIREMENTS, areaLabel } from '../../radar/requirements.js';
import { unconfirmedParameters } from '../../radar/rules.js';
import { type RunRow as QaRunRow, describeRun, envLabel } from '../../qa/service.js';
import { requestEvaluation } from '../../radar/runtime.js';
import { audit } from '../../users.js';
import { type Safe, badge, csrfField, definitionList, fmtAge, fmtDate, fmtDateTime, fmtPct, html, join, raw, section, table } from '../html.js';
import { DECISION_LABEL, DECISION_TONE, FETCH_STATUS_LABEL, GAP_STATUS_LABEL, PHASE_LABEL, SIGNAL_LABEL, SOURCE_ROLE_LABEL, SUFFICIENCY_LABEL, SUFFICIENCY_TONE, TREND_LABEL } from '../labels.js';
import { type Web } from '../server.js';
import { runBadge } from './qa.js';

const AREAS = ['systems', 'workforce', 'growth'] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const decisionBadge = (decision: string, preliminary: boolean): Safe => html`${badge(DECISION_LABEL[decision] ?? decision, DECISION_TONE[decision] ?? 'neutral')}${preliminary ? html` <span class="klein">vorläufig</span>` : ''}`;

const interval = (i: [number, number] | null): string => (i ? `${fmtPct(i[0])} – ${fmtPct(i[1])}` : '–');

/** Adresse einer Quelle als Text; verlinkt wird nur eine gültige http(s)-Adresse. */
function sourceLink(locator: string): Safe {
  try {
    const u = new URL(locator);
    if (u.protocol === 'https:' || u.protocol === 'http:') return html`<a href="${u.toString()}" rel="noreferrer noopener" target="_blank" class="extern">${locator}</a>`;
  } catch {
    /* keine Adresse */
  }
  return html`${locator}`;
}

export function registerRadarRoutes(web: Web): void {
  const { app, db, ruleset } = web;
  const featureLabel = new Map(ruleset.rules.taxonomie.merkmale.map((f) => [f.key, f.label]));
  const labelOf = (key: string | null) => (key ? (featureLabel.get(key) ?? key) : '–');

  app.get('/', { config: { funktion: 'uebersicht' } }, async (req, reply) => {
    const [counts, approvals, handovers, signals, recs, orders, problems, lastEval, qa, qaOpen] = await Promise.all([
      radarCounts(db),
      many<{ id: string; no: number; title: string; change: string; project: string }>(db, `select a.id, o.no, o.title, a.change, a.project from approval a join orders o on o.id = a.order_id where a.status = 'pending' and not o.is_test order by a.requested_at`),
      many<{ id: string; no: number; title: string; action: string; provider: string; reason: string }>(db, `select h.id, o.no, o.title, h.action, h.provider, h.reason from handover h join orders o on o.id = h.order_id where h.status in ('open', 'user_controlling') and not o.is_test order by h.opened_at`),
      recentSignals(db, 6),
      recommendations(db, { limit: 200 }),
      many<{ no: number; title: string; status: string; product_name: string; updated_at: Date }>(db, `select o.no, o.title, o.status, p.name as product_name, o.updated_at from orders o join product p on p.id = o.product_id where o.status not in ('done', 'cancelled', 'draft') and not o.is_test order by o.updated_at desc limit 6`),
      sourceStatus(db, { onlyProblems: true }),
      maybeOne<{ as_of: Date; ruleset_version: string }>(db, `select as_of, ruleset_version from evaluation where not is_backtest order by created_at desc limit 1`),
      maybeOne<QaRunRow>(db, `select * from qa_run where trigger <> 'recheck' order by requested_at desc limit 1`),
      maybeOne<{ n: number }>(db, `select count(*)::int as n from qa_finding where status = 'open'`),
    ]);
    const actionable = recs.filter((r) => r.decision !== 'nicht_bewertbar' && r.decision !== 'zurueckstellen');
    const needs =
      approvals.length + handovers.length === 0
        ? html`<p class="leer">Kein Auftrag wartet auf eine Freigabe oder Übernahme.</p>`
        : html`<ul class="liste-aktion">
            ${approvals.map((a) => html`<li>${badge('Freigabe', 'warn')} <a href="/auftraege/${a.no}">Auftrag ${a.no} · ${a.title}</a><br><span class="klein">${a.project}: ${a.change}</span></li>`)}
            ${handovers.map((h) => html`<li>${badge('Übernahme', 'warn')} <a href="/uebergabe/${h.id}">Auftrag ${h.no} · ${h.title}</a><br><span class="klein">${h.provider}: ${h.action}</span></li>`)}
          </ul>`;
    const tiles: [string, string | number, string][] = [
      ['Beobachtete Anbieter', counts.anbieter_beobachtet ?? 0, '/quellen'],
      ['Quellen mit Problemen', problems.length, '/quellen?probleme=1'],
      ['Signale', counts.signale ?? 0, '/signale'],
      ['Empfehlungen mit Handlungsbedarf', actionable.length, '/empfehlungen'],
      ['Offene Datenanforderungen', counts.datenluecken_offen ?? 0, '/datenbedarf'],
      ['Kandidaten zur Prüfung', counts.anbieter_kandidaten ?? 0, '/quellen/kandidaten'],
    ];
    return web.page(
      req,
      reply,
      'Übersicht',
      html`
        ${section('Wartet auf dich', needs)}
        <section class="block"><h2>Marktbeobachtung</h2>
          <ul class="kacheln">${tiles.map(([label, value, href]) => html`<li><a href="${href}"><span class="kachel-wert">${value}</span><span class="kachel-titel">${label}</span></a></li>`)}</ul>
          <p class="erlaeuterung">${lastEval ? html`Letzte Bewertung mit Stichtag ${fmtDateTime(lastEval.as_of)}, Regelversion ${lastEval.ruleset_version}.` : 'Es liegt noch keine Bewertung vor.'}</p>
        </section>
        ${section(
          'Neueste Signale',
          table(
            [
              { title: 'Wirksam ab', cell: (s) => fmtDate(s.effective_at) },
              { title: 'Signal', cell: (s) => SIGNAL_LABEL[s.kind] ?? s.kind },
              { title: 'Anbieter', cell: (s) => s.provider },
              { title: 'Merkmal', cell: (s) => labelOf(s.feature_key) },
            ],
            signals,
            'Noch keine Signale: Signale entstehen aus dem Vergleich zweier geprüfter Stände einer Quelle.',
          ),
        )}
        ${section(
          'Aufträge in Arbeit',
          table(
            [
              { title: 'Nr.', cell: (o) => html`<a href="/auftraege/${o.no}">${o.no}</a>`, num: true },
              { title: 'Auftrag', cell: (o) => o.title },
              { title: 'Produkt', cell: (o) => o.product_name },
              { title: 'Stand', cell: (o) => fmtAge(o.updated_at) },
            ],
            orders,
            'Kein Auftrag in Arbeit.',
          ),
        )}
        ${section(
          'Prüfinstanz',
          html`${qa ? html`<p>Letzter Lauf für ${qa.target} (${envLabel(qa.env)}): ${runBadge(qa.status)} ${describeRun(qa)} · ${fmtDateTime(qa.requested_at)} · <a href="/pruefung/laeufe/${qa.id}">Ergebnis ansehen</a></p>` : html`<p class="leer">Noch kein Prüflauf.</p>`}
          <p>${qaOpen?.n ? html`${badge(`${qaOpen.n} offen`, 'schlecht')} <a href="/pruefung#befunde">Befunde ansehen</a>` : 'Kein offener Befund.'}</p>`,
        )}
      `,
    );
  });

  app.get('/markt', { config: { funktion: 'markt.uebersicht' } }, async (req, reply) => {
    const query = req.query as { segment?: string; bereich?: string };
    const segments = (await many<{ segment: string }>(db, `select distinct segment from evaluation where not is_backtest order by segment`)).map((r) => r.segment);
    const segment = segments.includes(query.segment ?? '') ? query.segment! : segments.includes('gesamt') ? 'gesamt' : (segments[0] ?? 'gesamt');
    const area = (AREAS as readonly string[]).includes(query.bereich ?? '') ? query.bereich! : null;
    const rows = (await marketOverview(db, segment, area)).sort((a, b) => (b.result.verbreitung.anteil ?? -1) - (a.result.verbreitung.anteil ?? -1));
    const filter = html`<form method="get" action="/markt" class="filter">
      <label for="segment">Segment</label>
      <select id="segment" name="segment">${segments.map((s) => html`<option value="${s}"${s === segment ? raw(' selected') : ''}>${s}</option>`)}</select>
      <label for="bereich">Bereich</label>
      <select id="bereich" name="bereich"><option value="">bereichsübergreifend</option>${AREAS.map((a) => html`<option value="${a}"${a === area ? raw(' selected') : ''}>${areaLabel(a)}</option>`)}</select>
      <button type="submit" class="knopf">Anzeigen</button>
    </form>`;
    const first = rows[0];
    return web.page(
      req,
      reply,
      'Marktübersicht',
      html`
        ${filter}
        ${first ? html`<p class="erlaeuterung">Segment „${segment}“, ${areaLabel(area)} · Stichtag ${fmtDateTime(first.as_of)} · Regelversion ${first.ruleset_version} · <a href="/markt/regeln">Regeln ansehen</a></p>` : ''}
        ${table(
          [
            { title: 'Merkmal', cell: (r) => html`<a href="/markt/bewertung/${r.evaluation_id}">${r.result.merkmal.label}</a>` },
            { title: 'Anbieter', cell: (r) => `${r.result.verbreitung.zaehler} von ${r.result.verbreitung.nenner}`, num: true },
            { title: 'Anteil', cell: (r) => fmtPct(r.result.verbreitung.anteil), num: true },
            { title: '95-%-Intervall', cell: (r) => interval(r.result.verbreitung.intervall95), num: true },
            { title: 'Vorperiode', cell: (r) => (r.result.verbreitung.vorperiode.nenner > 0 ? `${r.result.verbreitung.vorperiode.zaehler} von ${r.result.verbreitung.vorperiode.nenner}` : '–'), num: true },
            { title: 'Trend', cell: (r) => TREND_LABEL[r.result.verbreitung.trend] ?? r.result.verbreitung.trend },
            { title: 'Verbreitungsstufe', cell: (r) => PHASE_LABEL[r.result.verbreitung.phase] ?? r.result.verbreitung.phase },
            { title: 'Datenbasis', cell: (r) => badge(SUFFICIENCY_LABEL[r.result.verbreitung.belastbarkeit] ?? r.result.verbreitung.belastbarkeit, SUFFICIENCY_TONE[r.result.verbreitung.belastbarkeit] ?? 'neutral') },
            { title: 'Entscheidung', cell: (r) => decisionBadge(r.result.entscheidung.ausgabe, r.result.entscheidung.vorlaeufig) },
          ],
          rows,
          'Für diese Auswahl liegt noch keine Bewertung vor. Sie entsteht nach dem ersten Abruf der Quellen.',
        )}
        ${web.user(req).role !== 'viewer' ? html`<form method="post" action="/markt/bewerten" class="zeile">${csrfField(req.session!.csrf)}<button type="submit" class="knopf">Neu bewerten</button><span class="klein">Rechnet alle Bewertungen mit dem aktuellen Datenstand neu; unveränderte Stände werden bestätigt.</span></form>` : ''}
      `,
    );
  });

  app.post('/markt/bewerten', { config: { funktion: 'markt.neubewertung', rolle: 'operator', ohneTestkonto: true } }, async (req, reply) =>
    web.act(reply, '/markt', async () => {
      await requestEvaluation(db, 'manuell', 0);
      await audit(db, web.user(req).email, 'radar.neubewertung');
      return 'Die Neubewertung ist eingereiht und läuft im Hintergrund.';
    }),
  );

  app.get('/markt/regeln', { config: { funktion: 'markt.regeln' } }, async (req, reply) => {
    const r = ruleset.rules;
    const open = unconfirmedParameters(r);
    return web.page(
      req,
      reply,
      'Bewertungsregeln',
      html`
        ${definitionList([
          ['Regelversion', r.version],
          ['Taxonomie', `Version ${r.taxonomie.version} (${r.taxonomie.merkmale.length} Merkmale)`],
          ['Prüfsumme', html`<code>${ruleset.contentHash.slice(0, 16)}</code>`],
          ['Unbestätigte Festlegungen', open.length ? `${open.length} – Bewertungen damit gelten als vorläufig` : 'keine'],
        ])}
        <p class="erlaeuterung">Jede Regelversion ist unveränderlich. Bewertungen speichern Version und Eingangsdaten; gleiche Daten mit gleicher Version ergeben dieselbe Bewertung.</p>
        ${section(
          'Parameter',
          table(
            [
              { title: 'Parameter', cell: ([name]) => html`<code>${name}</code>` },
              { title: 'Wert', cell: ([, p]) => (p.wert === null ? 'nicht festgelegt' : String(p.wert)) },
              { title: 'Status', cell: ([, p]) => badge(p.status === 'bestaetigt' ? 'bestätigt' : p.status === 'vorschlag' ? 'Vorschlag' : 'offen', p.status === 'bestaetigt' ? 'gut' : p.status === 'vorschlag' ? 'info' : 'warn') },
              { title: 'Begründung', cell: ([, p]) => p.begruendung },
            ],
            Object.entries(r.parameter) as [string, { wert: unknown; status: string; begruendung: string }][],
          ),
        )}
        ${section(
          'Entscheidungsregeln',
          table(
            [
              { title: 'Regel', cell: (x) => x.id },
              { title: 'Ergebnis', cell: (x) => DECISION_LABEL[x.ergebnis] ?? x.ergebnis },
              { title: 'Bedingung', cell: (x) => html`<code>${JSON.stringify(x.wenn)}</code>` },
              { title: 'Begründung', cell: (x) => x.begruendung },
            ],
            r.entscheidung.regeln,
          ),
          { hint: 'Die erste zutreffende Regel gilt. Die Entscheidungsausgaben sind ein Vorschlag und noch nicht bestätigt.' },
        )}
        ${section(
          'Merkmale',
          table(
            [
              { title: 'Merkmal', cell: (f) => f.label },
              { title: 'Art', cell: (f) => f.art },
              { title: 'Prüfbar auf', cell: (f) => f.pruefbar_auf.map((role) => SOURCE_ROLE_LABEL[role] ?? role).join(', ') },
              { title: 'Begriffe', cell: (f) => f.begriffe.join(' · ') },
            ],
            r.taxonomie.merkmale,
          ),
        )}
      `,
    );
  });

  app.get('/markt/bewertung/:id', { config: { funktion: 'markt.bewertung' } }, async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const row = UUID.test(id) ? await getEvaluation(db, id) : undefined;
    if (!row) return reply.callNotFound();
    const { result: r, inputs } = row;
    const v = r.verbreitung;
    const history = await many<{ id: string; as_of: Date; created_at: Date; confirmed_at: Date | null; ruleset_version: string; decision: string; trigger: string }>(
      db,
      `select id, as_of, created_at, confirmed_at, ruleset_version, result->'entscheidung'->>'ausgabe' as decision, trigger from evaluation
       where feature_key = $1 and segment = $2 and area is not distinct from $3 and not is_backtest order by created_at desc, id desc limit 12`,
      [row.feature_key, row.segment, row.area],
    );
    const providers = [...inputs.market.current.providers].sort((a, b) => Number(b.state === 'present') - Number(a.state === 'present') || a.domain.localeCompare(b.domain));
    const analogRow = (a: AnalogOutcome) => [a.titel, a.grundlage === 'archiv' ? 'Archivdaten' : 'Bericht', a.niveauErreichtAm ? fmtDate(a.niveauErreichtAm) : '–', a.endeAm ? fmtDate(a.endeAm) : a.laeuftNoch ? 'dauert an' : '–', a.restMonate === null ? '–' : `${a.laeuftNoch ? 'mindestens ' : ''}${a.restMonate} Monate`];
    return web.page(
      req,
      reply,
      `${r.merkmal.label} – Bewertung`,
      html`
        <p class="erlaeuterung">Segment „${row.segment}“ · ${areaLabel(row.area)} · Stichtag ${fmtDateTime(row.as_of)} · Regelversion ${row.ruleset_version}${row.is_backtest ? ' · Rücktest' : ''} · <a href="/markt?segment=${row.segment}${row.area ? `&bereich=${row.area}` : ''}">zur Marktübersicht</a></p>
        <section class="block entscheidung">
          <h2>Entscheidung</h2>
          <p class="gross">${decisionBadge(r.entscheidung.ausgabe, r.entscheidung.vorlaeufig)}</p>
          ${definitionList([
            ['Begründung', `${r.entscheidung.begruendung} (Regel ${r.entscheidung.regel})`],
            ['Nächster Schritt', r.entscheidung.naechsterSchritt],
            ['Belegstärke', `${r.belegstaerke.klasse} (Regel ${r.belegstaerke.regel})`],
            ['Vorläufig, weil unbestätigt', r.entscheidung.unbestaetigteParameter.length ? r.entscheidung.unbestaetigteParameter.join(', ') : null],
          ])}
        </section>
        ${section(
          'Marktverbreitung',
          html`${definitionList([
            ['Anbieter mit Merkmal', `${v.zaehler} von ${v.nenner} prüfbaren Anbietern (${fmtPct(v.anteil)})`],
            ['95-%-Intervall', interval(v.intervall95)],
            ['Abdeckung', `${v.nenner} von ${v.bekannteAnbieter} beobachteten Anbietern prüfbar (${fmtPct(v.abdeckung)})`],
            ['Vorperiode', v.vorperiode.nenner > 0 ? `${v.vorperiode.zaehler} von ${v.vorperiode.nenner} (${fmtPct(v.vorperiode.anteil)})` : 'kein Vergleichsstand'],
            ['Identische Anbieterbasis', v.panel.anbieter > 0 ? `${v.panel.anbieter} Anbieter in beiden Zeiträumen prüfbar: ${v.panel.vorher} → ${v.panel.jetzt}` : 'keine gemeinsame Basis'],
            ['Trend', `${TREND_LABEL[v.trend] ?? v.trend}${v.trendGrundlage ? ` (Grundlage: ${v.trendGrundlage === 'zeitreihe' ? 'Zeitreihe' : 'identische Anbieterbasis'})` : ''}`],
            ['Verbreitungsstufe', `${PHASE_LABEL[v.phase] ?? v.phase} – nach der Höhe des Anteils eingestuft; die Richtung zeigt der Trend`],
            ['Höchststand', v.hoechststand ? `${fmtPct(v.hoechststand.anteil)} am ${fmtDate(v.hoechststand.asOf)}` : null],
            ['Datenbasis', badge(SUFFICIENCY_LABEL[v.belastbarkeit] ?? v.belastbarkeit, SUFFICIENCY_TONE[v.belastbarkeit] ?? 'neutral')],
          ])}`,
        )}
        ${section(
          'Bezug zu OKUN',
          definitionList([
            ['Eigenes Angebot', r.okun.angebot],
            ['Relevanz', r.okun.relevanz],
            ['Zugeordnete Angebote', r.okun.angebote.length ? r.okun.angebote.map((o) => `${o.name} (${o.status})`).join(', ') : 'keine'],
            ['Wirkung im Vertrieb', `${r.wirkung.status.replace(/_/g, ' ')} – ${r.wirkung.grund}`],
            ['Wirtschaftlichkeit', `${r.wirtschaftlichkeit.status.replace(/_/g, ' ')} – ${r.wirtschaftlichkeit.grund}`],
          ]),
        )}
        ${section(
          'Zeitfenster und historische Vergleichsfälle',
          html`${definitionList([
            ['Zeitfenster', r.zeitfenster.klasse],
            ['Verbleibende Nachfrage', r.zeitfenster.restMonate ? `${r.zeitfenster.restMonate.min} bis ${r.zeitfenster.restMonate.max} Monate, Median ${r.zeitfenster.restMonate.medianIstUntergrenze ? 'mindestens ' : ''}${r.zeitfenster.restMonate.median}` : 'nicht bestimmbar'],
            ['Pilot erreichbar', `${r.zeitfenster.pilotErreichbar}${r.zeitfenster.vorlauf.pilotTermin ? ` (frühestens ${fmtDate(r.zeitfenster.vorlauf.pilotTermin)})` : ''}`],
            ['Verkaufsreife erreichbar', `${r.zeitfenster.verkaufsreifeErreichbar}${r.zeitfenster.vorlauf.verkaufsreifeTermin ? ` (frühestens ${fmtDate(r.zeitfenster.vorlauf.verkaufsreifeTermin)})` : ''}`],
            ['Grundlage der Vorlaufzeit', r.zeitfenster.vorlauf.grundlage],
          ])}
          ${table(
            [
              { title: 'Vergleichsfall', cell: (a: string[]) => a[0] },
              { title: 'Grundlage', cell: (a) => a[1] },
              { title: 'Heutiges Niveau erreicht am', cell: (a) => a[2] },
              { title: 'Nachfrage endete am', cell: (a) => a[3] },
              { title: 'Verbleibend ab damaligem Stand', cell: (a) => a[4] },
            ],
            r.zeitfenster.vergleichsfaelle.map(analogRow),
            'Keine auswertbaren Vergleichsfälle. Der Vergleich nutzt ausschließlich Daten, die zum damaligen Zeitpunkt vorlagen.',
          )}`,
        )}
        ${section(
          'Belege je Anbieter',
          table(
            [
              { title: 'Anbieter', cell: (p) => p.name },
              { title: 'Merkmal', cell: (p) => (p.state === 'present' ? badge('vorhanden', 'gut') : badge('nicht gefunden', 'neutral')) },
              {
                title: 'Quelle, Prüfzeitpunkt und wörtlicher Beleg',
                cell: (p) => html`<ul class="belege">${p.sources.map((s) => html`<li>${SOURCE_ROLE_LABEL[s.role] ?? s.role}: ${sourceLink(s.locator)} · geprüft ${fmtDateTime(s.checkedAt)}${s.origin !== 'live' ? ` (${s.origin})` : ''}${s.evidence ? html`<blockquote>${s.evidence}</blockquote>` : ''}</li>`)}</ul>`,
              },
            ],
            providers,
            'Im Beobachtungszeitraum wurde keine Quelle dieses Segments erfolgreich geprüft.',
          ),
          { hint: 'Ein fehlgeschlagener Abruf ist nie ein Beleg für ein entferntes Angebot; gezählt werden nur erfolgreich geprüfte Quellen. Belege und Prüfzeitpunkte zeigen die Lage, mit der dieser Stand entstanden ist. Ändert sich eine Seite, ohne dass ein Merkmal hinzukommt oder entfällt, wird der Stand nur bestätigt; die jüngste Prüfung jeder Quelle steht unter „Quellen“.' },
        )}
        ${section(
          'Quellenlage',
          html`<p>${r.quellen.geprueft} Quellen geprüft, ${r.quellen.ausgefallen} ausgefallen (Ausfall: ${r.quellen.ausfall}).</p>
          ${table(
            [
              { title: 'Ausgefallene Quelle', cell: (f) => f.locator },
              { title: 'Status', cell: (f) => FETCH_STATUS_LABEL[f.status] ?? f.status },
              { title: 'Zeitpunkt', cell: (f) => fmtDateTime(f.at) },
            ],
            inputs.sourceHealth.failed,
            'Keine ausgefallene Quelle im Beobachtungszeitraum.',
          )}`,
        )}
        ${r.unsicherheiten.length ? section('Unsicherheiten', html`<ul>${r.unsicherheiten.map((u) => html`<li>${u}</li>`)}</ul>`) : ''}
        ${
          r.datenluecken.length
            ? section(
                'Fehlende Daten',
                html`<ul class="luecken">${r.datenluecken.map((g) => html`<li><strong>${g.fehlt}</strong><br>Ermöglicht: ${g.ermoeglicht}<br>Nächster Schritt: ${g.naechsterSchritt}</li>`)}</ul><p><a href="/datenbedarf">Alle Datenanforderungen</a></p>`,
              )
            : ''
        }
        ${section('Neubewertung', html`<ul>${r.neubewertungsAusloeser.map((t) => html`<li>${t}</li>`)}</ul>`, { hint: 'Diese Ereignisse führen zu einem neuen Bewertungsstand.' })}
        ${section(
          'Nachvollziehbarkeit',
          html`${definitionList([
            ['Fingerabdruck der Eingangsdaten', html`<code>${row.input_digest.slice(0, 24)}</code>`],
            ['Fingerabdruck des Ergebnisses', html`<code>${row.result_digest.slice(0, 24)}</code>`],
            ['Auslöser', row.trigger],
          ])}
          <details><summary>Fakten, auf die die Regeln zugegriffen haben</summary>${definitionList(Object.entries(r.fakten))}</details>
          <form method="post" action="/markt/bewertung/${row.id}/nachrechnen" class="zeile">${csrfField(req.session!.csrf)}<button type="submit" class="knopf">Nachrechnen</button><span class="klein">Rechnet diese Bewertung mit den gespeicherten Eingangsdaten und ihrer Regelversion erneut.</span></form>
          ${table(
            [
              { title: 'Stand vom', cell: (h) => (h.id === row.id ? html`<strong>${fmtDateTime(h.created_at)}</strong>` : html`<a href="/markt/bewertung/${h.id}">${fmtDateTime(h.created_at)}</a>`) },
              { title: 'Stichtag', cell: (h) => fmtDateTime(h.as_of) },
              { title: 'Zuletzt bestätigt', cell: (h) => fmtDateTime(h.confirmed_at) },
              { title: 'Regelversion', cell: (h) => h.ruleset_version },
              { title: 'Entscheidung', cell: (h) => DECISION_LABEL[h.decision] ?? h.decision },
              { title: 'Auslöser', cell: (h) => h.trigger },
            ],
            history,
          )}`,
        )}
      `,
    );
  });

  app.post('/markt/bewertung/:id/nachrechnen', { config: { funktion: 'markt.bewertung' } }, async (req, reply) => {
    const id = (req.params as { id: string }).id;
    if (!UUID.test(id)) return reply.callNotFound();
    return web.act(reply, `/markt/bewertung/${id}`, async () => {
      const res = await verifyEvaluation(db, id);
      if (!res.ok) throw new Error(`Abweichung: Die erneute Rechnung ergibt einen anderen Fingerabdruck (${res.recomputedDigest.slice(0, 12)} statt ${res.storedDigest.slice(0, 12)}).`);
      return `Nachgerechnet mit Regelversion ${res.rulesetVersion}: identisches Ergebnis.`;
    });
  });

  app.get('/empfehlungen', { config: { funktion: 'empfehlungen.liste' } }, async (req, reply) => {
    const query = req.query as { alle?: string };
    const all = await recommendations(db);
    const rows = query.alle ? all : all.filter((r) => r.decision !== 'nicht_bewertbar');
    const hidden = all.length - rows.length;
    const products = await listProducts(db);
    const canAct = web.user(req).role !== 'viewer';
    const linked = new Map(
      (await many<{ id: string; no: number; status: string; recommendation_id: string | null }>(db, `select id, no, status, recommendation_id from orders where id = any($1::uuid[])`, [all.map((r) => r.order_id).filter(Boolean)])).map((o) => [o.id, o]),
    );
    const offer = (r: (typeof all)[number]) =>
      !canAct || r.decision === 'nicht_bewertbar' || r.decision === 'zurueckstellen'
        ? '–'
        : products.length === 0
          ? html`<span class="klein">Erst ein <a href="/produkte">Produkt registrieren</a></span>`
          : html`<details class="inline"><summary>Auftrag anlegen</summary>
              <form method="post" action="/empfehlungen/${r.id}/auftrag" class="formular kompakt">${csrfField(req.session!.csrf)}
                <label>Produkt <select name="produkt">${products.map((p) => html`<option value="${p.key}">${p.name}</option>`)}</select></label>
                <label>Ziel <select name="umgebung"><option value="acceptance">Abnahme</option><option value="production">Produktion</option></select></label>
                <button type="submit" class="knopf">Entwurf anlegen</button>
              </form></details>`;
    return web.page(
      req,
      reply,
      'Empfehlungen',
      html`
        <p class="erlaeuterung">Empfehlungen entstehen aus den Bewertungen des Radars. Ein Auftrag entsteht erst, wenn du ihn anlegst und freigibst.</p>
        ${table(
          [
            { title: 'Entscheidung', cell: (r) => decisionBadge(r.decision, r.preliminary) },
            { title: 'Merkmal', cell: (r) => html`<a href="/markt/bewertung/${r.evaluation_id}">${r.result.merkmal.label}</a>` },
            { title: 'Segment', cell: (r) => r.segment },
            { title: 'Bereich', cell: (r) => areaLabel(r.area) },
            { title: 'Belegstärke', cell: (r) => r.evidence_strength },
            { title: 'Nächster Schritt', cell: (r) => r.next_step },
            {
              title: 'Auftrag',
              cell: (r) => {
                const order = r.order_id ? linked.get(r.order_id) : undefined;
                if (!order) return offer(r);
                const link = html`<a href="/auftraege/${order.no}">Auftrag ${order.no}</a>`;
                // Ein abgebrochener Auftrag sperrt die Empfehlung nicht: Sie lässt sich erneut in einen Entwurf überführen.
                if (order.status === 'cancelled') {
                  const again = offer(r);
                  return html`<span class="klein">${link} wurde abgebrochen.</span>${again === '–' ? '' : html` ${again}`}`;
                }
                return order.recommendation_id === r.id ? link : html`${link} <span class="klein">(aus einem früheren Stand dieser Empfehlung)</span>`;
              },
            },
          ],
          rows,
          'Keine offenen Empfehlungen.',
        )}
        ${hidden > 0 ? html`<p class="klein">${hidden} nicht bewertbare Einträge ausgeblendet (fehlende Daten, siehe <a href="/datenbedarf">Datenbedarf</a>). <a href="/empfehlungen?alle=1">Alle anzeigen</a></p>` : ''}
      `,
    );
  });

  app.post('/empfehlungen/:id/auftrag', { config: { funktion: 'empfehlungen.auftrag', rolle: 'operator' } }, async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const body = req.body as { produkt?: string; umgebung?: string };
    if (!UUID.test(id)) return reply.callNotFound();
    const { orderFromRecommendation } = await import('../../lead/orders.js');
    try {
      const user = web.user(req);
      const order = await orderFromRecommendation(db, id, { product: String(body.produkt ?? ''), targetEnv: body.umgebung === 'production' ? 'production' : 'acceptance', createdBy: user.email, isTest: user.is_test_account });
      await audit(db, user.email, 'auftrag.aus_empfehlung', { type: 'order', id: order.id }, { empfehlung: id });
      web.flash(reply, 'gut', `Entwurf für Auftrag ${order.no} angelegt. Bitte Abnahmekriterien ergänzen und freigeben.`);
      return await reply.redirect(`/auftraege/${order.no}`, 303);
    } catch (err) {
      web.flash(reply, 'schlecht', err instanceof Error ? err.message : 'Der Entwurf konnte nicht angelegt werden.');
      return reply.redirect('/empfehlungen', 303);
    }
  });

  app.get('/signale', { config: { funktion: 'signale' } }, async (req, reply) => {
    const rows = await recentSignals(db, 300);
    return web.page(
      req,
      reply,
      'Signale',
      html`
        <p class="erlaeuterung">Ein Signal ist eine belegte Veränderung zwischen zwei erfolgreich geprüften Ständen einer Quelle.</p>
        ${table(
          [
            { title: 'Wirksam ab', cell: (s) => fmtDate(s.effective_at) },
            { title: 'Erkannt', cell: (s) => fmtDateTime(s.detected_at) },
            { title: 'Signal', cell: (s) => SIGNAL_LABEL[s.kind] ?? s.kind },
            { title: 'Anbieter', cell: (s) => html`${s.provider}<br><span class="klein">${s.domain}</span>` },
            { title: 'Merkmal', cell: (s) => labelOf(s.feature_key) },
            { title: 'Beleg', cell: (s) => (typeof s.detail.evidence === 'string' ? html`<blockquote>${s.detail.evidence}</blockquote>` : typeof s.detail.beleg === 'string' ? html`<blockquote>${s.detail.beleg}</blockquote>` : '–') },
          ],
          rows,
          'Noch keine Signale. Sie entstehen, sobald für eine Quelle zwei geprüfte Stände vorliegen, die sich unterscheiden.',
        )}
      `,
    );
  });

  app.get('/quellen', { config: { funktion: 'quellen.status' } }, async (req, reply) => {
    const onlyProblems = Boolean((req.query as { probleme?: string }).probleme);
    const [rows, counts] = await Promise.all([sourceStatus(db, { onlyProblems }), radarCounts(db)]);
    const canAct = web.user(req).role !== 'viewer' && !web.testLocked(web.user(req));
    return web.page(
      req,
      reply,
      'Quellen',
      html`
        ${definitionList([
          ['Beobachtete Anbieter', counts.anbieter_beobachtet ?? 0],
          ['Quellen', counts.quellen ?? 0],
          ['Erfolgreiche Prüfungen', counts.pruefungen_erfolgreich ?? 0],
          ['Fehlgeschlagene Abrufe', counts.abrufe_fehlgeschlagen ?? 0],
          ['Inhaltsversionen', counts.inhaltsversionen ?? 0],
        ])}
        <p class="zeile">${onlyProblems ? html`<a href="/quellen">Alle Quellen anzeigen</a>` : html`<a href="/quellen?probleme=1">Nur Quellen mit Problemen</a>`} · <a href="/quellen/kandidaten">Kandidaten prüfen (${counts.anbieter_kandidaten ?? 0})</a></p>
        ${table(
          [
            { title: 'Anbieter', cell: (r) => html`${r.provider ?? '(Entdeckung)'}<br><span class="klein">${SOURCE_ROLE_LABEL[r.role] ?? r.role}: ${sourceLink(r.locator)}</span>` },
            { title: 'Letzter erfolgreicher Abruf', cell: (r) => html`${fmtDateTime(r.last_ok_at)}${r.last_ok_origin && r.last_ok_origin !== 'live' ? ` (${r.last_ok_origin})` : ''}` },
            { title: 'Datenstand seit', cell: (r) => fmtDateTime(r.content_since) },
            { title: 'Letzter Versuch', cell: (r) => fmtDateTime(r.last_attempt_at) },
            {
              title: 'Status',
              cell: (r) => html`${r.last_status ? badge(FETCH_STATUS_LABEL[r.last_status] ?? r.last_status, r.last_status === 'ok' || r.last_status === 'unchanged' ? 'gut' : 'schlecht') : badge('noch kein Abruf', 'neutral')}
                ${r.stale ? html` ${badge('veraltet', 'warn')}` : ''}${r.failures_since_ok > 0 ? html`<br><span class="klein">${r.failures_since_ok} Fehlversuche seit dem letzten Erfolg</span>` : ''}${r.last_error && r.last_status !== 'ok' && r.last_status !== 'unchanged' ? html`<br><span class="klein">${r.last_error}</span>` : ''}`,
            },
            ...(canAct ? [{ title: 'Aktion', cell: (r: (typeof rows)[number]) => (r.kind === 'web_page' ? html`<form method="post" action="/quellen/${r.id}/abrufen">${csrfField(req.session!.csrf)}<button type="submit" class="knopf knopf-klein">Jetzt abrufen</button></form>` : '') }] : []),
          ],
          rows,
          onlyProblems ? 'Keine Quelle mit Problemen.' : 'Noch keine Quellen. Die Startliste wird über die Kommandozeile eingespielt (okun radar startliste).',
        )}
      `,
    );
  });

  app.post('/quellen/:id/abrufen', { config: { funktion: 'quellen.abruf', rolle: 'operator', ohneTestkonto: true } }, async (req, reply) => {
    const id = (req.params as { id: string }).id;
    if (!UUID.test(id)) return reply.callNotFound();
    return web.act(reply, '/quellen', async () => {
      await enqueue(db, 'radar.fetch', { sourceId: id }, { dedupeKey: `radar.fetch:${id}`, maxAttempts: 1 });
      return 'Der Abruf ist eingereiht.';
    });
  });

  app.get('/quellen/kandidaten', { config: { funktion: 'quellen.kandidaten' } }, async (req, reply) => {
    const rows = await many<{ id: string; name: string; domain: string; segments: string[]; discovered_via: string; first_seen_at: Date }>(db, `select id, name, domain, segments, discovered_via, first_seen_at from provider where status = 'candidate' order by first_seen_at desc limit 300`);
    const canAct = web.user(req).role !== 'viewer' && !web.testLocked(web.user(req));
    return web.page(
      req,
      reply,
      'Kandidaten',
      html`
        <p class="erlaeuterung">Neu entdeckte Anbieter werden erst beobachtet, nachdem du sie bestätigt hast. <a href="/quellen">Zurück zu den Quellen</a></p>
        ${table(
          [
            { title: 'Anbieter', cell: (r) => html`${r.name}<br><span class="klein">${r.domain}</span>` },
            { title: 'Entdeckt über', cell: (r) => r.discovered_via },
            { title: 'Entdeckt am', cell: (r) => fmtDate(r.first_seen_at) },
            ...(canAct
              ? [
                  {
                    title: 'Entscheidung',
                    cell: (r: (typeof rows)[number]) => html`<form method="post" action="/quellen/kandidaten/${r.id}" class="zeile">${csrfField(req.session!.csrf)}
                      <label class="unsichtbar" for="seg-${r.id}">Segmente</label><input id="seg-${r.id}" name="segmente" value="${r.segments.join(', ')}" placeholder="Segmente, durch Komma getrennt" size="24">
                      <button type="submit" name="aktion" value="beobachten" class="knopf knopf-klein">Beobachten</button>
                      <button type="submit" name="aktion" value="ignorieren" class="knopf knopf-klein knopf-still">Ignorieren</button></form>`,
                  },
                ]
              : []),
          ],
          rows,
          'Keine Kandidaten zur Prüfung.',
        )}
      `,
    );
  });

  app.post('/quellen/kandidaten/:id', { config: { funktion: 'quellen.kandidaten', rolle: 'operator', ohneTestkonto: true } }, async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const body = req.body as { aktion?: string; segmente?: string };
    if (!UUID.test(id)) return reply.callNotFound();
    return web.act(reply, '/quellen/kandidaten', async () => {
      if (body.aktion === 'ignorieren') {
        await ignoreCandidate(db, id, web.user(req).email);
        return 'Der Kandidat wird ignoriert.';
      }
      const segments = String(body.segmente ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
      if (segments.length === 0) throw new Error('Bitte mindestens ein Segment angeben.');
      await confirmCandidate(db, id, segments, web.user(req).email);
      return 'Der Anbieter wird jetzt beobachtet; seine Startseite ist als erste Quelle angelegt.';
    });
  });

  app.get('/datenbedarf', { config: { funktion: 'datenbedarf' } }, async (req, reply) => {
    const rows = await dataGaps(db);
    const canAct = web.user(req).role !== 'viewer' && !web.testLocked(web.user(req));
    return web.page(
      req,
      reply,
      'Datenbedarf',
      html`
        <p class="erlaeuterung">Fehlen einer Bewertung Daten, steht hier, was fehlt, welche Funktion davon abhängt und was der nächste Schritt ist. <a href="/datenbedarf/importe">Daten importieren</a></p>
        ${
          rows.length === 0
            ? html`<p class="leer">Keine offenen Datenanforderungen.</p>`
            : html`<ol class="luecken">${rows.map(
                (g) => html`<li>
                  <h3>${g.missing} ${badge(GAP_STATUS_LABEL[g.status] ?? g.status, g.status === 'requested' ? 'info' : 'warn')}</h3>
                  ${definitionList([
                    ['Ermöglicht', g.enables],
                    ['Mögliche Quellen', g.candidates.length ? join(g.candidates.map((c) => html`${c}`), html`<br>`) : null],
                    ['Bis dahin', g.alternative],
                    ['Kosten', g.cost_note],
                    ['Nächster Schritt', g.next_step],
                    ['Zuerst festgestellt', fmtDate(g.first_detected_at)],
                  ])}
                  ${canAct && g.status === 'open' ? html`<form method="post" action="/datenbedarf/${g.id}/status">${csrfField(req.session!.csrf)}<button type="submit" class="knopf knopf-klein">Als angefordert vermerken</button></form>` : ''}
                </li>`,
              )}</ol>`
        }
        ${section(
          'Datenbedarf je Bewertung',
          table(
            [
              { title: 'Bewertung', cell: (d) => d.titel },
              { title: 'Funktion', cell: (d) => d.funktion },
              { title: 'Benötigte Felder', cell: (d) => d.felder.join(', ') },
              { title: 'Historie', cell: (d) => d.historie },
              { title: 'Aktualität', cell: (d) => d.aktualitaet },
              { title: 'Abdeckung', cell: (d) => d.abdeckung },
              { title: 'Mindestmenge', cell: (d) => (d.mindestmenge ? html`<code>${d.mindestmenge}</code>` : '–') },
            ],
            DATA_REQUIREMENTS,
          ),
          { hint: 'Mindestwerte stehen in der jeweiligen Regelversion.' },
        )}
      `,
    );
  });

  app.post('/datenbedarf/:id/status', { config: { funktion: 'datenbedarf', rolle: 'operator', ohneTestkonto: true } }, async (req, reply) => {
    const id = (req.params as { id: string }).id;
    if (!UUID.test(id)) return reply.callNotFound();
    return web.act(reply, '/datenbedarf', async () => {
      await db.query(`update data_gap set status = 'requested' where id = $1 and status = 'open'`, [id]);
      await audit(db, web.user(req).email, 'datenbedarf.angefordert', { type: 'data_gap', id });
      return 'Als angefordert vermerkt.';
    });
  });

  app.get('/datenbedarf/importe', { config: { funktion: 'importe' } }, async (req, reply) => {
    const rows = await many<{ id: string; kind: ImportKind; source_label: string; row_count: number; rejected_count: number; is_test_data: boolean; imported_by: string; imported_at: Date }>(db, `select id, kind, source_label, row_count, rejected_count, is_test_data, imported_by, imported_at from import_batch order by imported_at desc limit 100`);
    const user = web.user(req);
    const canImport = user.role !== 'viewer';
    return web.page(
      req,
      reply,
      'Datenimporte',
      html`
        <p class="erlaeuterung">Interne Daten gelangen ausschließlich über Importe im dokumentierten Format in die Bewertung. Jeder Import bleibt als eigener Stand erhalten. <a href="/datenbedarf">Zurück zum Datenbedarf</a></p>
        ${
          canImport
            ? html`<form method="post" action="/datenbedarf/importe" class="formular">${csrfField(req.session!.csrf)}
                <label for="art">Art der Daten</label>
                <select id="art" name="art">${(Object.keys(IMPORT_COLUMNS) as ImportKind[]).map((k) => html`<option value="${k}">${IMPORT_LABEL[k]}</option>`)}</select>
                <label for="quelle">Bezeichnung der Quelle</label><input id="quelle" name="quelle" required maxlength="200" placeholder="z. B. CRM-Export vom 01.12.">
                <label for="datei">CSV-Datei</label><input id="datei" type="file" accept=".csv,text/csv" data-ziel="inhalt">
                <label for="inhalt">Inhalt (CSV mit Kopfzeile, Trennzeichen Semikolon)</label><textarea id="inhalt" name="inhalt" rows="8" required spellcheck="false"></textarea>
                ${user.is_test_account ? html`<p class="klein">Importe eines Testkontos werden als Testdaten gekennzeichnet und fließen nicht in produktive Bewertungen ein.</p>` : ''}
                <button type="submit" class="knopf knopf-haupt">Importieren</button>
              </form>`
            : ''
        }
        ${section(
          'Erwartete Spalten',
          table(
            [
              { title: 'Art', cell: ([k]) => IMPORT_LABEL[k] },
              { title: 'Spalten', cell: ([, cols]) => html`<code>${cols.join(';')}</code>` },
            ],
            Object.entries(IMPORT_COLUMNS) as [ImportKind, string[]][],
          ),
        )}
        ${section(
          'Bisherige Importe',
          table(
            [
              { title: 'Importiert am', cell: (r) => fmtDateTime(r.imported_at) },
              { title: 'Art', cell: (r) => html`${IMPORT_LABEL[r.kind] ?? r.kind}${r.is_test_data ? html` ${badge('Testdaten', 'info')}` : ''}` },
              { title: 'Quelle', cell: (r) => r.source_label },
              { title: 'Zeilen', cell: (r) => r.row_count, num: true },
              { title: 'Abgewiesen', cell: (r) => r.rejected_count, num: true },
              { title: 'Durch', cell: (r) => r.imported_by },
            ],
            rows,
            'Noch kein Import.',
          ),
        )}
      `,
    );
  });

  app.post('/datenbedarf/importe', { config: { funktion: 'importe', rolle: 'operator' } }, async (req, reply) => {
    const body = req.body as { art?: string; quelle?: string; inhalt?: string };
    return web.act(reply, '/datenbedarf/importe', async () => {
      const kind = body.art as ImportKind;
      if (!kind || !(kind in IMPORT_COLUMNS)) throw new Error('Unbekannte Art der Daten.');
      const user = web.user(req);
      const res = await importCsv(db, ruleset, kind, String(body.inhalt ?? ''), { sourceLabel: String(body.quelle ?? '').slice(0, 200) || 'Oberfläche', importedBy: user.email, isTestData: user.is_test_account });
      await audit(db, user.email, 'import', { type: 'import_batch', id: res.batchId }, { art: kind, zeilen: res.rows, abgewiesen: res.rejected.length, testdaten: user.is_test_account });
      if (!user.is_test_account) await requestEvaluation(db, 'geschaeftsdaten');
      const rejected = res.rejected.slice(0, 5).map((r) => `Zeile ${r.zeile}: ${r.grund}`).join(' · ');
      return `${IMPORT_LABEL[kind]}: ${res.rows} Zeilen übernommen, ${res.rejected.length} abgewiesen.${rejected ? ` ${rejected}` : ''}${user.is_test_account ? '' : ' Die Neubewertung ist eingereiht.'}`;
    });
  });
}
