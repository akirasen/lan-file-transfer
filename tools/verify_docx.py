# -*- coding: utf-8 -*-
"""Verify the merged DOCX: structure, headings, tables, code blocks, key strings."""
import sys
from pathlib import Path

from docx import Document

sys.stdout.reconfigure(encoding="utf-8")
OUT = Path(r"D:\gitlab\lan-file-transfer\局域网加密文件传输工具-设计文档.docx")
doc = Document(str(OUT))

paras = doc.paragraphs
headings = [(p.style.name, p.text) for p in paras if p.style.name.startswith("Heading")]
h1 = [t for s, t in headings if s == "Heading 1"]
print("paragraphs:", len(paras))
print("tables:", len(doc.tables))
print("H1 count:", len(h1))
for t in h1:
    print("  H1:", t)

# key content spot checks
all_text = "\n".join(p.text for p in paras)
for tbl in doc.tables:
    for row in tbl.rows:
        for c in row.cells:
            all_text += "\n" + c.text

checks = [
    "Argon2id", "XChaCha20-Poly1305", "45871", "account_tag",
    "LFT1", "Ed25519", "session_id", "路径穿越", "哈希链",
    "断点续传", "待认领", "对账", "SPKI", "NFKC",
    "文件名不安全", "keybag", "manifest", "安全自检清单",
    "禁 `..`", "100 000",
]
missing = [c for c in checks if c not in all_text]
print("missing checks:", missing if missing else "none")

# ensure the forbidden-char table row did not explode into many columns
bad = 0
for tbl in doc.tables:
    widths = {len(r.cells) for r in tbl.rows}
    if len(widths) != 1:
        bad += 1
        print("ragged table widths:", widths, "first row:", [c.text[:20] for c in tbl.rows[0].cells])
print("ragged tables:", bad)

# code block sample: check box-drawing diagram survived
diag = [p.text for p in paras if "┌" in p.text]
print("diagram lines:", len(diag), "sample:", (diag[0][:40] if diag else "NONE"))
