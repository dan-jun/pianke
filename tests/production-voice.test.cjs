const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const repository = path.resolve(__dirname, '..');
const setup = String.raw`
import json
import os
from pathlib import Path
import sys
from types import ModuleType, SimpleNamespace
from unittest.mock import patch

repo, data = map(Path, sys.argv[1:])
forge = repo / "vendor" / "video-knowledge-studio"
sys.path[:0] = [str(repo), str(forge), str(forge / "production" / "tools")]
`;

function pythonUnit(t, source) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pianke-voice-unit-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => /^(path|systemroot|windir)$/i.test(key)));
  Object.assign(env, { TEMP: temp, TMP: temp, TMPDIR: temp, PIANKE_NO_WEB: '1' });
  const result = spawnSync('python', ['-I', '-S', '-B', '-X', 'utf8', '-c', setup + source, repository, temp], {
    cwd: temp, env, windowsHide: true, encoding: 'utf8', timeout: 10_000
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

test('runtime migration keeps legacy and custom data separate', t => {
  pythonUnit(t, String.raw`
from production_worker import prepare_runtime

production = data / "production"
legacy = production / "runtime" / "production" / "tools"
legacy.mkdir(parents=True)
(legacy / "saved.py").write_text("legacy", encoding="utf-8")
custom = data / "custom-forge"
for name in ("tools", "specs"):
    (custom / "production" / name).mkdir(parents=True)
(custom / "production" / "tools" / "saved.py").write_text("custom", encoding="utf-8")

bundled = prepare_runtime(production, forge)
runtime = prepare_runtime(production, custom)
assert bundled != runtime
assert (bundled / "production" / "tools" / "windows_voice.py").is_file()
assert (legacy / "saved.py").read_text(encoding="utf-8") == "legacy"
local = runtime / "production" / "tools" / "saved.py"
assert local.read_text(encoding="utf-8") == "custom"
local.write_text("local edit", encoding="utf-8")
assert prepare_runtime(production, custom) == runtime
assert local.read_text(encoding="utf-8") == "local edit"
assert (custom / "production" / "tools" / "saved.py").read_text(encoding="utf-8") == "custom"
assert not list(production.glob(".runtime-v2-*"))
`);
});

test('Windows word marks use UTF-16 positions and measured audio time', t => {
  pythonUnit(t, String.raw`
from windows_voice import speech_marks

events = [
    {"position": 0, "length": 1, "ticks": 1_000_000},
    {"position": 1, "length": 1, "ticks": 2_000_000},  # half of an emoji
    {"position": 3, "length": 1, "ticks": 5_000_000},
    {"position": 4, "length": 1, "ticks": 10_000_000},  # outside the audio
]
marks = speech_marks("甲\U0001f600乙丙", events, 0.9)
assert marks == [(0.1, 0.4, "甲"), (0.5, 0.4, "乙")], marks
try:
    speech_marks("示例", [], 0.9)
except RuntimeError:
    pass
else:
    raise AssertionError("missing word timings were accepted")
`);
});

test('voice cache requires exact text, backend, voice and intact bytes', t => {
  pythonUnit(t, String.raw`
runtime = ModuleType("runtime")
for name in ("FFMPEG", "FFPROBE", "FONT_CJK", "FONT_CJK_BOLD", "FONT_HAND", "FONT_MONO", "require_fonts"):
    setattr(runtime, name, None)
runtime.OUT_ROOT = data
sys.modules["runtime"] = runtime
pil = ModuleType("PIL")
pil.Image = pil.ImageDraw = pil.ImageFont = None
sys.modules["PIL"] = pil
from build_video import read_voice_cache, sha256_file, voice_cache_key

audio, words, manifest = (data / name for name in ("audio.mp3", "words.txt", "cache.hash"))
audio.write_bytes(b"unit test fixture")
words.write_text("0.1\t0.2\t示例\n", encoding="utf-8")
options = SimpleNamespace(tts="windows", voice="Microsoft Huihui Desktop", rate="+5%", mm_speed=None)
key = voice_cache_key(options, "行示例", "航示例")
with patch("build_video.probe_duration", return_value=0.7) as probe:
    assert read_voice_cache(audio, words, manifest, key) is None
    manifest.write_text("b" * 40, encoding="utf-8")
    assert read_voice_cache(audio, words, manifest, key) is None
    probe.assert_not_called()
    manifest.write_text(json.dumps({"key": key, "audio": sha256_file(audio), "words": sha256_file(words)}),
                        encoding="utf-8")
    assert read_voice_cache(audio, words, manifest, key) == (0.7, [(0.1, 0.2, "示例")])
    assert read_voice_cache(audio, words, manifest, voice_cache_key(options, "航示例", "航示例")) is None
    options.tts = "edge"
    assert read_voice_cache(audio, words, manifest, voice_cache_key(options, "行示例", "航示例")) is None
    options.tts, options.voice = "windows", "alternate"
    assert read_voice_cache(audio, words, manifest, voice_cache_key(options, "行示例", "航示例")) is None
    words.write_text("0.1\t0.2\t其他\n", encoding="utf-8")
    assert read_voice_cache(audio, words, manifest, key) is None
    words.write_text("0.1\t0.2\t示例\n", encoding="utf-8")
    audio.write_bytes(b"changed fixture")
    assert read_voice_cache(audio, words, manifest, key) is None
`);
});

test('render keeps the configured online provider unless Windows is selected', t => {
  pythonUnit(t, String.raw`
paths = ModuleType("paths")
paths.resolve_out = lambda value: value
sys.modules["paths"] = paths
modes = ModuleType("modes")
modes.MODES = {}
sys.modules["modes"] = modes
import video_agent

def check(voice, env, provider):
    with patch.dict(os.environ, env, clear=True), \
         patch("video_agent.load_project", return_value=(str(data), {"params": {"mm_speed": 1.0}})), \
         patch("video_agent._polyphone_check", return_value=None), \
         patch("video_agent.subprocess.run", return_value=SimpleNamespace(returncode=1)) as run:
        try:
            video_agent.cmd_render(SimpleNamespace(project=str(data), voice=voice, staged_video="staged.mp4"))
        except SystemExit as exc:
            assert exc.code == 1
        else:
            raise AssertionError("render failure should propagate")
        assert run.call_count == 1
        args = run.call_args.args[0]
        assert args[args.index("--tts") + 1] == provider, args
        assert args[args.index("--staged-video") + 1] == "staged.mp4", args

check(None, {}, "edge")
check(None, {"TTS_PROVIDER": "minimax"}, "minimax")
check("windows", {"TTS_PROVIDER": "minimax", "VKS_TTS_SPEED": "irrelevant"}, "windows")
`);
});

test('cancelling an interrupted render preserves the published export', t => {
  pythonUnit(t, String.raw`
from threading import Condition, Event, RLock
from vks.production import ProductionService

service = object.__new__(ProductionService)
service.lock = RLock()
service.job_finished = Condition(service.lock)
service.projects = data
service.tools = forge / "production" / "tools"
service.root = data
service.jobs = {}
service.processes = {}
project = data / "example"
build = project / "build"
build.mkdir(parents=True)
(project / "storyboard.json").write_text("{}", encoding="utf-8")
(project / "agent.json").write_text('{"stage":"rendered"}', encoding="utf-8")
final = build / "final_hardsub.mp4"
report = build / "build-report.json"
old_video, old_report = b"previous export", b"previous report"
final.write_bytes(old_video)
report.write_bytes(old_report)
stopped = Event()

class PartialRender:
    pid = 12345

    def __init__(self, command, **_):
        self.stdout = self.lines()
        staged = Path(command[command.index("--staged-video") + 1])
        staged.write_bytes(b"interrupted encoder output" * 128)
        scratch = staged.with_suffix("")
        scratch.mkdir()
        (scratch / "narration.json").write_text("unit fixture", encoding="utf-8")

    def lines(self):
        assert stopped.wait(3)
        yield '{"ok":false,"stage":"render"}\n'

    def wait(self):
        return 1

def stop(*_, **__):
    stopped.set()
    return SimpleNamespace(returncode=0)

with patch.object(service, "dependencies", return_value={"ready": True}), \
     patch("vks.production.subprocess.Popen", PartialRender), \
     patch("vks.production.subprocess.run", stop), \
     patch.object(os, "killpg", stop, create=True):
    job = service.start_job("example", "render")
    assert service.cancel(job["id"])
    with service.job_finished:
        assert service.job_finished.wait_for(lambda: not service.processes, timeout=3)
    terminal = service.job(job["id"])
    assert terminal["status"] == "cancelled", terminal
    assert terminal["returncode"] != 0
    assert final.read_bytes() == old_video
    assert report.read_bytes() == old_report
    assert not list(build.glob(".render-*"))
`);
});
