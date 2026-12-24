/** Keeps the end of a growing text in view, until somebody scrolls up to read. Returns how to stop. */
export function follow(view: Element, text: Element): () => void {
  let follows = true;
  let { scrollTop, scrollHeight } = view;
  const onscroll = () => {
    const isAtEnd = view.scrollHeight - view.scrollTop - view.clientHeight < 60;
    follows = isAtEnd || (follows && view.scrollTop >= scrollTop);
    scrollTop = view.scrollTop;
  };
  const size = new ResizeObserver(() => {
    if (follows && view.scrollHeight > scrollHeight) view.scrollTop = view.scrollHeight;
    scrollHeight = view.scrollHeight;
  });
  size.observe(text);
  view.addEventListener("scroll", onscroll, { passive: true });
  return () => {
    size.disconnect();
    view.removeEventListener("scroll", onscroll);
  };
}
