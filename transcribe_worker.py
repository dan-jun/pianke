import json
import os
import sys
from pathlib import Path


SIZES = ('large-v3', 'medium', 'small', 'base', 'tiny')


def model_roots():
    home = Path.home()
    roots = [home / '.cache' / 'huggingface' / 'hub', home / '.dsh' / 'bili-duty' / '.hf-cache' / 'hub']
    # 允许把模型放 D 盘（不动 C 盘）
    extra = os.environ.get('PIANKE_WHISPER_ROOT')
    if extra:
        roots.insert(0, Path(extra).expanduser())
    local = home / 'pianke-models' / 'hub'
    roots.append(local)
    return roots


def model_path_for(root, name):
    base = root / ('models--Systran--faster-whisper-' + name)
    # 既支持 HF 的 snapshots 布局，也支持 snapshot_download(local_dir=...) 的扁平布局
    if (base / 'model.bin').is_file():
        return base
    snapshots = base / 'snapshots'
    if snapshots.is_dir():
        for path in sorted(snapshots.iterdir(), reverse=True):
            if (path / 'model.bin').is_file():
                return path
    return None


def find_model():
    configured = os.environ.get('PIANKE_WHISPER_MODEL')
    if configured:
        path = Path(configured).expanduser()
        if not (path / 'model.bin').is_file():
            raise RuntimeError('PIANKE_WHISPER_MODEL 必须指向包含 model.bin 的本地 faster-whisper 模型目录。')
        return str(path)
    wanted = (os.environ.get('PIANKE_WHISPER_SIZE') or '').strip()
    roots = model_roots()
    if wanted:
        if wanted not in SIZES:
            raise RuntimeError('未知的模型规格：' + wanted)
        for root in roots:
            found = model_path_for(root, wanted)
            if found:
                return str(found)
        raise RuntimeError('没有找到 ' + wanted + ' 模型。请先把模型放到本机（或改用标准模式）。')
    for root in roots:
        for name in ('small', 'base', 'tiny', 'medium', 'large-v3'):
            found = model_path_for(root, name)
            if found:
                return str(found)
    raise RuntimeError('未找到本地 faster-whisper 模型。请设置 PIANKE_WHISPER_MODEL 指向已有模型目录；程序不会自动下载模型。')


def to_simplified(text):
    """把繁体转简体：base/tiny 模型对中文常吐繁体。没装 zhconv 就原样返回。"""
    try:
        import zhconv
    except ImportError:
        return text
    try:
        return zhconv.convert(text, 'zh-hans')
    except Exception:
        return text


HALLUCINATION_PATTERNS = [
    'subscribe', 'thanks for watching', 'thank you for watching', 'like and subscribe',
    '字幕由', '字幕提供', '请不吝点赞', '明镜与点点', 'amara.org',
]


def looks_like_hallucination(text):
    """静音或纯音乐时 whisper 会吐数字、单个词或 Subscribe 这类样板句。"""
    value = text.strip()
    if not value:
        return True
    has_cjk = any('\u4e00' <= ch <= '\u9fff' for ch in value)
    if not has_cjk and not any(ch.isalpha() for ch in value):
        return True
    if not has_cjk and len(value.split()) <= 2 and len(value) <= 12:
        return True
    lowered = value.lower()
    for pattern in HALLUCINATION_PATTERNS:
        if pattern in lowered:
            return True
    return False


def main():
    model_path = find_model()
    try:
        from faster_whisper import WhisperModel
    except ImportError as exc:
        raise RuntimeError('当前 Python 未安装 faster-whisper。请设置 PIANKE_PYTHON 指向已安装该依赖的 Python。') from exc
    model = WhisperModel(model_path, device='cpu', compute_type='int8', local_files_only=True)
    # 默认不开 VAD（会让转写慢一倍），幻觉由下面的结果过滤兜住；PIANKE_WHISPER_VAD=1 可强制打开。
    use_vad = (os.environ.get('PIANKE_WHISPER_VAD') or '0').strip() == '1'
    segments, info = model.transcribe(
        sys.argv[1],
        beam_size=5,
        vad_filter=use_vad,
        vad_parameters={'min_silence_duration_ms': 500} if use_vad else None
    )
    total = float(getattr(info, 'duration', 0) or 0)
    result = []
    chinese = str(getattr(info, 'language', '') or '').lower().startswith('zh')
    last_report = -1.0
    for segment in segments:
        if not segment.text.strip() or segment.end <= segment.start:
            continue
        text = segment.text.strip()
        if chinese:
            text = to_simplified(text)
        result.append({'start': segment.start, 'end': segment.end, 'text': text})
        # 每前进 5%（或每 20 段）报一次，别把 stderr 刷爆。
        if total > 0 and (segment.end / total >= last_report + 0.05 or len(result) % 20 == 0):
            last_report = segment.end / total
            print('PROGRESS ' + json.dumps({'done': round(segment.end, 1), 'total': round(total, 1), 'cues': len(result)}), file=sys.stderr, flush=True)
    if not result:
        raise RuntimeError('没有识别到语音：这段音频里可能只有音乐或环境声。')
    # 先按幻觉特征过滤一遍（默认不开 VAD，开了会慢一倍）
    raw_count = len(result)
    result = [item for item in result if not looks_like_hallucination(item['text'])]
    if not result:
        raise RuntimeError('没有识别到清晰的语音：这段音频里可能只有音乐、环境声或静音（原本识别出 ' + str(raw_count) + ' 段可疑内容）。')
    total_chars = sum(len(item['text']) for item in result)
    if total_chars < 8:
        raise RuntimeError('没有识别到清晰的语音（只识别到 ' + str(total_chars) + ' 个字），可能是一段纯音乐或噪音。')
    print(json.dumps(result, ensure_ascii=False))


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)
