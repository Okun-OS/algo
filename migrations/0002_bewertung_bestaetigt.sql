-- Ein Bewertungsstand wird nur bei geänderter Datenlage, neuer Regelversion oder nach Ablauf der
-- Auffrischungsfrist neu angelegt. Dazwischen wird der bestehende Stand bestätigt.
alter table evaluation add column confirmed_at timestamptz;
update evaluation set confirmed_at = as_of where confirmed_at is null;
