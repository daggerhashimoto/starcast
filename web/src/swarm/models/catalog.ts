/**
 * The models that the swarm can run, smallest first: what they are, and where their files are.
 *
 * Nothing here has to be trusted. The engine only takes numbers that match the fingerprint, and the
 * fingerprint is what devices sign and what the contract knows.
 */
import { join, u32 } from "../engine.ts";
import { type Kind, rowBytes } from "./convert.ts";
import { MINI_1B, SMOL_135M, SMOL_360M, TINY } from "./roots.ts";

/** The shape of a model. `docs/SWARM.md` explains the names. */
export interface Config {
  d: number;
  layers: number;
  heads: number;
  groups: number;
  head: number;
  ff: number;
  vocab: number;
  positions: number;
  ms: number;
}

/** A file at Hugging Face. */
export interface PublishedFile {
  /** Its page, and the version of that page. */
  repository: string;
  commit: string;
  path: string;
  bytes: number;
  sha256: string;
}

/** The file with the numbers. */
export interface Weights extends PublishedFile {
  /**
   * `BF16` is what the makers trained, in the safetensors format. `Q8_0` is a GGUF file of half the size. It is
   * as good for most models, but the 360M gave worse answers with it.
   */
  kind: "BF16" | "Q8_0";
  /** The first byte of its tables. A description is in front of them. */
  start: number;
  order: Order;
  /** The same table is used for reading and for writing words. */
  tied: boolean;
  /** Sets how fast queries and keys turn with their position. */
  theta: number;
}

/** In which order a file has its tables. */
interface Order {
  /** `blk` stands for all layers. */
  tables: readonly string[];
  layer: readonly string[];
  /** Layer 10 comes right after layer 1, as in a dictionary. */
  spelled: boolean;
}

/** Only some models are good enough to answer people. The others tell stories, or guess words for a bigger one. */
export type Job = "answers" | "guesses" | "stories";

export interface KnownModel {
  name: string;
  /** Its folder on a mirror. */
  folder: string;
  maker: string;
  licence: string;
  /** The fingerprint, in hex. */
  id: string;
  config: Config;
  /** The root of every section, in hex. */
  roots: readonly string[];
  /** How many numbers it is made of. */
  numbers: number;
  /** Null if the numbers only come from mirrors. */
  weights: Weights | null;
  /** Null if this app knows the words itself. */
  tokenizer: PublishedFile | null;
  job: Job;
  /** How the model wants to be talked to. */
  chat: "story" | "smollm2" | "minicpm5";
  /** Tokens that end an answer. */
  stop: readonly number[];
}

const SMOL_ORDER: Order = {
  tables: ["token_embd", "blk", "output_norm"],
  layer: ["attn_norm", "ffn_down", "ffn_gate", "ffn_up", "ffn_norm", "attn_k", "attn_output", "attn_q", "attn_v"],
  spelled: true,
};
const MINI_ORDER: Order = {
  tables: ["output", "output_norm", "token_embd", "blk"],
  layer: ["attn_k", "attn_norm", "attn_output", "attn_q", "attn_v", "ffn_down", "ffn_gate", "ffn_norm", "ffn_up"],
  spelled: false,
};

const SMOL_TOKENIZER: PublishedFile = {
  repository: "HuggingFaceTB/SmolLM2-135M-Instruct",
  commit: "12fd25f77366fa6b3b4b768ec3050bf629380bac",
  path: "tokenizer.json",
  bytes: 2104556,
  sha256: "9ca9acddb6525a194ec8ac7a87f24fbba7232a9a15ffa1af0c1224fcd888e47c",
};

export const MODELS: readonly KnownModel[] = [
  {
    name: "Tiny stories",
    folder: "tiny",
    maker: "Andrej Karpathy",
    licence: "MIT",
    id: "35bf2cc5d4e1d2d13d7465b5679da7e4835de17eec2c2b91f714a61d24466c1f",
    config: { d: 64, layers: 5, heads: 8, groups: 4, head: 8, ff: 172, vocab: 512, positions: 1024, ms: 370728 },
    roots: TINY,
    numbers: 260032,
    weights: null,
    tokenizer: null,
    job: "stories",
    chat: "story",
    stop: [1, 2],
  },
  {
    name: "SmolLM2 135M",
    folder: "135m",
    maker: "Hugging Face",
    licence: "Apache-2.0",
    id: "dd70003eacf3e94807dd3c5d142e92e233f94a423a0497afc2e206b98bd81095",
    config: { d: 576, layers: 30, heads: 9, groups: 3, head: 64, ff: 1536, vocab: 49152, positions: 1024, ms: 131072 },
    roots: SMOL_135M,
    numbers: 134515008,
    weights: {
      repository: "bartowski/SmolLM2-135M-Instruct-GGUF",
      commit: "09816acd5d99df7be770d85ea30822623dab342c",
      path: "SmolLM2-135M-Instruct-Q8_0.gguf",
      bytes: 144811360,
      sha256: "5a1395716f7913741cc51d98581b9b1228d80987a9f7d3664106742eb06bba83",
      kind: "Q8_0",
      start: 1785952,
      order: SMOL_ORDER,
      tied: true,
      theta: 100000,
    },
    tokenizer: SMOL_TOKENIZER,
    job: "guesses",
    chat: "smollm2",
    stop: [2, 0],
  },
  {
    name: "SmolLM2 360M",
    folder: "360m",
    maker: "Hugging Face",
    licence: "Apache-2.0",
    id: "a07a6ccf83ea76a5caec34a2ed352975e17d162b89280e3c9014ce214c8c5659",
    config: { d: 960, layers: 32, heads: 15, groups: 5, head: 64, ff: 2560, vocab: 49152, positions: 1024, ms: 131072 },
    roots: SMOL_360M,
    numbers: 361821120,
    weights: {
      repository: "HuggingFaceTB/SmolLM2-360M-Instruct",
      commit: "a10cc1512eabd3dde888204e902eca88bddb4951",
      path: "model.safetensors",
      bytes: 723674912,
      sha256: "e6bffe7435d7ddc10fd3b9a9efd429dafbacb1cb17015fb5562664e7532bf86e",
      kind: "BF16",
      start: 32672,
      order: SMOL_ORDER,
      tied: true,
      theta: 100000,
    },
    tokenizer: SMOL_TOKENIZER,
    job: "answers",
    chat: "smollm2",
    stop: [2, 0],
  },
  {
    name: "MiniCPM5 1B",
    folder: "1b",
    maker: "OpenBMB",
    licence: "Apache-2.0",
    id: "9aeb256e1baf1672e8b00ff0411dc409b0a37b586f5548d0790d0095100b6aab",
    config: { d: 1536, layers: 24, heads: 16, groups: 2, head: 128, ff: 4608, vocab: 130560, positions: 1024, ms: 92682 },
    roots: MINI_1B,
    numbers: 1080632832,
    weights: {
      repository: "openbmb/MiniCPM5-1B-GGUF",
      commit: "5385560dd3e232bcc3577fd9442c332cad2facbd",
      path: "MiniCPM5-1B-Q8_0.gguf",
      bytes: 1153529216,
      sha256: "0dc7638539067268774c275a14a6ec9c7e01f7eeb2cff606c8590361fa527e4c",
      kind: "Q8_0",
      start: 5135744,
      order: MINI_ORDER,
      tied: false,
      theta: 5000000,
    },
    tokenizer: {
      repository: "openbmb/MiniCPM5-1B",
      commit: "ac83f813ba7da263c51a9f3ec37c2072597e54af",
      path: "tokenizer.json",
      bytes: 9894271,
      sha256: "3e065a558a034185fe299917b398685c1facd0169a9eea1e629eb30c171fed81",
    },
    job: "answers",
    chat: "minicpm5",
    stop: [1, 130073],
  },
];

/** The config as the engine reads it. */
export function configBytes({ config: c }: KnownModel): Uint8Array {
  return u32(c.d, c.layers, c.heads, c.groups, c.head, c.ff, c.vocab, c.positions, c.ms);
}

/** The config and the roots: what `Engine.open` calls a model. */
export function modelBytes(model: KnownModel): Uint8Array {
  const root = (hex: string) => Uint8Array.from({ length: 32 }, (_, i) => parseInt(hex.slice(2 * i, 2 * i + 2), 16));
  return join(configBytes(model), ...model.roots.map(root));
}

/** Rows and columns of a layer's tables. The names are those in the files, the order is the engine's. */
function layerTables(c: Config): [name: string, rows: number, columns: number][] {
  const [inner, grouped] = [c.heads * c.head, c.groups * c.head];
  return [
    ["attn_norm", 1, c.d],
    ["ffn_norm", 1, c.d],
    ["attn_q", inner, c.d],
    ["attn_k", grouped, c.d],
    ["attn_v", grouped, c.d],
    ["attn_output", c.d, inner],
    ["ffn_gate", c.ff, c.d],
    ["ffn_up", c.ff, c.d],
    ["ffn_down", c.d, c.ff],
  ];
}

/** Length of a section, converted. */
export function sectionBytes({ config: c }: KnownModel, section: number): number {
  const norm = 4 + 4 * c.d;
  if (section < 2) return c.vocab * (8 + c.d);
  if (section === 2) return 2 * c.positions * c.head;
  if (section === 3) return norm;
  const matrices = layerTables(c).slice(2);
  return matrices.reduce((sum, [, rows, columns]) => sum + rows * (8 + columns), 2 * norm);
}

/** How much a device downloads and holds that runs the layers `lo` to `hi - 1`. */
export function sliceBytes(model: KnownModel, lo = 0, hi = model.config.layers): number {
  const sections = [2, ...(lo === 0 ? [0] : []), ...(hi === model.config.layers ? [1, 3] : [])];
  for (let layer = lo; layer < hi; layer++) sections.push(4 + layer);
  return sections.reduce((sum, section) => sum + sectionBytes(model, section), 0);
}

/** A table of the file with the numbers. */
export interface Table {
  rows: number;
  columns: number;
  kind: Kind;
  /** Bytes of a row. */
  width: number;
  /** Its first byte in the file. */
  start: number;
}

/** All tables of the file with the numbers. They follow each other without gaps. */
export function tablesOf({ config: c, weights }: KnownModel): Map<string, Table> {
  const tables = new Map<string, Table>();
  if (!weights) return tables;
  let { start } = weights;
  const add = (name: string, rows: number, columns: number) => {
    // The norms in a file with 8 bits are not packed.
    const kind = weights.kind === "Q8_0" && rows === 1 ? "F32" : weights.kind;
    const width = rowBytes(kind, columns);
    tables.set(name, { rows, columns, kind, width, start });
    start += rows * width;
  };
  const layers = [...Array(c.layers).keys()];
  // JavaScript sorts numbers by how they are spelled.
  if (weights.order.spelled) layers.sort();
  for (const name of weights.order.tables) {
    if (name === "output_norm") add(name, 1, c.d);
    else if (name !== "blk") add(name, c.vocab, c.d);
    else {
      const shapes = new Map(layerTables(c).map(([name, ...shape]) => [name, shape]));
      for (const l of layers) for (const part of weights.order.layer) add(`blk.${l}.${part}`, ...shapes.get(part)!);
    }
  }
  return tables;
}

/** The tables that a section is made from, in the order in which the engine counts its parts. */
export function partsOf(model: KnownModel, section: number): Table[] {
  const names = {
    0: ["token_embd"],
    1: ["output_norm", model.weights?.tied ? "token_embd" : "output"],
    2: [],
    3: ["output_norm"],
  }[section] ?? layerTables(model.config).map(([name]) => `blk.${section - 4}.${name}`);
  const tables = tablesOf(model);
  return names.map((name) => tables.get(name)!);
}
