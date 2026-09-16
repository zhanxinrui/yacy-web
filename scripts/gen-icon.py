#!/usr/bin/env python3
"""Generate YaCy Node themed app icons (PNG/ICO/ICNS).

Theme colors match the React app's `.yacy-header`:
  gradient 135deg #5090d0 → #7ab3e0

Output:
  build/icon.png          1024x1024 master
  build/icon.ico          multi-size 16/24/32/48/64/128/256
  build/icon.icns         macOS (regenerated)
  build/icon.iconset/...  individual PNGs for icns

Design: rounded square with blue gradient + white "Y" letter
overlaid with three small circles at the Y's branch tips to evoke
P2P / decentralized search.
"""
import os, sys, math
from PIL import Image, ImageDraw

# Theme colors
PRIMARY_RGB   = (0x50, 0x90, 0xd0)   # #5090d0
SECONDARY_RGB = (0x7a, 0xb3, 0xe0)   # #7ab3e0
WHITE_RGB     = (0xff, 0xff, 0xff)
DARK_RGB      = (0x2a, 0x55, 0x80)   # shadow under Y for depth

# macOS Big Sur squircle radius for a 1024 canvas (~ 22.37 %)
def corner_radius(size):
    return int(round(size * 0.2237))


def make_gradient(size, c1=PRIMARY_RGB, c2=SECONDARY_RGB):
    """135-degree gradient diagonal (top-left to bottom-right)."""
    img = Image.new("RGB", (size, size), c1)
    pixels = img.load()
    diag = math.hypot(size, size)  # ~ 1448 for 1024
    for y in range(size):
        for x in range(size):
            # project (x,y) onto the diagonal axis; 0 at top-left, 1 at bottom-right
            t = (x + y) / (2 * diag / math.sqrt(2))
            t = max(0.0, min(1.0, t))
            r = int(c1[0] * (1 - t) + c2[0] * t)
            g = int(c1[1] * (1 - t) + c2[1] * t)
            b = int(c1[2] * (1 - t) + c2[2] * t)
            pixels[x, y] = (r, g, b)
    return img


def rounded_mask(size, radius):
    """Rounded-square alpha mask."""
    mask = Image.new("L", (size, size), 0)
    d = ImageDraw.Draw(mask)
    d.rounded_rectangle([(0, 0), (size - 1, size - 1)], radius=radius, fill=255)
    return mask


def draw_y(draw, size, color, shadow):
    """Draw a bold Y letter centered. Returns nothing; modifies `draw`.

    The Y is constructed from two thick diagonal strokes that meet at the
    vertical center, plus a vertical stem down to the bottom.
    """
    # Stroke widths scale with size
    stroke = int(size * 0.135)
    cap = int(size * 0.32)  # length of the V part (top arms)

    cx = size / 2
    top_y = size * 0.18
    mid_y = size * 0.50   # where arms join
    bot_y = size * 0.85

    # Top-left arm: from (left top) to (center, mid_y)
    p1 = (cx - cap, top_y)
    p2 = (cx, mid_y)
    # Top-right arm
    p3 = (cx + cap, top_y)
    p4 = (cx, mid_y)
    # Stem
    p5 = (cx, mid_y)
    p6 = (cx, bot_y)

    # Subtle drop shadow first (offset down-right)
    shadow_offset = max(1, int(size * 0.012))
    shadow_color = tuple(max(0, c - 60) for c in shadow)
    for p_start, p_end in [(p1, p2), (p3, p4), (p5, p6)]:
        sx = p_start[0] + shadow_offset
        sy = p_start[1] + shadow_offset
        ex = p_end[0] + shadow_offset
        ey = p_end[1] + shadow_offset
        draw.line([(sx, sy), (ex, ey)], fill=shadow_color, width=stroke,
                  joint="curve")
    # Main Y strokes on top
    for p_start, p_end in [(p1, p2), (p3, p4), (p5, p6)]:
        draw.line([p_start, p_end], fill=color, width=stroke, joint="curve")
    # Round caps on endpoints
    r = stroke // 2
    for x, y in [p1, p3, p6]:
        draw.ellipse([(x - r, y - r), (x + r, y + r)], fill=color)


def draw_nodes(draw, size, color):
    """Three small P2P nodes at the Y's branch tips."""
    cx = size / 2
    cap = int(size * 0.32)
    top_y = size * 0.18
    bot_y = size * 0.85
    r = max(2, int(size * 0.045))
    for x, y in [(cx - cap, top_y), (cx + cap, top_y), (cx, bot_y)]:
        # Outer ring (slightly darker for definition)
        border = max(1, int(size * 0.008))
        draw.ellipse(
            [(x - r, y - r), (x + r, y + r)],
            fill=color, outline=DARK_RGB, width=border
        )


def draw_glow(img):
    """Add a very subtle top-edge highlight to suggest glass / depth."""
    size = img.size[0]
    overlay = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    d = ImageDraw.Draw(overlay)
    for y in range(int(size * 0.45)):
        alpha = int(35 * (1 - y / (size * 0.45)))
        if alpha <= 0:
            break
        d.line([(0, y), (size, y)], fill=(255, 255, 255, alpha))
    img.alpha_composite(overlay)


def make_master(size=1024):
    grad = make_gradient(size)
    img = grad.convert("RGBA")
    # Apply rounded-square mask
    mask = rounded_mask(size, corner_radius(size))
    img.putalpha(mask)
    # Draw shadow + Y on a transparent overlay so anti-aliasing stays clean
    overlay = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    d = ImageDraw.Draw(overlay)
    draw_y(d, size, WHITE_RGB, DARK_RGB)
    draw_nodes(d, size, WHITE_RGB)
    img.alpha_composite(overlay)
    draw_glow(img)
    return img


def save_png_set(master, out_dir):
    """Save the canonical PNG set: 16, 32, 48, 64, 128, 256, 512, 1024."""
    sizes = [16, 32, 48, 64, 128, 256, 512, 1024]
    out = []
    for s in sizes:
        if s == master.size[0]:
            im = master
        else:
            im = master.resize((s, s), Image.LANCZOS)
        path = os.path.join(out_dir, f"icon_{s}x{s}.png")
        im.save(path, "PNG", optimize=True)
        out.append(path)
        print(f"  wrote {path}  ({s}x{s})")
    return out, sizes


def save_ico(master, out_path, sizes=(16, 24, 32, 48, 64, 128, 256)):
    """Pillow supports multi-image ICO since 9.1."""
    images = []
    for s in sizes:
        im = master.resize((s, s), Image.LANCZOS)
        images.append(im)
    master.resize((max(sizes), max(sizes)), Image.LANCZOS).save(
        out_path, format="ICO",
        sizes=[(s, s) for s in sizes],
        append_images=images[1:],
    )
    print(f"  wrote {out_path}  sizes={list(sizes)}")


def save_icns(master, out_path, iconset_dir):
    """Build .iconset and run iconutil to make .icns (macOS only)."""
    os.makedirs(iconset_dir, exist_ok=True)
    mapping = {
        "icon_16x16.png":       16,
        "icon_16x16@2x.png":    32,
        "icon_32x32.png":       32,
        "icon_32x32@2x.png":    64,
        "icon_128x128.png":    128,
        "icon_128x128@2x.png": 256,
        "icon_256x256.png":    256,
        "icon_256x256@2x.png": 512,
        "icon_512x512.png":    512,
        "icon_512x512@2x.png":1024,
    }
    for name, s in mapping.items():
        im = master.resize((s, s), Image.LANCZOS)
        im.save(os.path.join(iconset_dir, name), "PNG")
    import subprocess
    subprocess.run(["iconutil", "-c", "icns", iconset_dir, "-o", out_path],
                   check=True)
    print(f"  wrote {out_path}  via iconutil")


def main():
    out_dir = sys.argv[1] if len(sys.argv) > 1 else "build"
    os.makedirs(out_dir, exist_ok=True)

    print(f"[icon-gen] Generating master 1024x1024 ...")
    master = make_master(1024)
    master.save(os.path.join(out_dir, "icon.png"), "PNG", optimize=True)
    print(f"  wrote {os.path.join(out_dir, 'icon.png')}")

    print(f"[icon-gen] Saving PNG set (16/32/48/64/128/256/512/1024) ...")
    save_png_set(master, out_dir)

    print(f"[icon-gen] Saving multi-size icon.ico ...")
    save_ico(master, os.path.join(out_dir, "icon.ico"))

    if sys.platform == "darwin":
        print(f"[icon-gen] Building icon.icns via iconutil ...")
        try:
            save_icns(
                master,
                os.path.join(out_dir, "icon.icns"),
                os.path.join(out_dir, "icon.iconset"),
            )
        except Exception as e:
            print(f"  WARN: icns build skipped ({e})")


if __name__ == "__main__":
    main()