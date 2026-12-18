import { useId } from "react";

export function ModelOptic() {
  const filter = useId();
  // The wide benchmark artwork places the lens on the right half of a black plate.
  // Center that portion and key out black even inside an isolated animation layer.
  return (
    <svg className="sc-orbit-art" viewBox="822 0 850 941" aria-hidden="true">
      <filter id={filter} colorInterpolationFilters="sRGB">
        <feColorMatrix
          values="1 0 0 0 0
                  0 1 0 0 0
                  0 0 1 0 0
                  3 4 3 0 -0.1"
        />
      </filter>
      <image href="/starcast/optic.png" width="1672" height="941" filter={`url(#${filter})`} />
    </svg>
  );
}
