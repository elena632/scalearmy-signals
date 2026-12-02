-- Run once in Supabase -> SQL Editor before using the phone waterfall.
-- Adds columns so the dashboard remembers who was already run (so you don't pay twice)
-- and what Trestle said about each number. Safe to run more than once.
alter table contacts add column if not exists waterfall_at    timestamptz;
alter table contacts add column if not exists waterfall_note  text;
alter table contacts add column if not exists phone_grade     text;
alter table contacts add column if not exists phone_activity  integer;
alter table contacts add column if not exists phone_line_type text;
-- Added later: numbers a provider found while Trestle was unavailable (re-checked on the next run, not paid for twice)
alter table contacts add column if not exists phone_pending        text;
alter table contacts add column if not exists phone_pending_source text;
