import { Resolver } from 'node:dns/promises';
import { type DnsLookup, type DnsRecordRequirement } from './types.js';

const EMPTY = new Set(['ENOTFOUND', 'ENODATA', 'NXDOMAIN', 'ESERVFAIL']);

/** Öffentliche DNS-Abfrage. Fehlende Einträge sind ein Ergebnis (leere Liste), kein Fehler. */
export class SystemDns implements DnsLookup {
  private readonly resolver = new Resolver({ timeout: 5000, tries: 2 });

  constructor(servers?: string[]) {
    if (servers?.length) this.resolver.setServers(servers);
  }

  async resolve(host: string, type: DnsRecordRequirement['type']): Promise<string[]> {
    try {
      if (type === 'TXT') return (await this.resolver.resolveTxt(host)).map((chunks) => chunks.join(''));
      if (type === 'MX') return (await this.resolver.resolveMx(host)).map((m) => m.exchange);
      if (type === 'CNAME') return await this.resolver.resolveCname(host);
      if (type === 'NS') return await this.resolver.resolveNs(host);
      return type === 'A' ? await this.resolver.resolve4(host) : await this.resolver.resolve6(host);
    } catch (err) {
      if (EMPTY.has((err as NodeJS.ErrnoException).code ?? '')) return [];
      throw err;
    }
  }
}

const norm = (v: string) => v.trim().toLowerCase().replace(/\.$/, '').replace(/^"|"$/g, '');

export interface DnsCheck {
  record: DnsRecordRequirement;
  current: string[];
  ok: boolean;
  /** true, wenn unter dem Namen bereits ein anderer Wert liegt: Die Änderung träfe einen bestehenden Eintrag. */
  conflicting: boolean;
}

/** Gleicht die geforderten Einträge mit dem tatsächlichen DNS ab (vor jeder Änderung und nach jeder Rückgabe). */
export async function checkRecords(lookup: DnsLookup, records: DnsRecordRequirement[]): Promise<DnsCheck[]> {
  const out: DnsCheck[] = [];
  for (const record of records) {
    const current = await lookup.resolve(record.host, record.type);
    const ok = current.some((c) => norm(c) === norm(record.value));
    // TXT-Einträge stehen nebeneinander; bei anderen Typen ersetzt ein neuer Wert den bisherigen.
    out.push({ record, current, ok, conflicting: !ok && current.length > 0 && record.type !== 'TXT' });
  }
  return out;
}

export function describeRecord(r: DnsRecordRequirement): string {
  return `${r.type} ${r.host} → ${r.value} (${r.purpose})`;
}
