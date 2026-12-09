import { randomUUID } from 'node:crypto';
import { type Db, type Queryable, maybeOne } from './db.js';
import { type Log, errorMessage } from './util/log.js';

export interface JobRow {
  id: number;
  kind: string;
  payload: Record<string, unknown>;
  attempts: number;
  max_attempts: number;
}

export type JobHandler = (payload: Record<string, unknown>, job: JobRow) => Promise<void>;

export interface EnqueueOptions {
  /** Verhindert Doppelungen: Solange ein Job mit diesem Schlüssel offen ist, entsteht kein zweiter. */
  dedupeKey?: string;
  runAt?: Date;
  maxAttempts?: number;
}

export async function enqueue(
  q: Queryable,
  kind: string,
  payload: Record<string, unknown> = {},
  opts: EnqueueOptions = {},
): Promise<number | undefined> {
  // Trifft der Schlüssel auf einen offenen Job, geht der Weckruf nicht verloren: Ein wartender Job
  // wird vorgezogen, ein gerade laufender wird nach seinem Ende erneut eingereiht.
  const row = await maybeOne<{ id: number; inserted: boolean }>(
    q,
    `insert into job (kind, payload, dedupe_key, run_at, max_attempts)
     values ($1, $2, $3, coalesce($4, now()), $5)
     on conflict (dedupe_key) where status in ('queued', 'running') do update set
       run_at = case when job.status = 'queued' then least(job.run_at, excluded.run_at) else job.run_at end,
       again_at = case when job.status = 'running' then least(coalesce(job.again_at, excluded.run_at), excluded.run_at) else job.again_at end
     returning id, (xmax = 0) as inserted`,
    [kind, JSON.stringify(payload), opts.dedupeKey ?? null, opts.runAt ?? null, opts.maxAttempts ?? 5],
  );
  return row?.inserted ? row.id : undefined;
}

/** Fehler, bei dem ein erneuter Versuch sinnlos ist (z. B. ungültige Eingabe). */
export class PermanentJobError extends Error {}

const LOCK_SECONDS = 120;

/**
 * Dauerhafte Warteschlange auf PostgreSQL-Basis. Ein Job wird mit FOR UPDATE SKIP LOCKED
 * reserviert; die Reservierung läuft ab, wenn der Prozess abstürzt, und der Job wird erneut
 * ausgeführt. Handler müssen deshalb idempotent sein.
 */
export class Worker {
  private handlers = new Map<string, JobHandler>();
  private running = false;
  private active = 0;
  private timer: NodeJS.Timeout | undefined;
  readonly id = `worker-${randomUUID().slice(0, 8)}`;

  constructor(
    private db: Db,
    private log: Log,
    private opts: { concurrency?: number; pollMs?: number } = {},
  ) {}

  register(kind: string, handler: JobHandler): void {
    this.handlers.set(kind, handler);
  }

  start(): void {
    this.running = true;
    this.schedule(0);
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    while (this.active > 0) await new Promise((r) => setTimeout(r, 25));
  }

  private schedule(ms: number): void {
    if (!this.running) return;
    this.timer = setTimeout(() => void this.poll(), ms);
  }

  private async poll(): Promise<void> {
    const limit = this.opts.concurrency ?? 4;
    try {
      while (this.running && this.active < limit) {
        const job = await this.reserve();
        if (!job) break;
        this.active += 1;
        void this.execute(job).finally(() => {
          this.active -= 1;
        });
      }
    } catch (err) {
      this.log.error({ err: errorMessage(err) }, 'Warteschlange: Abruf fehlgeschlagen');
    }
    this.schedule(this.opts.pollMs ?? 1000);
  }

  /** Führt genau einen fälligen Job aus (für Tests und Einmalläufe). */
  async runOnce(): Promise<boolean> {
    const job = await this.reserve();
    if (!job) return false;
    await this.execute(job);
    return true;
  }

  /** Arbeitet die Warteschlange ab, bis kein fälliger Job mehr vorliegt. */
  async drain(max = 1000): Promise<number> {
    let n = 0;
    while (n < max && (await this.runOnce())) n += 1;
    return n;
  }

  private async reserve(): Promise<JobRow | undefined> {
    const kinds = [...this.handlers.keys()];
    if (kinds.length === 0) return undefined;
    return maybeOne<JobRow>(
      this.db,
      `update job set status = 'running', attempts = attempts + 1, locked_by = $1,
              locked_until = now() + make_interval(secs => $2)
       where id = (
         select id from job
         where kind = any($3)
           and ((status = 'queued' and run_at <= now())
             or (status = 'running' and locked_until < now()))
         order by run_at, id
         for update skip locked
         limit 1)
       returning id, kind, payload, attempts, max_attempts`,
      [this.id, LOCK_SECONDS, kinds],
    );
  }

  private async execute(job: JobRow): Promise<void> {
    const handler = this.handlers.get(job.kind);
    const heartbeat = setInterval(() => {
      void this.db
        .query(
          `update job set locked_until = now() + make_interval(secs => $2)
           where id = $1 and locked_by = $3`,
          [job.id, LOCK_SECONDS, this.id],
        )
        .catch(() => undefined);
    }, (LOCK_SECONDS * 1000) / 3);
    try {
      if (!handler) throw new PermanentJobError(`Kein Handler für ${job.kind}`);
      await handler(job.payload, job);
      // Kam während der Ausführung ein Weckruf mit demselben Schlüssel, läuft der Job erneut.
      await this.db.query(
        `update job set status = case when again_at is null then 'done' else 'queued' end,
                run_at = coalesce(again_at, run_at), attempts = case when again_at is null then attempts else 0 end,
                finished_at = case when again_at is null then now() else null end,
                again_at = null, locked_by = null, locked_until = null
         where id = $1`,
        [job.id],
      );
    } catch (err) {
      const message = errorMessage(err);
      const dead = err instanceof PermanentJobError || job.attempts >= job.max_attempts;
      const backoffSeconds = Math.min(3600, 15 * 2 ** (job.attempts - 1));
      await this.db.query(
        `update job set status = $2, last_error = $3, locked_by = null, locked_until = null,
                run_at = now() + make_interval(secs => $4),
                finished_at = case when $2 = 'dead' then now() else null end
         where id = $1`,
        [job.id, dead ? 'dead' : 'queued', message.slice(0, 2000), dead ? 0 : backoffSeconds],
      );
      this.log.warn({ job: job.id, kind: job.kind, attempts: job.attempts, dead, err: message }, 'Job fehlgeschlagen');
    } finally {
      clearInterval(heartbeat);
    }
  }
}
