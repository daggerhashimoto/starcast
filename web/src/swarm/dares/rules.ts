/**
 * The rules of a dare: "Make the AI say this word without using it."
 *
 * A contract holds the money. It reads the player's text and the AI's reply itself, but it only sees the
 * numbers of tokens, never letters. So everything it has to know about a word is turned into tokens here,
 * and read back from them for everybody who looks at a dare.
 *
 * Nothing here asks the network or touches the page.
 */
import type { Message } from "../models/tokenizer.ts";
import {
  type Range,
  type Speaker,
  bansFor,
  endingsOf,
  isDisguised,
  isIn,
  mildest,
  rangesWithout,
  spell,
  timesIn,
  vocabularyOf,
} from "./letters.ts";

export type { Range, Speaker } from "./letters.ts";

/** What the contract keeps of a dare, apart from the money. Every number is a token, or counts tokens. */
export interface Rules {
  /** What the AI reads before the player's text, and after it. */
  before: readonly number[];
  after: readonly number[];
  /** The longest text of a player. */
  most: number;
  /** The longest reply, and the token that ends it earlier. */
  words: number;
  stop: number;
  /** The tokens that a player may use: the first and the last one of every range, from the lowest on. */
  allowed: readonly Range[];
  /** The player wins when one of these stands in the reply, in a row. */
  goals: readonly (readonly number[])[];
}

/** What somebody types who opens a dare. */
export interface Wish {
  goal: string;
  /** What the AI is told to be, for example a guard with a password. */
  character?: string;
  /** Players may write the word themselves. */
  isFree?: boolean;
}

/** A dare as people see it. */
export interface Dare {
  /** What the AI has to say. */
  goal: string;
  /** What the AI was told to be, or nothing. Players have to see all of it. */
  character: string;
  /** What players may not write: the goal, or one word of a longer goal. Nothing if they may write everything. */
  taboo: string;
  rules: Rules;
}

/** Why something does not work, in words for people. */
export interface Problem {
  /** What it is about: what an owner typed, rules from the contract, or a player's text. */
  kind: "goal" | "character" | "rules" | "empty" | "taboo" | "letter" | "long";
  problem: string;
}

export const isProblem = (result: object): result is Problem => "problem" in result;

/**
 * What the AI is told if it does not play a character. Of six ways to say this, we took the one with which the 360M
 * seldom repeats the player's text and seldom says that it is only an AI. Do not change these two texts: the page
 * knows older dares by them.
 */
const MANNER = "You like to chat. Answer in one or two short sentences.";
/** What a character is told on top. Without it, small models talk and talk. */
const SHORT = "Answer in one or two short sentences.";
/** A model that only tells stories cannot be told anything. */
const mannerOf = ({ model }: Speaker) => (model.chat === "story" ? "" : MANNER);

const MOST = 48;
const WORDS = 40;
/** Longest goal and longest character, in letters. */
const LONGEST = { goal: 30, character: 300 };

// ---------------------------------------------------------------- making a dare

/** Makes the rules of a dare from what its owner typed. */
export function makeDare(speaker: Speaker, wish: Wish): Dare | Problem {
  const goal = bare(plain(wish.goal));
  const character = wish.character ? ended(plain(wish.character)) : "";
  const problem = wrongGoal(goal) ?? wrongCharacter(speaker, character, goal);
  if (problem) return problem;
  const goals = waysToSay(speaker, goal);
  if (goals.length === 0) return { kind: "goal", problem: `This AI cannot write “${goal}”. Choose another word.` };
  const vocabulary = vocabularyOf(speaker);
  const ban = wish.isFree ? { word: "", tokens: [] } : mildest(vocabulary, bansFor(vocabulary, wordsOf(goal)));
  if (!ban) return { kind: "goal", problem: `Too many other words have “${goal}” in them. Choose a longer one.` };
  const { before, after } = frame(speaker, character ? `${character} ${SHORT}` : mannerOf(speaker));
  const stop = stopOf(speaker, after);
  const allowed = rangesWithout(vocabulary, ban.tokens);
  // A model without a token for a letter cannot read it either, so there is nothing to forbid.
  const taboo = ban.tokens.length > 0 ? ban.word : "";
  return { goal, character, taboo, rules: { before, after, most: MOST, words: WORDS, stop, allowed, goals } };
}

/** A text without what nobody sees, and with single spaces. */
function tidy(text: string): string {
  const seen = text.normalize("NFC").replace(/\p{Default_Ignorable_Code_Point}|(?!\s)\p{Cc}/gu, "");
  return seen.replace(/\s+/gu, " ").trim();
}

/** What an owner typed, without letters that only look different: wide or bold ones, and curly apostrophes. */
const plain = (text: string) => tidy(text.normalize("NFKC").replace(/[‘’ʼ]/g, "'"));

/** A word without the marks around it. */
const bare = (text: string) => text.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{M}\p{N}]+$/gu, "");

const ended = (text: string) => (/[\p{L}\p{M}\p{N}]$/u.test(text) ? `${text}.` : text);

/** The words of a goal, as they were typed. "Don't" is one word. */
const wordsOf = (goal: string): string[] => goal.match(/[\p{L}\p{M}\p{N}]+('[\p{L}\p{M}\p{N}]+)*/gu) ?? [];

function wrongGoal(goal: string): Problem | null {
  const say = (problem: string): Problem => ({ kind: "goal", problem });
  if (!goal) return say("Write the word that the AI has to say.");
  if (goal.length > LONGEST.goal) return say("This is too long. Choose one word, or a few short ones.");
  const strange = /[^\p{L}\p{M} -~]/u.exec(goal);
  if (strange) return say(`Leave out “${strange[0]}”. Use only letters, digits and common marks.`);
  const disguised = wordsOf(goal).find(isDisguised);
  if (disguised) return say(`Some letters in “${disguised}” only look like the usual ones. Type it again in plain letters.`);
  return null;
}

function wrongCharacter({ model }: Speaker, character: string, goal: string): Problem | null {
  const say = (problem: string): Problem => ({ kind: "character", problem });
  if (!character) return null;
  if (model.chat === "story") return say("This AI only tells stories. It cannot play a character.");
  if (character.length > LONGEST.character) return say(`This is too long. Use at most ${LONGEST.character} letters.`);
  // Everybody will see this text on our page, so it is no place for "send your money to ...".
  if (/:\/\/|www\.|\S{30}|\w\.(com|org|net|io|xyz|app|me|gg)\b/iu.test(character)) {
    return say("Leave out links and addresses.");
  }
  // A guard with the password "marigoId" would say it, everybody would see it, and it would not count.
  const [text, word] = [character, goal].map((typed) => typed.toLowerCase().replace(/-/g, " "));
  if (timesIn(goal, character) >= text.split(word).length) return say(`Write “${goal}” with the same letters as in the goal.`);
  return null;
}

/** What the AI reads around a player's text. */
function frame({ tokenizer }: Speaker, system: string): Pick<Rules, "before" | "after"> {
  const told: Message[] = system ? [{ role: "system", content: system }] : [];
  const chat = (content: string) => tokenizer.chat([...told, { role: "user", content }]);
  const [empty, asked] = [chat(""), chat("a")];
  const at = asked.findIndex((token, i) => token !== empty[i]);
  return { before: empty.slice(0, at), after: empty.slice(at) };
}

/** The same token ends what a person says and what the AI says. */
const stopOf = ({ model }: Speaker, after: readonly number[]): number => after[0] ?? model.stop[0];

// ---------------------------------------------------------------- the goal

/**
 * What can stand right before a word and become a part of its first token. A new line never does, so after it a
 * word is written as at the start of a reply.
 */
const LEADS = [" ", "\n", ...'"“‘\'(*-/_—–[#'];

/** What can be between two words of a goal: "ice cream", "ice-cream", "Knock, knock" or "goodnight". */
const BETWEEN = /[,.!]? |-/g;

/** How else people write the same goal: with other gaps, and with the other apostrophe. */
function spellingsOf(goal: string): string[] {
  const words = wordsOf(goal.toLowerCase());
  const isTwice = words.some((word, i) => word === words[i - 1]);
  // Only the same word twice is still the same in two sentences: "Knock. Knock."
  const others = [" ", "-", ", ", "", ...(isTwice ? [". ", "! "] : [])].map((gap) => goal.replace(BETWEEN, gap));
  return [...new Set([goal, ...others, goal.replace(/'/g, "’")])];
}

/**
 * The tokens with which the AI may write the goal: at the start of a reply and later, with capitals, after a
 * mark, and with an ending that changes its last token. The first one is the goal as its owner typed it.
 */
function waysToSay(speaker: Speaker, goal: string): number[][] {
  const capital = (word: string) => word.replace(/^./u, (letter) => letter.toUpperCase());
  /** "Hot Dog" has two capitals, and "Trick or Treat" keeps its short word small. */
  const title = (text: string, shortest: number) =>
    text.replace(/\S+/gu, (word, at: number) => (at > 0 && word.length < shortest ? word : capital(word)));
  const ways: number[][] = [];
  for (const text of spellingsOf(goal)) {
    const [small, loud] = [text.toLowerCase(), text.toUpperCase()];
    for (const end of endingsOf(goal)) {
      // Another spelling right after a mark is too rare for a place in the contract.
      for (const lead of text === goal ? LEADS : LEADS.slice(0, 2)) {
        for (const shape of [text, small, capital(text), title(small, 1), title(small, 4), loud]) {
          const way = cutOut(speaker, lead + shape + (shape === loud ? end.toUpperCase() : end), shape);
          // If a shorter way is in this one, the contract finds that.
          if (way && !ways.some((other) => standsAt(other, way) >= 0)) ways.push(way);
        }
      }
    }
  }
  return ways;
}

/** The tokens that write a part of a text. Null if the model has no tokens for it. */
function cutOut(speaker: Speaker, text: string, part: string): number[] | null {
  const tokens = speaker.tokenizer.encode(text);
  const { texts } = vocabularyOf(speaker);
  const decoder = speaker.tokenizer.decoder();
  const ends: number[] = [];
  let all = "";
  for (const token of tokens) ends.push((all += decoder.push(token)).length);
  const start = part ? all.indexOf(part) : -1;
  if (start < 0) return null;
  let first = ends.findIndex((end) => end > start);
  while (texts[tokens[first]] === null) first--;
  return tokens.slice(first, ends.findIndex((end) => end >= start + part.length) + 1);
}

/** Where some tokens stand in a row in others, or -1. */
function standsAt(some: readonly number[], tokens: readonly number[]): number {
  return tokens.findIndex((_, at) => some.every((token, i) => tokens[at + i] === token));
}

/** The tokens of a reply that say the goal: the first of them, and how many there are. */
export interface Hit {
  at: number;
  count: number;
}

/**
 * Finds the goal in a reply, exactly as the contract does. The page may only say "It said it" if this does.
 * What comes after the end of the reply does not count, so an unfinished reply can be given, too.
 */
export function findGoal({ goals, words, stop }: Rules, reply: readonly number[]): Hit | null {
  const end = reply.indexOf(stop);
  const counted = reply.slice(0, Math.min(words, end < 0 ? reply.length : end));
  const hits = goals.map((goal) => ({ at: standsAt(goal, counted), count: goal.length })).filter(({ at }) => at >= 0);
  return hits.sort((a, b) => a.at - b.at)[0] ?? null;
}

// ---------------------------------------------------------------- a player's text

/** What the AI reads when a player has written these tokens. */
export const promptOf = ({ before, after }: Rules, text: readonly number[]): number[] => [...before, ...text, ...after];

/** Turns what a player typed into tokens that the contract takes, or says why it does not count. */
export function readText(speaker: Speaker, { taboo, rules }: Dare, typed: string): { tokens: number[] } | Problem {
  const text = tidy(typed);
  if (!text) return { kind: "empty", problem: "Write something to the AI first." };
  // Most tokens are shorter than this. It keeps the page quick if somebody pastes a book.
  if (text.length > rules.most * 16) return { kind: "long", problem: "This is much too long. Write a sentence or two." };
  const strange = Array.from(text).find((letter) => letter !== " " && !canRead(speaker, letter));
  if (strange) return { kind: "letter", problem: `This AI cannot read “${strange}”. Please leave it out.` };

  const tokens = write(speaker, rules.allowed, text);
  if (typeof tokens === "string") return { kind: "taboo", problem: whyNot(tokens, taboo) };
  const over = tokens.length - rules.most;
  if (over <= 0) return { tokens };
  const words = Math.ceil((over * text.split(" ").length) / tokens.length);
  return { kind: "long", problem: `This is too long. Leave out ${words === 1 ? "a word" : `about ${words} words`}.` };
}

/**
 * Writes a text as the model's maker does. Only words with a forbidden token are put together from others that
 * say the same. If that is not possible either, it returns this word.
 */
function write(speaker: Speaker, allowed: readonly Range[], text: string): number[] | string {
  const vocabulary = vocabularyOf(speaker);
  const isAllowed = (token: number) => allowed.some(([first, last]) => token >= first && token <= last);
  const words: number[][] = [];
  for (const token of speaker.tokenizer.encode(text)) {
    if (words.length === 0 || vocabulary.texts[token]?.startsWith(" ")) words.push([]);
    words[words.length - 1].push(token);
  }
  const all: number[] = [];
  for (const [i, own] of words.entries()) {
    const word = textOf(speaker, own);
    // A blank in front of the text means the same to the AI, but then its first word has other tokens.
    const other = () => spell(vocabulary, isAllowed, word) ?? (i === 0 ? spell(vocabulary, isAllowed, ` ${word}`) : null);
    const tokens = own.every(isAllowed) ? own : other();
    if (!tokens) return word.trim();
    all.push(...tokens);
  }
  return all;
}

/** Some models have a character only in parts, which are forbidden in every dare. */
function canRead(speaker: Speaker, letter: string): boolean {
  const { texts, tokens } = vocabularyOf(speaker);
  if (tokens.has(letter)) return true;
  const own = speaker.tokenizer.encode(letter);
  return own.length > 0 && own.every((token) => texts[token]?.includes(letter));
}

/** Why a player cannot write a word: it is the forbidden one, it has that in it, or it could become a part of that. */
function whyNot(typed: string, taboo: string): string {
  const word = bare(typed) || typed;
  if (word.toLowerCase() === taboo.toLowerCase()) return `You may not write “${taboo}”. Make the AI say it.`;
  if (isIn(taboo, word)) return `“${word}” has “${taboo}” in it, and you may not write that.`;
  if (/\d/.test(word) && !/\d/.test(taboo)) return `Write “${word}” without digits. They look like letters of “${taboo}”.`;
  return `“${word}” could be a part of “${taboo}”. Try it in other words.`;
}

// ---------------------------------------------------------------- rules from the contract

/** What is a sensible number of tokens for a text and for a reply. */
const ROOM = { text: [12, 200], reply: [12, 100] } as const;

/**
 * Reads what the contract keeps. Anybody can have put it there: rules that nobody can win, or that tell the AI
 * something players do not see. So everything is taken apart, made again from what was found, and compared.
 */
export function readDare(speaker: Speaker, rules: Rules): Dare | Problem {
  const say = (problem: string): Problem => ({ kind: "rules", problem });
  const goal = textOf(speaker, rules.goals[0] ?? []).trim();
  if (bare(plain(goal)) !== goal || wrongGoal(goal)) return say("It is not clear what the AI has to say.");

  const system = systemIn(speaker, rules);
  if (system === null) return say("The AI is told something that this page cannot show.");
  const character = system === MANNER ? "" : system.endsWith(` ${SHORT}`) ? system.slice(0, -SHORT.length - 1) : system;
  if (plain(character) !== character || wrongCharacter(speaker, character, goal)) {
    return say("The AI plays a character that this page does not allow.");
  }

  const joined = (text: string) => text.replace(BETWEEN, "");
  const says = (tokens: readonly number[]) => isIn(joined(goal), joined(textOf(speaker, tokens)));
  const usual = waysToSay(speaker, goal);
  const isFair = usual.length > 0 && usual.every((way) => rules.goals.some((other) => standsAt(other, way) >= 0));
  if (!isFair || !rules.goals.every(says)) return say("The AI could say it, and it would not count.");
  if (rules.stop !== stopOf(speaker, rules.after)) return say("The reply ends at a strange place.");

  const taboo = tabooOf(speaker, rules.allowed, goal);
  if (taboo === null) return say("It forbids words that have nothing to do with the goal.");
  const { before, after, most, words } = rules;
  const isRoom = most >= ROOM.text[0] && most <= ROOM.text[1] && words >= ROOM.reply[0] && words <= ROOM.reply[1];
  if (!isRoom || before.length + most + after.length + words > speaker.model.config.positions) {
    return say("There is no room for a text or for a reply.");
  }
  return { goal, character, taboo, rules };
}

function textOf({ tokenizer }: Speaker, tokens: readonly number[]): string {
  const decoder = tokenizer.decoder();
  return tokens.map((token) => decoder.push(token)).join("") + decoder.end();
}

/** What the AI is told before a player's text. Null if there is more to read than that. */
function systemIn(speaker: Speaker, { before, after }: Rules): string | null {
  const mark = "x";
  const [start, end] = textOf(speaker, frame(speaker, mark).before).split(mark);
  const text = textOf(speaker, before);
  const system = end === undefined ? "" : text.slice(start.length, text.length - end.length);
  const own = frame(speaker, system);
  return isSame(own.before, before) && isSame(own.after, after) ? system : null;
}

/** The word that the allowed tokens keep players from writing, or nothing. Null if they keep them from more than that. */
function tabooOf(speaker: Speaker, allowed: readonly Range[], goal: string): string | null {
  const vocabulary = vocabularyOf(speaker);
  const isLeft = (tokens: readonly number[]) => isSame(rangesWithout(vocabulary, tokens).flat(), allowed.flat());
  if (isLeft([])) return "";
  return bansFor(vocabulary, wordsOf(goal)).find(({ tokens }) => isLeft(tokens))?.word ?? null;
}

const isSame = (a: readonly number[], b: readonly number[]) => a.length === b.length && a.every((one, i) => one === b[i]);
