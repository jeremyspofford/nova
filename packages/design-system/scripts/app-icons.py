"""Make the installed app's icons from the Nova mark.

Uses assets/nova-mark.png: the owner's artwork, byte for byte, with only its
baked-in checkerboard removed (cutout-mark.py). Nothing is drawn or recoloured:
the mark is scaled and centred on the opaque light `canvas` token (the mark's
left side is nearly black, so it needs the light one).

Run from packages/design-system/:
    uv run --with pillow==12.3.0 --with numpy python scripts/app-icons.py
Writes apps/console/public/icons/*.png.
"""

import re
from pathlib import Path

import numpy as np
from PIL import Image

here = Path(__file__).resolve().parent.parent
out = here.parent.parent / "apps/console/public/icons"
light = re.search(r"export const light[^{]*\{(.*?)\n\}", (here / "src/tokens/themes.ts").read_text(), re.S).group(1)
canvas = re.search(r'canvas: "(#[0-9A-F]{6})"', light).group(1)

# (file, pixels, the mark's share of the width). A maskable icon may be cut to
# the middle circle, 80% across: the whole mark stays inside it.
ICONS = [("apple-touch-icon", 180, 0.78), ("icon-192", 192, 0.84), ("icon-512", 512, 0.84), ("maskable-512", 512, 0.62)]


def scaled(img: Image.Image, side: int) -> Image.Image:
    """Resized with colour weighted by alpha, so nothing of the removed background bleeds back in at the edge."""
    a = np.asarray(img).astype(np.float32) / 255
    a[..., :3] *= a[..., 3:]
    planes = [np.asarray(Image.fromarray(a[..., i], "F").resize((side, side), Image.LANCZOS)) for i in range(4)]
    alpha = np.clip(planes[3], 0, 1)
    rgb = [np.where(alpha > 0, p / np.maximum(alpha, 1e-4), 0) for p in planes[:3]]
    return Image.fromarray((np.clip(np.dstack([*rgb, alpha]), 0, 1) * 255 + 0.5).astype(np.uint8), "RGBA")


mark = Image.open(here / "assets/nova-mark.png").convert("RGBA")
mark = mark.crop(mark.getbbox())
square = Image.new("RGBA", (max(mark.size),) * 2)
square.paste(mark, ((square.width - mark.width) // 2, (square.height - mark.height) // 2))
out.mkdir(parents=True, exist_ok=True)
for name, px, share in ICONS:
    side = round(px * share)
    icon = Image.new("RGB", (px, px), canvas)
    m = scaled(square, side)
    icon.paste(m, ((px - side) // 2,) * 2, m)
    icon.save(out / f"{name}.png", optimize=True)
    print(f"wrote {name}.png")
