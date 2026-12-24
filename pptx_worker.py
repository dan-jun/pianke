"""Build a PPTX from a JSON spec: one slide per page with a title, screenshot
and the subtitle notes of that time span."""
import json
import sys
from pathlib import Path

from PIL import Image
from pptx import Presentation
from pptx.util import Inches, Pt

SLIDE_W = 13.333
SLIDE_H = 7.5
MARGIN = 0.4


def main() -> None:
    spec_path = Path(sys.argv[1])
    out_path = Path(sys.argv[2])
    spec = json.loads(spec_path.read_text(encoding="utf-8"))
    slides = spec.get("slides") or []
    if not isinstance(slides, list) or not slides:
        raise ValueError("没有可写入的页面")
    deck = Presentation()
    deck.slide_width = Inches(SLIDE_W)
    deck.slide_height = Inches(SLIDE_H)
    blank = deck.slide_layouts[6]
    for index, slide in enumerate(slides, 1):
        page = deck.slides.add_slide(blank)
        title_box = page.shapes.add_textbox(Inches(MARGIN), Inches(0.25), Inches(SLIDE_W - 2 * MARGIN), Inches(0.8))
        frame = title_box.text_frame
        frame.word_wrap = True
        frame.text = f"{index}. {str(slide.get('title') or '')[:180]}"
        frame.paragraphs[0].font.size = Pt(24)
        image = Path(str(slide.get("image") or ""))
        if image.is_file():
            with Image.open(image) as handle:
                width, height = handle.size
            max_w = SLIDE_W - 2 * MARGIN
            max_h = SLIDE_H - 2.05
            scale = min(max_w / width, max_h / height)
            drawn_w, drawn_h = width * scale, height * scale
            page.shapes.add_picture(str(image), Inches((SLIDE_W - drawn_w) / 2), Inches(1.15),
                                    Inches(drawn_w), Inches(drawn_h))
        notes = str(slide.get("notes") or "").strip()
        if notes:
            page.notes_slide.notes_text_frame.text = notes[:4000]
    deck.save(out_path)
    print(json.dumps({"ok": True, "slides": len(slides)}, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:  # keep the error short for the caller
        print(json.dumps({"ok": False, "error": f"{type(exc).__name__}: {exc}"}, ensure_ascii=False))
        sys.exit(1)
