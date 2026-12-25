// The second path is the inset mint facet of each Starcast symbol.
type Drawing = readonly [edge: string, facet?: string, detail?: string | null, style?: "line"];
const drawings = {
  branch: ["M5 3v11l6 6h8M15 16l4 4-4 2", "M5 14l7-8h8M16 2l4 4-4 4", null, "line"],
  again: ["M21 11a9 9 0 0 0-15-5L3 9M3 13a9 9 0 0 0 15 5l3-3", "M3 3v6h6m6 6h6v6", null, "line"],
  onward: ["M3 5l11 7-11 7Z", "M13 5l8 7-8 7", null, "line"],
  wrap: ["M3 5h17M3 11h13a4 4 0 0 1 0 8h-5M3 17h3", "m14 15-4 4 4 3", null, "line"],
  commands: ["M8 8V5a3 3 0 1 0-3 3h14a3 3 0 1 0-3-3v14a3 3 0 1 0 3-3H5a3 3 0 1 0 3 3V8", "M9 9h6v6H9Z"],
  acknowledged: ["M3 7V4l6-3h9v12.5l-6 3H3V7ZM6 7h8M6 10h5", "M8 19v2h7l6-3v-9h-1", null, "line"],
  validSignature: [
    "M2 8V5l6-3h6M2 18h3l3-7 1.5 5 2.5-3 1 1M22 9V4l-2-2",
    "m12 18 3.2 3L22 13",
    null,
    "line",
  ],
  disputedRow: ["M2 10l4-2v11l-4 2ZM18 10l4-2v11l-4 2Z", "M10 4l4-2v16l-4 2Z"],
  returned: ["M4 5l5-2h10v5M3 13h10l4-2h4v8l-4 2H3v-8Z", "M10 9 6 13l4 4M6 13h9l6-3", null, "line"],
  stream: [
    "M1.5 12h5M17.5 12h5M3 7.5h4.5M16.5 16.5H21",
    "M8 18c2.5 4 6.25-1 8-6 1.25-3.5 1.75-8-1-8.5S8.75 7.5 7.5 12",
    "m10.5 12 3-1.25-1.5 2.5Z",
    "line",
  ],
  benchmarks: [
    "M2 20.5h20M3.5 17v-6l2-2h1.25v8M10.25 17V5.5l2-2h1.25V17",
    "M17 17v-6.5l2-2h1.5V17Z",
  ],
  ledger: [
    "M3 20.5V5.75L5.5 3H20v6.5M7 7h9M7 11.5h4M3 20.5h6",
    "M12.5 17.5v3h5l4-4v-3h-5Z",
    "M14 17h6",
  ],
  wallet: [
    "M21 10V8H5L3 6.5V18l2 2h16v-4M3 6.5l1.5-1.75L17 2.5V8",
    "M12.5 16.25v-2.5l3-3H22v5.5Z",
    "M17.5 13.5h.15",
  ],
  channel: ["M2 6.5 9 3v14.5L2 21ZM15 6.5 22 3v14.5L15 21Z", "M5.5 12h13", null, "line"],
  model: ["M2 11.5l8 5L22 11M2 16.5l8 5L22 16", "M2 7l8 5 12-5.5L14 2Z", "M8 7l7.5-.5"],
  tune: [
    "M5 2v4m0 5v11m7-20v12m0 5v3m7-20v5m0 5v10",
    "M2.5 11V7.5l5-2V9ZM9.5 19v-3.5l5-2V17ZM16.5 12V8.5l5-2V10Z",
  ],
  voucher: [
    "M6 3h14v14l-4 4H4V5ZM16 21v-4h4M7.5 7h5M7.5 10.5h9",
    "M7.5 14.75l2.25 2.5 4-4",
    null,
    "line",
  ],
  audit: ["M7 6 1.75 12 7 18M17 6l5.25 6L17 18", "M9 21 15 3", null, "line"],
  unitTest: ["M8 3H5L3 5v16h5M16 3h5v16l-2 2h-3", "m7 12 3.5 3.5L17 8", null, "line"],
  proof: ["M6.5 9 2.5 11V21l4-2ZM21.5 9l-4 2v10l4-2Z", "M9.5 5 14.5 2.5v12l-5 2.5Z"],
  guard: ["M4 4.5 12 2l8 2.5v8.75L18 17l-6 5-6-5-2-3.75ZM4 5l8 3 8-3", "m9 15 6-5", null, "line"],
  refund: ["M3 8h12.5a6 6 0 0 1 0 12h-4M8.5 2.75 3 8l5.5 5.25", "M3.25 21v-3.75l5-2.25v3.75Z"],
  dispute: ["M8.75 4.5 3 7.5v13l6-3M15.25 19 21 16V3l-6 3", "m13 3-3 8 4 2-3 8", null, "line"],
  bisection: ["M2.5 4.25H21.5M5.5 9.5h13M8 14.75h8", "m10.75 21 2.5-3", null, "line"],
  price: ["M10 4.25H5L3 6v5h5l2-2Zm4 8.75h5l2 2v5h-5l-2-2Z", "m17.5 2.75-11 18.5", null, "line"],
  credits: [
    "M3.7 6.5a8.3 3.8 0 1 0 16.6 0 8.3 3.8 0 1 0-16.6 0M3.7 6.5v10.8a8.3 3.8 0 0 0 16.6 0V6.5",
    "M3.7 11.9a8.3 3.8 0 0 0 16.6 0M8.5 10v5m7 1v4",
    null,
    "line",
  ],
  how: ["M2.7 12a9.3 9.3 0 1 0 18.6 0 9.3 9.3 0 1 0-18.6 0", "M9.5 7.8l7 4.2-7 4.2Z"],
  faq: [
    "M3 5l2-2h14l2 2v11l-2 2h-8l-5.4 3v-3H3Z",
    "M9.5 8.2A2.6 2.6 0 0 1 12 6.4c1.52 0 2.5.9 2.5 2.15 0 1.88-2.5 1.82-2.5 3.57M12 14.8h.01",
    null,
    "line",
  ],
  spark: ["M12 2l2.6 7.4L22 12l-7.4 2.6L12 22l-2.6-7.4L2 12l7.4-2.6Z"],
  screen: ["M3 4h18v13H3Z", "M8 21h8m-4-4v4", null, "line"],
  gem: [
    "M12 2l10 10-10 10L2 12Z",
    "M12 2l4 10-4 10-4-10Z",
    "M2 12h20M7 7l5-1.5L17 7M7 17l5 1.5 5-1.5",
  ],
  meter: [
    "M3 18V11l5-6h8l5 6v7M5.5 13h1M17.5 13h1M8.4 9.5l.4.4",
    "M9 18l1.5-2.25h3L15 18l-1.5 2.25h-3Z",
    "M12.5 15.5 15 9",
  ],
  signature: ["M2.5 15.75h5l3-7.5 3 7.5H17M2.5 20.25H21.5", "M16.25 9V5l5-2v4Z"],
  math: ["M9 3 4 9v6l5 6M15 3l5 6v6l-5 6", "M9 14.5V10l6-2.5V12Z"],
  network: [
    "M3 12a9 9 0 0 0 13.5 7.75M21 12A9 9 0 0 0 7.5 4.25",
    "M4 19 21 5M2 10 7.5 5.5M16.5 18.5 22 14",
    null,
    "line",
  ],
  send: ["M3.5 12h16M13 5l7 7-7 7"],
  launch: ["M4.5 19.5 19 5M7.5 5H19v11.5"],
  down: ["M6 9l6 6 6-6"],
  enter: ["M21 5v9H4M10 8l-6 6 6 6"],
  orbit: [
    "M2.7 15.4c.6-3.1 5.3-7.6 10.4-10s9.2-2 8.5 1.6c-.7 3.4-5.5 8-10.5 10.3s-9.2 1.9-8.4-1.9Z",
    "M9 12a3 3 0 1 0 6 0 3 3 0 1 0-6 0Zm8.5 5.5-1 3h2l2-3Z",
  ],
  prompts: ["M3 6h6v5H3zm12 8h6v5h-6ZM3 19h5l3-4", "M16 3v7m-3.5-3.5h7", null, "line"],
  attach: [
    "m20.5 11.5-8.75 8.75a5.5 5.5 0 0 1-7.78-7.78l9.2-9.2a3.75 3.75 0 0 1 5.3 5.3l-9.2 9.2a2 2 0 0 1-2.83-2.83l8.1-8.1",
    "m13.5 7.5-5.7 5.7",
    null,
    "line",
  ],
  file: [
    "M5 3h9l5 5v13H5Z",
    "M14 3v5h5M8.5 13h7M8.5 16.5h4.5",
    null,
    "line",
  ],
  plus: ["M3 12h18M12 3v18"],
  check: ["M3.75 12.75 9.5 18l11-12"],
  chats: ["M3 3h18v15H10l-5 4v-4H3ZM9 3v15", "M13 8h5m-5 4h3", null, "line"],
  compose: ["M11 4.5H5L3 7v14h14l2-2v-6", "m9 15 1-4 9-9 3 3-9 9Z", "m16 5 3 3"],
  copy: ["M5 16H2.75V5.5L5 3.25H15V6", "M8 11l2.5-2.5H21v12.75H8Z"],
  close: ["M5 5l14 14M5 19 19 5"],
  attention: ["M12 2.5 22 20H2ZM12 9v4.5", "M12 16.5h.01", null, "line"],
  search: [
    "M15.25 15.25 21 21M18 10a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0",
    "M7.5 10.5 12.5 7",
    null,
    "line",
  ],
  refresh: [
    "M20 9a8.5 8.5 0 0 0-15-2L3 10m1 5a8.5 8.5 0 0 0 15 2l2-3",
    "M3 4.5V10h5.5M21 19.5V14h-5.5",
    null,
    "line",
  ],
  stop: ["M4.5 8 8 4.5h11.5V16L16 19.5H4.5Z"],
  remove: ["M5 6v13l2 2h10l2-2V6M2.5 6h19M9 6V3h6v3", "M10 10v7m4-7v7", null, "line"],
  archive: ["M4 9v11h16V9M2 4h20v5H2Z", "M9 13h6", null, "line"],
  edit: ["M3 21h18M15.5 5.5l3 3", "M4 17.5l1-4L17.5 1.75l3.5 3.5-12.5 11.5Z"],
  more: ["M4 11.25h1.5v1.5H4Zm7 0h1.5v1.5H11Zm7 0h1.5v1.5H18Z"],
  arrowDown: ["M12 3v17m-7-7 7 7 7-7"],
  sidebar: ["M3 6 5.5 3.5H21V18l-2.5 2.5H3Z", "M9 4v16M5.75 9H6m-.25 4H6", null, "line"],
  loading: ["M21 12a9 9 0 1 1-9-9", "M15.5 3.75 20 7.5", null, "line"],
  info: ["M3 12a9 9 0 1 0 18 0 9 9 0 0 0-18 0", "M12 11v6m0-10v.35", null, "line"],
  history: ["M3 10a9 9 0 1 1 1.5 7M2.5 4v6h6", "M12 7v5l3 2", null, "line"],
} as const satisfies Record<string, Drawing>;

export type IconName = keyof typeof drawings;
export function Icon({
  name,
  size = 18,
  className = "",
}: {
  name: IconName;
  size?: number;
  className?: string;
}) {
  const [edge, facet, detail, style]: Drawing = drawings[name];
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinejoin="miter"
      strokeLinecap="square"
      aria-hidden="true"
      className={`sc-icon ${className}`}
    >
      <path d={edge} />
      {facet && (
        <path
          d={facet}
          stroke="var(--facet, currentColor)"
          fill={style === "line" ? "none" : "var(--facet, currentColor)"}
          fillOpacity=".23"
        />
      )}
      {detail && <path d={detail} stroke="var(--facet, currentColor)" />}
    </svg>
  );
}
export function Star({ size = 34 }: { size?: number }) {
  return (
    <svg
      className="sc-star"
      width={size}
      height={size}
      viewBox="0 0 40 40"
      fill="currentColor"
      aria-hidden="true"
    >
      <path d="M27 0 26 11 40 8 25 18H1L15 14 9 5 20 10ZM13 40 14 29 0 32 15 22H39L25 26 31 35 20 30Z" />
    </svg>
  );
}
