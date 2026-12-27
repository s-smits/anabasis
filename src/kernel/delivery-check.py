import csv, io, json, sqlite3, sys, zipfile
import xml.etree.ElementTree as ET
from pathlib import Path

OOXML = {
    ".xlsx": "xl/workbook.xml",
    ".xlsm": "xl/workbook.xml",
    ".docx": "word/document.xml",
    ".pptx": "ppt/presentation.xml",
}
TEXT_EXTS = {
    ".md", ".txt", ".csv", ".tsv", ".json", ".py", ".r",
    ".html", ".htm", ".tex", ".sql", ".xml", ".yaml", ".yml", ".sh",
}
MAGICS = {
    ".pdf": b"%PDF-",
    ".png": b"\x89PNG\r\n\x1a\n",
    ".jpg": b"\xff\xd8\xff",
    ".jpeg": b"\xff\xd8\xff",
    ".xls": b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1",
}


def _reject_nonfinite(token):
    raise ValueError(f"non-finite JSON constant: {token}")


def _check_file(root, rel):
    if not isinstance(rel, str) or not rel.strip() or rel.startswith("/") or ".." in Path(rel).parts:
        return f"invalid required deliverable path: {rel!r}"
    path = root / rel
    try:
        real = path.resolve()
        real.relative_to(root.resolve())
    except Exception:
        return f"deliverable escapes submission folder: {rel}"
    if not path.is_file():
        return f"missing required deliverable: {rel}"
    raw = path.read_bytes()
    if len(raw) == 0:
        return f"empty deliverable: {rel}"
    ext = path.suffix.lower()
    if ext in OOXML or ext == ".zip":
        try:
            with zipfile.ZipFile(io.BytesIO(raw)) as zf:
                if zf.testzip() is not None:
                    return f"corrupt archive: {rel}"
                need = OOXML.get(ext)
                if need:
                    if need not in zf.namelist():
                        return f"invalid {ext} archive (missing {need}): {rel}"
                    ET.fromstring(zf.read(need))
        except Exception as exc:
            return f"unreadable {ext} file ({exc}): {rel}"
    elif ext in (".json", ".ipynb"):
        try:
            doc = json.loads(raw.decode("utf-8-sig"), parse_constant=_reject_nonfinite)
            if ext == ".ipynb" and not isinstance(doc.get("cells") if isinstance(doc, dict) else None, list):
                return f"invalid notebook (no cells list): {rel}"
        except Exception as exc:
            return f"invalid {ext} ({exc}): {rel}"
    elif ext in (".csv", ".tsv"):
        try:
            if raw.startswith((b"\xff\xfe", b"\xfe\xff")):
                text = raw.decode("utf-16")
                if "\x00" in text:
                    return f"unreadable {ext} (contains NUL byte): {rel}"
            else:
                if b"\x00" in raw:
                    return f"unreadable {ext} (contains NUL byte): {rel}"
                text = raw.decode("utf-8-sig", "replace")
            csv.field_size_limit(min(sys.maxsize, 10 * 1024 * 1024))
            delim = "\t" if ext == ".tsv" else ","
            rows = [r for r in csv.reader(io.StringIO(text, newline=""), delimiter=delim) if any(c.strip() for c in r)]
            if not rows:
                return f"empty table: {rel}"
        except Exception as exc:
            return f"unreadable {ext} ({exc}): {rel}"
    elif ext in (".db", ".sqlite", ".sqlite3"):
        try:
            buf = bytearray(raw)
            if len(buf) >= 20 and (buf[18] == 2 or buf[19] == 2):
                buf[18] = buf[19] = 1
            con = sqlite3.connect(":memory:")
            try:
                con.deserialize(bytes(buf))
                row = con.execute("PRAGMA quick_check").fetchone()
                if not row or row[0] != "ok":
                    return f"corrupt sqlite database: {rel}"
            finally:
                con.close()
        except Exception as exc:
            return f"unreadable sqlite database ({exc}): {rel}"
    elif ext in MAGICS:
        if not raw.startswith(MAGICS[ext]):
            return f"invalid {ext} header: {rel}"
    elif ext in TEXT_EXTS:
        if not raw.decode("utf-8-sig", "replace").strip():
            return f"blank text deliverable: {rel}"
    return None


def _check_deliverables(request, _runtime):
    root = Path(request["dir"]) / "submitted"
    required = (request.get("hidden") or {}).get("deliverables")
    if isinstance(required, list) and required:
        for rel in required:
            err = _check_file(root, rel)
            if err is not None:
                return {"pass": False, "detail": err}
        return True
    files = [p for p in root.rglob("*") if p.is_file()] if root.exists() else []
    if not files:
        return {"pass": False, "detail": "no deliverable files were submitted"}
    for path in sorted(files):
        err = _check_file(root, str(path.relative_to(root)))
        if err is not None:
            return {"pass": False, "detail": err}
    return True


CHECKS = {"check-deliverables": _check_deliverables}
