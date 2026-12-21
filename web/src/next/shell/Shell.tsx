import type { ReactNode } from "react";
import { Star } from "../../components/Icon";
import { paths, type Route } from "../route";
import "./shell.css";

const nav = [
  ["chat", "Chat", paths.chat()],
  ["budgets", "Budgets", paths.budgets],
  ["race", "Race", paths.race],
  ["pricing", "Prices", paths.pricing],
] as const;

export function Shell({ route, children }: { route: Route; children: ReactNode }) {
  return (
    <div className={`sc-app nx is-${route.name}`}>
      <div className="nx-header sc-page">
        <a href={paths.home} aria-label="Starcast home">
          <Star size={30} /> Starcast
        </a>
        <nav aria-label="Main">
          {nav.map(([name, label, href]) => (
            <a key={name} href={href} aria-current={route.name === name ? "page" : undefined}>
              {label}
            </a>
          ))}
        </nav>
        <span className="nx-sim">Simulation</span>
      </div>
      <main className="nx-main sc-page">{children}</main>
    </div>
  );
}
