import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKey } from "react";
import { guideLink, pointsLink, VIEWS, type Route, type View } from "../lib/navigation.js";
import { Icon } from "./StarcastIcon.js";

export const viewNames = { chat: "Chat", market: "Market", points: "Points", sell: "Sell", developers: "Developers", activity: "Activity" };
const labels = { ...viewNames, more: "More" };
const destinations = [...VIEWS, "more"] as const;
type Destination = View | "more";
type Group = Exclude<Destination, "chat" | "sell">;
type Art = "jewel" | "layers" | "columns" | "link" | "chart" | "code" | "orbit" | "vault";
type Shortcut = { title: string; href: string; category?: string; art?: Art };

function shortcuts(group: Group, route: Route): Shortcut[] {
  const setup = route.view === "developers" ? route : undefined;
  const links: Record<Group, Shortcut[]> = {
    points: [
      { category: "Rankings", title: "Top buyers", href: pointsLink("rankings", "buyer", route.epoch), art: "columns" },
      { category: "Rankings", title: "Top sellers", href: pointsLink("rankings", "seller", route.epoch), art: "layers" },
      { category: "Account", title: "Wallet lookup", href: pointsLink("wallet", route.role, route.epoch), art: "vault" },
      { category: "Guide", title: "How points work", href: pointsLink("rules", route.role, route.epoch), art: "jewel" },
      { category: "History", title: "Weekly results", href: pointsLink("audit", route.role, route.epoch), art: "chart" },
      { title: "Points overview", href: pointsLink() },
    ],
    market: [
      { category: "Pricing", title: "Estimate cost", href: "#buy", art: "layers" },
      { category: "Browse", title: "Free models", href: "#market?section=free", art: "jewel" },
      { category: "Library", title: "Saved models", href: "#market?section=saved", art: "orbit" },
      { title: "All models", href: "#market?section=all" },
    ],
    developers: [
      { category: "Get started", title: "Local setup", href: guideLink("setup", setup), art: "code" },
      { category: "Access", title: "Tool keys", href: guideLink("keys", setup), art: "vault" },
      { category: "Connect", title: "Gateway", href: guideLink("gateway", setup), art: "link" },
      { category: "Support", title: "Diagnostics", href: guideLink("diagnose", setup), art: "chart" },
      { title: "All tools", href: "#developers" },
    ],
    activity: [
      { category: "History", title: "Requests", href: "#activity/requests", art: "layers" },
      { category: "Payments", title: "Channels", href: "#activity/channels", art: "link" },
      { category: "Sellers", title: "Payouts", href: "#activity/seller", art: "vault" },
      { category: "Status", title: "Network", href: "#activity/network", art: "orbit" },
    ],
    more: [
      { category: "Connect", title: "Developers", href: "#developers", art: "code" },
      { category: "History", title: "Activity", href: "#activity/requests", art: "layers" },
      { category: "Payments", title: "Channels", href: "#activity/channels", art: "link" },
      { category: "Sellers", title: "Payouts", href: "#activity/seller", art: "vault" },
      { category: "Status", title: "Network", href: "#activity/network", art: "orbit" },
      { category: "Sellers", title: "Manage a node", href: "#sell?section=manage", art: "columns" },
    ],
  };
  return links[group];
}

// The printed marks are decorative. They never present a score, account or live quote.
function Artwork({ art }: { art: Art }) {
  function illustration() {
    switch (art) {
      case "chart":
        return (
          <svg viewBox="0 0 152 94" className="print" fill="currentColor">
            <path d="M22 31v-9h12m84 0h12v9m0 32v9h-12M34 72H22v-9" fill="none" stroke="currentColor" strokeWidth="1.2" />
            {Array.from({ length: 32 }, (_, i) => {
              const height = 8 + Math.round((Math.sin(i * 1.1) + 1) * 9 + (Math.cos(i * .46) + 1) * 7);
              return <rect key={i} x={29 + 3 * i} y={47 - height / 2} width={i % 4 ? 1.6 : 2.4}
                height={height} opacity={.5 + (i % 5) * .12} />;
            })}
          </svg>
        );
      case "vault":
        return <span className="mini-wallet"><i /><i /><i><Icon name="wallet" size={23} /><em /></i></span>;
      case "orbit":
        return <span className="mini-orbit"><i /><i /><i /><img src="/starcast/jewel.png" alt="" /></span>;
      case "code":
        return <span className="mini-code"><Icon name="terminal" size={62} /></span>;
      default:
        return <img className="object" src={`/starcast/${art}.png`} alt="" draggable={false} />;
    }
  }
  return <span className={`mini-art art-${art}`} aria-hidden="true">{illustration()}</span>;
}

function Gallery({ group, route, close, stay }: { group: Group; route: Route; close: () => void; stay: () => void }) {
  return (
    <div className="nav-sheet" role="group" onPointerEnter={stay} id={"nav-" + group} aria-label={labels[group] + " shortcuts"}>
      {shortcuts(group, route).map(({ art, category, title, href }) => art ? (
        <a className="nav-card" key={href} href={href} onClick={close} aria-label={title}>
          <Artwork art={art} />
          <span className="card-text"><small>{category}</small><strong>{title}</strong></span>
        </a>
      ) : <a className="nav-card nav-all" key={href} href={href} onClick={close}>{title}<Icon name="send" size={17} /></a>)}
    </div>
  );
}

function hasGallery(key: Destination): key is Group {
  return key !== "chat" && key !== "sell";
}

const phoneWidth = "(max-width: 715px)";

export function GalleryNav({ route, streaming, alert, covered, openChat }: {
  route: Route; streaming: boolean; alert: boolean; covered: boolean; openChat: () => void;
}) {
  const active = route.view;
  const [open, setOpen] = useState<Group | null>(null);
  const root = useRef<HTMLElement>(null);
  const timer = useRef<number>(undefined);
  const pinned = useRef(false);
  const openedOnPhone = useRef(false);
  const focusFirst = useRef(false);
  const clear = useCallback(() => window.clearTimeout(timer.current), []);
  const close = useCallback(() => {
    clear();
    pinned.current = false;
    focusFirst.current = false;
    setOpen(null);
  }, [clear]);

  function show(group: Group, pin: boolean, focus = false) {
    clear();
    pinned.current = pin;
    openedOnPhone.current = matchMedia(phoneWidth).matches;
    focusFirst.current = focus && open !== group;
    if (focus && open === group) root.current?.querySelector<HTMLAnchorElement>(".nav-card")?.focus();
    setOpen(group);
  }

  // Give the mouse time to cross the gap between the pill and the gallery.
  function leave() {
    clear();
    if (!pinned.current && !root.current?.querySelector(".nav-sheet:focus-within")) {
      timer.current = window.setTimeout(close, 220);
    }
  }
  function hover(key: Destination) {
    clear();
    if (matchMedia(phoneWidth).matches || covered || open === key || root.current?.querySelector(".nav-sheet:focus-within")) return;
    if (!hasGallery(key)) return leave();
    timer.current = window.setTimeout(() => show(key, pinned.current), pinned.current ? 200 : 140);
  }

  useEffect(() => {
    const media = matchMedia(phoneWidth);
    const resize = () => { if (media.matches !== openedOnPhone.current) close(); };
    media.addEventListener("change", resize);
    window.addEventListener("hashchange", close);
    return () => {
      clear();
      media.removeEventListener("change", resize);
      window.removeEventListener("hashchange", close);
    };
  }, [clear, close]);
  useEffect(() => { if (covered) close(); }, [covered, close]);
  useEffect(() => {
    if (!open) return;
    if (focusFirst.current) {
      root.current?.querySelector<HTMLAnchorElement>(".nav-card")?.focus();
      focusFirst.current = false;
    }
    const outside = (event: Event) => {
      if (event.target instanceof Element && !event.target.closest(".nav-" + open)) close();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      close();
      root.current?.querySelector<HTMLButtonElement>(".nav-" + open + " .nav-disclose")?.focus();
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", escape, true);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", escape, true);
    };
  }, [open, close]);

  function keys(event: ReactKey<HTMLDivElement>, group: Destination) {
    if (!hasGallery(group) || event.altKey || event.metaKey || event.ctrlKey || event.nativeEvent.isComposing) return;
    const gallery = event.currentTarget.querySelector(".nav-sheet");
    if (!gallery?.contains(event.target as Node)) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        show(group, true, true);
      }
      return;
    }
    if (!["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const links = Array.from(gallery.querySelectorAll("a"));
    const i = links.indexOf(event.target as HTMLAnchorElement);
    const back = event.key === "ArrowUp" || event.key === "ArrowLeft";
    const next = event.key === "Home" ? 0 : event.key === "End" ? links.length - 1 : i + (back ? -1 : 1);
    if (next < 0) event.currentTarget.querySelector("button")?.focus();
    else links[next % links.length]?.focus();
  }

  return (
    <nav className="gallery-nav" ref={root} aria-label="Main" onPointerLeave={e => { if (e.pointerType === "mouse") leave(); }}>
      {open && <div className="nav-curtain" aria-hidden="true" onPointerEnter={e => { if (e.pointerType === "mouse") leave(); }} />}
      <div className="nav-pill">
        {destinations.map(key => {
          const expanded = key === open;
          const current = key === active || (key === "more" && (active === "developers" || active === "activity"));
          const warning = alert && (key === "more" || key === "activity");
          return (
            <div className={"nav-piece nav-" + key} key={key} data-here={current || undefined}
              data-expanded={expanded || undefined} onPointerEnter={e => { if (e.pointerType === "mouse") hover(key); }}
              onKeyDown={event => keys(event, key)}>
              {key !== "more" && <a className="nav-main" data-view={key} href={"#" + key}
                onClick={() => { close(); if (key === "chat") openChat(); }} aria-current={current ? "page" : undefined}>
                {key === "chat" && <Icon name="chat" size={16} />}
                {key === "points" && <Icon name="gem" size={16} />}
                {labels[key]}
                {key === "chat" && !current && streaming && <span className="dot busy" role="img" aria-label="Replying" />}
                {warning && <span className="dot caution" aria-hidden="true" />}
              </a>}
              {hasGallery(key) && <button type="button" className="nav-disclose" aria-label={labels[key] + " shortcuts"}
                aria-expanded={expanded} aria-controls={expanded ? "nav-" + key : undefined}
                onClick={e => expanded && pinned.current ? close() : show(key, true, e.detail === 0)}>
                {key === "more" && <>More{warning && <span className="dot caution" aria-hidden="true" />}</>}
                <Icon name="down" size={14} />
              </button>}
              {expanded && <Gallery group={key} route={route} close={close} stay={clear} />}
            </div>
          );
        })}
      </div>
    </nav>
  );
}
