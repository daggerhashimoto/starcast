/** Briefly brighten the empty chat when the user types or attaches a file. */
export function sendLight(strength: number) {
  const rim = document.querySelector('.sc-rim[data-paused="false"]');
  if (!rim || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  if (rim.getAnimations().some(animation => animation.id === "pulse")) return;
  rim.animate([{ filter: "brightness(1)" }, { filter: `brightness(${1 + strength * 0.25})` }, { filter: "brightness(1)" }],
    { duration: 600, easing: "ease-out", id: "pulse" });
}
