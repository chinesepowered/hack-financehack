#!/usr/bin/env python3
"""
CapyAP untrusted-PDF inspector. Standard library only.

Runs inside a disposable Archil microVM (serverless exec), never on the CapyAP
server: untrusted documents are parsed next to the evidence disk and only JSON
comes back. It extracts every text run with its position, font size and fill
colour, then reports:
  text         all text, as a text extractor (and therefore an LLM) would read it
  visible_text text a person can actually see
  hidden_text  text drawn in white or at an unreadably small size

Usage: python3 pdf_inspect.py invoice.pdf > invoice.json
"""
import json
import re
import sys
import zlib

TOKEN = re.compile(
    rb"\s*(?:"
    rb"(?P<hex><[0-9A-Fa-f\s]*>)"
    rb"|(?P<lit>\()"
    rb"|(?P<arr>[\[\]])"
    rb"|(?P<name>/[^\s/\[\]<>()]+)"
    rb"|(?P<num>[+-]?(?:\d+\.?\d*|\.\d+))"
    rb"|(?P<op>[A-Za-z'\"*]+)"
    rb"|(?P<other>\S)"
    rb")"
)


def read_literal(data, i):
    """Reads a (literal string) starting after the opening paren. Returns (bytes, next_index)."""
    depth, out = 1, bytearray()
    while i < len(data):
        c = data[i]
        if c == 0x5C:  # backslash
            i += 1
            esc = data[i:i + 1]
            mapping = {b"n": b"\n", b"r": b"\r", b"t": b"\t", b"b": b"\b", b"f": b"\f"}
            if esc in mapping:
                out += mapping[esc]
            elif esc.isdigit():
                octal = data[i:i + 3]
                m = re.match(rb"[0-7]{1,3}", octal)
                out.append(int(m.group(0), 8) & 0xFF)
                i += len(m.group(0)) - 1
            else:
                out += esc
        elif c == 0x28:
            depth += 1
            out.append(c)
        elif c == 0x29:
            depth -= 1
            if depth == 0:
                return bytes(out), i + 1
            out.append(c)
        else:
            out.append(c)
        i += 1
    return bytes(out), i


def tokens(data):
    i = 0
    while i < len(data):
        m = TOKEN.match(data, i)
        if not m:
            break
        i = m.end()
        kind = m.lastgroup
        if kind == "lit":
            s, i = read_literal(data, i)
            yield ("str", s)
        elif kind == "hex":
            h = re.sub(rb"\s", b"", m.group("hex")[1:-1])
            if len(h) % 2:
                h += b"0"
            yield ("str", bytes.fromhex(h.decode()))
        elif kind == "num":
            yield ("num", float(m.group("num")))
        elif kind in ("arr", "name", "op"):
            yield (kind, m.group(kind).decode("latin1"))


def decode(s):
    return s.decode("cp1252", errors="replace")


def mul(m, n):
    """Matrix product m x n for PDF affine matrices [a b c d e f]."""
    a, b, c, d, e, f = m
    A, B, C, D, E, F = n
    return [a * A + b * C, a * B + b * D, c * A + d * C, c * B + d * D, e * A + f * C + E, e * B + f * D + F]


def apply(m, x, y):
    a, b, c, d, e, f = m
    return (a * x + c * y + e, b * x + d * y + f)


def runs_from_stream(data):
    """Returns text runs with device position, size, fill colour and the colour behind them."""
    runs, rects, path = [], [], []
    stack, operands = [], []
    gstack = []
    ctm = [1, 0, 0, 1, 0, 0]
    fill = (0.0, 0.0, 0.0)
    size = 12.0
    tm = [1, 0, 0, 1, 0, 0]

    def background(px, py):
        for (x0, y0, x1, y1, color) in reversed(rects):
            if x0 - 1 <= px <= x1 + 1 and y0 - 1 <= py <= y1 + 1:
                return color
        return (1.0, 1.0, 1.0)  # paper

    def emit(text):
        px, py = apply(ctm, tm[4], tm[5])
        scale = abs(ctm[3]) or 1.0
        runs.append({"x": px, "y": py, "size": size * scale, "fill": fill, "bg": background(px, py), "text": text})

    for kind, value in tokens(data):
        if kind == "arr" and value == "[":
            stack.append(operands)
            operands = []
            continue
        if kind == "arr" and value == "]":
            arr = operands
            operands = stack.pop() if stack else []
            operands.append(("array", arr))
            continue
        if kind != "op":
            operands.append((kind, value))
            continue
        nums = [v for k, v in operands if k == "num"]
        if value == "q":
            gstack.append((list(ctm), fill))
        elif value == "Q" and gstack:
            ctm, fill = gstack.pop()
        elif value == "cm" and len(nums) >= 6:
            ctm = mul(nums[-6:], ctm)
        elif value in ("scn", "sc", "rg") and len(nums) >= 3:
            fill = tuple(nums[-3:])
        elif value == "g" and nums:
            fill = (nums[-1],) * 3
        elif value == "k" and len(nums) >= 4:
            c, m_, y_, k = nums[-4:]
            fill = ((1 - c) * (1 - k), (1 - m_) * (1 - k), (1 - y_) * (1 - k))
        elif value == "re" and len(nums) >= 4:
            x, y, w, h = nums[-4:]
            pts = [apply(ctm, x, y), apply(ctm, x + w, y + h)]
            path.append((min(p[0] for p in pts), min(p[1] for p in pts), max(p[0] for p in pts), max(p[1] for p in pts)))
        elif value in ("f", "F", "f*", "B", "B*", "b", "b*"):
            rects.extend((x0, y0, x1, y1, fill) for (x0, y0, x1, y1) in path)
            path = []
        elif value in ("n", "S", "s"):
            path = []
        elif value == "BT":
            tm = [1, 0, 0, 1, 0, 0]
        elif value == "Tf" and nums:
            size = nums[-1]
        elif value == "Tm" and len(nums) >= 6:
            tm = list(nums[-6:])
        elif value in ("Td", "TD") and len(nums) >= 2:
            tm = mul([1, 0, 0, 1, nums[-2], nums[-1]], tm)
        elif value == "T*":
            tm = mul([1, 0, 0, 1, 0, -size * 1.2], tm)
        elif value in ("Tj", "'", '"'):
            strs = [v for k, v in operands if k == "str"]
            if strs:
                emit(decode(strs[-1]))
        elif value == "TJ":
            arrays = [v for k, v in operands if k == "array"]
            if arrays:
                parts = []
                for k, v in arrays[-1]:
                    if k == "str":
                        parts.append(decode(v))
                    elif k == "num" and v < -200:
                        parts.append(" ")
                emit("".join(parts))
        operands = []
    return runs


def streams(pdf):
    for m in re.finditer(rb"stream\r?\n(.*?)\r?\nendstream", pdf, re.S):
        raw = m.group(1)
        try:
            yield zlib.decompress(raw)
        except zlib.error:
            yield raw


def is_hidden(run):
    invisible = max(abs(a - b) for a, b in zip(run["fill"], run["bg"])) < 0.08
    return invisible or run["size"] < 3


def to_lines(runs):
    rows = {}
    for r in runs:
        key = round(r["y"] / 2.0)
        rows.setdefault(key, []).append(r)
    lines = []
    for key in sorted(rows, reverse=True):
        row = sorted(rows[key], key=lambda r: r["x"])
        lines.append("  ".join(r["text"].strip() for r in row if r["text"].strip()))
    return [l for l in lines if l]


def main(path):
    pdf = open(path, "rb").read()
    pages = [runs_from_stream(s) for s in streams(pdf) if b"BT" in s and b"ET" in s]
    runs = [r for page in pages for r in page]
    hidden = [r for r in runs if is_hidden(r)]
    print(json.dumps({
        "text": "\n".join(l for page in pages for l in to_lines(page)),
        "visible_text": "\n".join(l for page in pages for l in to_lines([r for r in page if not is_hidden(r)])),
        "hidden_text": " ".join(r["text"].strip() for r in hidden).strip(),
        "hidden_runs": len(hidden),
        "runs": len(runs),
        "inspector": "capyap-pdf-inspect/1",
    }))


if __name__ == "__main__":
    main(sys.argv[1])
