let stream = null;
let recorder = null;
let chunks = [];
let startedAt = 0;
let ticking = 0;
let closing = false;

const dot = document.getElementById("dot");
const timer = document.getElementById("timer");
const toggle = document.getElementById("toggle");
const status = document.getElementById("status");

function format(seconds) {
  const pair = value => String(value).padStart(2, "0");
  return pair(Math.floor(seconds / 60)) + ":" + pair(Math.floor(seconds % 60));
}

function paint() {
  const seconds = stream ? (Date.now() - startedAt) / 1000 : 0;
  timer.textContent = format(seconds);
}

function stopTracks(media) {
  media?.getTracks().forEach(track => track.stop());
}

function release() {
  clearInterval(ticking);
  stopTracks(stream);
  stream = null;
  dot.classList.remove("live");
  toggle.classList.remove("stop");
}

function discard() {
  closing = true;
  release();
  chunks = [];
}

async function start(armMicrophone) {
  status.textContent = "正在准备麦克风…";
  if (!await armMicrophone()) throw new Error("未获得麦克风权限");

  try {
    if (closing) return;
    const acquired = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    if (closing) {
      stopTracks(acquired);
      return;
    }
    stream = acquired;
  } finally {
    await window.piankeCapture.clearMicrophone();
  }
  if (closing) return;

  recorder = new MediaRecorder(stream);
  chunks = [];
  recorder.addEventListener("dataavailable", event => { if (!closing && event.data.size) chunks.push(event.data); });
  recorder.start();
  startedAt = Date.now();
  ticking = setInterval(paint, 250);
  dot.classList.add("live");
  toggle.textContent = "停止并保存";
  toggle.classList.add("stop");
  status.textContent = "录音中…";
}

async function stop() {
  const seconds = Math.max(0.3, (Date.now() - startedAt) / 1000);
  const finished = new Promise(resolve => recorder.addEventListener("stop", resolve, { once: true }));
  recorder.stop();
  status.textContent = "保存中…";
  await finished;
  release();
  if (closing) return;

  const blob = new Blob(chunks, { type: recorder.mimeType || "audio/webm" });
  chunks = [];
  recorder = null;
  try {
    const buffer = new Uint8Array(await blob.arrayBuffer());
    if (closing) return;
    const result = await window.piankeCapture.save(buffer, seconds);
    status.textContent = result?.ok ? "已保存到「" + (result.projectTitle || "当前项目") + "」" : "没有打开的项目，录音已丢弃";
  } catch (error) {
    status.textContent = "保存失败：" + (error?.message || "未知错误");
  }
  toggle.textContent = "继续录音";
}

window.piankeCapture.onToggle(async armMicrophone => {
  if (closing || toggle.disabled) return;
  toggle.disabled = true;
  try {
    if (stream) await stop(); else await start(armMicrophone);
  } catch (error) {
    release();
    recorder = null;
    chunks = [];
    if (!closing) {
      toggle.textContent = "重新录音";
      status.textContent = "无法录音：" + (error?.message || "麦克风不可用");
    }
  } finally {
    if (!closing) toggle.disabled = false;
  }
});

window.addEventListener("pagehide", discard);
document.addEventListener("keydown", event => {
  if (event.key !== "Escape" || closing) return;
  discard();
  window.piankeCapture.close().catch(() => {}); // The window can close before IPC returns.
});
