import json
import re
import sys


def emit(payload, code=0):
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass
    print(json.dumps(payload, ensure_ascii=False))
    sys.exit(code)


def clean_page_text(raw):
    text = str(raw or '').replace('\r\n', '\n').replace('\r', '\n')
    lines = [re.sub(r'[ \t]+', ' ', line).strip() for line in text.split('\n')]
    cleaned = '\n'.join(lines)
    cleaned = re.sub(r'\n{3,}', '\n\n', cleaned).strip()
    return cleaned


def main():
    if len(sys.argv) < 2 or not sys.argv[1].strip():
        emit({'ok': False, 'error': '缺少 PDF 文件路径。'}, 1)

    pdf_path = sys.argv[1]
    max_pages = 500
    if len(sys.argv) >= 3:
        try:
            max_pages = max(1, min(2000, int(sys.argv[2])))
        except Exception:
            max_pages = 500

    try:
        try:
            import pymupdf as fitz
        except ImportError:
            import fitz
    except Exception:
        emit({'ok': False, 'error': '当前 Python 环境未安装 PyMuPDF (fitz)。'}, 1)

    try:
        doc = fitz.open(pdf_path)
    except Exception as exc:
        emit({'ok': False, 'error': f'无法打开 PDF 文件：{exc}'}, 1)

    try:
        if getattr(doc, 'needs_pass', False):
            emit({'ok': False, 'error': '该 PDF 受密码保护，无法直接提取文字。'}, 1)

        total_pages = len(doc)
        if total_pages <= 0:
            emit({'ok': False, 'error': 'PDF 文件没有页面。'}, 1)

        meta = doc.metadata or {}
        title = str(meta.get('title') or '').strip()
        pages = []
        total_chars = 0
        limit = min(total_pages, max_pages)
        for index in range(limit):
            page = doc[index]
            text = clean_page_text(page.get_text('text'))
            if text:
                total_chars += len(text)
                pages.append({'page': index + 1, 'text': text})

        if total_chars == 0 or not pages:
            emit({'ok': False, 'error': 'PDF 中没有可提取的文字（可能是纯扫描图片型 PDF）。'}, 1)

        emit({
            'ok': True,
            'title': title,
            'pageCount': total_pages,
            'extractedPages': len(pages),
            'truncated': total_pages > limit,
            'pages': pages
        }, 0)
    finally:
        try:
            doc.close()
        except Exception:
            pass


if __name__ == '__main__':
    main()
