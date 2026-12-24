/**
 * Turns text into the numbers that a model reads, and back, exactly as its maker does.
 *
 * All four models start from small tokens and join neighbours again and again. They differ in how a text
 * is cut up before that, and in how a conversation is written down.
 */
import type { KnownModel } from "./catalog.ts";
import { type Network, loadFile } from "./source.ts";
import { WORDS } from "./tiny-words.ts";

export interface Message {
  role: "system" | "user" | "assistant";
  content: string;
  /** An answer exactly as the model wrote it. With it the devices only have to read what comes after. */
  tokens?: readonly number[];
}

export interface ChatOptions {
  /** Lets a model that can do so think before it answers. */
  thinking?: boolean;
}

export interface Tokenizer {
  /** Control tokens in the text are nothing special: they become the characters that they consist of. */
  encode(text: string): number[];
  /** Turns an answer into text, token by token. */
  decoder(): Decoder;
  /** The tokens after which the model writes its answer to the last message. */
  chat(messages: readonly Message[], options?: ChatOptions): number[];
}

export interface Decoder {
  /** Returns the characters that this token completes. Some characters take several tokens. */
  push(token: number): string;
  /** Returns what is left at the end. */
  end(): string;
}

/** Downloads what is needed, unless the browser has it already. */
export async function loadTokenizer(model: KnownModel, network?: Network): Promise<Tokenizer> {
  if (!model.tokenizer) return new StoryWords();
  const file = await loadFile(model, model.tokenizer, network);
  return new ChatWords(JSON.parse(new TextDecoder().decode(file)), model);
}

const utf8 = new TextEncoder();

class TokenDecoder implements Decoder {
  readonly #bytes: (token: number) => Uint8Array;
  readonly #text = new TextDecoder("utf-8", { ignoreBOM: true });

  constructor(bytes: (token: number) => Uint8Array) {
    this.#bytes = bytes;
  }

  push(token: number): string {
    return this.#text.decode(this.#bytes(token), { stream: true });
  }

  end(): string {
    return this.#text.decode();
  }
}

// ---------------------------------------------------------------- joining

/** For two tokens the one that stands for both. The lower its number, the earlier it is made. */
class Joints {
  readonly #joints = new Map<number, number>();

  add(left: number, right: number, both: number): void {
    this.#joints.set(left * 2 ** 20 + right, both);
  }

  /** Makes the lowest token that two neighbours can be joined to, of several the leftmost, until there is none. */
  join(tokens: number[]): number[] {
    const count = tokens.length;
    const next = tokens.map((_, i) => i + 1);
    const last = tokens.map((_, i) => i - 1);
    const both = (at: number) => this.#joints.get(tokens[at] * 2 ** 20 + tokens[next[at]]);
    const plans = new Heap();
    const look = (at: number) => {
      const token = at >= 0 && next[at] < count ? both(at) : undefined;
      if (token !== undefined) plans.add(token * 2 ** 32 + at);
    };
    for (let at = 0; at < count; at++) look(at);
    for (let plan; (plan = plans.take()) !== undefined; ) {
      const at = plan % 2 ** 32;
      const token = (plan - at) / 2 ** 32;
      // One of the two may be part of another token by now.
      if (tokens[at] === GONE || next[at] >= count || both(at) !== token) continue;
      tokens[at] = token;
      tokens[next[at]] = GONE;
      next[at] = next[next[at]];
      if (next[at] < count) last[next[at]] = at;
      look(last[at]);
      look(at);
    }
    return tokens.filter((token) => token !== GONE);
  }
}

const GONE = -1;

/** Numbers of which the smallest can be taken quickly. */
class Heap {
  readonly #items: number[] = [];

  add(item: number): void {
    const items = this.#items;
    let at = items.length;
    for (let up; at > 0 && items[(up = (at - 1) >> 1)] > item; at = up) items[at] = items[up];
    items[at] = item;
  }

  take(): number | undefined {
    const items = this.#items;
    const first = items[0];
    const item = items.pop();
    if (items.length === 0 || item === undefined) return item;
    let at = 0;
    for (let down; (down = 2 * at + 1) < items.length; at = down) {
      if (items[down + 1] < items[down]) down += 1;
      if (items[down] >= item) break;
      items[at] = items[down];
    }
    items[at] = item;
    return first;
  }
}

// ---------------------------------------------------------------- SmolLM2 and MiniCPM5

/** The parts of a maker's `tokenizer.json` that matter here. */
interface TokenizerFile {
  added_tokens: { id: number; content: string; special: boolean }[];
  model: { vocab: Record<string, number>; merges: (string | [string, string])[] };
}

/**
 * How a text is cut into words, which are joined on their own. The makers first cut out the numbers and
 * then the rest, so that blanks in front of a number stay together.
 */
const CUTS = {
  smollm2:
    /'(?:s|t|re|ve|m|ll|d)| ?\p{L}+|\p{N}| ?[^\p{White_Space}\p{L}\p{N}]+|\p{White_Space}+(?![^\p{White_Space}\p{N}])|\p{White_Space}+/gu,
  minicpm5:
    /'(?:[sSſ]|[tT]|[rR][eE]|[vV][eE]|[mM]|[lL][lL]|[dD])|[^\r\n\p{L}\p{N}]?\p{L}+|\p{N}{1,3}| ?[^\p{White_Space}\p{L}\p{N}]+[\r\n]*|\p{White_Space}*[\r\n]+|\p{White_Space}+(?![^\p{White_Space}\p{N}])|\p{White_Space}+/gu,
};

/** The makers write every byte as one visible character. */
const LETTERS = (() => {
  const isVisible = (byte: number) => (byte > 32 && byte < 127) || (byte > 160 && byte !== 173);
  let next = 256;
  return Array.from({ length: 256 }, (_, byte) => String.fromCharCode(isVisible(byte) ? byte : next++));
})();
const BYTES = new Map(LETTERS.map((letter, byte) => [letter, byte]));

class ChatWords implements Tokenizer {
  readonly #model: KnownModel;
  readonly #cut: RegExp;
  readonly #joints = new Joints();
  /** The token of every byte. SmolLM2 has none for some that hardly occur, and leaves them out. */
  readonly #bytes: (number | undefined)[];
  /** All tokens in letters. Control tokens say nothing. */
  readonly #names: string[] = [];

  constructor({ added_tokens, model: { vocab, merges } }: TokenizerFile, model: KnownModel) {
    this.#model = model;
    this.#cut = CUTS[model.chat as keyof typeof CUTS];
    this.#bytes = LETTERS.map((letter) => vocab[letter]);
    for (const merge of merges) {
      const [left, right] = typeof merge === "string" ? merge.split(" ") : merge;
      this.#joints.add(vocab[left], vocab[right], vocab[left + right]);
    }
    for (const name in vocab) this.#names[vocab[name]] = name;
    for (const { id, content, special } of added_tokens) this.#names[id] = special ? "" : content;
  }

  encode(text: string): number[] {
    const known = new Map<string, number[]>();
    const all: number[] = [];
    for (const [word] of text.matchAll(this.#cut)) {
      let tokens = known.get(word);
      if (!tokens) {
        const bytes = Array.from(utf8.encode(word), (byte) => this.#bytes[byte]);
        tokens = this.#joints.join(bytes.filter((token) => token !== undefined));
        known.set(word, tokens);
      }
      for (const token of tokens) all.push(token);
    }
    return all;
  }

  decoder(): Decoder {
    return new TokenDecoder((token) => {
      return Uint8Array.from(this.#names[token] ?? "", (letter) => BYTES.get(letter)!);
    });
  }

  chat(messages: readonly Message[], { thinking = false }: ChatOptions = {}): number[] {
    const { chat, stop } = this.#model;
    const cleaned = messages.map(({ tokens, ...message }) => {
      const isOver = tokens && stop.includes(tokens[tokens.length - 1]);
      return { ...message, tokens: isOver ? tokens.slice(0, -1) : tokens };
    });
    const script = chat === "minicpm5" ? miniChat(cleaned, thinking) : smolChat(cleaned);
    const all: number[] = [];
    let text = "";
    for (const part of [...script, null]) {
      if (typeof part === "string") text += part;
      else {
        for (const token of this.encode(text)) all.push(token);
        if (part !== null) all.push(part);
        text = "";
      }
    }
    return all;
  }
}

/** A conversation as a maker writes it down. Numbers are tokens. Strings next to each other are one text. */
type Script = (string | number)[];

function smolChat(messages: readonly Message[]): Script {
  const [START, END] = [1, 2];
  const say = ({ role, content, tokens }: Message) => {
    return [START, `${role}\n`, ...(tokens ?? [content]), END, "\n"];
  };
  const content = "You are a helpful AI assistant named SmolLM, trained by Hugging Face";
  const system = messages[0]?.role === "system" ? [] : say({ role: "system", content });
  return [...system, ...messages.flatMap(say), START, "assistant\n"];
}

function miniChat(messages: readonly Message[], thinking: boolean): Script {
  const [BEGIN, START, END, THINK, ANSWER] = [0, 130072, 130073, 8, 9];
  const withoutThinking = [THINK, "\n\n", ANSWER, "\n\n"];
  const say = ({ role, content, tokens }: Message) => {
    const isAnswer = role === "assistant";
    // Its maker does not show the model again what it thought before an earlier answer.
    const said: Script = [isAnswer ? content.replace(/^.*<\/think>\n*/s, "") : content];
    const exactly = isAnswer && tokens && !tokens.includes(ANSWER);
    return [START, `${role}\n`, ...(exactly ? [...withoutThinking, ...tokens] : said), END, "\n"];
  };
  const begin = thinking ? [THINK, "\n"] : withoutThinking;
  return [BEGIN, ...messages.flatMap(say), START, "assistant\n", ...begin];
}

// ---------------------------------------------------------------- the tiny model

/** Starts a story. The bytes come after the control tokens "unknown", "start" and "end". */
const [STORY, FIRST_BYTE, FIRST_WORD] = [1, 3, 259];

/** Works like `run.c` of llama2.c. */
class StoryWords implements Tokenizer {
  readonly #words = new Map(WORDS.map((word, i) => [word, FIRST_WORD + i]));
  readonly #joints = new Joints();

  constructor() {
    for (const [word, token] of this.#words) {
      for (let cut = 1; cut < word.length; cut++) {
        const [left, right] = [this.#words.get(word.slice(0, cut)), this.#words.get(word.slice(cut))];
        if (left !== undefined && right !== undefined) this.#joints.add(left, right, token);
      }
    }
  }

  /** Words begin with a blank, so the text gets one in front. */
  encode(text: string): number[] {
    return text === "" ? [] : this.#encode(` ${text}`);
  }

  #encode(text: string): number[] {
    const letters = Array.from(text, (letter) => {
      const token = this.#words.get(letter);
      return token === undefined ? Array.from(utf8.encode(letter), (byte) => FIRST_BYTE + byte) : [token];
    });
    return this.#joints.join(letters.flat());
  }

  decoder(): Decoder {
    return new TokenDecoder((token) => {
      if (token >= FIRST_WORD) return utf8.encode(WORDS[token - FIRST_WORD]);
      return token < FIRST_BYTE ? new Uint8Array() : Uint8Array.of(token - FIRST_BYTE);
    });
  }

  /** This model cannot answer. It goes on with the story that everybody has told so far. */
  chat(messages: readonly Message[]): number[] {
    const told = messages.flatMap(({ role, content, tokens }) => {
      if (tokens) return tokens.filter((token) => token >= FIRST_BYTE);
      return role === "assistant" ? this.#encode(content) : this.encode(content);
    });
    return [STORY, ...told];
  }
}
