import functools, io, json, posixpath, re, sys, xml.etree.ElementTree as ET, zipfile

ERRORS = {"#REF!", "#DIV/0!", "#VALUE!", "#NAME?", "#N/A", "#NUM!", "#NULL!"}
UNDECLARED_NS = re.compile(r"</?([A-Za-z_][\w.-]*):")
MAX_MEMBER_BYTES, MAX_TOTAL_BYTES, MAX_DB_CELL_CHARS, MAX_SQLITE_LENGTH = 16 << 20, 32 << 20, 2000, 16 << 20
total_read = 0
tag = lambda el: el.tag.rsplit("}", 1)[-1].rsplit(":", 1)[-1]
column = lambda ref: functools.reduce(lambda n, ch: n * 26 + ord(ch) - 64, re.match(r"[A-Z]{0,3}", ref).group(), 0)
num = lambda path: int(m.group(1)) if (m := re.search(r"(\d+)\.xml$", path)) else 0
text_of = lambda el, name: "".join(n.text or "" for n in el.iter() if tag(n) == name)
clean_cell = lambda val: re.sub(r"\r\n|[\r\n\t]", " ", val)
cap_text = lambda value, limit: value if len(value) <= limit else value[:max(0, limit - 12)] + "\n[truncated]"
esc_row = lambda line: f" {line}" if line.startswith("## ") else line

class TotalLimitError(ValueError): pass

def read_member(zf, path):
    global total_read
    info, remaining = zf.getinfo(path), MAX_TOTAL_BYTES - total_read
    if info.file_size > MAX_MEMBER_BYTES: raise ValueError(f"{path} exceeds {MAX_MEMBER_BYTES} byte limit")
    if remaining <= 0 or info.file_size > remaining: raise TotalLimitError(f"archive exceeds {MAX_TOTAL_BYTES} byte total limit")
    with zf.open(path) as f: data = f.read(min(MAX_MEMBER_BYTES, remaining) + 1)
    total_read += len(data)
    if total_read > MAX_TOTAL_BYTES: raise TotalLimitError(f"archive exceeds {MAX_TOTAL_BYTES} byte total limit")
    if len(data) > MAX_MEMBER_BYTES: raise ValueError(f"{path} exceeds {MAX_MEMBER_BYTES} byte limit")
    return data

def parse_xml(raw):
    try: return ET.fromstring(raw)
    except ET.ParseError:
        s = raw.decode("utf-8", "replace")
        decls = "".join(f' xmlns:{p}="urn:x:{p}"' for p in sorted(set(UNDECLARED_NS.findall(s)) - {"xml"}) if f"xmlns:{p}=" not in s)
        return ET.fromstring(re.sub(r"(<[A-Za-z_][\w.:-]*)", lambda m: m.group(1) + decls, s, count=1))

def inside(node, name, but=("Fallback",)):
    for el in node:
        if tag(el) == name: yield el
        elif tag(el) not in but: yield from inside(el, name, but)

def inline_text(node):
    out = []
    for el in node:
        kind = tag(el)
        if kind == "t": out.append(el.text or "")
        elif kind in ("br", "cr", "tab"): out.append(" ")
        elif kind not in ("Fallback", "txbxContent", "pPr", "rPr"): out.extend(inline_text(el))
    return out

def lines_of(node):
    lines = []
    for el in node:
        if (kind := tag(el)) == "p":
            lines.append("".join(inline_text(el)))
            for box in inside(el, "txbxContent"): lines += lines_of(box)
        elif kind == "tr": lines.append("\t".join(cells) if any(cells := [" ".join(lines_of(tc)).replace("\t", " ") for tc in inside(el, "tc")]) else "")
        elif kind != "Fallback": lines += lines_of(el)
    return [line for line in lines if line.strip()]

def fair_cap(parts, budget):
    left, sizes = max(0, budget - 2 * max(0, len(parts) - 1)), sorted(map(len, parts))
    for idx, size in enumerate(sizes):
        if size > (share := left // (len(sizes) - idx)): return share
        left -= size
    return budget

def xlsx(zf, max_cells, max_empty, max_chars):
    all_names = zf.namelist()
    name_set, ordered, seen = set(all_names), [], set()
    shared = [text_of(si, "t") for si in parse_xml(read_member(zf, "xl/sharedStrings.xml")).iter() if tag(si) == "si"] if "xl/sharedStrings.xml" in name_set else []
    if {"xl/workbook.xml", "xl/_rels/workbook.xml.rels"} <= name_set:
        rels = {r.attrib.get("Id"): r.attrib.get("Target", "").lstrip("/") for r in parse_xml(read_member(zf, "xl/_rels/workbook.xml.rels")).iter() if tag(r) == "Relationship"}
        for s in (n for n in parse_xml(read_member(zf, "xl/workbook.xml")).iter() if tag(n) == "sheet"):
            rid = next((v for k, v in s.attrib.items() if k.endswith("}id") or k == "r:id"), "")
            if (t := rels.get(rid)) and (norm := posixpath.normpath(t if t.startswith("xl/") else f"xl/{t}")) in name_set and norm not in seen:
                seen.add(norm); ordered.append((norm, s.attrib.get("name", t)))
    ordered.extend((p, p.removeprefix("xl/worksheets/")) for p in sorted((p for p in all_names if p not in seen and re.match(r"^xl/worksheets/sheet\d+\.xml$", p)), key=num))
    counts, out, readable, oversized = {"formulaError": 0}, [], 0, None
    for path, title in ordered:
        try: raw_sheet = read_member(zf, path)
        except TotalLimitError: raise
        except ValueError as err:
            oversized = oversized or err
            out.append(f"## {clean_cell(title)}\n[unreadable: too large]")
            continue
        readable += 1
        cells, empty, rows = 0, 0, []
        for row in (n for n in parse_xml(raw_sheet).iter() if tag(n) == "row"):
            if cells >= max_cells or empty >= max_empty:
                while rows and rows[-1] == "": rows.pop()
                rows.append("[truncated]")
                break
            vals, at = [], 0
            for c in (n for n in row if tag(n) == "c"):
                at = max(at + 1, column(c.attrib.get("r", "")))
                cells += 1
                ctype, f, v = c.attrib.get("t"), next((n for n in c if tag(n) == "f"), None), next((n for n in c if tag(n) == "v"), None)
                vtxt = None if v is None else (v.text or "")
                shown = clean_cell(shared[int(vtxt)] if ctype == "s" and vtxt and vtxt.isascii() and vtxt.isdigit() and int(vtxt) < len(shared) else text_of(c, "t") if ctype == "inlineStr" else (vtxt or ""))
                if f is not None:
                    uncached = v is None or (vtxt == "" and ctype not in ("str", "inlineStr", "s"))
                    if ctype == "e" or shown in ERRORS: counts["formulaError"] += 1
                    if uncached: shown = f"={clean_cell(f.text or '')}"
                if shown == "": continue
                cells += at - 1 - len(vals)
                vals.extend([""] * (at - 1 - len(vals)) + [shown])
            empty = empty + 1 if not any(vals) else 0
            rows.append(esc_row("\t".join(vals)))
        out.append(f"## {clean_cell(title)}\n" + "\n".join(rows))
    if readable == 0 and oversized is not None: raise oversized
    if len(out) > 1 and sum(map(len, out)) + 2 * (len(out) - 1) > max_chars:
        share = fair_cap(out, max_chars)
        out = [cap_text(s, share) for s in out]
    return {"text": "\n\n".join(out), "formulas": counts}

def db(raw, max_chars):
    import sqlite3
    buf = bytearray(raw)
    if len(buf) >= 20 and (buf[18] == 2 or buf[19] == 2): buf[18] = buf[19] = 1
    con = sqlite3.connect(":memory:")
    try:
        con.deserialize(bytes(buf))
        con.execute("PRAGMA trusted_schema = OFF"); con.execute("PRAGMA query_only = ON")
        if hasattr(con, "setlimit"): con.setlimit(sqlite3.SQLITE_LIMIT_LENGTH, MAX_SQLITE_LENGTH)
        con.text_factory = lambda b: b.decode("utf-8", "replace")
        blocks, total = [], 0
        for tbl, kind in con.execute("SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') ORDER BY name"):
            q = tbl.replace('"', '""')
            try:
                cols = [r[1] for r in con.execute(f'PRAGMA table_info("{q}")')]
                header = f"## {clean_cell(tbl)}" + ("\n" + "\t".join(map(clean_cell, cols)) if cols else "")
                total += len(header)
                if not cols or total > max_chars:
                    blocks.append(header)
                    if total > max_chars: break
                    continue
                exprs = [f"CASE WHEN {qc} IS NULL THEN '' WHEN typeof({qc}) = 'blob' THEN '<blob ' || length({qc}) || ' bytes>' WHEN length(CAST({qc} AS TEXT)) > {MAX_DB_CELL_CHARS} THEN substr(CAST({qc} AS TEXT), 1, {MAX_DB_CELL_CHARS}) || '\u2026' ELSE CAST({qc} AS TEXT) END" for c in cols for qc in ['"' + c.replace('"', '""') + '"']]
                rows = []
                for idx, r in enumerate(con.execute(f'SELECT {", ".join(exprs)} FROM "{q}" LIMIT 51')):
                    if idx == 50: rows.append("[truncated]"); break
                    line = "\t".join("" if v is None else clean_cell(str(v)) for v in r)
                    total += len(line)
                    if total > max_chars: rows.append("[truncated]"); break
                    rows.append(esc_row(line))
                blocks.append(header + ("\n" + "\n".join(rows) if rows else ""))
            except sqlite3.Error:
                if kind != "view": raise
                blocks.append(f"## {clean_cell(tbl)}\n[unreadable view]")
            if total > max_chars: break
        return {"text": "\n\n".join(blocks), "formulas": None}
    finally: con.close()

mode, max_cells, max_empty, max_chars = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4])
raw = sys.stdin.buffer.read()
if mode == "sqlite": res = db(raw, max_chars)
else:
    with zipfile.ZipFile(io.BytesIO(raw)) as zf:
        if mode == "xlsx": res = xlsx(zf, max_cells, max_empty, max_chars)
        else:
            sys.setrecursionlimit(20_000)
            names = set(zf.namelist())
            notes = [p for p in ("word/footnotes.xml", "word/endnotes.xml") if p in names]
            wanted = ["word/document.xml", *notes] if mode == "docx" else sorted((p for p in names if re.match(r"^ppt/slides/slide\d+\.xml$", p)), key=num)
            parts = [(num(p), "\n".join(lines_of(parse_xml(read_member(zf, p))))) for p in wanted]
            text = "\n".join(part for _, part in parts if part) if mode == "docx" else "\n\n".join(f"## slide {n}\n{part}" for n, part in parts)
            res = {"text": text, "formulas": None}
res["text"] = cap_text(res["text"], max_chars)
sys.stdout.write(json.dumps(res))
