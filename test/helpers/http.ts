import http from 'node:http';
import { type AddressInfo } from 'node:net';

export interface Route {
  status?: number;
  headers?: Record<string, string>;
  body?: string;
}

export type RouteHandler = Route | ((req: http.IncomingMessage, body: string) => Route | Promise<Route>);

/** Kleiner lokaler HTTP-Server für Tests; Routen lassen sich zur Laufzeit ändern. */
export class TestServer {
  routes = new Map<string, RouteHandler>();
  requests: { method: string; path: string; headers: http.IncomingHttpHeaders; body: string }[] = [];
  private server: http.Server;
  url = '';

  constructor() {
    this.server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        void (async () => {
          const body = Buffer.concat(chunks).toString('utf8');
          const path = req.url ?? '/';
          this.requests.push({ method: req.method ?? 'GET', path, headers: req.headers, body });
          const handler = this.routes.get(`${req.method} ${path}`) ?? this.routes.get(path) ?? this.routes.get(path.split('?')[0]!);
          if (!handler) {
            res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
            return;
          }
          const route = typeof handler === 'function' ? await handler(req, body) : handler;
          res.writeHead(route.status ?? 200, { 'content-type': 'text/html; charset=utf-8', ...route.headers });
          res.end(route.body ?? '');
        })().catch((err) => {
          res.writeHead(500).end(String(err));
        });
      });
    });
  }

  async start(): Promise<this> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    const { port } = this.server.address() as AddressInfo;
    this.url = `http://127.0.0.1:${port}`;
    return this;
  }

  set(path: string, route: RouteHandler): void {
    this.routes.set(path, route);
  }

  page(path: string, bodyHtml: string, extra: Route = {}): void {
    this.routes.set(path, { ...extra, body: `<!doctype html><html><head><title>${path}</title></head><body>${bodyHtml}</body></html>` });
  }

  count(path: string): number {
    return this.requests.filter((r) => r.path === path).length;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.server.closeAllConnections();
      this.server.close(() => resolve());
    });
  }
}

/** Fülltext, damit Testseiten die Mindestlänge auswertbarer Seiten erreichen. */
export const FILLER =
  '<p>' +
  'Wir begleiten Unternehmen von der ersten Idee bis zum laufenden Betrieb und arbeiten dabei eng mit den Fachbereichen zusammen. '.repeat(4) +
  '</p>';
