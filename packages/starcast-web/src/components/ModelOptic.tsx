import { useId } from "react";

/** The glass lens that stands for a model. */
export function ModelOptic({ className = "" }: { className?: string }) {
  const filter = useId();
  // The mask takes out the black plate behind the glass. As a separate step it keeps the highlights in WebKit.
  return (
    <svg className={`optic ${className}`} viewBox="822 0 850 941" aria-hidden="true">
      <filter id={filter} colorInterpolationFilters="sRGB">
        <feColorMatrix result="mask" values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  3 4 3 0 -0.1" />
        <feComposite in="SourceGraphic" in2="mask" operator="in" />
      </filter>
      <image href="/starcast/optic.png" width="1672" height="941" filter={`url(#${filter})`} />
    </svg>
  );
}
