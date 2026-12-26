import assert from "node:assert/strict";
import { test } from "node:test";
import { type AllHandlers, answer } from "../src/main/ipc.js";
import { CALLS, ERROR_CODES, EVENTS } from "../src/shared/contract.js";
import { DesktopError } from "../src/shared/errors.js";

const SECRET = `S${"A".repeat(55)}`;
const handlers = (some: Partial<AllHandlers>) => some as AllHandlers;

test("every call checks what it is given", async () => {
  for (const name of Object.keys(CALLS) as (keyof typeof CALLS)[]) {
    let ran = false;
    const reply = await answer(name, { surprise: 1 }, handlers({ [name]: async () => (ran = true) }));
    assert.equal(!reply.ok && reply.error.code, "bad_request", name);
    assert.equal(ran, false, name);
  }
});

test("an error message never repeats the value", async () => {
  const reply = await answer("wallet.signMessage", { messageHex: SECRET }, handlers({}));
  assert.equal(reply.ok, false);
  assert.doesNotMatch(JSON.stringify(reply), /SAAA/);
});

test("an answer that breaks the contract does not reach the page", async () => {
  const reply = await answer(
    "wallet.state",
    undefined,
    handlers({ "wallet.state": async () => ({ status: "none", canStore: true, seed: SECRET }) as never }),
  );
  assert.equal(reply.ok, false);
  assert.doesNotMatch(JSON.stringify(reply), /SAAA/);
});

test("errors keep their code, and unexpected ones say nothing", async () => {
  const failing = (err: Error) => answer("proxy.start", undefined, handlers({ "proxy.start": () => Promise.reject(err) }));
  assert.deepEqual(await failing(new DesktopError("port_in_use", "Port 8377 is taken.")), {
    ok: false,
    error: { code: "port_in_use", message: "Port 8377 is taken." },
  });
  const reply = await failing(new Error("/home/someone/secret"));
  assert.equal(!reply.ok && reply.error.code, "failed");
  assert.doesNotMatch(JSON.stringify(reply), /someone/);
});

test("states carry exactly their own fields", () => {
  const read = EVENTS["proxy.state"];
  assert.deepEqual(read({ status: "stopped", error: null }, "x"), { status: "stopped", error: null });
  assert.throws(() => read({ status: "stopped" }, "x"));
  assert.throws(() => read({ status: "starting", token: "t" }, "x"));
  assert.throws(() => read({ status: "toString" }, "x"));
  for (const code of ERROR_CODES) read({ status: "stopped", error: { code, message: "" } }, "x");
});

test("a model server must be on this machine", () => {
  const settings = {
    backend: "ollama",
    model: "qwen3:8b",
    priceInputNusd: 1,
    priceOutputNusd: 2,
    startWithApp: false,
  };
  const read = CALLS["seller.configure"].params;
  read({ ...settings, baseUrl: "http://127.0.0.1:11434" }, "x");
  for (const baseUrl of ["http://192.168.1.2:11434", "http://127.0.0.1.example.com:80", "https://example.com", "http://a@127.0.0.1:80"]) {
    assert.throws(() => read({ ...settings, baseUrl }, "x"), baseUrl);
  }
});
