"""Synthetic installed-image content check; not attachment ingestion proof."""

import importlib.metadata
import json
import os
from pathlib import Path
import re
import tempfile

import numpy as np
import pandas as pd
from openpyxl import Workbook, load_workbook
from PIL import Image
from pillow_heif import register_heif_opener


if os.getuid() == 0:
    raise RuntimeError("Run image acceptance as the non-root job user.")

pins = Path("/opt/member-runtime/requirements.txt").read_text()
for name, version in re.findall(r"^([\w-]+)==([\w.]+)", pins, re.MULTILINE):
    assert importlib.metadata.version(name) == version, name

with tempfile.TemporaryDirectory(prefix="python-smoke-", dir="/work") as directory:
    root = Path(directory)
    data = {"rows": [{"item": "a", "value": 3}, {"item": "b", "value": 5}]}
    path = root / "input.json"
    path.write_text(json.dumps(data))
    restored = json.loads(path.read_text())
    assert restored["rows"][1]["value"] == 5

    table = pd.DataFrame(restored["rows"])
    expected = pd.DataFrame({"item": ["a", "b"], "value": [3, 5]})
    pd.testing.assert_frame_equal(table, expected)
    assert table["value"].sum() == 8
    assert np.dot(np.array([2, 3]), np.array([4, 5])) == 23

    workbook = Workbook()
    sheet = workbook.active
    sheet.append(["item", "value"])
    sheet.append(["a", 3])
    sheet.append(["b", 5])
    xlsx = root / "synthetic.xlsx"
    workbook.save(xlsx)
    workbook.close()
    restored_workbook = load_workbook(xlsx, read_only=True, data_only=True)
    try:
        assert list(restored_workbook.active.values) == [
            ("item", "value"), ("a", 3), ("b", 5)
        ]
    finally:
        restored_workbook.close()

    image = root / "synthetic.png"
    with Image.new("RGB", (32, 32), (20, 40, 60)) as source:
        with source.resize((8, 8)) as resized:
            resized.save(image)
    with Image.open(image) as restored_image:
        assert restored_image.size == (8, 8)
        assert restored_image.getpixel((0, 0)) == (20, 40, 60)

    register_heif_opener()
    photo = root / "synthetic.heic"
    with Image.new("RGB", (64, 32), "red") as source:
        source.paste("blue", (32, 0, 64, 32))
        source.getexif()[274] = 6
        source.save(photo, format="HEIF", exif=source.getexif().tobytes())
    with Image.open(photo) as upright:
        assert upright.size == (32, 64)
        with upright.crop((8, 8, 24, 24)) as crop:
            red, _, blue = crop.convert("RGB").getpixel((8, 8))
            assert red > 200 and blue < 60

print(json.dumps({"stage": "python-image-content", "ok": True}))
