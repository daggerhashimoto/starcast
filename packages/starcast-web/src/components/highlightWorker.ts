import hljs from "highlight.js/lib/common";

export type HighlightInput = { language: string; value: string };
export type HighlightResult = { id: number; ok: true; html: string } | { id: number; ok: false };

globalThis.addEventListener("message", ({ data }: MessageEvent<HighlightInput & { id: number }>) => {
  const { id, language, value } = data;
  let result: HighlightResult = { id, ok: false };
  try {
    if (!Object.hasOwn(Object.prototype, language) && hljs.getLanguage(language)) {
      const html = hljs.highlight(value, { language, ignoreIllegals: true }).value;
      // Dense tokens can expand into thousands of spans even for a short input.
      if (html.length <= 200_000) result = { id, ok: true, html };
    }
  } catch {
    // Keep the original text when a grammar fails.
  }
  globalThis.postMessage(result);
});

globalThis.postMessage({ type: "ready" });
