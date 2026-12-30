"""Synthetic installed-image content check; not attachment ingestion proof."""

import importlib.metadata
import json
import os
from pathlib import Path
import re
import tempfile

import numpy as np
import pandas as pd
from pypdfium2 import PdfDocument
from openpyxl import Workbook, load_workbook
from PIL import Image
from pillow_heif import register_heif_opener


if os.getuid() == 0:
    raise RuntimeError("Run image acceptance as the non-root job user.")

pins = Path("/opt/member-runtime/requirements.txt").read_text()
for name, version in re.findall(r"^([\w-]+)==([\w.]+)", pins, re.MULTILINE):
    assert importlib.metadata.version(name) == version, name


def text_pdf():
    """Build a small PDF with text only on its second page."""
    stream = b"BT /F1 12 Tf 16 32 Td (PDF page two) Tj ET"
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 96 64] >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 96 64] "
        b"/Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        f"<< /Length {len(stream)} >>\nstream\n".encode() + stream + b"\nendstream",
    ]
    pdf = bytearray(b"%PDF-1.4\n")
    offsets = [b"0000000000 65535 f \n"]
    for number, obj in enumerate(objects, 1):
        offsets.append(f"{len(pdf):010} 00000 n \n".encode())
        pdf.extend(f"{number} 0 obj\n".encode() + obj + b"\nendobj\n")
    xref = len(pdf)
    pdf.extend(f"xref\n0 {len(offsets)}\n".encode() + b"".join(offsets))
    pdf.extend(f"trailer\n<< /Root 1 0 R /Size {len(offsets)} >>\nstartxref\n{xref}\n%%EOF\n".encode())
    return bytes(pdf)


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

    document = root / "text.pdf"
    document.write_bytes(text_pdf())
    with PdfDocument(document) as pdf:
        assert len(pdf) == 2
        page = pdf[1]
        assert page.get_textpage().get_text_bounded() == "PDF page two"

    scan = root / "scan.pdf"
    with Image.new("RGB", (40, 20), "white") as source:
        source.paste("black", (0, 0, 20, 20))
        source.save(scan, format="PDF")
    with PdfDocument(scan) as pdf:
        page = pdf[0]
        assert not page.get_textpage().get_text_bounded().strip()
        bitmap = page.render(scale=2)
        with bitmap.to_pil() as rendered:
            assert rendered.size == (80, 40)
            assert rendered.getpixel((20, 20)) == (0, 0, 0)

print(json.dumps({"stage": "python-image-content", "ok": True}))
