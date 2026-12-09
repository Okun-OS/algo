#!/usr/bin/env node
/* Zweiter Schritt von `npm run build`: ergänzt die Ausgabe des Übersetzers (dist/) um alles, was das
 * Programm zur Laufzeit braucht und was der Übersetzer nicht ausgibt.
 *
 * - Die Dateien der Oberfläche (src/web/public) liest das Programm neben der eigenen Datei: Sie werden
 *   nach dist/web/public kopiert.
 * - Migrationen, Bewertungsregeln und Prüfkataloge sucht das Programm eine Ebene über dist/ (migrations/,
 *   rules/, qa/). Sie werden nicht kopiert, müssen aber neben dist/ liegen – auch in einem Image oder
 *   Archiv. Fehlt eines davon, bricht der Build mit einer klaren Meldung ab, statt erst beim Start. */
import { chmod, cp, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
const rel = (file) => path.relative(root, file) || '.';

const fail = (message) => {
  process.stderr.write(`Build unvollständig: ${message}\n`);
  process.exit(1);
};

const isFile = (file) =>
  stat(file).then(
    (s) => s.isFile(),
    () => false,
  );
const isDir = (dir) =>
  stat(dir).then(
    (s) => s.isDirectory(),
    () => false,
  );

if (!(await isFile(path.join(dist, 'cli.js')))) fail('dist/cli.js fehlt. Zuerst übersetzen: tsc -p tsconfig.build.json (oder npm run build).');

// 1. Dateien der Oberfläche. Das Ziel wird neu angelegt, damit entfernte Dateien nicht liegen bleiben.
const publicSource = path.join(root, 'src', 'web', 'public');
const publicTarget = path.join(dist, 'web', 'public');
if (!(await isDir(publicSource))) fail(`${rel(publicSource)} fehlt.`);
await rm(publicTarget, { recursive: true, force: true });
await cp(publicSource, publicTarget, { recursive: true });
const copied = await readdir(publicTarget);
if (copied.length === 0) fail(`${rel(publicSource)} ist leer.`);

// 2. Verzeichnisse, die das Programm relativ zu dist/ erwartet.
const required = [
  ['migrations', (name) => name.endsWith('.sql'), 'Migrationen (*.sql)'],
  ['rules', (name) => /^okun-regeln-\d+\.\d+\.\d+\.yaml$/.test(name), 'Bewertungsregeln (okun-regeln-<version>.yaml)'],
  ['qa', () => true, 'Prüfkataloge (ein Verzeichnis je Ziel)'],
];
for (const [name, matches, what] of required) {
  const dir = path.join(root, name);
  const entries = (await isDir(dir)) ? (await readdir(dir)).filter(matches) : [];
  if (entries.length === 0) fail(`${name}/ fehlt neben dist/ oder enthält keine ${what}.`);
}

// 3. Die Kommandozeile ist als ausführbare Datei eingetragen (package.json: bin).
await chmod(path.join(dist, 'cli.js'), 0o755);

process.stdout.write(`Build ergänzt: ${copied.length} Dateien der Oberfläche nach ${rel(publicTarget)} kopiert; migrations/, rules/ und qa/ liegen neben dist/.\n`);
