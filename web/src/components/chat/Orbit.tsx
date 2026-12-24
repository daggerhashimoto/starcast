import {
  useId,
  useLayoutEffect,
  type CSSProperties,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { PROOF, priceLabel } from "../../config/labels";
import { VOUCHER_CADENCE } from "../../lib/mppChat";
import type { ChatController } from "../../lib/useChats";
import { Fact, Sheet } from "../Controls";
import { useBackLayer } from "./useBackLayer";
import { Icon, type IconName } from "../Icon";
import { Backdrop } from "./Backdrop";
import { amount } from "./Composer";
import { freeLeft } from "./FreeReplies";
import { homeSections, HomeSectionContent, type HomeSection } from "./HomeSections";
import { ModelOptic } from "./ModelOptic";
import type { MainView, Navigation } from "./navigation";
import { shortUsdc } from "./VaultPanels";
import { sendLight } from "./ribbonLight";
import "../../styles/orbit.css";

interface Point<Id extends string> {
  id: Id;
  name: string;
  icon: IconName;
}

// Channel tools stay available from the Orbit menu during a conversation.
const tools = [
  { id: "chat", name: "Chat", icon: "stream" },
  { id: "model", name: "Model", icon: "model" },
  { id: "channel", name: "Channel", icon: "channel" },
  { id: "vouchers", name: "Vouchers", icon: "voucher" },
  { id: "benchmarks", name: "Benchmarks", icon: "benchmarks" },
  { id: "proof", name: "Proof", icon: "proof" },
] as const satisfies readonly Point<string>[];

type Tool = (typeof tools)[number]["id"];
type Destination = Exclude<Tool, "chat">;
interface Detail {
  label: string;
  title: string;
  text: string;
  facts: [string, string][];
  action: string;
  go: () => void;
}

function destinations(chat: ChatController, nav: Navigation): Record<Destination, Detail> {
  const { channel, vouchers, settings, turns, settlement } = chat.current;
  const { vault } = chat;
  const channelName = channel ? "Channel #" + channel.channelId : "Payment channel";
  const interval = `Every ${turns.at(-1)?.cadence ?? VOUCHER_CADENCE} tokens`;
  const rate = chat.price ? priceLabel(chat.price, chat.money) : chat.rateLabel;
  const model = chat.activeModel;
  return {
    model: {
      label: chat.isRelay ? "Relay model" : "Language model",
      title: model.name,
      text: chat.isRelay
        ? PROOF.UnverifiedRelay.detail
        : `Each receipt commits to the model’s ${model.numLayers} layers. You can challenge a mismatch on Stellar.`,
      facts: [
        chat.isRelay
          ? ["Replies", PROOF.UnverifiedRelay.label]
          : ["Model layers", String(model.numLayers)],
        ["Reply limit", settings.maxTokens + " tokens"],
        ["Price", rate],
      ],
      action: "Model and provider",
      go: () => nav.show("model"),
    },
    channel: channel
      ? {
          label: channelName,
          title: chat.closed
            ? "Settled"
            : settlement
              ? "Closing"
              : `${chat.money.amount(chat.remaining)} ${chat.money.unit} left`,
          text: settlement
            ? "Review the channel’s transactions and settlement details."
            : "Settle before closing this tab to collect the unused balance.",
          facts: [
            ["Total deposit", `${chat.money.meter(chat.deposit)} ${chat.money.unit}`],
            ["Metered so far", `${chat.money.meter(chat.spent)} ${chat.money.unit}`],
            ["Price", rate],
          ],
          action: "Inspect channel",
          go: () => nav.show("channel"),
        }
      : chat.free
        ? {
            label: "Free replies",
            title: freeLeft(chat.free),
            text: "The relay pays for this chat, so there is no deposit and nothing to settle.",
            facts: [["Longest reply", `${chat.free.limit.tokens.toLocaleString("en-US")} tokens`]],
            action: "Open free replies",
            go: () => nav.show("free"),
          }
        : chat.fromVault
          ? {
              label: "Starcast Vault",
              title: vault.ready ? `${shortUsdc(vault.balance)} USDC` : "Fund once",
              text: "One vault pays for every chat and model. Withdraw what you don’t use at any time.",
              facts: [
                ["Price", rate],
                ["Providers holding funds", String(vault.activeLeases.length)],
                ["Network fee per message", "None"],
              ],
              action: "Open vault",
              go: () => nav.show("vault"),
            }
          : {
              label: "Payment channel",
              title: amount(chat.deposit) + " test USDC",
              text: "One channel pays for your entire conversation. When you settle, the unused balance returns to your wallet.",
              facts: [
                ["Price", rate],
                [
                  "Token capacity",
                  chat.price ? (chat.deposit / chat.price).toLocaleString("en-US") : "—",
                ],
                ["Network fee per message", "None"],
              ],
              action: "Set deposit",
              go: () => nav.show("channel"),
            },
    vouchers: {
      label: channel ? channelName : "Payment vouchers",
      title: channel
        ? vouchers.length + (vouchers.length === 1 ? " voucher" : " vouchers")
        : interval,
      text: "Your session signs a running total off-chain. The final voucher commits to the answer and its model trace.",
      facts: [
        ["Signature", "Ed25519"],
        ["Signing interval", interval],
        ["Network fee per voucher", "None"],
      ],
      action: "View vouchers",
      go: () => nav.show("vouchers"),
    },
    benchmarks: {
      label: "Recorded run · Stellar Testnet #10",
      title: "68.39 tokens/s",
      text: "In this recorded Qwen3 run, the provider streamed 53 tokens. The unused deposit went back to the buyer.",
      facts: [
        ["Vouchers", "6"],
        ["Provider paid", "0.0053 XLM"],
        ["Refund", "1.9947 XLM"],
      ],
      action: "See benchmarks",
      go: () => nav.go("benchmarks"),
    },
    proof: {
      label: "Recorded dispute · Stellar Testnet #13",
      title: "Layer 29",
      text: "A Stellar contract checked row 412 in the disputed layer. The host’s claim differed from the result, so the buyer recovered the full deposit.",
      facts: [
        ["Host claim", "461"],
        ["On-chain result", "−39"],
        ["Refund", "2.0000 XLM"],
      ],
      action: "View dispute receipt",
      go: () => nav.go("record"),
    },
  };
}

// Normalized against the 1440 × 900 and 390 × 260 glass plates. The
// controls stay full-sized as the orbit stretches with the viewport.
const homePositions = [
  { wide: [1323, 149], phone: [35, 159], compact: 39 },
  { wide: [1256, 334], phone: [120, 135], compact: 31 },
  { wide: [1145, 498], phone: [202, 103], compact: 20 },
  { wide: [1002, 635], phone: [280, 62], compact: 6 },
  { wide: [841, 749], phone: [354, 14], compact: -11 },
];
const marks = Array.from({ length: 125 }, (_, i) => {
  const t = i / 125,
    a = 1 - t;
  const x = a ** 3 * 1338 + 3 * a * a * t * 1310 + 3 * a * t * t * 1048 + t ** 3 * 650;
  const y = a ** 3 * 44 + 3 * a * a * t * 409 + 3 * a * t * t * 654 + t ** 3 * 857;
  return (
    <path
      key={i}
      transform={`translate(${x} ${y}) rotate(${6 + t * 65})`}
      d={i % 5 ? "M8 0h3" : "M8 0h9"}
      opacity={i % 5 ? 0.24 : 0.44}
    />
  );
});

function OrbitArc({ d }: { d: string }) {
  return (
    <>
      <path d={d} opacity=".33" />
      <g
        className="sc-orbit-light"
        style={{ offsetPath: `path("${d}")` }}
        fill="#c9ffeb"
        stroke="none"
      >
        <circle r="9" opacity=".06" />
        <circle r="5" opacity=".18" />
        <path d="M0 -1 -34 0 0 1Z" opacity=".65" />
        <circle r="2" />
      </g>
    </>
  );
}

function OrbitTrack<Id extends string>({
  items,
  selected,
  select,
  controls,
  mini = false,
  leaving,
}: {
  items: readonly Point<Id>[];
  selected: Id;
  select: (id: Id, focusContent?: boolean) => void;
  controls?: string;
  mini?: boolean;
  leaving?: boolean;
}) {
  const track = useRef<HTMLElement>(null);
  const latestRef = useRef({ items, selected, select });
  latestRef.current = { items, selected, select };
  useLayoutEffect(() => {
    if (leaving) return;
    function keyboard(e: KeyboardEvent) {
      if (
        e.defaultPrevented ||
        e.isComposing ||
        e.ctrlKey ||
        e.metaKey ||
        e.altKey ||
        (!mini && document.querySelector("dialog[open], .sc-model-dropdown")) ||
        e.target instanceof HTMLTextAreaElement ||
        (e.target instanceof HTMLInputElement &&
          !(e.target.type === "range" && e.key === "Escape")) ||
        (e.target instanceof HTMLElement && e.target.isContentEditable)
      )
        return;

      const { items: curItems, selected: curSelected, select: curSelect } = latestRef.current;
      if (/^[1-9]$/.test(e.key) && Number(e.key) <= curItems.length) {
        e.preventDefault();
        const index = Number(e.key) - 1;
        track.current?.querySelectorAll("button")[index]?.focus({ preventScroll: true });
        if (curItems[index]) curSelect(curItems[index].id, false);
      } else if (!mini && (e.key === "/" || (e.key === "Escape" && curSelected !== "chat"))) {
        e.preventDefault();
        curSelect(curItems[0].id);
      }
    }
    window.addEventListener("keydown", keyboard);
    return () => window.removeEventListener("keydown", keyboard);
  }, [leaving, mini]);
  return (
    <nav ref={track} className={mini ? "sc-mini-orbit" : "sc-orbit"} aria-label="Explore Starcast">
      {!mini && (
        <svg
          className="sc-orbit-path sc-orbit-wide"
          viewBox="0 0 1440 900"
          preserveAspectRatio="none"
          fill="none"
          stroke="#b6ebdf"
          aria-hidden="true"
        >
          <OrbitArc d="M650 857C1048 654 1310 409 1338 44" />
          {marks}
        </svg>
      )}
      <svg
        className="sc-orbit-path sc-orbit-small"
        viewBox="0 0 390 260"
        preserveAspectRatio="none"
        fill="none"
        stroke="#a6ddcb"
        aria-hidden="true"
      >
        {mini ? (
          <path d="M-25 171 Q210 186 435 0" opacity=".33" />
        ) : (
          <OrbitArc d="M-30 172 Q210 132 391 -14" />
        )}
      </svg>
      {items.map(({ id, name, icon }, i) => (
        <button
          key={id}
          className="sc-point"
          aria-pressed={selected === id}
          aria-label={name}
          aria-controls={controls && `${controls}-${id}`}
          style={
            {
              ...(mini
                ? { "--mini-y": [18, 16, 10, 2, -11, -27][i] + "px" }
                : {
                    "--wide-x": homePositions[i].wide[0] / 14.4 + "%",
                    "--wide-y": homePositions[i].wide[1] / 9 + "%",
                    "--phone-x": homePositions[i].phone[0] / 3.9 + "%",
                    "--phone-y": homePositions[i].phone[1] / 2.6 + "%",
                    "--compact-y": homePositions[i].compact + "px",
                  }),
              animationDelay: `${(items.length - 1 - i) * 16}ms`,
            } as CSSProperties
          }
          aria-keyshortcuts={String(i + 1)}
          onClick={() => select(id, false)}
          onKeyDown={(e) => {
            if (!["ArrowDown", "ArrowRight", "ArrowUp", "ArrowLeft", "Home", "End"].includes(e.key))
              return;
            e.preventDefault();
            const step = /Right|Down/.test(e.key) ? 1 : -1;
            const next =
              e.key === "Home"
                ? 0
                : e.key === "End"
                  ? items.length - 1
                  : (i + step + items.length) % items.length;
            track.current?.querySelectorAll("button")[next].focus();
            if (!mini) select(items[next].id, false);
          }}
        >
          <span className="sc-orb">
            <Icon name={icon} size={23} />
          </span>
          <span className={`sc-orbit-label${id === "how" || id === "models" ? " sc-wrap-label" : ""}`}>
            {id === "benchmarks" ? (
              <>
                <span>Benchmarks</span>
                <span>Runs</span>
              </>
            ) : (
              name
            )}
            {id === "benchmarks" && <small>Recorded</small>}
            {id === "proof" && <small>Example</small>}
          </span>
        </button>
      ))}
    </nav>
  );
}

// Follow the active point to its corresponding heading without remounting the arc.
function useOrbitFlight(selected: string) {
  const flight = useRef<HTMLSpanElement>(null);
  const previous = useRef(selected);
  useLayoutEffect(() => {
    const orb = flight.current;
    const root = orb?.parentElement;
    const fly = previous.current !== selected;
    previous.current = selected;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)");
    if (!fly || !root || !orb?.showPopover || !orb.animate || reduced.matches) return;
    const dialog = root.closest("dialog");
    const track = dialog ?? root.closest(".sc-home");
    const point = track?.querySelector('.sc-point[aria-pressed="true"] .sc-orb');
    const anchor = root.querySelector(".sc-orbit-heading > .sc-icon, .sc-orbit-caption .sc-icon");
    if (!anchor || !point) return;
    const from = point.getBoundingClientRect();
    const to = anchor.getBoundingClientRect();
    // The mobile sheet starts below the viewport. Land at the final heading,
    // even on frames where the sheet is still moving into view.
    const shift = dialog ? getComputedStyle(dialog).transform : "none";
    const dy = shift === "none" ? 0 : new DOMMatrixReadOnly(shift).m42;
    const x = to.left + to.width / 2 - from.left - from.width / 2;
    const y = to.top + to.height / 2 - dy - from.top - from.height / 2;
    const duration = Math.min(530, 310 + Math.hypot(x, y) * 0.22);
    Object.assign(orb.style, {
      left: from.left + "px",
      top: from.top + "px",
      width: from.width + "px",
      height: from.height + "px",
    });
    orb.showPopover();
    const path = orb.animate(
      [
        { transform: "none", opacity: 0.97 },
        {
          transform: `translate(${x * 0.53}px,${y * 0.48 - Math.min(50, Math.abs(x) * 0.09)}px) scale(.77)`,
          opacity: 0.92,
          offset: 0.52,
        },
        { transform: `translate(${x}px,${y}px) scale(.44)`, opacity: 0 },
      ],
      { duration, easing: "cubic-bezier(.3,.66,.17,1)" },
    );
    const reveal = anchor.animate(
      [{ opacity: 0 }, { opacity: 0, offset: 0.53 }, { opacity: 1 }],
      duration,
    );
    const finish = () => {
      path.cancel();
      reveal.cancel();
      if (orb.matches(":popover-open")) orb.hidePopover();
    };
    path.onfinish = finish;
    window.addEventListener("resize", finish);
    reduced.addEventListener("change", finish);
    return () => {
      window.removeEventListener("resize", finish);
      reduced.removeEventListener("change", finish);
      finish();
    };
  }, [selected]);
  return flight;
}

interface OrbitProps {
  chat: ChatController;
  nav: Navigation;
}

export function Orbit({
  chat,
  nav,
  children,
  focusDraft,
  leaving,
}: OrbitProps & {
  children: (select: (id: HomeSection) => void) => ReactNode;
  focusDraft: () => void;
  leaving: boolean;
}) {
  const [selected, setSelected] = useState<HomeSection>("chat");
  const controls = useId();
  const flight = useOrbitFlight(selected);
  const focusAfterSwap = useRef(false);
  useBackLayer(selected !== "chat" && !leaving, () => select("chat"), 2);
  useLayoutEffect(() => {
    if (!focusAfterSwap.current) return;
    focusAfterSwap.current = false;
    if (selected === "chat") focusDraft();
    else document.getElementById(`${controls}-${selected}`)?.focus({ preventScroll: true });
  }, [selected, focusDraft, controls]);

  function select(id: HomeSection, focus = true) {
    // Orbit keeps focus for arrow navigation. Links inside a disappearing
    // pane hand it to the new section or to the draft.
    if (focus && id === "chat" && selected === "chat") focusDraft();
    focusAfterSwap.current = focus && id !== selected;
    if (id !== selected) sendLight(1);
    setSelected(id);
  }

  return (
    <>
      <div className="sc-orbit-home">
        {homeSections.map(({ id, name, icon }) => (
          <section
            key={id}
            id={`${controls}-${id}`}
            // Chat focuses its editor. A focusable wrapper steals taps from the picker in WebKit.
            tabIndex={id === "chat" ? undefined : -1}
            aria-label={name}
            aria-hidden={selected !== id}
            inert={selected !== id}
            className="sc-home-pane"
          >
            {id === "chat" ? (
              children(select)
            ) : (
              <>
                {selected === id && (
                  <span
                    ref={flight}
                    popover="manual"
                    className="sc-orb sc-flight"
                    aria-hidden="true"
                  >
                    <Icon name={icon} size={23} />
                  </span>
                )}
                <div className="sc-orbit-heading">
                  <Icon name={icon} size={20} />
                  {name}
                  {id === "models" && (
                    <button className="sc-text-action" onClick={() => nav.show("model")}>
                      <Icon name="tune" size={15} />
                      Provider settings
                    </button>
                  )}
                </div>
                <HomeSectionContent section={id} chat={chat} nav={nav} select={select} />
              </>
            )}
          </section>
        ))}
      </div>
      <div className="sc-art-slot">
        <Backdrop suspended={leaving || !!nav.panel} />
        <OrbitTrack
          items={homeSections}
          controls={controls}
          select={select}
          selected={selected}
          leaving={leaving}
        />
      </div>
    </>
  );
}

export function OrbitDialog({ chat, nav, view }: OrbitProps & { view: MainView }) {
  const [selected, setSelected] = useState<Destination>(
    view === "benchmarks" ? "benchmarks" : view === "record" ? "proof" : "channel",
  );
  const flight = useOrbitFlight(selected);
  const detail = destinations(chat, nav)[selected];
  const tool = tools.find((t) => t.id === selected)!;
  const live = selected === "channel" && !!chat.current.channel && chat.open;
  function select(id: Tool) {
    if (id !== "chat") setSelected(id);
    else if (view === "stream") nav.show(null);
    else nav.go("stream");
  }
  const content = (
    <div className="sc-orbit-detail" key={selected}>
      <span ref={flight} popover="manual" className="sc-orb sc-flight" aria-hidden="true">
        <Icon name={tool.icon} size={23} />
      </span>
      {selected === "model" ? (
        <ModelOptic />
      ) : (
        <img alt="" className="sc-orbit-art" src={`/starcast/${selected}.svg`} />
      )}
      <div className="sc-split">
        {live ? (
          <button
            className="sc-orbit-caption"
            aria-label="Inspect channel"
            title="Inspect channel"
            onClick={detail.go}
          >
            <Icon name={tool.icon} size={16} />
            {detail.label}
            <Icon name="down" className="sc-next" size={12} />
          </button>
        ) : (
          <strong className="sc-orbit-caption">
            <Icon name={tool.icon} size={16} />
            {detail.label}
          </strong>
        )}
        {live && <span className="sc-mint sc-small">Open</span>}
      </div>
      <h2>{detail.title}</h2>
      <p>{detail.text}</p>
      <dl>
        {detail.facts.map(([label, value]) => (
          <Fact key={label} label={label}>
            {value}
          </Fact>
        ))}
      </dl>
      <div className="sc-orbit-actions">
        {live ? (
          <>
            <button className="sc-button" disabled={chat.busy} onClick={() => nav.show("topup")}>
              <Icon name={chat.current.syncPending ? "refresh" : "plus"} size={16} />
              {chat.current.syncPending ? "Sync" : "Top up"}
            </button>
            <button
              className="sc-primary"
              disabled={chat.busy}
              onClick={() => nav.show(chat.canSettle ? "settle" : "channel")}
            >
              {chat.canSettle
                ? chat.tampered
                  ? "Review dispute"
                  : "Review settlement"
                : "Inspect channel"}
              <Icon name="send" size={16} />
            </button>
          </>
        ) : (
          <>
            <button className="sc-text-action" onClick={() => select("chat")}>
              <Icon name="send" className="sc-back" size={16} />
              Back to chat
            </button>
            <button className="sc-primary" onClick={detail.go}>
              {detail.action}
              <Icon name="send" size={16} />
            </button>
          </>
        )}
      </div>
    </div>
  );
  return (
    <Sheet className="sc-orbit-sheet" title="Orbit" icon="orbit" onClose={() => nav.show(null)}>
      <OrbitTrack mini items={tools} select={select} selected={selected} />
      {content}
    </Sheet>
  );
}
