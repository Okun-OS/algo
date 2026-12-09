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
      await extension?.stop();
      await web?.app.close().catch(() => undefined);
      // Laufende Aufgaben erhalten kurz Zeit; was nicht fertig wird, nimmt der nächste Start wieder auf.
      if (worker) await Promise.race([worker.stop(), new Promise((r) => setTimeout(r, 8000))]);
      // Die Browser der Aufträge laufen weiter; getrennt wird nur die Verbindung dieses Prozesses.
      await lead.browser.detachAll().catch(() => undefined);
      await lead.simulation?.stop().catch(() => undefined);
      await radar.close().catch(() => undefined);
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
