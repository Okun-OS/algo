import { type WebSocket } from '@fastify/websocket';
import { type CDPSession, type Dialog, type Page } from 'playwright';
import { maybeOne } from '../db.js';
import { VIEWPORT } from '../lead/browser.js';
import { enqueueAdvance } from '../lead/orders.js';
import { errorMessage } from '../util/log.js';
import { type Safe, html } from './html.js';
import { type Web, sameOrigin } from './server.js';

/* Live-Ansicht der Browser-Sitzung eines Auftrags. Der Nutzer sieht genau den Tab, in dem der Agent
 * gearbeitet hat, und steuert ihn nach „Fenster übernehmen“ selbst – mit derselben Sitzung, denselben
 * Anmeldungen und demselben Seitenzustand. Eingaben werden nur angenommen, solange die Datenbank
 * diesen Nutzer als Steuernden der Sitzung führt. Bilder und Eingaben werden weder gespeichert noch
 * protokolliert. */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BUTTONS: Record<string, 'left' | 'middle' | 'right'> = { links: 'left', mitte: 'middle', rechts: 'right' };
const DIALOG_SECONDS = 120;
const MAX_PENDING_INPUT = 200;

const int = (v: unknown, min: number, max: number, fallback = min): number => (typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : fallback);
const num = (v: unknown, min: number, max: number): number => (typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : 0);
const str = (v: unknown, max: number): string => (typeof v === 'string' ? v.slice(0, max) : '');

interface SessionRow {
  order_id: string | null;
  status: string;
  controller: 'agent' | 'user';
  controller_id: string | null;
  is_test: boolean | null;
}

/** Baustein der Seite: Bildfläche, Statuszeile und – für die steuernde Person – Navigation. */
export function liveView(sessionId: string, opts: { controlling: boolean; follow: boolean; version: string }): Safe {
  return html`<div class="live" data-live="${sessionId}" data-steuert="${opts.controlling ? '1' : '0'}" data-wechsel="${opts.follow ? '1' : '0'}">
    <div class="live-leiste">
      <span class="live-status" data-live-status role="status">Verbindung zum Fenster wird aufgebaut …</span>
      ${
        opts.controlling
          ? html`<span class="live-knoepfe">
              <button type="button" class="knopf knopf-klein" data-live-nav="zurueck">Zurück</button>
              <button type="button" class="knopf knopf-klein" data-live-nav="vor">Vor</button>
              <button type="button" class="knopf knopf-klein" data-live-nav="neu">Neu laden</button>
            </span>
            <form class="live-adresse" data-live-adresse>
              <label for="live-adresse" class="unsichtbar">Adresse im übernommenen Fenster öffnen</label>
              <input id="live-adresse" type="url" inputmode="url" placeholder="https://… (z. B. Bestätigungslink aus einer E-Mail)" autocomplete="off" spellcheck="false">
              <button type="submit" class="knopf knopf-klein">Öffnen</button>
            </form>`
          : ''
      }
    </div>
    <p class="live-ort">Aktuelle Adresse im Fenster: <span data-live-url>–</span></p>
    <div class="live-rahmen" data-live-rahmen>
      <canvas width="${VIEWPORT.width}" height="${VIEWPORT.height}" aria-label="Browserfenster des Auftrags"></canvas>
      ${opts.controlling ? html`<textarea class="live-eingabe" data-live-eingabe aria-label="Tastatureingaben für das übernommene Fenster" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" rows="1"></textarea>` : ''}
    </div>
    ${opts.controlling ? html`<p class="klein">Klicke in das Bild, um zu tippen. Einfügen funktioniert mit Strg+V bzw. Cmd+V. Deine Eingaben gehen direkt an das Fenster und werden weder gespeichert noch protokolliert.</p>` : html`<p class="klein">Nur Ansicht: Eingaben sind hier nicht möglich.</p>`}
    <dialog class="live-dialog" data-live-dialog>
      <form method="dialog">
        <p data-live-dialog-text></p>
        <input type="text" data-live-dialog-eingabe aria-label="Antwort" hidden>
        <div class="zeile">
          <button type="submit" value="ja" class="knopf knopf-haupt">OK</button>
          <button type="submit" value="nein" class="knopf" data-live-dialog-nein>Abbrechen</button>
        </div>
      </form>
    </dialog>
    <script src="/assets/live.js?v=${opts.version}" defer></script>
  </div>`;
}

class LiveConnection {
  private page: Page | null = null;
  private client: CDPSession | null = null;
  private closed = false;
  private control = { allowed: false, at: 0 };
  private lastState = '';
  private lastDenied = 0;
  private pending = 0;
  private inputs = 0;
  private queue: Promise<void> = Promise.resolve();
  private dialog: { dialog: Dialog; timer: NodeJS.Timeout } | null = null;
  private readonly cleanup: (() => void)[] = [];

  constructor(
    private readonly web: Web,
    private readonly socket: WebSocket,
    private readonly sessionId: string,
    private readonly userId: string,
    private readonly stillSignedIn: (touch: boolean) => Promise<boolean>,
  ) {}

  private send(message: Record<string, unknown>): void {
    if (!this.closed && this.socket.readyState === this.socket.OPEN) this.socket.send(JSON.stringify(message));
  }

  private sendFrame(jpeg: Buffer): void {
    // Kommt der Empfänger nicht nach, entfallen Zwischenbilder.
    if (this.closed || this.socket.readyState !== this.socket.OPEN || this.socket.bufferedAmount > 3_000_000) return;
    this.socket.send(jpeg, { binary: true });
  }

  end(reason: string): void {
    if (this.closed) return;
    this.send({ t: 'ende', grund: reason });
    this.close();
    this.socket.close(1000);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const fn of this.cleanup.splice(0)) fn();
    if (this.dialog) {
      clearTimeout(this.dialog.timer);
      void this.dialog.dialog.dismiss().catch(() => undefined);
      this.dialog = null;
    }
    const client = this.client;
    this.client = null;
    this.page = null;
    if (client) {
      void client
        .send('Page.stopScreencast')
        .catch(() => undefined)
        .then(() => client.detach().catch(() => undefined));
    }
  }

  private async row(): Promise<SessionRow | undefined> {
    return maybeOne<SessionRow>(
      this.web.db,
      `select s.order_id, s.status, s.controller, s.controller_id, o.is_test from browser_session s left join orders o on o.id = s.order_id where s.id = $1`,
      [this.sessionId],
    );
  }

  /** Darf dieser Nutzer gerade steuern? Für Klicks, Tasten und Text immer frisch aus der Datenbank. */
  private async mayControl(fresh: boolean): Promise<boolean> {
    const now = Date.now();
    if (!fresh && now - this.control.at < 300) return this.control.allowed;
    const row = await maybeOne<{ controller: string; controller_id: string | null }>(this.web.db, `select controller, controller_id from browser_session where id = $1 and status = 'live'`, [this.sessionId]);
    this.control = { allowed: row?.controller === 'user' && row.controller_id === this.userId, at: now };
    return this.control.allowed;
  }

  private denied(): void {
    const now = Date.now();
    if (now - this.lastDenied < 1000) return;
    this.lastDenied = now;
    this.send({ t: 'gesperrt' });
  }

  async run(testAccount: boolean): Promise<void> {
    const { web, sessionId } = this;
    const row = await this.row();
    if (!row || row.status !== 'live') return this.end('Die Browser-Sitzung besteht nicht mehr.');
    if (testAccount && row.is_test !== true) return this.end('Testkonten der Prüfinstanz sehen nur Sitzungen von Testaufträgen.');
    const live = await web.lead.browser.live(sessionId);
    if (!live) {
      // Der Leitagent prüft die Sitzung und legt bei Bedarf einen neuen Übergabepunkt an.
      if (row.order_id) await enqueueAdvance(web.db, row.order_id).catch(() => undefined);
      return this.end('Die Browser-Sitzung ist nicht mehr erreichbar.');
    }
    // Die eigene Verbindung für Bild und Eingaben entsteht je angezeigtem Tab.
    await live.client.detach().catch(() => undefined);
    if (this.closed) return;
    const context = live.page.context();

    const track = (page: Page) => {
      const onClose = () => {
        if (this.page !== page) return;
        const rest = context.pages().filter((p) => !p.isClosed());
        const next = rest[rest.length - 1];
        if (next) void this.show(next).catch(() => undefined);
        else this.end('Das Fenster wurde geschlossen.');
      };
      const onNavigated = (frame: { parentFrame(): unknown }) => {
        if (this.page === page && frame.parentFrame() === null) void this.pushState();
      };
      page.on('close', onClose);
      page.on('framenavigated', onNavigated);
      this.cleanup.push(() => {
        page.off('close', onClose);
        page.off('framenavigated', onNavigated);
      });
    };
    for (const page of context.pages()) track(page);
    // Öffnet die Seite ein weiteres Fenster (z. B. eine Anmeldung des Anbieters), folgt die Ansicht dorthin.
    const onPage = (page: Page) => {
      track(page);
      void this.show(page).catch(() => undefined);
    };
    context.on('page', onPage);
    this.cleanup.push(() => context.off('page', onPage));

    this.cleanup.push(
      web.lead.browser.onUserDialog(sessionId, async (dialog) => {
        if (this.closed || this.dialog || !(await this.mayControl(true))) return false;
        const timer = setTimeout(() => this.answerDialog(false, ''), DIALOG_SECONDS * 1000);
        this.dialog = { dialog, timer };
        this.send({ t: 'dialog', art: dialog.type(), text: dialog.message().slice(0, 2000), vorgabe: dialog.defaultValue().slice(0, 500) });
        return true;
      }),
    );

    const timer = setInterval(() => {
      void this.pushState().catch(() => undefined);
    }, 1000);
    this.cleanup.push(() => clearInterval(timer));
    // Die Ansicht endet mit der Anmeldung. Wer im Fenster arbeitet, gilt als aktiv und bleibt angemeldet.
    const sessionTimer = setInterval(() => {
      const active = this.inputs > 0;
      this.inputs = 0;
      void this.stillSignedIn(active)
        .then((ok) => {
          if (!ok) this.end('Die Anmeldung ist abgelaufen. Bitte neu anmelden; das Fenster bleibt bestehen.');
        })
        .catch(() => undefined);
    }, 60_000);
    this.cleanup.push(() => clearInterval(sessionTimer));

    const pages = context.pages().filter((p) => !p.isClosed());
    const userControls = row.controller === 'user';
    await this.show((userControls ? pages[pages.length - 1] : undefined) ?? live.page);
  }

  /** Zeigt den Tab an: Bildübertragung starten und ein erstes Bild senden. */
  private async show(page: Page): Promise<void> {
    if (this.closed) return;
    const previous = this.client;
    this.client = null;
    if (previous) {
      await previous.send('Page.stopScreencast').catch(() => undefined);
      await previous.detach().catch(() => undefined);
    }
    if (this.closed) return;
    this.page = page;
    await page.setViewportSize(VIEWPORT).catch(() => undefined);
    const client = await page.context().newCDPSession(page);
    if (this.closed || this.page !== page) {
      await client.detach().catch(() => undefined);
      return;
    }
    this.client = client;
    client.on('Page.screencastFrame', (frame) => {
      void client.send('Page.screencastFrameAck', { sessionId: frame.sessionId }).catch(() => undefined);
      if (this.client === client) this.sendFrame(Buffer.from(frame.data, 'base64'));
    });
    await client.send('Page.startScreencast', { format: 'jpeg', quality: 70, maxWidth: VIEWPORT.width, maxHeight: VIEWPORT.height, everyNthFrame: 1 });
    const shot = await client.send('Page.captureScreenshot', { format: 'jpeg', quality: 70 }).catch(() => null);
    if (shot && this.client === client) this.sendFrame(Buffer.from(shot.data, 'base64'));
    this.lastState = '';
    await this.pushState();
  }

  /** Meldet der Ansicht, wer steuert und welche Adresse der Tab zeigt. */
  private async pushState(): Promise<void> {
    if (this.closed) return;
    const row = await this.row();
    if (this.closed) return;
    if (!row || row.status !== 'live') return this.end('Die Browser-Sitzung wurde beendet.');
    const page = this.page;
    const state = {
      t: 'zustand',
      steuerung: row.controller,
      darf: row.controller === 'user' && row.controller_id === this.userId,
      url: page && !page.isClosed() ? page.url().slice(0, 2000) : '',
      tabs: page ? page.context().pages().length : 0,
    };
    this.control = { allowed: state.darf, at: Date.now() };
    const key = JSON.stringify(state);
    if (key === this.lastState) return;
    this.lastState = key;
    this.send(state);
  }

  private answerDialog(accept: boolean, text: string): void {
    const pending = this.dialog;
    if (!pending) return;
    this.dialog = null;
    clearTimeout(pending.timer);
    void (accept ? pending.dialog.accept(pending.dialog.type() === 'prompt' ? text : undefined) : pending.dialog.dismiss()).catch(() => undefined);
    this.send({ t: 'dialog_zu' });
  }

  /** Nachricht der Ansicht. Eingaben werden der Reihe nach verarbeitet; ihr Inhalt erscheint in keinem Protokoll. */
  receive(data: Buffer): void {
    if (this.closed) return;
    let msg: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(data.toString('utf8'));
      if (typeof parsed !== 'object' || parsed === null) return;
      msg = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    // Bei Rückstau entfallen Zeigerbewegungen; Klicks, Tasten und Text gehen nie verloren.
    if (this.pending > MAX_PENDING_INPUT || (this.pending > 20 && msg.t === 'maus' && msg.art === 'bewegt')) return;
    this.pending += 1;
    this.inputs += 1;
    this.queue = this.queue
      .then(() => this.input(msg))
      .catch((err: unknown) => {
        this.web.log.debug({ session: this.sessionId, art: String(msg.t).slice(0, 12), err: errorMessage(err).slice(0, 200) }, 'Eingabe in der Live-Ansicht nicht ausgeführt');
      })
      .finally(() => {
        this.pending -= 1;
      });
  }

  private point(msg: Record<string, unknown>): { x: number; y: number } {
    return { x: Math.round(num(msg.x, 0, 1) * VIEWPORT.width), y: Math.round(num(msg.y, 0, 1) * VIEWPORT.height) };
  }

  private async input(msg: Record<string, unknown>): Promise<void> {
    const client = this.client;
    const page = this.page;
    if (this.closed || !client || !page) return;
    switch (msg.t) {
      case 'maus': {
        const type = msg.art === 'unten' ? 'mousePressed' : msg.art === 'oben' ? 'mouseReleased' : 'mouseMoved';
        if (!(await this.mayControl(type !== 'mouseMoved'))) return this.denied();
        await client.send('Input.dispatchMouseEvent', {
          type,
          ...this.point(msg),
          button: BUTTONS[str(msg.taste, 8)] ?? 'none',
          buttons: int(msg.tasten, 0, 7),
          clickCount: type === 'mouseMoved' ? 0 : int(msg.klicks, 1, 3),
          modifiers: int(msg.mods, 0, 15),
        });
        return;
      }
      case 'rad': {
        if (!(await this.mayControl(false))) return this.denied();
        await client.send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...this.point(msg), deltaX: num(msg.dx, -3000, 3000), deltaY: num(msg.dy, -3000, 3000), modifiers: int(msg.mods, 0, 15) });
        return;
      }
      case 'taste': {
        if (!(await this.mayControl(true))) return this.denied();
        const key = str(msg.key, 32);
        if (!key || key === 'Dead' || key === 'Unidentified' || key === 'Process') return;
        const mods = int(msg.mods, 0, 15);
        const up = msg.art === 'oben';
        // Zeichen entstehen aus dem Tastendruck selbst; mit Strg oder Meta ist es ein Tastaturbefehl ohne Zeichen.
        const text = [...key].length === 1 && !(mods & 6) ? key : key === 'Enter' ? '\r' : undefined;
        const code = int(msg.kc, 0, 255);
        await client.send('Input.dispatchKeyEvent', {
          type: up ? 'keyUp' : text ? 'keyDown' : 'rawKeyDown',
          key,
          code: str(msg.code, 32),
          windowsVirtualKeyCode: code,
          nativeVirtualKeyCode: code,
          modifiers: mods,
          autoRepeat: msg.wiederholt === true,
          location: int(msg.ort, 0, 3),
          ...(text && !up ? { text, unmodifiedText: text } : {}),
        });
        return;
      }
      case 'text': {
        if (!(await this.mayControl(true))) return this.denied();
        const text = str(msg.text, 20_000);
        if (text) await client.send('Input.insertText', { text });
        return;
      }
      case 'nav': {
        if (!(await this.mayControl(true))) return this.denied();
        const options = { waitUntil: 'commit' as const, timeout: 20_000 };
        if (msg.aktion === 'zurueck') await page.goBack(options);
        else if (msg.aktion === 'vor') await page.goForward(options);
        else if (msg.aktion === 'neu') await page.reload(options);
        else if (msg.aktion === 'adresse') {
          const url = str(msg.url, 2000).trim();
          if (!this.web.lead.browser.mayOpen(url)) return this.send({ t: 'meldung', text: 'Im Fenster lassen sich nur HTTPS-Adressen öffnen.' });
          await page.goto(url, options).catch(() => this.send({ t: 'meldung', text: 'Die Adresse ließ sich nicht öffnen.' }));
        }
        return;
      }
      case 'dialog': {
        if (!(await this.mayControl(true))) return this.denied();
        this.answerDialog(msg.annehmen === true, str(msg.text, 2000));
        return;
      }
      default:
    }
  }
}

export function registerLiveView(web: Web): void {
  web.app.get('/live/:sessionId', { websocket: true, config: { funktion: 'uebergabe.liveansicht', rolle: 'operator' } }, (socket, req) => {
    const sessionId = (req.params as { sessionId: string }).sessionId;
    const user = req.session?.user;
    // Nur Seiten dieser Instanz dürfen die Ansicht öffnen (Schutz gegen fremde Seiten im Browser des Nutzers).
    if (!user || !UUID.test(sessionId) || !sameOrigin(web, req)) {
      socket.close(1008, 'nicht erlaubt');
      return;
    }
    const view = new LiveConnection(web, socket, sessionId, user.id, (touch) => web.sessionAlive(req, touch));
    // Nachrichten, die vor dem Aufbau der Ansicht eintreffen, laufen ins Leere: Ohne Bild gibt es nichts zu bedienen.
    socket.on('message', (data: Buffer, isBinary: boolean) => {
      if (!isBinary) view.receive(data);
    });
    socket.on('close', () => view.close());
    socket.on('error', () => view.close());
    void view.run(user.is_test_account).catch((err: unknown) => {
      web.log.warn({ session: sessionId, err: errorMessage(err) }, 'Live-Ansicht konnte nicht aufgebaut werden');
      view.end('Die Live-Ansicht konnte nicht aufgebaut werden.');
    });
  });
}
