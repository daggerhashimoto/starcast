"""The reference for docs/SWARM.md: turns a Llama-style model into whole numbers and runs it by the rules.

It is written to be read next to the document, not to be fast. The browser engine and the contract
must give the same results, and `testdata/swarm/` holds the numbers that prove it.

    uv run python whole_ai.py convert <.gguf, llama2.c .bin or model folder> <output folder> --name NAME
    uv run python whole_ai.py run <converted folder> 1,403,407 --words 40
    uv run python whole_ai.py vectors <converted folder> <output .json> 1,403,407 --words 40
    uv run python whole_ai.py compare <model folder> <converted folder> <text file> ...
"""

import argparse
import json
import math
import struct
from dataclasses import astuple, dataclass
from hashlib import sha256
from pathlib import Path

import numpy as np

STATE, QUERY, VALUE, GATE = 12, 8, 10, 8  # fraction bits
POSITIONS = 1024
PART = 32
CHUNK = 20_000_000  # largest file of a converted model
ZERO = bytes(32)
I = np.int64


@dataclass(frozen=True)
class Config:
    d: int
    layers: int
    heads: int
    groups: int
    head: int
    ff: int
    vocab: int
    positions: int
    ms: int

    def __post_init__(self):
        assert max(self.d, self.inner) <= 16384 and self.ff <= 24575 and self.head * self.ms <= 1 << 27
        assert self.heads % self.groups == 0 and self.head % 2 == 0

    @property
    def bytes(self):
        return struct.pack("<9I", *astuple(self))

    @property
    def inner(self):
        return self.heads * self.head

    @property
    def grouped(self):
        return self.groups * self.head

    @property
    def matrices(self):
        """Rows and columns of a layer's matrices, in the order of their leaves."""
        d, inner, grouped, ff = self.d, self.inner, self.grouped, self.ff
        return {"q": (inner, d), "k": (grouped, d), "v": (grouped, d), "o": (d, inner),
                "gate": (ff, d), "up": (ff, d), "down": (d, ff)}


# ---------------------------------------------------------------- the original models

class HuggingFace:
    """A model folder with config.json and one model.safetensors."""

    NAMES = {"gain1": "input_layernorm", "gain2": "post_attention_layernorm", "q": "self_attn.q_proj",
             "k": "self_attn.k_proj", "v": "self_attn.v_proj", "o": "self_attn.o_proj",
             "gate": "mlp.gate_proj", "up": "mlp.up_proj", "down": "mlp.down_proj"}

    def __init__(self, folder):
        c = json.loads((folder / "config.json").read_text())
        assert c["hidden_act"] == "silu" and not c.get("rope_scaling") and not c.get("attention_bias")
        head = c.get("head_dim") or c["hidden_size"] // c["num_attention_heads"]
        self.config = Config(c["hidden_size"], c["num_hidden_layers"], c["num_attention_heads"],
                             c["num_key_value_heads"], head, c["intermediate_size"], c["vocab_size"],
                             POSITIONS, round(2**20 / math.sqrt(head)))
        self.theta, self.eps, self.tied = c["rope_theta"], c["rms_norm_eps"], c["tie_word_embeddings"]
        self.path = folder / "model.safetensors"
        with open(self.path, "rb") as f:
            size = struct.unpack("<Q", f.read(8))[0]
            self.index, self.base = json.loads(f.read(size)), 8 + size

    def tensor(self, name):
        entry = self.index[name]
        start, end = entry["data_offsets"]
        with open(self.path, "rb") as f:
            f.seek(self.base + start)
            raw = f.read(end - start)
        if entry["dtype"] == "BF16":
            flat = (np.frombuffer(raw, "<u2").astype(np.uint32) << 16).view(np.float32)
        else:
            assert entry["dtype"] == "F32"
            flat = np.frombuffer(raw, "<f4")
        return flat.reshape(entry["shape"])

    def layer(self, l, name):
        return self.tensor(f"model.layers.{l}.{self.NAMES[name]}.weight")

    def words_in(self):
        return self.tensor("model.embed_tokens.weight")

    def words_out(self):
        return self.words_in() if self.tied else self.tensor("lm_head.weight")

    def last_gain(self):
        return self.tensor("model.norm.weight")


def in_halves(w, head):
    """The files below pair neighbours for turning, the rules pair the two halves of a head."""
    return w.reshape(-1, head // 2, 2, w.shape[1]).transpose(0, 2, 1, 3).reshape(w.shape)


class Gguf:
    """A .gguf file of github.com/ggml-org/llama.cpp in which the matrices have 8 bits per number (Q8_0)."""

    NAMES = {"gain1": "attn_norm", "gain2": "ffn_norm", "q": "attn_q", "k": "attn_k", "v": "attn_v",
             "o": "attn_output", "gate": "ffn_gate", "up": "ffn_up", "down": "ffn_down"}

    def __init__(self, path):
        self.path, self.tables = path, {}
        with open(path, "rb") as f:
            magic, version, tables, facts = self.read(f, "4sIQQ")
            assert magic == b"GGUF" and version == 3
            about = {}
            for _ in range(facts):
                name = self.text(f)
                about[name] = self.value(f, *self.read(f, "I"))
            for _ in range(tables):
                name = self.text(f)
                shape = self.read(f, "%dQ" % self.read(f, "I"))
                self.tables[name] = shape[::-1], *self.read(f, "IQ")
            self.base = -(-f.tell() // 32) * 32
        assert about["general.architecture"] == "llama" and about.get("general.alignment", 32) == 32
        c = {name.removeprefix("llama."): value for name, value in about.items()}
        d, heads = c["embedding_length"], c["attention.head_count"]
        head = c.get("attention.key_length", d // heads)
        self.config = Config(d, c["block_count"], heads, c["attention.head_count_kv"], head, c["feed_forward_length"],
                             self.tables["token_embd.weight"][0][0], POSITIONS, round(2**20 / math.sqrt(head)))
        self.theta, self.eps = c["rope.freq_base"], c["attention.layer_norm_rms_epsilon"]
        self.tied = "output.weight" not in self.tables

    @staticmethod
    def read(f, form):
        return struct.unpack("<" + form, f.read(struct.calcsize("<" + form)))

    def text(self, f):
        return f.read(*self.read(f, "Q")).decode()

    def value(self, f, kind):
        if kind == 8:
            return self.text(f)
        if kind == 9:
            inner, count = self.read(f, "IQ")
            return [self.value(f, inner) for _ in range(count)]
        return self.read(f, "BbHhIif?  Qqd"[kind])[0]

    def table(self, name):
        shape, kind, at = self.tables[f"{name}.weight"]
        count = math.prod(shape)
        with open(self.path, "rb") as f:
            f.seek(self.base + at)
            if kind == 0:
                return np.frombuffer(f.read(4 * count), "<f4").reshape(shape)
            assert kind == 8
            block = [("scale", "<f2"), ("numbers", "i1", 32)]  # numbers that share a scale
            blocks = np.frombuffer(f.read(count // 32 * 34), block)
        return (blocks["scale"].astype(np.float32)[:, None] * blocks["numbers"]).reshape(shape)

    def layer(self, l, name):
        w = self.table(f"blk.{l}.{self.NAMES[name]}")
        return in_halves(w, self.config.head) if name in "qk" else w

    def words_in(self):
        return self.table("token_embd")

    def words_out(self):
        return self.words_in() if self.tied else self.table("output")

    def last_gain(self):
        return self.table("output_norm")


class Llama2c:
    """A .bin file of github.com/karpathy/llama2.c with shared word tables."""

    def __init__(self, path):
        raw = path.read_bytes()
        d, ff, layers, heads, groups, vocab, _ = struct.unpack("<7i", raw[:28])
        assert vocab > 0
        head = d // heads
        self.config = Config(d, layers, heads, groups, head, ff, vocab, POSITIONS, round(2**20 / math.sqrt(head)))
        self.theta, self.eps, self.tied = 10000.0, 1e-5, True
        flat, at = np.frombuffer(raw, "<f4", offset=28), 0
        self.parts = {}
        grouped = groups * head
        for name, shape in [("words", (vocab, d)), ("gain1", (layers, d)), ("q", (layers, d, d)),
                            ("k", (layers, grouped, d)), ("v", (layers, grouped, d)), ("o", (layers, d, d)),
                            ("gain2", (layers, d)), ("gate", (layers, ff, d)), ("down", (layers, d, ff)),
                            ("up", (layers, ff, d)), ("last", (d,))]:
            size = math.prod(shape)
            self.parts[name] = flat[at:at + size].reshape(shape)
            at += size

    def layer(self, l, name):
        w = self.parts[name][l]
        return in_halves(w, self.config.head) if name in "qk" else w

    def words_in(self):
        return self.parts["words"]

    words_out = words_in

    def last_gain(self):
        return self.parts["last"]


def original(path):
    return HuggingFace(path) if path.is_dir() else (Gguf if path.suffix == ".gguf" else Llama2c)(path)


# ---------------------------------------------------------------- from the original to whole numbers

def weight_rows(w, bits_in, bits_out, shared_shift=False):
    """Every row gets its own scale: int8 weights, a multiplier and a shift."""
    w = w.astype(np.float64)
    size = np.abs(w).max(1) / 127
    weights = np.rint(w / np.where(size == 0, 1, size)[:, None]).astype(np.int8)
    factor = np.ldexp(size, bits_out - bits_in)
    if shared_shift:
        shift = np.full(len(w), 26 - np.frexp(factor.max())[1])
    else:
        shift = np.minimum(26 - np.frexp(factor)[1], 62)
        shift[size == 0] = 62
    m = np.rint(np.ldexp(factor, shift)).astype("<i4")
    assert m.max() <= 1 << 26 and shift.min() >= 17
    return b"".join(struct.pack("<iI", int(a), int(b)) + row.tobytes() for a, b, row in zip(m, shift, weights))


def norm_leaf(gain):
    gain = gain.astype(np.float64)
    y = 20
    while len(gain) * np.abs(gain).max() ** 2 * 4.0**y > 32767.0**2:
        y -= 1
    whole = np.rint(gain * 4096).astype("<i4")
    assert y >= 4 and np.abs(whole).max() < 1 << 24
    return struct.pack("<I", y) + whole.tobytes(), y


def sections(source):
    """The bytes of every section, in order."""
    c = source.config
    yield weight_rows(source.words_in(), 0, STATE)
    last, y = norm_leaf(source.last_gain())
    yield weight_rows(source.words_out(), y, 0, shared_shift=True)
    angle = np.arange(c.positions)[:, None] * source.theta ** (-np.arange(0, c.head, 2) / c.head)[None]
    yield np.rint(np.concatenate([np.cos(angle), np.sin(angle)], 1) * 16384).astype("<i2").tobytes()
    yield last
    for l in range(c.layers):
        gain1, y1 = norm_leaf(source.layer(l, "gain1"))
        gain2, y2 = norm_leaf(source.layer(l, "gain2"))
        bits = {"q": (y1, QUERY), "k": (y1, QUERY), "v": (y1, VALUE), "o": (VALUE, STATE),
                "gate": (y2, GATE), "up": (y2, GATE), "down": (2 * GATE, STATE)}
        yield gain1 + gain2 + b"".join(weight_rows(source.layer(l, n), *b) for n, b in bits.items())


def leaf_sizes(c, section):
    """Bytes of the leaves of a section, as (count, size) runs."""
    if section < 2:
        return [(c.vocab, 8 + c.d)]
    if section == 2:
        return [(c.positions, 2 * c.head)]
    if section == 3:
        return [(1, 4 + 4 * c.d)]
    return [(2, 4 + 4 * c.d)] + [(rows, 8 + columns) for rows, columns in c.matrices.values()]


def merkle_root(leaves):
    row = [sha256(b"\0" + leaf).digest() for leaf in leaves]
    empty = ZERO
    while len(row) > 1:
        if len(row) % 2:
            row.append(empty)
        row = [sha256(b"\1" + row[i] + row[i + 1]).digest() for i in range(0, len(row), 2)]
        empty = sha256(b"\1" + empty + empty).digest()
    return row[0]


def section_root(c, section, data):
    leaves, at = [], 0
    for count, size in leaf_sizes(c, section):
        leaves += [data[at + i * size:at + (i + 1) * size] for i in range(count)]
        at += count * size
    assert at == len(data)
    return merkle_root(leaves)


def model_id(c, roots):
    return sha256(b"starcast-model-1" + c.bytes + b"".join(roots)).digest()


def convert(source, out, name):
    out.mkdir(parents=True, exist_ok=True)
    c, roots = source.config, []
    for i, data in enumerate(sections(source)):
        roots.append(section_root(c, i, data))
        for n in range(0, len(data), CHUNK):
            (out / f"{i}-{n // CHUNK}.bin").write_bytes(data[n:n + CHUNK])
    manifest = {"name": name, "id": model_id(c, roots).hex(), "config": list(astuple(c)),
                "chunk": CHUNK, "roots": [r.hex() for r in roots]}
    (out / "model.json").write_text(json.dumps(manifest, indent=1) + "\n")
    return manifest


# ---------------------------------------------------------------- the rules

EXP = [np.array([round(math.exp(-n / f) * 2**30) for n in range(count)], I)
       for f, count in ((1, 32), (64, 64), (4096, 64))]


def exp_neg(z):
    z = np.minimum(z, 2**17 - 1)
    return (((EXP[0][z >> 12] * EXP[1][(z >> 6) & 63]) >> 30) * EXP[2][z & 63]) >> 30


def round_shift(x, s):
    return (x + (I(1) << (s - 1))) >> s


def clip(x, m):
    return np.clip(x, -m, m)


def digits(m):
    return np.frexp(m.astype(np.float64))[1].astype(I)


def isqrt(n):
    r = np.sqrt(n.astype(np.float64)).astype(I)
    r -= r * r > n
    return r + ((r + 1) * (r + 1) <= n)


def norm(x, leaf):
    y, gain = leaf
    x = x >> np.maximum(0, digits(np.abs(x).max(-1, keepdims=True)) - 22)
    r = np.maximum(1, isqrt(((x * x).sum(-1, keepdims=True) // x.shape[-1]) << 16))
    return clip((x * gain * (1 << (y - 4))) // r, 32767)


def linear(x, matrix, less=0):
    m, shift, weights = matrix
    acc = x.astype(np.float64) @ weights.astype(np.float64).T  # below 2^53, so this is exact
    return round_shift(acc.astype(I) * m, shift - less)


def add(x, y):
    return np.clip(x + y, -(2**31), 2**31 - 1)


def silu(g):
    w = (I(1) << 45) // ((1 << 30) + exp_neg(np.abs(g) << 4))
    return (g * np.where(g < 0, 32768 - w, w)) >> 15


class Whole:
    """A converted model. Rows are int64 arrays with one line per position."""

    def __init__(self, folder):
        self.folder = folder
        self.manifest = json.loads((folder / "model.json").read_text())
        self.config = Config(*self.manifest["config"])

    def section(self, i):
        data = b"".join(p.read_bytes() for p in sorted(self.folder.glob(f"{i}-*.bin"), key=lambda p: int(p.stem.split("-")[1])))
        return data

    def matrix(self, data, rows, columns):
        cells = np.frombuffer(data, np.dtype([("m", "<i4"), ("shift", "<u4"), ("w", "i1", (columns,))]), rows)
        return cells["m"].astype(I), cells["shift"].astype(I), cells["w"]

    def norm(self, data):
        return struct.unpack("<I", data[:4])[0], np.frombuffer(data, "<i4", self.config.d, 4).astype(I)

    def layer(self, l):
        c, data = self.config, self.section(4 + l)
        size = 4 + 4 * c.d
        parts, at = {"gain1": self.norm(data), "gain2": self.norm(data[size:])}, 2 * size
        for name, (rows, columns) in c.matrices.items():
            parts[name] = self.matrix(data[at:at + rows * (8 + columns)], rows, columns)
            at += rows * (8 + columns)
        return parts

    def words(self, tokens):
        m, shift, w = self.matrix(self.section(0), self.config.vocab, self.config.d)
        return round_shift(w[tokens].astype(I) * m[tokens][:, None], shift[tokens][:, None])

    def scores(self, x):
        h = norm(x, self.norm(self.section(3)))
        m, _, w = self.matrix(self.section(1), self.config.vocab, self.config.d)
        blocks = [h.astype(np.float64) @ w[i:i + 8192].astype(np.float64).T for i in range(0, len(w), 8192)]
        return np.concatenate(blocks, 1).astype(I) * m

    def turn(self, q):
        c = self.config
        half = c.head // 2
        table = np.frombuffer(self.section(2), "<i2").reshape(c.positions, 1, c.head).astype(I)[:len(q)]
        cos, sin = table[..., :half], table[..., half:]
        a, b = q[..., :half], q[..., half:]
        return np.concatenate([(a * cos - b * sin + 8192) >> 14, (b * cos + a * sin + 8192) >> 14], -1)

    def run_layer(self, x, w):
        """One layer for positions 0 to T-1. Returns every row a device hashes."""
        c, T = self.config, len(x)
        n = norm(x, w["gain1"])
        q = self.turn(clip(linear(n, w["q"]), 8191).reshape(T, c.heads, c.head))
        k = self.turn(clip(linear(n, w["k"]), 8191).reshape(T, c.groups, c.head))
        v = clip(linear(n, w["v"]), 32767).reshape(T, c.groups, c.head)
        group = np.arange(c.heads) * c.groups // c.heads
        z, scores = np.zeros((T, c.heads, c.head), I), []
        for t in range(T):
            s = (np.einsum("hj,shj->hs", q[t], k[:t + 1, group]) * c.ms) >> 24
            e = exp_neg(s.max(-1, keepdims=True) - s)
            share = (e << 14) // e.sum(-1, keepdims=True)
            z[t] = np.einsum("hs,shj->hj", share, v[:t + 1, group]) >> 14
            scores.append(s)
        xm = add(x, linear(z.reshape(T, -1), w["o"]))
        m = norm(xm, w["gain2"])
        g, u = (clip(linear(m, w[name]), 32767) for name in ("gate", "up"))
        p = silu(g) * u
        b = np.maximum(0, digits(np.abs(p).max(-1, keepdims=True)) - 15)
        xo = add(xm, linear(p >> b, w["down"], b))
        return {"k": k, "v": v, "q": q, "s": scores, "z": z, "xm": xm, "g": g, "u": u, "xo": xo}

    def rows(self, tokens, layers=None):
        """The rows of every layer, and the state after the last one."""
        x = self.words(np.array(tokens))
        first, all_rows = x, []
        for l in range(self.config.layers):
            all_rows.append(self.run_layer(x, self.layer(l)))
            x = all_rows[-1]["xo"]
        return first, all_rows

    def generate(self, tokens, words, stop=()):
        tokens = list(tokens)
        for _ in range(words):
            _, rows = self.rows(tokens)
            tokens.append(int(self.scores(rows[-1]["xo"][-1:]).argmax()))
            if tokens[-1] in stop:
                break
        return tokens


# ---------------------------------------------------------------- what a device signs

def i16(x):
    return x.astype("<i2").tobytes()


def i32(x):
    return x.astype("<i4").tobytes()


def digest(*parts):
    return sha256(b"".join(parts)).digest()


def lists(c, rows):
    """The layer list of every position, for one layer."""
    kc, vc, out = [ZERO] * c.groups, [ZERO] * (c.groups * math.ceil(c.head / PART)), []
    for t in range(len(rows["q"])):
        kc = [digest(kc[g], digest(i16(rows["k"][t, g]))) for g in range(c.groups)]
        parts = [rows["v"][t, g, p:p + PART] for g in range(c.groups) for p in range(0, c.head, PART)]
        vc = [digest(before, i16(part)) for before, part in zip(vc, parts, strict=True)]
        out.append(kc + vc + [digest(i16(rows["q"][t]))] + [digest(i32(s)) for s in rows["s"][t]]
                   + [digest(i16(rows["z"][t])), digest(i32(rows["xm"][t])), digest(i16(rows["g"][t])),
                      digest(i16(rows["u"][t])), digest(i32(rows["xo"][t]))])
    return out


def next_token(token):
    return ZERO if token is None else b"\1" + bytes(27) + struct.pack("<I", token)


def slice_work(model, device, tokens, first, all_lists, lo, hi, following):
    """What a device signs for a slice at every position, and the sum. `following` holds the next tokens."""
    chain, work = ZERO, []
    for t, token in enumerate(tokens):
        base = digest(i32(first[t])) if lo == 0 else all_lists[lo - 1][t][-1]
        into = digest(struct.pack("<I", token)) if lo == 0 else base
        out = next_token(following[t]) if hi == model.config.layers else all_lists[hi - 1][t][-1]
        layers = [base, *(digest(*all_lists[l][t]) for l in range(lo, hi))]
        body = digest(device, *layers)
        d = digest(into, out, body)
        chain = digest(chain, d)
        work.append({"in": into.hex(), "out": out.hex(), "body": body.hex(), "sum": digest(*layers).hex(),
                     "work": d.hex(), "chain": chain.hex()})
    return work


def vectors(model, prompt, words, cuts):
    """Everything another version needs to show that it follows the same rules."""
    c = model.config
    tokens = model.generate(prompt, words)
    first, rows = model.rows(tokens)
    following = model.scores(rows[-1]["xo"]).argmax(-1).tolist()
    assert following[len(prompt) - 1:-1] == tokens[len(prompt):]
    asked = [n if t >= len(prompt) - 1 else None for t, n in enumerate(following)]
    all_lists = [lists(c, r) for r in rows]
    last = len(tokens) - 1
    device = bytes(range(32))
    return {"model": model.manifest["id"], "device": device.hex(), "prompt": len(prompt), "tokens": tokens,
            "slices": [{"lo": lo, "hi": hi,
                        "positions": slice_work(model, device, tokens, first, all_lists, lo, hi, asked)}
                       for lo, hi in zip(cuts, cuts[1:])],
            "lists": {"t": last, "layers": [[h.hex() for h in layer[last]] for layer in all_lists]}}


# ---------------------------------------------------------------- against the original

def original_scores(source, tokens):
    """The same model with ordinary decimal numbers."""
    c, T = source.config, len(tokens)
    x = source.words_in()[tokens]
    half = c.head // 2
    angle = np.arange(T)[:, None] * source.theta ** (-np.arange(0, c.head, 2) / c.head)[None]
    cos, sin = np.cos(angle)[:, None].astype(np.float32), np.sin(angle)[:, None].astype(np.float32)
    mask = np.triu(np.full((T, T), -1e30, np.float32), 1)

    def rms(x, gain):
        return x / np.sqrt((x * x).mean(-1, keepdims=True) + source.eps) * gain

    def turn(q):
        a, b = q[..., :half], q[..., half:]
        return np.concatenate([a * cos - b * sin, b * cos + a * sin], -1)

    group = np.arange(c.heads) * c.groups // c.heads
    for l in range(c.layers):
        h = rms(x, source.layer(l, "gain1"))
        q = turn((h @ source.layer(l, "q").T).reshape(T, c.heads, c.head))
        k = turn((h @ source.layer(l, "k").T).reshape(T, c.groups, c.head))[:, group]
        v = (h @ source.layer(l, "v").T).reshape(T, c.groups, c.head)[:, group]
        a = np.einsum("thd,shd->hts", q, k) / math.sqrt(c.head) + mask
        a = np.exp(a - a.max(-1, keepdims=True))
        a /= a.sum(-1, keepdims=True)
        x = x + np.einsum("hts,shd->thd", a, v).reshape(T, -1) @ source.layer(l, "o").T
        h = rms(x, source.layer(l, "gain2"))
        g = h @ source.layer(l, "gate").T
        x = x + (g / (1 + np.exp(-np.clip(g, -80, 80))) * (h @ source.layer(l, "up").T)) @ source.layer(l, "down").T
    return rms(x, source.last_gain()) @ source.words_out().T


def loss(scores, tokens):
    s = scores[:-1].astype(np.float64)
    s -= s.max(-1, keepdims=True)
    return float(np.mean(np.log(np.exp(s).sum(-1)) - s[np.arange(len(s)), tokens[1:]]))


def compare(source, model, tokens):
    """How close the whole-number model is: loss of both, and how often they pick the same next word."""
    real = original_scores(source, np.array(tokens))
    whole = model.scores(model.rows(tokens)[1][-1]["xo"]).astype(np.float64)
    whole /= 2.0 ** struct.unpack("<I", model.section(1)[4:8])[0]
    return loss(real, tokens), loss(whole, tokens), int((real.argmax(-1) == whole.argmax(-1)).sum()), len(tokens)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    p = commands.add_parser("convert")
    p.add_argument("source", type=Path)
    p.add_argument("out", type=Path)
    p.add_argument("--name", required=True)
    for name in ("run", "vectors"):
        p = commands.add_parser(name)
        p.add_argument("model", type=Path)
        if name == "vectors":
            p.add_argument("out", type=Path)
            p.add_argument("--cuts", default=None, help="layers at which the model is cut, such as 0,2,5")
        p.add_argument("tokens", type=lambda s: [int(t) for t in s.split(",")])
        p.add_argument("--words", type=int, default=40)
    p = commands.add_parser("compare")
    p.add_argument("source", type=Path)
    p.add_argument("model", type=Path)
    p.add_argument("texts", type=Path, nargs="+")
    a = parser.parse_args()
    if a.command == "convert":
        print(convert(original(a.source), a.out, a.name)["id"])
    elif a.command == "run":
        print(Whole(a.model).generate(a.tokens, a.words))
    elif a.command == "vectors":
        model = Whole(a.model)
        cuts = [int(x) for x in a.cuts.split(",")] if a.cuts else [0, model.config.layers]
        a.out.write_text(json.dumps(vectors(model, a.tokens, a.words, cuts), separators=(",", ":")) + "\n")
    else:
        from tokenizers import Tokenizer  # only needed here: uv run --with tokenizers

        source, model = original(a.source), Whole(a.model)
        words = Tokenizer.from_file(str(a.source / "tokenizer.json"))
        for text in a.texts:
            tokens = words.encode(text.read_text(), add_special_tokens=False).ids[:260]
            real, whole, same, total = compare(source, model, tokens)
            print(f"{text.name}: loss {real:.4f} as decimals, {whole:.4f} as whole numbers, same next word {same} of {total}")


if __name__ == "__main__":
    main()
