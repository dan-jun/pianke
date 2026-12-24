"""Connect JavaScript checks to the workspace's deterministic gate runner."""

import os
import subprocess
import sys
from pathlib import Path

root = Path(__file__).resolve().parents[1]

# 桌面回归测试会连续开好几个实例。每个实例都去起局域网服务，既拖慢启动、
# 又可能撞上 Windows 防火墙的重复确认，表现出来就是随机超时（曾经在
# 「工作区导出菜单」「字幕工作室」两处随机挂过）。手机端的功能由最后那条
# tests/web-electron.cjs 单独覆盖，它会自己把这个开关删掉再测。
os.environ["PIANKE_NO_WEB"] = "1"
for entry in ("main.cjs", "preload.cjs", "capture-preload.cjs", "content.cjs", "web-search.cjs", "router.js", "renderer.js", "online.cjs", "learning.cjs", "deep-note.cjs", "article.cjs", "collection.cjs", "collections.cjs", "translation.cjs", "vision.cjs", "video-vision.cjs", "podcast.cjs", "recorder.cjs", "transcribe.cjs", "visual.cjs", "clips.cjs", "production.cjs", "media-tools.cjs", "burn.cjs", "watch.cjs", "ocr.cjs", "slides.cjs", "feed.cjs", "imagegen.cjs", "presets.cjs", "quality.cjs", "pptx.cjs", "graphics.cjs", "anim.cjs", "search.cjs", "merge.cjs", "webtext.cjs", "photostory.cjs", "studio.cjs", "proofread.cjs", "compose.cjs", "note-render.js", "speakers.cjs", "agent.cjs", "baidu.cjs", "web.cjs", "web-policy.cjs", "bridge.js"):
    subprocess.run(["node", "--check", entry], cwd=root, check=True)
subprocess.run(["node", "--test", "tests/content.test.cjs", "tests/web-search.test.cjs", "tests/router.test.cjs", "tests/online.test.cjs", "tests/learning.test.cjs", "tests/deep-note.test.cjs", "tests/article.test.cjs", "tests/collection.test.cjs", "tests/collections.test.cjs", "tests/translation.test.cjs", "tests/vision.test.cjs", "tests/video-vision.test.cjs", "tests/podcast.test.cjs", "tests/recorder.test.cjs", "tests/transcribe.test.cjs", "tests/visual.test.cjs", "tests/clips.test.cjs", "tests/production.test.cjs", "tests/burn.test.cjs", "tests/watch.test.cjs", "tests/ocr.test.cjs", "tests/slides.test.cjs", "tests/feed.test.cjs", "tests/imagegen.test.cjs", "tests/quality.test.cjs", "tests/pptx.test.cjs", "tests/graphics.test.cjs", "tests/anim.test.cjs", "tests/search.test.cjs", "tests/merge.test.cjs", "tests/webtext.test.cjs", "tests/photostory.test.cjs", "tests/presets.test.cjs", "tests/studio.test.cjs", "tests/proofread.test.cjs", "tests/compose.test.cjs", "tests/media-tools.test.cjs", "tests/transcribe-progress.test.cjs", "tests/dom-ids.test.cjs", "tests/wiring.test.cjs", "tests/generate-long.test.cjs", "tests/note-render.test.cjs", "tests/speakers.test.cjs", "tests/agent.test.cjs", "tests/baidu.test.cjs", "tests/web.test.cjs", "tests/web-policy.test.cjs"], cwd=root, check=True)
subprocess.run([sys.executable, "tests/whisper_filter_check.py"], cwd=root, check=True)
subprocess.run(["node", "tests/desktop.cjs"], cwd=root, check=True)
subprocess.run(["node", "tests/recording.cjs"], cwd=root, check=True)
# 手机访问单独一条：desktop.cjs 里带 PIANKE_NO_WEB=1 关掉了局域网服务，
# 免得连开几个实例抢端口、拖慢启动导致随机超时。
subprocess.run(["node", "tests/web-electron.cjs"], cwd=root, check=True)
