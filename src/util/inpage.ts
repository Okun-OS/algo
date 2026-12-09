/**
 * Verpackt eine Funktion für die Ausführung in einer Browser-Seite (Playwright `evaluate`).
 *
 * Werkzeuge, die TypeScript erst zur Laufzeit übersetzen (tsx/esbuild im Entwicklungsbetrieb), ergänzen
 * benannte Funktionen um den Hilfsaufruf `__name(…)`. In der Seite gibt es diesen Helfer nicht: Die
 * Auswertung bräche dort mit „__name is not defined“ ab. Die Hülle stellt ihn bereit, ohne der Seite
 * etwas Globales hinzuzufügen.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Funktionen mit beliebiger Signatur
export function inPage<F extends (...args: any[]) => unknown>(fn: F): F {
  // eslint-disable-next-line @typescript-eslint/no-implied-eval, no-new-func -- der Quelltext stammt aus diesem Programm, nie aus Eingaben
  return new Function('...args', `const __name = (f) => f; return (${fn.toString()})(...args);`) as F;
}
