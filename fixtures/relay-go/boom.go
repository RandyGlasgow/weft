package main

import (
	"fmt"
	"net/http"

	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/trace"
)

// patient is deliberately sensitive-looking to rehearse the single highest-risk
// observability leak: PHI/PII that reaches spans through an ERROR path, not
// through any attribute anyone added on purpose. Values are obviously synthetic.
type patient struct {
	ID        int
	Name      string
	SSN       string
	DOB       string
	Diagnosis string
}

// patientReport simulates a realistic bug: downstream formatting panics while
// holding a full record, and the panic message interpolates it "for
// debuggability". The recovery middleware (recoverAndRecord) then records the
// panic on the active server span, so exception.message and exception.stacktrace
// carry the record into the trace — with zero sensitive attributes added
// deliberately. This only surfaces when the handler THROWS while holding real
// data, which is exactly why it never shows up in a green-path spike.
func (a *app) patientReport(w http.ResponseWriter, r *http.Request) {
	// Pretend this row came from the DB.
	p := patient{
		ID:        1,
		Name:      "Jane Q. Testpatient",
		SSN:       "000-00-1234",
		DOB:       "1970-01-01",
		Diagnosis: "hypertension",
	}
	panic(fmt.Sprintf("failed to render report for patient %+v", p))
}

// recoverAndRecord turns a panic into a recorded span error. It must run INSIDE
// otelhttp.NewHandler so the server span is already in the request context and
// RecordError attaches the exception event to it. This is the common, well-meant
// pattern that leaks: nobody chose to log PHI — the error path did it for them.
func recoverAndRecord(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer func() {
			if rec := recover(); rec != nil {
				span := trace.SpanFromContext(r.Context())
				err := fmt.Errorf("panic: %v", rec)
				span.RecordError(err, trace.WithStackTrace(true))
				span.SetStatus(codes.Error, err.Error())
				writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "internal error"})
			}
		}()
		next.ServeHTTP(w, r)
	})
}
