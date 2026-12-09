import { execFile } from 'node:child_process';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { type SecretValue, globalRedactor } from '../../util/redact.js';
import { type CodeResult, type CodeRunner, type CodeTask } from './types.js';

const run = promisify(execFile);

export interface AgentSdkRunnerOptions {
  /** Arbeitsverzeichnisse je Auftrag. */
  workDir: string;
  /**
   * Zugänge zum Zeitpunkt des Laufs: Anthropic-Schlüssel für Claude Code und Git-Zugang für Klonen
   * und Push des Auftragsbranches (nur für git, nie für Claude Code sichtbar).
   */
  secrets: () => Promise<{ anthropicApiKey: SecretValue | null; gitToken: SecretValue | null }>;
  gitBaseUrl?: string;
  maxTurns?: number;
  maxBudgetUsd?: number;
  authorName?: string;
  authorEmail?: string;
}

/**
 * Übergabe an Claude Code über das Agent SDK. Je Auftrag ein eigenes Arbeitsverzeichnis und ein
 * eigener Branch. Claude Code erhält weder den Git-Zugang noch Projektgeheimnisse: Seine Umgebung
 * besteht nur aus PATH, dem eigenen Konfigurationsverzeichnis und dem Anthropic-Schlüssel. Commit
 * und Push übernimmt der Leitagent nach dem Lauf.
 */
export class AgentSdkRunner implements CodeRunner {
  readonly name = 'claude-code-agent-sdk';

  constructor(private readonly opts: AgentSdkRunnerOptions) {}

  async unavailableReason(): Promise<string | null> {
    const { anthropicApiKey, gitToken } = await this.opts.secrets();
    if (!anthropicApiKey) return 'ANTHROPIC_API_KEY fehlt: Ohne ihn kann der Leitagent keinen Auftrag an Claude Code übergeben.';
    if (!gitToken) return 'Der Repository-Zugang (GITHUB_TOKEN in der geschützten Ablage) fehlt: Ohne ihn kann der Auftragsbranch nicht geklont und übertragen werden.';
    return null;
  }

  private gitToken: SecretValue | null = null;

  private gitEnv(): NodeJS.ProcessEnv {
    // Der Zugang reist als Git-Konfiguration über die Umgebung, nicht über Argumente oder die Adresse.
    const basic = Buffer.from(`x-access-token:${this.gitToken!.reveal()}`).toString('base64');
    return {
      PATH: process.env.PATH,
      HOME: this.opts.workDir,
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'http.extraheader',
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
    };
  }

  private async git(cwd: string, args: string[]): Promise<string> {
    try {
      return (await run('git', args, { cwd, env: this.gitEnv(), timeout: 180_000, maxBuffer: 8_000_000 })).stdout.trim();
    } catch (err) {
      throw new Error(`git ${args[0]} fehlgeschlagen: ${globalRedactor.redact(String((err as { stderr?: string }).stderr ?? err)).slice(0, 400)}`);
    }
  }

  async run(task: CodeTask): Promise<CodeResult> {
    const blocked = await this.unavailableReason();
    const secrets = await this.opts.secrets();
    this.gitToken = secrets.gitToken;
    if (blocked) return { status: 'failed', sessionId: task.resumeSessionId, commit: null, changed: false, summary: blocked, costUsd: null, error: blocked };
    const dir = join(this.opts.workDir, `auftrag-${task.orderNo}`);
    const repoDir = join(dir, 'repo');
    await mkdir(dir, { recursive: true });
    const remote = `${this.opts.gitBaseUrl ?? 'https://github.com'}/${task.repo}.git`;
    const exists = await stat(join(repoDir, '.git')).then(() => true, () => false);
    if (!exists) await this.git(dir, ['clone', '--no-tags', remote, 'repo']);
    await this.git(repoDir, ['fetch', 'origin', '--prune']);
    const remoteBranch = await this.git(repoDir, ['ls-remote', '--heads', 'origin', task.branch]);
    await this.git(repoDir, ['checkout', '-B', task.branch, remoteBranch ? `origin/${task.branch}` : `origin/${task.baseBranch}`]);
    const before = await this.git(repoDir, ['rev-parse', 'HEAD']);

    // Belege (z. B. Screenshots der Prüfinstanz) liegen neben dem Repository, damit sie nicht in den Commit geraten.
    const attachDir = join(dir, 'belege');
    await rm(attachDir, { recursive: true, force: true });
    const files: string[] = [];
    if (task.attachments?.length) {
      await mkdir(attachDir, { recursive: true });
      for (const a of task.attachments) {
        const file = join(attachDir, a.name.replace(/[^A-Za-z0-9._-]/g, '_'));
        await writeFile(file, a.data);
        files.push(file);
      }
    }
    const prompt = files.length ? `${task.prompt}\n\n## Belege\nScreenshots zum Befund liegen als Dateien bereit (nur lesen, nicht ins Repository übernehmen):\n${files.map((f) => `- ${f}`).join('\n')}` : task.prompt;

    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    let sessionId = task.resumeSessionId;
    let summary = '';
    let costUsd: number | null = null;
    let failure: string | undefined;
    try {
      for await (const msg of query({
        prompt,
        options: {
          cwd: repoDir,
          ...(files.length ? { additionalDirectories: [attachDir] } : {}),
          ...(task.resumeSessionId ? { resume: task.resumeSessionId } : {}),
          permissionMode: 'acceptEdits',
          disallowedTools: ['WebFetch', 'WebSearch', 'Bash(git push *)', 'Bash(git remote *)', 'Bash(curl *)', 'Bash(wget *)'],
          settingSources: ['project'],
          maxTurns: this.opts.maxTurns ?? 120,
          maxBudgetUsd: this.opts.maxBudgetUsd ?? 15,
          env: { PATH: process.env.PATH ?? '', HOME: dir, CLAUDE_CONFIG_DIR: join(dir, 'claude'), ANTHROPIC_API_KEY: secrets.anthropicApiKey!.reveal() },
        },
      })) {
        if (msg.type === 'system' && msg.subtype === 'init') sessionId = msg.session_id;
        if (msg.type === 'result') {
          sessionId = msg.session_id;
          costUsd = msg.total_cost_usd;
          if (msg.subtype === 'success') summary = msg.result;
          else failure = `Claude Code hat den Lauf nicht abgeschlossen (${msg.subtype}).`;
        }
      }
    } catch (err) {
      failure ??= `Claude Code ist abgebrochen: ${globalRedactor.redact(err instanceof Error ? err.message : String(err)).slice(0, 300)}`;
    }

    // Nicht festgeschriebene Änderungen übernimmt der Leitagent in einen Commit des Auftragsbranches.
    if ((await this.git(repoDir, ['status', '--porcelain'])) !== '') {
      await this.git(repoDir, ['add', '-A']);
      await this.git(repoDir, [
        '-c', `user.name=${this.opts.authorName ?? 'OKUN Leitagent'}`,
        '-c', `user.email=${this.opts.authorEmail ?? 'leitagent@localhost'}`,
        'commit', '-m', `Auftrag ${task.orderNo}: Umsetzung durch Claude Code`,
      ]);
    }
    const after = await this.git(repoDir, ['rev-parse', 'HEAD']);
    const changed = after !== before || !remoteBranch;
    if (changed) await this.git(repoDir, ['push', 'origin', `HEAD:refs/heads/${task.branch}`]);
    return {
      status: failure ? 'failed' : 'ok',
      sessionId,
      commit: after,
      changed: after !== before,
      summary: globalRedactor.redact(summary).slice(0, 4000),
      costUsd,
      error: failure,
    };
  }
}
