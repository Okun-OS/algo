# Image für OKUN Intelligence: Oberfläche, Hintergrundaufgaben (Radar, Leitagent) und Prüfinstanz.
#
# Vorschlag für den Aufbau. Prüfstand: Die CI baut das Image bei jedem Push, startet es mit Datenbank und
# Migration und lässt die Prüfinstanz darin den Prüfkatalog ausführen (Aufgabe „image“ in
# .github/workflows/ci.yml). Auf einer Hosting-Plattform lief das Image noch nicht.
#
# Aufbau des Images
#   /app/dist                      übersetztes Programm (npm run build)
#   /app/migrations, rules, qa     Migrationen, Regelwerke, Prüfkataloge – das Programm sucht sie neben dist/
#   /ms-playwright                 Chromium in der Fassung, die zur eingebundenen Playwright-Version gehört
#   /usr/local/bin/okun-chromium   Hülle, über die jeder Browser startet (OKUN_CHROMIUM_PATH, Begründung unten)
#   /data                          Laufzeitdaten (OKUN_DATA_DIR): Browser-Profile, Arbeitsverzeichnisse der Aufträge
#
# Ohne weitere Angabe startet die Oberfläche mit Hintergrundaufgaben. Andere Befehle als Argumente:
#   docker run … <image> node dist/cli.js migrate
#   docker run … <image> node dist/cli.js qa dienst
# Das Programm migriert nicht von selbst: „migrate“ läuft vor jedem Start einer neuen Version.

ARG NODE_IMAGE=node:22-bookworm-slim

# --- Abhängigkeiten für den Betrieb (ohne Entwicklungswerkzeuge) ---------------------------------------
FROM ${NODE_IMAGE} AS deps
WORKDIR /app
COPY package.json package-lock.json ./
# Das Agent-SDK (Claude Code) bringt sein Programm in zwei Fassungen mit, npm installiert unter Linux beide.
# Debian arbeitet mit glibc; die Fassung für musl (rund 400 MB) wird nicht gebraucht.
RUN npm ci --omit=dev --no-audit --no-fund \
 && rm -rf node_modules/@anthropic-ai/claude-agent-sdk-linux-*-musl

# --- Übersetzen --------------------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY scripts ./scripts
COPY src ./src
# Der Build prüft, dass Migrationen, Regelwerke und Prüfkataloge neben dist/ liegen.
COPY migrations ./migrations
COPY rules ./rules
COPY qa ./qa
RUN npm run build

# --- Betrieb -----------------------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    OKUN_DATA_DIR=/data
WORKDIR /app

# git: Der Leitagent klont die Repositories der Aufträge und überträgt die Auftragsbranches.
# openssl: Testzertifikate der Simulation (nur außerhalb der Produktion).
# tini: erster Prozess im Container – reicht Signale weiter und räumt beendete Browser-Prozesse ab.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git openssl tini \
 && rm -rf /var/lib/apt/lists/*

COPY package.json ./
COPY --from=deps /app/node_modules ./node_modules

# Chromium samt Systembibliotheken und Schriften. Installiert wird über die eingebundene Playwright-Version,
# damit Browser und Bibliothek zusammenpassen.
RUN ./node_modules/.bin/playwright install --with-deps chromium \
 && rm -rf /var/lib/apt/lists/*

# Container-Laufzeiten sperren in der Regel die Namensräume, die Chromium für seine eigene Sandbox braucht;
# der Browser des Leitagenten startet dann als Nicht-root-Nutzer nicht. Die Hülle startet Chromium deshalb
# ohne eigene Sandbox und ohne /dev/shm (in Containern oft nur 64 MB groß). Die Abschottung leistet der
# Container, der Prozess läuft nicht als root. Offene Entscheidung dazu: docs/OFFENE_PUNKTE.md.
# Die letzte Zeile startet den Browser einmal: Fehlt eine Systembibliothek, scheitert schon der Build.
RUN chromium="$(node -e "process.stdout.write(require('playwright').chromium.executablePath())")" \
 && test -x "$chromium" \
 && printf '#!/bin/sh\nexec "%s" --no-sandbox --disable-dev-shm-usage "$@"\n' "$chromium" > /usr/local/bin/okun-chromium \
 && chmod 0755 /usr/local/bin/okun-chromium \
 && timeout 120 /usr/local/bin/okun-chromium --headless --dump-dom about:blank > /dev/null
ENV OKUN_CHROMIUM_PATH=/usr/local/bin/okun-chromium

COPY --from=build /app/dist ./dist
COPY migrations ./migrations
COPY rules ./rules
COPY qa ./qa

# Das Programm schreibt nur in das Datenverzeichnis. Die letzte Zeile prüft ohne Datenbank, dass es mit den
# Abhängigkeiten für den Betrieb startet und das mitgelieferte Regelwerk gültig ist.
RUN mkdir -p /data \
 && chown node:node /data \
 && DATABASE_URL=postgres://unbenutzt@127.0.0.1:1/unbenutzt node dist/cli.js regeln pruefen > /dev/null

USER node

# Version dieser Auslieferung (Commit). Die Prüfinstanz erkennt daran eine neue Veröffentlichung (/healthz).
# Reihenfolge: --build-arg OKUN_VERSION, sonst der Commit, den Railway beim Bauen mitgibt, sonst „dev“.
# Steht am Ende, damit die Schichten davor im Zwischenspeicher bleiben.
ARG OKUN_VERSION
ARG RAILWAY_GIT_COMMIT_SHA
ENV OKUN_VERSION=${OKUN_VERSION:-${RAILWAY_GIT_COMMIT_SHA:-dev}}

EXPOSE 8080

# Nur für den Dienst mit Oberfläche sinnvoll; Dienste ohne Oberfläche (Prüfinstanz) schalten die Prüfung ab.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then((r)=>process.exit(r.ok?0:1),()=>process.exit(1))"]

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/cli.js", "serve", "--mit-worker"]
# Offene Entscheidung (docs/OFFENE_PUNKTE.md): Kennt die Plattform keinen Befehl vor dem Start, kann der
# Container stattdessen selbst migrieren – gleichzeitige Starts schützt eine Sperre in der Datenbank:
# CMD ["sh", "-c", "node dist/cli.js migrate && exec node dist/cli.js serve --mit-worker"]
