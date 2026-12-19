import {
  useEffect,
  useLayoutEffect,
  type CSSProperties,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { formatStroopsToXlm as xlm } from "../../config/contracts";
import type { ChatController } from "../../lib/useChats";
import { Fact, Sheet } from "../Controls";
import { useBackLayer } from "./useBackLayer";
import { Icon, type IconName } from "../Icon";
import { Backdrop } from "./Backdrop";
import { amount } from "./Composer";
import { ModelOptic } from "./ModelOptic";
import type { MainView, Navigation } from "./navigation";
import "../../styles/orbit.css";

const tools = [
  { id: "chat", name: "Chat", icon: "stream" },
  { id: "model", name: "Model", icon: "model" },
  { id: "channel", name: "Channel", icon: "channel" },
  { id: "vouchers", name: "Vouchers", icon: "voucher" },
  { id: "benchmarks", name: "Benchmarks", icon: "benchmarks" },
  { id: "proof", name: "Proof", icon: "proof" },
] as const satisfies readonly { id: string; name: string; icon: IconName }[];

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
  const { channel, vouchers, settings, settlement } = chat.current;
  const channelName = channel ? "Channel #" + channel.channelId : "Payment channel";
  const interval = "Every " + settings.cadence + " tokens";
  const rate = chat.rateLabel;
  const model = chat.activeModel;
  return {
    model: {
      label: `Language model · Slot #${model.slot}`,
      title: model.name,
      text: `Each receipt commits to the model’s ${model.numLayers} layers. You can challenge a mismatch on Stellar.`,
      facts: [
        ["Model layers", String(model.numLayers)],
        ["Reply limit", settings.maxTokens + " tokens"],
        ["Price per token", rate],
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
              : amount(chat.remaining) + " XLM left",
          text: settlement
            ? "Review the channel’s transactions and settlement details."
            : "Settle before leaving to collect the unused balance.",
          facts: [
            ["Total deposit", xlm(chat.deposit) + " XLM"],
            ["Metered so far", xlm(chat.spent) + " XLM"],
            ["Price per token", rate],
          ],
          action: "Inspect channel",
          go: () => nav.show("channel"),
        }
      : {
          label: "Payment channel",
          title: amount(chat.deposit) + " test XLM",
          text: "One channel pays for your entire conversation. When you settle, the unused balance returns to your wallet.",
          facts: [
            ["Price per token", rate],
            [
              "Token capacity",
              chat.price ? (chat.deposit / chat.price).toLocaleString("en-US") : "—",
            ],
            ["Gas per token", "0"],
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
        ["Gas per voucher", "0"],
      ],
      action: channel ? "View vouchers" : "Voucher settings",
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
const wide = [
  [1323, 164],
  [1283, 296],
  [1210, 415],
  [1114, 524],
  [987, 650],
  [841, 749],
];
const narrow = [
  [34, 159],
  [97, 143],
  [161, 121],
  [226, 93],
  [291, 58],
  [354, 16],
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

function OrbitTrack({
  selected,
  select,
  mini = false,
}: {
  selected: Tool;
  select: (id: Tool) => void;
  mini?: boolean;
}) {
  const track = useRef<HTMLElement>(null);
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
      {tools.map(({ id, name, icon }, i) => (
        <button
          key={id}
          className="sc-point"
          aria-pressed={selected === id}
          aria-label={name}
          style={
            {
              "--wide-x": wide[i][0] / 14.4 + "%",
              "--wide-y": wide[i][1] / 9 + "%",
              "--phone-x": narrow[i][0] / 3.9 + "%",
              "--phone-y": narrow[i][1] / 2.6 + "%",
              "--compact-y": [39, 35, 27, 17, 4, -12][i] + "px",
              "--mini-y": [18, 16, 10, 2, -11, -27][i] + "px",
              animationDelay: `${(5 - i) * 16}ms`,
            } as CSSProperties
          }
          aria-keyshortcuts={String(i + 1)}
          onClick={() => select(id)}
          onKeyDown={(e) => {
            if (!["ArrowDown", "ArrowRight", "ArrowUp", "ArrowLeft"].includes(e.key)) return;
            e.preventDefault();
            const next = (i + (/Right|Down/.test(e.key) ? 1 : -1) + tools.length) % tools.length;
            track.current?.querySelectorAll("button")[next].focus();
          }}
        >
          <span className="sc-orb">
            <Icon name={icon} size={23} />
          </span>
          <span className="sc-orbit-label">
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

interface OrbitProps {
  chat: ChatController;
  nav: Navigation;
  view?: MainView;
}

export function Orbit({
  chat,
  nav,
  view,
  children,
  focusDraft,
  leaving,
}: OrbitProps & {
  children?: ReactNode;
  focusDraft?: () => void;
  leaving?: boolean;
}) {
  const [selected, setSelected] = useState<Tool>(
    view === "benchmarks" ? "benchmarks" : view === "record" ? "proof" : view ? "channel" : "chat",
  );
  const [compact, setCompact] = useState(() => matchMedia("(max-width:900px)").matches);
  const detail = selected !== "chat" && destinations(chat, nav)[selected];
  const tool = tools.find((t) => t.id === selected)!;
  const sheet = !!view || compact;
  const details = useRef<HTMLDivElement>(null);
  const flight = useRef<HTMLSpanElement>(null);
  const flyNext = useRef(false);
  useLayoutEffect(() => {
    const root = details.current;
    const orb = flight.current;
    const fly = flyNext.current;
    flyNext.current = false;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)");
    if (!fly || !root || !orb?.showPopover || !orb.animate || reduced.matches) return;
    const dialog = root.closest("dialog");
    const track = view ? dialog : root.closest(".sc-home");
    const point = track?.querySelector('.sc-point[aria-pressed="true"] .sc-orb');
    const anchor = view
      ? root.querySelector(".sc-orbit-caption .sc-icon")
      : dialog
        ? dialog.querySelector("header h2 .sc-icon")
        : root.querySelector(".sc-orbit-heading > .sc-icon");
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
  }, [selected, sheet, view]);
  useBackLayer(!sheet && !!detail && !leaving, () => select("chat"), 2);
  const returnToInput = useRef(false);
  useLayoutEffect(() => {
    if (returnToInput.current && selected === "chat") {
      returnToInput.current = false;
      focusDraft?.();
    }
  }, [selected, focusDraft]);
  function select(id: Tool) {
    if (id === "chat" && view) {
      if (view === "stream") nav.show(null);
      else nav.go("stream");
      return;
    }
    // Slash should focus synchronously so the next key lands in the draft.
    // If a tool is open, the composer needs to become visible first.
    if (id === "chat" && selected === "chat") focusDraft?.();
    returnToInput.current = id === "chat" && selected !== "chat";
    flyNext.current = id !== "chat" && id !== selected;
    setSelected(id);
  }
  useEffect(() => {
    const q = matchMedia("(max-width:900px)");
    const update = () => setCompact(q.matches);
    q.addEventListener("change", update);
    return () => q.removeEventListener("change", update);
  }, []);
  useLayoutEffect(() => {
    if (leaving) return;
    function keyboard(e: KeyboardEvent) {
      if (
        e.defaultPrevented ||
        e.isComposing ||
        e.ctrlKey ||
        e.metaKey ||
        e.altKey ||
        (!view && (!detail || !sheet) && document.querySelector("dialog[open]")) ||
        e.target instanceof HTMLTextAreaElement ||
        e.target instanceof HTMLInputElement ||
        (e.target instanceof HTMLElement && e.target.isContentEditable)
      )
        return;
      if (/^[1-6]$/.test(e.key)) {
        e.preventDefault();
        select(tools[Number(e.key) - 1].id);
      } else if (
        (!view && !sheet && e.key === "Escape" && detail) ||
        (!view && e.key === "/" && !detail)
      ) {
        e.preventDefault();
        select("chat");
      }
    }
    window.addEventListener("keydown", keyboard);
    return () => window.removeEventListener("keydown", keyboard);
  });
  const live = view && selected === "channel" && chat.open;
  const content = detail && (
    <div className="sc-orbit-detail" key={selected} ref={details}>
      <span ref={flight} popover="manual" className="sc-orb sc-flight" aria-hidden="true">
        <Icon name={tool.icon} size={23} />
      </span>
      {!sheet && (
        <div className="sc-orbit-heading">
          <Icon name={tool.icon} size={23} />
          {tool.name}
          <button
            className="sc-icon-button"
            onClick={() => select("chat")}
            aria-label="Close details"
          >
            <Icon name="close" />
          </button>
        </div>
      )}
      {selected === "model" ? (
        <ModelOptic />
      ) : (
        <img alt="" className="sc-orbit-art" src={`/starcast/${selected}.svg`} />
      )}
      <div className="sc-split">
        <strong className="sc-orbit-caption">
          {view && <Icon name={tool.icon} size={16} />}
          {detail.label}
        </strong>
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
              onClick={() => nav.show(chat.lastTurn?.receipt ? "settle" : "channel")}
            >
              {chat.lastTurn?.receipt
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
            <button
              className="sc-primary"
              onClick={() => {
                if (!view && sheet) setSelected("chat");
                detail.go();
              }}
            >
              {detail.action}
              <Icon name="send" size={16} />
            </button>
          </>
        )}
      </div>
    </div>
  );
  return (
    <>
      {children && (
        <>
          <div className="sc-orbit-home" hidden={!!detail && !sheet}>
            {children}
          </div>
          <div className="sc-art-slot">
            <Backdrop suspended={leaving || !!nav.panel || !!(sheet && detail)} />
            <OrbitTrack select={select} selected={selected} />
          </div>
        </>
      )}
      {sheet
        ? detail && (
            <Sheet
              className="sc-orbit-sheet"
              title={view ? "Orbit" : tool.name}
              icon={view ? "orbit" : tool.icon}
              onClose={() => (view ? nav.show(null) : setSelected("chat"))}
            >
              {view && <OrbitTrack mini select={select} selected={selected} />}
              {content}
            </Sheet>
          )
        : content}
    </>
  );
}

export function OrbitDialog(props: Required<OrbitProps>) {
  return <Orbit {...props} />;
}
