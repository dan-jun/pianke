"""转写结果过滤的自检：纯数字/样板句要被判成幻觉，正常中英文不能被误杀。

由 tests/verify.py 调用（不依赖 faster-whisper，模块导入是安全的）。
"""

import importlib.util
import pathlib

root = pathlib.Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location('worker', root / 'transcribe_worker.py')
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)

hallucinations = ['3', '4', '-', 'Subscribe to the channel!', 'Thanks for watching!', '请不吝点赞 订阅 转发', '']
normal = [
    '大家好 今天我们来聊一聊冒泡排序',
    'When faced with a big challenge, be more confident.',
    '第一点，盆栽需要明亮但避免暴晒的环境。',
    'Yes, exactly.',
]

for text in hallucinations:
    assert worker.looks_like_hallucination(text), f'应该判成幻觉：{text!r}'

for text in normal:
    assert not worker.looks_like_hallucination(text), f'不该误杀：{text!r}'

print('whisper filter ok')
