import { type Config } from './config.js';
import { type Db } from './db.js';
import { Worker, enqueue } from './jobs.js';
import { type Lead, createLead } from './lead/runtime.js';
import { type LeadDeps } from './lead/types.js';
import { type Radar, createRadar, registerRadarJobs } from './radar/runtime.js';
import { upsertUser } from './users.js';
import { type Log, errorMessage } from './util/log.js';
import { createWeb } from './web/app.js';
import { type Web } from './web/server.js';

export interface ServiceOptions {
  /** Oberfläche (HTTP) starten. */
  web: boolean;
  /** Hintergrundaufgaben ausführen: Radar und Leitagent. */
  worker: boolean;
  /** Abweichende Bausteine des Leitagenten (Tests, Simulation). */
  lead?: Partial<LeadDeps>;
  /** Wird mit dem Worker aufgerufen, um weitere Aufgabenarten anzumelden (z. B. die Prüfinstanz). */
  extend?: (worker: Worker, parts: { lead: Lead; radar: Radar }) => void | Stoppable | Promise<void | Stoppable>;
  tickSeconds?: number;
  /** Abfrageabstand der Warteschlange in Millisekunden (Tests). */
  pollMs?: number;
}

export interface Stoppable {
  stop(): void | Promise<void>;
}

export interface Service {
  web: Web | null;
  worker: Worker | null;
  lead: Lead;
  radar: Radar;
  /** Adresse, unter der die Oberfläche lauscht. */
  address: string | null;
  stop(): Promise<void>;
}

const KEEP_DONE_JOBS_DAYS = 14;

/** Fristen beim Beenden in Millisekunden. Kein Schritt hält einen Neustart länger auf. */
const STOP_MS = { requests: 3000, connections: 2000, jobs: 8000, step: 5000 };

/** Wartet auf den Vorgang, höchstens aber die genannte Zeit. Die Frist hinterlässt keinen laufenden Zeitgeber. */
async function within(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      work,
      new Promise((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Führt einen Schritt des Beendens mit Frist aus. Wird er nicht rechtzeitig fertig oder schlägt er fehl,
 * steht das im Protokoll, und die folgenden Schritte laufen trotzdem.
 */
export async function bounded(log: Log, step: string, ms: number, work: () => unknown): Promise<void> {
  const outcome = { state: 'offen' as 'offen' | 'fertig' | 'fehler', failure: undefined as unknown };
  const run = Promise.resolve()
    .then(work)
    .then(
      () => {
        outcome.state = 'fertig';
      },
      (err: unknown) => {
        outcome.state = 'fehler';
        outcome.failure = err;
      },
    );
  await within(run, ms);
  if (outcome.state === 'offen') log.warn({ schritt: step, sekunden: ms / 1000 }, 'Beenden: Ein Schritt wurde nicht rechtzeitig fertig; es geht mit dem nächsten weiter.');
  else if (outcome.state === 'fehler') log.warn({ schritt: step, err: errorMessage(outcome.failure) }, 'Beenden: Ein Schritt ist fehlgeschlagen; es geht mit dem nächsten weiter.');
}

/**
 * Schließt die Oberfläche. Laufende Anfragen erhalten kurz Zeit. Was danach noch verbunden ist, wird getrennt:
 * Der Server wartet sonst unbegrenzt auf Verbindungen, über die nie eine Anfrage kam (Browser öffnen solche
 * auf Vorrat), und bis zu einer halben Minute auf Live-Ansichten, deren Browser den Abschluss nicht bestätigt.
 */
async function closeWeb(web: Web, log: Log): Promise<void> {
  const outcome = { open: true };
  const closing = web.app
    .close()
    .catch(() => undefined)
    .then(() => {
      outcome.open = false;
    });
  await within(closing, STOP_MS.requests);
  if (!outcome.open) return;
  const views = web.app.websocketServer.clients.size;
  for (const client of web.app.websocketServer.clients) client.terminate();
  web.app.server.closeAllConnections();
  await within(closing, STOP_MS.connections);
  if (outcome.open) log.warn({ schritt: 'Oberfläche', sekunden: (STOP_MS.requests + STOP_MS.connections) / 1000 }, 'Beenden: Ein Schritt wurde nicht rechtzeitig fertig; es geht mit dem nächsten weiter.');
  else log.info({ liveAnsichten: views }, 'Beenden: Noch offene Verbindungen zur Oberfläche wurden getrennt.');
}

/**
 * Legt beim ersten Start das erste Verwaltungskonto an, wenn noch kein Konto besteht und die
 * Angaben in der Umgebung hinterlegt sind. Später ändern sich Konten nur noch über die Oberfläche.
 */
export async function ensureFirstAdmin(cfg: Config, db: Db, log: Log): Promise<void> {
  if (!cfg.OKUN_ADMIN_EMAIL || !cfg.OKUN_ADMIN_PASSWORD) return;
  const existing = await db.query('select 1 from app_user limit 1');
  if (existing.rowCount) return;
  const user = await upsertUser(db, { email: cfg.OKUN_ADMIN_EMAIL, role: 'admin', password: cfg.OKUN_ADMIN_PASSWORD });
  log.info({ konto: user.email }, 'Erstes Verwaltungskonto angelegt. Kennwort nach der ersten Anmeldung ändern und OKUN_ADMIN_PASSWORD aus der Umgebung entfernen.');
}

export async function startService(cfg: Config, db: Db, log: Log, opts: ServiceOptions): Promise<Service> {
  const radar = await createRadar(cfg, db, log);
  const lead = await createLead(cfg, db, log, opts.lead);
  let worker: Worker | null = null;
  let web: Web | null = null;
  let address: string | null = null;
  let timer: NodeJS.Timeout | null = null;
  let extension: Stoppable | null = null;

  if (opts.worker) {
    worker = new Worker(db, log, opts.pollMs ? { pollMs: opts.pollMs } : {});
    registerRadarJobs(worker, radar);
    lead.agent.registerJobs(worker);
    extension = (await opts.extend?.(worker, { lead, radar })) ?? null;
    // Die Simulation läuft in dem Prozess, der die Aufträge ausführt.
    await lead.simulation?.start();

    // Regelmäßiger Takt: fällige Abrufe einreihen, Aufträge nach Unterbrechungen wieder aufnehmen, aufräumen.
    const tick = async () => {
      try {
        await enqueue(db, 'radar.tick', {}, { dedupeKey: 'radar.tick', maxAttempts: 1 });
        const r = await lead.agent.reconcile();
        if (r.aufgenommen || r.hindernisse || r.sitzungen) log.info(r, 'Abgleich des Leitagenten');
        await db.query(`delete from job where status = 'done' and finished_at < now() - make_interval(days => $1)`, [KEEP_DONE_JOBS_DAYS]);
        await db.query('delete from app_session where expires_at < now()');
      } catch (err) {
        log.error({ err: errorMessage(err) }, 'Takt der Hintergrundaufgaben fehlgeschlagen');
      }
    };
    await tick();
    timer = setInterval(() => void tick(), (opts.tickSeconds ?? 60) * 1000);
    worker.start();
    log.info({ worker: worker.id }, 'Hintergrundaufgaben gestartet');
  }

  if (opts.web) {
    await ensureFirstAdmin(cfg, db, log);
    web = await createWeb({ cfg, db, log, lead, ruleset: radar.ruleset, simulation: lead.simulation !== null });
    address = await web.app.listen({ port: cfg.PORT, host: cfg.HOST });
    log.info({ adresse: address, version: cfg.OKUN_VERSION, umgebung: cfg.OKUN_ENV }, 'Oberfläche gestartet');
  }

  return {
    web,
    worker,
    lead,
    radar,
    address,
    async stop() {
      if (timer) clearInterval(timer);
      await bounded(log, 'Erweiterungen', STOP_MS.step, () => extension?.stop());
      if (web) await closeWeb(web, log);
      // Laufende Aufgaben erhalten kurz Zeit; was nicht fertig wird, nimmt der nächste Start wieder auf.
      await bounded(log, 'Hintergrundaufgaben', STOP_MS.jobs, () => worker?.stop());
      // Die Browser der Aufträge laufen weiter; getrennt wird nur die Verbindung dieses Prozesses.
      await bounded(log, 'Browser-Verbindungen der Aufträge', STOP_MS.step, () => lead.browser.detachAll());
      await bounded(log, 'Simulation', STOP_MS.step, () => lead.simulation?.stop());
      await bounded(log, 'Radar', STOP_MS.step, () => radar.close());
    },
  };
}

/** Lässt einen Dienst laufen, bis der Prozess das Signal zum Beenden erhält. */
export async function runUntilSignal(service: Pick<Service, 'stop'>, db: Db, log: Log): Promise<void> {
  await new Promise<void>((resolve) => {
    const onSignal = (signal: string) => {
      log.info({ signal }, 'Beenden angefordert');
      resolve();
    };
    process.once('SIGTERM', () => onSignal('SIGTERM'));
    process.once('SIGINT', () => onSignal('SIGINT'));
  });
  await service.stop();
  await db.close().catch(() => undefined);
}
