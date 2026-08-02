package main

import (
	"encoding/json"
	"net/http"

	"github.com/jackc/pgx/v5/pgxpool"
)

type app struct {
	pool *pgxpool.Pool
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func (a *app) healthz(w http.ResponseWriter, r *http.Request) {
	// Cheap liveness ping; still uses r.Context() so it participates in a trace.
	if err := a.pool.Ping(r.Context()); err != nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"status": "db down"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

type order struct {
	ID         int    `json:"id"`
	CustomerID int    `json:"customer_id"`
	TotalCents int    `json:"total_cents"`
	Status     string `json:"status"`
}

// orders runs a list query + a count query. Both receive r.Context() so their
// pgx spans hang off this request's server span.
func (a *app) orders(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()

	rows, err := a.pool.Query(ctx,
		`SELECT id, customer_id, total_cents, status FROM orders ORDER BY id LIMIT 20`)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	defer rows.Close()

	list := make([]order, 0, 20)
	for rows.Next() {
		var o order
		if err := rows.Scan(&o.ID, &o.CustomerID, &o.TotalCents, &o.Status); err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
			return
		}
		list = append(list, o)
	}
	if err := rows.Err(); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}

	var total int
	if err := a.pool.QueryRow(ctx, `SELECT count(*) FROM orders`).Scan(&total); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"orders": list,
		"count":  total,
	})
}

type customer struct {
	ID    int    `json:"id"`
	Name  string `json:"name"`
	Email string `json:"email"`
	Tier  string `json:"tier"`
}

// customers runs a list query + a count query, both with r.Context().
func (a *app) customers(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()

	rows, err := a.pool.Query(ctx,
		`SELECT id, name, email, tier FROM customers ORDER BY id LIMIT 20`)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	defer rows.Close()

	list := make([]customer, 0, 20)
	for rows.Next() {
		var c customer
		if err := rows.Scan(&c.ID, &c.Name, &c.Email, &c.Tier); err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
			return
		}
		list = append(list, c)
	}
	if err := rows.Err(); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}

	var total int
	if err := a.pool.QueryRow(ctx, `SELECT count(*) FROM customers`).Scan(&total); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"customers": list,
		"count":     total,
	})
}

// analytics fans out into several queries INCLUDING a deliberately slow
// `SELECT pg_sleep(0.5)`, so the trace tree shows a visible slow branch. Every
// query uses r.Context() to stay attached to the request span.
func (a *app) analytics(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()

	// Deliberately slow query — this is the branch verification looks for.
	if _, err := a.pool.Exec(ctx, `SELECT pg_sleep(0.5)`); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}

	var revenueCents int
	if err := a.pool.QueryRow(ctx,
		`SELECT COALESCE(sum(total_cents), 0) FROM orders WHERE status = 'paid'`).
		Scan(&revenueCents); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}

	var orderCount int
	if err := a.pool.QueryRow(ctx, `SELECT count(*) FROM orders`).Scan(&orderCount); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}

	var customerCount int
	if err := a.pool.QueryRow(ctx, `SELECT count(*) FROM customers`).Scan(&customerCount); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}

	// Per-status breakdown aggregate.
	rows, err := a.pool.Query(ctx,
		`SELECT status, count(*) FROM orders GROUP BY status ORDER BY status`)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	defer rows.Close()

	byStatus := map[string]int{}
	for rows.Next() {
		var status string
		var n int
		if err := rows.Scan(&status, &n); err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
			return
		}
		byStatus[status] = n
	}
	if err := rows.Err(); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"revenue_cents":  revenueCents,
		"order_count":    orderCount,
		"customer_count": customerCount,
		"orders_by_status": byStatus,
	})
}
