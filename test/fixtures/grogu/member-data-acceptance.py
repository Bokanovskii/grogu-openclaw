"""Trusted per-Job data fixture; not image smoke or attachment ingestion proof.

Stage this source through script_write and execute it with /usr/bin/python3 in
a fresh owned job workspace using the existing pinned runtime. It creates and
reads data-acceptance/input.csv, then retains table.xlsx, image.png, and
report.json in that directory. Existing owners control requested-file harvest,
publication, and workspace cleanup; this fixture does none of those operations.

Only exit 0 plus the exact final JSON result means success. Failures propagate
without a success result; any partial files remain for the workspace owner.
Runtime execution and requested-file publication require separate acceptance.
"""

import json
from pathlib import Path

import numpy as np
import pandas as pd
from openpyxl import Workbook, load_workbook
from PIL import Image


def main():
    directory = Path("data-acceptance")
    directory.mkdir(mode=0o700)
    csv_path = directory / "input.csv"
    xlsx_path = directory / "table.xlsx"
    image_path = directory / "image.png"
    report_path = directory / "report.json"

    with csv_path.open("x", encoding="utf-8", newline="") as source:
        source.write("item,value\na,3\nb,5\n")
    table = pd.read_csv(csv_path, dtype={"item": str, "value": "int64"})
    records = table.to_dict(orient="records")
    if list(table.columns) != ["item", "value"] or records != [
        {"item": "a", "value": 3},
        {"item": "b", "value": 5},
    ]:
        raise RuntimeError("CSV rows do not match the deterministic input.")

    total = int(table["value"].sum())
    dot = int(np.dot(np.array([2, 3]), np.array([4, 5])))
    if total != 8 or dot != 23:
        raise RuntimeError("Numerical results do not match the expected values.")

    workbook = Workbook()
    try:
        sheet = workbook.active
        sheet.append(list(table.columns))
        for row in table.itertuples(index=False, name=None):
            sheet.append(row)
        workbook.save(xlsx_path)
    finally:
        workbook.close()
    restored_workbook = load_workbook(xlsx_path, read_only=True, data_only=True)
    try:
        if list(restored_workbook.active.values) != [
            ("item", "value"), ("a", 3), ("b", 5)
        ]:
            raise RuntimeError("Retained XLSX rows do not match the CSV.")
    finally:
        restored_workbook.close()

    with Image.new("RGB", (32, 32), (20, 40, 60)) as source:
        with source.resize((8, 8)) as resized:
            resized.save(image_path)
    with Image.open(image_path) as restored_image:
        if (
            restored_image.mode != "RGB"
            or restored_image.size != (8, 8)
            or any(
                restored_image.getpixel((x, y)) != (20, 40, 60)
                for y in range(8)
                for x in range(8)
            )
        ):
            raise RuntimeError("Retained PNG does not match the expected image.")

    report = {
        "input": csv_path.as_posix(),
        "rows": records,
        "rowCount": len(table),
        "sum": total,
        "dot": dot,
        "xlsx": xlsx_path.as_posix(),
        "image": {
            "file": image_path.as_posix(),
            "mode": "RGB",
            "size": [8, 8],
            "rgb": [20, 40, 60],
        },
    }
    report_path.write_text(
        json.dumps(report, sort_keys=True, separators=(",", ":")) + "\n",
        encoding="utf-8",
    )
    result = {
        "stage": "member-data-acceptance",
        "ok": True,
        "rows": len(table),
        "sum": total,
        "dot": dot,
        "files": [
            xlsx_path.as_posix(),
            image_path.as_posix(),
            report_path.as_posix(),
        ],
    }
    print(json.dumps(result, sort_keys=True, separators=(",", ":")))


if __name__ == "__main__":
    main()
