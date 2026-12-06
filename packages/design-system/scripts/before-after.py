"""Side-by-side before/after images for review.

Usage, from packages/design-system/ (BEFORE is a directory holding an older
copy of screenshots/, e.g. extracted with
`git archive <commit> packages/design-system/screenshots | tar -x -C BEFORE`):
    uv run --with pillow python scripts/before-after.py BEFORE/packages/design-system/screenshots

Writes screenshots/before-after/<name>.png for every screen whose pixels
changed. A Sessions state that had no screenshot before is compared with the
old phone Sessions screen, which ignored the state.
"""

import sys
from pathlib import Path

from PIL import Image, ImageChops, ImageDraw

before_root = Path(sys.argv[1])
after_root = Path("screenshots")
out_dir = after_root / "before-after"
out_dir.mkdir(exist_ok=True)

GAP, LABEL, BG, INK = 24, 28, (128, 128, 128), (255, 255, 255)
written = []

def pair(before_path: Path, after_path: Path, name: str) -> None:
    b, a = Image.open(before_path).convert("RGB"), Image.open(after_path).convert("RGB")
    if b.size == a.size and ImageChops.difference(b, a).getbbox() is None:
        return
    scale = 0.5 if a.width > 800 else 1.0
    b = b.resize((round(b.width * scale), round(b.height * scale)), Image.LANCZOS)
    a = a.resize((round(a.width * scale), round(a.height * scale)), Image.LANCZOS)
    w = b.width + a.width + 3 * GAP
    h = max(b.height, a.height) + LABEL + 2 * GAP
    out = Image.new("RGB", (w, h), BG)
    d = ImageDraw.Draw(out)
    d.text((GAP, GAP // 2), f"Before: {name}", fill=INK)
    d.text((2 * GAP + b.width, GAP // 2), f"After: {name}", fill=INK)
    out.paste(b, (GAP, GAP + LABEL))
    out.paste(a, (2 * GAP + b.width, GAP + LABEL))
    out.save(out_dir / f"{name}.png", optimize=True)
    written.append(name)

for after in sorted(after_root.glob("*/*.png")):
    if after.parent.name == "before-after" or after.name == "composite.png":
        continue
    rel = after.relative_to(after_root)
    before = before_root / rel
    name = f"{rel.parent.name}-{rel.stem}"
    if before.exists():
        pair(before, after, name)
    elif rel.parent.name == "states" and rel.stem.startswith("sessions-") and "-phone-" in rel.stem:
        theme = rel.stem.rsplit("-", 1)[1]
        pair(before_root / "graphite" / f"sessions-phone-{theme}.png", after, name)

print(f"wrote {len(written)} before/after images to {out_dir}")
for n in written:
    print(" ", n)
