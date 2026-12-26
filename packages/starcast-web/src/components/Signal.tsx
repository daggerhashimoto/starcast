import { memo } from "react";
import { Mark } from "./ui.js";

// Paired waveforms converge on the same mark as the wordmark. All geometry is local.
export const Signal = memo(function Signal() {
  return (
    <svg className="signal" width="600" height="156" viewBox="0 0 600 156" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id="lines">
          <stop stopColor="currentColor" stopOpacity="0" />
          <stop offset=".37" stopColor="currentColor" stopOpacity=".54" />
          <stop offset=".73" stopColor="currentColor" />
          <stop offset="1" stopColor="currentColor" stopOpacity="0" />
        </linearGradient>
        <g id="wave" stroke="url(#lines)" strokeWidth=".72">
          {Array.from({ length: 19 }, (_, i) => (
            <path key={i} opacity={0.72 - i * 0.021}
              d={`M0 78 C58 78 73 ${54 + i * 3} 111 ${76 + i * 1.4} S165 ${148 - i * 5} 205 ${78 - i * 1.35} S262 ${37 + i * 4} 280 78`} />
          ))}
        </g>
        <path id="spark" d="M0 -4V4M-4 0H4" stroke="currentColor" strokeWidth="1.1" />
      </defs>
      <use href="#wave" />
      <use href="#wave" transform="rotate(180 300 78)" />
      <g stroke="currentColor">
        <circle cx="300" cy="78" r="48" opacity=".28" strokeWidth=".8" />
        <circle cx="300" cy="78" r="64" opacity=".42" strokeDasharray="1 5" />
        <path d="M300 1v34M300 121v34M264 78h-26m98 0h26" opacity=".48" strokeWidth=".8" />
      </g>
      <g opacity=".75">
        <use href="#spark" x="96" y="43" /><use href="#spark" x="429" y="123" />
        <use href="#spark" x="211" y="119" /><use href="#spark" x="389" y="37" />
      </g>
      {[[58, 97], [110, 117], [150, 46], [181, 23], [221, 31], [260, 133], [407, 141],
        [344, 18], [480, 103], [520, 45], [535, 110], [457, 26], [129, 139], [183, 91],
        [82, 68], [394, 95], [570, 71], [148, 77], [471, 75], [334, 44], [266, 112]].map(([cx, cy], i) =>
        <circle key={i} cx={cx} cy={cy} r={i > 16 ? 2.2 : i % 3 ? 1 : 1.4} fill="currentColor" opacity={i > 16 ? 1 : 0.6} />)}
      <g transform="translate(270 48)"><Mark size={60} /></g>
    </svg>
  );
});
