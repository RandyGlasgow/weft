package main

import (
	"context"
	"fmt"
	"log"
	"time"

	"github.com/exaring/otelpgx"
	"github.com/jackc/pgx/v5/pgxpool"
)

// connectWithRetry builds a pgxpool whose queries are traced by otelpgx, then
// retries the initial connection with a fixed backoff because Postgres may not
// be accepting connections yet when this process starts.
func connectWithRetry(ctx context.Context, dsn string, tries int, backoff time.Duration) (*pgxpool.Pool, error) {
	cfg, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		return nil, fmt.Errorf("parse DATABASE_URL: %w", err)
	}

	// otelpgx: attach the pgx query tracer at the connection-config level so
	// every acquired connection emits a span per query. otelpgx.NewTracer
	// returns a *otelpgx.Tracer which satisfies the pgx QueryTracer interface
	// (see github.com/exaring/otelpgx). Query spans become children of
	// whatever span is on the ctx passed to Query/QueryRow/Exec.
	cfg.ConnConfig.Tracer = otelpgx.NewTracer(
		otelpgx.WithTrimSQLInSpanName(),
	)

	var lastErr error
	for i := 0; i < tries; i++ {
		pool, err := pgxpool.NewWithConfig(ctx, cfg)
		if err != nil {
			lastErr = err
		} else if err = pool.Ping(ctx); err != nil {
			lastErr = err
			pool.Close()
		} else {
			return pool, nil
		}
		log.Printf("db not ready (attempt %d/%d): %v", i+1, tries, lastErr)
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(backoff):
		}
	}
	return nil, fmt.Errorf("database not reachable after %d attempts: %w", tries, lastErr)
}

// Schema and seed data live in fixtures/db and are applied by the Postgres
// image's init path. Seeding from here ran untraced queries through this same
// otelpgx-wired pool, and each one exported as its own root span.
