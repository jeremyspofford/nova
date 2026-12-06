"""Cut the Nova mark out of its baked-in checkerboard background.

The owner's artwork (assets/nova-mark.jpeg, kept byte-for-byte) is a JPEG,
so the "transparent" checkerboard around the mark is real pixels. On a dark
theme that shows as a grey-and-white square. This script removes only that
background: it flood-fills from the image edges across bright, colourless
pixels (the checkerboard and its light haze), then softens the edge by a
pixel. The mark itself is untouched -- nothing is drawn or recoloured.

Run from packages/design-system/:
    uv run --with pillow --with numpy python scripts/cutout-mark.py
Writes assets/nova-mark.png (512 x 512, transparent background).
"""

import numpy as np
from PIL import Image, ImageFilter

SRC = "assets/nova-mark.jpeg"
OUT = "assets/nova-mark.png"
SIZE = 512

rgb = np.asarray(Image.open(SRC).convert("RGB")).astype(np.int16)
lo = rgb.min(axis=2)
hi = rgb.max(axis=2)
# Background candidates: bright and nearly colourless.
candidate = (lo > 190) & ((hi - lo) < 32)

# Flood fill from the border, constrained to candidates.
filled = np.zeros_like(candidate)
filled[0, :] = candidate[0, :]
filled[-1, :] = candidate[-1, :]
filled[:, 0] = candidate[:, 0]
filled[:, -1] = candidate[:, -1]
while True:
    grown = filled.copy()
    grown[1:, :] |= filled[:-1, :]
    grown[:-1, :] |= filled[1:, :]
    grown[:, 1:] |= filled[:, :-1]
    grown[:, :-1] |= filled[:, 1:]
    grown &= candidate
    if (grown == filled).all():
        break
    filled = grown

alpha = Image.fromarray(np.where(filled, 0, 255).astype(np.uint8), "L")
# Pull the edge in by 2 px (drops the light fringe), then feather it.
alpha = alpha.filter(ImageFilter.MinFilter(5)).filter(ImageFilter.GaussianBlur(1.2))

img = Image.fromarray(rgb.astype(np.uint8), "RGB").convert("RGBA")
img.putalpha(alpha)
bbox = img.getbbox()
img = img.crop(bbox)
# Square canvas, mark centred, small even margin.
side = max(img.size)
pad = round(side * 0.02)
canvas = Image.new("RGBA", (side + 2 * pad, side + 2 * pad), (0, 0, 0, 0))
canvas.paste(img, ((canvas.width - img.width) // 2, (canvas.height - img.height) // 2), img)
canvas.resize((SIZE, SIZE), Image.LANCZOS).save(OUT, optimize=True)
print(f"wrote {OUT}: crop {bbox}")
