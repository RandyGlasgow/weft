// Command relay-go is the backend half of the interaction under test.
//
// It exposes a small HTTP API instrumented with OpenTelemetry. Each handler
// fans out into several DB queries via a pgxpool that is wired with
// github.com/exaring/otelpgx, so every query becomes a CHILD span of the
// incoming request's server span. The handlers deliberately pass r.Context()
// into every query call — that is what keeps query spans attached to the
// request instead of floating as separate roots (the failure the README warns
// about).
package main

import (
	"context"
	"errors"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/propagation"
)

func getenv(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

func main() {
	ctx := context.Background()

	// --- Tracing ---
	shutdownTracer, err := initTracer(ctx)
	if err != nil {
		log.Fatalf("init tracer: %v", err)
	}
	defer func() {
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := shutdownTracer(shutdownCtx); err != nil {
			log.Printf("tracer shutdown: %v", err)
		}
	}()

	// W3C Trace Context so an incoming `traceparent` header is honored and the
	// browser trace and the backend trace share one traceID.
	otel.SetTextMapPropagator(propagation.TraceContext{})

	// --- Database (with startup retry; Postgres may not be ready yet) ---
	dsn := getenv("DATABASE_URL", "postgres://postgres:dev@postgres:5432/demo?sslmode=disable")
	pool, err := connectWithRetry(ctx, dsn, 10, time.Second)
	if err != nil {
		log.Fatalf("connect db: %v", err)
	}
	defer pool.Close()

	// --- HTTP ---
	app := &app{pool: pool}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", app.healthz)
	mux.HandleFunc("GET /api/orders", app.orders)
	mux.HandleFunc("GET /api/customers", app.customers)
	mux.HandleFunc("GET /api/analytics", app.analytics)
	mux.HandleFunc("GET /api/patient", app.patientReport) // deliberately panics — exception-leak rehearsal

	// otelhttp gives every request a server span; CORS must run outside it so
	// preflight OPTIONS requests are answered even though the mux only
	// registers GET routes. recoverAndRecord runs INSIDE otelhttp so a panic is
	// recorded onto the live server span.
	handler := cors(otelhttp.NewHandler(recoverAndRecord(mux), serviceName()))

	addr := ":" + getenv("PORT", "8080")
	srv := &http.Server{
		Addr:         addr,
		Handler:      handler,
		ReadTimeout:  15 * time.Second,
		WriteTimeout: 15 * time.Second,
	}

	go func() {
		log.Printf("%s listening on %s", serviceName(), addr)
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Fatalf("http server: %v", err)
		}
	}()

	// Graceful shutdown.
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGINT, syscall.SIGTERM)
	<-stop
	log.Println("shutting down")
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := srv.Shutdown(shutdownCtx); err != nil {
		log.Printf("http shutdown: %v", err)
	}
}
