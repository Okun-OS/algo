import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { candidateDomain, confirmCandidate, discover, extractLinkedDomains, ignoreCandidate, registerDiscoverySource } from '../../src/radar/discovery.js';
import { type TestDb, createTestDb } from '../helpers/db.js';
import { TestServer } from '../helpers/http.js';
import { testRadar } from '../helpers/radar.js';

let t: TestDb;
let web: TestServer;

beforeAll(async () => {
  t = await createTestDb();
  web = await new TestServer().start();
});
afterAll(async () => {
  await web.stop();
  await t.drop();
});

describe('Anbieter-Entdeckung', () => {
  it('liest externe Anbieter aus einer Verzeichnisseite', () => {
    const html = `<a href="https://www.alpha-software.example/kontakt">Alpha Software GmbH</a>
      <a href="/intern">intern</a><a href="https://www.linkedin.com/company/x">LinkedIn</a>
      <a href="mailto:info@beta.example">Mail</a><a href="https://beta-ki.example">Beta KI</a>
      <a href="https://alpha-software.example/">nochmal</a>`;
    expect(extractLinkedDomains(html, 'https://verband.example/mitglieder')).toEqual([
      { domain: 'alpha-software.example', name: 'Alpha Software GmbH' },
      { domain: 'beta-ki.example', name: 'Beta KI' },
    ]);
    expect(candidateDomain('javascript:alert(1)')).toBeNull();
    expect(candidateDomain('https://www.youtube.com/watch?v=1')).toBeNull();
  });

  it('legt neue Anbieter als Kandidaten an und meldet sie als Signal', async () => {
    const radar = await testRadar(t.db, { now: () => new Date('2026-12-01T10:00:00Z') });
    await t.db.query(`insert into provider (name, domain, segments, status, discovered_via) values ('Bekannt', 'bekannt.example', '{ki}', 'watched', 'startliste')`);
    web.page('/mitglieder', `<a href="https://bekannt.example/">Bekannt</a><a href="https://neu-eins.example/">Neu Eins GmbH</a><a href="https://www.neu-zwei.example/ki">Neu Zwei</a>`);
    const sourceId = await registerDiscoverySource(t.db, { url: `${web.url}/mitglieder`, segments: ['ki'] });

    const first = await discover(radar, sourceId);
    expect(first).toMatchObject({ status: 'ok', found: 3, newCandidates: ['neu-eins.example', 'neu-zwei.example'] });
    const providers = await t.db.query<{ domain: string; status: string; segments: string[]; discovered_via: string }>(
      `select domain, status, segments, discovered_via from provider order by domain`,
    );
    expect(providers.rows.map((p) => [p.domain, p.status])).toEqual([['bekannt.example', 'watched'], ['neu-eins.example', 'candidate'], ['neu-zwei.example', 'candidate']]);
    expect(providers.rows[1]).toMatchObject({ segments: ['ki'], discovered_via: `${web.url}/mitglieder` });
    const signals = await t.db.query<{ kind: string }>(`select kind from signal`);
    expect(signals.rows.map((s) => s.kind)).toEqual(['provider_new', 'provider_new']);

    // Kandidaten werden nicht bewertet und nicht abgerufen, bevor sie bestätigt sind.
    expect((await t.db.query(`select 1 from source where kind = 'web_page'`)).rowCount).toBe(0);

    const again = await discover(radar, sourceId);
    expect(again).toMatchObject({ status: 'ok', found: 3, newCandidates: [] });
    expect((await t.db.query(`select 1 from signal`)).rowCount).toBe(2);
    const runs = await t.db.query<{ status: string }>('select status from fetch_run where source_id = $1 order by id', [sourceId]);
    expect(runs.rows.map((r) => r.status)).toEqual(['ok', 'unchanged']);
  });

  it('beobachtet einen Kandidaten erst nach Bestätigung', async () => {
    const one = (await t.db.query<{ id: string }>(`select id from provider where domain = 'neu-eins.example'`)).rows[0]!.id;
    const two = (await t.db.query<{ id: string }>(`select id from provider where domain = 'neu-zwei.example'`)).rows[0]!.id;
    await confirmCandidate(t.db, one, ['ki', 'software'], 'test');
    await ignoreCandidate(t.db, two, 'test');
    const rows = await t.db.query<{ domain: string; status: string; segments: string[] }>(`select domain, status, segments from provider where domain like 'neu-%' order by domain`);
    expect(rows.rows).toEqual([
      { domain: 'neu-eins.example', status: 'watched', segments: ['ki', 'software'] },
      { domain: 'neu-zwei.example', status: 'ignored', segments: ['ki'] },
    ]);
    const src = await t.db.query<{ locator: string; role: string }>(`select locator, role from source where provider_id = $1`, [one]);
    expect(src.rows).toEqual([{ locator: 'https://neu-eins.example/', role: 'home' }]);
    expect((await t.db.query(`select action from audit_event order by id`)).rows.map((r) => r.action)).toEqual(['radar.kandidat_bestaetigt', 'radar.kandidat_ignoriert']);
  });

  it('meldet eine fehlende Suchschnittstelle als Abrufstatus', async () => {
    const radar = await testRadar(t.db);
    const id = await registerDiscoverySource(t.db, { query: 'KI Agentur Mittelstand', segments: ['ki'], country: 'de' });
    const res = await discover(radar, id);
    expect(res.status).toBe('error');
    expect(res.message).toContain('Suchschnittstelle');
    const withSearch = await discover({ ...radar, search: { name: 'test', search: async () => [{ url: 'https://gefunden.example/x', title: 'Gefunden AG' }, { url: 'https://www.xing.com/y', title: 'Xing' }] } }, id);
    expect(withSearch).toMatchObject({ status: 'ok', found: 1, newCandidates: ['gefunden.example'] });
  });
});
