"""Local Mandarin narration through the installed Windows desktop voice."""

import base64
import json
import os
from pathlib import Path
import subprocess
import wave


WINDOWS_VOICE = "Microsoft Huihui Desktop"

# The script is static. The only input containing narration is a UTF-8 data file.
_SCRIPT = r"""
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
Add-Type -ReferencedAssemblies ([System.Speech.Synthesis.SpeechSynthesizer].Assembly.Location) -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Speech.AudioFormat;
using System.Speech.Synthesis;

public static class PiankeSpeech {
    public class Word {
        public long ticks { get; set; }
        public int position { get; set; }
        public int length { get; set; }
    }

    public static Word[] Render(string text, string wav, string voice) {
        var words = new List<Word>();
        using (var speaker = new SpeechSynthesizer()) {
            speaker.SelectVoice(voice);
            if (speaker.Voice.Name != voice || speaker.Voice.Culture.Name != "zh-CN")
                throw new InvalidOperationException("Required Mandarin speech voice is unavailable");
            speaker.SpeakProgress += (sender, e) => {
                lock (words) {
                    words.Add(new Word {
                        ticks = e.AudioPosition.Ticks,
                        position = e.CharacterPosition,
                        length = e.CharacterCount
                    });
                }
            };
            var format = new SpeechAudioFormatInfo(22050, AudioBitsPerSample.Sixteen, AudioChannel.Mono);
            speaker.SetOutputToWaveFile(wav, format);
            speaker.Speak(text);
            speaker.SetOutputToNull();
        }
        return words.ToArray();
    }
}
'@
$folder = (Get-Location).ProviderPath
$inputPath = Join-Path $folder 'narration.json'
$payload = [IO.File]::ReadAllText($inputPath, [Text.Encoding]::UTF8) | ConvertFrom-Json
$words = [PiankeSpeech]::Render([string]$payload.text, (Join-Path $folder 'speech.wav'), [string]$payload.voice)
$json = ConvertTo-Json -InputObject @{ marks = @($words) } -Depth 4 -Compress
[IO.File]::WriteAllText((Join-Path $folder 'marks.json'), $json, [Text.UTF8Encoding]::new($false))
"""


def speech_marks(text, events, duration):
    """Map Windows UTF-16 character positions and 100 ns audio ticks to renderer marks."""
    source = text.encode("utf-16-le")
    timed_words = []
    last_end = 0
    for event in events:
        start = event["position"] * 2
        end = start + event["length"] * 2
        offset = event["ticks"] / 10_000_000
        if not (last_end <= start < end <= len(source) and 0 <= offset < duration):
            continue
        if timed_words and offset < timed_words[-1][0]:
            continue
        try:
            word = source[start:end].decode("utf-16-le")
        except UnicodeDecodeError:
            continue
        if not word.strip() or any(char in word for char in "\t\r\n"):
            continue
        timed_words.append((offset, word))
        last_end = end
    if not timed_words:
        raise RuntimeError("Windows offline speech returned no usable word timings")
    ends = [offset for offset, _ in timed_words[1:]] + [duration]
    return [(offset, end - offset, word) for (offset, word), end in zip(timed_words, ends)]


def synthesize(text, mp3_path, work, ffmpeg):
    if os.name != "nt":
        raise RuntimeError("Windows offline speech requires Windows")
    powershell = (Path(os.environ.get("SystemRoot", r"C:\Windows"))
                  / "System32" / "WindowsPowerShell" / "v1.0" / "powershell.exe")
    (work / "narration.json").write_text(json.dumps({"text": text, "voice": WINDOWS_VOICE}), encoding="utf-8")
    script = base64.b64encode(_SCRIPT.encode("utf-16-le")).decode("ascii")
    inherited = {"path", "systemroot", "windir", "systemdrive", "comspec", "pathext"}
    env = {name: value for name, value in os.environ.items() if name.lower() in inherited}
    env.update(TEMP=str(work), TMP=str(work))
    options = {
        "cwd": work, "env": env, "stdin": subprocess.DEVNULL, "capture_output": True,
        "check": True, "creationflags": subprocess.CREATE_NO_WINDOW,
    }
    try:
        subprocess.run([str(powershell), "-NoLogo", "-NoProfile", "-NonInteractive",
                        "-EncodedCommand", script], timeout=60, **options)
    except subprocess.TimeoutExpired:
        raise RuntimeError("Windows offline speech timed out") from None
    except (OSError, subprocess.CalledProcessError):
        raise RuntimeError(f"Windows offline speech failed. Verify that {WINDOWS_VOICE} (zh-CN) is installed.") from None

    wav = work / "speech.wav"
    with wave.open(str(wav), "rb") as audio:
        duration = audio.getnframes() / audio.getframerate()
    result = json.loads((work / "marks.json").read_text(encoding="utf-8"))
    marks = speech_marks(text, result["marks"], duration)
    try:
        subprocess.run([ffmpeg, "-nostdin", "-v", "error", "-y", "-i", str(wav),
                        "-c:a", "libmp3lame", "-b:a", "96k", str(mp3_path)], timeout=30, **options)
    except (OSError, subprocess.SubprocessError):
        raise RuntimeError("Could not convert Windows speech to MP3") from None
    return marks
