/** The app's symbols, all outlines of one weight. */

const drawings = {
  check: ["M3.75 12.75 9.5 18l11-12"],
  compose: ["M11 4.5H5L3 7v14h14l2-2v-6", "m9 15 1-4 9-9 3 3-9 9Z"],
  details: ["M3 6 5.5 3.5H21V18l-2.5 2.5H3Z", "M15 4v16"],
  down: ["M6 9l6 6 6-6"],
  guard: ["M4 4.5 12 2l8 2.5v8.75L18 17l-6 5-6-5-2-3.75Z", "m9 11 2.5 2.5L15.5 8.5"],
  model: ["M2 11.5l8 5L22 11M2 16.5l8 5L22 16", "M2 7l8 5 12-5.5L14 2Z"],
  open: ["M4 4.5 12 2l8 2.5v8.75L18 17l-6 5-6-5-2-3.75Z", "M3.5 20.5 20.5 3.5"],
  receipt: ["M6 3h14v14l-4 4H4V5ZM7.5 7h5M7.5 10.5h9", "M7.5 14.75l2.25 2.5 4-4"],
  search: ["M15.25 15.25 21 21M18 10a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0"],
  send: ["M12 20V4M5 11l7-7 7 7"],
  sidebar: ["M3 6 5.5 3.5H21V18l-2.5 2.5H3Z", "M9 4v16"],
  spark: ["M12 2l2.6 7.4L22 12l-7.4 2.6L12 22l-2.6-7.4L2 12l7.4-2.6Z"],
  stop: ["M6 6h12v12H6Z"],
  tune: ["M5 2v4m0 5v11m7-20v12m0 5v3m7-20v5m0 5v10", "M2.5 11V7.5l5-2V9ZM9.5 19v-3.5l5-2V17ZM16.5 12V8.5l5-2V10Z"],
  wallet: ["M21 10V8H5L3 6.5V18l2 2h16v-4M3 6.5l1.5-1.75L17 2.5V8", "M12.5 16.25v-2.5l3-3H22v5.5Z"],
} as const satisfies Record<string, readonly string[]>;

export type Drawing = keyof typeof drawings;

export function Ic({ name, size = 16 }: { name: Drawing; size?: number }) {
  return (
    <svg className="ic" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"
      strokeLinejoin="miter" strokeLinecap="square" aria-hidden="true">
      {drawings[name].map((d) => <path key={d} d={d} />)}
    </svg>
  );
}
