import { type FastifyReply, type FastifyRequest } from 'fastify';
import { many, maybeOne } from '../../db.js';
import { describeOffer } from '../../lead/guard.js';
import {
  ALREADY_FINISHED,
  type Approval,
  ENV_LABEL,
  type Handover,
  type Order,
  STATUS_LABEL,
  activeHandover,
  cancelOrder,
  createOrder,
  decideApproval,
  getEvents,
  getOrder,
  getSteps,
  pendingApproval,
  releaseOrder,
  retryOrder,
  updateDraft,
} from '../../lead/orders.js';
import { ACTION_LABEL, type ActionClass, decide } from '../../lead/policy.js';
import { getProduct, listProducts } from '../../lead/products.js';
import { type User, audit } from '../../users.js';
import { globalRedactor } from '../../util/redact.js';
import { type Safe, badge, csrfField, definitionList, fmtDateTime, html, raw, section, table } from '../html.js';
import { HANDOVER_REASON_LABEL, ORDER_KIND_LABEL, ORDER_STATUS_TONE, ORIGIN_LABEL, STEP_STATUS_LABEL, STEP_STATUS_TONE } from '../labels.js';
import { type Web } from '../server.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const statusBadge = (status: Order['status']): Safe => badge(STATUS_LABEL[status], ORDER_STATUS_TONE[status] ?? 'neutral');

/** Verlinkt nur HTTPS-Adressen; alles andere erscheint als Text. */
export function httpsLink(url: string | null | undefined, label?: string): Safe {
  if (!url) return html`–`;
  return /^https:\/\/[^\s"'<>]+$/.test(url) ? html`<a href="${url}" rel="noreferrer noopener" target="_blank" class="extern">${label ?? url}</a>` : html`${label ?? url}`;
}

/** Testkonten der Prüfinstanz verändern ausschließlich Testdaten. */
export function assertMayChange(user: User, order: Pick<Order, 'is_test'>): void {
  if (user.is_test_account && !order.is_test) throw new Error('Testkonten der Prüfinstanz dürfen nur Testdaten verändern.');
}

export function priceLine(h: Pick<Handover, 'reason' | 'price_amount' | 'price_currency' | 'billing_interval'>): string | null {
  if (h.reason !== 'payment') return null;
  return describeOffer(h.price_amount !== null && h.price_currency ? { amount: Number(h.price_amount), currency: h.price_currency, interval: h.billing_interval } : null);
}

export function registerOrderRoutes(web: Web): void {
  const { app, db } = web;

  const load = async (req: FastifyRequest, reply: FastifyReply): Promise<Order | null> => {
    const no = (req.params as { no: string }).no;
    const order = /^\d{1,9}$/.test(no) ? await getOrder(db, Number(no)) : null;
    if (!order) {
      reply.callNotFound();
      return null;
    }
    return order;
  };

  app.get('/auftraege', { config: { funktion: 'auftraege.liste' } }, async (req, reply) => {
    const query = req.query as { testdaten?: string; status?: string };
    const user = web.user(req);
    const showTest = user.is_test_account || Boolean(query.testdaten);
    const open = query.status === 'offen';
    const rows = await many<Order & { product_name: string }>(
      db,
      `select o.*, p.name as product_name from orders o join product p on p.id = o.product_id
       where ($1 or not o.is_test) and (not $2 or o.status not in ('done', 'cancelled')) order by o.no desc limit 200`,
      [showTest, open],
    );
    return web.page(
      req,
      reply,
      'Aufträge',
      html`
        <p class="zeile">
          ${user.role !== 'viewer' ? html`<a class="knopf knopf-haupt" href="/auftraege/neu">Auftrag anlegen</a>` : ''}
          ${open ? html`<a href="/auftraege">Alle anzeigen</a>` : html`<a href="/auftraege?status=offen">Nur offene</a>`}
          ${!user.is_test_account ? (query.testdaten ? html`<a href="/auftraege">Testdaten ausblenden</a>` : html`<a href="/auftraege?testdaten=1">Testdaten der Prüfinstanz einblenden</a>`) : ''}
        </p>
        ${table(
          [
            { title: 'Nr.', cell: (o) => html`<a href="/auftraege/${o.no}">${o.no}</a>`, num: true },
            { title: 'Auftrag', cell: (o) => html`<a href="/auftraege/${o.no}">${o.title}</a>${o.is_test ? html` ${badge('Testdaten', 'info')}` : ''}` },
            { title: 'Zielprojekt', cell: (o) => o.product_name },
            { title: 'Umgebung', cell: (o) => ENV_LABEL[o.target_env] },
            { title: 'Art', cell: (o) => ORDER_KIND_LABEL[o.kind] ?? o.kind },
            { title: 'Status', cell: (o) => statusBadge(o.status) },
            { title: 'Zuletzt geändert', cell: (o) => fmtDateTime(o.updated_at) },
          ],
          rows,
          'Noch keine Aufträge.',
        )}
      `,
    );
  });

  const orderForm = (csrf: string, products: { key: string; name: string }[], values: Partial<Record<'produkt' | 'umgebung' | 'art' | 'titel' | 'ziel' | 'kontext' | 'kriterien', string>> = {}): Safe => html`
    <form method="post" action="/auftraege/neu" class="formular">${csrfField(csrf)}
      <label for="produkt">Zielprojekt</label>
      <select id="produkt" name="produkt" required>${products.map((p) => html`<option value="${p.key}"${values.produkt === p.key ? raw(' selected') : ''}>${p.name}</option>`)}</select>
      <label for="umgebung">Zielumgebung</label>
      <select id="umgebung" name="umgebung"><option value="acceptance">Abnahme</option><option value="production"${values.umgebung === 'production' ? raw(' selected') : ''}>Produktion (durchläuft zuerst die Abnahme; Live-Schaltung braucht eine Freigabe)</option></select>
      <label for="art">Art</label>
      <select id="art" name="art"><option value="development">Entwicklung (Umsetzung durch Claude Code)</option><option value="setup"${values.art === 'setup' ? raw(' selected') : ''}>Einrichtung (Hosting, Variablen, Domain – ohne Codeänderung)</option></select>
      <label for="titel">Titel</label><input id="titel" name="titel" required maxlength="200" value="${values.titel ?? ''}">
      <label for="ziel">Ziel</label><textarea id="ziel" name="ziel" rows="4" required>${values.ziel ?? ''}</textarea>
      <label for="kontext">Projektkontext</label><textarea id="kontext" name="kontext" rows="4">${values.kontext ?? ''}</textarea>
      <label for="kriterien">Abnahmekriterien (prüfbar; bei Entwicklungsaufträgen erforderlich)</label><textarea id="kriterien" name="kriterien" rows="4">${values.kriterien ?? ''}</textarea>
      <button type="submit" class="knopf knopf-haupt">Entwurf anlegen</button>
    </form>`;

  app.get('/auftraege/neu', { config: { funktion: 'auftraege.anlegen', rolle: 'operator' } }, async (req, reply) => {
    const products = await listProducts(db);
    if (products.length === 0) return web.page(req, reply, 'Auftrag anlegen', html`<p>Es ist noch kein Produkt registriert. Ein Auftrag braucht ein Zielprojekt mit Repository, Hosting und Domain.</p><p><a href="/produkte">Zu den Produkten</a></p>`);
    return web.page(req, reply, 'Auftrag anlegen', html`<p class="erlaeuterung">Der Auftrag entsteht als Entwurf. Erst mit der Freigabe beginnt der Leitagent mit der Ausführung.</p>${orderForm(req.session!.csrf, products)}`);
  });

  app.post('/auftraege/neu', { config: { funktion: 'auftraege.anlegen', rolle: 'operator' } }, async (req, reply) => {
    const body = req.body as Record<string, string | undefined>;
    const user = web.user(req);
    try {
      const order = await createOrder(db, {
        title: String(body.titel ?? ''),
        goal: String(body.ziel ?? ''),
        context: String(body.kontext ?? ''),
        acceptanceCriteria: String(body.kriterien ?? ''),
        kind: body.art === 'setup' ? 'setup' : 'development',
        product: String(body.produkt ?? ''),
        targetEnv: body.umgebung === 'production' ? 'production' : 'acceptance',
        createdBy: user.email,
        isTest: user.is_test_account,
      });
      await audit(db, user.email, 'auftrag.angelegt', { type: 'order', id: order.id });
      web.flash(reply, 'gut', `Entwurf für Auftrag ${order.no} angelegt.`);
      return await reply.redirect(`/auftraege/${order.no}`, 303);
    } catch (err) {
      const products = await listProducts(db);
      reply.code(422);
      return web.page(req, reply, 'Auftrag anlegen', html`<div class="hinweis hinweis-schlecht" role="alert">${err instanceof Error ? err.message : 'Der Auftrag konnte nicht angelegt werden.'}</div>${orderForm(req.session!.csrf, products, body)}`, 422);
    }
  });

  app.get('/auftraege/:no', { config: { funktion: 'auftraege.detail' } }, async (req, reply) => {
    const order = await load(req, reply);
    if (!order) return reply;
    const user = web.user(req);
    const [product, steps, events, approval, handover, session] = await Promise.all([
      getProduct(db, order.product_id),
      getSteps(db, order.id),
      getEvents(db, order.id, 200),
      pendingApproval(db, order.id),
      activeHandover(db, order.id),
      maybeOne<{ id: string; controller: string; current_url: string | null }>(db, `select id, controller, current_url from browser_session where order_id = $1 and status = 'live'`, [order.id]),
    ]);
    const csrf = req.session!.csrf;
    const mayAct = user.role !== 'viewer' && (!user.is_test_account || order.is_test);
    const active = ['released', 'running', 'waiting_approval', 'waiting_user'].includes(order.status);
    const done = steps.filter((s) => s.status === 'done' || s.status === 'skipped').length;

    const approvalBox = (ap: Approval): Safe => {
      const policy = decide(ap.action_class as ActionClass, { env: order.target_env });
      return html`<section class="block kasten kasten-warn" id="freigabe">
        <h2>Offene Freigabe</h2>
        <p>Der Leitagent führt diese Aktion erst nach deiner Freigabe aus. Die Freigabe gilt genau für die hier angezeigte Aktion.</p>
        ${definitionList([
          ['Projekt', ap.project],
          ['Art der Aktion', ACTION_LABEL[ap.action_class as ActionClass] ?? ap.action_class],
          ['Konkrete Änderung', ap.change],
          ['Rückweg', ap.rollback],
          ['Regel', `${policy.grund}${policy.status === 'vorschlag' ? ' (Vorschlag, noch nicht bestätigt)' : ''}`],
          ['Angefragt am', fmtDateTime(ap.requested_at)],
        ])}
        ${
          mayAct
            ? html`<form method="post" action="/freigaben/${ap.id}" class="zeile">${csrfField(csrf)}<input type="hidden" name="hash" value="${ap.payload_hash}">
                <button type="submit" name="entscheidung" value="freigeben" class="knopf knopf-haupt">Freigeben</button>
                <button type="submit" name="entscheidung" value="ablehnen" class="knopf knopf-gefahr" data-bestaetigen="Freigabe ablehnen? Der Auftrag bleibt dann mit einem Hindernis stehen.">Ablehnen</button>
              </form>`
            : html`<p class="klein">Für die Entscheidung fehlt deinem Konto die Berechtigung.</p>`
        }
      </section>`;
    };

    const handoverBox = (h: Handover): Safe => html`<section class="block kasten kasten-warn" id="uebergabe">
      <h2>Pausiert – dein Schritt</h2>
      ${definitionList([
        ['Projekt', `${h.detail.projekt ?? product?.name ?? ''}${h.detail.umgebung ? ` (${h.detail.umgebung})` : ''}`],
        ['Anbieter', h.provider],
        ['Grund', HANDOVER_REASON_LABEL[h.reason] ?? h.reason],
        ['Erforderliche Aktion', h.action],
        ['Preis', priceLine(h)],
        ['Stand', h.status === 'user_controlling' ? `Fenster übernommen von ${h.taken_by ?? 'unbekannt'}` : 'wartet auf Übernahme'],
      ])}
      ${mayAct ? html`<p><a class="knopf knopf-haupt" href="/uebergabe/${h.id}">Zur Übergabe</a></p>` : html`<p class="klein">Für die Übernahme fehlt deinem Konto die Berechtigung.</p>`}
    </section>`;

    const draftBox = (): Safe => html`<section class="block kasten" id="entwurf">
      <h2>Entwurf</h2>
      ${
        mayAct
          ? html`<form method="post" action="/auftraege/${order.no}/bearbeiten" class="formular">${csrfField(csrf)}
              <label for="titel">Titel</label><input id="titel" name="titel" required maxlength="200" value="${order.title}">
              <label for="ziel">Ziel</label><textarea id="ziel" name="ziel" rows="4" required>${order.goal}</textarea>
              <label for="kontext">Projektkontext</label><textarea id="kontext" name="kontext" rows="5">${order.context}</textarea>
              <label for="kriterien">Abnahmekriterien</label><textarea id="kriterien" name="kriterien" rows="4">${order.acceptance_criteria}</textarea>
              <button type="submit" class="knopf">Entwurf speichern</button>
            </form>
            <div class="zeile">
              <form method="post" action="/auftraege/${order.no}/freigeben">${csrfField(csrf)}<button type="submit" class="knopf knopf-haupt" data-bestaetigen="Auftrag freigeben? Der Leitagent beginnt sofort mit der Ausführung.">Auftrag freigeben</button></form>
              <form method="post" action="/auftraege/${order.no}/abbrechen">${csrfField(csrf)}<input type="hidden" name="grund" value="Entwurf verworfen"><button type="submit" class="knopf knopf-still">Entwurf verwerfen</button></form>
            </div>`
          : html`<p>Dieser Auftrag ist noch nicht freigegeben.</p>`
      }
    </section>`;

    const report = order.report;
    const body = html`
      <div id="auftrag-stand"${active ? raw(' data-aktualisieren="4"') : ''}>
        <p class="gross">${statusBadge(order.status)}${order.is_test ? html` ${badge('Testdaten der Prüfinstanz', 'info')}` : ''} <span class="klein">${done} von ${steps.length} Schritten erledigt</span></p>
        ${order.status === 'blocked' && order.obstacle ? html`<section class="block kasten kasten-schlecht" id="hindernis"><h2>Hindernis</h2><p>${order.obstacle}</p>${mayAct ? html`<form method="post" action="/auftraege/${order.no}/fortsetzen">${csrfField(csrf)}<button type="submit" class="knopf knopf-haupt">Nach Behebung wieder aufnehmen</button></form>` : ''}</section>` : ''}
        ${order.status === 'cancelled' && order.obstacle ? html`<p class="hinweis hinweis-neutral">${order.obstacle}</p>` : ''}
        ${approval ? approvalBox(approval) : ''}
        ${handover ? handoverBox(handover) : ''}
        ${session && user.role !== 'viewer' ? html`<p id="browser-sitzung"><a href="/auftraege/${order.no}/browser">Browser-Sitzung des Auftrags ansehen</a> <span class="klein">(${session.controller === 'user' ? 'wird vom Nutzer gesteuert' : 'wird vom Agenten gesteuert'})</span></p>` : ''}
        ${order.status === 'draft' ? draftBox() : ''}
        ${
          steps.length
            ? section(
                'Fortschritt',
                table(
                  [
                    { title: '#', cell: (s) => s.seq, num: true },
                    { title: 'Schritt', cell: (s) => s.title },
                    { title: 'Status', cell: (s) => badge(STEP_STATUS_LABEL[s.status] ?? s.status, STEP_STATUS_TONE[s.status] ?? 'neutral') },
                    { title: 'Ergebnis', cell: (s) => s.error ?? (s.result?.zusammenfassung_schritt as string | undefined) ?? (s.status === 'running' ? ((s.state._wartet_auf as string | undefined) ?? '') : '') },
                  ],
                  steps,
                ),
                { id: 'fortschritt' },
              )
            : ''
        }
        ${
          report
            ? html`<section class="block" id="ergebnis"><h2>Ergebnis</h2>
                <p>${report.ergebnis}</p>
                ${report.adressen.length ? html`<h3>Adressen</h3><ul>${report.adressen.map((a) => html`<li>${a.umgebung}: ${httpsLink(a.adresse)}</li>`)}</ul>` : ''}
                ${report.variablen.length ? html`<h3>Projektvariablen</h3>${table([{ title: 'Name', cell: (v) => html`<code>${v.name}</code>` }, { title: 'Umgebung', cell: (v) => v.umgebung }, { title: 'Status', cell: (v) => v.status }], report.variablen)}<p class="klein">Angezeigt werden Namen und Status, niemals Werte.</p>` : ''}
                ${report.zugaenge.length ? html`<h3>Zugänge</h3>${table([{ title: 'Name', cell: (z) => html`<code>${z.name}</code>` }, { title: 'Umgebung', cell: (z) => z.umgebung }, { title: 'Anbieter', cell: (z) => z.anbieter ?? '–' }, { title: 'Prüfergebnis', cell: (z) => z.pruefung ?? 'nicht geprüft' }], report.zugaenge)}` : ''}
                ${report.hinweise.length ? html`<h3>Hinweise</h3><ul>${report.hinweise.map((h) => html`<li>${h}</li>`)}</ul>` : ''}
              </section>`
            : ''
        }
      </div>
      ${section(
        'Auftrag',
        definitionList([
          ['Zielprojekt', product ? html`<a href="/produkte/${product.key}">${product.name}</a>` : '–'],
          ['Zielumgebung', ENV_LABEL[order.target_env]],
          ['Art', ORDER_KIND_LABEL[order.kind] ?? order.kind],
          ['Herkunft', ORIGIN_LABEL[order.origin] ?? order.origin],
          ['Ziel', html`<span class="mehrzeilig">${order.goal}</span>`],
          ['Projektkontext', order.context ? html`<span class="mehrzeilig">${order.context}</span>` : null],
          ['Abnahmekriterien', order.acceptance_criteria ? html`<span class="mehrzeilig">${order.acceptance_criteria}</span>` : null],
          ['Branch', order.branch ? html`<code>${order.branch}</code>` : null],
          ['Pull Request', order.pr_url ? httpsLink(order.pr_url) : null],
          ['Nachbesserungsrunden', order.fix_attempts > 0 ? order.fix_attempts : null],
          ['Angelegt', `${fmtDateTime(order.created_at)} durch ${order.created_by}`],
          ['Freigegeben', order.released_at ? `${fmtDateTime(order.released_at)} durch ${order.released_by ?? ''}` : null],
          ['Abgeschlossen', order.finished_at ? fmtDateTime(order.finished_at) : null],
        ]),
      )}
      ${mayAct && active ? html`<form method="post" action="/auftraege/${order.no}/abbrechen" class="zeile">${csrfField(csrf)}<label for="grund" class="unsichtbar">Grund</label><input id="grund" name="grund" placeholder="Grund des Abbruchs" maxlength="300" required><button type="submit" class="knopf knopf-gefahr" data-bestaetigen="Auftrag wirklich abbrechen? Bereits eingerichtete Ressourcen bleiben bestehen.">Auftrag abbrechen</button></form>` : ''}
      ${mayAct && order.status === 'done' && steps.some((s) => s.kind === 'bereitstellung' && s.params.env === 'production' && s.status === 'done') ? html`<p id="ruecknahme"><a href="/auftraege/${order.no}/ruecknahme">Release zurücknehmen …</a> <span class="klein">(setzt die Produktion auf den Stand vor diesem Auftrag zurück)</span></p>` : ''}
      ${section(
        'Protokoll',
        table(
          [
            { title: 'Zeit', cell: (e) => fmtDateTime(e.at) },
            { title: 'Durch', cell: (e) => e.actor },
            { title: 'Ereignis', cell: (e) => e.kind },
            { title: 'Meldung', cell: (e) => e.message },
          ],
          events,
        ),
        { id: 'protokoll', hint: 'Zugangswerte erscheinen nie im Protokoll.' },
      )}
    `;
    return web.page(req, reply, `Auftrag ${order.no} · ${order.title}`, body);
  });

  const change = (name: string, funktion: string, fn: (order: Order, req: FastifyRequest, user: User) => Promise<string>) =>
    app.post(`/auftraege/:no/${name}`, { config: { funktion, rolle: 'operator' } }, async (req, reply) => {
      const order = await load(req, reply);
      if (!order) return reply;
      return web.act(reply, `/auftraege/${order.no}`, async () => {
        const user = web.user(req);
        assertMayChange(user, order);
        const message = await fn(order, req, user);
        await audit(db, user.email, `auftrag.${name}`, { type: 'order', id: order.id });
        return message;
      });
    });

  change('bearbeiten', 'auftraege.bearbeiten', async (order, req) => {
    const body = req.body as Record<string, string | undefined>;
    if (!String(body.titel ?? '').trim() || !String(body.ziel ?? '').trim()) throw new Error('Titel und Ziel sind erforderlich.');
    await updateDraft(db, order.id, { title: String(body.titel).trim().slice(0, 200), goal: String(body.ziel).trim(), context: String(body.kontext ?? ''), acceptanceCriteria: String(body.kriterien ?? '') });
    return 'Entwurf gespeichert.';
  });

  change('freigeben', 'auftraege.freigeben', async (order, _req, user) => {
    await releaseOrder(db, order.id, user.email);
    return 'Auftrag freigegeben. Der Leitagent beginnt mit der Ausführung.';
  });

  change('abbrechen', 'auftraege.abbrechen', async (order, req, user) => {
    const reason = String((req.body as { grund?: string }).grund ?? '').trim().slice(0, 300);
    if (!reason) throw new Error('Bitte einen Grund für den Abbruch angeben.');
    // Die Seite kann einen älteren Stand zeigen: Ist der Auftrag inzwischen fertig, wird nichts als abgebrochen gemeldet.
    if (!(await cancelOrder(db, order.id, user.email, reason))) throw new Error(ALREADY_FINISHED);
    return 'Auftrag abgebrochen.';
  });

  change('fortsetzen', 'auftraege.wiederaufnehmen', async (order, _req, user) => {
    await retryOrder(db, order.id, user.email);
    return 'Auftrag wieder aufgenommen.';
  });

  // Rücknahme eines Releases: immer durch eine Person, mit Projekt, konkreter Änderung und Rückweg.
  app.get('/auftraege/:no/ruecknahme', { config: { funktion: 'auftraege.ruecknahme', rolle: 'operator' } }, async (req, reply) => {
    const order = await load(req, reply);
    if (!order) return reply;
    let body: Safe;
    try {
      assertMayChange(web.user(req), order);
      const plan = await web.lead.agent.planReleaseRollback(order.id);
      body = html`
        <p class="erlaeuterung">Die Rücknahme setzt die Produktion auf den Stand vor diesem Auftrag zurück. Der Code im Repository bleibt unverändert: Damit die Änderung nicht mit dem nächsten Release erneut live geht, braucht es danach einen Auftrag, der sie korrigiert oder entfernt.</p>
        ${definitionList([
          ['Projekt', plan.project],
          ['Änderung', plan.change],
          ['Rückweg', plan.rollback],
          ['Prüfung danach', 'Deployment-Status, HTTPS und Funktionstest; das Ergebnis steht im Protokoll des Auftrags.'],
        ])}
        <form method="post" action="/auftraege/${order.no}/ruecknahme" class="formular">${csrfField(req.session!.csrf)}
          <input type="hidden" name="hash" value="${plan.hash}">
          <label for="grund">Grund der Rücknahme</label><input id="grund" name="grund" required minlength="5" maxlength="300">
          <button type="submit" class="knopf knopf-haupt" data-bestaetigen="Release zurücknehmen? Die Produktion wird auf den früheren Stand zurückgesetzt.">Release zurücknehmen</button>
        </form>`;
    } catch (err) {
      body = html`<div class="hinweis hinweis-neutral" role="status">${globalRedactor.redact(err instanceof Error ? err.message : 'Die Rücknahme lässt sich nicht vorbereiten.')}</div>`;
    }
    return web.page(req, reply, `Auftrag ${order.no} · Release zurücknehmen`, html`${body}<p><a href="/auftraege/${order.no}">Zurück zum Auftrag</a></p>`);
  });

  change('ruecknahme', 'auftraege.ruecknahme', async (order, req, user) => {
    const body = req.body as { grund?: string; hash?: string };
    const plan = await web.lead.agent.rollbackRelease(order.id, user.email, String(body.grund ?? '').slice(0, 300), String(body.hash ?? ''));
    return `Rücknahme ausgelöst: Die Produktion wird auf das Deployment ${plan.target.id} zurückgesetzt. Status, HTTPS und Funktionstest werden geprüft; das Ergebnis steht im Protokoll.`;
  });

  app.post('/freigaben/:id', { config: { funktion: 'freigaben.entscheiden', rolle: 'operator' } }, async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const body = req.body as { entscheidung?: string; hash?: string };
    const ap = UUID.test(id) ? await maybeOne<Approval>(db, 'select * from approval where id = $1', [id]) : undefined;
    const order = ap ? await getOrder(db, ap.order_id) : null;
    if (!ap || !order) return reply.callNotFound();
    return web.act(reply, `/auftraege/${order.no}`, async () => {
      const user = web.user(req);
      assertMayChange(user, order);
      if (body.entscheidung !== 'freigeben' && body.entscheidung !== 'ablehnen') throw new Error('Unbekannte Entscheidung.');
      const approve = body.entscheidung === 'freigeben';
      await decideApproval(db, id, approve, user.email, String(body.hash ?? ''));
      await audit(db, user.email, approve ? 'freigabe.erteilt' : 'freigabe.abgelehnt', { type: 'approval', id }, { auftrag: order.no, aktion: ap.action_class, inhalt: ap.payload_hash });
      return approve ? 'Freigabe erteilt. Der Leitagent setzt den Auftrag fort.' : 'Freigabe abgelehnt.';
    });
  });
}
