-- Leitagent: Zusatzangaben zur Übergabe (Anleitung, erwarteter Zugang, zu setzende Einträge),
-- Zähler der Nachbesserungen und Abschlussbericht je Auftrag.
alter table handover add column detail jsonb not null default '{}';
alter table orders add column fix_attempts int not null default 0;
alter table orders add column report jsonb;
alter table orders add column qa_finding_id uuid;
-- Höchstens eine offene Übergabe je Schritt: Neustarts erzeugen keinen zweiten Übergabepunkt.
create unique index handover_open_per_step on handover (step_id) where status in ('open', 'user_controlling');
-- Höchstens eine offene Freigabe je Schritt.
create unique index approval_pending_per_step on approval (step_id) where status = 'pending';
-- Höchstens eine laufende Browser-Sitzung je Auftrag.
create unique index browser_session_live_per_order on browser_session (order_id) where status in ('starting', 'live');
-- Weckruf für einen gerade laufenden Job: Er wird nach seinem Ende zu diesem Zeitpunkt erneut ausgeführt.
alter table job add column again_at timestamptz;
