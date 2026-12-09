import { type SecretValue } from '../../util/redact.js';
import { AGENT_USER_AGENT, asArray, asRecord, asString, call } from './http.js';
import { type GitChecks, type GitHost, ProviderError, type PullRequest } from './types.js';

/** GitHub über die REST-Schnittstelle: Auftragsbranch, Pull Request, Prüfungen, Zusammenführung. */
export class GitHubHost implements GitHost {
  readonly name = 'github';
  private readonly fetchImpl: typeof fetch;
  private readonly baseUrl: string;

  constructor(private readonly opts: { token: SecretValue; fetchImpl?: typeof fetch; baseUrl?: string }) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.baseUrl = opts.baseUrl ?? 'https://api.github.com';
  }

  private async request(operation: string, method: string, path: string, body?: unknown) {
    const reply = await call(this.fetchImpl, 'GitHub', operation, `${this.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.opts.token.reveal()}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': AGENT_USER_AGENT,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (reply.status === 401) throw new ProviderError('GitHub', 'auth', `GitHub: ${operation} abgelehnt (Zugang ungültig).`);
    if (reply.status === 403) throw new ProviderError('GitHub', 'permission', `GitHub: ${operation} abgelehnt (Recht fehlt: ${(asString(asRecord(reply.json).message) ?? '').slice(0, 200)}).`);
    return reply;
  }

  private fail(operation: string, status: number, json: unknown): never {
    throw new ProviderError('GitHub', status === 404 ? 'not_found' : 'invalid', `GitHub: ${operation} abgelehnt (HTTP ${status}: ${(asString(asRecord(json).message) ?? '').slice(0, 200)})`);
  }

  async getBranch(repo: string, branch: string): Promise<{ sha: string } | null> {
    const reply = await this.request('Branch lesen', 'GET', `/repos/${repo}/git/ref/heads/${encodeURIComponent(branch).replace(/%2F/g, '/')}`);
    if (reply.status === 404) return null;
    if (reply.status !== 200) this.fail('Branch lesen', reply.status, reply.json);
    const sha = asString(asRecord(asRecord(reply.json).object).sha);
    return sha ? { sha } : null;
  }

  async createBranch(repo: string, branch: string, fromSha: string): Promise<void> {
    const reply = await this.request('Branch anlegen', 'POST', `/repos/${repo}/git/refs`, { ref: `refs/heads/${branch}`, sha: fromSha });
    // 422: Der Branch besteht bereits (z. B. nach einem Neustart) – kein Fehler.
    if (reply.status !== 201 && reply.status !== 422) this.fail('Branch anlegen', reply.status, reply.json);
  }

  private pull(raw: unknown): PullRequest {
    const p = asRecord(raw);
    return { number: Number(p.number), url: String(p.html_url), state: p.state === 'open' ? 'open' : 'closed', merged: Boolean(p.merged_at), headSha: String(asRecord(p.head).sha) };
  }

  async findPullRequest(repo: string, head: string): Promise<PullRequest | null> {
    const owner = repo.split('/')[0]!;
    const reply = await this.request('Pull Request suchen', 'GET', `/repos/${repo}/pulls?state=all&head=${encodeURIComponent(`${owner}:${head}`)}&per_page=20`);
    if (reply.status !== 200) this.fail('Pull Request suchen', reply.status, reply.json);
    const all = asArray(reply.json).map((p) => this.pull(p));
    return all.find((p) => p.state === 'open') ?? all.find((p) => p.merged) ?? null;
  }

  async createPullRequest(repo: string, input: { head: string; base: string; title: string; body: string }): Promise<PullRequest> {
    const reply = await this.request('Pull Request anlegen', 'POST', `/repos/${repo}/pulls`, input);
    if (reply.status !== 201) this.fail('Pull Request anlegen', reply.status, reply.json);
    return this.pull(reply.json);
  }

  async checks(repo: string, sha: string): Promise<GitChecks> {
    const runs = await this.request('Prüfungen lesen', 'GET', `/repos/${repo}/commits/${sha}/check-runs?per_page=100`);
    if (runs.status !== 200) this.fail('Prüfungen lesen', runs.status, runs.json);
    const details: GitChecks['details'] = asArray(asRecord(runs.json).check_runs).map((r) => {
      const c = asRecord(r);
      return { name: String(c.name), status: String(c.status), conclusion: asString(c.conclusion), url: asString(c.html_url) };
    });
    const combined = await this.request('Status lesen', 'GET', `/repos/${repo}/commits/${sha}/status`);
    if (combined.status === 200) {
      for (const s of asArray(asRecord(combined.json).statuses)) {
        const c = asRecord(s);
        const state = String(c.state);
        details.push({ name: String(c.context), status: state === 'pending' ? 'in_progress' : 'completed', conclusion: state === 'pending' ? null : state, url: asString(c.target_url) });
      }
    }
    if (details.length === 0) return { state: 'none', failing: [], details };
    const good = new Set(['success', 'neutral', 'skipped']);
    const failing = details.filter((d) => d.status === 'completed' && !good.has(d.conclusion ?? '')).map((d) => d.name);
    if (failing.length > 0) return { state: 'failure', failing, details };
    return { state: details.some((d) => d.status !== 'completed') ? 'pending' : 'success', failing, details };
  }

  async mergePullRequest(repo: string, number: number, headSha: string): Promise<{ sha: string }> {
    // „sha“ bindet die Zusammenführung an den freigegebenen Stand: Ein inzwischen geänderter Branch wird abgelehnt.
    const reply = await this.request('Pull Request zusammenführen', 'PUT', `/repos/${repo}/pulls/${number}/merge`, { sha: headSha, merge_method: 'squash' });
    const sha = asString(asRecord(reply.json).sha);
    if (reply.status !== 200 || !sha) this.fail('Pull Request zusammenführen', reply.status, reply.json);
    return { sha };
  }
}
