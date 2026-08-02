-- Seed rows for the relay fixtures.
--
-- Idempotent by guard, not by ON CONFLICT: the tables use SERIAL ids, so a
-- re-run without the guard would append duplicates with fresh ids and quietly
-- change row counts that assertions depend on.
--
-- Row counts here are load-bearing. `/api/orders` and `/api/customers` return
-- counts, and the analytics fan-out aggregates over these rows, so changing the
-- data changes expected output. Values are obviously synthetic on purpose.

INSERT INTO customers (name, email, tier)
SELECT * FROM (VALUES
    ('Ada Lovelace',      'ada@example.com',    'gold'),
    ('Alan Turing',       'alan@example.com',   'gold'),
    ('Grace Hopper',      'grace@example.com',  'silver'),
    ('Katherine Johnson', 'kat@example.com',    'standard'),
    ('Edsger Dijkstra',   'edsger@example.com', 'standard')
) AS v(name, email, tier)
WHERE NOT EXISTS (SELECT 1 FROM customers);

INSERT INTO orders (customer_id, total_cents, status)
SELECT * FROM (VALUES
    (1, 12900, 'paid'),
    (1,  4500, 'paid'),
    (2, 30000, 'pending'),
    (3,  9900, 'paid'),
    (3,  1500, 'refunded'),
    (4, 22000, 'paid'),
    (5,  7800, 'pending')
) AS v(customer_id, total_cents, status)
WHERE NOT EXISTS (SELECT 1 FROM orders);
