import { SecretValue } from '../../util/redact.js';
import { AGENT_USER_AGENT, asArray, asRecord, asString, call } from './http.js';
import {
  type DeploymentState,
  type DnsRecordRequirement,
  type HostingDeployment,
  type HostingDomain,
  type HostingPlan,
  type HostingProject,
  type HostingProvider,
  type HostingRef,
  ProviderError,
} from './types.js';

/**
 * Railway über die öffentliche GraphQL-Schnittstelle. Der Adapter sendet ausschließlich die hier
 * hinterlegten Abfragen und Änderungen; Tarif- und Zahlungsänderungen sind nicht enthalten und
 * damit über diesen Weg nicht ausführbar. Feldnamen und Rückgabetypen sind am veröffentlichten
 * Schema geprüft (Stand 2026-12-09).
 */
const Q = {
  me: 'query Me { me { workspaces { id name plan } } }',
  apiToken: 'query ApiToken { apiToken { workspaces { id name } } }',
  project: `query Project($id: String!) { project(id: $id) { id name workspaceId deletedAt subscriptionType
    environments { edges { node { id name deletedAt } } } services { edges { node { id name deletedAt } } } } }`,
  projects: `query Projects($workspaceId: String, $first: Int) { projects(workspaceId: $workspaceId, first: $first) {
    edges { node { id name workspaceId deletedAt } } } }`,
  projectCreate: `mutation ProjectCreate($input: ProjectCreateInput!) { projectCreate(input: $input) { id name } }`,
  environmentCreate: 'mutation EnvironmentCreate($input: EnvironmentCreateInput!) { environmentCreate(input: $input) { id name } }',
  serviceCreate: 'mutation ServiceCreate($input: ServiceCreateInput!) { serviceCreate(input: $input) { id name } }',
  variables: `query Variables($projectId: String!, $environmentId: String!, $serviceId: String) {
    variables(projectId: $projectId, environmentId: $environmentId, serviceId: $serviceId) }`,
  variablesUpsert: 'mutation VariableCollectionUpsert($input: VariableCollectionUpsertInput!) { variableCollectionUpsert(input: $input) }',
  deployments: `query Deployments($input: DeploymentListInput!, $first: Int) { deployments(input: $input, first: $first) {
    edges { node { id status createdAt url staticUrl meta canRollback } } } }`,
  deploy: `mutation Deploy($serviceId: String!, $environmentId: String!, $commitSha: String) {
    serviceInstanceDeployV2(serviceId: $serviceId, environmentId: $environmentId, commitSha: $commitSha) }`,
  rollback: 'mutation DeploymentRollback($id: String!) { deploymentRollback(id: $id) }',
  logs: 'query DeploymentLogs($deploymentId: String!, $limit: Int) { deploymentLogs(deploymentId: $deploymentId, limit: $limit) { timestamp message severity } }',
  buildLogs: 'query BuildLogs($deploymentId: String!, $limit: Int) { buildLogs(deploymentId: $deploymentId, limit: $limit) { timestamp message severity } }',
  domains: `query Domains($projectId: String!, $environmentId: String!, $serviceId: String!) {
    domains(projectId: $projectId, environmentId: $environmentId, serviceId: $serviceId) {
      serviceDomains { id domain }
      customDomains { id domain status { verified verificationDnsHost verificationToken certificateStatus
        dnsRecords { recordType fqdn requiredValue purpose } } } } }`,
  serviceDomainCreate: 'mutation ServiceDomainCreate($input: ServiceDomainCreateInput!) { serviceDomainCreate(input: $input) { id domain } }',
  customDomainCreate: `mutation CustomDomainCreate($input: CustomDomainCreateInput!) { customDomainCreate(input: $input) {
    id domain status { verified verificationDnsHost verificationToken certificateStatus
      dnsRecords { recordType fqdn requiredValue purpose } } } }`,
  workspace: 'query WorkspaceBilling($workspaceId: String!) { workspace(workspaceId: $workspaceId) { id plan customer { state isTrialing } } }',
} as const;

const IN_PROGRESS = new Set(['QUEUED', 'WAITING', 'INITIALIZING', 'BUILDING', 'DEPLOYING']);

function deploymentState(status: string): DeploymentState {
  if (IN_PROGRESS.has(status)) return 'in_progress';
  if (status === 'SUCCESS' || status === 'SLEEPING') return 'success';
  if (status === 'FAILED' || status === 'CRASHED' || status === 'SKIPPED') return 'failed';
  if (status === 'NEEDS_APPROVAL') return 'needs_approval';
  if (status === 'REMOVED' || status === 'REMOVING') return 'removed';
  return 'unknown';
}

const RECORD_TYPE: Record<string, DnsRecordRequirement['type']> = {
  DNS_RECORD_TYPE_CNAME: 'CNAME',
  DNS_RECORD_TYPE_A: 'A',
  DNS_RECORD_TYPE_TXT: 'TXT',
  DNS_RECORD_TYPE_NS: 'NS',
};

function certificate(status: string | null): HostingDomain['certificate'] {
  if (status === 'CERTIFICATE_STATUS_TYPE_VALID') return 'valid';
  if (status === 'CERTIFICATE_STATUS_TYPE_ISSUE_FAILED') return 'failed';
  return status ? 'pending' : null;
}

function customDomain(node: Record<string, unknown>): HostingDomain {
  const status = asRecord(node.status);
  const records: DnsRecordRequirement[] = [];
  for (const raw of asArray(status.dnsRecords)) {
    const r = asRecord(raw);
    const type = RECORD_TYPE[asString(r.recordType) ?? ''];
    const host = asString(r.fqdn);
    const value = asString(r.requiredValue);
    if (type && host && value) records.push({ type, host, value, purpose: r.purpose === 'DNS_RECORD_PURPOSE_ACME_DNS01_CHALLENGE' ? 'Zertifikatsprüfung' : 'Weiterleitung auf den Dienst' });
  }
  // Der Besitznachweis steht nicht in dnsRecords: TXT-Eintrag mit „railway-verify=<Token>“.
  const verifyHost = asString(status.verificationDnsHost);
  const verifyToken = asString(status.verificationToken);
  if (verifyHost && verifyToken) records.push({ type: 'TXT', host: verifyHost, value: `railway-verify=${verifyToken}`, purpose: 'Besitznachweis' });
  return {
    id: String(node.id),
    domain: String(node.domain),
    kind: 'custom',
    verified: typeof status.verified === 'boolean' ? status.verified : null,
    certificate: certificate(asString(status.certificateStatus)),
    records,
  };
}

export interface RailwayOptions {
  token: SecretValue;
  /** Projekt-Token nutzen eine eigene Kopfzeile und dürfen nur Deployment-Aktionen ausführen. */
  tokenKind?: 'account' | 'project';
  fetchImpl?: typeof fetch;
  endpoint?: string;
  dashboardBase?: string;
}

export class RailwayProvider implements HostingProvider {
  readonly name = 'railway';
  private readonly fetchImpl: typeof fetch;
  private readonly endpoint: string;
  private readonly dashboardBase: string;

  constructor(private readonly opts: RailwayOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.endpoint = opts.endpoint ?? 'https://backboard.railway.com/graphql/v2';
    this.dashboardBase = opts.dashboardBase ?? 'https://railway.com';
  }

  private async gql(operation: keyof typeof Q, variables: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const auth: Record<string, string> =
      this.opts.tokenKind === 'project' ? { 'Project-Access-Token': this.opts.token.reveal() } : { Authorization: `Bearer ${this.opts.token.reveal()}` };
    const reply = await call(this.fetchImpl, 'Railway', operation, this.endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': AGENT_USER_AGENT, ...auth },
      body: JSON.stringify({ query: Q[operation], variables }),
    });
    const body = asRecord(reply.json);
    const errors = asArray(body.errors);
    if (errors.length > 0) {
      const message = asString(asRecord(errors[0]).message) ?? 'unbekannter Fehler';
      throw new ProviderError('Railway', classify(message), `Railway: ${operation} abgelehnt (${message.slice(0, 300)})`);
    }
    if (reply.json === undefined) {
      // Die Edge antwortet vor GraphQL mit Klartext (z. B. „error code: 1015“ bei zu vielen Änderungen).
      const kind = /1015/.test(reply.text) ? 'rate_limit' : 'unavailable';
      throw new ProviderError('Railway', kind, `Railway: ${operation} nicht verarbeitet (HTTP ${reply.status}).`, 120);
    }
    if (reply.status >= 400) throw new ProviderError('Railway', 'invalid', `Railway: ${operation} abgelehnt (HTTP ${reply.status}).`);
    return asRecord(body.data);
  }

  async check(): Promise<{ workspaces: { id: string; name: string; plan: string | null }[] }> {
    if (this.opts.tokenKind === 'project') return { workspaces: [] };
    try {
      const data = await this.gql('me');
      return { workspaces: asArray(asRecord(data.me).workspaces).map((w) => ({ id: String(asRecord(w).id), name: String(asRecord(w).name), plan: asString(asRecord(w).plan) })) };
    } catch (err) {
      // „me“ steht Arbeitsbereichs-Token nicht zur Verfügung.
      if (!(err instanceof ProviderError) || err.kind !== 'auth') throw err;
      const data = await this.gql('apiToken');
      return { workspaces: asArray(asRecord(data.apiToken).workspaces).map((w) => ({ id: String(asRecord(w).id), name: String(asRecord(w).name), plan: null })) };
    }
  }

  async getProject(id: string): Promise<HostingProject | null> {
    let data: Record<string, unknown>;
    try {
      data = await this.gql('project', { id });
    } catch (err) {
      if (err instanceof ProviderError && err.kind === 'not_found') return null;
      throw err;
    }
    const p = asRecord(data.project);
    if (!p.id || p.deletedAt) return null;
    const live = (conn: unknown) =>
      asArray(asRecord(conn).edges)
        .map((e) => asRecord(asRecord(e).node))
        .filter((n) => !n.deletedAt)
        .map((n) => ({ id: String(n.id), name: String(n.name) }));
    return { id: String(p.id), name: String(p.name), workspaceId: asString(p.workspaceId), plan: asString(p.subscriptionType), environments: live(p.environments), services: live(p.services) };
  }

  async findProjectByName(name: string, workspaceId?: string): Promise<HostingProject | null> {
    const data = await this.gql('projects', { workspaceId: workspaceId ?? null, first: 500 });
    const hit = asArray(asRecord(data.projects).edges)
      .map((e) => asRecord(asRecord(e).node))
      .find((n) => n.name === name && !n.deletedAt);
    return hit ? this.getProject(String(hit.id)) : null;
  }

  async createProject(input: { name: string; workspaceId?: string; environmentName: string }): Promise<HostingProject> {
    const data = await this.gql('projectCreate', { input: { name: input.name.slice(0, 32), workspaceId: input.workspaceId, defaultEnvironmentName: input.environmentName } });
    const created = await this.getProject(String(asRecord(data.projectCreate).id));
    if (!created) throw new ProviderError('Railway', 'invalid', 'Railway: Das angelegte Projekt ist nicht lesbar.');
    return created;
  }

  async createEnvironment(input: { projectId: string; name: string }): Promise<{ id: string; name: string }> {
    const data = await this.gql('environmentCreate', { input: { projectId: input.projectId, name: input.name, skipInitialDeploys: true } });
    const e = asRecord(data.environmentCreate);
    return { id: String(e.id), name: String(e.name) };
  }

  async createService(input: { projectId: string; environmentId: string; name: string; repo: string; branch: string }): Promise<{ id: string; name: string }> {
    const data = await this.gql('serviceCreate', {
      input: { projectId: input.projectId, environmentId: input.environmentId, name: input.name, source: { repo: input.repo }, branch: input.branch },
    });
    const s = asRecord(data.serviceCreate);
    return { id: String(s.id), name: String(s.name) };
  }

  async getVariables(ref: HostingRef): Promise<Map<string, SecretValue>> {
    const data = await this.gql('variables', { ...ref });
    return new Map(Object.entries(asRecord(data.variables)).map(([k, v]) => [k, SecretValue.unregistered(String(v))]));
  }

  async setVariables(ref: HostingRef, variables: Map<string, SecretValue>): Promise<void> {
    if (variables.size === 0) return;
    await this.gql('variablesUpsert', {
      input: { ...ref, variables: Object.fromEntries([...variables].map(([k, v]) => [k, v.reveal()])), replace: false, skipDeploys: true },
    });
  }

  async listDeployments(ref: HostingRef, limit = 20): Promise<HostingDeployment[]> {
    const data = await this.gql('deployments', { input: { ...ref }, first: limit });
    return asArray(asRecord(data.deployments).edges)
      .map((e) => asRecord(asRecord(e).node))
      .map((n) => ({
        id: String(n.id),
        rawStatus: String(n.status),
        state: deploymentState(String(n.status)),
        commit: asString(asRecord(n.meta).commitHash),
        createdAt: String(n.createdAt),
        url: asString(n.staticUrl) ?? asString(n.url),
        canRollback: n.canRollback === true,
      }))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async deploy(ref: HostingRef, commitSha: string): Promise<string> {
    const data = await this.gql('deploy', { serviceId: ref.serviceId, environmentId: ref.environmentId, commitSha });
    const id = asString(data.serviceInstanceDeployV2);
    if (!id) throw new ProviderError('Railway', 'invalid', 'Railway: Deployment ausgelöst, aber keine Kennung erhalten.');
    return id;
  }

  async rollback(deploymentId: string): Promise<void> {
    await this.gql('rollback', { id: deploymentId });
  }

  async deploymentLogs(deploymentId: string, limit = 80): Promise<string[]> {
    const lines: string[] = [];
    for (const op of ['buildLogs', 'logs'] as const) {
      try {
        const data = await this.gql(op, { deploymentId, limit });
        for (const l of asArray(op === 'logs' ? data.deploymentLogs : data.buildLogs)) lines.push(String(asRecord(l).message ?? ''));
      } catch (err) {
        if (!(err instanceof ProviderError)) throw err;
      }
    }
    return lines.slice(-limit);
  }

  async listDomains(ref: HostingRef): Promise<HostingDomain[]> {
    const data = asRecord((await this.gql('domains', { ...ref })).domains);
    const provider = asArray(data.serviceDomains).map((d): HostingDomain => ({ id: String(asRecord(d).id), domain: String(asRecord(d).domain), kind: 'provider', verified: true, certificate: 'valid', records: [] }));
    return [...provider, ...asArray(data.customDomains).map((d) => customDomain(asRecord(d)))];
  }

  async createProviderDomain(ref: HostingRef): Promise<HostingDomain> {
    const data = await this.gql('serviceDomainCreate', { input: { serviceId: ref.serviceId, environmentId: ref.environmentId } });
    const d = asRecord(data.serviceDomainCreate);
    return { id: String(d.id), domain: String(d.domain), kind: 'provider', verified: true, certificate: 'valid', records: [] };
  }

  async createCustomDomain(ref: HostingRef, domain: string): Promise<HostingDomain> {
    const data = await this.gql('customDomainCreate', { input: { ...ref, domain } });
    return customDomain(asRecord(data.customDomainCreate));
  }

  async plan(workspaceId: string): Promise<HostingPlan> {
    const w = asRecord((await this.gql('workspace', { workspaceId })).workspace);
    const customer = asRecord(w.customer);
    return { plan: asString(w.plan), trial: customer.isTrialing === true, state: asString(customer.state) };
  }

  dashboardUrl(kind: 'plans' | 'billing' | 'project' | 'login', projectId?: string): string {
    if (kind === 'project' && projectId) return `${this.dashboardBase}/project/${projectId}`;
    if (kind === 'login') return `${this.dashboardBase}/login`;
    return `${this.dashboardBase}/workspace/${kind === 'billing' ? 'billing' : 'plans'}`;
  }
}

function classify(message: string): ProviderError['kind'] {
  if (/two factor/i.test(message)) return 'two_factor';
  if (/not authorized|token not found|unauthorized/i.test(message)) return 'auth';
  if (/upgrade|limited plan|provision limit|plan limit|creation limit|trial/i.test(message)) return 'plan_limit';
  if (/not found/i.test(message)) return 'not_found';
  return 'invalid';
}
