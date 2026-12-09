import { type CliContext } from '../cli.js';
import { Worker } from '../jobs.js';
import { createLead } from '../lead/runtime.js';
import { Vault } from '../lead/vault.js';
import { QA_ENVS, type QaEnv, SELF_TARGET, type Scope, coverage, listTargets, loadCatalog } from '../qa/catalog.js';
import { type QaDeps, describeRun, dirOf, envLabel, executeRun, listFindings, listRuns, registerQa, requestRun, runResults, storeAccount } from '../qa/service.js';
import { createRadar } from '../radar/runtime.js';
import { bounded, runUntilSignal } from '../service.js';
import { SecretValue } from '../util/redact.js';
import { createWeb } from '../web/app.js';
import { readSecret } from './lead.js';

type Command = (ctx: CliContext) => Promise<number | void>;

const str = (v: string | boolean | undefined): string | undefined => (typeof v === 'string' ? v : undefined);

function qaEnv(value: string | undefined, fallback: QaEnv): QaEnv {
  const map: Record<string, QaEnv> = { lokal: 'local', abnahme: 'acceptance', produktion: 'production' };
  const env = value ? (map[value] ?? value) : fallback;
  if (!QA_ENVS.includes(env as QaEnv)) throw new Error(`Umgebung: ${QA_ENVS.join(', ')}`);
  return env as QaEnv;
}

async function deps({ cfg, db, log }: Pick<CliContext, 'cfg' | 'db' | 'log'>): Promise<QaDeps> {
  return { cfg, db, log, vault: await Vault.fromConfig(cfg, db) };
}

const STATUS: Record<string, string> = { pass: 'bestanden', fail: 'FEHLER', error: 'nicht ausführbar', skipped: 'nicht geprüft' };

export const commands: Record<string, Command> = {
  'qa lauf': async (ctx) => {
    const { flags, out } = ctx;
    const target = str(flags.ziel);
    if (!target) throw new Error('Aufruf: okun qa lauf --ziel <produkt> [--umgebung acceptance|production|local] [--umfang rauchtest|vollstaendig] [--faelle a,b] [--adresse <url>]');
    const d = await deps(ctx);
    const cases = str(flags.faelle)?.split(',').map((s) => s.trim()).filter(Boolean) ?? null;
    const scope: Scope = cases ? 'auswahl' : str(flags.umfang) === 'rauchtest' ? 'rauchtest' : 'vollstaendig';
    const env = qaEnv(str(flags.umgebung), 'local');
    const id = await requestRun(d, { target, env, scope, cases, trigger: 'manual', baseUrl: str(flags.adresse), requestedBy: 'kommandozeile' });
    const run = await executeRun(d, id);
    if (!run) throw new Error('Der Lauf wurde nicht ausgeführt.');
    // Der Lauf ist in diesem Prozess erledigt; die eingereihte Aufgabe dazu entfällt.
    await ctx.db.query(`update job set status = 'done', finished_at = now() where kind = 'qa.run' and dedupe_key = $1 and status = 'queued'`, [`qa:${id}`]);
    const results = await runResults(ctx.db, id);
    if (flags.json) {
      out(JSON.stringify({ lauf: run.id, ziel: run.target, umgebung: run.env, version: run.version, status: run.status, zusammenfassung: run.summary, fehler: run.error, ergebnisse: results.map((r) => ({ fall: r.case_id, ansicht: r.viewport, status: r.status, versuche: r.attempts, meldung: r.message })) }, null, 2));
    } else {
      out(`Prüflauf ${run.id} · ${run.target} (${envLabel(run.env)}, ${run.base_url}) · Version ${run.version ?? 'unbekannt'}`);
      for (const r of results) {
        const flag = r.unstable ? ' (erst in der Wiederholung)' : '';
        out(`  ${(STATUS[r.status] ?? r.status).padEnd(17)} ${r.case_id}${r.viewport !== '-' ? ` [${r.viewport}]` : ''}${flag}${r.status === 'pass' && !r.unstable ? '' : ` – ${r.message ?? ''}`}`);
        if (r.status === 'fail') for (const f of (r.detail.fehler ?? []).slice(1, 6)) out(`${' '.repeat(20)}${f.message}`);
      }
      out(`Ergebnis: ${describeRun(run)}`);
      for (const b of run.summary.befunde ?? []) out(`  Befund${b.neu ? ' (neu)' : ''}: ${b.titel}${b.auftrag ? ` → Auftrag ${b.auftrag}` : ''}`);
      if (run.summary.referenzen_offen) out(`  ${run.summary.referenzen_offen} Ansicht(en) ohne freigegebene Referenz – Freigabe in der Oberfläche unter Prüfung › Referenzansichten.`);
    }
    return run.status === 'passed' ? 0 : run.status === 'failed' ? 1 : 2;
  },

  'qa abdeckung': async (ctx) => {
    const { cfg, db, log, flags, out } = ctx;
    const dir = dirOf({ cfg });
    const targets = str(flags.ziel) ? [str(flags.ziel)!] : await listTargets(dir);
    if (targets.length === 0) throw new Error(`Kein Prüfkatalog gefunden (${dir}).`);
    let gaps = 0;
    for (const target of targets) {
      const catalog = await loadCatalog(target, dir);
      if (!catalog) throw new Error(`Für das Ziel ${target} ist kein Prüfkatalog hinterlegt (${dir}/${target}/).`);
      // Die Funktionen dieser Anwendung ergeben sich aus den Routen der Oberfläche.
      let routes = null;
      if (target === SELF_TARGET) {
        const radar = await createRadar(cfg, db, log);
        const lead = await createLead(cfg, db, log);
        const web = await createWeb({ cfg, db, log, lead, ruleset: radar.ruleset });
        routes = web.routes;
        await web.app.close();
        await radar.close();
      }
      const report = coverage(catalog, routes);
      if (flags.json) {
        out(JSON.stringify({ ziel: target, funktionen: catalog.functions.length, faelle: catalog.cases.length, ...report }, null, 2));
      } else {
        out(`${catalog.settings.name} (${target}): ${catalog.functions.length} Funktionen, ${catalog.cases.length} Prüffälle`);
        const list = (title: string, items: string[]) => {
          if (items.length) out(`  ${title}:\n${items.map((i) => `    - ${i}`).join('\n')}`);
        };
        list('Routen ohne Funktionsschlüssel', report.routesWithoutFunction);
        list('Funktionsschlüssel, die im Funktionsverzeichnis fehlen', report.unknownFunctions);
        list('Funktionen ohne Prüffall', report.functionsWithoutCase);
        list('Im Verzeichnis, aber von keiner Route genutzt', report.unused);
        list('Nicht auf der Live-Version geprüft (nur in den genannten Umgebungen)', report.limited.map((l) => `${l.funktion}: ${l.umgebungen.map(envLabel).join(', ')}`));
        list('Nur teilweise geprüft', report.partial.map((l) => `${l.funktion}: ${l.einschraenkung}`));
        out(report.ok ? '  Abdeckung vollständig: Jede Funktion hat mindestens einen Prüffall.' : '  Abdeckung unvollständig.');
      }
      if (!report.ok) gaps += 1;
    }
    return gaps ? 1 : 0;
  },

  'qa konto': async (ctx) => {
    const { flags, out } = ctx;
    const target = str(flags.ziel);
    const role = str(flags.rolle);
    const email = str(flags.email);
    const env = qaEnv(str(flags.umgebung), 'acceptance');
    if (!target || !role || !email || env === 'local') {
      throw new Error('Aufruf: okun qa konto --ziel <produkt> --umgebung acceptance|production --rolle <rolle> --email <adresse>\nLokal stehen die Testkonten in der Umgebung des Prozesses (OKUN_QA_<ROLLE>_EMAIL und OKUN_QA_<ROLLE>_KENNWORT).');
    }
    const password = (await readSecret(`Kennwort des Testkontos ${email} (Eingabe wird nicht angezeigt): `)).trim();
    await storeAccount(await deps(ctx), target, env, role, email, new SecretValue(password));
    out(`Testkonto der Rolle ${role} für ${target} (${envLabel(env)}) in die geschützte Ablage übernommen.`);
  },

  'qa status': async ({ db, flags, out }) => {
    const target = str(flags.ziel);
    const runs = await listRuns(db, 15, target);
    const findings = await listFindings(db, { status: 'open', target });
    if (flags.json) return out(JSON.stringify({ laeufe: runs.map((r) => ({ lauf: r.id, ziel: r.target, umgebung: r.env, ausloeser: r.trigger, umfang: r.scope, status: r.status, version: r.version, ergebnis: describeRun(r) })), befunde: findings.map((f) => ({ id: f.id, titel: f.title, fall: f.case_id, auftrag: f.order_no, vorkommen: f.occurrences })) }, null, 2));
    out('Letzte Läufe');
    if (runs.length === 0) out('  Noch kein Lauf.');
    for (const r of runs) out(`  ${r.requested_at.toISOString().slice(0, 16).replace('T', ' ')}  ${r.target} ${envLabel(r.env).padEnd(10)} ${r.scope.padEnd(12)} ${r.status.padEnd(8)} ${describeRun(r)}`);
    out('Offene Befunde');
    if (findings.length === 0) out('  Keine.');
    for (const f of findings) out(`  ${f.title} · ${f.occurrences}-mal · ${f.order_no ? `Auftrag ${f.order_no}` : 'ohne Auftrag'}`);
  },

  'qa dienst': async (ctx) => {
    const { db, log } = ctx;
    // Eigene Testinstanz: Dieser Prozess führt ausschließlich Prüfläufe aus; Aufträge übernimmt der Leitagent.
    const worker = new Worker(db, log, { concurrency: 2 });
    const qa = registerQa(worker, await deps(ctx));
    worker.start();
    log.info({ worker: worker.id }, 'Prüfinstanz gestartet');
    await runUntilSignal(
      {
        async stop() {
          qa.stop();
          // Laufende Prüfläufe erhalten kurz Zeit; was nicht fertig wird, nimmt der nächste Start wieder auf.
          await bounded(log, 'Prüfläufe', 8000, () => worker.stop());
        },
      },
      db,
      log,
    );
  },
};
