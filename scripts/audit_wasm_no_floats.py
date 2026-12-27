#!/usr/bin/env python3
"""Audit compiled Soroban WASM binaries for zero floating-point types and opcodes.

Parses WASM sections (Type, Global, Function/Code) directly in pure Python
to verify that no `f32` (0x7D), `f64` (0x7C), or float instructions appear
anywhere in the module.

Without arguments it audits both contracts in the workspace's `target/`, and a missing one is an error.
"""

from __future__ import annotations

import pathlib
import sys

CONTRACTS = ("starcast_deposits.wasm", "starcast_channels.wasm")
FLOAT_VALTYPES = {0x7D: "f32", 0x7C: "f64", 0x7B: "v128(SIMD)"}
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
# Valid zero-immediate non-float WASM v1 opcodes
ZERO_IMM_INT_OPCODES = (
    {0x00, 0x01, 0x05, 0x0B, 0x0F, 0x1A, 0x1B, 0xA7, 0xAC, 0xAD, 0xD1}
    | set(range(0x45, 0x5B))  # i32/i64 comparisons
    | set(range(0x67, 0x8B))  # i32/i64 arithmetic & bitwise
    | set(range(0xC0, 0xC5))  # sign-extension ops
)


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


def skip_limits(buf: bytes, pos: int) -> int:
    flags = buf[pos]
    pos += 1
    _, pos = read_uleb(buf, pos)
    if flags & 0x01:
        _, pos = read_uleb(buf, pos)
    return pos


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
    aborted = False
    while pos < end:
        op = buf[pos]
        pos += 1
        ops += 1
        if op in FLOAT_OPCODES:
            float_hits.append(f"{ctx}: float opcode 0x{op:02x}")
            aborted = True
            break

        if op in ZERO_IMM_INT_OPCODES:
            continue
        if op in (0x02, 0x03, 0x04):  # block, loop, if
            bt = buf[pos]
            if bt in FLOAT_VALTYPES:
                float_hits.append(f"{ctx}: blocktype {FLOAT_VALTYPES[bt]}")
            if bt in (0x40, 0x7F, 0x7E, 0x7D, 0x7C, 0x7B, 0x70, 0x6F):
                pos += 1
            else:
                _, pos = read_sleb(buf, pos)
        elif op in (0x0C, 0x0D, 0x10, 0x20, 0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0xD2):
            _, pos = read_uleb(buf, pos)
        elif op == 0x0E:  # br_table
            n, pos = read_uleb(buf, pos)
            for _ in range(n + 1):
                _, pos = read_uleb(buf, pos)
        elif op == 0x11:  # call_indirect
            _, pos = read_uleb(buf, pos)
            _, pos = read_uleb(buf, pos)
        elif op == 0x1C:  # typed select t*
            pos = skip_valtype_list(buf, pos, float_hits, f"{ctx}: select")
        elif 0x28 <= op <= 0x3E:  # memarg: align, offset
            _, pos = read_uleb(buf, pos)
            _, pos = read_uleb(buf, pos)
        elif op in (0x3F, 0x40):  # memory.size, memory.grow
            _, pos = read_uleb(buf, pos)
        elif op in (0x41, 0x42):  # i32.const, i64.const
            _, pos = read_sleb(buf, pos)
        elif op == 0xD0:  # ref.null heaptype
            _, pos = read_sleb(buf, pos)
        elif op == 0xFC:
            sub, pos = read_uleb(buf, pos)
            if sub in FLOAT_FC_SUBOPCODES:
                float_hits.append(f"{ctx}: float 0xFC sub-opcode {sub}")
                aborted = True
                break
            elif sub in (8, 10, 12, 14):  # memory.init, memory.copy, table.init, table.copy
                _, pos = read_uleb(buf, pos)
                _, pos = read_uleb(buf, pos)
            elif sub in (9, 11, 13, 15, 16, 17):  # data.drop, memory.fill, elem.drop, table.*
                _, pos = read_uleb(buf, pos)
            else:
                float_hits.append(f"{ctx}: unhandled 0xFC sub-opcode {sub}")
                aborted = True
                break
        elif op in (0xFD, 0xFE):  # SIMD (includes f32x4/f64x2) / atomics
            float_hits.append(f"{ctx}: disallowed extension prefix 0x{op:02x}")
            aborted = True
            break
        else:
            float_hits.append(f"{ctx}: unhandled opcode 0x{op:02x}")
            aborted = True
            break

    if not aborted and (pos != end or end == 0 or buf[end - 1] != 0x0B):
        float_hits.append(f"{ctx}: bytecode parser boundary mismatch (pos={pos}, end={end})")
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
        elif sec_id == 2:  # Import section (check imported globals for float/SIMD valtypes)
            n, cur = read_uleb(data, cur)
            for idx in range(n):
                mod_len, cur = read_uleb(data, cur)
                cur += mod_len
                name_len, cur = read_uleb(data, cur)
                cur += name_len
                kind = data[cur]
                cur += 1
                if kind == 0x00:  # func typeidx
                    _, cur = read_uleb(data, cur)
                elif kind == 0x01:  # table: elemtype + limits
                    cur += 1
                    cur = skip_limits(data, cur)
                elif kind == 0x02:  # memory: limits
                    cur = skip_limits(data, cur)
                elif kind == 0x03:  # global: valtype + mut
                    vt = data[cur]
                    cur += 2
                    if vt in FLOAT_VALTYPES:
                        float_hits.append(f"import[{idx}].global: valtype {FLOAT_VALTYPES[vt]}")
                else:
                    float_hits.append(f"import[{idx}]: unhandled import kind 0x{kind:02x}")
                    break
        elif sec_id == 6:  # Global section
            n, cur = read_uleb(data, cur)
            for idx in range(n):
                vt = data[cur]
                cur += 2  # valtype + mut
                if vt in FLOAT_VALTYPES:
                    float_hits.append(f"global[{idx}]: valtype {FLOAT_VALTYPES[vt]}")
                # Scan init expr until 0x0B, advancing past all immediate widths accurately
                while cur < sec_end and data[cur] != 0x0B:
                    op = data[cur]
                    cur += 1
                    if op == 0x43:  # f32.const (4-byte IEEE-754 immediate)
                        float_hits.append(f"global[{idx}]: float init opcode 0x43 (f32.const)")
                        cur += 4
                    elif op == 0x44:  # f64.const (8-byte IEEE-754 immediate)
                        float_hits.append(f"global[{idx}]: float init opcode 0x44 (f64.const)")
                        cur += 8
                    elif op in FLOAT_OPCODES:
                        float_hits.append(f"global[{idx}]: float init opcode 0x{op:02x}")
                    elif op in (0x41, 0x42, 0xD0):
                        _, cur = read_sleb(data, cur)
                    elif op in (0x23, 0xD2):
                        _, cur = read_uleb(data, cur)
                    elif op in (0xFD, 0xFE):
                        float_hits.append(f"global[{idx}]: disallowed init prefix 0x{op:02x}")
                        cur = sec_end
                        break
                    else:
                        float_hits.append(f"global[{idx}]: unhandled init opcode 0x{op:02x}")
                        cur = sec_end
                        break
                if cur < sec_end:
                    cur += 1  # consume 0x0B end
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
    release = pathlib.Path(__file__).resolve().parent.parent / "target" / "wasm32v1-none" / "release"
    targets = [pathlib.Path(p) for p in sys.argv[1:]] or [release / name for name in CONTRACTS]
    missing = [str(path) for path in targets if not path.is_file()]
    if missing:
        print(f"Missing {', '.join(missing)}. Run `make build-wasm` first.", file=sys.stderr)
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
