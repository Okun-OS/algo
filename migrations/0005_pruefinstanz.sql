-- Prüfinstanz (§11): angeforderte Läufe, Umfang, Bezug zum Auftrag, Befunde mit Einzelheiten

alter table qa_run drop constraint qa_run_status_check;
alter table qa_run add constraint qa_run_status_check check (status in ('queued', 'running', 'passed', 'failed', 'error'));
alter table qa_run alter column status set default 'queued';

-- Umfang: rauchtest (kritische Fälle), vollstaendig (alle Fälle) oder auswahl (ausdrücklich genannte Fälle)
alter table qa_run add column scope text not null default 'vollstaendig' check (scope in ('rauchtest', 'vollstaendig', 'auswahl'));
alter table qa_run add column cases jsonb;
-- Erneute Prüfung für einen Auftrag des Leitagenten
alter table qa_run add column order_id uuid references orders (id) on delete set null;
alter table qa_run add column requested_by text not null default 'pruefinstanz';
alter table qa_run add column requested_at timestamptz not null default now();
alter table qa_run add column error text;
alter table qa_run alter column started_at drop not null;
alter table qa_run alter column started_at drop default;
create index qa_run_target on qa_run (target, env, requested_at desc);
create index qa_run_order on qa_run (order_id) where order_id is not null;

alter table qa_result add column title text not null default '';
alter table qa_result add column function_keys jsonb not null default '[]';
alter table qa_result add column unstable boolean not null default false;
create index qa_artifact_result on qa_artifact (result_id);
alter table qa_artifact add column name text not null default '';

alter table qa_finding add column env text;
alter table qa_finding add column signature text not null default '';
alter table qa_finding add column detail jsonb not null default '{}';
alter table qa_finding add column fixed_at timestamptz;
create index qa_finding_open on qa_finding (target, status, last_seen_at desc);

-- Referenzansichten gelten je Umgebung (Kopfzeile und Hinweise unterscheiden sich zwischen Abnahme und Produktion).
alter table qa_reference add column env text not null default 'production' check (env in ('acceptance', 'production', 'local'));
drop index qa_reference_approved;
create unique index qa_reference_approved on qa_reference (target, env, case_id, shot, viewport, browser)
  where status = 'approved';
-- Höchstens ein Vorschlag je Referenzansicht; ein neuer Vorschlag ersetzt den alten.
create unique index qa_reference_proposed on qa_reference (target, env, case_id, shot, viewport, browser)
  where status = 'proposed';
alter table qa_reference add column width int not null default 0;
alter table qa_reference add column height int not null default 0;
-- Vorschlag aus einem Lauf: Anteil abweichender Bildpunkte und Bild der Abweichungen gegenüber der bisherigen Referenz
alter table qa_reference add column ratio double precision;
alter table qa_reference add column diff bytea;
alter table qa_reference add column run_id uuid references qa_run (id) on delete set null;
