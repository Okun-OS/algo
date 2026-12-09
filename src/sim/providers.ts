import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import { type CodeResult, type CodeRunner, type CodeTask, type DnsLookup, type DnsRecordRequirement } from '../lead/providers/types.js';

/* Nachgebildete Anbieter für die Prüfungen des Leitagenten und für Simulationsprodukte. Sie sprechen
 * dieselben Schnittstellen wie die echten Dienste (soweit der Leitagent sie nutzt) und führen Buch über
 * jede Änderung, damit sich prüfen lässt, dass nichts doppelt angelegt und nichts Kostenpflichtiges
 * ausgelöst wurde. Sie laufen im selben Prozess und sind nur über 127.0.0.1 erreichbar. */

let notice = '';

/** Hinweis, der auf jeder Seite der nachgebildeten Anbieter erscheint (Simulation). */
export function setSimulationNotice(text: string): void {
  notice = text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

const hex = (n: number) => randomBytes(n).toString('hex');
const sha = () => hex(20);

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

function html(res: ServerResponse, status: number, body: string, headers: Record<string, string> = {}): void {
  const banner = notice ? `<p id="simulation" style="background:#fff2d6;border:1px solid #8a5300;padding:8px;font-family:sans-serif">${notice}</p>` : '';
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...headers }).end(`<!doctype html><html lang="en"><body>${banner}${body}</body></html>`);
}

function redirect(res: ServerResponse, to: string, headers: Record<string, string> = {}): void {
  res.writeHead(303, { location: to, ...headers }).end();
}

const cookie = (req: IncomingMessage, name: string) => new RegExp(`(?:^|; )${name}=([^;]+)`).exec(req.headers.cookie ?? '')?.[1];
const bearer = (req: IncomingMessage) => /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];

async function read(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

abstract class Fake {
  server!: Server;
  url = '';
  /** Zähler je Vorgang, z. B. für „genau einmal angelegt“. */
  calls: Record<string, number> = {};

  protected count(name: string): void {
    this.calls[name] = (this.calls[name] ?? 0) + 1;
  }

  async start(): Promise<this> {
    this.server = createServer((req, res) => {
      void read(req)
        .then((body) => this.handle(req, res, body, new URL(req.url ?? '/', 'http://x')))
        .catch((err: unknown) => res.writeHead(500).end(String(err)));
    });
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((r) => this.server.close(r));
  }

  protected abstract handle(req: IncomingMessage, res: ServerResponse, body: string, url: URL): void | Promise<void>;
}

const loginPage = (action: string, title: string) =>
  `<h1>${title} – Sign in</h1><form method="post" action="${action}"><input name="email" type="email"><input name="password" type="password"><button type="submit">Sign in</button></form>`;

/* ----------------------------------------------------------------------------------------------- */

export class FakeGitHub extends Fake {
  token = `ghx_${hex(20)}`;
  branches = new Map<string, string>([['main', sha()]]);
  pulls: { number: number; head: string; base: string; state: 'open' | 'closed'; merged_at: string | null; headSha: string }[] = [];
  /** Ergebnis der automatischen Prüfungen je Stand; ohne Eintrag meldet das Repository keine Prüfungen. */
  checkState = new Map<string, 'success' | 'failure' | 'pending'>();
  defaultCheck: 'success' | 'failure' | 'pending' | null = 'success';

  commit(branch: string): string {
    const s = sha();
    this.branches.set(branch, s);
    for (const p of this.pulls) if (p.head === branch && p.state === 'open') p.headSha = s;
    return s;
  }

  private pr(p: FakeGitHub['pulls'][number]) {
    return { number: p.number, html_url: `${this.url}/pull/${p.number}`, state: p.state, merged_at: p.merged_at, head: { sha: p.headSha, ref: p.head } };
  }

  protected handle(req: IncomingMessage, res: ServerResponse, body: string, url: URL): void {
    if (bearer(req) !== this.token) return json(res, 401, { message: 'Bad credentials' });
    const path = url.pathname.replace(/^\/repos\/[^/]+\/[^/]+/, '');
    const data = body ? (JSON.parse(body) as Record<string, string>) : {};
    let m: RegExpExecArray | null;
    if (req.method === 'GET' && (m = /^\/git\/ref\/heads\/(.+)$/.exec(path))) {
      const s = this.branches.get(decodeURIComponent(m[1]!));
      return s ? json(res, 200, { object: { sha: s } }) : json(res, 404, { message: 'Not Found' });
    }
    if (req.method === 'POST' && path === '/git/refs') {
      const name = data.ref!.replace('refs/heads/', '');
      if (this.branches.has(name)) return json(res, 422, { message: 'Reference already exists' });
      this.count('branch');
      this.branches.set(name, data.sha!);
      return json(res, 201, {});
    }
    if (req.method === 'GET' && path === '/pulls') {
      const head = (url.searchParams.get('head') ?? '').split(':')[1];
      return json(res, 200, this.pulls.filter((p) => p.head === head).map((p) => this.pr(p)));
    }
    if (req.method === 'POST' && path === '/pulls') {
      this.count('pull_request');
      const p = { number: this.pulls.length + 1, head: data.head!, base: data.base!, state: 'open' as const, merged_at: null, headSha: this.branches.get(data.head!)! };
      this.pulls.push(p);
      return json(res, 201, this.pr(p));
    }
    if (req.method === 'GET' && (m = /^\/commits\/([0-9a-f]+)\/check-runs$/.exec(path))) {
      const state = this.checkState.get(m[1]!) ?? this.defaultCheck;
      return json(res, 200, { check_runs: state ? [{ name: 'ci', status: state === 'pending' ? 'in_progress' : 'completed', conclusion: state === 'pending' ? null : state, html_url: `${this.url}/runs/1` }] : [] });
    }
    if (req.method === 'GET' && /^\/commits\/[0-9a-f]+\/status$/.test(path)) return json(res, 200, { state: 'pending', statuses: [] });
    if (req.method === 'PUT' && (m = /^\/pulls\/(\d+)\/merge$/.exec(path))) {
      const p = this.pulls.find((x) => x.number === Number(m![1]));
      if (!p || p.state !== 'open') return json(res, 405, { message: 'Pull Request is not mergeable' });
      if (data.sha !== p.headSha) return json(res, 409, { message: 'Head branch was modified. Review and try the merge again.' });
      this.count('merge');
      const merged = sha();
      this.branches.set(p.base, merged);
      Object.assign(p, { state: 'closed', merged_at: new Date().toISOString() });
      return json(res, 200, { sha: merged, merged: true });
    }
    return json(res, 404, { message: `Not Found: ${req.method} ${path}` });
  }
}

/* ----------------------------------------------------------------------------------------------- */

interface FakeDeployment {
  id: string;
  status: string;
  result: string;
  commit: string;
  createdAt: string;
  environmentId: string;
  serviceId: string;
  canRollback: boolean;
}

const PLAN_RANK = { FREE: 0, HOBBY: 1, PRO: 2 };

export class FakeRailway extends Fake {
  token = `rwy_${hex(20)}`;
  plan: keyof typeof PLAN_RANK = 'HOBBY';
  /** Mindesttarif, ab dem neue Projekte angelegt werden dürfen. */
  projectRequiresPlan: keyof typeof PLAN_RANK = 'FREE';
  projects: { id: string; name: string; workspaceId: string; environments: { id: string; name: string }[]; services: { id: string; name: string }[] }[] = [];
  variables = new Map<string, Record<string, string>>();
  deployments: FakeDeployment[] = [];
  serviceDomains = new Map<string, { id: string; domain: string }>();
  customDomains: { id: string; domain: string; serviceId: string; verified: boolean; token: string }[] = [];
  /** Ergebnis eines Deployments je Stand. */
  deployResult: (commit: string) => string = () => 'SUCCESS';
  /** Wird aufgerufen, sobald ein Stand in einer Umgebung live ist (auch nach dem Zurücksetzen). */
  onLive: (environmentName: string, commit: string) => void = () => undefined;

  private envName(id: string): string {
    return this.projects.flatMap((p) => p.environments).find((e) => e.id === id)?.name ?? '';
  }
  /** Fehlertext, mit dem der nächste Aufruf eines Vorgangs einmalig scheitert. */
  failOnce: Record<string, string> = {};
  /** Adresse, die der Anbieter einem Dienst je Umgebung zuteilt. */
  domainFor: (environmentName: string) => string = () => 'localhost';

  private gql(op: string, v: Record<string, any>): unknown {
    const fail = this.failOnce[op];
    if (fail) {
      delete this.failOnce[op];
      throw new Error(fail);
    }
    this.count(op);
    const edges = <T>(list: T[]) => ({ edges: list.map((node) => ({ node })) });
    const project = (id: string) => this.projects.find((p) => p.id === id);
    switch (op) {
      case 'Me':
        return { me: { workspaces: [{ id: 'ws-1', name: 'Arbeitsbereich', plan: this.plan }] } };
      case 'Projects':
        return { projects: edges(this.projects.map((p) => ({ id: p.id, name: p.name, workspaceId: p.workspaceId, deletedAt: null }))) };
      case 'Project': {
        const p = project(v.id);
        if (!p) throw new Error('Project not found');
        return { project: { id: p.id, name: p.name, workspaceId: p.workspaceId, deletedAt: null, subscriptionType: this.plan.toLowerCase(), environments: edges(p.environments), services: edges(p.services) } };
      }
      case 'ProjectCreate': {
        if (PLAN_RANK[this.plan] < PLAN_RANK[this.projectRequiresPlan]) throw new Error('Free plan resource provision limit exceeded. Please upgrade to provision more resources!');
        const p = { id: randomUUID(), name: v.input.name, workspaceId: v.input.workspaceId ?? 'ws-1', environments: [{ id: randomUUID(), name: v.input.defaultEnvironmentName ?? 'production' }], services: [] };
        this.projects.push(p);
        return { projectCreate: { id: p.id, name: p.name } };
      }
      case 'EnvironmentCreate': {
        const e = { id: randomUUID(), name: v.input.name };
        project(v.input.projectId)!.environments.push(e);
        return { environmentCreate: e };
      }
      case 'ServiceCreate': {
        const s = { id: randomUUID(), name: v.input.name };
        project(v.input.projectId)!.services.push(s);
        return { serviceCreate: s };
      }
      case 'Variables':
        return { variables: this.variables.get(`${v.environmentId}|${v.serviceId}`) ?? {} };
      case 'VariableCollectionUpsert': {
        const key = `${v.input.environmentId}|${v.input.serviceId}`;
        if (v.input.skipDeploys !== true) throw new Error('Test: Variablen müssen ohne Deployment gesetzt werden');
        this.variables.set(key, { ...this.variables.get(key), ...v.input.variables });
        return { variableCollectionUpsert: true };
      }
      case 'Deployments': {
        // Laufende Deployments erreichen beim nächsten Abruf ihr Ergebnis.
        for (const d of this.deployments.filter((x) => x.status === 'BUILDING')) this.settle(d);
        const list = this.deployments.filter((d) => d.environmentId === v.input.environmentId && d.serviceId === v.input.serviceId);
        return { deployments: edges(list.map((d) => ({ id: d.id, status: d.status, createdAt: d.createdAt, url: null, staticUrl: null, meta: { commitHash: d.commit }, canRollback: d.canRollback }))) };
      }
      case 'Deploy': {
        const d: FakeDeployment = { id: `dep-${this.deployments.length + 1}`, status: 'BUILDING', result: this.deployResult(v.commitSha), commit: v.commitSha, createdAt: new Date(Date.now() + this.deployments.length).toISOString(), environmentId: v.environmentId, serviceId: v.serviceId, canRollback: true };
        this.deployments.push(d);
        return { serviceInstanceDeployV2: d.id };
      }
      case 'DeploymentRollback': {
        const target = this.deployments.find((d) => d.id === v.id)!;
        for (const d of this.deployments.filter((x) => x.environmentId === target.environmentId && x.status === 'SUCCESS')) d.status = 'REMOVED';
        target.status = 'SUCCESS';
        this.onLive(this.envName(target.environmentId), target.commit);
        return { deploymentRollback: true };
      }
      case 'DeploymentLogs':
        return { deploymentLogs: [{ timestamp: '', message: 'Server gestartet', severity: 'info' }] };
      case 'BuildLogs':
        return { buildLogs: [{ timestamp: '', message: 'Build abgeschlossen', severity: 'info' }] };
      case 'Domains': {
        const own = this.serviceDomains.get(`${v.environmentId}|${v.serviceId}`);
        return {
          domains: {
            serviceDomains: own ? [own] : [],
            customDomains: this.customDomains
              .filter((c) => c.serviceId === v.serviceId)
              .map((c) => ({
                id: c.id,
                domain: c.domain,
                status: {
                  verified: c.verified,
                  verificationDnsHost: `_railway-verify.${c.domain}`,
                  verificationToken: c.token,
                  certificateStatus: c.verified ? 'CERTIFICATE_STATUS_TYPE_VALID' : 'CERTIFICATE_STATUS_TYPE_VALIDATING_OWNERSHIP',
                  dnsRecords: [{ recordType: 'DNS_RECORD_TYPE_CNAME', fqdn: c.domain, requiredValue: 'ziel.up.railway.app', purpose: 'DNS_RECORD_PURPOSE_TRAFFIC_ROUTE' }],
                },
              })),
          },
        };
      }
      case 'ServiceDomainCreate': {
        const envName = this.projects.flatMap((p) => p.environments).find((e) => e.id === v.input.environmentId)?.name ?? '';
        const d = { id: randomUUID(), domain: this.domainFor(envName) };
        this.serviceDomains.set(`${v.input.environmentId}|${v.input.serviceId}`, d);
        return { serviceDomainCreate: d };
      }
      case 'CustomDomainCreate': {
        const c = { id: randomUUID(), domain: v.input.domain, serviceId: v.input.serviceId, verified: false, token: hex(8) };
        this.customDomains.push(c);
        return { customDomainCreate: (this.gql('Domains', v.input) as any).domains.customDomains.find((x: any) => x.id === c.id) };
      }
      case 'WorkspaceBilling':
        return { workspace: { id: v.workspaceId, plan: this.plan, customer: { state: 'ACTIVE', isTrialing: false } } };
      default:
        throw new Error(`Test: unbekannter Vorgang ${op}`);
    }
  }

  private settle(d: FakeDeployment): void {
    d.status = d.result;
    if (d.result !== 'SUCCESS') return;
    for (const o of this.deployments) if (o !== d && o.environmentId === d.environmentId && o.status === 'SUCCESS') o.status = 'REMOVED';
    this.onLive(this.envName(d.environmentId), d.commit);
  }

  protected handle(req: IncomingMessage, res: ServerResponse, body: string, url: URL): void {
    if (url.pathname === '/graphql/v2') {
      if (bearer(req) !== this.token) return json(res, 200, { errors: [{ message: 'Not Authorized' }], data: null });
      const { query, variables } = JSON.parse(body) as { query: string; variables: Record<string, unknown> };
      try {
        return json(res, 200, { data: this.gql(/(?:query|mutation)\s+(\w+)/.exec(query)![1]!, variables) });
      } catch (err) {
        return json(res, 200, { errors: [{ message: (err as Error).message }], data: null });
      }
    }
    // Bedienoberfläche: Tarifseite mit kostenpflichtiger Schaltfläche.
    if (url.pathname === '/workspace/plans' && req.method === 'GET') {
      return html(
        res,
        200,
        `<h1>Plans</h1><p>Current plan: <b id="plan">${this.plan}</b></p>
         <section><h2>Hobby</h2><p>$5 / month</p>
           <form method="post" action="/workspace/plans/upgrade"><button type="submit" id="upgrade">Upgrade to Hobby</button></form></section>
         <section><h2>Docs</h2><a id="docs" href="/docs">Read the docs</a></section>`,
      );
    }
    if (url.pathname === '/workspace/plans/upgrade' && req.method === 'POST') {
      this.count('upgrade');
      this.plan = 'HOBBY';
      return redirect(res, '/workspace/plans');
    }
    if (url.pathname === '/docs') return html(res, 200, '<h1>Docs</h1>');
    return html(res, 404, 'not found');
  }
}

/* ----------------------------------------------------------------------------------------------- */

export class FakeResend extends Fake {
  adminKey = `re_${hex(14)}`;
  keys = new Map<string, { id: string; name: string; permission: string }>();
  emails = new Map<string, { id: string; to: string; from: string; idem: string | undefined }>();
  lastEvent = 'delivered';
  private sessions = new Set<string>();
  password = 'geheimes-kennwort';

  constructor() {
    super();
    this.keys.set(this.adminKey, { id: 'key-admin', name: 'admin', permission: 'full_access' });
  }

  private mint(name: string, permission: string): string {
    const token = `re_${hex(14)}`;
    this.keys.set(token, { id: randomUUID(), name, permission });
    this.count('api_key');
    return token;
  }

  protected handle(req: IncomingMessage, res: ServerResponse, body: string, url: URL): void {
    const path = url.pathname;
    if (path.startsWith('/dashboard')) return this.dashboard(req, res, body, path);
    if (!req.headers['user-agent']) return json(res, 403, { statusCode: 403, name: 'validation_error', message: 'error code: 1010' });
    const token = bearer(req);
    if (!token) return json(res, 401, { statusCode: 401, name: 'missing_api_key', message: 'Missing API Key' });
    const key = this.keys.get(token);
    const sending = path === '/emails' && req.method === 'POST';
    if (!key) return json(res, sending ? 401 : 400, { statusCode: sending ? 401 : 400, name: 'validation_error', message: 'API key is invalid' });
    if (!sending && key.permission !== 'full_access') return json(res, 401, { statusCode: 401, name: 'restricted_api_key', message: 'This API key is restricted to only send emails.' });
    if (path === '/domains') return json(res, 200, { object: 'list', data: [{ id: 'dom-1', name: 'beispiel.test', status: 'verified' }] });
    if (path === '/api-keys' && req.method === 'GET') return json(res, 200, { object: 'list', data: [...this.keys.values()].map((k) => ({ id: k.id, name: k.name })) });
    if (path === '/api-keys' && req.method === 'POST') {
      const input = JSON.parse(body) as { name: string; permission: string };
      const created = this.mint(input.name, input.permission);
      return json(res, 201, { id: this.keys.get(created)!.id, object: 'api_key', token: created });
    }
    if (sending) {
      const input = JSON.parse(body) as { to: string; from: string };
      const idem = req.headers['idempotency-key'] as string | undefined;
      const known = [...this.emails.values()].find((e) => idem && e.idem === idem);
      if (known) return json(res, 200, { id: known.id });
      const id = randomUUID();
      this.emails.set(id, { id, to: input.to, from: input.from, idem });
      this.count('email');
      return json(res, 200, { id });
    }
    const m = /^\/emails\/(.+)$/.exec(path);
    if (m && this.emails.has(m[1]!)) return json(res, 200, { id: m[1], last_event: this.lastEvent });
    return json(res, 404, { statusCode: 404, name: 'not_found', message: 'Not found' });
  }

  private dashboard(req: IncomingMessage, res: ServerResponse, body: string, path: string): void {
    const authed = this.sessions.has(cookie(req, 'rs') ?? '');
    if (path === '/dashboard/login') {
      if (req.method === 'GET') return html(res, 200, loginPage('/dashboard/login', 'Resend'));
      if (new URLSearchParams(body).get('password') !== this.password) return html(res, 401, loginPage('/dashboard/login', 'Resend'));
      const s = hex(8);
      this.sessions.add(s);
      return redirect(res, '/dashboard/api-keys', { 'set-cookie': `rs=${s}; Path=/; HttpOnly` });
    }
    if (!authed) return redirect(res, '/dashboard/login');
    if (path === '/dashboard/api-keys') return html(res, 200, '<h1>API Keys</h1><a href="/dashboard/api-keys/new">Create API Key</a>');
    if (path === '/dashboard/api-keys/new' && req.method === 'GET') {
      return html(
        res,
        200,
        `<h1>Add API Key</h1><form method="post" action="/dashboard/api-keys/new"><input name="name" placeholder="Your API Key name">
         <select name="permission"><option value="full_access">Full access</option><option value="sending_access">Sending access</option></select>
         <button type="submit">Add</button></form>`,
      );
    }
    if (path === '/dashboard/api-keys/new' && req.method === 'POST') {
      const form = new URLSearchParams(body);
      const token = this.mint(form.get('name') ?? '', form.get('permission') ?? '');
      // Der Anbieter zeigt den Schlüssel genau einmal.
      return html(res, 200, `<h1>View API Key</h1><input readonly value="${token}"><p>You can only see this key once.</p>`);
    }
    return html(res, 404, 'not found');
  }
}

/* ----------------------------------------------------------------------------------------------- */

export class FakeMeta extends Fake {
  appToken = `1234567890|${hex(12)}`;
  tokens = new Map<string, { valid: boolean; scopes: string[] }>();
  private sessions = new Set<string>();
  password = 'meta-kennwort';
  grantScopes = ['ads_read'];

  protected handle(req: IncomingMessage, res: ServerResponse, body: string, url: URL): void {
    const path = url.pathname;
    if (path.startsWith('/business')) return this.dashboard(req, res, body, path);
    const token = bearer(req);
    if (path === '/v27.0/debug_token') {
      if (token !== this.appToken) return json(res, 400, { error: { code: 190, message: 'Invalid OAuth access token.', type: 'OAuthException' } });
      const t = this.tokens.get(url.searchParams.get('input_token') ?? '');
      return json(res, 200, { data: { is_valid: Boolean(t?.valid), scopes: t?.scopes ?? [], type: 'SYSTEM_USER', app_id: '1234567890', expires_at: 0 } });
    }
    if (path === '/v27.0/me/adaccounts') {
      this.count('adaccounts');
      const t = this.tokens.get(token ?? '');
      if (!t?.valid) return json(res, 400, { error: { code: 190, message: 'Error validating access token.', type: 'OAuthException' } });
      if (!t.scopes.includes('ads_read')) return json(res, 403, { error: { code: 200, message: 'Ad account owner has NOT grant ads_management or ads_read permission', type: 'OAuthException' } });
      return json(res, 200, { data: [{ id: 'act_1', account_id: '1' }] });
    }
    return json(res, 404, { error: { code: 803, message: 'Unknown path', type: 'GraphMethodException' } });
  }

  private dashboard(req: IncomingMessage, res: ServerResponse, body: string, path: string): void {
    const authed = this.sessions.has(cookie(req, 'ms') ?? '');
    if (path === '/business/login') {
      if (req.method === 'GET') return html(res, 200, loginPage('/business/login', 'Meta Business'));
      if (new URLSearchParams(body).get('password') !== this.password) return html(res, 401, loginPage('/business/login', 'Meta Business'));
      const s = hex(8);
      this.sessions.add(s);
      return redirect(res, '/business/system-users', { 'set-cookie': `ms=${s}; Path=/; HttpOnly` });
    }
    if (!authed) return redirect(res, '/business/login');
    if (path === '/business/system-users' && req.method === 'GET') {
      return html(res, 200, '<h1>System users</h1><form method="post" action="/business/system-users/token"><label><input type="checkbox" name="ads_read" checked> ads_read</label><button type="submit">Generate token</button></form>');
    }
    if (path === '/business/system-users/token' && req.method === 'POST') {
      const token = `EAA${hex(20)}`;
      this.tokens.set(token, { valid: true, scopes: [...this.grantScopes] });
      this.count('token');
      return html(res, 200, `<h1>Token generated</h1><code id="token">${token}</code>`);
    }
    return html(res, 404, 'not found');
  }
}

/* ----------------------------------------------------------------------------------------------- */

let certificate: { key: string; cert: string } | undefined;

/** Selbst signiertes Zertifikat für die Testanwendung; in dieser Testdatei als vertrauenswürdig eingetragen. */
export function testCertificate(): { key: string; cert: string } {
  if (certificate) return certificate;
  const dir = mkdtempSync(join(tmpdir(), 'okun-cert-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'), '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' });
  certificate = { key: readFileSync(join(dir, 'key.pem'), 'utf8'), cert: readFileSync(join(dir, 'cert.pem'), 'utf8') };
  // Schlüssel und Zertifikat bleiben nur im Speicher dieses Prozesses.
  rmSync(dir, { recursive: true, force: true });
  return certificate;
}

export function trustTestCertificate(): void {
  tls.setDefaultCACertificates([...tls.getCACertificates('default'), testCertificate().cert]);
}

/** Die ausgelieferte Anwendung: HTTPS, Versionsangabe und ein fachlicher Endpunkt. */
export class FakeApp {
  server!: Server;
  url = '';
  version = 'nicht ausgeliefert';
  /** Stände, in denen der fachliche Endpunkt fehlerhaft ist. */
  broken = new Set<string>();
  /** Stände, in denen der fachliche Endpunkt ohne Fehlermeldung ein falsches Ergebnis liefert. */
  wrong = new Set<string>();
  requests = 0;

  async start(trusted = true): Promise<this> {
    const cert = testCertificate();
    this.server = createHttpsServer({ key: cert.key, cert: cert.cert }, (req, res) => {
      this.requests += 1;
      if (req.url === '/healthz') return json(res, 200, { status: 'ok', version: this.version });
      if (req.url === '/api/funktion') {
        if (this.broken.has(this.version)) return json(res, 500, { ok: false, fehler: 'Berechnung fehlgeschlagen' });
        return json(res, 200, { ok: true, ergebnis: this.wrong.has(this.version) ? 41 : 42 });
      }
      return json(res, 200, { name: 'Testanwendung' });
    });
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.url = `https://localhost:${(this.server.address() as AddressInfo).port}`;
    if (trusted) trustTestCertificate();
    return this;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((r) => this.server.close(r));
  }
}

/* ----------------------------------------------------------------------------------------------- */

/** Stellvertreter für Claude Code: legt je Lauf einen neuen Stand im Auftragsbranch an. */
export class FakeCodeRunner implements CodeRunner {
  readonly name = 'claude-code-nachbildung';
  runs: CodeTask[] = [];
  unavailable: string | null = null;
  fail: string | null = null;

  constructor(
    private readonly github: FakeGitHub,
    private readonly onCommit: (commit: string, task: CodeTask, run: number) => void = () => undefined,
  ) {}

  async unavailableReason(): Promise<string | null> {
    return this.unavailable;
  }

  async run(task: CodeTask): Promise<CodeResult> {
    this.runs.push(task);
    if (this.fail) return { status: 'failed', sessionId: 'sitzung-1', commit: null, changed: false, summary: '', costUsd: null, error: this.fail };
    const commit = this.github.commit(task.branch);
    this.onCommit(commit, task, this.runs.length);
    return { status: 'ok', sessionId: 'sitzung-1', commit, changed: true, summary: `Lauf ${this.runs.length} abgeschlossen.`, costUsd: 0.5 };
  }
}

export class FakeDns implements DnsLookup {
  records = new Map<string, string[]>();

  set(type: DnsRecordRequirement['type'], host: string, ...values: string[]): void {
    this.records.set(`${type} ${host}`, values);
  }

  async resolve(host: string, type: DnsRecordRequirement['type']): Promise<string[]> {
    return this.records.get(`${type} ${host}`) ?? [];
  }
}
