// Import the tracing bootstrap FIRST. This patches window.fetch (via
// FetchInstrumentation) before React — or anything else — has a chance to
// issue a request. If this import moves below the React imports, early fetches
// escape instrumentation.
import "./tracing";

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
