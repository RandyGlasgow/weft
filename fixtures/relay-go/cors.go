package main

import "net/http"

// cors allows the vite dev origin to call this API cross-origin. Allow-Headers
// MUST include `traceparent` (and tracestate/baggage): without it the browser
// strips the W3C trace headers on the cross-origin fetch and the browser trace
// splits from the backend trace. Preflight OPTIONS is answered 204.
func cors(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "http://localhost:5173")
		w.Header().Set("Access-Control-Allow-Methods", "GET, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "traceparent, tracestate, content-type, baggage")
		w.Header().Set("Vary", "Origin")

		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}
