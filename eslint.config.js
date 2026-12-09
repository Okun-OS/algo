// Regelwerk für `npm run lint` (ESLint, Flat Config). Geprüft wird der Inhalt, nicht die Formatierung.
import js from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default defineConfig(
  // Erzeugtes, Laufzeitdaten und reale Stammdaten werden nicht geprüft.
  globalIgnores(['dist/', 'coverage/', 'node_modules/', 'var/', 'tmp/', 'daten/']),

  js.configs.recommended,
  tseslint.configs.recommended,

  {
    rules: {
      // Muster und Textbausteine enthalten bewusst besondere Leerzeichen (geschützte Leerzeichen in Preisen,
      // Zeichen ohne Breite, die aus abgerufenen Texten entfernt werden).
      'no-irregular-whitespace': ['error', { skipStrings: true, skipTemplates: true, skipRegExps: true, skipComments: true }],
      // Fehler werden an mehreren Stellen bewusst aus bereinigtem Text neu gebildet. Die ursprüngliche Ursache
      // anzuhängen, trüge ungeschwärzte Einzelheiten (z. B. Zugangswerte aus Meldungen von git) in Protokolle.
      'preserve-caught-error': 'off',
      // Quelltext aus Zeichenketten nur mit Begründung an der Stelle (siehe src/util/inpage.ts).
      'no-new-func': 'error',
      // Ungenutztes mit führendem Unterstrich ist Absicht (z. B. nicht benötigte Parameter).
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' }],
      // Hinweise statt Fehler: ohne Einfluss auf das Verhalten.
      'no-useless-escape': 'warn',
      'no-useless-assignment': 'warn',
    },
  },

  // Programm und Tests: wenige Regeln mit Typinformationen – sie finden vergessene `await` und
  // Zusagen (Promises) an Stellen, die nicht auf sie warten. Die übrigen typbasierten Regeln von
  // typescript-eslint sind nicht eingeschaltet.
  {
    files: ['src/**/*.ts', 'test/**/*.ts'],
    languageOptions: {
      globals: globals.node,
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/await-thenable': 'error',
      '@typescript-eslint/no-implied-eval': 'error',
    },
  },

  // Nachgebildete Anbieter der Simulation: Die Eingaben ihrer Schnittstellen sind bewusst untypisiert.
  {
    files: ['src/sim/**/*.ts'],
    rules: { '@typescript-eslint/no-explicit-any': 'off' },
  },

  // Skripte der Oberfläche laufen im Browser, ohne Module.
  {
    files: ['src/web/public/**/*.js'],
    languageOptions: { sourceType: 'script', globals: globals.browser },
  },

  // Werkzeuge und Konfiguration laufen in Node.
  {
    files: ['scripts/**/*.mjs', '*.config.js', '*.config.ts'],
    languageOptions: { globals: globals.node },
  },
);
