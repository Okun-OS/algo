/**
 * robots.txt nach RFC 9309: Gruppen je User-Agent, Allow/Disallow mit * und $,
 * die längste passende Regel gewinnt (bei Gleichstand Allow).
 */

interface Rule {
  allow: boolean;
  pattern: string;
}

export interface RobotsPolicy {
  isAllowed(pathAndQuery: string): boolean;
  crawlDelaySeconds: number | null;
  /** Gesetzt, wenn robots.txt nicht abrufbar war (Netzfehler, 5xx): dann wird nichts abgerufen. */
  unavailable?: string;
}

const ALLOW_ALL: RobotsPolicy = { isAllowed: () => true, crawlDelaySeconds: null };
const DISALLOW_ALL: RobotsPolicy = { isAllowed: () => false, crawlDelaySeconds: null };

export function parseRobots(body: string, userAgentToken: string): RobotsPolicy {
  const token = userAgentToken.toLowerCase();
  const groups: { agents: string[]; rules: Rule[]; delay: number | null }[] = [];
  let current: (typeof groups)[number] | undefined;
  let lastWasAgent = false;

  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    const field = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    if (field === 'user-agent') {
      if (!current || !lastWasAgent) {
        current = { agents: [], rules: [], delay: null };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!current) continue;
    if (field === 'allow' || field === 'disallow') {
      if (value === '' && field === 'disallow') continue; // leeres Disallow erlaubt alles
      current.rules.push({ allow: field === 'allow', pattern: value });
    } else if (field === 'crawl-delay') {
      const n = Number(value);
      if (Number.isFinite(n) && n >= 0) current.delay = n;
    }
  }

  const specific = groups.filter((g) => g.agents.some((a) => a !== '*' && token.includes(a)));
  const chosen = specific.length > 0 ? specific : groups.filter((g) => g.agents.includes('*'));
  if (chosen.length === 0) return ALLOW_ALL;
  const rules = chosen.flatMap((g) => g.rules);
  const delay = chosen.map((g) => g.delay).find((d) => d !== null) ?? null;

  return {
    crawlDelaySeconds: delay,
    isAllowed(pathAndQuery: string): boolean {
      let best: Rule | undefined;
      for (const rule of rules) {
        if (!matches(rule.pattern, pathAndQuery)) continue;
        if (
          !best ||
          rule.pattern.length > best.pattern.length ||
          (rule.pattern.length === best.pattern.length && rule.allow && !best.allow)
        ) {
          best = rule;
        }
      }
      return best ? best.allow : true;
    },
  };
}

function matches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith('$');
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const re = new RegExp(
    '^' + body.split('*').map(escapeRegex).join('.*') + (anchored ? '$' : ''),
  );
  return re.test(path);
}

function escapeRegex(s: string): string {
  return s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
}

export type RobotsFetch = (url: string) => Promise<{ status: number; body: string } | null>;

/**
 * Hält robots.txt je Ursprung für begrenzte Zeit vor. Nicht erreichbare robots.txt
 * (Netzfehler, 5xx) wird konservativ als vollständiges Verbot gewertet, 4xx als Erlaubnis.
 */
export class RobotsCache {
  private cache = new Map<string, { policy: RobotsPolicy; expires: number }>();

  constructor(
    private fetchRobots: RobotsFetch,
    private userAgentToken: string,
    private ttlMs = 6 * 60 * 60 * 1000,
  ) {}

  async policyFor(url: URL): Promise<RobotsPolicy> {
    const origin = url.origin;
    const hit = this.cache.get(origin);
    if (hit && hit.expires > Date.now()) return hit.policy;
    let policy: RobotsPolicy;
    const res = await this.fetchRobots(`${origin}/robots.txt`).catch(() => null);
    if (!res) policy = { ...DISALLOW_ALL, unavailable: 'Host nicht erreichbar' };
    else if (res.status >= 500) policy = { ...DISALLOW_ALL, unavailable: `HTTP ${res.status}` };
    else if (res.status >= 400) policy = ALLOW_ALL;
    else policy = parseRobots(res.body, this.userAgentToken);
    // Eine Störung wird nur kurz vorgehalten, damit der nächste Abruf sie erneut prüft.
    this.cache.set(origin, { policy, expires: Date.now() + (policy.unavailable ? Math.min(this.ttlMs, 5 * 60 * 1000) : this.ttlMs) });
    return policy;
  }
}
