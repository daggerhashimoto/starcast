import { useContext, useLayoutEffect, useRef } from "react";
import { newest } from "../state";
import { sky } from "./sky/scene";
import { SwarmContext } from "./useSwarm";

/** A word waits up to this many ms for the next one, so that the browser draws the text once for both. */
const PATIENCE = 50;

/**
 * The text of an answer, or of the tale. A word gets its place at once, but shows up when the light that carries it lands
 * there. Words that are taken back are crossed out first, so that nobody misses it.
 */
export function Answer({ id }: { id: number }) {
  const swarm = useContext(SwarmContext);
  const text = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const answer = text.current!;
    let shown: readonly string[] = [];
    /** From this word on, nobody knows yet whether it is right. */
    let unsure = Infinity;
    /** The pieces that say what a dare wants, as "first,last". */
    let gold = "";
    /** The elements that each piece of the text has made. */
    let made: HTMLElement[][] = [];
    /** Words that nobody sees yet, and when their light lands. */
    let hidden: { word: HTMLElement; lands: number }[] = [];
    let timer = 0;
    const show = () => {
      const now = performance.now();
      while (hidden[0]?.lands <= now) hidden.shift()!.word.classList.remove("is-new");
      clearTimeout(timer);
      if (hidden[0]) timer = window.setTimeout(show, hidden[0].lands - now + PATIENCE);
    };
    const write = (falls: boolean) => {
      const { turns, tale, doubt } = swarm.state;
      const turn = tale?.id === id ? tale : turns.find((one) => one.id === id);
      // Another tale has begun, and this one is about to go.
      if (!turn) return;
      const { words, hit } = turn;
      const from = doubt && newest(swarm.state) === turn ? doubt.word : Infinity;
      const goal = hit ? `${hit.word},${hit.word + hit.count - 1}` : "";
      const isGoal = (i: number) => !!hit && i >= hit.word && i < hit.word + hit.count;
      if (words === shown && from === unsure && goal === gold) return;
      let same = 0;
      while (same < words.length && words[same] === shown[same]) same++;
      if (same < made.length) drop(answer, made.slice(same).flat());
      made = made.slice(0, same);
      for (let i = same; i < words.length; i++) {
        const parts = put(answer, i ? words[i] : words[i].trimStart());
        made.push(parts);
        const word = parts.at(-1);
        const late = (falls && word && sky.scene?.fall(i, word, isGoal(i))) || 0;
        if (!word || !late) continue;
        word.classList.add("is-new");
        hidden.push({ word, lands: performance.now() + late });
      }
      if (from !== unsure) mark(made, "is-unsure", (i) => i >= from);
      if (goal || gold) mark(made, "is-gold", isGoal);
      unsure = from;
      gold = goal;
      shown = words;
      show();
    };
    write(false);
    // The light that carries a word is told right after the word itself.
    const stop = swarm.watch(() => queueMicrotask(() => write(true)));
    return () => {
      stop();
      clearTimeout(timer);
      answer.replaceChildren();
    };
  }, [swarm, id]);
  return <div ref={text} className="sw-answer" />;
}

function mark(made: HTMLElement[][], name: string, belongs: (i: number) => boolean) {
  made.forEach((parts, i) => parts.forEach((part) => part.classList.toggle(name, belongs(i))));
}

/**
 * Adds a piece to the end of an answer. Every paragraph is a block of its own. So the browser only lays out
 * the last one again, and a long answer takes no more work for each word than a short one.
 */
function put(answer: Element, piece: string): HTMLElement[] {
  const made: HTMLElement[] = [];
  const make = (kind: "p" | "span") => {
    const element = document.createElement(kind);
    made.push(element);
    return element;
  };
  let last = answer.querySelector("p:last-of-type");
  piece.split("\n").forEach((line, i) => {
    if (!last || (i > 0 && last.hasChildNodes())) {
      const next = make("p");
      if (last) last.after(next);
      else answer.prepend(next);
      last = next;
    } else if (i > 0) last.className = "is-apart";
    if (!line) return;
    const word = make("span");
    word.textContent = line;
    last.append(word);
  });
  return made;
}

/** Lets words fall out of the text. The right ones have their place at once. */
function drop(answer: Element, made: HTMLElement[]) {
  const words = made.filter(({ tagName }) => tagName === "SPAN");
  const places = words.map(({ offsetLeft, offsetTop }) => `left: ${offsetLeft}px; top: ${offsetTop}px`);
  words.forEach((word, i) => {
    word.className = "is-dropped";
    word.style.cssText = places[i];
  });
  answer.append(...words);
  for (const element of made) if (!words.includes(element)) element.remove();
  setTimeout(() => words.forEach((word) => word.remove()), 1400);
}
