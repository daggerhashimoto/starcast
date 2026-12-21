import { lazy, StrictMode, Suspense } from "react";
import { createRoot } from "react-dom/client";

const App = lazy(() => import("./App"));
// Prototype of the next Starcast. It runs on a simulation and shares no state with the live app.
const Next = lazy(() => import("./next/Next"));
const isNext = /^\/next\/?$/.test(location.pathname);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Suspense fallback={null}>{isNext ? <Next /> : <App />}</Suspense>
  </StrictMode>,
);
