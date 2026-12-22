import { lazy, Suspense, useDeferredValue, useEffect } from "react";
import "../styles/starcast.css";
import "../styles/sheets.css";
import "./next.css";
import { useRoute, type Route } from "./route";
import { Shell } from "./shell/Shell";

const load = {
  home: () => import("./home/HomeView"),
  budgets: () => import("./budgets/BudgetsView"),
  race: () => import("./race/RaceView"),
  pricing: () => import("./pricing/PricingView"),
  chat: () => import("./chat/ChatView"),
  receipt: () => import("./receipt/ReceiptView"),
};
const views = {
  home: lazy(load.home),
  budgets: lazy(load.budgets),
  race: lazy(load.race),
  pricing: lazy(load.pricing),
  chat: lazy(load.chat),
  receipt: lazy(load.receipt),
};
const titles: Record<Route["name"], string> = {
  home: "Starcast",
  budgets: "Budgets",
  race: "Race models",
  pricing: "Models and prices",
  chat: "Chat",
  receipt: "Receipt",
};

export default function Next() {
  // Deferred, so the page you are on stays up until the next one can be drawn. Without this React
  // blanks a lazy page for 300 ms on its first visit, even when its code is already here.
  const route = useDeferredValue(useRoute());
  useEffect(() => {
    document.title = route.name === "home" ? "Starcast" : `${titles[route.name]} · Starcast`;
    scrollTo(0, 0);
  }, [route]);
  // Fetch the other pages once this one has settled, so moving between them is instant.
  useEffect(() => {
    const timer = setTimeout(() => Object.values(load).forEach((get) => void get()), 900);
    return () => clearTimeout(timer);
  }, []);
  const View = views[route.name];
  return (
    <Shell route={route}>
      <Suspense fallback={<div className="nx-loading" />}>
        <View key={route.name === "chat" ? route.budgetId : route.name} />
      </Suspense>
    </Shell>
  );
}
