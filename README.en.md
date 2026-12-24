<div align="center">

<img src="extension/icons/icon128.png" width="96" alt="Pianke Icon">

# Pianke · 片刻 ▶

**Turn a lecture into timestamped notes — click any timestamp to jump straight back to the video.**

A local-first Windows desktop workspace for video learning, subtitle editing, and AI-assisted study.

[中文文档](README.md) · [Quick Start](#quick-start) · [Browser Extension](extension/README.md) · [Architecture](docs/architecture.md) · [Privacy](docs/privacy.md) · [CLI & MCP](docs/agent-skill/SKILL.md)

[![MIT License](https://img.shields.io/badge/license-MIT-238636)](LICENSE)
[![Latest release](https://img.shields.io/github/v/release/dan-jun/pianke?display_name=tag&color=d94675)](https://github.com/dan-jun/pianke/releases)
[![Windows 10/11 x64](https://img.shields.io/badge/Windows-10%2F11%20x64-0078D4)](#quick-start)
[![Node.js 26+](https://img.shields.io/badge/Node.js-26%2B-33803D)](package.json)

</div>

![Pianke Windows desktop workspace](docs/screenshots/workspace.png)

### 36-Second Walkthrough (Real UI Capture)

![Pianke 36-second walkthrough: onboarding, imports, workspace, subtitle QC, AI Q&A, flashcards, hybrid search, and export](docs/assets/pianke-demo.gif)

## Why Pianke

- **Local-First & Private**: Projects, subtitles, notes, and settings live locally on Windows (`%APPDATA%\Pianke`). No cloud account, no telemetry. API keys are encrypted locally via Windows `safeStorage`.
- **End-to-End Video Learning Workflow**: Import local videos/audio/subtitles, public URLs (Bilibili, YouTube, podcasts via `yt-dlp`), PDFs, RSS feeds, watched folders, screen/mic recordings, or Baidu Netdisk folders (recursive scan up to 200 videos per batch with automatic SRT/VTT pairing).
- **Precision Subtitle Studio**: Proofread line-by-line, run regex find/replace & batch term rules, split/group cues, time-shift, run automated QC checks (overlap, duration, line width, missing translation, glossary consistency), export 5 formats (`SRT`/`VTT`/`TXT`/`LRC`/`JSON` × source/translated/bilingual), and burn subtitles into video.
- **Timestamped AI Notes & VLM Visual Summaries**: Generate summaries, chapters, deep notes, mind maps, flashcards, and Q&A with clickable timestamp citations. Supports automatic note/flashcard version history with inline diff & restore, plus optional VLM keyframe captioning interleaved directly into Markdown/HTML notes.
- **Full-Library Hybrid Search & Cross-Project RAG**: Search across every project with BM25, local offline SimHash LSH semantic search, or hybrid fusion, and ask cross-project RAG questions with clickable source timestamps.
- **Chrome / Edge Companion Extension (MV3)**: Auto-floating widget on Bilibili & YouTube with one-click subtitle summarization, Focus Mode (video on left, synced scrolling captions & summary on right), multi-part/collection checklist, Bilibili Favorites picker, and logged-in webpage article capture.
- **CLI, MCP Server & Agent Skill**: Scriptable local loopback CLI (`cli/pianke-cli.cjs`) and zero-dependency stdio MCP server (`cli/pianke-mcp.cjs`) reusing the existing token & channel whitelist (`web-policy.cjs`).

## Quick Start

### Option 1: Prebuilt Windows x64 Archive

Download `Pianke-0.2.0-win32-x64.zip` from [GitHub Releases](https://github.com/dan-jun/pianke/releases), extract it to a writable directory, and launch `Pianke.exe`.

> **First Launch**: Open **Onboarding & Environment Self-Check** inside the app to verify optional local tools (`ffmpeg`, `ffprobe`, `yt-dlp`, `Python`, `faster-whisper`, `PyMuPDF`, `python-pptx`), test your text/vision model connection (or skip and use offline features immediately), try the built-in demo project, and copy the browser extension address.

### Option 2: Run from Source (Windows 10/11 x64, Node.js 26+)

```powershell
git clone https://github.com/dan-jun/pianke.git
cd pianke
npm install
npm start
```

### Optional External Tools

Local playback, subtitle editing, search, and Markdown/subtitle export work without external tools or API keys. Install external tools on demand (custom paths supported via `PIANKE_FFMPEG`, `PIANKE_FFPROBE`, `PIANKE_YTDLP`, `PIANKE_PYTHON`):

| Tool | Purpose | Quick Install (Windows) |
| --- | --- | --- |
| `ffmpeg` + `ffprobe` | Frame capture, clips, audio extraction, subtitle burn-in | `winget install Gyan.FFmpeg` |
| `yt-dlp` | Import public Bilibili / YouTube / online video URLs | `winget install yt-dlp.yt-dlp` |
| Python 3.12+ & `faster-whisper zhconv` | Local offline speech-to-text transcription | `pip install faster-whisper zhconv` |
| `PyMuPDF` | PDF / paper text extraction | `pip install pymupdf` |
| `python-pptx` | Export PowerPoint (`.pptx`) slide decks | `pip install python-pptx` |

## Model Providers & Privacy

Configure text and vision services independently in **Settings** (with separate **Test Text Connection** and **Test Vision Connection** probes that never reveal saved keys):

- **DeepSeek**, **OpenAI**, or **OpenAI-Compatible Endpoints** (SiliconFlow, Zhipu GLM, DashScope, Ark, OpenRouter, or local loopback servers such as Ollama `127.0.0.1:11434/v1`, llama.cpp `127.0.0.1:8080/v1`, vLLM, LM Studio — no API key required for loopback endpoints).
- **Web Search**: DeepSeek, Tavily, or self-hosted SearXNG.
- **LAN Mobile Web & Extension**: Served locally with a 24-byte random token and a strict default-deny channel whitelist (`web-policy.cjs`). Do not expose the token URL to public networks.

## CLI & MCP Integration

```powershell
# Check desktop status & model readiness
node cli/pianke-cli.cjs status

# Search across all local video transcripts
node cli/pianke-cli.cjs search "attention mechanism" --mode hybrid

# Export Markdown notes
node cli/pianke-cli.cjs export <projectId> --out ./lecture.md
```

For stdio MCP configuration (`cli/pianke-mcp.cjs`) and Agent Skill instructions, see [docs/agent-skill/SKILL.md](docs/agent-skill/SKILL.md).

## Development & Verification

```powershell
npm test                  # Automated Node.js test suite
npm run bench             # Hand-written data structure benchmarks
python tests/verify.py    # Full Windows desktop E2E gate
npm run package           # Build clean Windows x64 bundle in build/
```

## License

Released under the [MIT License](LICENSE). Third-party notices are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
