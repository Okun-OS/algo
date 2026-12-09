import { describe, expect, it } from 'vitest';
import { ACTION_CLASSES, decide, neverByAgent } from '../../src/lead/policy.js';

describe('Freigaberegeln', () => {
  it('übergibt Zahlung, Anmeldung und Zwei-Faktor-Bestätigung in jeder Umgebung an den Nutzer (bestätigt)', () => {
    for (const action of ['payment', 'login', 'two_factor'] as const) {
      for (const env of ['acceptance', 'production'] as const) {
        expect(decide(action, { env })).toMatchObject({ mode: 'handover', status: 'bestaetigt' });
      }
      expect(neverByAgent(action)).toBe(true);
    }
  });

  it('führt Lesen, Tests, Pull Requests und Abnahme-Deployments innerhalb des Auftrags automatisch aus', () => {
    for (const action of ['read', 'test', 'code_change', 'pull_request', 'deploy', 'hosting_setup', 'variables'] as const) {
      expect(decide(action, { env: 'acceptance' }).mode).toBe('auto');
    }
  });

  it('verlangt eine Freigabe für Produktions-Deployments, Live-DNS, neue Zugriffsrechte, Migrationen und Löschungen', () => {
    expect(decide('deploy', { env: 'production' }).mode).toBe('approval');
    expect(decide('data_migration', { env: 'production' }).mode).toBe('approval');
    expect(decide('dns_change', { env: 'production' }).mode).toBe('approval');
    expect(decide('dns_change', { env: 'acceptance', live: true }).mode).toBe('approval');
    expect(decide('dns_change', { env: 'acceptance' }).mode).toBe('auto');
    for (const env of ['acceptance', 'production'] as const) {
      expect(decide('rights_grant', { env }).mode).toBe('approval');
      expect(decide('deletion', { env }).mode).toBe('approval');
    }
  });

  it('kennt für jede Aktionsklasse eine Entscheidung mit Begründung', () => {
    for (const action of ACTION_CLASSES) {
      for (const env of ['acceptance', 'production'] as const) {
        const d = decide(action, { env });
        expect(['auto', 'approval', 'handover']).toContain(d.mode);
        expect(d.grund.length).toBeGreaterThan(10);
      }
    }
  });
});
