import { randomBytes, randomUUID } from 'node:crypto';
import net from 'node:net';
import { describe, expect, it } from 'vitest';
import { TestSite } from '../helpers/web.js';

/* Beenden und Neustart der Dienste (Spezifikation §10, Wiederanlauf): Ein Neustart darf nicht an Verbindungen
 * hängen, die ein Browser offen hält. Geprüft wird an echten Verbindungen ohne Browser, damit das Verhalten
 * der Gegenseite feststeht: Sie sendet nichts und schließt von sich aus nicht. */

interface Peer {
  socket: net.Socket;
  /** Erfüllt sich, sobald die Verbindung beendet ist – gleich von welcher Seite. */
  closed: Promise<void>;
  received(): string;
}

async function connect(port: number): Promise<Peer> {
  const socket = net.connect(port, '127.0.0.1');
  let text = '';
  socket.on('data', (chunk: Buffer) => {
    text += chunk.toString('latin1');
  });
  socket.on('error', () => undefined);
  const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  return { socket, closed, received: () => text };
}

async function waitFor(what: string, probe: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!probe()) {
    if (Date.now() > deadline) throw new Error(`Zeitüberschreitung: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('Beenden der Dienste', () => {
  it('wartet nicht auf Verbindungen ohne Anfrage und nicht auf eine Live-Ansicht, deren Gegenseite den Abschluss nicht bestätigt', async () => {
    const site = await new TestSite().start();
    const peers: Peer[] = [];
    try {
      const port = Number(new URL(site.base).port);

      // Eine Verbindung, über die nie eine Anfrage kommt (Browser öffnen solche auf Vorrat).
      const silent = await connect(port);
      peers.push(silent);

      // Eine Live-Ansicht, die verbunden bleibt und auf nichts antwortet – auch nicht auf den Abschluss des Servers.
      const client = await site.loggedIn('operator');
      const view = await connect(port);
      peers.push(view);
      const cookie = [...client.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
      view.socket.write(
        [
          `GET /live/${randomUUID()} HTTP/1.1`,
          `Host: 127.0.0.1:${port}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`,
          'Sec-WebSocket-Version: 13',
          `Origin: http://127.0.0.1:${port}`,
          `Cookie: ${cookie}`,
          '',
          '',
        ].join('\r\n'),
      );
      await waitFor('Aufbau der Live-Ansicht', () => view.received().startsWith('HTTP/1.1 101'));
      expect(site.service.web!.app.websocketServer.clients.size).toBe(1);

      const started = Date.now();
      await site.stopService();
      const seconds = (Date.now() - started) / 1000;
      // Frist für laufende Anfragen (3 s), danach werden offene Verbindungen getrennt. Ohne die Trennung
      // bliebe der Server bis zum Ende der Gegenseite offen.
      expect(seconds).toBeLessThan(10);
      await Promise.all(peers.map((p) => p.closed));
      expect(site.service.web!.app.server.listening).toBe(false);

      // Danach lassen sich die Dienste wieder starten und sind erreichbar.
      await site.boot();
      expect((await site.client().get('/healthz')).status).toBe(200);
    } finally {
      for (const p of peers) p.socket.destroy();
      await site.stop();
    }
  }, 60_000);
});
