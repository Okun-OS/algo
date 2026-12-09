/**
 * Freigaberegeln des Leitagenten (Spezifikation §8). Zahlung sowie Anmeldung und Zwei-Faktor-
 * Bestätigung sind bestätigt: Der Agent führt sie nie selbst aus, sondern übergibt denselben
 * Browser-Tab. Die übrigen Zuordnungen sind als Vorschlag gekennzeichnet und gelten, bis OKUN
 * sie bestätigt oder ändert.
 */
export type Env = 'acceptance' | 'production';

export const ACTION_CLASSES = [
  'read',
  'test',
  'code_change',
  'pull_request',
  'hosting_setup',
  'variables',
  'access_setup',
  'deploy',
  'dns_change',
  'rights_grant',
  'data_migration',
  'deletion',
  'payment',
  'login',
  'two_factor',
] as const;
export type ActionClass = (typeof ACTION_CLASSES)[number];

export const ACTION_LABEL: Record<ActionClass, string> = {
  read: 'Lesen aus angebundenen Quellen',
  test: 'Tests ausführen',
  code_change: 'Codeänderung im Auftragsbranch',
  pull_request: 'Pull Request anlegen oder aktualisieren',
  hosting_setup: 'Hosting einrichten',
  variables: 'Projektvariablen setzen',
  access_setup: 'Zugang einrichten',
  deploy: 'Deployment',
  dns_change: 'DNS-Änderung',
  rights_grant: 'Neue oder erweiterte Zugriffsrechte',
  data_migration: 'Datenmigration',
  deletion: 'Löschung',
  payment: 'Zahlung, Bestellung oder kostenpflichtiger Tarifwechsel',
  login: 'Anmeldung',
  two_factor: 'Zwei-Faktor-Bestätigung',
};

export type Mode = 'auto' | 'approval' | 'handover';

export interface PolicyDecision {
  mode: Mode;
  grund: string;
  /** bestaetigt = verbindliche Anforderung; vorschlag = gilt bis zur Bestätigung durch OKUN. */
  status: 'bestaetigt' | 'vorschlag';
}

export interface PolicyContext {
  env: Env;
  /** Die Änderung betrifft einen bereits genutzten (Live-)Eintrag, z. B. einen bestehenden DNS-Eintrag. */
  live?: boolean;
}

export function decide(action: ActionClass, ctx: PolicyContext): PolicyDecision {
  switch (action) {
    case 'payment':
      return { mode: 'handover', grund: 'Zahlungen, Bestellungen und kostenpflichtige Tarifwechsel schließt der Nutzer selbst im selben Browser-Tab ab.', status: 'bestaetigt' };
    case 'login':
    case 'two_factor':
      return { mode: 'handover', grund: 'Anmeldung und Zwei-Faktor-Bestätigung übernimmt der Nutzer im selben Browser-Tab.', status: 'bestaetigt' };
    case 'rights_grant':
      return { mode: 'approval', grund: 'Neue oder erweiterte Zugriffsrechte brauchen eine Freigabe mit Projekt, Änderung und Rückweg.', status: 'vorschlag' };
    case 'deletion':
      return { mode: 'approval', grund: 'Löschungen brauchen eine Freigabe mit Projekt, Änderung und Rückweg.', status: 'vorschlag' };
    case 'deploy':
    case 'data_migration':
    case 'access_setup':
      return ctx.env === 'production'
        ? { mode: 'approval', grund: `${ACTION_LABEL[action]} in der Produktion braucht eine Freigabe mit Projekt, Änderung und Rückweg.`, status: 'vorschlag' }
        : { mode: 'auto', grund: 'Routineaufgabe in der Abnahmeumgebung innerhalb des erteilten Auftrags.', status: 'vorschlag' };
    case 'dns_change':
      return ctx.env === 'production' || ctx.live
        ? { mode: 'approval', grund: 'Änderungen an Live-DNS brauchen eine Freigabe mit Projekt, Änderung und Rückweg.', status: 'vorschlag' }
        : { mode: 'auto', grund: 'Neuer Eintrag für die Abnahmeumgebung innerhalb des erteilten Auftrags.', status: 'vorschlag' };
    default:
      return { mode: 'auto', grund: 'Automatisch innerhalb des erteilten Auftrags.', status: 'vorschlag' };
  }
}

/** Aktionen, die der Agent grundsätzlich nie selbst ausführt, auch nicht mit Freigabe. */
export function neverByAgent(action: ActionClass): boolean {
  return action === 'payment' || action === 'login' || action === 'two_factor';
}
