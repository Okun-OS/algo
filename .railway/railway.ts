/* Vorschlag: die Railway-Umgebung von OKUN Intelligence als Code („Infrastructure as Code“).
 *
 * Stand der Prüfung (Dezember 2026)
 * - Railway bezeichnet die bisherigen Konfigurationsdateien (railway.json, railway.toml) als veraltet; laut
 *   Dokumentation werden sie ab dem 1. Januar 2027 nicht mehr gelesen. Deshalb gibt es hier keine solche Datei.
 * - Ort, Aufbau und Namen dieser Datei folgen der Dokumentation (docs.railway.com/infrastructure-as-code) und
 *   den Typen des Pakets „railway“ in Version 3.21.0; gegen diese Typen ist die Datei geprüft.
 * - Nicht geprüft ist die Anwendung auf ein echtes Railway-Projekt: In der Entwicklungsumgebung gab es dafür
 *   keinen Zugang. Das Paket nennt diese Schnittstelle selbst noch experimentell.
 *
 * Verwendung (Railway CLI ab 5.42.1)
 *   npm install -D railway       einmalig: Bausteine und Typen für diese Datei
 *   railway login && railway link
 *   railway config plan          zeigt die Änderungen, ohne etwas zu ändern – zuerst lesen
 *   railway config apply         wendet sie nach Rückfrage an
 * Railway liest diese Datei nicht von selbst: Es ändert sich nur, was „railway config apply“ anwendet. Jede
 * Railway-Umgebung (Abnahme, Produktion) wird einzeln verknüpft und angewendet.
 *
 * Von Hand in Railway einzutragen – Geheimnisse stehen nie in dieser Datei
 * - Gemeinsame Variablen des Projekts, je Umgebung:
 *     OKUN_BASE_URL    öffentliche Adresse der Oberfläche (https://…)
 *     OKUN_VAULT_KEY   Hauptschlüssel der geschützten Ablage (32 Byte, base64), als versiegelte Variable
 * - Am Dienst „web“, soweit gebraucht: OKUN_ADMIN_EMAIL und OKUN_ADMIN_PASSWORD (nur für den ersten Start),
 *   ANTHROPIC_API_KEY, BRAVE_SEARCH_API_KEY, OKUN_CONTACT, OKUN_RADAR_USER_AGENT, OKUN_WAYBACK.
 *   Diese Namen stehen unten unter „ignore“: Die Datei lässt sie unverändert.
 * - Die öffentliche Adresse (Railway-Domain oder eigene Domain) des Dienstes „web“.
 *
 * Offene Entscheidungen (docs/OFFENE_PUNKTE.md)
 * - Zweig, aus dem veröffentlicht wird (unten angenommen: main).
 * - Dauerhafter Speicher für /data. Ohne ihn gehen bei jeder Veröffentlichung die Arbeitsverzeichnisse
 *   laufender Aufträge verloren. Mit ihm ist der Dienst laut Dokumentation bei jeder Veröffentlichung kurz
 *   nicht erreichbar, und für Images, die nicht als root laufen, nennt sie RAILWAY_RUN_UID=0 als Abhilfe
 *   gegen fehlende Schreibrechte – der Prozess liefe dann als root.
 * - Migration, wenn der Leitagent selbst ausliefert: Er setzt bisher keinen Befehl vor dem Start; der
 *   Befehl „preDeploy“ unten gilt nur für Dienste, auf die diese Datei angewendet wurde.
 */
import { database, defineRailway, github, project, service } from 'railway/iac';

/** Repository und Zweig, aus dem Railway baut. */
const REPOSITORY = 'Okun-OS/algo';
const BRANCH = 'main';

/** Vor jedem Start einer neuen Version; gleichzeitige Aufrufe sind durch eine Sperre in der Datenbank geschützt. */
const MIGRATE = 'node dist/cli.js migrate';

export default defineRailway((ctx) => {
  // Die Railway-Umgebung „production“ ist die Live-Instanz, jede andere eine Abnahme-Instanz.
  const okunEnv = ctx.isEnvironment('production') ? 'production' : 'acceptance';

  const source = github(REPOSITORY, { branch: BRANCH });

  // Gebaut wird mit dem Dockerfile im Wurzelverzeichnis: Es bringt Chromium samt Systembibliotheken mit und
  // übernimmt den Commit, den Railway beim Bauen mitgibt, als OKUN_VERSION (daran erkennt die Prüfinstanz
  // eine neue Veröffentlichung).
  const build = { builder: 'DOCKERFILE', dockerfilePath: 'Dockerfile' } as const;

  // Beim Anhalten erhalten laufende Anfragen und Hintergrundaufgaben zusammen bis zu rund elf Sekunden; erst
  // danach darf Railway den Prozess hart beenden.
  const deploy = { restartPolicyType: 'ON_FAILURE', restartPolicyMaxRetries: 10, drainingSeconds: 30 } as const;

  // PostgreSQL 16 wie in Entwicklung, Tests und docker-compose.yml. Der Baustein postgres() legt in der
  // geprüften Fassung des Pakets PostgreSQL 18 an; bis auf das Image entsprechen die Angaben hier seinen Vorgaben.
  const db = database('postgres', 'postgres', {
    image: 'ghcr.io/railwayapp-templates/postgres-ssl:16',
    output: 'DATABASE_URL',
    defaultMountPath: '/var/lib/postgresql/data',
  });

  const env = {
    NODE_ENV: 'production',
    OKUN_ENV: okunEnv,
    DATABASE_URL: db.env.DATABASE_URL,
    OKUN_BASE_URL: ctx.shared.OKUN_BASE_URL,
    OKUN_VAULT_KEY: ctx.shared.OKUN_VAULT_KEY,
  };

  // Oberfläche mit Hintergrundaufgaben (Radar, Leitagent). Ohne eigenen Startbefehl gilt der des Images:
  // node dist/cli.js serve --mit-worker.
  const web = service('web', {
    source,
    build,
    deploy,
    preDeploy: MIGRATE,
    healthcheck: '/healthz',
    env,
  });

  // Prüfinstanz als eigener Dienst: ohne Oberfläche, ohne öffentliche Adresse, ohne Erreichbarkeitsprüfung.
  // Railway ersetzt mit dem Startbefehl den Einstiegspunkt des Images; deshalb steht tini hier ausdrücklich.
  const pruefinstanz = service('pruefinstanz', {
    source,
    build,
    deploy,
    preDeploy: MIGRATE,
    start: '/usr/bin/tini -- node dist/cli.js qa dienst',
    env,
  });

  // Der Name ist nur eine Bezeichnung: Welches Railway-Projekt gemeint ist, bestimmt „railway link“.
  return project('okun-intelligence', {
    resources: [db, web, pruefinstanz],
    variables: {
      ignore: ['OKUN_ADMIN_EMAIL', 'OKUN_ADMIN_PASSWORD', 'ANTHROPIC_API_KEY', 'BRAVE_SEARCH_API_KEY', 'OKUN_CONTACT', 'OKUN_RADAR_USER_AGENT', 'OKUN_WAYBACK'],
    },
  });
});
