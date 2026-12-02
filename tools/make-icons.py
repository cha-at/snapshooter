import math
import os

from PIL import Image, ImageDraw

OUT_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "icons")
SIZES = (16, 32, 48, 128)
SUPERSAMPLE = 4

INK = (10, 10, 10, 255)
PAPER = (255, 255, 255, 255)


def _point(cx: float, cy: float, radius: float, degrees: float) -> tuple[float, float]:
    angle = math.radians(degrees)
    return (cx + radius * math.cos(angle), cy + radius * math.sin(angle))


def _aperture(draw: ImageDraw.ImageDraw, size: int, px: int, outer: float) -> None:
    """Draw the aperture blades in ink over the paper disc."""
    cx = cy = size / 2
    # 16 px needs fatter metal and wider cuts, or the six blades disappear.
    ring = size * (0.11 if px <= 16 else 0.05)
    gap = 26 if px <= 16 else 8
    inner = outer - ring
    hole = size * (0.16 if px <= 16 else 0.125)

    vertices = [_point(cx, cy, hole, -90 + i * 60) for i in range(6)]
    draw.polygon(vertices, fill=INK)

    for i in range(6):
        angle = -90 + i * 60
        vertex = _point(cx, cy, hole, angle)
        leading = _point(cx, cy, inner, angle + gap * 0.25)
        trailing = _point(cx, cy, inner, angle + gap * 1.25)
        draw.polygon([vertex, leading, trailing], fill=INK)


def render(px: int) -> Image.Image:
    size = px * SUPERSAMPLE
    canvas = Image.new("RGBA", (size, size), INK)
    draw = ImageDraw.Draw(canvas)

    cx = cy = size / 2
    outer = size * (0.39 if px <= 16 else 0.405)
    draw.ellipse([cx - outer, cy - outer, cx + outer, cy + outer], fill=PAPER)
    _aperture(draw, size, px, outer)

    return canvas.resize((px, px), Image.LANCZOS)


def main() -> None:
    os.makedirs(OUT_DIR, exist_ok=True)
    for px in SIZES:
        path = os.path.join(OUT_DIR, f"icon-{px}.png")
        render(px).save(path, format="PNG", optimize=True)
        print(f"wrote {path} ({px}x{px})")


if __name__ == "__main__":
    main()
