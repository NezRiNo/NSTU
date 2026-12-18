import hmac
import json
import os
import tempfile
from functools import lru_cache
from typing import Any

import numpy as np
from fastapi import FastAPI, File, Header, HTTPException, UploadFile
from PIL import Image, ImageOps, UnidentifiedImageError
from paddleocr import FormulaRecognitionPipeline, PaddleOCR

app = FastAPI(title="NSTU+ Free Lecture OCR", version="1.0.0")
MAX_BYTES = 18 * 1024 * 1024
ALLOWED_TYPES = {"image/jpeg", "image/png", "image/webp"}


@lru_cache(maxsize=1)
def engines():
    # PP-OCRv5 includes Russian; the formula pipeline returns LaTeX.
    text_engine = PaddleOCR(
        ocr_version="PP-OCRv5",
        lang="ru",
        device="cpu",
        use_doc_orientation_classify=True,
        use_doc_unwarping=True,
        use_textline_orientation=True,
    )
    formula_engine = FormulaRecognitionPipeline(
        device="cpu",
        use_doc_orientation_classify=True,
        use_doc_unwarping=True,
    )
    return text_engine, formula_engine


def result_dict(item: Any) -> dict:
    value = getattr(item, "json", None)
    if callable(value):
        value = value()
    if isinstance(value, str):
        value = json.loads(value)
    if not isinstance(value, dict):
        value = {}
    nested = value.get("res")
    return nested if isinstance(nested, dict) else value


def points_box(points: Any):
    try:
        arr = np.asarray(points, dtype=float).reshape(-1, 2)
        if arr.size == 0:
            return None
        return [float(arr[:, 0].min()), float(arr[:, 1].min()),
                float(arr[:, 0].max()), float(arr[:, 1].max())]
    except Exception:
        return None


def overlap_ratio(a, b):
    if not a or not b:
        return 0.0
    x1, y1 = max(a[0], b[0]), max(a[1], b[1])
    x2, y2 = min(a[2], b[2]), min(a[3], b[3])
    intersection = max(0.0, x2 - x1) * max(0.0, y2 - y1)
    area_a = max(1.0, (a[2] - a[0]) * (a[3] - a[1]))
    area_b = max(1.0, (b[2] - b[0]) * (b[3] - b[1]))
    return intersection / min(area_a, area_b)


def first_polygon(value: Any):
    if value is None:
        return None
    if isinstance(value, (tuple, list)) and len(value):
        candidate = value[0]
        try:
            if np.asarray(candidate).ndim >= 2:
                return candidate
        except Exception:
            pass
    return value


def parse_output(image_path: str):
    text_engine, formula_engine = engines()
    text_results = text_engine.predict(image_path)
    formula_results = formula_engine.predict(image_path)

    text_data = result_dict(text_results[0]) if text_results else {}
    formula_data = result_dict(formula_results[0]) if formula_results else {}

    formula_entries = formula_data.get("formula_res_list") or []
    formulas = []
    formula_boxes = []
    for entry in formula_entries:
        if not isinstance(entry, dict):
            continue
        latex = str(entry.get("rec_formula") or "").strip()
        if not latex:
            continue
        poly = first_polygon(entry.get("dt_polys"))
        box = points_box(poly)
        formulas.append({"latex": latex, "box": box})
        if box:
            formula_boxes.append(box)

    texts = text_data.get("rec_texts") or []
    polygons = text_data.get("rec_polys") or text_data.get("dt_polys") or []
    scores = text_data.get("rec_scores") or []
    blocks = []
    for index, value in enumerate(texts):
        value = str(value or "").strip()
        if not value:
            continue
        poly = polygons[index] if index < len(polygons) else None
        box = points_box(poly)
        if box and any(overlap_ratio(box, formula_box) > 0.25 for formula_box in formula_boxes):
            continue
        top = box[1] if box else float(index * 100)
        left = box[0] if box else 0.0
        blocks.append({"top": top, "left": left, "kind": "text", "value": value})

    for index, item in enumerate(formulas):
        box = item["box"]
        blocks.append({
            "top": box[1] if box else float(10**9 + index),
            "left": box[0] if box else 0.0,
            "kind": "formula",
            "value": item["latex"],
        })

    blocks.sort(key=lambda block: (block["top"], block["left"]))
    latex_blocks = []
    text_lines = []
    for block in blocks:
        if block["kind"] == "formula":
            latex_blocks.append(block["value"])
            text_lines.append("[Формула " + str(len(latex_blocks)) + "]")
        else:
            text_lines.append(block["value"])

    confidence_values = []
    for score in scores:
        try:
            confidence_values.append(float(score))
        except (TypeError, ValueError):
            pass
    confidence = sum(confidence_values) / len(confidence_values) if confidence_values else None

    return {
        "text": "\n".join(text_lines).strip(),
        "latex_blocks": latex_blocks,
        "confidence": round(confidence, 4) if confidence is not None else None,
        "engine": "PaddleOCR-PP-OCRv5+PP-FormulaNet",
    }


@app.get("/health")
def health():
    return {"ok": True, "service": "nstu-plus-ocr"}


@app.post("/ocr")
def recognize(
    file: UploadFile = File(...),
    authorization: str | None = Header(default=None),
):
    expected = os.getenv("OCR_SERVICE_TOKEN", "")
    supplied = authorization or ""
    if not expected or not supplied.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Unauthorized")
    if not hmac.compare_digest(supplied[7:].strip(), expected):
        raise HTTPException(status_code=401, detail="Unauthorized")
    if file.content_type not in ALLOWED_TYPES:
        raise HTTPException(status_code=415, detail="Only JPEG, PNG and WebP images are accepted")

    raw = file.file.read(MAX_BYTES + 1)
    if len(raw) > MAX_BYTES:
        raise HTTPException(status_code=413, detail="Image is larger than 18 MB")

    try:
        from io import BytesIO
        image = ImageOps.exif_transpose(Image.open(BytesIO(raw))).convert("RGB")
    except (UnidentifiedImageError, OSError):
        raise HTTPException(status_code=400, detail="Invalid image")

    if image.width < 80 or image.height < 80:
        raise HTTPException(status_code=400, detail="Image resolution is too small")
    if image.width > 6000 or image.height > 6000:
        image.thumbnail((6000, 6000))

    temp_path = None
    try:
        with tempfile.NamedTemporaryFile(suffix=".jpg", delete=False) as temp:
            temp_path = temp.name
        image.save(temp_path, format="JPEG", quality=94, optimize=True)
        result = parse_output(temp_path)
        return {"ok": True, **result}
    except HTTPException:
        raise
    except Exception:
        # Keep model and image details out of the public response.
        raise HTTPException(status_code=500, detail="OCR processing failed")
    finally:
        if temp_path and os.path.exists(temp_path):
            os.remove(temp_path)
