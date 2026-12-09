import { type SecretValue } from '../../util/redact.js';

export type ProviderErrorKind = 'auth' | 'two_factor' | 'plan_limit' | 'permission' | 'not_found' | 'rate_limit' | 'invalid' | 'unavailable';

/** Fehler eines Anbieters in einheitlicher Form; die Nachricht enthält nie Zugangsdaten. */
export class ProviderError extends Error {
  constructor(
    readonly provider: string,
    readonly kind: ProviderErrorKind,
    message: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}

export interface HostingRef {
  projectId: string;
  environmentId: string;
  serviceId: string;
}

export interface HostingProject {
  id: string;
  name: string;
  workspaceId: string | null;
  plan: string | null;
  environments: { id: string; name: string }[];
  services: { id: string; name: string }[];
}

export type DeploymentState = 'in_progress' | 'success' | 'failed' | 'needs_approval' | 'removed' | 'unknown';

export interface HostingDeployment {
  id: string;
  state: DeploymentState;
  rawStatus: string;
  commit: string | null;
  createdAt: string;
  url: string | null;
  canRollback: boolean;
}

export interface DnsRecordRequirement {
  type: 'CNAME' | 'TXT' | 'A' | 'AAAA' | 'MX' | 'NS';
  host: string;
  value: string;
  purpose: string;
}

export interface HostingDomain {
  id: string;
  domain: string;
  kind: 'provider' | 'custom';
  /** null, solange der Anbieter keinen Prüfstand meldet. */
  verified: boolean | null;
  certificate: 'valid' | 'pending' | 'failed' | null;
  records: DnsRecordRequirement[];
}

export interface HostingPlan {
  plan: string | null;
  trial: boolean;
  state: string | null;
}

export interface HostingProvider {
  readonly name: string;
  /** Prüft den Zugang und liefert die sichtbaren Arbeitsbereiche. */
  check(): Promise<{ workspaces: { id: string; name: string; plan: string | null }[] }>;
  getProject(id: string): Promise<HostingProject | null>;
  findProjectByName(name: string, workspaceId?: string): Promise<HostingProject | null>;
  createProject(input: { name: string; workspaceId?: string; environmentName: string }): Promise<HostingProject>;
  createEnvironment(input: { projectId: string; name: string }): Promise<{ id: string; name: string }>;
  createService(input: { projectId: string; environmentId: string; name: string; repo: string; branch: string }): Promise<{ id: string; name: string }>;
  getVariables(ref: HostingRef): Promise<Map<string, SecretValue>>;
  /** Setzt Variablen, ohne ein Deployment auszulösen. */
  setVariables(ref: HostingRef, variables: Map<string, SecretValue>): Promise<void>;
  listDeployments(ref: HostingRef, limit?: number): Promise<HostingDeployment[]>;
  /** Löst ein Deployment des Commits aus und liefert dessen Kennung. */
  deploy(ref: HostingRef, commitSha: string): Promise<string>;
  rollback(deploymentId: string): Promise<void>;
  deploymentLogs(deploymentId: string, limit?: number): Promise<string[]>;
  listDomains(ref: HostingRef): Promise<HostingDomain[]>;
  createProviderDomain(ref: HostingRef): Promise<HostingDomain>;
  createCustomDomain(ref: HostingRef, domain: string): Promise<HostingDomain>;
  plan(workspaceId: string): Promise<HostingPlan>;
  /** Adresse der Bedienoberfläche für Schritte, die nur der Nutzer ausführen kann. */
  dashboardUrl(kind: 'plans' | 'billing' | 'project' | 'login', projectId?: string): string;
}

export interface GitChecks {
  state: 'none' | 'pending' | 'success' | 'failure';
  failing: string[];
  details: { name: string; status: string; conclusion: string | null; url: string | null }[];
}

export interface PullRequest {
  number: number;
  url: string;
  state: 'open' | 'closed';
  merged: boolean;
  headSha: string;
}

export interface GitHost {
  readonly name: string;
  getBranch(repo: string, branch: string): Promise<{ sha: string } | null>;
  createBranch(repo: string, branch: string, fromSha: string): Promise<void>;
  findPullRequest(repo: string, head: string): Promise<PullRequest | null>;
  createPullRequest(repo: string, input: { head: string; base: string; title: string; body: string }): Promise<PullRequest>;
  checks(repo: string, sha: string): Promise<GitChecks>;
  mergePullRequest(repo: string, number: number, headSha: string): Promise<{ sha: string }>;
}

/** Beleg zu einem Auftrag (z. B. Screenshot der Prüfinstanz); liegt für Claude Code außerhalb des Repositories bereit. */
export interface CodeAttachment {
  name: string;
  contentType: string;
  data: Buffer;
}

export interface CodeTask {
  orderNo: number;
  repo: string;
  branch: string;
  baseBranch: string;
  /** Ziel, Projektkontext und Abnahmekriterien bzw. bei Nachbesserung der Befund. */
  prompt: string;
  resumeSessionId: string | null;
  attachments?: CodeAttachment[];
}

export interface CodeResult {
  status: 'ok' | 'failed';
  sessionId: string | null;
  /** Spitze des Auftragsbranches nach dem Lauf. */
  commit: string | null;
  changed: boolean;
  summary: string;
  costUsd: number | null;
  error?: string;
}

/** Übergabe an Claude Code: arbeitet je Auftrag im eigenen Branch. */
export interface CodeRunner {
  readonly name: string;
  /** null, wenn der Runner einsatzbereit ist; sonst das konkrete Hindernis. */
  unavailableReason(): Promise<string | null>;
  run(task: CodeTask): Promise<CodeResult>;
}

export interface DnsLookup {
  resolve(host: string, type: DnsRecordRequirement['type']): Promise<string[]>;
}
