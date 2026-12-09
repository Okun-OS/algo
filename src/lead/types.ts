import { type Db } from '../db.js';
import { type Log } from '../util/log.js';
import { type SecretValue } from '../util/redact.js';
import { type BrowserHost } from './browser.js';
import { type Offer } from './guard.js';
import { type Approval, type Handover, type HandoverDetail, type HandoverReason, type Order, type Step } from './orders.js';
import { type ActionClass, type Env } from './policy.js';
import { type Product, type ProductEnv } from './products.js';
import { type MetaClient } from './providers/meta.js';
import { type ResendClient } from './providers/resend.js';
import { type CodeAttachment, type CodeRunner, type DnsLookup, type GitHost, type HostingProvider, type HostingRef } from './providers/types.js';
import { type Vault } from './vault.js';

/** Bedienoberflächen der Anbieter für Schritte, die nicht über eine Schnittstelle möglich sind. */
export interface DashboardFlows {
  resend: {
    apiKeysUrl: string;
    billingUrl: string;
    tokenPattern: RegExp;
    /** Bedienfolge zum Anlegen eines Schlüssels; scheitert ein Schritt, übernimmt der Nutzer. */
    create: FlowStep[];
  };
  meta: { systemUsersUrl: string; tokenPattern: RegExp };
}

export type FlowStep = { klick: string[] } | { eingabe: string[]; wert: 'name' } | { auswahl: string[]; wert: 'berechtigung' };

export interface LeadLimits {
  /** Höchstzahl der Nachbesserungsrunden je Auftrag (Vorschlag: 3). */
  maxFixAttempts: number;
  /** Höchstzahl unerwarteter Fehlversuche je Schritt, bevor ein Hindernis gemeldet wird. */
  maxStepAttempts: number;
  /** Abfrageabstand bei laufenden Vorgängen des Anbieters in Sekunden. */
  pollSeconds: number;
}

export interface LeadDeps {
  db: Db;
  log: Log;
  vault: Vault;
  /** Liefert den Hosting-Zugang des Produkts; fehlt das Zugriffstoken, entsteht ein benanntes Hindernis. */
  hosting: (product: Product) => Promise<HostingProvider>;
  git: (product: Product) => Promise<GitHost>;
  code: CodeRunner;
  resend: (key: SecretValue) => ResendClient;
  meta: MetaClient;
  dns: DnsLookup;
  browser: BrowserHost;
  flows: DashboardFlows;
  fetchImpl: typeof fetch;
  limits: LeadLimits;
  /** Übergreifende Zugänge (z. B. RESEND_ADMIN_KEY); ohne Angabe aus der geschützten Ablage. */
  globalSecret?: (name: string) => Promise<SecretValue | null>;
  /** Erneute Prüfung durch die Prüfinstanz (§11); ohne Angabe entfällt der Schritt „Nachprüfung“ mit Hinweis. */
  qa?: QaGateway;
  /** Wird nach Abschluss eines Auftrags aufgerufen. */
  onFinished?: (order: Order) => Promise<void>;
}

/** Abweichende Bausteine für Simulationsprodukte (nachgebildete Anbieter). */
export type SimulatedDeps = (product: Product) => Promise<Partial<LeadDeps>>;

export interface QaRecheck {
  status: 'queued' | 'running' | 'passed' | 'failed' | 'error';
  /** Kurzfassung des Ergebnisses für Protokoll und Nachbesserung. */
  summary: string;
  /** Bereinigte Einzelheiten fehlgeschlagener Prüffälle. */
  detail: string;
}

/** Schnittstelle des Leitagenten zur Prüfinstanz. */
export interface QaGateway {
  /** Gibt es für das Produkt einen Prüfkatalog? */
  hasCatalog(product: Product): Promise<boolean>;
  /** Fordert die erneute Prüfung des betroffenen Prüffalls an (höchstens ein offener Lauf je Auftrag und Umgebung) und liefert die Laufnummer. */
  requestRecheck(input: { order: Order; product: Product; env: Env }): Promise<string>;
  status(runId: string): Promise<QaRecheck | null>;
  /** Vermerkt am Befund des Auftrags, dass die veröffentlichte Korrektur die Prüfung bestanden hat. */
  resolve(order: Order, runId: string): Promise<void>;
  /** Screenshots zum Befund des Auftrags für die Übergabe an Claude Code. */
  attachments?(order: Order): Promise<CodeAttachment[]>;
}

export interface ApprovalRequest {
  action: ActionClass;
  change: string;
  rollback: string;
  /** Alles, was die Aktion bestimmt. Die Freigabe gilt nur für genau diesen Inhalt. */
  payload: unknown;
  /** Die Änderung trifft einen bereits genutzten Eintrag. */
  live?: boolean;
}

export interface HandoverRequest {
  reason: HandoverReason;
  provider: string;
  action: string;
  /** Adresse, die im Browser des Auftrags geöffnet wird; ohne Adresse entsteht keine Browser-Sitzung. */
  url?: string;
  /** Stichwort, in dessen Nähe der Preis auf der Seite gesucht wird (z. B. Tarifname). */
  offerHint?: string;
  offer?: Offer | null;
  detail?: HandoverDetail;
}

export type StepOutcome =
  | { type: 'done'; summary: string; result?: Record<string, unknown> }
  | { type: 'wait'; seconds: number; summary: string; giveUpAfterMinutes?: number; obstacle?: string }
  | { type: 'approval'; request: ApprovalRequest }
  | { type: 'handover'; request: HandoverRequest }
  | { type: 'blocked'; obstacle: string }
  | { type: 'rewind'; reason: string; context: string };

export interface StepContext {
  deps: LeadDeps;
  order: Order;
  step: Step;
  product: Product;
  env: Env;
  envRow: ProductEnv | undefined;
  /** Erteilte, noch nicht verbrauchte Freigabe für diesen Schritt. */
  approved: Approval | null;
  /** Übergabe, die der Nutzer gerade zurückgegeben hat. */
  returned: Handover | null;
  /** Gespeicherter Zwischenstand des Schritts (übersteht Neustarts). */
  state: Record<string, unknown>;
  saveState(): Promise<void>;
  event(kind: string, message: string, data?: Record<string, unknown>): Promise<void>;
  hosting(): Promise<HostingProvider>;
  git(): Promise<GitHost>;
  /** Verweise auf Projekt, Umgebung und Dienst beim Hosting-Anbieter. */
  ref(): HostingRef;
  /** null: Die Aktion darf ausgeführt werden. Sonst das Ergebnis, das der Schritt zurückgeben muss. */
  gate(request: ApprovalRequest): Promise<StepOutcome | null>;
}

export type StepHandler = (ctx: StepContext) => Promise<StepOutcome>;

export const done = (summary: string, result?: Record<string, unknown>): StepOutcome => ({ type: 'done', summary, result });
export const blocked = (obstacle: string): StepOutcome => ({ type: 'blocked', obstacle });
export const wait = (seconds: number, summary: string, giveUpAfterMinutes?: number, obstacle?: string): StepOutcome => ({ type: 'wait', seconds, summary, giveUpAfterMinutes, obstacle });
