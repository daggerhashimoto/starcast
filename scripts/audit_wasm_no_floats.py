#!/usr/bin/env python3
"""Audit compiled Soroban WASM binaries for zero floating-point types and opcodes.

Parses WASM sections (Type, Global, Function/Code) directly in pure Python
to verify that no `f32` (0x7D), `f64` (0x7C), or float instructions appear
anywhere in the module.
"""

from __future__ import annotations

import pathlib
import sys

FLOAT_VALTYPES = {0x7D: "f32", 0x7C: "f64"}
# Core WASM float opcodes: loads/stores, consts, comparisons, arithmetic, conversions, reinterpret
FLOAT_OPCODES = (
    set(range(0x2A, 0x2C))  # f32.load, f64.load
    | set(range(0x38, 0x3A))  # f32.store, f64.store
    | {0x43, 0x44}  # f32.const, f64.const
    | set(range(0x5B, 0x67))  # f32/f64 comparisons
    | set(range(0x8B, 0xA7))  # f32/f64 arithmetic
    | set(range(0xA8, 0xAC))  # i32.trunc_f32/f64 (0xAC/0xAD are integer i64.extend_i32_s/u!)
    | set(range(0xAE, 0xC0))  # i64.trunc_f32/f64, f32/f64.convert, demote, promote, reinterpret
)
# Prefix 0xFC saturating float-to-int truncations: sub-opcodes 0..=7
FLOAT_FC_SUBOPCODES = set(range(0, 8))


def read_uleb(buf: bytes, pos: int) -> tuple[int, int]:
    result = 0
    shift = 0
    while True:
        b = buf[pos]
        pos += 1
        result |= (b & 0x7F) << shift
        if (b & 0x80) == 0:
            return result, pos
        shift += 7


def read_sleb(buf: bytes, pos: int) -> tuple[int, int]:
    result = 0
    shift = 0
    while True:
        b = buf[pos]
        pos += 1
        result |= (b & 0x7F) << shift
        shift += 7
        if (b & 0x80) == 0:
            if b & 0x40:
                result |= -(1 << shift)
            return result, pos


def skip_valtype_list(buf: bytes, pos: int, float_hits: list[str], ctx: str) -> int:
    count, pos = read_uleb(buf, pos)
    for _ in range(count):
        vt = buf[pos]
        pos += 1
        if vt in FLOAT_VALTYPES:
            float_hits.append(f"{ctx}: valtype {FLOAT_VALTYPES[vt]}")
    return pos


def scan_expr(buf: bytes, pos: int, end: int, float_hits: list[str], ctx: str) -> int:
    ops = 0
    while pos < end:
        op = buf[pos]
        pos += 1
        ops += 1
        if op in FLOAT_OPCODES:
            float_hits.append(f"{ctx}: float opcode 0x{op:02x}")
            return ops

        # Skip immediates accurately for standard WASM v1 opcodes
        if op in (0x02, 0x03, 0x04):  # block, loop, if
            bt = buf[pos]
            if bt in FLOAT_VALTYPES:
                float_hits.append(f"{ctx}: blocktype {FLOAT_VALTYPES[bt]}")
            if bt in (0x40, 0x7F, 0x7E, 0x7D, 0x7C):
                pos += 1
            else:
                _, pos = read_sleb(buf, pos)
        elif op in (0x0C, 0x0D, 0x10, 0x20, 0x21, 0x22, 0x23, 0x24):
            _, pos = read_uleb(buf, pos)
        elif op == 0x0E:  # br_table
            n, pos = read_uleb(buf, pos)
            for _ in range(n + 1):
                _, pos = read_uleb(buf, pos)
        elif op == 0x11:  # call_indirect
            _, pos = read_uleb(buf, pos)
            _, pos = read_uleb(buf, pos)
        elif 0x28 <= op <= 0x3E:  # memarg: align, offset
            _, pos = read_uleb(buf, pos)
            _, pos = read_uleb(buf, pos)
        elif op in (0x3F, 0x40):  # memory.size, memory.grow
            pos += 1
        elif op in (0x41, 0x42):  # i32.const, i64.const
            _, pos = read_sleb(buf, pos)
        elif op == 0xFC:
            sub, pos = read_uleb(buf, pos)
            if sub in FLOAT_FC_SUBOPCODES:
                float_hits.append(f"{ctx}: float 0xFC sub-opcode {sub}")
            elif sub in (8, 10):  # memory.init, memory.copy
                _, pos = read_uleb(buf, pos)
                _, pos = read_uleb(buf, pos)
            elif sub in (9, 11):  # data.drop, memory.fill
                _, pos = read_uleb(buf, pos)
    return ops


def audit_wasm(path: pathlib.Path) -> tuple[int, int, int, list[str]]:
    data = path.read_bytes()
    assert data[:4] == b"\x00asm", f"{path} is not a valid WASM binary"
    pos = 8
    float_hits: list[str] = []
    num_funcs = 0
    total_ops = 0

    while pos < len(data):
        sec_id = data[pos]
        pos += 1
        sec_len, pos = read_uleb(data, pos)
        sec_end = pos + sec_len
        cur = pos

        if sec_id == 1:  # Type section
            n, cur = read_uleb(data, cur)
            for idx in range(n):
                form = data[cur]
                cur += 1
                assert form == 0x60
                cur = skip_valtype_list(data, cur, float_hits, f"type[{idx}].params")
                cur = skip_valtype_list(data, cur, float_hits, f"type[{idx}].results")
        elif sec_id == 6:  # Global section
            n, cur = read_uleb(data, cur)
            for idx in range(n):
                vt = data[cur]
                cur += 2  # valtype + mut
                if vt in FLOAT_VALTYPES:
                    float_hits.append(f"global[{idx}]: valtype {FLOAT_VALTYPES[vt]}")
                # Scan init expr until 0x0B
                while cur < sec_end and data[cur] != 0x0B:
                    op = data[cur]
                    cur += 1
                    if op in FLOAT_OPCODES:
                        float_hits.append(f"global[{idx}]: float init opcode 0x{op:02x}")
                    elif op in (0x41, 0x42):
                        _, cur = read_sleb(data, cur)
                    elif op == 0x23:
                        _, cur = read_uleb(data, cur)
                cur += 1
        elif sec_id == 10:  # Code section
            num_funcs, cur = read_uleb(data, cur)
            for fn_idx in range(num_funcs):
                body_len, cur = read_uleb(data, cur)
                body_end = cur + body_len
                local_decls, cur = read_uleb(data, cur)
                for _ in range(local_decls):
                    _, cur = read_uleb(data, cur)
                    vt = data[cur]
                    cur += 1
                    if vt in FLOAT_VALTYPES:
                        float_hits.append(f"func[{fn_idx}]: local {FLOAT_VALTYPES[vt]}")
                total_ops += scan_expr(data, cur, body_end, float_hits, f"func[{fn_idx}]")
                cur = body_end

        pos = sec_end

    return len(data), num_funcs, total_ops, float_hits


def main() -> int:
    root = pathlib.Path(__file__).resolve().parent.parent
    targets = [pathlib.Path(p) for p in sys.argv[1:]] or sorted(
        (root / "target" / "wasm32v1-none" / "release").glob("*.wasm")
    )
    if not targets:
        print("No .wasm binaries found. Run `make build-wasm` first.", file=sys.stderr)
        return 1

    failed = False
    for wasm_path in targets:
        size, funcs, ops, hits = audit_wasm(wasm_path)
        status = "PASS (0 floats)" if not hits else f"FAIL ({len(hits)} float hits)"
        print(
            f"{wasm_path.name:28s} | {size:6d} B ({size/1024:5.1f} KiB) "
            f"| {funcs:3d} funcs | {ops:6d} ops | {status}"
        )
        for h in hits[:10]:
            print(f"  -> {h}")
        if hits:
            failed = True
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
