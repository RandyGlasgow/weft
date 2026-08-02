import { useState } from "react";

const API_URL = import.meta.env.VITE_API_URL ?? "http://localhost:8080";

const ENDPOINTS = ["/api/orders", "/api/customers", "/api/analytics"] as const;

type DashboardData = Record<string, unknown>;

type Status = "idle" | "loading" | "done" | "error";

export function App() {
  const [status, setStatus] = useState<Status>("idle");
  const [data, setData] = useState<Record<string, DashboardData>>({});
  const [error, setError] = useState<string | null>(null);
  const [elapsedMs, setElapsedMs] = useState<number | null>(null);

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
