import { many, maybeOne, one } from '../../db.js';
import { runRadarSelfTest } from '../../radar/selftest.js';
import { MIN_PASSWORD_LENGTH, ROLES, ROLE_LABEL, type Role, audit, authenticate, listUsers, setDisabled, setPassword, upsertUser, validatePassword } from '../../users.js';
import { globalRedactor } from '../../util/redact.js';
import { badge, csrfField, fmtDateTime, html, raw, section, table } from '../html.js';
import { type Web } from '../server.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface JobSummary {
  kind: string;
  queued: number;
  running: number;
  dead: number;
  last_done: Date | null;
}

interface DeadJob {
  id: number;
  kind: string;
  attempts: number;
  last_error: string | null;
  finished_at: Date | null;
}

/** Betriebszustand in Zahlen – ohne Inhalte von Aufträgen oder Zugängen. */
export async function systemStatus(web: Web): Promise<Record<string, unknown>> {
  const { db, cfg } = web;
  const row = await one<Record<string, number | Date | null>>(
    db,
    `select
       (select count(*) from orders where status in ('released', 'running') and not is_test) as auftraege_in_arbeit,
       (select count(*) from orders where status = 'waiting_approval' and not is_test) as warten_auf_freigabe,
       (select count(*) from orders where status = 'waiting_user' and not is_test) as warten_auf_uebernahme,
       (select count(*) from orders where status = 'blocked' and not is_test) as auftraege_mit_hindernis,
       (select count(*) from job where status = 'queued' and run_at <= now()) as aufgaben_faellig,
       (select count(*) from job where status = 'dead') as aufgaben_gescheitert,
       (select count(*) from source where enabled) as quellen_aktiv,
       (select count(*) from data_gap where status <> 'resolved') as datenluecken_offen,
       (select max(created_at) from evaluation where not is_backtest) as letzte_bewertung,
       (select max(checked_at) from fetch_run where origin = 'live' and status in ('ok', 'unchanged')) as letzter_erfolgreicher_abruf,
       (select max(finished_at) from job where status = 'done') as letzte_erledigte_aufgabe`,
  );
  return { status: 'ok', version: cfg.OKUN_VERSION, umgebung: cfg.OKUN_ENV, regelversion: web.ruleset.rules.version, ...row };
}

export function registerAdminRoutes(web: Web): void {
  const { app, db, cfg } = web;

  app.get('/api/status', { config: { funktion: 'betrieb.status' } }, async (_req, reply) => reply.send(await systemStatus(web)));

  app.get('/konto', { config: { funktion: 'konto.kennwort' } }, async (req, reply) => {
    const user = web.user(req);
    return web.page(
      req,
      reply,
      'Mein Konto',
      html`<dl class="werte"><div><dt>E-Mail-Adresse</dt><dd>${user.email}</dd></div><div><dt>Rolle</dt><dd>${ROLE_LABEL[user.role]}${user.is_test_account ? html` ${badge('Testkonto', 'info')}` : ''}</dd></div></dl>
        ${section(
          'Kennwort ändern',
          html`<form method="post" action="/konto/kennwort" class="formular schmal">${csrfField(req.session!.csrf)}
            <label for="alt">Bisheriges Kennwort</label><input id="alt" name="alt" type="password" autocomplete="current-password" required>
            <label for="neu">Neues Kennwort (mindestens ${MIN_PASSWORD_LENGTH} Zeichen)</label><input id="neu" name="neu" type="password" autocomplete="new-password" minlength="${MIN_PASSWORD_LENGTH}" required>
            <button type="submit" class="knopf knopf-haupt">Kennwort ändern</button>
          </form>`,
          { hint: 'Nach der Änderung enden alle Sitzungen dieses Kontos; du meldest dich mit dem neuen Kennwort neu an.' },
        )}`,
    );
  });

  app.post('/konto/kennwort', { config: { funktion: 'konto.kennwort', ohneTestkonto: true } }, async (req, reply) => {
    const user = web.user(req);
    const body = req.body as { alt?: string; neu?: string };
    try {
      const check = await authenticate(db, user.email, String(body.alt ?? ''));
      if (!check.ok) throw new Error(check.reason === 'locked' ? 'Das Konto ist nach mehreren Fehlversuchen vorübergehend gesperrt.' : 'Das bisherige Kennwort stimmt nicht.');
      await setPassword(db, user.id, String(body.neu ?? ''));
      await audit(db, user.email, 'konto.kennwort_geaendert', { type: 'user', id: user.id });
      web.flash(reply, 'gut', 'Kennwort geändert. Bitte neu anmelden.');
      return await reply.redirect('/anmelden', 303);
    } catch (err) {
      web.flash(reply, 'schlecht', err instanceof Error ? err.message : 'Das Kennwort konnte nicht geändert werden.');
      return reply.redirect('/konto', 303);
    }
  });

  app.get('/verwaltung', { config: { funktion: 'verwaltung.uebersicht', rolle: 'admin' } }, async (req, reply) => {
    const me = web.user(req);
    const csrf = req.session!.csrf;
    const users = await listUsers(db);
    const body = html`
      <p class="zeile">
        <a class="knopf" href="/verwaltung/zugaenge">Übergreifende Zugänge</a>
        <a class="knopf" href="/verwaltung/betrieb">Betrieb und Aufgaben</a>
        <a class="knopf" href="/verwaltung/protokoll">Protokoll der Handlungen</a>
      </p>
      ${section(
        'Konten',
        html`${table(
          [
            { title: 'E-Mail-Adresse', cell: (u) => u.email },
            { title: 'Name', cell: (u) => u.display_name },
            { title: 'Rolle', cell: (u) => html`${ROLE_LABEL[u.role]}${u.is_test_account ? html` ${badge('Testkonto', 'info')}` : ''}` },
            { title: 'Stand', cell: (u) => (u.disabled_at ? badge('gesperrt', 'schlecht') : u.locked_until && u.locked_until.getTime() > Date.now() ? badge('vorübergehend gesperrt', 'warn') : badge('aktiv', 'gut')) },
            { title: 'Letzte Anmeldung', cell: (u) => fmtDateTime(u.last_login_at) },
            {
              title: 'Aktion',
              cell: (u) =>
                u.id === me.id || web.testLocked(me)
                  ? '–'
                  : html`<form method="post" action="/verwaltung/nutzer/${u.id}/${u.disabled_at ? 'entsperren' : 'sperren'}" class="inline">${csrfField(csrf)}<button type="submit" class="knopf knopf-klein"${u.disabled_at ? '' : raw(' data-bestaetigen="Konto sperren? Laufende Sitzungen des Kontos enden sofort."')}>${u.disabled_at ? 'Entsperren' : 'Sperren'}</button></form>`,
            },
          ],
          users,
        )}`,
      )}
      ${
        web.testLocked(me)
          ? ''
          : section(
              'Konto anlegen oder neu setzen',
              html`<form method="post" action="/verwaltung/nutzer" class="formular" autocomplete="off">${csrfField(csrf)}
                <label for="n-email">E-Mail-Adresse</label><input id="n-email" name="email" type="email" required autocomplete="off">
                <label for="n-name">Name</label><input id="n-name" name="name" maxlength="120" autocomplete="off">
                <label for="n-rolle">Rolle</label>
                <select id="n-rolle" name="rolle">${ROLES.slice()
                  .reverse()
                  .map((r) => html`<option value="${r}">${ROLE_LABEL[r]}</option>`)}</select>
                <label for="n-kennwort">Startkennwort (mindestens ${MIN_PASSWORD_LENGTH} Zeichen)</label><input id="n-kennwort" name="kennwort" type="password" minlength="${MIN_PASSWORD_LENGTH}" required autocomplete="new-password">
                <label class="inline" for="n-test"><input id="n-test" name="testkonto" type="checkbox" value="1"> Testkonto der Prüfinstanz (verändert nur Testdaten${cfg.OKUN_ENV === 'production' ? '; in der Produktion ohne Verwaltungsrechte' : ''})</label>
                <button type="submit" class="knopf knopf-haupt">Speichern</button>
              </form>`,
              { hint: 'Besteht das Konto bereits, werden Name, Rolle und Kennwort neu gesetzt und seine Sitzungen beendet. Rollen: Lesen (alles ansehen), Bearbeitung (Aufträge, Freigaben, Übernahmen), Verwaltung (Konten, Zugänge, Produkte).' },
            )
      }
      ${section(
        'Selbsttest des Radars',
        html`<p>Ein Testsignal läuft von der Erfassung über Signal und Bewertung bis zur Empfehlung – in einem eigenen, vorübergehenden Bereich der Datenbank, ohne die Marktdaten zu berühren.</p>
          <form method="post" action="/verwaltung/selbsttest">${csrfField(csrf)}<button type="submit" class="knopf">Selbsttest starten</button></form>`,
      )}`;
    return web.page(req, reply, 'Verwaltung', body);
  });

  app.post('/verwaltung/nutzer', { config: { funktion: 'verwaltung.konten', rolle: 'admin', ohneTestkonto: true } }, async (req, reply) =>
    web.act(reply, '/verwaltung', async () => {
      const body = req.body as { email?: string; name?: string; rolle?: string; kennwort?: string; testkonto?: string };
      const role = ROLES.find((r) => r === body.rolle);
      if (!role) throw new Error('Unbekannte Rolle.');
      const me = web.user(req);
      if (String(body.email ?? '').trim().toLowerCase() === me.email) throw new Error('Das eigene Konto lässt sich hier nicht neu setzen. Das Kennwort änderst du unter „Mein Konto“.');
      const problem = validatePassword(String(body.kennwort ?? ''));
      if (problem) throw new Error(problem);
      const user = await upsertUser(db, { email: String(body.email ?? ''), displayName: body.name, role, password: String(body.kennwort), isTestAccount: body.testkonto === '1', allowAdminTestAccount: cfg.OKUN_ENV !== 'production' });
      await audit(db, me.email, 'konto.gesetzt', { type: 'user', id: user.id }, { rolle: role, testkonto: user.is_test_account });
      return `Konto ${user.email} gespeichert (${ROLE_LABEL[role as Role]}).`;
    }),
  );

  for (const [name, disabled] of [
    ['sperren', true],
    ['entsperren', false],
  ] as const) {
    app.post(`/verwaltung/nutzer/:id/${name}`, { config: { funktion: 'verwaltung.konten', rolle: 'admin', ohneTestkonto: true } }, async (req, reply) =>
      web.act(reply, '/verwaltung', async () => {
        const id = (req.params as { id: string }).id;
        const me = web.user(req);
        if (!UUID.test(id)) throw new Error('Unbekanntes Konto.');
        if (id === me.id) throw new Error('Das eigene Konto lässt sich nicht sperren.');
        const target = await maybeOne<{ email: string }>(db, 'select email from app_user where id = $1', [id]);
        if (!target) throw new Error('Unbekanntes Konto.');
        await setDisabled(db, id, disabled);
        await audit(db, me.email, disabled ? 'konto.gesperrt' : 'konto.entsperrt', { type: 'user', id });
        return disabled ? `Konto ${target.email} gesperrt.` : `Konto ${target.email} entsperrt.`;
      }),
    );
  }

  app.post('/verwaltung/selbsttest', { config: { funktion: 'verwaltung.selbsttest', rolle: 'admin', ohneTestkonto: true } }, async (req, reply) => {
    const result = await runRadarSelfTest(web.cfg.DATABASE_URL, web.log, web.ruleset);
    await audit(db, web.user(req).email, 'radar.selbsttest', undefined, { ok: result.ok, dauer_ms: result.dauer_ms });
    return web.page(
      req,
      reply,
      'Selbsttest des Radars',
      html`<p class="gross">${result.ok ? badge('bestanden', 'gut') : badge('nicht bestanden', 'schlecht')} <span class="klein">${(result.dauer_ms / 1000).toLocaleString('de-DE', { maximumFractionDigits: 1 })} Sekunden</span></p>
        ${table(
          [
            { title: 'Schritt', cell: (s) => s.schritt },
            { title: 'Ergebnis', cell: (s) => (s.ok ? badge('in Ordnung', 'gut') : badge('fehlgeschlagen', 'schlecht')) },
            { title: 'Einzelheiten', cell: (s) => s.detail },
          ],
          result.schritte,
        )}
        <p><a href="/verwaltung">Zurück zur Verwaltung</a></p>`,
      result.ok ? 200 : 500,
    );
  });

  app.get('/verwaltung/protokoll', { config: { funktion: 'verwaltung.protokoll', rolle: 'admin' } }, async (req, reply) => {
    const rows = await many<{ at: Date; actor: string; action: string; subject_type: string | null; subject_id: string | null; detail: Record<string, unknown> }>(
      db,
      'select at, actor, action, subject_type, subject_id, detail from audit_event order by id desc limit 300',
    );
    return web.page(
      req,
      reply,
      'Protokoll der Handlungen',
      html`<p class="erlaeuterung">Wer hat wann was ausgelöst – die letzten 300 Einträge. Werte von Zugängen erscheinen hier nie.</p>
        ${table(
          [
            { title: 'Zeit', cell: (r) => fmtDateTime(r.at) },
            { title: 'Durch', cell: (r) => r.actor },
            { title: 'Handlung', cell: (r) => r.action },
            { title: 'Gegenstand', cell: (r) => (r.subject_type ? `${r.subject_type} ${r.subject_id ?? ''}` : '–') },
            { title: 'Einzelheiten', cell: (r) => (Object.keys(r.detail).length ? html`<code>${globalRedactor.redact(JSON.stringify(r.detail)).slice(0, 300)}</code>` : '–') },
          ],
          rows,
          'Noch keine Einträge.',
        )}
        <p><a href="/verwaltung">Zurück zur Verwaltung</a></p>`,
    );
  });

  app.get('/verwaltung/betrieb', { config: { funktion: 'verwaltung.betrieb', rolle: 'admin' } }, async (req, reply) => {
    const status = await systemStatus(web);
    const jobs = await many<JobSummary>(
      db,
      `select kind, count(*) filter (where status = 'queued') as queued, count(*) filter (where status = 'running') as running,
              count(*) filter (where status = 'dead') as dead, max(finished_at) filter (where status = 'done') as last_done
       from job group by kind order by kind`,
    );
    const dead = await many<DeadJob>(db, `select id, kind, attempts, last_error, finished_at from job where status = 'dead' order by finished_at desc nulls last limit 50`);
    const sessions = await many<{ id: string; no: number | null; purpose: string; controller: string; last_seen_at: Date | null }>(
      db,
      `select s.id, o.no, s.purpose, s.controller, s.last_seen_at from browser_session s left join orders o on o.id = s.order_id where s.status = 'live' order by s.last_seen_at desc nulls last`,
    );
    const csrf = req.session!.csrf;
    const label: Record<string, string> = {
      auftraege_in_arbeit: 'Aufträge in Arbeit',
      warten_auf_freigabe: 'Aufträge warten auf Freigabe',
      warten_auf_uebernahme: 'Aufträge warten auf Übernahme',
      auftraege_mit_hindernis: 'Aufträge mit Hindernis',
      aufgaben_faellig: 'Fällige Hintergrundaufgaben',
      aufgaben_gescheitert: 'Endgültig gescheiterte Hintergrundaufgaben',
      quellen_aktiv: 'Aktive Quellen',
      datenluecken_offen: 'Offene Datenlücken',
      letzte_bewertung: 'Letzte Bewertung',
      letzter_erfolgreicher_abruf: 'Letzter erfolgreicher Abruf',
      letzte_erledigte_aufgabe: 'Letzte erledigte Hintergrundaufgabe',
    };
    const body = html`
      ${section(
        'Zustand',
        html`<dl class="werte">
          <div><dt>Version</dt><dd><code>${String(status.version)}</code> · Umgebung ${String(status.umgebung)} · Regelversion ${String(status.regelversion)}</dd></div>
          ${Object.entries(label).map(([key, text]) => html`<div><dt>${text}</dt><dd>${status[key] instanceof Date ? fmtDateTime(status[key] as Date) : status[key] === null ? '–' : String(status[key])}</dd></div>`)}
        </dl>`,
        { hint: 'Bleibt „Letzte erledigte Hintergrundaufgabe“ stehen, läuft der Hintergrunddienst nicht (siehe Betriebsanleitung, Abschnitt Fehlerbehandlung).' },
      )}
      ${section(
        'Hintergrundaufgaben',
        table(
          [
            { title: 'Art', cell: (j) => html`<code>${j.kind}</code>` },
            { title: 'wartend', cell: (j) => j.queued, num: true },
            { title: 'laufend', cell: (j) => j.running, num: true },
            { title: 'gescheitert', cell: (j) => j.dead, num: true },
            { title: 'zuletzt erledigt', cell: (j) => fmtDateTime(j.last_done) },
          ],
          jobs,
          'Noch keine Aufgaben.',
        ),
      )}
      ${section(
        'Endgültig gescheiterte Aufgaben',
        table(
          [
            { title: 'Nr.', cell: (j) => j.id, num: true },
            { title: 'Art', cell: (j) => html`<code>${j.kind}</code>` },
            { title: 'Versuche', cell: (j) => j.attempts, num: true },
            { title: 'Fehler', cell: (j) => globalRedactor.redact(j.last_error ?? '').slice(0, 400) },
            { title: 'Zeit', cell: (j) => fmtDateTime(j.finished_at) },
            { title: 'Aktion', cell: (j) => (web.testLocked(web.user(req)) ? '–' : html`<form method="post" action="/verwaltung/aufgaben/${j.id}/wiederholen" class="inline">${csrfField(csrf)}<button type="submit" class="knopf knopf-klein">Erneut einreihen</button></form>`) },
          ],
          dead,
          'Keine gescheiterten Aufgaben.',
        ),
        { hint: 'Nach behobener Ursache lässt sich eine Aufgabe erneut einreihen. Aufträge des Leitagenten nimmst du am Auftrag selbst wieder auf.' },
      )}
      ${section(
        'Laufende Browser-Sitzungen',
        table(
          [
            { title: 'Auftrag', cell: (s) => (s.no ? html`<a href="/auftraege/${s.no}">Nr. ${s.no}</a>` : '–') },
            { title: 'Anbieter', cell: (s) => s.purpose },
            { title: 'Steuerung', cell: (s) => (s.controller === 'user' ? 'Nutzer' : 'Agent') },
            { title: 'Zuletzt erreicht', cell: (s) => fmtDateTime(s.last_seen_at) },
          ],
          sessions,
          'Keine laufenden Sitzungen.',
        ),
      )}
      <p><a href="/verwaltung">Zurück zur Verwaltung</a></p>`;
    return web.page(req, reply, 'Betrieb und Aufgaben', body);
  });

  app.post('/verwaltung/aufgaben/:id/wiederholen', { config: { funktion: 'verwaltung.betrieb', rolle: 'admin', ohneTestkonto: true } }, async (req, reply) =>
    web.act(reply, '/verwaltung/betrieb', async () => {
      const id = Number((req.params as { id: string }).id);
      if (!Number.isSafeInteger(id)) throw new Error('Unbekannte Aufgabe.');
      // Besteht bereits eine offene Aufgabe mit demselben Schlüssel, bleibt die gescheiterte unverändert.
      const res = await db.query(
        `update job j set status = 'queued', attempts = 0, run_at = now(), finished_at = null, last_error = null
         where j.id = $1 and j.status = 'dead'
           and not exists (select 1 from job o where o.dedupe_key = j.dedupe_key and o.status in ('queued', 'running'))`,
        [id],
      );
      if (res.rowCount === 0) throw new Error('Die Aufgabe ist nicht (mehr) gescheitert oder läuft bereits erneut.');
      await audit(db, web.user(req).email, 'aufgabe.wiederholt', { type: 'job', id: String(id) });
      return `Aufgabe ${id} erneut eingereiht.`;
    }),
  );
}
