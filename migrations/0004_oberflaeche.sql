-- Oberfläche und Prüfinstanz: Anmeldesperre, Kennzeichnung von Testdaten der Prüfinstanz

alter table app_user add column failed_logins int not null default 0;
alter table app_user add column locked_until timestamptz;
alter table app_user add column last_login_at timestamptz;

-- Aufträge, die ein Testkonto der Prüfinstanz anlegt, sind isolierte Testdaten:
-- Sie erscheinen gekennzeichnet und lösen nur für Testprodukte eine Ausführung aus.
alter table orders add column is_test boolean not null default false;

create index app_session_user on app_session (user_id);
create index orders_status on orders (status, updated_at desc);
