# -*- coding: utf-8 -*-
"""Build the merged DOCX design document for LFT from docs/*.md."""
import re
from pathlib import Path

from docx import Document
from docx.enum.section import WD_SECTION
from docx.enum.table import WD_TABLE_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Cm, Pt, RGBColor

ROOT = Path(__file__).resolve().parent.parent
DOCS_DIR = ROOT / "docs"
OUT = ROOT / "局域网加密文件传输工具-设计文档.docx"

BODY_EA = "微软雅黑"
BODY_ASCII = "Calibri"
MONO_ASCII = "Consolas"
MONO_EA = "宋体"
ACCENT = RGBColor(0x1F, 0x38, 0x64)

DOC_META = {
    "01": "需求规格说明书",
    "02": "系统架构设计",
    "03": "安全与密码学设计",
    "04": "通信协议设计",
    "05": "数据模型与日志审计",
    "06": "界面交互设计",
    "07": "测试与验收方案",
    "08": "开发计划与工程结构",
    "09": "实现补充说明与偏离记录",
}


def set_east_asia(style_or_run, ea_name):
    rPr = style_or_run.element.get_or_add_rPr()
    rFonts = rPr.find(qn("w:rFonts"))
    if rFonts is None:
        rFonts = OxmlElement("w:rFonts")
        rPr.append(rFonts)
    rFonts.set(qn("w:eastAsia"), ea_name)


def style_font(style, ascii_name, ea_name, size, bold=None, color=None):
    style.font.name = ascii_name
    style.font.size = Pt(size)
    if bold is not None:
        style.font.bold = bold
    if color is not None:
        style.font.color.rgb = color
    set_east_asia(style, ea_name)


def setup_styles(doc):
    st = doc.styles
    style_font(st["Normal"], BODY_ASCII, BODY_EA, 10.5)
    st["Normal"].paragraph_format.line_spacing = 1.3
    st["Normal"].paragraph_format.space_after = Pt(4)
    for name, size in (("Heading 1", 18), ("Heading 2", 15), ("Heading 3", 12.5), ("Heading 4", 11.5)):
        h = st[name]
        style_font(h, BODY_ASCII, BODY_EA, size, bold=True, color=ACCENT)
        h.paragraph_format.space_before = Pt(14 if name == "Heading 1" else 10)
        h.paragraph_format.space_after = Pt(6)
    style_font(st["Title"], BODY_ASCII, BODY_EA, 26, bold=True, color=ACCENT)
    for sname in ("List Bullet", "List Number"):
        try:
            style_font(st[sname], BODY_ASCII, BODY_EA, 10.5)
        except KeyError:
            pass


def shade(par, fill):
    pPr = par._p.get_or_add_pPr()
    shd = OxmlElement("w:shd")
    shd.set(qn("w:val"), "clear")
    shd.set(qn("w:fill"), fill)
    pPr.append(shd)


def parse_inline(text):
    """Split into (kind, value) tokens: kind in t/b/c; links reduced to text."""
    out = []
    pattern = re.compile(r"(\*\*(.+?)\*\*|`([^`]+)`|\[([^\]]+)\]\([^)]*\))")
    pos = 0
    for m in pattern.finditer(text):
        if m.start() > pos:
            out.append(("t", text[pos:m.start()]))
        if m.group(2) is not None:
            out.append(("b", m.group(2)))
        elif m.group(3) is not None:
            out.append(("c", m.group(3)))
        else:
            out.append(("t", m.group(4)))
        pos = m.end()
    if pos < len(text):
        out.append(("t", text[pos:]))
    return out or [("t", text)]


def add_inline(par, text, size=10.5, bold_all=False, color=None):
    for kind, val in parse_inline(text):
        run = par.add_run(val)
        run.font.size = Pt(size)
        if kind == "c":
            run.font.name = MONO_ASCII
            set_east_asia(run, MONO_EA)
            run.font.color.rgb = RGBColor(0x8A, 0x2B, 0x0B)
        else:
            run.font.name = BODY_ASCII
            set_east_asia(run, BODY_EA)
            if kind == "b" or bold_all:
                run.font.bold = True
            if color is not None:
                run.font.color.rgb = color


def add_code_block(doc, lines):
    for i, line in enumerate(lines):
        par = doc.add_paragraph()
        pf = par.paragraph_format
        pf.space_after = Pt(0)
        pf.space_before = Pt(0)
        pf.line_spacing = 1.0
        pf.left_indent = Cm(0.2)
        shade(par, "F2F2F2")
        run = par.add_run(line if line else " ")
        run.font.name = MONO_ASCII
        set_east_asia(run, MONO_EA)
        run.font.size = Pt(9)
        if i == 0:
            pf.space_before = Pt(4)
    if lines:
        doc.paragraphs[-1].paragraph_format.space_after = Pt(8)


def add_table(doc, rows):
    if not rows:
        return
    ncols = max(len(r) for r in rows)
    table = doc.add_table(rows=0, cols=ncols)
    table.style = "Table Grid"
    table.alignment = WD_TABLE_ALIGNMENT.CENTER
    table.autofit = True
    for ri, row in enumerate(rows):
        cells = table.add_row().cells
        for ci in range(ncols):
            text = row[ci] if ci < len(row) else ""
            cell = cells[ci]
            par = cell.paragraphs[0]
            par.paragraph_format.space_after = Pt(2)
            par.paragraph_format.space_before = Pt(2)
            par.paragraph_format.line_spacing = 1.1
            add_inline(par, text, size=9, bold_all=(ri == 0))
            if ri == 0:
                shd = OxmlElement("w:shd")
                shd.set(qn("w:val"), "clear")
                shd.set(qn("w:fill"), "E8EEF9")
                cell._tc.get_or_add_tcPr().append(shd)
    if rows:
        trPr = table.rows[0]._tr.get_or_add_trPr()
        tbl_header = OxmlElement("w:tblHeader")
        tbl_header.set(qn("w:val"), "true")
        trPr.append(tbl_header)
    doc.add_paragraph().paragraph_format.space_after = Pt(0)


def split_row(line):
    """Split a markdown table row on '|' but not inside backticks."""
    cells, buf, in_code = [], [], False
    i = 0
    while i < len(line):
        ch = line[i]
        if ch == "`":
            in_code = not in_code
            buf.append(ch)
        elif ch == "|" and not in_code:
            cells.append("".join(buf).strip())
            buf = []
        else:
            buf.append(ch)
        i += 1
    cells.append("".join(buf).strip())
    return cells


def add_markdown(doc, md_text):
    lines = md_text.splitlines()
    i = 0
    table_buf = []

    def flush_table():
        nonlocal table_buf
        if table_buf:
            rows = []
            for tl in table_buf:
                body = tl.strip()
                if body.startswith("|"):
                    body = body[1:]
                if body.endswith("|"):
                    body = body[:-1]
                if re.match(r"^\s*:?-{2,}", body) and set(body.replace("|", "").replace(" ", "")) <= set(":-"):
                    continue
                rows.append(split_row(body))
            rows = [r for r in rows if any(c for c in r)]
            add_table(doc, rows)
            table_buf = []

    while i < len(lines):
        line = lines[i]
        stripped = line.strip()
        # fenced code
        if stripped.startswith("```"):
            flush_table()
            i += 1
            code = []
            while i < len(lines) and not lines[i].strip().startswith("```"):
                code.append(lines[i])
                i += 1
            i += 1  # closing fence
            add_code_block(doc, code)
            continue
        # tables
        if stripped.startswith("|") and stripped.endswith("|"):
            table_buf.append(stripped)
            i += 1
            continue
        flush_table()
        if not stripped:
            i += 1
            continue
        if stripped == "---":
            i += 1
            continue
        m = re.match(r"^(#{1,4})\s+(.*)$", stripped)
        if m:
            level = len(m.group(1))
            doc.add_heading(m.group(2).strip(), level=level)
            i += 1
            continue
        if stripped.startswith(">"):
            par = doc.add_paragraph()
            par.paragraph_format.left_indent = Cm(0.6)
            add_inline(par, stripped.lstrip("> ").strip(), color=RGBColor(0x59, 0x59, 0x59))
            for r in par.runs:
                r.font.italic = True
            i += 1
            continue
        cb = re.match(r"^[-*]\s+\[( |x)\]\s+(.*)$", stripped)
        if cb:
            par = doc.add_paragraph()
            par.paragraph_format.left_indent = Cm(0.6)
            mark = "☑" if cb.group(1) == "x" else "☐"
            add_inline(par, f"{mark} {cb.group(2)}")
            i += 1
            continue
        if re.match(r"^[-*]\s+", stripped):
            indent = len(line) - len(line.lstrip())
            par = doc.add_paragraph()
            par.paragraph_format.left_indent = Cm(0.5 + 0.5 * (indent // 2))
            add_inline(par, "• " + re.sub(r"^[-*]\s+", "", stripped))
            i += 1
            continue
        if re.match(r"^\d+\.\s+", stripped):
            par = doc.add_paragraph()
            par.paragraph_format.left_indent = Cm(0.5)
            add_inline(par, stripped)
            i += 1
            continue
        par = doc.add_paragraph()
        add_inline(par, stripped)
        i += 1
    flush_table()


def add_toc_field(doc):
    par = doc.add_paragraph()
    run = par.add_run()
    b = OxmlElement("w:fldChar"); b.set(qn("w:fldCharType"), "begin")
    instr = OxmlElement("w:instrText"); instr.set(qn("xml:space"), "preserve")
    instr.text = ' TOC \\o "1-3" \\h \\z \\u '
    sep = OxmlElement("w:fldChar"); sep.set(qn("w:fldCharType"), "separate")
    t = OxmlElement("w:t"); t.text = "（目录：在 Word 中按 Ctrl+A 全选后按 F9 更新域即可生成）"
    e = OxmlElement("w:fldChar"); e.set(qn("w:fldCharType"), "end")
    for el in (b, instr, sep, t, e):
        run._r.append(el)


def add_page_number_footer(section):
    footer = section.footer
    par = footer.paragraphs[0]
    par.alignment = WD_ALIGN_PARAGRAPH.CENTER
    r1 = par.add_run("密传 LFT 设计文档 v1.0 · 第 ")
    fld_b = OxmlElement("w:fldChar"); fld_b.set(qn("w:fldCharType"), "begin")
    instr = OxmlElement("w:instrText"); instr.set(qn("xml:space"), "preserve"); instr.text = " PAGE "
    fld_e = OxmlElement("w:fldChar"); fld_e.set(qn("w:fldCharType"), "end")
    r2 = par.add_run()
    r2._r.append(fld_b); r2._r.append(instr); r2._r.append(fld_e)
    r3 = par.add_run(" 页")
    for r in (r1, r2, r3):
        r.font.size = Pt(8.5)
        r.font.name = BODY_ASCII
        set_east_asia(r, BODY_EA)
        r.font.color.rgb = RGBColor(0x80, 0x80, 0x80)


def build():
    doc = Document()
    setup_styles(doc)
    sec = doc.sections[0]
    sec.page_width, sec.page_height = Cm(21.0), Cm(29.7)
    for attr in ("top_margin", "bottom_margin"):
        setattr(sec, attr, Cm(2.2))
    for attr in ("left_margin", "right_margin"):
        setattr(sec, attr, Cm(2.0))
    add_page_number_footer(sec)

    props = doc.core_properties
    props.title = "局域网点对点加密文件传输工具（密传 LFT）设计文档"
    props.author = "密传项目组"
    props.subject = "Electron P2P LAN encrypted file transfer — design baseline v1.0"

    # ---- cover ----
    for _ in range(5):
        doc.add_paragraph()
    t = doc.add_paragraph(); t.alignment = WD_ALIGN_PARAGRAPH.CENTER
    r = t.add_run("密传 LFT"); r.font.size = Pt(40); r.font.bold = True; r.font.color.rgb = ACCENT
    r.font.name = BODY_ASCII; set_east_asia(r, BODY_EA)
    t2 = doc.add_paragraph(); t2.alignment = WD_ALIGN_PARAGRAPH.CENTER
    r = t2.add_run("局域网点对点加密文件传输工具"); r.font.size = Pt(20); r.font.color.rgb = ACCENT
    r.font.name = BODY_ASCII; set_east_asia(r, BODY_EA)
    t3 = doc.add_paragraph(); t3.alignment = WD_ALIGN_PARAGRAPH.CENTER
    r = t3.add_run("设计文档合集（需求 · 架构 · 安全 · 协议 · 数据 · 界面 · 测试 · 计划）")
    r.font.size = Pt(13); r.font.name = BODY_ASCII; set_east_asia(r, BODY_EA)
    for _ in range(4):
        doc.add_paragraph()
    meta = [
        ("文档版本", "v1.0（设计基线）"),
        ("文档状态", "待评审"),
        ("编制日期", "2026-12-01"),
        ("技术基线", "Electron 32 · Node 20 · TypeScript 5.5 · SQLite · XChaCha20-Poly1305 · Argon2id · TLS 1.3"),
        ("保密级别", "内部"),
    ]
    add_table(doc, [[k, v] for k, v in meta])
    doc.add_page_break()

    # ---- reading guide ----
    doc.add_heading("文档清单与阅读顺序", level=1)
    rows = [["序号", "文档", "主要读者"]]
    for num, name in DOC_META.items():
        readers = {
            "01": "全员 / 甲方", "02": "研发", "03": "研发 / 安全评审", "04": "研发",
            "05": "研发 / 审计", "06": "研发 / 设计 / 测试", "07": "测试 / 交付", "08": "项目负责人",
            "09": "研发 / 交付 / 运维",
        }[num]
        rows.append([num, name, readers])
    add_table(doc, rows)
    p = doc.add_paragraph()
    add_inline(p, "阅读路径：决策者 01→08；研发 01→02→03→04→05；测试 01→06→07；安全评审 03→04→05；实施与运维 09。各分册 Markdown 源位于 docs/ 目录。")
    doc.add_paragraph()
    doc.add_heading("目录", level=1)
    add_toc_field(doc)

    # ---- each document ----
    for num, name in DOC_META.items():
        path = DOCS_DIR / f"{num}-{name}.md"
        md = path.read_text(encoding="utf-8")
        # drop the doc's own metadata table (first table right after H1) into a caption line
        doc.add_page_break()
        add_markdown(doc, md)

    doc.save(OUT)
    print("saved:", OUT)


if __name__ == "__main__":
    build()
