import { useId } from "react";

export function ModelOptic() {
  const filter = useId();
  // Key out the black plate with a separate mask so WebKit preserves the highlights.
  return (
    <svg className="sc-orbit-art" viewBox="822 0 850 941" aria-hidden="true">
      <filter id={filter} colorInterpolationFilters="sRGB">
        <feColorMatrix
          result="mask"
          values="0 0 0 0 0
                  0 0 0 0 0
                  0 0 0 0 0
                  3 4 3 0 -0.1"
        />
        <feComposite in="SourceGraphic" in2="mask" operator="in" />
      </filter>
      <image href="/starcast/optic.png" width="1672" height="941" filter={`url(#${filter})`} />
    </svg>
  );
}
