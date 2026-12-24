'use strict';

// ffmpeg, ffprobe and yt-dlp ship separately from this app.
// PIANKE_FFMPEG / PIANKE_FFPROBE / PIANKE_YTDLP / PIANKE_NODE can point at
// local builds when they are not on PATH.
const { spawn } = require('node:child_process');
const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');

const ffmpeg = () => process.env.PIANKE_FFMPEG?.trim() || 'ffmpeg';
const ffprobe = () => process.env.PIANKE_FFPROBE?.trim() || 'ffprobe';
const ytdlp = () => process.env.PIANKE_YTDLP?.trim() || 'yt-dlp';

function isExecutableFile(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) return false;
  try {
    return fsSync.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function executableCandidates(dir, name) {
  if (process.platform !== 'win32' || path.extname(name)) return [path.join(dir, name)];
  const rawExt = process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM';
  const exts = rawExt.split(';').map(ext => ext.trim().toLowerCase()).filter(Boolean);
  const ordered = ['.exe', ...exts.filter(ext => ext !== '.exe')];
  return [...ordered, ''].map(ext => path.join(dir, name + ext));
}

function findOnPath(name) {
  const pathEnv = process.env.PATH || process.env.Path || '';
  if (!pathEnv || !name) return '';
  for (const rawDir of pathEnv.split(path.delimiter)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
    if (!dir) continue;
    for (const candidate of executableCandidates(dir, name)) {
      if (isExecutableFile(candidate)) return path.resolve(candidate);
    }
  }
  return '';
}

function resolveExecutable(name, envVar) {
  const configured = envVar ? process.env[envVar]?.trim() : '';
  if (configured) {
    if (isExecutableFile(configured)) return path.resolve(configured);
    if (!path.isAbsolute(configured) && !/[\\/]/.test(configured)) {
      return findOnPath(configured);
    }
    return '';
  }
  return findOnPath(name);
}

const resolveFfmpeg = () => resolveExecutable('ffmpeg', 'PIANKE_FFMPEG');
const resolveNode = () => resolveExecutable('node', 'PIANKE_NODE');

// 从视频里只抽音频：对标 BibiGPT 下载菜单里的「仅下载音频」。
// 统一转成 AAC / m4a，任何输入（mp4 / webm / mkv）都能出得来。

function audioArgs(input, destination) {
  return [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-i', path.resolve(input),
    '-vn', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', '-y', path.resolve(destination)
  ];
}

function extractAudio(input, destination) {
  if (typeof input !== 'string' || !input.trim()) return Promise.reject(new Error('请选择视频或音频文件。'));
  if (typeof destination !== 'string' || !destination.trim() || path.extname(destination).toLowerCase() !== '.m4a') {
    return Promise.reject(new Error('请选择 M4A 保存路径。'));
  }
  const source = path.resolve(input);
  const output = path.resolve(destination);
  if (process.platform === 'win32' ? source.toLowerCase() === output.toLowerCase() : source === output) {
    return Promise.reject(new Error('保存路径不能与源文件相同。'));
  }
  return (async () => {
    const stat = await fs.stat(source).catch(() => null);
    if (!stat || !stat.isFile() || !stat.size) throw new Error('找不到要导出的视频或音频文件。');
    const { ffmpeg } = require('./media-tools.cjs');
    await new Promise((resolve, reject) => {
      const command = ffmpeg();
      const child = spawn(command, audioArgs(source, output), { windowsHide: true });
      let stderr = '';
      child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
      child.on('error', error => reject(new Error(`无法启动 ${command}：${error.message}`)));
      child.on('close', code => code === 0 ? resolve() : reject(new Error(`导出音频失败：${stderr.trim() || `ffmpeg 退出代码 ${code}`}`)));
    });
    const result = await fs.stat(output).catch(() => null);
    if (!result || !result.isFile() || !result.size) throw new Error('导出音频失败：没有生成音频文件。');
    return output;
  })();
}

module.exports = { ffmpeg, ffprobe, ytdlp, resolveExecutable, resolveFfmpeg, resolveNode, extractAudio, audioArgs };
