import { useEffect, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { Sheet } from "../../components/Controls";
import { Icon, Star, type IconName } from "../../components/Icon";
import { paths, type Route } from "../route";
import { resetSim } from "../sim";
import { focusBudget, usePickedBudget } from "../ui/focus";
import { MoneyLeft, usdLeft } from "../ui/kit";
import { Ribbon } from "../ui/Ribbon";
import { LOW, share, useReading } from "./reading";
import { lift } from "./strip";
import "./shell.css";

const nav: { name: Route["name"]; label: string; href: string; icon: IconName }[] = [
  { name: "chat", label: "Chat", href: paths.chat(), icon: "chats" },
  { name: "budgets", label: "Budgets", href: paths.budgets, icon: "credits" },
  { name: "race", label: "Race", href: paths.race, icon: "benchmarks" },
  { name: "pricing", label: "Prices", href: paths.pricing, icon: "price" },
];

// The header ends where the ribbon does, so its background follows the same curve.
const curve = Array.from({ length: 17 }, (_, i) => {
  const s = 1 - i / 16;
  return `calc(100% - var(--bend) * ${1 - s}) calc(100% - 2px - var(--lift) * ${lift(s).toFixed(4)})`;
});
const underRibbon = {
  clipPath: `polygon(0 0, 100% 0, ${curve.join(", ")}, 0 calc(100% - 2px))`,
};

export function Shell({ route, children }: { route: Route; children: ReactNode }) {
  const isHome = route.name === "home";
  const [isAbout, setAbout] = useState(false);
  const [isRestarting, setRestarting] = useState(false);
  const isScrolled = useScrolled();
  // A demo on the home page fills a phone screen, so there the line under the header takes over.
  const hasDemo = usePickedBudget() !== null && isHome;
  const main = useRef<HTMLElement>(null);

  // Take the page down first: it may be showing a budget that is about to disappear.
  function restart() {
    flushSync(() => setRestarting(true));
    focusBudget(null);
    resetSim();
    // Replaces the entry the open sheet added, so the back button still works.
    if (!isHome) location.replace(paths.home);
  }
  useEffect(() => {
    if (!isRestarting || !isHome) return;
    setRestarting(false);
    setAbout(false);
    scrollTo(0, 0);
  }, [isRestarting, isHome]);

  const links = (withIcons: boolean) =>
    nav.map(({ name, label, href, icon }) => (
      <a key={name} href={href} aria-current={route.name === name ? "page" : undefined}>
        {withIcons && <Icon name={icon} size={21} />}
        <span>{label}</span>
      </a>
    ));

  return (
    <div className={`sc-app nx is-${route.name}${hasDemo ? " has-demo" : ""}`}>
      {isHome && <Ribbon size="scene" />}
      <header className={`nx-shell-header sc-page${isScrolled ? " is-scrolled" : ""}`}>
        <div className="nx-shell-back" style={underRibbon} />
        {(!isHome || isScrolled || hasDemo) && <Ribbon size="strip" />}
        <button type="button" className="nx-shell-skip" onClick={() => main.current?.focus({ preventScroll: true })}>
          Skip to content
        </button>
        <a className="nx-shell-brand" href={paths.home} aria-label="Starcast home">
          <Star size={29} />
          <span>Starcast</span>
        </a>
        <nav className="nx-shell-nav" aria-label="Main">
          {links(false)}
        </nav>
        <a className="nx-shell-live" href="/">
          Live app <Icon name="launch" size={13} />
        </a>
        {/* Someone opening a shared receipt has no budget here. */}
        {route.name !== "receipt" && <Left />}
        <button type="button" className="nx-shell-sim" onClick={() => setAbout(true)}>
          Simulation
        </button>
      </header>
      <main className="nx-main sc-page" ref={main} tabIndex={-1}>
        {!isRestarting && children}
      </main>
      <nav className="nx-shell-tabs sc-page" aria-label="Main">
        {links(true)}
      </nav>
      {isAbout && <About onClose={() => setAbout(false)} onRestart={restart} />}
    </div>
  );
}

/** What is left, always in sight. It opens Budgets. */
function Left() {
  const reading = useReading();
  const { key, left, cap, name } = reading;
  return (
    <a
      className={`nx-shell-left${share(reading) < LOW ? " is-low" : ""}`}
      href={paths.budgets}
      aria-label={`${name}: ${usdLeft(left, cap)} left. Open budgets`}
    >
      <span className="nx-shell-name" key={key}>
        {name}
      </span>
      <MoneyLeft id={key} left={left} cap={cap} />
    </a>
  );
}

function About({ onClose, onRestart }: { onClose: () => void; onRestart: () => void }) {
  return (
    <Sheet title="This is a simulation" compact onClose={onClose} className="nx-shell-about">
      <p>
        No real money and no wallet. The dollars are pretend, they live in this tab, and they are
        gone when you close it.
      </p>
      <dl>
        <div>
          <dt>Made up</dt>
          <dd>The replies. They were written in advance, and no model reads what you type.</dd>
          <dd>The agents, and what they spend.</dd>
        </div>
        <div>
          <dt>Really happens</dt>
          <dd>Each token counts against your budget at our real prices.</dd>
          <dd>Your browser signs each new total.</dd>
          <dd>A challenge does the search and the arithmetic.</dd>
        </div>
      </dl>
      <p>
        The <a href="/">live app</a> charges only for the words it sends back. Charging for what the model reads, and for
        hidden thinking, is new here.
      </p>
      <div className="nx-shell-restart">
        <button type="button" className="sc-button" onClick={onRestart}>
          <Icon name="refresh" size={16} />
          Start over
        </button>
        <span>Clears every chat and refills the budgets.</span>
      </div>
    </Sheet>
  );
}

function useScrolled() {
  const [isScrolled, setScrolled] = useState(false);
  useEffect(() => {
    const read = () => setScrolled(scrollY > 6);
    read();
    addEventListener("scroll", read, { passive: true });
    return () => removeEventListener("scroll", read);
  }, []);
  return isScrolled;
}
