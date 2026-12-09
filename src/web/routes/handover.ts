import { maybeOne } from '../../db.js';
import { ENV_LABEL, type Handover, type Order, activeHandover, cancelHandover, enqueueAdvance, getOrder, returnControl, storeHandoverSecret, takeOver } from '../../lead/orders.js';
import { getProduct } from '../../lead/products.js';
import { type User, audit } from '../../users.js';
import { errorMessage } from '../../util/log.js';
import { SecretValue } from '../../util/redact.js';
import { type Safe, badge, csrfField, definitionList, fmtDateTime, html } from '../html.js';
import { HANDOVER_REASON_LABEL } from '../labels.js';
import { liveView } from '../live.js';
import { type Web } from '../server.js';
import { assertMayChange, httpsLink, priceLine } from './orders.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const STATUS_TEXT: Record<Handover['status'], string> = {
  open: 'wartet auf Übernahme',
  user_controlling: 'Fenster übernommen',
  returned: 'zurückgegeben',
  cancelled: 'abgebrochen',
  superseded: 'durch einen neuen Übergabepunkt ersetzt',
};

/** Was der Agent nach der Rückgabe prüft, falls der Schritt dazu nichts Eigenes hinterlegt hat. */
const CHECK_AFTER: Record<Handover['reason'], string> = {
  payment: 'Tarif- und Zahlungsstatus beim Anbieter. Bei unklarem Zahlungsstatus prüft der Agent, bevor irgendetwas erneut versucht wird.',
  login: 'ob die Anmeldung besteht und der offene Schritt jetzt möglich ist.',
  two_factor: 'ob die Bestätigung angenommen wurde und der offene Schritt jetzt möglich ist.',
  permission: 'ob das Recht erteilt ist – mit einer lesenden Abfrage für genau diesen Zweck.',
  user_action: 'den Zustand beim Anbieter, bevor der Auftrag fortgesetzt wird.',
};

export function registerHandoverRoutes(web: Web): void {
  const { app, db } = web;

  const load = async (id: string): Promise<{ handover: Handover; order: Order } | null> => {
    if (!UUID.test(id)) return null;
    const handover = await maybeOne<Handover>(db, 'select * from handover where id = $1', [id]);
    const order = handover ? await getOrder(db, handover.order_id) : null;
    return handover && order ? { handover, order } : null;
  };

  /** Nur wer übernommen hat (oder die Verwaltung), gibt zurück oder bricht ab. */
  const assertMayFinish = (user: User, h: Handover): void => {
    if (h.status === 'user_controlling' && h.taken_by !== user.email && user.role !== 'admin') {
      throw new Error(`Das Fenster hat ${h.taken_by ?? 'eine andere Person'} übernommen. Nur diese Person oder die Verwaltung gibt es zurück.`);
    }
  };

  app.get('/uebergabe/:id', { config: { funktion: 'uebergabe.ansicht', rolle: 'operator' } }, async (req, reply) => {
    const found = await load((req.params as { id: string }).id);
    if (!found) return reply.callNotFound();
    const { handover: h, order } = found;
    const user = web.user(req);
    if (user.is_test_account && !order.is_test) return web.page(req, reply, 'Keine Berechtigung', html`<p>Testkonten der Prüfinstanz sehen nur Übergaben von Testaufträgen.</p>`, 403);
    const csrf = req.session!.csrf;
    const product = await getProduct(db, order.product_id);
    const session = h.browser_session_id ? await maybeOne<{ status: string }>(db, 'select status from browser_session where id = $1', [h.browser_session_id]) : undefined;
    const sessionLive = session?.status === 'live';
    const active = h.status === 'open' || h.status === 'user_controlling';
    const mine = h.status === 'user_controlling' && h.taken_by === user.email;
    const expects = h.detail.erwartet_geheimnis;

    const message = html`<section class="block kasten kasten-warn" id="meldung">
      <h2>Pausiert vor der Aktion</h2>
      <p>Der Leitagent hat angehalten, bevor diese Aktion ausgeführt wird. Du führst sie selbst aus oder brichst ab; der Agent klickt und tippt währenddessen nicht.</p>
      ${definitionList([
        ['Projekt', `${h.detail.projekt ?? product?.name ?? ''}${h.detail.umgebung ? ` (${h.detail.umgebung})` : ` (${ENV_LABEL[order.target_env]})`}`],
        ['Anbieter', h.provider],
        ['Grund', HANDOVER_REASON_LABEL[h.reason] ?? h.reason],
        ['Erforderliche Aktion', h.action],
        ['Preis, Währung, Abrechnung', priceLine(h)],
        ['Adresse', h.detail.adresse ? httpsLink(h.detail.adresse) : null],
        ['Einträge', h.detail.eintraege?.length ? html`<ul class="eintraege">${h.detail.eintraege.map((e) => html`<li><code>${e}</code></li>`)}</ul>` : null],
        ['Hinweis', h.detail.hinweis],
        ['Nach der Rückgabe prüft der Agent', h.detail.pruefung ?? CHECK_AFTER[h.reason]],
        ['Auftrag', html`<a href="/auftraege/${order.no}">Nr. ${order.no} · ${order.title}</a>`],
        ['Stand', html`${badge(STATUS_TEXT[h.status], active ? 'warn' : 'neutral')}${h.status === 'user_controlling' ? ` durch ${h.taken_by ?? 'unbekannt'} seit ${fmtDateTime(h.taken_at)}` : ''}${h.returned_at ? ` am ${fmtDateTime(h.returned_at)}${h.returned_by ? ` durch ${h.returned_by}` : ''}` : ''}`],
      ])}
    </section>`;

    let controls: Safe;
    if (!active) {
      const next = h.status === 'superseded' ? await activeHandover(db, order.id) : null;
      controls = html`<p>Diese Übergabe ist abgeschlossen.${next ? html` Für den offenen Schritt gibt es einen <a href="/uebergabe/${next.id}">neuen Übergabepunkt</a>.` : ''}</p><p><a class="knopf" href="/auftraege/${order.no}">Zum Auftrag</a></p>`;
    } else if (h.status === 'user_controlling' && !mine) {
      controls = html`<p>${h.taken_by ?? 'Eine andere Person'} steuert das Fenster gerade.</p>
        ${user.role === 'admin' ? html`<div class="zeile"><form method="post" action="/uebergabe/${h.id}/fertig">${csrfField(csrf)}<button type="submit" class="knopf" data-bestaetigen="Kontrolle an den Agenten zurückgeben, obwohl eine andere Person das Fenster steuert?">Kontrolle zurückgeben</button></form></div>` : ''}`;
    } else {
      controls = html`<div class="zeile uebergabe-knoepfe">
        ${h.status === 'open' && sessionLive ? html`<form method="post" action="/uebergabe/${h.id}/uebernehmen">${csrfField(csrf)}<button type="submit" class="knopf knopf-haupt">Fenster übernehmen</button></form>` : ''}
        ${h.status === 'open' && h.browser_session_id && !sessionLive ? html`<form method="post" action="/uebergabe/${h.id}/uebernehmen">${csrfField(csrf)}<button type="submit" class="knopf">Sitzung prüfen</button></form>` : ''}
        ${mine || !h.browser_session_id ? html`<form method="post" action="/uebergabe/${h.id}/fertig">${csrfField(csrf)}<button type="submit" class="knopf knopf-haupt">Fertig, weiter</button></form>` : ''}
        <form method="post" action="/uebergabe/${h.id}/abbrechen">${csrfField(csrf)}<button type="submit" class="knopf knopf-gefahr" data-bestaetigen="Übergabe abbrechen? Die Aktion unterbleibt und der Auftrag endet.">Abbrechen</button></form>
      </div>
      ${
        h.status === 'open'
          ? html`<p class="klein">${h.browser_session_id ? '„Fenster übernehmen“ verbindet dich mit dem bestehenden Tab und der bestehenden Sitzung des Auftrags. Solange du steuerst, sind Eingaben und Schritte des Agenten gesperrt.' : 'Für diesen Schritt gibt es kein Fenster des Auftrags: Erledige ihn beim Anbieter und melde ihn dann mit „Fertig, weiter“.'}</p>`
          : html`<p class="klein">Du steuerst das Fenster. Mit „Fertig, weiter“ erhält der Agent die Kontrolle zurück und prüft zuerst den Zustand beim Anbieter.</p>`
      }`;
    }

    const secretForm =
      active && expects
        ? html`<section class="block" id="zugang">
            <h2>Zugang übergeben</h2>
            <p class="erlaeuterung">Der Wert für <code>${expects.name}</code> (${expects.env === 'global' ? 'übergreifend' : ENV_LABEL[expects.env]}) geht direkt in die geschützte Ablage. Er wird nirgends angezeigt und erscheint in keinem Protokoll.</p>
            <form method="post" action="/uebergabe/${h.id}/zugang" class="formular schmal" autocomplete="off">${csrfField(csrf)}
              <label for="wert">Wert</label>
              <input id="wert" name="wert" type="password" autocomplete="off" required spellcheck="false">
              <button type="submit" class="knopf">In die Ablage übernehmen</button>
            </form>
          </section>`
        : '';

    const view = active && h.browser_session_id && sessionLive ? html`<section class="block" id="fenster"><h2>Fenster des Auftrags</h2>${liveView(h.browser_session_id, { controlling: mine, follow: true, version: web.cfg.OKUN_VERSION })}</section>` : '';
    return web.page(req, reply, `Übergabe · Auftrag ${order.no}`, html`${message}${controls}${view}${secretForm}`);
  });

  const action = (name: string, funktion: string, fn: (h: Handover, order: Order, user: User, body: Record<string, unknown>) => Promise<{ message: string; back?: string }>) =>
    app.post(`/uebergabe/:id/${name}`, { config: { funktion, rolle: 'operator' } }, async (req, reply) => {
      const found = await load((req.params as { id: string }).id);
      if (!found) return reply.callNotFound();
      let back = `/uebergabe/${found.handover.id}`;
      try {
        const user = web.user(req);
        assertMayChange(user, found.order);
        const result = await fn(found.handover, found.order, user, (req.body ?? {}) as Record<string, unknown>);
        await audit(db, user.email, `uebergabe.${name}`, { type: 'handover', id: found.handover.id }, { auftrag: found.order.no });
        if (result.back) back = result.back;
        web.flash(reply, 'gut', result.message);
      } catch (err) {
        web.log.warn({ err: errorMessage(err) }, 'Aktion in der Übergabe abgelehnt');
        web.flash(reply, 'schlecht', errorMessage(err));
      }
      return reply.redirect(back, 303);
    });

  action('uebernehmen', 'uebergabe.uebernehmen', async (h, order, user) => {
    if (h.browser_session_id && !(await web.lead.browser.isAlive(h.browser_session_id))) {
      // Verlorene Sitzung: Der Agent legt für den offenen Schritt einen neuen Übergabepunkt an.
      await enqueueAdvance(db, order.id);
      return { message: 'Die Browser-Sitzung ist nicht mehr erreichbar. Der Leitagent legt für den offenen Schritt einen neuen Übergabepunkt an.', back: `/auftraege/${order.no}` };
    }
    await takeOver(db, h.id, user.id, user.email);
    return { message: 'Du steuerst jetzt das Fenster. Eingaben und Schritte des Agenten sind gesperrt.' };
  });

  action('fertig', 'uebergabe.zurueckgeben', async (h, order, user) => {
    assertMayFinish(user, h);
    if (h.status !== 'open' && h.status !== 'user_controlling') throw new Error('Diese Übergabe ist nicht mehr offen.');
    await returnControl(db, h.id, user.email);
    return { message: 'Kontrolle zurückgegeben. Der Leitagent prüft den Zustand beim Anbieter und setzt den Auftrag fort.', back: `/auftraege/${order.no}` };
  });

  action('abbrechen', 'uebergabe.abbrechen', async (h, order, user) => {
    assertMayFinish(user, h);
    if (h.status !== 'open' && h.status !== 'user_controlling') throw new Error('Diese Übergabe ist nicht mehr offen.');
    await cancelHandover(db, h.id, user.email);
    return { message: 'Übergabe abgebrochen. Die Aktion unterbleibt.', back: `/auftraege/${order.no}` };
  });

  action('zugang', 'uebergabe.zugang', async (h, _order, user, body) => {
    const value = typeof body.wert === 'string' ? body.wert.trim() : '';
    if (!value) throw new Error('Bitte den Wert eintragen.');
    await storeHandoverSecret(db, web.lead.vault, h.id, new SecretValue(value), user.email);
    return { message: `Wert für ${h.detail.erwartet_geheimnis?.name ?? 'den Zugang'} in die geschützte Ablage übernommen.` };
  });

  app.get('/auftraege/:no/browser', { config: { funktion: 'auftraege.browser', rolle: 'operator' } }, async (req, reply) => {
    const no = (req.params as { no: string }).no;
    const order = /^\d{1,9}$/.test(no) ? await getOrder(db, Number(no)) : null;
    if (!order) return reply.callNotFound();
    const user = web.user(req);
    if (user.is_test_account && !order.is_test) return web.page(req, reply, 'Keine Berechtigung', html`<p>Testkonten der Prüfinstanz sehen nur Sitzungen von Testaufträgen.</p>`, 403);
    const session = await maybeOne<{ id: string; controller: string; controller_id: string | null }>(db, `select id, controller, controller_id from browser_session where order_id = $1 and status = 'live'`, [order.id]);
    const handover = await activeHandover(db, order.id);
    const body = session
      ? html`<p class="erlaeuterung">Das ist der Tab, in dem der Leitagent für diesen Auftrag arbeitet. ${session.controller === 'user' ? 'Er wird gerade von einer Person gesteuert.' : 'Der Agent steuert ihn.'}</p>
          ${handover ? html`<p><a class="knopf knopf-haupt" href="/uebergabe/${handover.id}">Zur offenen Übergabe</a></p>` : ''}
          ${liveView(session.id, { controlling: false, follow: false, version: web.cfg.OKUN_VERSION })}`
      : html`<p class="leer">Für diesen Auftrag läuft gerade keine Browser-Sitzung.</p>`;
    return web.page(req, reply, `Browser-Sitzung · Auftrag ${order.no}`, html`${body}<p><a href="/auftraege/${order.no}">Zurück zum Auftrag</a></p>`);
  });
}
