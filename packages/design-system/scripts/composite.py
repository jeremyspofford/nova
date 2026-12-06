"""Side-by-side composites of the review screenshots, one per variant.

Run from packages/design-system/ after the screenshot pass:
    uv run --with pillow python scripts/composite.py
Writes screenshots/<variant>/composite.png: desktop chat + home (light, dark)
on top, phone sessions, chat, home (light, dark) below.
"""

from PIL import Image

GAP = 24
BG = (128, 128, 128)

for variant in ["graphite", "linen", "deep-field"]:
    d = f"screenshots/{variant}"
    desk = [Image.open(f"{d}/{s}-desktop-{t}.png").resize((720, 450), Image.LANCZOS) for s in ["chat", "home"] for t in ["light", "dark"]]
    phone = [Image.open(f"{d}/{s}-phone-{t}.png") for t in ["light", "dark"] for s in ["sessions", "chat", "home"]]
    w = 2 * 720 + GAP
    # phones: 6 across at 390 wide -> scale to fit width
    pw = (w - 5 * GAP) // 6
    ph = round(844 * pw / 390)
    phone = [p.resize((pw, ph), Image.LANCZOS) for p in phone]
    h = 2 * 450 + GAP + GAP + ph
    out = Image.new("RGB", (w + 2 * GAP, h + 2 * GAP), BG)
    for i, im in enumerate(desk):
        out.paste(im, (GAP + (i % 2) * (720 + GAP), GAP + (i // 2) * (450 + GAP)))
    y = GAP + 2 * (450 + GAP)
    for i, im in enumerate(phone):
        out.paste(im, (GAP + i * (pw + GAP), y))
    out.save(f"{d}/composite.png", optimize=True)
    print("wrote", f"{d}/composite.png")
