import { useState } from "react";

const API_URL = import.meta.env.VITE_API_URL ?? "http://localhost:8080";

const ENDPOINTS = ["/api/orders", "/api/customers", "/api/analytics"] as const;

type DashboardData = Record<string, unknown>;

type Status = "idle" | "loading" | "done" | "error";

/**
 * The route that panics while holding a synthetic patient record.
 *
 * See `fixtures/relay-go/boom.go`: a downstream formatter panics mid-render and
 * interpolates the whole record "for debuggability", and the recover middleware
 * records it on the active span. Nobody chose to log PHI — the error path did it
 * for them, which is exactly why it never shows up in a green-path spike.
 */
const FAILING_ENDPOINT = "/api/patient";

export function App() {
  const [status, setStatus] = useState<Status>("idle");
  const [data, setData] = useState<Record<string, DashboardData>>({});
  const [error, setError] = useState<string | null>(null);
  const [elapsedMs, setElapsedMs] = useState<number | null>(null);

  // Kept separate from the dashboard's state on purpose: clicking one must not
  // clear the other, so you can compare a healthy interaction and a failing one
  // in the same trace view without re-running either.
  const [failStatus, setFailStatus] = useState<Status>("idle");
  const [failBody, setFailBody] = useState<string | null>(null);
  const [failCode, setFailCode] = useState<number | null>(null);

  /**
   * One request to a handler that panics.
   *
   * Deliberately NOT a fan-out. The dashboard button already demonstrates
   * fan-out; this one exists so there is exactly one span to look at, carrying
   * exactly one exception event.
   */
  async function triggerFailure() {
    setFailStatus("loading");
    setFailBody(null);
    setFailCode(null);

    try {
      const res = await fetch(`${API_URL}${FAILING_ENDPOINT}`);
      setFailCode(res.status);
      setFailBody(await res.text());
      // A 500 is the SUCCESS case for this button — the point is that the
      // server failed and told the client nothing about why. A thrown network
      // error would mean the stack is down, which is a different problem.
      setFailStatus(res.ok ? "done" : "error");
    } catch (err) {
      setFailBody(err instanceof Error ? err.message : String(err));
      setFailStatus("error");
    }
  }

  async function loadDashboard() {
    setStatus("loading");
    setError(null);
    setData({});
    setElapsedMs(null);

    const started = performance.now();
    try {
      // The whole point of the spike: ONE user interaction fans out into THREE
      // concurrent fetches. Promise.all keeps them in flight together so the
      // trace shows a fan-out (with /api/analytics as the slow branch).
      const results = await Promise.all(
        ENDPOINTS.map(async (path) => {
          const res = await fetch(`${API_URL}${path}`);
          if (!res.ok) {
            throw new Error(`${path} -> HTTP ${res.status}`);
          }
          return [path, (await res.json()) as DashboardData] as const;
        }),
      );
      setData(Object.fromEntries(results));
      setElapsedMs(Math.round(performance.now() - started));
      setStatus("done");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setStatus("error");
    }
  }

  return (
    <main
      style={{
        fontFamily:
          "ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif",
        maxWidth: 860,
        margin: "0 auto",
        padding: "2rem 1.25rem",
        lineHeight: 1.45,
      }}
    >
      <h1 style={{ marginBottom: "0.25rem" }}>web fixture</h1>
      <p style={{ marginTop: 0, color: "#555" }}>
        OpenTelemetry fan-out spike. One click ={">"} 3 concurrent fetches to{" "}
        <code>{API_URL}</code>, all under a single user-interaction span.
      </p>
      <p style={{ marginTop: 0, color: "#555" }}>
        The red button is the other half: one click ={">"} one request to a
        handler that panics while holding a synthetic patient record. Use it to
        see what a failure looks like once the span contract is enforced.
      </p>

      <div style={{ display: "flex", gap: "0.75rem", flexWrap: "wrap" }}>
        <button
          id="load-dashboard"
          onClick={loadDashboard}
          disabled={status === "loading"}
          style={{
            fontSize: "1rem",
            padding: "0.6rem 1.1rem",
            borderRadius: 8,
            border: "1px solid #2563eb",
            background: status === "loading" ? "#93c5fd" : "#2563eb",
            color: "white",
            cursor: status === "loading" ? "wait" : "pointer",
          }}
        >
          {status === "loading" ? "Loading…" : "Load Dashboard"}
        </button>

        <button
          id="trigger-failure"
          onClick={triggerFailure}
          disabled={failStatus === "loading"}
          style={{
            fontSize: "1rem",
            padding: "0.6rem 1.1rem",
            borderRadius: 8,
            border: "1px solid #b91c1c",
            background: failStatus === "loading" ? "#fca5a5" : "#b91c1c",
            color: "white",
            cursor: failStatus === "loading" ? "wait" : "pointer",
          }}
        >
          {failStatus === "loading" ? "Failing…" : "Trigger a Failure"}
        </button>
      </div>

      {failStatus !== "idle" && failStatus !== "loading" && (
        <section
          style={{
            marginTop: "1.25rem",
            border: "1px solid #fecaca",
            borderRadius: 8,
            padding: "0.9rem 1.1rem",
            background: "#fff7f7",
          }}
        >
          <h2 style={{ fontSize: "1.05rem", margin: "0 0 0.5rem" }}>
            What the client got {failCode !== null && <code>HTTP {failCode}</code>}
          </h2>
          <pre
            style={{
              background: "#0f172a",
              color: "#e2e8f0",
              padding: "0.75rem 1rem",
              borderRadius: 8,
              overflowX: "auto",
              fontSize: "0.85rem",
              margin: 0,
            }}
          >
            {failBody}
          </pre>
          <p style={{ color: "#555", marginBottom: 0 }}>
            Clean, and that is the problem this fixture exists to show. The
            handler panicked while formatting a patient record — name, SSN, DOB,
            diagnosis — and the recover middleware attached the panic to the
            span. Nothing sensitive was set as an attribute on purpose.
            <br />
            <br />
            Open the <code>GET /api/patient</code> span in{" "}
            <a href="http://localhost:16686" target="_blank" rel="noreferrer">
              Jaeger
            </a>{" "}
            and look at its <code>exception</code> event. You should see{" "}
            <code>exception.type</code> and a bounded{" "}
            <code>weft.exception.frames</code> — and no{" "}
            <code>exception.message</code>, no raw stack trace, no record. That
            is PRO-64 working. Before it, every field of the record was sitting
            in <code>exception.message</code>.
          </p>
        </section>
      )}

      {elapsedMs !== null && (
        <p style={{ color: "#555" }}>
          Fan-out completed in <strong>{elapsedMs} ms</strong>.
        </p>
      )}

      {error && (
        <pre
          style={{
            background: "#fef2f2",
            color: "#991b1b",
            padding: "0.75rem 1rem",
            borderRadius: 8,
            whiteSpace: "pre-wrap",
          }}
        >
          {error}
        </pre>
      )}

      {status === "done" &&
        ENDPOINTS.map((path) => (
          <section key={path} style={{ marginTop: "1.25rem" }}>
            <h2 style={{ fontSize: "1.05rem", marginBottom: "0.35rem" }}>
              {path}
            </h2>
            <pre
              style={{
                background: "#0f172a",
                color: "#e2e8f0",
                padding: "0.75rem 1rem",
                borderRadius: 8,
                overflowX: "auto",
                fontSize: "0.85rem",
              }}
            >
              {JSON.stringify(data[path], null, 2)}
            </pre>
          </section>
        ))}
    </main>
  );
}
