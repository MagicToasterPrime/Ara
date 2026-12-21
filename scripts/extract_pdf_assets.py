#!/usr/bin/env python3
"""
Local PDF image + vector-schema + exact Set-of-Mark text-box extractor.
Uses PyMuPDF (fitz), Pillow, and optional RapidOCR (rapidocr_onnxruntime).
Outputs strictly one JSON object to stdout.
"""
import argparse
import hashlib
import io
import json
import math
import os
import sys
from collections import Counter

import fitz  # PyMuPDF
from PIL import Image, ImageStat

try:
    from rapidocr_onnxruntime import RapidOCR  # type: ignore
except Exception:
    RapidOCR = None


def compute_dhash64(img: Image.Image) -> str:
    gray = img.convert("L").resize((9, 8), Image.Resampling.BILINEAR)
    pixels = list(gray.getdata())
    bits = 0
    bit_idx = 0
    for y in range(8):
        row_off = y * 9
        for x in range(8):
            if pixels[row_off + x] > pixels[row_off + x + 1]:
                bits |= 1 << bit_idx
            bit_idx += 1
    return f"{bits:016x}"


def hamming_hex(a: str, b: str) -> int:
    try:
        return (int(a, 16) ^ int(b, 16)).bit_count()
    except Exception:
        return 64


def is_informative_image(img: Image.Image) -> bool:
    w, h = img.size
    if w < 150 or h < 150:
        return False
    ratio = w / max(1, h)
    if ratio > 4.2 or ratio < 1.0 / 4.2:
        return False
    rgb = img.convert("RGB")
    stat = ImageStat.Stat(rgb)
    # Reject flat/blank pages or solid colored banners
    if max(stat.stddev) < 5.5:
        return False
    # Check % of near-white pixels via quick thumbnail
    thumb = rgb.resize((48, 48), Image.Resampling.BILINEAR)
    pixels = list(thumb.getdata())
    non_white = sum(1 for (r, g, b) in pixels if r < 240 or g < 240 or b < 240)
    if non_white / len(pixels) < 0.015:
        return False
    return True


def box_iou(a, b) -> float:
    x0 = max(a["xPercent"], b["xPercent"])
    y0 = max(a["yPercent"], b["yPercent"])
    x1 = min(a["xPercent"] + a["wPercent"], b["xPercent"] + b["wPercent"])
    y1 = min(a["yPercent"] + a["hPercent"], b["yPercent"] + b["hPercent"])
    inter = max(0.0, x1 - x0) * max(0.0, y1 - y0)
    if inter <= 0:
        return 0.0
    area_a = max(0.001, a["wPercent"] * a["hPercent"])
    area_b = max(0.001, b["wPercent"] * b["hPercent"])
    return inter / min(area_a, area_b)


def merge_and_filter_boxes(boxes):
    # Filter noise and deduplicate overlapping PDF vector + RapidOCR boxes
    cleaned = []
    for b in boxes:
        txt = " ".join(str(b.get("text", "")).split()).strip()
        if len(txt) < 2 or len(txt) > 85:
            continue
        if b["wPercent"] > 55 or b["hPercent"] > 18:
            continue
        cleaned.append(
            {
                "text": txt,
                "xPercent": round(max(0.0, min(99.5, float(b["xPercent"]))), 2),
                "yPercent": round(max(0.0, min(99.5, float(b["yPercent"]))), 2),
                "wPercent": round(max(0.5, min(99.0, float(b["wPercent"]))), 2),
                "hPercent": round(max(0.5, min(99.0, float(b["hPercent"]))), 2),
                "source": b.get("source", "ocr"),
            }
        )

    # Prefer PDF vector boxes over OCR when overlapping strongly
    cleaned.sort(key=lambda item: (0 if item["source"] == "pdf_vector" else 1, item["yPercent"], item["xPercent"]))
    deduped = []
    for b in cleaned:
        if any(box_iou(b, ex) >= 0.45 for ex in deduped):
            continue
        deduped.append(b)
    return [
        {k: v for k, v in item.items() if k != "source"}
        for item in deduped[:48]
    ]


def extract_page_vector_boxes_in_rect(page: fitz.Page, clip_rect: fitz.Rect):
    boxes = []
    cw = max(1.0, clip_rect.width)
    ch = max(1.0, clip_rect.height)
    words = page.get_text("words") or []
    for w in words:
        wx0, wy0, wx1, wy1, word_text = w[0], w[1], w[2], w[3], str(w[4] or "").strip()
        if not word_text:
            continue
        if wx1 < clip_rect.x0 or wx0 > clip_rect.x1 or wy1 < clip_rect.y0 or wy0 > clip_rect.y1:
            continue
        rx0 = max(0.0, ((wx0 - clip_rect.x0) / cw) * 100.0)
        ry0 = max(0.0, ((wy0 - clip_rect.y0) / ch) * 100.0)
        rx1 = min(100.0, ((wx1 - clip_rect.x0) / cw) * 100.0)
        ry1 = min(100.0, ((wy1 - clip_rect.y0) / ch) * 100.0)
        if rx1 > rx0 and ry1 > ry0:
            boxes.append(
                {
                    "text": word_text,
                    "xPercent": rx0,
                    "yPercent": ry0,
                    "wPercent": rx1 - rx0,
                    "hPercent": ry1 - ry0,
                    "source": "pdf_vector",
                }
            )

    # Group horizontally adjacent PDF words on the same baseline line into short phrases
    boxes.sort(key=lambda b: (round(b["yPercent"] / 1.5), b["xPercent"]))
    merged_lines = []
    for b in boxes:
        if not merged_lines:
            merged_lines.append(dict(b))
            continue
        prev = merged_lines[-1]
        same_line = abs((prev["yPercent"] + prev["hPercent"] / 2) - (b["yPercent"] + b["hPercent"] / 2)) <= max(prev["hPercent"], b["hPercent"]) * 0.75
        gap = b["xPercent"] - (prev["xPercent"] + prev["wPercent"])
        if same_line and -0.8 <= gap <= 2.4 and (prev["wPercent"] + gap + b["wPercent"]) <= 42:
            nx1 = max(prev["xPercent"] + prev["wPercent"], b["xPercent"] + b["wPercent"])
            ny0 = min(prev["yPercent"], b["yPercent"])
            ny1 = max(prev["yPercent"] + prev["hPercent"], b["yPercent"] + b["hPercent"])
            prev["text"] = f"{prev['text']} {b['text']}"
            prev["yPercent"] = ny0
            prev["wPercent"] = nx1 - prev["xPercent"]
            prev["hPercent"] = ny1 - ny0
        else:
            merged_lines.append(dict(b))
    return merged_lines


def run_rapid_ocr_boxes(ocr_engine, img: Image.Image):
    if ocr_engine is None:
        return []
    buf = io.BytesIO()
    img.convert("RGB").save(buf, format="PNG")
    try:
        result, _ = ocr_engine(buf.getvalue())
    except Exception:
        return []
    if not result:
        return []
    w, h = img.size
    boxes = []
    for item in result:
        poly, text, conf = item[0], item[1], item[2]
        if float(conf) < 0.45:
            continue
        xs = [pt[0] for pt in poly]
        ys = [pt[1] for pt in poly]
        x0, x1 = max(0.0, min(xs)), min(float(w), max(xs))
        y0, y1 = max(0.0, min(ys)), min(float(h), max(ys))
        if x1 > x0 and y1 > y0:
            boxes.append(
                {
                    "text": str(text),
                    "xPercent": (x0 / w) * 100.0,
                    "yPercent": (y0 / h) * 100.0,
                    "wPercent": ((x1 - x0) / w) * 100.0,
                    "hPercent": ((y1 - y0) / h) * 100.0,
                    "source": "ocr",
                }
            )
    return boxes


def find_vector_drawing_cluster(page: fitz.Page):
    drawings = page.get_drawings() or []
    if len(drawings) < 12:
        return None
    pr = page.rect
    rects = []
    for d in drawings:
        r = d.get("rect")
        if r is None:
            continue
        # Ignore full-page borders or giant slide background fills
        if r.width > pr.width * 0.92 and r.height > pr.height * 0.92:
            continue
        if r.width < 2 and r.height < 2:
            continue
        rects.append(r)
    if len(rects) < 10:
        return None
    ux0 = max(pr.x0, min(r.x0 for r in rects) - 24)
    uy0 = max(pr.y0, min(r.y0 for r in rects) - 24)
    ux1 = min(pr.x1, max(r.x1 for r in rects) + 24)
    uy1 = min(pr.y1, max(r.y1 for r in rects) + 24)
    clip = fitz.Rect(ux0, uy0, ux1, uy1)
    if clip.width < 120 or clip.height < 120:
        return None
    return clip


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--pdf", required=True)
    parser.add_argument("--out-dir", required=True)
    parser.add_argument("--doc-id", required=True)
    parser.add_argument("--max-assets", type=int, default=40)
    args = parser.parse_args()

    os.makedirs(args.out_dir, exist_ok=True)
    ocr_engine = RapidOCR() if RapidOCR is not None else None

    doc = fitz.open(args.pdf)
    total_pages = len(doc)
    pages_text = []
    raw_candidates = []

    for page_idx in range(total_pages):
        page = doc[page_idx]
        page_num = page_idx + 1
        text = page.get_text("text") or ""
        pages_text.append({"pageNumber": page_num, "text": text.strip()})

        page_rect = page.rect
        page_area = max(1.0, page_rect.width * page_rect.height)
        seen_xrefs_page = set()
        img_infos = page.get_image_info(xrefs=True) or []
        rendered_page_fallback = False

        for info in img_infos:
            xref = info.get("xref", 0)
            bbox = fitz.Rect(info.get("bbox", (0, 0, 0, 0)))
            if xref <= 0 or xref in seen_xrefs_page:
                continue
            seen_xrefs_page.add(xref)
            if bbox.width < 80 or bbox.height < 80:
                continue

            # Expand slightly to include superimposed vector captions around diagrams if small slide layout
            try:
                extracted = doc.extract_image(xref)
                pil_img = Image.open(io.BytesIO(extracted["image"]))
            except Exception:
                continue

            if not is_informative_image(pil_img):
                continue

            md5 = hashlib.md5(pil_img.convert("RGB").tobytes()).hexdigest()
            dhash = compute_dhash64(pil_img)

            # Expand clip by 8% to catch vector callout labels just around the raster image
            pad_x = bbox.width * 0.08
            pad_y = bbox.height * 0.08
            clip = fitz.Rect(
                max(page_rect.x0, bbox.x0 - pad_x),
                max(page_rect.y0, bbox.y0 - pad_y),
                min(page_rect.x1, bbox.x1 + pad_x),
                min(page_rect.y1, bbox.y1 + pad_y),
            )
            vec_boxes = extract_page_vector_boxes_in_rect(page, clip)

            # If there are vector labels rendered on top of the image by PDF, render that clipped region cleanly
            if len(vec_boxes) >= 2 and (bbox.width * bbox.height) / page_area >= 0.12:
                zoom = min(2.2, 1280.0 / max(1.0, clip.width))
                pix = page.get_pixmap(matrix=fitz.Matrix(zoom, zoom), clip=clip, alpha=False)
                pil_final = Image.open(io.BytesIO(pix.tobytes("png")))
            else:
                pil_final = pil_img
                vec_boxes = extract_page_vector_boxes_in_rect(page, bbox)

            if pil_final.width > 1280:
                new_h = int(round(pil_final.height * (1280.0 / pil_final.width)))
                pil_final = pil_final.resize((1280, max(1, new_h)), Image.Resampling.LANCZOS)

            if not is_informative_image(pil_final):
                continue

            raw_candidates.append(
                {
                    "pageNumber": page_num,
                    "pil": pil_final,
                    "md5": md5,
                    "dHash64": dhash,
                    "vecBoxes": vec_boxes,
                }
            )
            rendered_page_fallback = True

        # Vector-only schema page (e.g. anatomical flowchart / vector diagram)
        if not rendered_page_fallback:
            clip = find_vector_drawing_cluster(page)
            if clip is not None:
                zoom = min(2.2, 1280.0 / max(1.0, clip.width))
                pix = page.get_pixmap(matrix=fitz.Matrix(zoom, zoom), clip=clip, alpha=False)
                pil_vec = Image.open(io.BytesIO(pix.tobytes("png")))
                if is_informative_image(pil_vec):
                    md5 = hashlib.md5(pil_vec.convert("RGB").tobytes()).hexdigest()
                    dhash = compute_dhash64(pil_vec)
                    vec_boxes = extract_page_vector_boxes_in_rect(page, clip)
                    raw_candidates.append(
                        {
                            "pageNumber": page_num,
                            "pil": pil_vec,
                            "md5": md5,
                            "dHash64": dhash,
                            "vecBoxes": vec_boxes,
                        }
                    )

    # Filter images repeated on > 3 pages (logos/watermarks/headers via MD5 + perceptual dHash64)
    pages_by_md5 = {}
    dhash_pages = []
    for c in raw_candidates:
        pages_by_md5.setdefault(c["md5"], set()).add(c["pageNumber"])
        dhash_pages.append((c["dHash64"], c["pageNumber"]))

    def is_repeated_template(cand) -> bool:
        if total_pages <= 3:
            return False
        if len(pages_by_md5.get(cand["md5"], set())) > 3:
            return True
        similar_pages = {p for (dh, p) in dhash_pages if hamming_hex(cand["dHash64"], dh) <= 4}
        return len(similar_pages) > 3

    filtered = [c for c in raw_candidates if not is_repeated_template(c)]

    # Deduplicate same-page identical hashes and cap at max_assets
    seen_page_md5 = set()
    assets_out = []
    for idx, c in enumerate(filtered):
        if len(assets_out) >= args.max_assets:
            break
        key = (c["pageNumber"], c["md5"])
        if key in seen_page_md5:
            continue
        seen_page_md5.add(key)

        pil_img = c["pil"].convert("RGB")
        file_name = f"luna-p{c['pageNumber']:03d}-{len(assets_out)+1:02d}.webp"
        out_path = os.path.join(args.out_dir, file_name)
        pil_img.save(out_path, format="WEBP", quality=80, method=4)
        byte_size = os.path.getsize(out_path)

        ocr_boxes = run_rapid_ocr_boxes(ocr_engine, pil_img)
        merged_boxes = merge_and_filter_boxes([*c["vecBoxes"], *ocr_boxes])

        assets_out.append(
            {
                "pageNumber": c["pageNumber"],
                "fileName": file_name,
                "width": pil_img.width,
                "height": pil_img.height,
                "byteSize": byte_size,
                "md5Hash": c["md5"],
                "dHash64": c["dHash64"],
                "rawTextBoxes": merged_boxes,
            }
        )

    print(
        json.dumps(
            {
                "ok": True,
                "totalPages": total_pages,
                "pagesText": pages_text,
                "assets": assets_out,
                "rapidOcrEnabled": ocr_engine is not None,
            },
            ensure_ascii=False,
        )
    )


if __name__ == "__main__":
    main()
