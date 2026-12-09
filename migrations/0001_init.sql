-- OKUN Intelligence – Grundschema
-- Konvention: Zeitpunkte als timestamptz (UTC). "available_at" ist der früheste
-- Zeitpunkt, zu dem eine Information bekannt sein konnte; Stichtagsbewertungen
-- (Rücktests) verwenden ausschließlich Zeilen mit available_at <= Stichtag.

------------------------------------------------------------------------------
-- Nutzer, Sitzungen, Protokoll
------------------------------------------------------------------------------
create table app_user (
  id              uuid primary key default gen_random_uuid(),
  email           text not null unique,
  display_name    text not null,
  role            text not null check (role in ('admin', 'operator', 'viewer')),
  password_hash   text not null,
  is_test_account boolean not null default false,
  disabled_at     timestamptz,
  created_at      timestamptz not null default now()
);

create table app_session (
  id           text primary key,
  user_id      uuid not null references app_user (id) on delete cascade,
  csrf_secret  text not null,
  created_at   timestamptz not null default now(),
  expires_at   timestamptz not null,
  last_seen_at timestamptz not null default now()
);

create table audit_event (
  id           bigserial primary key,
  at           timestamptz not null default now(),
  actor        text not null,
  action       text not null,
  subject_type text,
  subject_id   text,
  detail       jsonb not null default '{}'
);
create index audit_event_subject on audit_event (subject_type, subject_id, at desc);

------------------------------------------------------------------------------
-- Aufgabenwarteschlange (dauerhaft, wiederanlauffähig)
------------------------------------------------------------------------------
create table job (
  id           bigserial primary key,
  kind         text not null,
  payload      jsonb not null default '{}',
  dedupe_key   text,
  run_at       timestamptz not null default now(),
  status       text not null default 'queued'
               check (status in ('queued', 'running', 'done', 'failed', 'dead')),
  attempts     int not null default 0,
  max_attempts int not null default 5,
  locked_by    text,
  locked_until timestamptz,
  last_error   text,
  created_at   timestamptz not null default now(),
  finished_at  timestamptz
);
create unique index job_dedupe on job (dedupe_key) where status in ('queued', 'running');
create index job_ready on job (run_at) where status = 'queued';

------------------------------------------------------------------------------
-- Radar: Anbieter, Quellen, Schnappschüsse, Beobachtungen
------------------------------------------------------------------------------
create table provider (
  id             uuid primary key default gen_random_uuid(),
  name           text not null,
  domain         text not null unique,
  region         text,
  segments       text[] not null default '{}',
  status         text not null default 'candidate'
                 check (status in ('watched', 'candidate', 'ignored', 'self')),
  discovered_via text not null,
  first_seen_at  timestamptz not null default now(),
  note           text
);

create table source (
  id                     uuid primary key default gen_random_uuid(),
  kind                   text not null check (kind in (
                           'web_page', 'meta_ad_library', 'google_ads_transparency',
                           'social_profile', 'feed', 'report', 'manual')),
  role                   text not null check (role in (
                           'home', 'offer', 'pricing', 'product', 'ads', 'profile', 'feed', 'report')),
  provider_id            uuid references provider (id),
  locator                text not null,
  perspective            text not null default 'public',
  render_mode            text not null default 'auto'
                         check (render_mode in ('static', 'browser', 'auto')),
  fetch_interval_minutes int,
  max_age_minutes        int,
  access                 text not null default 'public'
                         check (access in ('public', 'api_key', 'login', 'export')),
  coverage_note          text,
  -- Zusatzangaben je Quellenart, z. B. Segmente für Verzeichnis- und Suchquellen
  config                 jsonb not null default '{}',
  enabled                boolean not null default true,
  created_at             timestamptz not null default now(),
  unique (kind, locator, perspective)
);
create index source_provider on source (provider_id);

-- Ein Schnappschuss ist eine Inhaltsversion einer Quelle.
create table snapshot (
  id            uuid primary key default gen_random_uuid(),
  source_id     uuid not null references source (id),
  content_hash  text not null,
  first_seen_at timestamptz not null,
  final_url     text,
  http_status   int,
  title         text,
  text_content  text not null,
  raw_gz        bytea,
  meta          jsonb not null default '{}',
  created_at    timestamptz not null default now(),
  unique (source_id, content_hash)
);

-- Jeder Abrufversuch. Erfolgreiche Abrufe (ok/unchanged) belegen den Zustand
-- einer Quelle zum Zeitpunkt checked_at. Ein Fehler ist nur ein Abrufstatus,
-- niemals ein Beleg für eine Angebotsentfernung.
create table fetch_run (
  id            bigserial primary key,
  source_id     uuid not null references source (id),
  origin        text not null check (origin in ('live', 'wayback', 'import', 'manual')),
  started_at    timestamptz not null default now(),
  finished_at   timestamptz,
  status        text not null check (status in (
                  'running', 'ok', 'unchanged', 'http_error', 'network_error', 'timeout',
                  'robots_blocked', 'tdm_reserved', 'too_large', 'unsupported_content', 'error')),
  http_status   int,
  error_message text,
  snapshot_id   uuid references snapshot (id),
  checked_at    timestamptz,
  available_at  timestamptz,
  check ((status in ('ok', 'unchanged')) = (snapshot_id is not null and checked_at is not null
                                             and available_at is not null))
);
create index fetch_run_source on fetch_run (source_id, checked_at desc);
create unique index fetch_run_wayback on fetch_run (source_id, checked_at) where origin = 'wayback';

-- Protokolliert, dass ein Extraktor einen Schnappschuss verarbeitet hat. Ein Merkmal
-- gilt für einen Schnappschuss als "prüfbar und nicht vorhanden", wenn die Extraktion
-- gelaufen ist, die Quellenrolle das Merkmal prüfbar macht und keine Beobachtung vorliegt.
create table extraction (
  snapshot_id   uuid not null references snapshot (id),
  extractor     text not null,
  ran_at        timestamptz not null default now(),
  feature_count int not null,
  primary key (snapshot_id, extractor)
);

create table observation (
  id          uuid primary key default gen_random_uuid(),
  snapshot_id uuid not null references snapshot (id),
  extractor   text not null,
  feature_key text not null,
  value       jsonb,
  evidence    text not null,
  created_at  timestamptz not null default now(),
  unique (snapshot_id, extractor, feature_key)
);
create index observation_feature on observation (feature_key, extractor);

create table signal (
  id               uuid primary key default gen_random_uuid(),
  kind             text not null check (kind in (
                     'feature_added', 'feature_removed', 'price_changed', 'provider_new')),
  provider_id      uuid not null references provider (id),
  feature_key      text,
  extractor        text,
  effective_at     timestamptz not null,
  available_at     timestamptz not null,
  detected_at      timestamptz not null default now(),
  from_snapshot_id uuid references snapshot (id),
  to_snapshot_id   uuid references snapshot (id),
  detail           jsonb not null default '{}'
);
create unique index signal_unique on signal
  (kind, provider_id, coalesce(feature_key, ''), coalesce(to_snapshot_id::text, ''), coalesce(extractor, ''),
   effective_at);
create index signal_recent on signal (effective_at desc);

------------------------------------------------------------------------------
-- Interne OKUN-Daten (ausschließlich über Importe; Testdaten sind gekennzeichnet)
------------------------------------------------------------------------------
create table import_batch (
  id             uuid primary key default gen_random_uuid(),
  kind           text not null check (kind in (
                   'catalog', 'crm_deals', 'finance_projects', 'lead_times', 'analog_series')),
  source_label   text not null,
  content_hash   text not null,
  row_count      int not null,
  rejected_count int not null default 0,
  rejected       jsonb not null default '[]',
  is_test_data   boolean not null default false,
  imported_by    text not null,
  imported_at    timestamptz not null default now(),
  available_at   timestamptz not null default now()
);
create index import_batch_kind on import_batch (kind, available_at desc);

create table catalog_offer (
  id            uuid primary key default gen_random_uuid(),
  batch_id      uuid not null references import_batch (id) on delete cascade,
  area          text not null check (area in ('systems', 'workforce', 'growth')),
  offer_key     text not null,
  name          text not null,
  description   text,
  target_groups text[] not null default '{}',
  feature_keys  text[] not null default '{}',
  price_model   text,
  price_amount  numeric,
  currency      text,
  -- capability: Fähigkeit des Bereichs ohne eigenes Angebot
  status        text not null check (status in ('active', 'planned', 'retired', 'capability')),
  unique (batch_id, offer_key)
);

create table crm_deal (
  id           uuid primary key default gen_random_uuid(),
  batch_id     uuid not null references import_batch (id) on delete cascade,
  external_id  text not null,
  area         text not null check (area in ('systems', 'workforce', 'growth')),
  offer_key    text,
  feature_keys text[] not null default '{}',
  segment      text,
  qualified_at date,
  quoted_at    date,
  decided_at   date,
  outcome      text not null check (outcome in ('won', 'lost', 'open')),
  loss_reason  text,
  value_amount numeric,
  currency     text,
  unique (batch_id, external_id)
);

create table finance_project (
  id               uuid primary key default gen_random_uuid(),
  batch_id         uuid not null references import_batch (id) on delete cascade,
  external_id      text not null,
  area             text not null check (area in ('systems', 'workforce', 'growth')),
  offer_key        text,
  feature_keys     text[] not null default '{}',
  is_pilot         boolean not null default false,
  decided_at       date,
  first_invoice_at date,
  finished_at      date,
  revenue          numeric,
  direct_costs     numeric,
  effort_days      numeric,
  currency         text,
  unique (batch_id, external_id)
);

create table lead_time_estimate (
  id            uuid primary key default gen_random_uuid(),
  batch_id      uuid not null references import_batch (id) on delete cascade,
  area          text not null check (area in ('systems', 'workforce', 'growth')),
  feature_key   text not null,
  pilot_days    int,
  sellable_days int,
  effort_days   numeric,
  basis         text not null check (basis in ('measured', 'estimated', 'assumption')),
  author        text not null,
  note          text,
  unique (batch_id, area, feature_key)
);

-- Historische Vergleichsfälle aus datierten Berichten oder eigenen Reihen.
create table analog_series (
  id           uuid primary key default gen_random_uuid(),
  batch_id     uuid not null references import_batch (id) on delete cascade,
  case_key     text not null,
  title        text not null,
  industry     text not null,
  own_industry boolean not null,
  source_title text not null,
  source_url   text,
  published_at date not null,
  point_at     date not null,
  value        numeric not null,
  unit         text not null,
  unique (batch_id, case_key, point_at)
);

------------------------------------------------------------------------------
-- Bewertungsregeln, Bewertungen, Empfehlungen, Datenlücken
------------------------------------------------------------------------------
create table ruleset (
  version      text primary key,
  content_hash text not null,
  body         text not null,
  loaded_at    timestamptz not null default now()
);

create table evaluation (
  id              uuid primary key default gen_random_uuid(),
  feature_key     text not null,
  segment         text not null,
  area            text check (area in ('systems', 'workforce', 'growth')),
  as_of           timestamptz not null,
  ruleset_version text not null references ruleset (version),
  input_digest    text not null,
  result_digest   text not null,
  inputs          jsonb not null,
  result          jsonb not null,
  trigger         text not null,
  is_backtest     boolean not null default false,
  supersedes_id   uuid references evaluation (id),
  created_at      timestamptz not null default now()
);
create index evaluation_subject on evaluation (feature_key, segment, area, created_at desc);

create table recommendation (
  id                uuid primary key default gen_random_uuid(),
  evaluation_id     uuid not null references evaluation (id),
  feature_key       text not null,
  segment           text not null,
  area              text check (area in ('systems', 'workforce', 'growth')),
  decision          text not null,
  next_step         text not null,
  relevance         text not null,
  evidence_strength text not null,
  preliminary       boolean not null,
  status            text not null default 'open'
                    check (status in ('open', 'accepted', 'dismissed', 'superseded')),
  superseded_by     uuid references recommendation (id),
  order_id          uuid,
  decided_by        text,
  decided_at        timestamptz,
  created_at        timestamptz not null default now()
);
create index recommendation_open on recommendation (status, created_at desc);

create table data_gap (
  id                uuid primary key default gen_random_uuid(),
  gap_key           text not null unique,
  evaluation_kind   text not null,
  feature_key       text,
  segment           text,
  area              text,
  missing           text not null,
  enables           text not null,
  candidates        jsonb not null default '[]',
  alternative       text,
  cost_note         text,
  next_step         text not null,
  status            text not null default 'open' check (status in ('open', 'requested', 'resolved')),
  first_detected_at timestamptz not null default now(),
  last_detected_at  timestamptz not null default now(),
  resolved_at       timestamptz
);

------------------------------------------------------------------------------
-- Leitagent: Produkte, Zugangsdaten, Aufträge, Freigaben, Übernahmen
------------------------------------------------------------------------------
create table product (
  id                  uuid primary key default gen_random_uuid(),
  key                 text not null unique,
  name                text not null,
  area                text check (area in ('systems', 'workforce', 'growth')),
  repo                text,
  default_branch      text not null default 'main',
  responsible         text,
  hosting_provider    text,
  hosting_project_ref text,
  dns_provider        text,
  config              jsonb not null default '{}',
  created_at          timestamptz not null default now()
);

create table product_env (
  id              uuid primary key default gen_random_uuid(),
  product_id      uuid not null references product (id) on delete cascade,
  env             text not null check (env in ('acceptance', 'production')),
  hosting_env_ref text,
  service_ref     text,
  base_url        text,
  domain          text,
  unique (product_id, env)
);

-- Geschützte Ablage: Werte liegen nur verschlüsselt vor (AES-256-GCM).
create table secret (
  id            uuid primary key default gen_random_uuid(),
  product_id    uuid references product (id) on delete cascade,
  env           text not null,
  name          text not null,
  provider      text,
  ciphertext    bytea not null,
  nonce         bytea not null,
  key_version   int not null default 1,
  fingerprint   text not null,
  created_at    timestamptz not null default now(),
  rotated_at    timestamptz,
  verified_at   timestamptz,
  verify_result text
);
create unique index secret_unique on secret (coalesce(product_id::text, ''), env, name);

create table orders (
  id                  uuid primary key default gen_random_uuid(),
  no                  serial not null unique,
  title               text not null,
  goal                text not null,
  context             text not null default '',
  acceptance_criteria text not null default '',
  kind                text not null check (kind in ('development', 'setup', 'bugfix')),
  product_id          uuid not null references product (id),
  target_env          text not null check (target_env in ('acceptance', 'production')),
  origin              text not null check (origin in ('direct', 'recommendation', 'qa')),
  recommendation_id   uuid references recommendation (id),
  status              text not null default 'draft' check (status in (
                        'draft', 'released', 'running', 'waiting_approval', 'waiting_user',
                        'blocked', 'done', 'cancelled')),
  obstacle            text,
  branch              text,
  pr_url              text,
  code_session_id     text,
  created_by          text not null,
  released_by         text,
  released_at         timestamptz,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  finished_at         timestamptz
);
alter table recommendation
  add constraint recommendation_order_fk foreign key (order_id) references orders (id);

create table order_step (
  id          uuid primary key default gen_random_uuid(),
  order_id    uuid not null references orders (id) on delete cascade,
  seq         int not null,
  kind        text not null,
  title       text not null,
  params      jsonb not null default '{}',
  status      text not null default 'pending' check (status in (
                'pending', 'running', 'waiting_approval', 'waiting_user', 'done', 'skipped',
                'blocked', 'cancelled')),
  attempts    int not null default 0,
  state       jsonb not null default '{}',
  result      jsonb,
  error       text,
  started_at  timestamptz,
  finished_at timestamptz,
  unique (order_id, seq)
);

create table order_event (
  id       bigserial primary key,
  order_id uuid not null references orders (id) on delete cascade,
  step_id  uuid references order_step (id) on delete cascade,
  at       timestamptz not null default now(),
  actor    text not null,
  kind     text not null,
  message  text not null,
  data     jsonb not null default '{}'
);
create index order_event_order on order_event (order_id, id);

-- Eine Freigabe gilt genau für die angezeigte Aktion (payload_hash).
create table approval (
  id           uuid primary key default gen_random_uuid(),
  order_id     uuid not null references orders (id) on delete cascade,
  step_id      uuid not null references order_step (id) on delete cascade,
  action_class text not null,
  project      text not null,
  change       text not null,
  rollback     text not null,
  payload_hash text not null,
  status       text not null default 'pending'
               check (status in ('pending', 'approved', 'rejected', 'consumed', 'void')),
  requested_at timestamptz not null default now(),
  decided_by   text,
  decided_at   timestamptz
);
create index approval_step on approval (step_id, status);

create table browser_session (
  id            uuid primary key default gen_random_uuid(),
  order_id      uuid references orders (id) on delete cascade,
  purpose       text not null,
  user_data_dir text not null,
  cdp_endpoint  text,
  pid           int,
  status        text not null default 'starting'
                check (status in ('starting', 'live', 'lost', 'closed')),
  controller    text not null default 'agent' check (controller in ('agent', 'user')),
  controller_id text,
  current_url   text,
  created_at    timestamptz not null default now(),
  last_seen_at  timestamptz not null default now()
);

create table handover (
  id                 uuid primary key default gen_random_uuid(),
  order_id           uuid not null references orders (id) on delete cascade,
  step_id            uuid not null references order_step (id) on delete cascade,
  browser_session_id uuid references browser_session (id),
  reason             text not null check (reason in (
                       'payment', 'login', 'two_factor', 'permission', 'user_action')),
  provider           text not null,
  action             text not null,
  price_amount       numeric,
  price_currency     text,
  billing_interval   text,
  status             text not null default 'open' check (status in (
                       'open', 'user_controlling', 'returned', 'cancelled', 'superseded')),
  opened_at          timestamptz not null default now(),
  taken_at           timestamptz,
  taken_by           text,
  returned_at        timestamptz,
  returned_by        text
);
create index handover_order on handover (order_id, opened_at desc);

------------------------------------------------------------------------------
-- Prüfinstanz (§11)
------------------------------------------------------------------------------
create table qa_run (
  id          uuid primary key default gen_random_uuid(),
  target      text not null,
  env         text not null check (env in ('acceptance', 'production', 'local')),
  base_url    text not null,
  version     text,
  trigger     text not null check (trigger in ('release', 'schedule', 'manual', 'recheck')),
  status      text not null default 'running' check (status in ('running', 'passed', 'failed', 'error')),
  summary     jsonb not null default '{}',
  started_at  timestamptz not null default now(),
  finished_at timestamptz
);

create table qa_result (
  id          uuid primary key default gen_random_uuid(),
  run_id      uuid not null references qa_run (id) on delete cascade,
  case_id     text not null,
  viewport    text not null,
  browser     text not null,
  status      text not null check (status in ('pass', 'fail', 'error', 'skipped')),
  attempts    int not null default 1,
  duration_ms int,
  message     text,
  detail      jsonb not null default '{}',
  created_at  timestamptz not null default now()
);
create index qa_result_run on qa_result (run_id);

create table qa_artifact (
  id           uuid primary key default gen_random_uuid(),
  result_id    uuid not null references qa_result (id) on delete cascade,
  kind         text not null check (kind in ('screenshot', 'diff', 'log')),
  content_type text not null,
  data         bytea not null,
  created_at   timestamptz not null default now()
);

create table qa_finding (
  id             uuid primary key default gen_random_uuid(),
  fingerprint    text not null unique,
  target         text not null,
  case_id        text not null,
  function_key   text not null,
  title          text not null,
  status         text not null default 'open' check (status in ('open', 'fixed', 'ignored')),
  occurrences    int not null default 1,
  first_seen_at  timestamptz not null default now(),
  last_seen_at   timestamptz not null default now(),
  version_first  text,
  version_last   text,
  last_result_id uuid references qa_result (id) on delete set null,
  order_id       uuid references orders (id)
);

create table qa_reference (
  id          uuid primary key default gen_random_uuid(),
  target      text not null,
  case_id     text not null,
  shot        text not null,
  viewport    text not null,
  browser     text not null,
  image       bytea not null,
  image_hash  text not null,
  status      text not null default 'proposed' check (status in ('proposed', 'approved', 'retired')),
  approved_by text,
  approved_at timestamptz,
  created_at  timestamptz not null default now()
);
create unique index qa_reference_approved on qa_reference (target, case_id, shot, viewport, browser)
  where status = 'approved';
