#!/usr/bin/env node
'use strict';

// 零依赖本机 MCP 服务器（JSON-RPC 2.0 over stdio）。
// 严格复用片刻本地 HTTP 服务（127.0.0.1 回环 + X-Pianke-Token + web-policy.cjs 白名单），不暴露公网。

const readline = require('node:readline');
const { createLocalClient } = require('./pianke-client.cjs');

const SERVER_INFO = { name: 'pianke-local-mcp', version: '0.2.0' };
const PROTOCOL_VERSION = '2024-11-05';

const TOOLS = [
  {
    name: 'pianke_list_projects',
    description: '列出片刻本地项目库中的视频/音频/文档项目及其字幕与总结状态。',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 200, description: '返回的最大项目数（默认 50）' }
      }
    }
  },
  {
    name: 'pianke_import_url',
    description: '从 B 站、YouTube 或播客公开链接导入视频/字幕到片刻本地工作台。',
    inputSchema: {
      type: 'object',
      required: ['url'],
      properties: {
        url: { type: 'string', description: '公开视频或播客链接' },
        subtitlesOnly: { type: 'boolean', description: '是否仅极速导入字幕（默认 true）' }
      }
    }
  },
  {
    name: 'pianke_summarize_project',
    description: '对片刻中的指定项目生成结构化 AI 总结笔记。',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'string', description: '项目 ID' },
        prompt: { type: 'string', description: '可选自定义总结要求' },
        model: { type: 'string', description: '可选指定本次使用的模型名' }
      }
    }
  },
  {
    name: 'pianke_ask_project',
    description: '围绕单个片刻项目的字幕内容提问，返回带时间引用的回答。',
    inputSchema: {
      type: 'object',
      required: ['projectId', 'question'],
      properties: {
        projectId: { type: 'string', description: '项目 ID' },
        question: { type: 'string', description: '问题内容' }
      }
    }
  },
  {
    name: 'pianke_search_library',
    description: '在片刻全库字幕与画面文本中检索关键词或语义相似片段，返回可回跳时间戳与来源项目。',
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string', description: '检索关键词或问题' },
        mode: { type: 'string', enum: ['bm25', 'hybrid', 'semantic'], description: '检索模式（默认 hybrid）' },
        projectId: { type: 'string', description: '可选限定单个项目 ID' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: '返回条数（默认 15）' }
      }
    }
  },
  {
    name: 'pianke_ask_library',
    description: '跨多个片刻项目进行 RAG 联合问答，返回带项目与时间戳引用的回答。',
    inputSchema: {
      type: 'object',
      required: ['projectIds', 'question'],
      properties: {
        projectIds: { type: 'array', items: { type: 'string' }, minItems: 1, description: '参与检索问答的项目 ID 列表' },
        question: { type: 'string', description: '跨项目问题' }
      }
    }
  },
  {
    name: 'pianke_export_markdown',
    description: '组合导出指定片刻项目的 Markdown 笔记内容（总结、章节、问答、时间笔记、字幕等）。',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'string', description: '项目 ID' },
        stripTimestamps: { type: 'boolean', description: '是否移除总结中的时间戳标签' }
      }
    }
  }
];

function createMcpDispatcher(client) {
  async function callTool(name, args = {}) {
    if (name === 'pianke_list_projects') {
      const data = await client.invoke('list');
      const limit = Math.max(1, Math.min(200, Number(args.limit) || 50));
      const projects = (data?.projects || []).slice(0, limit).map(p => ({
        id: p.id,
        title: p.title,
        tags: p.tags || [],
        segmentCount: p.segments?.length || 0,
        hasSummary: Boolean(p.notes?.text),
        updatedAt: p.updatedAt || ''
      }));
      return { projects, total: data?.projects?.length || 0 };
    }

    if (name === 'pianke_import_url') {
      const url = String(args.url || '').trim();
      if (!url) throw new Error('url 不能为空。');
      const project = await client.invoke('importOnline', {
        url,
        subtitlesOnly: args.subtitlesOnly !== false
      });
      return {
        id: project.id,
        title: project.title,
        segmentCount: project.segments?.length || 0,
        importWarning: project.importWarning || ''
      };
    }

    if (name === 'pianke_summarize_project') {
      const projectId = String(args.projectId || '').trim();
      if (!projectId) throw new Error('projectId 不能为空。');
      const updated = await client.invoke('generate', projectId, {
        ...(args.prompt ? { prompt: String(args.prompt) } : {}),
        ...(args.model ? { model: String(args.model) } : {})
      });
      return {
        id: updated.id,
        title: updated.title,
        markdown: updated.notes?.text || ''
      };
    }

    if (name === 'pianke_ask_project') {
      const projectId = String(args.projectId || '').trim();
      const question = String(args.question || '').trim();
      if (!projectId || !question) throw new Error('projectId 与 question 不能为空。');
      const updated = await client.invoke('generate', projectId, { question });
      const last = Array.isArray(updated?.answers) ? updated.answers[updated.answers.length - 1] : null;
      return {
        projectId,
        question,
        answer: last?.text || '',
        citations: last?.citations || []
      };
    }

    if (name === 'pianke_search_library') {
      const query = String(args.query || '').trim();
      if (!query) throw new Error('query 不能为空。');
      const mode = ['bm25', 'hybrid', 'semantic'].includes(args.mode) ? args.mode : 'hybrid';
      const limit = Math.max(1, Math.min(50, Number(args.limit) || 15));
      return client.invoke('searchLibrary', query, args.projectId || undefined, { mode, limit });
    }

    if (name === 'pianke_ask_library') {
      const projectIds = Array.isArray(args.projectIds) ? args.projectIds.filter(Boolean) : [];
      const question = String(args.question || '').trim();
      if (!projectIds.length || !question) throw new Error('projectIds 与 question 不能为空。');
      const updated = await client.invoke('askProjects', projectIds[0], { projectIds, question });
      const list = Array.isArray(updated?.collectionAnswers) ? updated.collectionAnswers : [];
      const last = list[list.length - 1] || null;
      return {
        question,
        answer: last?.text || '',
        citations: last?.citations || []
      };
    }

    if (name === 'pianke_export_markdown') {
      const projectId = String(args.projectId || '').trim();
      if (!projectId) throw new Error('projectId 不能为空。');
      const composed = await client.invoke('composeProject', projectId, {
        stripTimestamps: Boolean(args.stripTimestamps),
        absoluteFrames: false
      });
      return {
        projectId,
        sections: composed?.sections || [],
        markdown: composed?.markdown || ''
      };
    }

    throw new Error(`未知工具：${name}`);
  }

  async function handleRequest(message) {
    if (!message || typeof message !== 'object') return null;
    const { id, method, params } = message;
    if (method === 'notifications/initialized') return null;

    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO
        }
      };
    }

    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
    }

    if (method === 'tools/call') {
      try {
        const result = await callTool(params?.name, params?.arguments || {});
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }]
          }
        };
      } catch (error) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: error?.message || String(error) }]
          }
        };
      }
    }

    if (id === undefined) return null;
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` }
    };
  }

  return { TOOLS, callTool, handleRequest };
}

function startStdioServer(options = {}) {
  const client = createLocalClient(options);
  const dispatcher = createMcpDispatcher(client);
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    const reply = await dispatcher.handleRequest(parsed);
    if (reply) process.stdout.write(JSON.stringify(reply) + '\n');
  });
}

if (require.main === module) {
  startStdioServer();
}

module.exports = { TOOLS, createMcpDispatcher, startStdioServer };
