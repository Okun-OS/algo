import { type Tone } from './html.js';

/** Anzeigetexte der Oberfläche. Die Entscheidungsausgaben sind ein Vorschlag (Spezifikation §5). */
export const DECISION_LABEL: Record<string, string> = {
  jetzt_testen: 'Jetzt testen',
  gezielt_vorbereiten: 'Gezielt vorbereiten',
  ausbauen: 'Ausbauen',
  zurueckstellen: 'Zurückstellen',
  nicht_bewertbar: 'Nicht bewertbar',
};

export const DECISION_TONE: Record<string, Tone> = {
  jetzt_testen: 'gut',
  gezielt_vorbereiten: 'info',
  ausbauen: 'gut',
  zurueckstellen: 'neutral',
  nicht_bewertbar: 'warn',
};

export const SUFFICIENCY_LABEL: Record<string, string> = { belastbar: 'belastbar', eingeschraenkt: 'eingeschränkt', nicht_belastbar: 'nicht belastbar' };
export const SUFFICIENCY_TONE: Record<string, Tone> = { belastbar: 'gut', eingeschraenkt: 'warn', nicht_belastbar: 'schlecht' };

export const TREND_LABEL: Record<string, string> = { steigend: 'steigend', stabil: 'stabil', fallend: 'fallend', unbekannt: 'unbekannt' };
/**
 * Die Stufe ergibt sich aus der Höhe des Anteils (und dem Abstand zum Höchststand), nicht aus seiner Richtung.
 * Die Regeldatei führt sie unter den Namen einer Lebensphase; angezeigt wird, was gemessen ist. Die Richtung steht im Trend.
 */
export const PHASE_LABEL: Record<string, string> = { entstehung: 'gering', wachstum: 'mittel', verbreitet: 'hoch', rueckgang: 'rückläufig', unbekannt: 'unbekannt' };

export const SIGNAL_LABEL: Record<string, string> = {
  feature_added: 'Merkmal neu',
  feature_removed: 'Merkmal entfallen',
  price_changed: 'Preis geändert',
  provider_new: 'Neuer Anbieter',
};

export const FETCH_STATUS_LABEL: Record<string, string> = {
  ok: 'geprüft, neuer Inhalt',
  unchanged: 'geprüft, unverändert',
  running: 'läuft',
  http_error: 'HTTP-Fehler',
  network_error: 'Netzwerkfehler',
  timeout: 'Zeitüberschreitung',
  robots_blocked: 'durch robots.txt ausgeschlossen',
  tdm_reserved: 'maschinelle Auswertung vorbehalten',
  too_large: 'Inhalt zu groß',
  unsupported_content: 'Inhalt nicht auswertbar',
  error: 'Fehler',
};

export const SOURCE_ROLE_LABEL: Record<string, string> = {
  home: 'Startseite',
  offer: 'Leistungen',
  pricing: 'Preise',
  product: 'Produkt',
  ads: 'Anzeigen',
  profile: 'Profil',
  feed: 'Verzeichnis/Suche',
  report: 'Bericht',
};

export const ORDER_STATUS_TONE: Record<string, Tone> = {
  draft: 'neutral',
  released: 'info',
  running: 'info',
  waiting_approval: 'warn',
  waiting_user: 'warn',
  blocked: 'schlecht',
  done: 'gut',
  cancelled: 'neutral',
};

export const STEP_STATUS_LABEL: Record<string, string> = {
  pending: 'offen',
  running: 'läuft',
  waiting_approval: 'wartet auf Freigabe',
  waiting_user: 'wartet auf Übernahme',
  done: 'erledigt',
  skipped: 'übersprungen',
  blocked: 'Hindernis',
  cancelled: 'abgebrochen',
};

export const STEP_STATUS_TONE: Record<string, Tone> = {
  pending: 'neutral',
  running: 'info',
  waiting_approval: 'warn',
  waiting_user: 'warn',
  done: 'gut',
  skipped: 'neutral',
  blocked: 'schlecht',
  cancelled: 'neutral',
};

export const ORDER_KIND_LABEL: Record<string, string> = { development: 'Entwicklung', setup: 'Einrichtung', bugfix: 'Fehlerbehebung' };
export const ORIGIN_LABEL: Record<string, string> = { direct: 'direkt angelegt', recommendation: 'aus Marktanalyse', qa: 'aus Prüfinstanz' };

export const HANDOVER_REASON_LABEL: Record<string, string> = {
  payment: 'Zahlung, Bestellung oder kostenpflichtiger Tarifwechsel',
  login: 'Anmeldung',
  two_factor: 'Zwei-Faktor-Bestätigung',
  permission: 'Rechtefreigabe',
  user_action: 'Schritt, den nur du ausführen kannst',
};

export const GAP_STATUS_LABEL: Record<string, string> = { open: 'offen', requested: 'angefordert', resolved: 'erledigt' };
