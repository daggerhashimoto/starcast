// How an answer gets written, and where it ends.   node --test tests/swarm-write.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";

import { MODELS } from "../src/swarm/models/catalog.ts";
import { messagesFor } from "../src/swarm/talk.ts";
import { Text } from "../src/swarm/text.ts";
import { write } from "../src/swarm/write.ts";

const STOP = 0;
const stops = new Set([STOP]);

/** Every word is a token here, along with the blanks before it. So is every digit and every line break. */
class Words {
  #words = ["the end"];

  encode(text) {
    return text.match(/\n| *(\p{L}+|\p{N}|[^\p{L}\p{N}\s]+)/gu).map((word) => {
      if (!this.#words.includes(word)) this.#words.push(word);
      return this.#words.indexOf(word);
    });
  }

  decoder() {
    return { push: (token) => this.#words[token], end: () => "" };
  }
}

/** Devices that go on with `said`, whatever they are asked. `wrong` can change what they say at first. */
function devices(said, wrong = {}) {
  const line = {
    reads: 0,
    confirmed: 0,
    async read(tokens, asked) {
      line.reads++;
      return tokens.slice(asked).map((_, i) => wrong[i] ?? said[i] ?? STOP);
    },
    async confirm(tokens, asked) {
      wrong = {};
      line.confirmed = tokens.length - asked;
      return line.read(tokens, asked);
    },
  };
  return line;
}

/** Has devices write an answer that would be `said`. */
async function answer(said, { most = 400, wrong } = {}) {
  const words = new Words();
  const tokens = words.encode(said);
  const text = new Text(words, stops);
  const line = devices(tokens, wrong?.(tokens));
  const onchange = (all, same) => {
    text.write(all, same);
    return text.enough(most);
  };
  const written = await write({ prompt: [1], stops, most, line, onchange });
  assert.ok(line.confirmed >= written.length, "the devices have signed for all of it");
  assert.equal(text.pieces.length, written.filter((token) => token !== STOP).length);
  return { text: `${text}`, line };
}

const often = (text) => text.repeat(40);

test("an answer that goes in circles ends after the first round", async () => {
  const cases = [
    // The circle closes in the middle of a new sentence.
    ["The sky is blue. It is very blue.", " It is very blue."],
    ["Take:\n* 2 eggs\n* 1 cup of milk", "\n* 1 cup of milk"],
    ["天空是蓝色的。海也是蓝色的。", "海也是蓝色的。"],
    // Nothing in the circle ends, so it is left out.
    ["The capital is Berlin.", " It is a city, that is a city, that is a city,"],
    // Nothing ends at all.
    ["ha ha", " ha ha"],
  ];
  for (const [right, circle] of cases) assert.equal((await answer(right + often(circle))).text, right);
});

test("it ends soon after that", async () => {
  const { line } = await answer(`One.${often(" Two, three.")}`);
  assert.ok(line.reads < 40, `${line.reads} steps`);
});

test("an answer may say similar things, and the same thing twice", async () => {
  const table = Array.from({ length: 30 }, (_, i) => `${i}. 12 × ${i} = ${12 * i}`).join("\n");
  const refrain = "Row, row, row your boat, gently down the stream.\n";
  const song = `${refrain}Merrily, merrily.\n${refrain}Life is but a dream.\n${refrain}The end`;
  for (const text of [table, song, `${"ha ".repeat(20)}ha`, `${refrain}${refrain}The end`]) {
    assert.equal((await answer(text)).text, text);
  }
});

test("a long answer ends with a whole sentence", async () => {
  const cases = [
    ["One, two. Three, four.", " Five, six, seven"],
    ["See 3.14 for more!", " Or 3"],
    ["Steps:\n1. Mix", "\n2. "],
    ["It works.", "\n\n## More about that\nAnd"],
    ["Да.", " Ответ: один, два"],
  ];
  for (const [right, rest] of cases) {
    const most = new Words().encode(right + rest).length;
    assert.equal((await answer(`${right}${rest} and so on`, { most })).text, right);
  }
  assert.equal((await answer("no end in sight", { most: 3 })).text, "no end in");
});

test("a lie may look like a circle", async () => {
  // The device says the same word again and again, until another one looks at its work.
  const wrong = (tokens) => Array(200).fill(tokens[0]);
  const said = "ha is what they say when something is funny.";
  assert.equal((await answer(said, { wrong })).text, said);
});

const [tiny, ...others] = MODELS;
const said = (messages) => messages.map(({ content }) => content).join("\n");

test("a model hears about itself, Stellar and the dollar when a question is about them, and only then", () => {
  const cases = [
    [/Starcast.*Hugging Face/, ["Who are you?", "what's your name", "Are you a real person?", "Who made you?", "How do you work?", "你好，你是谁？"]],
    [/Stellar is/, ["What is Stellar?", "how much is a lumen"]],
    [/USDC is/, ["What is USDC?", "Is a stablecoin safe?"]],
    [/Soroban is/, ["Write a Soroban contract"]],
  ];
  const model = others[0];
  for (const [note, questions] of cases) {
    for (const question of questions) assert.match(said(messagesFor(model, [], question)), note, question);
  }
  for (const question of ["What is 12 times 7?", "how are you?", "Can you make it shorter?", "What is a constellation?"]) {
    assert.deepEqual(messagesFor(model, [], question).map(({ role }) => role), ["system", "user"], question);
  }
  assert.deepEqual(messagesFor(tiny, [], "Who are you?"), [{ role: "user", content: "Who are you?" }]);
});

test("the next question only adds to what the devices have read", () => {
  const first = { question: "What is Stellar?", answer: "A blockchain.", tokens: [5, 6] };
  for (const model of MODELS) {
    const before = messagesFor(model, [], first.question);
    const after = messagesFor(model, [first], "Who made you?");
    assert.deepEqual(after.slice(0, before.length), before);
    assert.deepEqual(after[before.length], { role: "assistant", content: "A blockchain.", tokens: [5, 6] });
    assert.deepEqual(after.at(-1), { role: "user", content: "Who made you?" });
  }
});
