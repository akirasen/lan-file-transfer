# -*- coding: utf-8 -*-
"""生成《局域网加密文件传输工具 - 操作手册》docx（带真实 UI 截图）。"""
import sys
from pathlib import Path

from docx import Document
from docx.enum.table import WD_TABLE_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml.ns import qn
from docx.shared import Cm, Pt, RGBColor

ROOT = Path(__file__).resolve().parents[3]
IMG = ROOT / "docs" / "manual" / "img"
OUT = ROOT / "局域网加密文件传输工具-操作手册.docx"

BODY_FONT = "宋体"
HEAD_FONT = "黑体"
ACCENT = RGBColor(0x1F, 0x4E, 0xD8)


def set_east(style_or_run, east):
    rpr = style_or_run._element.get_or_add_rPr()
    rfonts = rpr.find(qn("w:rFonts"))
    if rfonts is None:
        rfonts = rpr.makeelement(qn("w:rFonts"), {})
        rpr.append(rfonts)
    rfonts.set(qn("w:eastAsia"), east)


def setup_styles(doc):
    normal = doc.styles["Normal"]
    normal.font.name = "Calibri"
    normal.font.size = Pt(10.5)
    set_east(normal, BODY_FONT)
    normal.paragraph_format.space_after = Pt(4)
    normal.paragraph_format.line_spacing = 1.25

    for name, size in (("Heading 1", 16), ("Heading 2", 13), ("Heading 3", 11.5)):
        st = doc.styles[name]
        st.font.name = "Calibri"
        st.font.size = Pt(size)
        st.font.color.rgb = RGBColor(0x11, 0x22, 0x44)
        st.font.bold = True
        set_east(st, HEAD_FONT)
        st.paragraph_format.space_before = Pt(14 if name == "Heading 1" else 10)
        st.paragraph_format.space_after = Pt(6)

    section = doc.sections[0]
    section.page_width, section.page_height = Cm(21.0), Cm(29.7)
    section.left_margin = section.right_margin = Cm(2.3)
    section.top_margin, section.bottom_margin = Cm(2.2), Cm(2.0)


def add_toc(doc):
    p = doc.add_paragraph()
    run = p.add_run()
    fld = run._element.makeelement(qn("w:fldSimple"), {qn("w:instr"): r'TOC \o "1-2" \h \z \u'})
    inner = fld.makeelement(qn("w:r"), {})
    t = inner.makeelement(qn("w:t"), {})
    t.text = "（目录：在 Word 中全选后按 F9 更新）"
    inner.append(t)
    fld.append(inner)
    run._element.append(fld)


def para(doc, text, bold=False, size=None, color=None, align=None, space_after=None):
    p = doc.add_paragraph()
    r = p.add_run(text)
    r.bold = bold
    if size:
        r.font.size = Pt(size)
    if color:
        r.font.color.rgb = color
    if align:
        p.alignment = align
    if space_after is not None:
        p.paragraph_format.space_after = Pt(space_after)
    return p


def bullets(doc, items):
    for it in items:
        p = doc.add_paragraph(style="List Bullet")
        if isinstance(it, tuple):  # (bold head, rest)
            r = p.add_run(it[0])
            r.bold = True
            p.add_run(it[1])
        else:
            p.add_run(it)
        p.paragraph_format.space_after = Pt(2)


def steps(doc, items):
    for i, it in enumerate(items, 1):
        p = doc.add_paragraph()
        r = p.add_run(f"第 {i} 步  ")
        r.bold = True
        r.font.color.rgb = ACCENT
        p.add_run(it)
        p.paragraph_format.space_after = Pt(3)


def table(doc, headers, rows, widths=None):
    t = doc.add_table(rows=1, cols=len(headers))
    t.style = "Light Grid Accent 1"
    t.alignment = WD_TABLE_ALIGNMENT.CENTER
    for i, h in enumerate(headers):
        cell = t.rows[0].cells[i]
        cell.text = ""
        r = cell.paragraphs[0].add_run(h)
        r.bold = True
        set_east(r, HEAD_FONT)
        cell.paragraphs[0].alignment = WD_ALIGN_PARAGRAPH.CENTER
    for row in rows:
        cells = t.add_row().cells
        for i, v in enumerate(row):
            cells[i].text = str(v)
    if widths:
        for row in t.rows:
            for i, w in enumerate(widths):
                row.cells[i].width = Cm(w)
    return t


def pic(doc, fname, caption, width_cm=15.8):
    p = doc.add_paragraph()
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    p.paragraph_format.space_before = Pt(6)
    run = p.add_run()
    run.add_picture(str(IMG / fname), width=Cm(width_cm))
    cap = doc.add_paragraph()
    cap.alignment = WD_ALIGN_PARAGRAPH.CENTER
    r = cap.add_run(caption)
    r.font.size = Pt(9)
    r.font.color.rgb = RGBColor(0x60, 0x60, 0x60)
    cap.paragraph_format.space_after = Pt(10)


def note(doc, text):
    p = doc.add_paragraph()
    r = p.add_run("注意：")
    r.bold = True
    r.font.color.rgb = RGBColor(0xB4, 0x50, 0x00)
    p.add_run(text)
    p.paragraph_format.left_indent = Cm(0.5)
    return p


def build():
    doc = Document()
    setup_styles(doc)

    # ---------- 封面 ----------
    for _ in range(4):
        doc.add_paragraph()
    para(doc, "密传 LFT", bold=True, size=34, align=WD_ALIGN_PARAGRAPH.CENTER, space_after=6)
    para(doc, "点对点局域网加密文件传输工具", bold=True, size=16,
         align=WD_ALIGN_PARAGRAPH.CENTER, space_after=18)
    p = doc.add_paragraph()
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    p.add_run().add_picture(str(ROOT / "apps" / "desktop" / "src" / "renderer" / "icon.png"), width=Cm(3.6))
    doc.add_paragraph()
    para(doc, "操 作 手 册", bold=True, size=22, align=WD_ALIGN_PARAGRAPH.CENTER, space_after=10)
    para(doc, "适用版本 v1.0.10（Windows x64 / 统信 UOS·Linux x64）", size=12,
         align=WD_ALIGN_PARAGRAPH.CENTER, space_after=4)
    para(doc, "2026 年 12 月", size=11, align=WD_ALIGN_PARAGRAPH.CENTER, space_after=0)
    doc.add_page_break()

    # ---------- 目录 ----------
    doc.add_heading("目录", level=1)
    add_toc(doc)
    doc.add_page_break()

    # ---------- 1 认识 ----------
    doc.add_heading("1 认识密传 LFT", level=1)
    doc.add_heading("1.1 这是什么工具", level=2)
    para(doc, "密传 LFT 是一款在局域网内点对点传输加密文件的工具。它分别运行在 A、B 两台电脑上：")
    bullets(doc, [
        ("发送方（A 电脑）：", "注册姓名、单位、账号、口令；选择一个或多个文件，为每个接收账号单独加密后发送。"),
        ("接收方（B 电脑）：", "收到加密包后，必须输入发送方为该账号设置的口令登录，才能解锁并解密接收文件。"),
        ("清单隔离：", "不同账号口令对应不同的文件清单——用张三的口令解锁，只能看到发给张三的文件与留言。"),
        ("双方留痕：", "发送与接收双方都有收发台账和审计日志（时间、人员、单位、文件、大小、留言、状态），审计事件以哈希链防篡改。"),
    ])
    para(doc, "数据始终只在两台电脑之间直达，不经过任何服务器；文件在发送前就已完成加密，"
              "网络上传输、磁盘上暂存的全部是密文。")

    doc.add_heading("1.2 安全设计一览", level=2)
    table(doc, ["环节", "方案", "说明"], [
        ["口令加密", "Argon2id", "抗暴力破解的口令派生算法，把账号口令变成密钥"],
        ["文件加密", "XChaCha20-Poly1305", "每 4 MiB 一个加密块，篡改任一字节即校验失败"],
        ["设备身份", "Ed25519 + TLS 1.3", "传输链路全程加密，并按设备证书指纹钉扎防冒充"],
        ["清单隔离", "每账号独立密钥", "包内为每个接收账号单独封装一份清单密钥"],
        ["完整性", "BLAKE3 摘要", "逐文件与整包双重校验，接收端复算"],
        ["审计日志", "BLAKE3 哈希链", "每条日志链接上一条，任何删改都会破坏链条"],
        ["口令保护", "5 次失败锁 15 分钟", "认证失败计数持久化，重启不清零"],
    ], widths=[3.2, 4.6, 8.4])

    doc.add_heading("1.3 运行环境", level=2)
    table(doc, ["项目", "Windows", "统信 UOS / Linux"], [
        ["系统", "Windows 10/11 x64", "统信 UOS V25 及以上（x64，glibc ≥ 2.31）"],
        ["网络", "同一局域网，互通", "同一局域网，互通"],
        ["端口", "TCP 45871（传输）、UDP 45872（发现）", "同左"],
        ["数据目录", "%APPDATA%\\lft", "~/.config/lft"],
    ], widths=[2.6, 6.6, 7.0])
    doc.add_page_break()

    # ---------- 2 安装 ----------
    doc.add_heading("2 安装与启动", level=1)
    doc.add_heading("2.1 Windows 安装", level=2)
    steps(doc, [
        "解压《密传LFT-1.0.10-portable-win-x64.zip》到任意目录（绿色版，免安装）。",
        "双击其中的“密传LFT.exe”启动。首次启动 Windows Defender 可能提示未知发布者，点击“更多信息 → 仍要运行”。",
        "启动后自动生成设备身份（设备 ID 与 TLS 指纹），无需注册或联网激活。",
    ])
    note(doc, "默认数据目录为 %APPDATA%\\lft（收到的包、数据库、日志都在这里）。"
              "如需自定义，可在启动前设置环境变量 LFT_DATA_DIR 指向目标目录。"
              "压缩包内另附《使用说明.txt》：双击“帮助.cmd”即可用记事本打开；"
              "应用内可随时点菜单“帮助 → 使用说明”（F1）或左侧“帮助”页查看版本号与快速上手。")

    doc.add_heading("2.2 统信 UOS / Linux 安装", level=2)
    steps(doc, [
        "将《密传LFT-1.0.5-uos-linux-x64.tar.gz》拷贝到目标电脑，执行解压：tar xzf 密传LFT-1.0.5-uos-linux-x64.tar.gz",
        "进入解压后的目录，双击 lft.sh，或在终端执行：./lft.sh",
        "若提示 glibc 版本过低，说明系统低于 UOS V25 基线，需要使用 V25 或更高版本的系统。",
    ])
    note(doc, "Linux 版数据目录为 ~/.config/lft。统信应用商店上架版后续提供，本手册以压缩包版为准。")

    doc.add_heading("2.3 首次启动检查", level=2)
    para(doc, "打开“概览”页确认三项信息（见图 3-1）：")
    bullets(doc, [
        "本机设备：设备名（默认取计算机名，可在设置页修改）、应用版本、本机 IP、设备 ID、TLS 指纹；",
        "接收服务：显示“监听中（TCP 45871）”表示可以收文件（端口以设置页“监听端口”为准）；",
        "局域网对端：同网段内运行了密传 LFT 的电脑会自动出现在这里（最长约 30 秒内刷新）；"
        "历史发现过的设备保留为“最近可见”，可点“清空离线记录”一键移除（已撤销信任的记录不受影响）。",
    ])
    pic(doc, "03-overview.png", "图 3-1 概览页：本机设备信息与局域网发现")
    doc.add_page_break()

    # ---------- 3 界面 ----------
    doc.add_heading("3 界面总览", level=1)
    para(doc, "左侧为功能导航，共七页：")
    table(doc, ["页面", "用途"], [
        ["概览", "设备信息、接收服务状态、局域网对端发现列表"],
        ["发送", "选文件、为接收账号设口令与留言、加密发送"],
        ["接收 / 认领", "查看收到的加密包、输入口令解锁、解密保存"],
        ["账户", "注册发送方账户（账号/姓名/单位/口令）、启停与改口令"],
        ["审计日志", "发送/接收台账、审计事件链查询校验导出"],
        ["设置", "网络、存储、安全参数调整"],
        ["帮助", "版本号、三步上手、本机信息、常见问题速查"],
    ], widths=[3.6, 12.6])
    doc.add_page_break()

    # ---------- 4 发送方 ----------
    doc.add_heading("4 发送方（A 电脑）操作指南", level=1)
    doc.add_heading("4.1 注册账户", level=2)
    para(doc, "进入“账户”页，在“注册账户（发送方身份）”卡片填写：")
    bullets(doc, [
        ("账号：", "接收方解锁时要输入的名字，≤64 字符，不区分大小写（如 zhang.san）；"),
        ("姓名 / 单位：", "接收方解锁后可见，用于确认“谁发来的”（如 张三 / 宏远科技有限公司）；"),
        ("口令：", "至少 8 位。这个口令将用于加密发给该账户的文件——请通过可靠的线下渠道告知接收方；"),
        ("确认口令：", "再次输入一致后点“注册”。"),
    ])
    para(doc, "注册成功的账户出现在下方列表中，可随时“停用/启用”或“改口令”。"
              "改口令后，此前已发出的旧包仍用旧口令解锁，新发送的包使用新口令。")
    pic(doc, "06-accounts.png", "图 4-1 账户页：注册账户与账户列表")

    doc.add_heading("4.2 选择文件并发送", level=2)
    para(doc, "进入“发送”页，按三步完成（见图 4-2）：")
    steps(doc, [
        "选择文件：点“添加文件”选择一个或多个文件（文件名与路径只进入加密清单，包头不留任何明文信息）；"
        "多选后如需去掉某个文件，在清单中点该行“删除”即可单独移除，不影响其他文件；",
        "选择接收账户并输入其口令：勾选一个或多个账户，逐个输入该账户的口令；可选填“留言”（仅该账户解锁后可见，如“请今天下班前核对”）。"
        "点“加密并发送”时会先校验各账户口令——如有不匹配会立即提示修改，不会把文件发给收不到的人；",
        "选择发送方式：",
    ])
    bullets(doc, [
        ("在线推送（局域网直传）：", "在“目标设备”下拉框选择对方设备（显示 IP、端口与指纹前缀），点“加密并发送”。"
         "发送过程中页面显示实时进度：正在读取 → 正在加密 → 正在写入加密包 → 正在传输（含已传块数/总块数百分比），"
         "完成后提示包已保存。首次向某设备发送即完成信任登记，此后连接自动校验指纹。"),
        ("离线导出：", "生成 .lftpack 加密包文件，可用 U 盘、内部 OA 等任意方式转交；对方在“接收/认领”页手动导入。"),
    ])
    note(doc, "看不到目标设备？概览页提供“手动添加对端”：输入对方 IP（如 192.168.2.102）点“添加”，"
              "本机会立即向该地址发送探测包——路由器开了 AP 隔离（禁止设备互访）的 WiFi 下，"
              "自动广播发现会被拦截，逐台手动添加通常仍可连通。若探测仍失败，请检查防火墙对 "
              "UDP 45872 / TCP 45871 的放行，或改用“离线导出”。")
    pic(doc, "04-send.png", "图 4-2 发送页：文件清单、账户口令、留言与目标设备")
    note(doc, "不同账户锁定后看到各自的文件清单（可单独留言）。发送完成后，包文件保存在数据目录 "
              "outbox 下，可在“审计日志”页核对发送台账。")
    doc.add_heading("4.3 传输可靠性", level=2)
    bullets(doc, [
        "传输中断（断网、关机）后再次发送同一个包，会自动从断点续传，无需重头再来；",
        "接收方磁盘剩余空间不足（低于包大小 ×1.2，或低于 256 MB 水位）时会拒绝接收并提示；",
        "每个文件按 4 MiB 分块加密传输，接收方逐块校验，最后复算整包 BLAKE3 摘要，任何损坏都会被发现。",
    ])
    doc.add_page_break()

    # ---------- 5 接收方 ----------
    doc.add_heading("5 接收方（B 电脑）操作指南", level=1)
    doc.add_heading("5.1 找到发送方设备", level=2)
    para(doc, "同一局域网内，发送方电脑会自动出现在本机“概览”页的“局域网对端”列表。"
              "列表同时保留最近 30 秒内在线与历史发现过的设备（离线设备标注“最近可见”）。"
              "在线推送无需手动输入地址；若列表为空，可在概览页“手动添加对端”输入对方 IP 主动探测，"
              "并检查：两机是否同网段、路由器是否开启了 AP 隔离、防火墙是否放行 "
              "TCP 45871 与 UDP 45872、发送方“设置”页“允许被发现”是否开启。")
    doc.add_heading("5.2 解锁认领", level=2)
    steps(doc, [
        "“接收 / 认领”页会列出收到的加密包（时间、来源设备、文件数、包大小、状态）；",
        "点“解锁认领…”，输入发送方指定的账户名和口令，点“解锁”；",
        "解锁成功后显示该账户专属的文件清单（发送方姓名/单位、留言、文件列表）；",
        "勾选要接收的文件，选择保存目录与重名策略（自动改名/覆盖/跳过），点“解密保存所选”；",
        "解密完成后逐文件显示“BLAKE3 一致”，表示内容与发送方完全一致。",
    ])
    pic(doc, "05-receive.png", "图 5-1 接收/认领页：解锁表单、文件清单与解密保存")
    bullets(doc, [
        ("口令错误保护：", "同一账户对口令连错 5 次，将锁定 15 分钟，期间无法认证（重启应用也不清零）；"),
        ("会话自动锁定：", "解锁状态闲置 10 分钟后自动上锁，再次操作需重新输入口令；也可点“立即锁定”主动上锁；"),
        ("离线包导入：", "点“导入离线包（.lftpack）”选择发送方转交的包文件，后续解锁流程相同。"),
    ])
    doc.add_page_break()

    # ---------- 6 台账 ----------
    doc.add_heading("6 收发台账与审计日志", level=1)
    doc.add_heading("6.1 收发台账", level=2)
    para(doc, "“审计日志”页上半部分是台账区，每一条记录包含：")
    bullets(doc, [
        ("发送台账：", "时间、姓名/单位、文件（名称与大小）、接收账户与留言、状态；点击“· 行有起”可展开明细：包号、包文件路径、以及每个接收账户的认领状态（已解锁/已解密）；"),
        ("接收台账：", "时间、姓名/单位、文件（名称与大小）、接收账户与留言、状态。"),
    ])
    para(doc, "两份台账均支持：① 筛选——按“文件名（包含匹配）”或“姓名 / 单位 / 账户”过滤记录；"
              "② 导出——点“导出 CSV…”选择保存位置，生成带 BOM 的 CSV 文件，Excel 直接打开不乱码，"
              "导出内容为当前筛选结果，并在审计链中留下 log.exported 记录。")
    para(doc, "两台账均由底层审计事件自动汇总生成，发送方与接收方各自留档，满足“文件发送和接收记录在两方都有日志”的要求。")
    pic(doc, "07-logs.png", "图 6-1 审计日志页：发送台账、接收台账与原始审计事件链")

    doc.add_heading("6.2 原始审计事件链", level=2)
    para(doc, "页面下方是原始审计事件链：每一次设备创建、账户注册、发包、传输、认领、解密都会留下一条带时间戳的事件，"
              "并以前一条事件的哈希相互链接，形成防篡改链条。可按事件前缀（如 claim. / transfer.）查询、"
              "点“校验完整性（哈希链）”复核全链、导出 JSON 归档。")
    table(doc, ["事件", "含义"], [
        ["device.created", "设备身份/证书生成"],
        ["account.created / updated", "账户注册、口令修改、启停"],
        ["package.created / exported", "加密包创建（在线/离线）"],
        ["transfer.started / completed / aborted", "传输开始/完成/中断"],
        ["claim.login_ok / login_fail / locked_out", "解锁成功/失败/触发锁定"],
        ["decrypt.started / completed", "开始解密/解密完成"],
        ["integrity.fail", "完整性校验失败"],
    ], widths=[6.4, 9.8])

    doc.add_heading("6.3 设置页", level=2)
    pic(doc, "08-settings.png", "图 7-1 设置页：网络、存储与安全参数")
    table(doc, ["分组", "设置项", "说明"], [
        ["保存方式", "保存更改 / 放弃修改", "所有设置项修改后先暂存（未保存项标脏），点“保存更改”才写入并生效；点“放弃修改”还原"],
        ["网络", "监听端口", "接收服务端口，默认 45871；保存后立即重启监听并生效（概览页端口同步更新）"],
        ["网络", "启用自动发现", "UDP/mDNS 局域网广播，保存后立即生效；关闭后仅能离线导出"],
        ["网络", "允许被发现", "关闭后本机不响应发现请求（他人列表中不可见），保存后立即生效"],
        ["存储", "收件目录", "在线接收的包默认保存位置（数据目录 inbox）"],
        ["存储", "最低磁盘剩余", "低于该水位拒收新包，默认 256 MB"],
        ["安全", "会话自动锁定", "解锁后无操作自动上锁时长，默认 600 秒"],
        ["安全", "日志文件名掩码", "开启后审计事件中的文件名以掩码记录"],
        ["应用", "设备名称", "对外展示的设备名，默认取计算机名"],
        ["数据", "数据目录", "收到的包、数据库、日志所在目录；点“更改数据目录…”选择新目录（写入 exe 同目录 lft.cfg，重启应用生效，历史数据不自动迁移）"],
    ], widths=[1.9, 4.6, 9.7])
    doc.add_page_break()

    # ---------- 8 FAQ ----------
    doc.add_heading("8 常见问题（FAQ）", level=1)
    faqs = [
        ("对方设备没有出现在概览页？",
         "依次检查：两台电脑是否在同一网段；Windows 防火墙是否放行本应用（首次启动会弹授权，选“允许”）；"
         "对方“设置”页“允许被发现”是否开启。发现广播约每 3 秒一次，最长等 30 秒。"
         "部分 WiFi（手机热点、访客网络）开启了 AP 隔离、禁止设备互访——广播发现会被完全拦截，"
         "此时可在概览页“手动添加对端”输入对方 IP 逐台探测（单播通常不受 AP 隔离影响），仍不通则改用离线导出。"),
        ("我能发给对方，对方发给我却提示“连接超时”？",
         "这是典型的“本机入站被防火墙拦截”：发送是出站连接（防火墙默认放行），接收需要对方连入本机 TCP 45871。"
         "应用每次启动都会尝试用 netsh 自动添加入站放行规则（TCP 45871 / UDP 45872）；"
         "若当前账户无管理员权限，该步骤会静默跳过——请右键“以管理员身份运行”一次本应用，"
         "或在“控制面板 → 防火墙 → 高级设置 → 入站规则”手动放行 TCP 45871 与 UDP 45872。"),
        ("口令输错被锁定了怎么办？",
         "同一账户口令连错 5 次触发 15 分钟锁定，到期自动解锁。锁定期内该账户无法认证，请核对发送方设置的确切口令（区分大小写）。"),
        ("发送时报“指纹不符”？",
         "说明对方设备更换过（重装系统/重新安装应用会生成新身份）。在发送页重新选择目标设备即可建立新的信任登记；"
         "如非本人操作，请勿连接并检查网络内是否有冒充设备。"),
        ("接收方磁盘不足？",
         "接收端要求剩余空间 ≥ 包大小 ×1.2 且不低于“最低磁盘剩余”水位（默认 256 MB），不足时拒绝接收，清理空间后重试。"),
        ("传输到一半断了怎么办？",
         "直接重新发送同一个包。系统按“包 ID + 包头摘要”识别未完成的接收任务，从已落盘的块继续，无需重传整个文件。"),
        ("如何更改数据目录？",
         "“设置”页底部“数据目录”卡片：点“更改数据目录…”选择新目录（目录需可写），应用会写入 exe 同目录的 lft.cfg 并提示——重启应用后生效。"
         "历史数据不会自动迁移，如需保留请先关闭应用，再把旧目录内容整体复制到新目录。"
         "环境变量 LFT_DATA_DIR 的优先级高于 lft.cfg；点“打开目录”可在资源管理器中打开当前数据目录。"),
        ("账户口令忘记了怎么办？",
         "口令不存任何明文、无法找回。发送方账户忘记口令将无法再用该账户加密（可注册新账户重发）；"
         "接收方忘记口令则该包无法解锁，需要发送方用正确口令重新发送。这是“无后门”设计的代价。"),
        ("收到的包保存在哪里？",
         "在线接收的包在数据目录的 inbox 子目录（Windows 默认 %APPDATA%\\lft\\inbox）；"
         "离线导入的包保留在原位置。解密出的文件保存到你在认领页选择的目录。"),
        ("Windows 和统信 UOS 之间能互传吗？",
         "可以。两端协议、加密与包格式完全一致，跨平台互为收发方均可。"),
        ("统信 UOS 上双击 lft.sh 没反应？",
         "在终端里进入解压目录执行 ./lft.sh 查看提示；若提示 glibc 版本过低，请升级至 UOS V25 及以上。"),
        ("如何彻底卸载？",
         "退出应用后删除程序目录与数据目录（Windows：%APPDATA%\\lft；UOS：~/.config/lft）。"
         "数据目录包含本机设备身份与全部台账，删除即永久销毁。"),
    ]
    for i, (q, a) in enumerate(faqs, 1):
        p = doc.add_paragraph()
        r = p.add_run(f"Q{i}：{q}")
        r.bold = True
        p.paragraph_format.space_after = Pt(2)
        para(doc, a, space_after=8)

    doc.add_heading("9 安全使用须知", level=1)
    bullets(doc, [
        "账户口令是加密的根：请使用足够长度（建议 12 位以上、含大小写数字符号）并通过线下渠道告知接收方；",
        "离线 .lftpack 包等同于机密文件：虽经强加密，仍请通过可信渠道转交，避免长期滞留在公共位置；",
        "审计哈希链由应用自动维护：请定期“校验完整性”并导出 JSON 归档，链条断裂说明本机记录被外部改动；",
        "设备指纹即身份：概览页的 TLS 指纹可在当面核对后留档，防止局域网内的中间人冒充；",
        "解锁会话自动锁定：离开工位建议点“立即锁定”；设定合理自动锁定时长（默认 10 分钟）；",
        "本工具不联网、不收集任何数据；所有网络通信仅发生在你指定的局域网两台电脑之间。",
    ])

    doc.save(OUT)
    print("MANUAL-OK", OUT.name)


if __name__ == "__main__":
    sys.exit(build())
