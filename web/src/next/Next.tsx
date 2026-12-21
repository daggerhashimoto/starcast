import { lazy, Suspense, useEffect } from "react";
import "../styles/starcast.css";
import "../styles/sheets.css";
import "./next.css";
import { useRoute, type Route } from "./route";
import { Shell } from "./shell/Shell";

const views = {
  home: lazy(() => import("./home/HomeView")),
  budgets: lazy(() => import("./budgets/BudgetsView")),
  race: lazy(() => import("./race/RaceView")),
  pricing: lazy(() => import("./pricing/PricingView")),
  chat: lazy(() => import("./chat/ChatView")),
  receipt: lazy(() => import("./receipt/ReceiptView")),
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
  const route = useRoute();
  useEffect(() => {
    document.title = route.name === "home" ? "Starcast" : `${titles[route.name]} · Starcast`;
    scrollTo(0, 0);
  }, [route]);
  const View = views[route.name];
  return (
    <Shell route={route}>
      <Suspense fallback={<div className="nx-loading" />}>
        <View key={route.name === "chat" ? route.budgetId : route.name} />
      </Suspense>
    </Shell>
  );
}
