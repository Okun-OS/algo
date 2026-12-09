import { maybeOne } from '../db.js';
import { type Worker } from '../jobs.js';
import { digest } from '../util/canonical.js';
import { errorMessage } from '../util/log.js';
import { globalRedactor } from '../util/redact.js';
import { ControlLockedError } from './browser.js';
import { PaymentBoundaryError, describeOffer } from './guard.js';
import { type Approval, ENV_LABEL, type Handover, type Order, type Step, addEvent, cancelOrder, enqueueAdvance, getOrder, getSteps } from './orders.js';
import { ACTION_LABEL, type Env, decide, neverByAgent } from './policy.js';
import { type Product, actionAllowed, getProduct, isSimulated } from './products.js';
import { ProviderError } from './providers/types.js';
import { handlers } from './steps.js';
import { type ApprovalRequest, type HandoverRequest, type LeadDeps, type SimulatedDeps, type StepContext, type StepOutcome, blocked, wait } from './types.js';

const ACTOR = 'leitagent';

/** Benanntes Hindernis, das einen Schritt anhält, bis es behoben ist. */
export class Obstacle extends Error {}

/**
 * Ablaufsteuerung des Leitagenten. Der Stand jedes Auftrags liegt vollständig in der Datenbank
 * (Schritte, Zwischenstände, Freigaben, Übergaben); ein Neustart setzt am gespeicherten Schritt fort.
 * Solange eine Freigabe aussteht oder der Nutzer die Browser-Sitzung steuert, führt der Agent für
 * diesen Auftrag nichts aus.
 */
export class LeadAgent {
  constructor(
    private readonly deps: LeadDeps,
    private readonly simulated?: SimulatedDeps,
  ) {}

  /** Bausteine für ein Produkt: Simulationsprodukte arbeiten ausschließlich mit nachgebildeten Anbietern. */
  private async depsFor(product: Product): Promise<LeadDeps> {
    if (!isSimulated(product)) return this.deps;
    if (!this.simulated) throw new Obstacle(`${product.name} ist ein Simulationsprodukt; die Simulation ist in dieser Instanz nicht aktiviert (OKUN_SIMULATION=1, nie in der Produktion).`);
    return { ...this.deps, ...(await this.simulated(product)) };
  }

  registerJobs(worker: Worker): void {
    worker.register('lead.advance', async (payload) => {
      await this.advance(String(payload.orderId));
    });
  }

  async advance(orderId: string): Promise<void> {
    const { db } = this.deps;
    for (let i = 0; i < 60; i += 1) {
      const order = await getOrder(db, orderId);
      if (!order || order.status === 'draft' || order.status === 'done') return;
      if (order.status === 'cancelled') {
        // Mit dem Abbruch enden auch die Browser-Sitzungen des Auftrags samt ihrer Anmeldungen.
        await this.deps.browser.closeForOrder(order.id).catch(() => undefined);
        return;
      }
      const steps = await getSteps(db, orderId);
      const step = steps.find((s) => s.status !== 'done' && s.status !== 'skipped');
      if (!step) return this.finish(order);
      if (step.status === 'cancelled') return;
      if (step.status === 'blocked') return this.setOrder(order, 'blocked', step.error);

      let approved: Approval | null = null;
      let returned: Handover | null = null;
      if (step.status === 'waiting_approval') {
        const ap = await maybeOne<Approval>(db, 'select * from approval where step_id = $1 order by requested_at desc limit 1', [step.id]);
        if (ap?.status === 'pending') return this.setOrder(order, 'waiting_approval', null);
        if (ap?.status === 'rejected') return this.block(order, step, `Freigabe abgelehnt${ap.decided_by ? ` durch ${ap.decided_by}` : ''}: ${ap.change}`);
        if (ap?.status === 'approved') approved = ap;
      }
      if (step.status === 'waiting_user') {
        const ho = await maybeOne<Handover>(db, 'select * from handover where step_id = $1 order by opened_at desc limit 1', [step.id]);
        if (ho?.status === 'cancelled') return cancelOrder(db, order.id, ho.returned_by ?? 'nutzer', `Übergabe abgebrochen: ${ho.action}`);
        if (ho && (ho.status === 'open' || ho.status === 'user_controlling')) {
          if (!ho.browser_session_id || (await this.deps.browser.isAlive(ho.browser_session_id))) return this.setOrder(order, 'waiting_user', null);
          // Verlorene Sitzung: neuer Übergabepunkt für denselben, noch offenen Schritt.
          await db.query(`update handover set status = 'superseded' where id = $1`, [ho.id]);
          await this.deps.browser.markLost(ho.browser_session_id);
          await addEvent(db, order.id, step.id, ACTOR, 'sitzung_verloren', 'Die Browser-Sitzung ist nicht mehr erreichbar. Für den offenen Schritt wird ein neuer Übergabepunkt angelegt.');
        } else if (ho?.status === 'returned') returned = ho;
      }

      const outcome = await this.runStep(order, step, approved, returned);
      if (!(await this.apply(order, step, outcome))) return;
    }
    await enqueueAdvance(db, orderId, 1);
  }

  /**
   * Abgleich nach einem Neustart und regelmäßig im Betrieb: Aufträge in Arbeit ohne eingereihten Lauf werden
   * wieder aufgenommen, ein endgültig gescheiterter Lauf wird als Hindernis sichtbar, verlorene Sitzungen
   * offener Übergaben führen zu einem neuen Übergabepunkt, Sitzungen beendeter Aufträge werden geschlossen.
   */
  async reconcile(): Promise<{ aufgenommen: number; hindernisse: number; sitzungen: number }> {
    const { db, browser } = this.deps;
    const out = { aufgenommen: 0, hindernisse: 0, sitzungen: 0 };
    const stalled = await db.query<{ id: string; no: number; dead_error: string | null }>(
      `select o.id, o.no,
              (select j.last_error from job j where j.dedupe_key = 'lead:' || o.id::text and j.status = 'dead' and j.finished_at >= o.updated_at order by j.id desc limit 1) as dead_error
       from orders o
       where o.status in ('released', 'running')
         and not exists (select 1 from job j where j.dedupe_key = 'lead:' || o.id::text and j.status in ('queued', 'running'))`,
    );
    for (const row of stalled.rows) {
      if (row.dead_error) {
        const text = globalRedactor.redact(`Die Ausführung ist wiederholt an einem technischen Fehler gescheitert: ${row.dead_error}`).slice(0, 2000);
        await db.query(`update orders set status = 'blocked', obstacle = $2, updated_at = now() where id = $1 and status in ('released', 'running')`, [row.id, text]);
        await addEvent(db, row.id, null, ACTOR, 'hindernis', text);
        out.hindernisse += 1;
      } else {
        await enqueueAdvance(db, row.id);
        out.aufgenommen += 1;
      }
    }
    const waiting = await db.query<{ order_id: string; browser_session_id: string }>(
      `select order_id, browser_session_id from handover where status in ('open', 'user_controlling') and browser_session_id is not null`,
    );
    for (const row of waiting.rows) {
      if (await browser.isAlive(row.browser_session_id)) continue;
      await enqueueAdvance(db, row.order_id);
      out.aufgenommen += 1;
    }
    const orphaned = await db.query<{ id: string }>(
      `select s.id from browser_session s join orders o on o.id = s.order_id where s.status in ('starting', 'live') and o.status in ('done', 'cancelled')`,
    );
    for (const row of orphaned.rows) {
      await browser.close(row.id).catch(() => undefined);
      out.sitzungen += 1;
    }
    return out;
  }

  private async runStep(order: Order, step: Step, approved: Approval | null, returned: Handover | null): Promise<StepOutcome> {
    const { db } = this.deps;
    const product = (await getProduct(db, order.product_id))!;
    const env: Env = step.params.env ?? order.target_env;
    await db.query(`update order_step set status = 'running', attempts = attempts + 1, started_at = coalesce(started_at, now()), error = null where id = $1`, [step.id]);
    if (order.status !== 'running') await this.setOrder(order, 'running', null);
    const state = { ...step.state };
    let deps: LeadDeps;
    try {
      deps = await this.depsFor(product);
    } catch (err) {
      return this.outcomeForError(err, product, step, this.deps);
    }
    const ctx: StepContext = {
      deps,
      order,
      step,
      product,
      env,
      envRow: product.envs[env],
      approved,
      returned,
      state,
      saveState: async () => {
        await db.query('update order_step set state = $2 where id = $1', [step.id, JSON.stringify(state)]);
      },
      event: (kind, message, data) => addEvent(db, order.id, step.id, ACTOR, kind, message, data),
      hosting: () => deps.hosting(product),
      git: () => deps.git(product),
      ref: () => {
        const e = product.envs[env];
        if (!product.hosting_project_ref || !e?.hosting_env_ref || !e.service_ref) throw new Obstacle(`Für ${product.name} (${ENV_LABEL[env]}) fehlen die Verweise auf Projekt, Umgebung oder Dienst beim Hosting-Anbieter.`);
        return { projectId: product.hosting_project_ref, environmentId: e.hosting_env_ref, serviceId: e.service_ref };
      },
      gate: (request) => this.gate(product, env, step, state, approved, request),
    };
    try {
      const outcome = await handlers[step.kind](ctx);
      await ctx.saveState();
      return outcome;
    } catch (err) {
      await ctx.saveState().catch(() => undefined);
      return this.outcomeForError(err, product, step, deps);
    }
  }

  /** Prüft, ob eine Aktion ohne Weiteres, erst nach Freigabe oder gar nicht durch den Agenten erfolgen darf. */
  private async gate(product: Product, env: Env, step: Step, state: Record<string, unknown>, approved: Approval | null, request: ApprovalRequest): Promise<StepOutcome | null> {
    if (!actionAllowed(product, request.action)) return blocked(`„${ACTION_LABEL[request.action]}“ gehört nicht zu den erlaubten Aktionen von ${product.name}.`);
    if (neverByAgent(request.action)) throw new Error(`„${ACTION_LABEL[request.action]}“ führt der Agent nie selbst aus.`);
    if (decide(request.action, { env, live: request.live }).mode === 'auto') return null;
    const hash = digest({ schritt: step.id, aktion: request.action, inhalt: request.payload });
    const granted = (state.freigaben as string[] | undefined) ?? [];
    if (granted.includes(hash)) return null;
    if (approved && approved.payload_hash === hash) {
      // Die Freigabe gilt genau für diesen Inhalt und wird mit der Ausführung verbraucht.
      await this.deps.db.query(`update approval set status = 'consumed' where id = $1`, [approved.id]);
      state.freigaben = [...granted, hash];
      await this.deps.db.query('update order_step set state = $2 where id = $1', [step.id, JSON.stringify(state)]);
      return null;
    }
    return { type: 'approval', request };
  }

  private async outcomeForError(err: unknown, product: Product, step: Step, deps: LeadDeps): Promise<StepOutcome> {
    const { limits, flows } = deps;
    if (err instanceof Obstacle) return blocked(err.message);
    if (err instanceof PaymentBoundaryError) {
      return { type: 'handover', request: { reason: 'payment', provider: new URL(err.finding.url).host, action: `Kostenpflichtige Aktion „${err.finding.action}“ selbst abschließen oder abbrechen`, url: err.finding.url, offer: err.finding.offer } };
    }
    if (err instanceof ControlLockedError) return wait(30, 'Der Nutzer steuert die Browser-Sitzung.');
    if (err instanceof ProviderError) {
      if (err.kind === 'rate_limit' || err.kind === 'unavailable') {
        return wait(Math.min(err.retryAfterSeconds ?? 60, 900), err.message, 60, `${err.provider} ist seit über einer Stunde nicht erreichbar oder begrenzt die Anfragen.`);
      }
      if (err.kind === 'plan_limit' || err.kind === 'two_factor') {
        let url: string | undefined;
        if (err.provider === 'Resend') url = flows.resend.billingUrl;
        else {
          try {
            url = (await deps.hosting(product)).dashboardUrl(err.kind === 'plan_limit' ? 'plans' : 'login', product.hosting_project_ref ?? undefined);
          } catch {
            url = undefined;
          }
        }
        return err.kind === 'plan_limit'
          ? { type: 'handover', request: { reason: 'payment', provider: err.provider, action: `Kostenpflichtigen Tarif buchen oder abbrechen – der Anbieter meldet: ${err.message}`, url, detail: { pruefung: 'Tarifstatus und erneuter Abgleich über die Schnittstelle des Anbieters' } } }
          : { type: 'handover', request: { reason: 'two_factor', provider: err.provider, action: 'Zwei-Faktor-Bestätigung beim Anbieter durchführen', url } };
      }
      if (err.kind === 'auth') return blocked(`${err.message} Benötigt wird ein gültiger Zugang in der geschützten Ablage (übergreifend).`);
      return blocked(err.message);
    }
    const message = globalRedactor.redact(errorMessage(err)).slice(0, 500);
    this.deps.log.warn({ step: step.id, kind: step.kind, err: message }, 'Auftragsschritt fehlgeschlagen');
    if (step.attempts + 1 < limits.maxStepAttempts) return wait(Math.max(limits.pollSeconds, 1) * 2 ** step.attempts, `Unerwarteter Fehler, der Schritt wird wiederholt: ${message}`);
    return blocked(`Der Schritt „${step.title}“ ist ${limits.maxStepAttempts}-mal fehlgeschlagen: ${message}`);
  }

  /** Verarbeitet das Ergebnis eines Schritts. true: Der nächste Schritt kann sofort folgen. */
  private async apply(order: Order, step: Step, outcome: StepOutcome): Promise<boolean> {
    const { db } = this.deps;
    switch (outcome.type) {
      case 'done': {
        await db.query(`update order_step set status = 'done', result = $2, finished_at = now(), error = null where id = $1`, [step.id, JSON.stringify({ ...outcome.result, zusammenfassung_schritt: outcome.summary })]);
        await addEvent(db, order.id, step.id, ACTOR, 'schritt_erledigt', outcome.summary);
        return true;
      }
      case 'wait': {
        const fresh = await maybeOne<{ state: Record<string, unknown> }>(db, 'select state from order_step where id = $1', [step.id]);
        const state = fresh?.state ?? {};
        // Die Frist läuft je Wartegrund und nur über eine zusammenhängende Wartezeit: Liegt die letzte Meldung
        // desselben Grundes länger zurück (anderer Zwischenstand, Stillstand des Agenten), beginnt sie neu.
        const now = Date.now();
        const key = outcome.obstacle ?? '';
        const waits = { ...(state._warten as Record<string, { seit: number; zuletzt: number }> | undefined) };
        const previous = waits[key];
        const since = previous && now - previous.zuletzt <= (outcome.seconds * 2 + 300) * 1000 ? previous.seit : now;
        if (outcome.giveUpAfterMinutes && now - since > outcome.giveUpAfterMinutes * 60_000) {
          return this.apply(order, step, blocked(outcome.obstacle ?? outcome.summary));
        }
        waits[key] = { seit: since, zuletzt: now };
        if (state._wartet_auf !== outcome.summary) await addEvent(db, order.id, step.id, ACTOR, 'wartet', outcome.summary);
        await db.query('update order_step set state = $2 where id = $1', [step.id, JSON.stringify({ ...state, _warten: waits, _wartet_auf: outcome.summary })]);
        await enqueueAdvance(db, order.id, outcome.seconds);
        return false;
      }
      case 'approval': {
        const product = (await getProduct(db, order.product_id))!;
        const env: Env = step.params.env ?? order.target_env;
        const r = outcome.request;
        const hash = digest({ schritt: step.id, aktion: r.action, inhalt: r.payload });
        await db.query(`update approval set status = 'void' where step_id = $1 and status in ('pending', 'approved')`, [step.id]);
        await db.query(
          `insert into approval (order_id, step_id, action_class, project, change, rollback, payload_hash) values ($1, $2, $3, $4, $5, $6, $7)`,
          [order.id, step.id, r.action, `${product.name} (${ENV_LABEL[env]})`, r.change, r.rollback, hash],
        );
        await db.query(`update order_step set status = 'waiting_approval' where id = $1`, [step.id]);
        await this.setOrder(order, 'waiting_approval', null);
        await addEvent(db, order.id, step.id, ACTOR, 'freigabe_angefragt', `Freigabe nötig (${ACTION_LABEL[r.action]}): ${r.change} · Rückweg: ${r.rollback}`);
        return false;
      }
      case 'handover':
        return this.openHandover(order, step, outcome.request);
      case 'blocked':
        await this.block(order, step, outcome.obstacle);
        return false;
      case 'rewind':
        return this.rewind(order, step, outcome.reason, outcome.context);
    }
  }

  /** Pausiert vor der Aktion und legt den Übergabepunkt an; mit Adresse wird der Tab des Auftrags dorthin geführt. */
  private async openHandover(order: Order, step: Step, request: HandoverRequest): Promise<boolean> {
    const { db, browser } = this.deps;
    const product = (await getProduct(db, order.product_id))!;
    const env: Env = step.params.env ?? order.target_env;
    let sessionId: string | null = null;
    let offer = request.offer ?? null;
    let reason = request.reason;
    if (request.url) {
      sessionId = await browser.ensure(order.id, request.provider);
      try {
        const agent = await browser.agent(sessionId);
        if (agent.url() !== request.url) await agent.goto(request.url);
        const state = await agent.state(request.offerHint);
        offer ??= state.offer;
        // Verlangt die Seite zunächst eine Anmeldung, nennt die Meldung das; der eigentliche Schritt bleibt derselbe.
        if (state.needs && reason === 'user_action') reason = state.needs;
      } catch (err) {
        this.deps.log.warn({ order: order.no, err: errorMessage(err) }, 'Die Seite für die Übergabe ließ sich nicht vorbereiten');
      }
    }
    const detail = { ...request.detail, projekt: product.name, umgebung: ENV_LABEL[env], ...(request.url ? { adresse: request.url } : {}) };
    await db.query(
      `insert into handover (order_id, step_id, browser_session_id, reason, provider, action, price_amount, price_currency, billing_interval, detail)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       on conflict (step_id) where status in ('open', 'user_controlling') do nothing`,
      [order.id, step.id, sessionId, reason, request.provider, request.action, offer?.amount ?? null, offer?.currency ?? null, offer?.interval ?? null, JSON.stringify(detail)],
    );
    await db.query(`update order_step set status = 'waiting_user' where id = $1`, [step.id]);
    await this.setOrder(order, 'waiting_user', null);
    const price = reason === 'payment' ? ` · ${describeOffer(offer)}` : '';
    await addEvent(db, order.id, step.id, ACTOR, 'uebergabe', `Pausiert vor der Aktion – ${product.name} (${ENV_LABEL[env]}), ${request.provider}: ${request.action}${price}`);
    return false;
  }

  /** Nachbesserung: Die Umsetzung und alle folgenden Schritte laufen mit dem Befund erneut. */
  private async rewind(order: Order, step: Step, reason: string, context: string): Promise<boolean> {
    const { db, limits } = this.deps;
    if (order.fix_attempts >= limits.maxFixAttempts) {
      await this.block(order, step, `${reason} Nach ${limits.maxFixAttempts} Nachbesserungsrunden besteht der Fehler weiter.`);
      return false;
    }
    const steps = await getSteps(db, order.id);
    const first = steps.find((s) => s.kind === 'entwicklung');
    if (!first) {
      await this.block(order, step, reason);
      return false;
    }
    await db.tx(async (q) => {
      await q.query('update orders set fix_attempts = fix_attempts + 1, updated_at = now() where id = $1', [order.id]);
      // Einrichtungsschritte bleiben erledigt; sie gleichen ohnehin nur ab. Neu laufen Umsetzung, Prüfungen, Deployment, Abnahme und Nachprüfung.
      await q.query(
        `update order_step set status = 'pending', attempts = 0, state = case when id = $3 then $4::jsonb else '{}'::jsonb end, result = null, error = null, started_at = null, finished_at = null
         where order_id = $1 and seq <= $2 and kind in ('entwicklung', 'pruefungen', 'bereitstellung', 'abnahme', 'nachpruefung')`,
        [order.id, step.seq, first.id, JSON.stringify({ fix: { reason, context: context.slice(0, 8000) } })],
      );
      await q.query(`update approval set status = 'void' where order_id = $1 and status in ('pending', 'approved')`, [order.id]);
      await addEvent(q, order.id, step.id, ACTOR, 'nachbesserung', `Nachbesserung ${order.fix_attempts + 1} von ${limits.maxFixAttempts}: ${reason}`);
    });
    return true;
  }

  private async block(order: Order, step: Step, obstacle: string): Promise<void> {
    const text = globalRedactor.redact(obstacle).slice(0, 2000);
    await this.deps.db.query(`update order_step set status = 'blocked', error = $2 where id = $1`, [step.id, text]);
    await this.setOrder(order, 'blocked', text);
    await addEvent(this.deps.db, order.id, step.id, ACTOR, 'hindernis', `Offener Schritt „${step.title}“: ${text}`);
  }

  private async setOrder(order: Order, status: Order['status'], obstacle: string | null): Promise<void> {
    await this.deps.db.query(`update orders set status = $2, obstacle = $3, updated_at = now() where id = $1 and status not in ('done', 'cancelled')`, [order.id, status, obstacle]);
  }

  private async finish(order: Order): Promise<void> {
    const { db } = this.deps;
    await db.query(`update orders set status = 'done', obstacle = null, finished_at = now(), updated_at = now() where id = $1 and status not in ('done', 'cancelled')`, [order.id]);
    await addEvent(db, order.id, null, ACTOR, 'abgeschlossen', 'Auftrag abgeschlossen: Ergebnis geprüft.');
    await this.deps.browser.closeForOrder(order.id).catch(() => undefined);
    await this.deps.onFinished?.((await getOrder(db, order.id))!).catch((err: unknown) => this.deps.log.warn({ err: errorMessage(err) }, 'Folgeschritt nach Auftragsabschluss fehlgeschlagen'));
  }
}
