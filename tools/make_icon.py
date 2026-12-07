#!/usr/bin/env python3
"""密传 LFT 应用图标生成：把用户提供的盾牌图（PNG）生成为多尺寸 ICO 与 PNG。

输入：apps/desktop/assets/source.png（原始素材，任意尺寸）
输出：
  apps/desktop/assets/icon.ico        （16/24/32/48/64/128/256，exe 与窗口用）
  apps/desktop/src/renderer/icon.png  （256，favicon 与 BrowserWindow 用）

用法：python tools/make_icon.py
"""
from __future__ import annotations

from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parent.parent  # lan-file-transfer/
SRC = ROOT / "apps" / "desktop" / "assets" / "source.png"
OUT_ICO = ROOT / "apps" / "desktop" / "assets" / "icon.ico"
OUT_PNG = ROOT / "apps" / "desktop" / "src" / "renderer" / "icon.png"

CANVAS = 384  # 正方形画布；素材居中并留 6% 边距
MARGIN = 0.06
SIZES = [16, 24, 32, 48, 64, 128, 256]


def drop_outer_white(img: Image.Image, threshold: int = 242) -> Image.Image:
    """从四角 flood-fill 抠除与边缘连通的浅色背景（保留图形内部的白色）。

    BFS 从四角像素出发，凡 RGB 三通道均 >= threshold 的连通像素置为全透明。
    """
    from collections import deque

    w, h = img.size
    px = img.load()
    seen = [[False] * h for _ in range(w)]
    q: deque[tuple[int, int]] = deque()
    for x, y in ((0, 0), (w - 1, 0), (0, h - 1), (w - 1, h - 1)):
        q.append((x, y))
    while q:
        x, y = q.popleft()
        if x < 0 or y < 0 or x >= w or y >= h or seen[x][y]:
            continue
        seen[x][y] = True
        r, g, b, a = px[x, y]
        if not (r >= threshold and g >= threshold and b >= threshold):
            continue
        px[x, y] = (r, g, b, 0)
        q.extend(((x - 1, y), (x + 1, y), (x, y - 1), (x, y + 1)))
    return img


def main() -> None:
    src = Image.open(SRC).convert("RGBA")
    src = drop_outer_white(src)
    # 居中放入正方形画布（等比缩放到 (1-2*margin) 的可用区域）
    usable = int(CANVAS * (1 - 2 * MARGIN))
    scale = min(usable / src.width, usable / src.height)
    w, h = max(1, round(src.width * scale)), max(1, round(src.height * scale))
    resized = src.resize((w, h), Image.LANCZOS)
    canvas = Image.new("RGBA", (CANVAS, CANVAS), (0, 0, 0, 0))
    canvas.paste(resized, ((CANVAS - w) // 2, (CANVAS - h) // 2), resized)

    OUT_ICO.parent.mkdir(parents=True, exist_ok=True)
    OUT_PNG.parent.mkdir(parents=True, exist_ok=True)
    canvas.save(OUT_ICO, format="ICO", sizes=[(s, s) for s in SIZES])
    canvas.resize((256, 256), Image.LANCZOS).save(OUT_PNG, format="PNG", optimize=True)
    print(f"OK ico={OUT_ICO} ({OUT_ICO.stat().st_size}B)  png={OUT_PNG} ({OUT_PNG.stat().st_size}B)")


if __name__ == "__main__":
    main()
