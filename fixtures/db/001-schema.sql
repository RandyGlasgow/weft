-- Schema for the relay fixtures.
--
-- Mounted into the Postgres image at /docker-entrypoint-initdb.d, so it runs
-- once against a fresh data directory before the server accepts external
-- connections. IF NOT EXISTS keeps it idempotent if it is ever applied by hand
-- against a live database instead.
--
-- This is a fixture, not infra: table and column names appear in query spans,
-- so editing this file changes the trace under assertion.

CREATE TABLE IF NOT EXISTS customers (
    id    SERIAL PRIMARY KEY,
    name  TEXT NOT NULL,
    email TEXT NOT NULL,
    tier  TEXT NOT NULL DEFAULT 'standard'
);

CREATE TABLE IF NOT EXISTS orders (
    id          SERIAL PRIMARY KEY,
    customer_id INTEGER NOT NULL REFERENCES customers(id),
    total_cents INTEGER NOT NULL,
    status      TEXT NOT NULL DEFAULT 'pending',
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
