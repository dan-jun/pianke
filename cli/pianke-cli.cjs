#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createLocalClient } = require('./pianke-client.cjs');

const HELP = `片刻 Pianke 本地 CLI（通过本机回环 HTTP API 与运行中的桌面端通信）

用法：
  node cli/pianke-cli.cjs <命令> [参数] [全局选项]

命令：
  status                              检查片刻桌面端、模型与外部工具环境状态
  list                                列出本地项目库
  import <url> [--subs-only]          从 B 站 / YouTube / 播客链接导入项目
  import-file <path> [--title <名>]   从本地 .srt / .vtt / .txt / .md 文件导入为项目
  summarize <id> [--prompt <要求>]    为指定项目生成 AI 总结
  ask <id> <问题>                     围绕指定项目字幕提问
  search <关键词> [--mode hybrid]     检索全库字幕与画面（bm25 | hybrid | semantic）
  export <id> [--out <文件.md>]       组合导出 Markdown 笔记（默认输出到标准输出）

全局选项：
  --url <http://127.0.0.1:7621/?t=...>  指定片刻连接地址（可用环境变量 PIANKE_URL）
  --token <token>                       指定访问令牌（可用环境变量 PIANKE_TOKEN，未指定时自动读本机 lan-token.json）
  --port <7621>                         本机端口号（默认 7621）
  --allow-lan                           显式允许连接非回环局域网地址
  --json                                以 JSON 格式输出结果
  -h, --help                            显示帮助
`;

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      flags.help = true;
    } else if (arg === '--json' || arg === '--subs-only' || arg === '--allow-lan' || arg === '--strip-timestamps') {
      flags[arg.slice(2)] = true;
    } else if (arg.startsWith('--') && arg.includes('=')) {
      const cut = arg.indexOf('=');
      flags[arg.slice(2, cut)] = arg.slice(cut + 1);
    } else if (arg.startsWith('--') && i + 1 < argv.length) {
      flags[arg.slice(2)] = argv[++i];
    } else {
      positionals.push(arg);
    }
  }
  return { command: positionals[0] || '', args: positionals.slice(1), flags };
}

function isPodcastUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return /(?:^|\.)xiaoyuzhoufm\.com$/i.test(parsed.hostname) || /\.(?:m4a|mp3|wav|ogg|aac|opus)$/i.test(parsed.pathname);
  } catch {
    return false;
  }
}

async function runCli(argv, { stdout = process.stdout, stderr = process.stderr, fetchImpl = globalThis.fetch, tokenFile = '' } = {}) {
  const { command, args, flags } = parseArgs(argv);
  if (!command || flags.help || command === 'help') {
    stdout.write(HELP);
    return 0;
  }

  const client = createLocalClient({
    url: flags.url || '',
    token: flags.token || '',
    port: flags.port ? Number(flags.port) : 7621,
    allowLan: Boolean(flags['allow-lan']),
    tokenFile,
    fetchImpl
  });

  const emit = (data, formatted) => {
    if (flags.json) {
      stdout.write(JSON.stringify(data, null, 2) + '\n');
    } else {
      stdout.write(String(formatted).trimEnd() + '\n');
    }
  };

  try {
    if (command === 'status' || command === 'ping') {
      const ping = await client.ping();
      let model = null;
      let env = null;
      if (client.hasToken) {
        model = await client.invoke('modelStatus').catch(() => null);
        env = await client.invoke('envStatus').catch(() => null);
      }
      const readyCount = env?.items ? env.items.filter(i => i.ok).length : 0;
      const totalCount = env?.items ? env.items.length : 0;
      emit(
        { ok: true, ping, model, env },
        `片刻服务在线：${client.baseUrl}` +
          (model ? `\n模型状态：${model.configured ? `${model.provider} / ${model.model}` : '未配置密钥'}` : '') +
          (totalCount ? `\n外部工具：${readyCount}/${totalCount} 项可用` : '')
      );
      return 0;
    }

    if (command === 'list') {
      const data = await client.invoke('list');
      const list = Array.isArray(data?.projects) ? data.projects : [];
      const lines = list.length
        ? list.map(p => `${p.id}\t${p.title}\t字幕:${p.segments?.length || 0}\t总结:${p.notes?.text ? '有' : '无'}`)
        : ['（本地项目库暂无项目）'];
      emit(list, lines.join('\n'));
      return 0;
    }

    if (command === 'import') {
      const url = args[0];
      if (!url) throw new Error('请提供要导入的视频或播客链接。');
      const project = isPodcastUrl(url)
        ? await client.invoke('importPodcast', { url })
        : await client.invoke('importOnline', { url, subtitlesOnly: Boolean(flags['subs-only']) });
      emit(project, `已导入项目：${project.id} · ${project.title}（字幕 ${project.segments?.length || 0} 条）`);
      return 0;
    }

    if (command === 'import-file') {
      const filePath = args[0];
      if (!filePath) throw new Error('请提供本地文本或字幕文件路径（.srt / .vtt / .txt / .md）。');
      const resolved = path.resolve(filePath);
      const raw = fs.readFileSync(resolved, 'utf8');
      const title = flags.title || path.parse(resolved).name;
      const project = await client.invoke('importTextProject', {
        title,
        text: raw,
        sourceType: 'cli-file'
      });
      emit(project, `已导入本地文件为项目：${project.id} · ${project.title}（${project.segments?.length || 0} 段）`);
      return 0;
    }

    if (command === 'summarize') {
      const id = args[0];
      if (!id) throw new Error('请提供项目 ID（可先运行 list 查看）。');
      const options = {};
      if (flags.prompt) options.prompt = flags.prompt;
      if (flags.model) options.model = flags.model;
      const updated = await client.invoke('generate', id, options);
      emit(updated, updated?.notes?.text || '（总结完成，正文为空）');
      return 0;
    }

    if (command === 'ask') {
      const id = args[0];
      const question = args.slice(1).join(' ').trim();
      if (!id || !question) throw new Error('用法：ask <projectId> <问题>');
      const updated = await client.invoke('generate', id, { question });
      const last = Array.isArray(updated?.answers) ? updated.answers[updated.answers.length - 1] : null;
      emit(last || updated, last?.text || '（未返回回答）');
      return 0;
    }

    if (command === 'search') {
      const query = args.join(' ').trim();
      if (!query) throw new Error('请提供检索关键词。');
      const mode = ['bm25', 'hybrid', 'semantic'].includes(flags.mode) ? flags.mode : 'hybrid';
      const limit = flags.limit ? Math.max(1, Math.min(100, Number(flags.limit) || 20)) : 20;
      const res = await client.invoke('searchLibrary', query, flags.project || undefined, { mode, limit });
      const hits = Array.isArray(res?.results) ? res.results : [];
      const lines = hits.length
        ? hits.map((h, i) => `${i + 1}. [${h.projectTitle || h.projectId} @ ${Math.round(h.start || 0)}s] (score=${h.score}) ${h.snippet || h.text}`)
        : ['未找到匹配结果。'];
      emit(res, lines.join('\n'));
      return 0;
    }

    if (command === 'export') {
      const id = args[0];
      if (!id) throw new Error('请提供要导出的项目 ID。');
      let blocks;
      if (typeof flags.blocks === 'string' && flags.blocks.trim()) {
        const wanted = new Set(flags.blocks.split(',').map(s => s.trim()).filter(Boolean));
        blocks = Object.fromEntries([...wanted].map(k => [k, true]));
      }
      const composed = await client.invoke('composeProject', id, {
        ...(blocks ? { blocks } : {}),
        stripTimestamps: Boolean(flags['strip-timestamps']),
        absoluteFrames: false
      });
      if (!composed?.markdown) throw new Error('该项目没有可导出的正文内容。');
      if (flags.out) {
        const target = path.resolve(flags.out);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, composed.markdown, 'utf8');
        emit({ file: target, sections: composed.sections }, `已导出 Markdown 到：${target}`);
      } else {
        emit(composed, composed.markdown);
      }
      return 0;
    }

    throw new Error(`未知命令：${command}（运行 --help 查看可用命令）`);
  } catch (error) {
    stderr.write(`错误：${error?.message || String(error)}\n`);
    return 1;
  }
}

if (require.main === module) {
  runCli(process.argv.slice(2)).then(code => {
    process.exitCode = code;
  });
}

module.exports = { parseArgs, runCli };
