"""The eight silhouettes: exact size, transparent around, full frame, asked colours."""

import sys
from pathlib import Path

from PIL import Image

SIZES = {
    "inn": (480, 420),
    "shop": (440, 380),
    "mill": (420, 460),
    "well": (340, 420),
    "oven": (400, 340),
    "statue": (200, 480),
    "boat": (480, 340),
    "comet": (460, 220),
}
FILL = (0x86, 0x7A, 0xA6)

faults = []
for name, size in SIZES.items():
    path = Path("images/place/draft") / f"{name}.png"
    if not path.is_file():
        faults.append(f"{name}: missing")
        continue
    image = Image.open(path).convert("RGBA")
    alpha = image.getchannel("A")
    box = alpha.point(lambda value: 255 * (value > 40)).getbbox() or (0, 0, 0, 0)
    pixels = list(image.getdata())
    opaque = sum(pixel[3] > 200 for pixel in pixels)
    filled = sum(
        pixel[3] > 200 and max(abs(a - b) for a, b in zip(pixel, FILL, strict=False)) < 12
        for pixel in pixels
    )
    if image.size != size:
        faults.append(f"{name}: {image.size} instead of {size}")
    elif (
        max(box[0], size[0] - box[2]) > size[0] / 10 or max(box[1], size[1] - box[3]) > size[1] / 10
    ):
        faults.append(f"{name}: does not fill its frame, {box}")
    if opaque > 0.97 * len(pixels):
        faults.append(f"{name}: no transparent surroundings")
    if filled < 0.4 * max(opaque, 1):
        faults.append(f"{name}: the asked fill colour is missing")
print("\n".join(faults))
sys.exit(bool(faults))
