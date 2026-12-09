import { describe, expect, it } from 'vitest';
import { RobotsCache, parseRobots } from '../../src/radar/robots.js';

describe('robots.txt', () => {
  it('wählt die längste passende Regel, bei Gleichstand Allow', () => {
    const p = parseRobots('User-agent: *\nDisallow: /intern\nAllow: /intern/presse\nDisallow: /a\nAllow: /a', 'radar');
    expect(p.isAllowed('/')).toBe(true);
    expect(p.isAllowed('/intern/x')).toBe(false);
    expect(p.isAllowed('/intern/presse/2026')).toBe(true);
    expect(p.isAllowed('/a')).toBe(true);
  });

  it('unterstützt * und $', () => {
    const p = parseRobots('User-agent: *\nDisallow: /*.pdf$\nDisallow: /suche?*q=', 'radar');
    expect(p.isAllowed('/doc/preise.pdf')).toBe(false);
    expect(p.isAllowed('/doc/preise.pdf?x=1')).toBe(true);
    expect(p.isAllowed('/suche?lang=de&q=ki')).toBe(false);
  });

  it('bevorzugt die eigene Gruppe vor *', () => {
    const body = 'User-agent: *\nDisallow: /\n\nUser-agent: radar-test\nDisallow: /privat\nCrawl-delay: 7';
    const own = parseRobots(body, 'radar-test');
    expect(own.isAllowed('/angebot')).toBe(true);
    expect(own.isAllowed('/privat')).toBe(false);
    expect(own.crawlDelaySeconds).toBe(7);
    expect(parseRobots(body, 'anderer').isAllowed('/angebot')).toBe(false);
  });

  it('behandelt leeres Disallow als Erlaubnis', () => {
    expect(parseRobots('User-agent: *\nDisallow:', 'radar').isAllowed('/x')).toBe(true);
  });

  it('sperrt bei Serverfehlern und erlaubt bei fehlender Datei', async () => {
    const down = new RobotsCache(async () => ({ status: 503, body: '' }), 'radar');
    expect((await down.policyFor(new URL('https://a.example/x'))).isAllowed('/x')).toBe(false);
    const missing = new RobotsCache(async () => ({ status: 404, body: '' }), 'radar');
    expect((await missing.policyFor(new URL('https://b.example/x'))).isAllowed('/x')).toBe(true);
    const unreachable = new RobotsCache(async () => null, 'radar');
    expect((await unreachable.policyFor(new URL('https://c.example/x'))).isAllowed('/x')).toBe(false);
  });
});
