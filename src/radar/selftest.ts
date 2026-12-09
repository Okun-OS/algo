import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { type AddressInfo } from 'node:net';
import pg from 'pg';
import { Db, maybeOne, migrate, one } from '../db.js';
import { type Log, createLogger, errorMessage } from '../util/log.js';
import { collectSource } from './collect.js';
import { type EvaluationResult } from './evaluate.js';
import { PageFetcher } from './fetcher.js';
import { evaluateAll, verifyEvaluation } from './pipeline.js';
import { type LoadedRuleset, loadLatestRuleset } from './rules.js';
import { ALL_SEGMENTS } from './state.js';

/* Selbsttest des Radars: Ein Testsignal läuft von der Erfassung bis zur Empfehlung – mit denselben
 * Bausteinen wie im Betrieb, aber in einem eigenen, vorübergehenden Bereich der Datenbank und gegen
 * lokale Testseiten. Die echten Marktdaten bleiben unberührt. */

export interface SelfTestStep {
  schritt: string;
  ok: boolean;
  detail: string;
}

export interface SelfTestResult {
  ok: boolean;
  schritte: SelfTestStep[];
  dauer_ms: number;
}

const FEATURE = 'ki-agenten';
const FILLER = `<p>${'Wir begleiten Unternehmen von der ersten Idee bis zum laufenden Betrieb und arbeiten dabei eng mit den Fachbereichen zusammen. '.repeat(4)}</p>`;
const page = (title: string, body: string) => `<!doctype html><html lang="de"><head><title>${title}</title></head><body><h1>${title}</h1>${body}${FILLER}</body></html>`;

export async function runRadarSelfTest(databaseUrl: string, log: Log = createLogger('silent'), given?: LoadedRuleset): Promise<SelfTestResult> {
  const started = Date.now();
  const steps: SelfTestStep[] = [];
  const schema = `selbsttest_${randomBytes(6).toString('hex')}`;
  const pages = new Map<string, string>([
    ['/alpha/leistungen', page('Leistungen Alpha', '<p>Wir entwickeln individuelle Software für den Mittelstand.</p>')],
    ['/beta/leistungen', page('Leistungen Beta', '<p>Wir beraten zu Daten und Prozessen.</p>')],
    ['/gamma/leistungen', page('Leistungen Gamma', '<p>Wir bauen KI-Agenten für wiederkehrende Abläufe im Vertrieb.</p>')],
  ]);
  const server = http.createServer((req, res) => {
    const body = pages.get((req.url ?? '/').split('?')[0] ?? '/');
    if (!body) res.writeHead(404, { 'content-type': 'text/plain' }).end('nicht gefunden');
    else res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(body);
  });
  let db: Db | null = null;
  let schemaCreated = false;

  const step = async (name: string, fn: () => Promise<string>): Promise<boolean> => {
    try {
      steps.push({ schritt: name, ok: true, detail: await fn() });
      return true;
    } catch (err) {
      steps.push({ schritt: name, ok: false, detail: errorMessage(err).slice(0, 500) });
      return false;
    }
  };

  try {
    const ruleset = given ?? (await loadLatestRuleset());
    const ready =
      (await step('Eigener Prüfbereich in der Datenbank', async () => {
        const admin = new pg.Client({ connectionString: databaseUrl });
        await admin.connect();
        try {
          await admin.query(`create schema ${schema}`);
          schemaCreated = true;
        } catch (err) {
          throw new Error(`Der Datenbanknutzer darf keinen eigenen Bereich anlegen (benötigt: Recht CREATE auf der Datenbank). ${errorMessage(err)}`);
        } finally {
          await admin.end();
        }
        const url = new URL(databaseUrl);
        url.searchParams.set('options', `-c search_path=${schema}`);
        db = new Db(url.toString(), 3);
        const applied = await migrate(db);
        return `Bereich ${schema} angelegt, ${applied.length} Migrationen eingespielt.`;
      })) &&
      (await step('Lokale Testseiten', async () => {
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject);
          server.listen(0, '127.0.0.1', resolve);
        });
        return `${pages.size} Seiten unter 127.0.0.1:${(server.address() as AddressInfo).port}.`;
      }));
    if (!ready || !db) return { ok: false, schritte: steps, dauer_ms: Date.now() - started };

    const testDb: Db = db;
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const radar = { db: testDb, log, ruleset, fetcher: new PageFetcher({ userAgent: 'okun-selbsttest/1.0', userAgentToken: 'okun-selbsttest', minDelayMs: 0, allowPrivateHosts: true }) };
    const sources = new Map<string, { providerId: string; sourceId: string }>();

    const chain =
      (await step('Erfassung', async () => {
        for (const path of pages.keys()) {
          const name = path.split('/')[1]!;
          const provider = await one<{ id: string }>(testDb, `insert into provider (name, domain, segments, status, discovered_via) values ($1, $2, $3, 'watched', 'selbsttest') returning id`, [name, `${name}.selbsttest.invalid`, ['ki']]);
          const source = await one<{ id: string }>(
            testDb,
            `insert into source (kind, role, provider_id, locator, render_mode, fetch_interval_minutes, max_age_minutes) values ('web_page', 'offer', $1, $2, 'static', 1440, 4320) returning id`,
            [provider.id, `${base}${path}`],
          );
          sources.set(name, { providerId: provider.id, sourceId: source.id });
          const result = await collectSource(radar, source.id);
          if (result.status !== 'ok') throw new Error(`Abruf von ${path} endete mit „${result.status}“: ${result.message ?? ''}`);
        }
        const counts = await one<{ snapshots: number; observations: number }>(testDb, 'select (select count(*) from snapshot) as snapshots, (select count(*) from observation) as observations');
        if (counts.snapshots !== pages.size) throw new Error(`Erwartet ${pages.size} Inhaltsversionen, gespeichert ${counts.snapshots}.`);
        return `${counts.snapshots} Inhaltsversionen mit ${counts.observations} belegten Beobachtungen gespeichert.`;
      })) &&
      (await step('Signal', async () => {
        // Anbieter Alpha nimmt das Merkmal neu auf: Aus der Änderung der Seite entsteht ein Signal.
        pages.set('/alpha/leistungen', page('Leistungen Alpha', '<p>Wir entwickeln individuelle Software und neu auch KI-Agenten für den Kundenservice.</p>'));
        const alpha = sources.get('alpha')!;
        const result = await collectSource(radar, alpha.sourceId);
        if (!result.changed) throw new Error('Die geänderte Seite wurde nicht als neue Inhaltsversion erkannt.');
        const signal = await maybeOne<{ kind: string; evidence: string | null }>(
          testDb,
          `select s.kind, (select o.evidence from observation o where o.snapshot_id = s.to_snapshot_id and o.feature_key = s.feature_key limit 1) as evidence
           from signal s where s.provider_id = $1 and s.feature_key = $2`,
          [alpha.providerId, FEATURE],
        );
        if (signal?.kind !== 'feature_added') throw new Error('Aus der Änderung ist kein Signal „Merkmal neu aufgenommen“ entstanden.');
        return `Signal „Merkmal neu aufgenommen“ mit Beleg: „${(signal.evidence ?? '').slice(0, 120)}“.`;
      })) &&
      (await step('Bewertung', async () => {
        const run = await evaluateAll({ db: testDb, ruleset, log }, { trigger: 'selbsttest' });
        const row = await maybeOne<{ id: string; result: EvaluationResult }>(testDb, `select id, result from evaluation where feature_key = $1 and segment = $2 and area is null order by created_at desc limit 1`, [FEATURE, ALL_SEGMENTS]);
        if (!row) throw new Error('Für das Testmerkmal ist keine Bewertung entstanden.');
        const { zaehler, nenner } = row.result.verbreitung;
        if (zaehler !== 2 || nenner !== 3) throw new Error(`Erwartet 2 von 3 Anbietern, bewertet ${zaehler} von ${nenner}.`);
        return `${run.created} Bewertungen mit Regelversion ${ruleset.rules.version}; Testmerkmal bei ${zaehler} von ${nenner} Anbietern.`;
      })) &&
      (await step('Empfehlung', async () => {
        const rec = await maybeOne<{ decision: string; next_step: string; preliminary: boolean; result: EvaluationResult }>(
          testDb,
          `select r.decision, r.next_step, r.preliminary, e.result from recommendation r join evaluation e on e.id = r.evaluation_id
           where r.feature_key = $1 and r.segment = $2 and r.status = 'open' order by r.created_at desc limit 1`,
          [FEATURE, ALL_SEGMENTS],
        );
        if (!rec) throw new Error('Zur Bewertung ist keine Empfehlung entstanden.');
        if (!rec.next_step.trim()) throw new Error('Die Empfehlung nennt keinen nächsten Schritt.');
        const gaps = rec.result.datenluecken.length;
        return `Entscheidung „${rec.decision}“${rec.preliminary ? ' (vorläufig)' : ''}; Belegstärke ${rec.result.belegstaerke.klasse}; ${gaps} fehlende Datengrundlagen konkret benannt.`;
      })) &&
      (await step('Nachrechnung', async () => {
        const row = await one<{ id: string }>(testDb, `select id from evaluation where feature_key = $1 and segment = $2 order by created_at desc limit 1`, [FEATURE, ALL_SEGMENTS]);
        const check = await verifyEvaluation(testDb, row.id);
        if (!check.ok) throw new Error('Gleiche Daten und gleiche Regelversion ergaben beim Nachrechnen ein anderes Ergebnis.');
        return 'Gleiche Daten und gleiche Regelversion ergeben dieselbe Bewertung.';
      }));
    return { ok: chain, schritte: steps, dauer_ms: Date.now() - started };
  } catch (err) {
    steps.push({ schritt: 'Selbsttest', ok: false, detail: errorMessage(err).slice(0, 500) });
    return { ok: false, schritte: steps, dauer_ms: Date.now() - started };
  } finally {
    await new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
    const open = db as Db | null;
    if (open) await open.close().catch(() => undefined);
    if (schemaCreated) {
      // Der vorübergehende Bereich des Selbsttests wird vollständig entfernt.
      const admin = new pg.Client({ connectionString: databaseUrl });
      try {
        await admin.connect();
        await admin.query(`drop schema if exists ${schema} cascade`);
      } catch (err) {
        log.warn({ schema, err: errorMessage(err) }, 'Der Prüfbereich des Selbsttests ließ sich nicht entfernen');
      } finally {
        await admin.end().catch(() => undefined);
      }
    }
  }
}
