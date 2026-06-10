/**
 * MCP (Model Context Protocol) Server
 *
 * 让外部 AI 客户端（如 Claude Desktop、Cursor 等）能通过 MCP 协议连接 Ombre Backend，
 * 调用会话管理、记忆查询、AI 对话等功能。
 *
 * 基于 JSON-RPC 2.0 + SSE (Server-Sent Events) 传输，零额外依赖。
 *
 * 连接方式（类比）：
 *   MCP 就像 USB-C 接口——统一标准，一根线连通所有设备。
 *   以前每个 AI 工具要用专用线连接，现在用 MCP 协议一根通用线搞定。
 */

const supabase = require('../config/database');

// ─── MCP 协议常量 ─────────────────────────────────────────────

const MCP_PROTOCOL_VERSION = '2024-11-05';
const MCP_SERVER_NAME = 'ombre-console';
const MCP_SERVER_VERSION = '1.0.0';

// ─── 工具注册表 ───────────────────────────────────────────────

/**
 * 工具定义列表
 * 每个工具都有 name、description 和 parameters（JSON Schema 格式）
 */
const TOOL_DEFINITIONS = [
  {
    name: 'list_sessions',
    description: '列出 Ombre Console 中的所有聊天会话，按最近更新时间倒序排列',
    inputSchema: {
      type: 'object',
      properties: {}
    }
  },
  {
    name: 'get_session_messages',
    description: '获取指定会话中的所有可见聊天记录（包括 AI 的思考过程）',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: {
          type: 'number',
          description: '会话 ID'
        }
      },
      required: ['session_id']
    }
  },
  {
    name: 'create_session',
    description: '创建一个新的聊天会话',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: '会话名称（可选，默认"新会话"）'
        }
      }
    }
  },
  {
    name: 'send_message',
    description: '向指定会话发送消息，调用 AI 获取回复（非流式）',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: {
          type: 'number',
          description: '会话 ID'
        },
        message: {
          type: 'string',
          description: '要发送的消息内容'
        },
        model: {
          type: 'string',
          description: 'AI 模型，如 deepseek/deepseek-chat、anthropic/claude-3.5-sonnet 等（可选）'
        }
      },
      required: ['session_id', 'message']
    }
  },
  {
    name: 'list_memories',
    description: '查看 AI 的记忆摘要——AI 自动压缩的历史对话要点',
    inputSchema: {
      type: 'object',
      properties: {}
    }
  },
  {
    name: 'get_settings',
    description: '获取 Ombre Console 的系统设置（AI 性格、温度、压缩阈值等）',
    inputSchema: {
      type: 'object',
      properties: {}
    }
  },
  {
    name: 'update_settings',
    description: '更新系统设置，如修改 AI 的 system_prompt（性格设定）',
    inputSchema: {
      type: 'object',
      properties: {
        system_prompt: { type: 'string', description: 'AI 的系统提示词（性格设定）' },
        temperature: { type: 'number', description: 'AI 回答的随机性（0~2）' },
        max_context_rounds: { type: 'integer', description: '最大上下文轮数' },
        compress_threshold: { type: 'integer', description: '触发记忆压缩的 token 阈值' },
        compress_keep_rounds: { type: 'integer', description: '压缩时保留的最近轮数' },
        max_reply_tokens: { type: 'integer', description: 'AI 回复的最大 token 数' }
      }
    }
  }
];

// ─── 工具实现 ─────────────────────────────────────────────────

const TOOL_HANDLERS = {
  /**
   * 列出所有会话
   */
  async list_sessions() {
    const { data, error } = await supabase
      .from('sessions')
      .select('*')
      .order('updated_at', { ascending: false });

    if (error) throw error;

    const sessions = (data || []).map(s =>
      `[${s.id}] ${s.name} (创建于 ${new Date(s.created_at).toLocaleString()})`
    ).join('\n');

    return {
      content: [{
        type: 'text',
        text: data?.length ? sessions : '暂无会话。使用 create_session 创建一个吧！'
      }]
    };
  },

  /**
   * 获取指定会话的消息
   */
  async get_session_messages({ session_id: sessionId }) {
    const id = parseInt(sessionId, 10);
    if (isNaN(id)) throw new Error('session_id 必须是数字');

    const { data, error } = await supabase
      .from('messages')
      .select('*')
      .eq('session_id', id)
      .eq('visible', true)
      .order('created_at', { ascending: true });

    if (error) throw error;

    const messages = (data || []).map(m => {
      let line = `[${m.role}] ${m.content}`;
      if (m.reasoning_content) {
        line += `\n  💭 思考过程: ${m.reasoning_content.substring(0, 200)}${m.reasoning_content.length > 200 ? '...' : ''}`;
      }
      return line;
    }).join('\n---\n');

    return {
      content: [{
        type: 'text',
        text: messages || '该会话暂无消息。'
      }]
    };
  },

  /**
   * 创建新会话
   */
  async create_session({ name } = {}) {
    const sessionName = (name && String(name).trim()) ? String(name).trim() : '新会话';

    const { data, error } = await supabase
      .from('sessions')
      .insert([{ name: sessionName }])
      .select()
      .single();

    if (error) throw error;

    return {
      content: [{
        type: 'text',
        text: `✅ 会话创建成功！ID: ${data.id}, 名称: "${data.name}"`
      }]
    };
  },

  /**
   * 发送消息给 AI 并获取回复（非流式）
   */
  async send_message({ session_id: sessionId, message, model }) {
    const id = parseInt(sessionId, 10);
    if (isNaN(id)) throw new Error('session_id 必须是数字');
    if (!message || !String(message).trim()) throw new Error('message 不能为空');

    const userMessage = String(message).trim();

    // 1. 保存用户消息
    const { error: insertErr } = await supabase
      .from('messages')
      .insert([{ session_id: id, role: 'user', content: userMessage }]);
    if (insertErr) throw insertErr;

    // 2. 加载历史、记忆、设置
    const [{ data: history }, { data: memories }, { data: settings }] = await Promise.all([
      supabase.from('messages').select('*').eq('session_id', id).eq('visible', true).order('created_at', { ascending: true }),
      supabase.from('memories').select('*').order('timestamp', { ascending: true }),
      supabase.from('settings').select('*').eq('id', 1).single()
    ]);

    // 3. 组装消息
    const apiMessages = [];
    apiMessages.push({ role: 'system', content: settings.system_prompt || '你是 Ombre Console 的 AI 助手。' });
    if (memories?.length) {
      apiMessages.push({ role: 'system', content: `历史记忆摘要：\n${memories.map(m => m.summary).join('\n')}` });
    }
    (history || []).forEach(m => apiMessages.push({ role: m.role, content: m.content }));
    apiMessages.push({ role: 'user', content: userMessage });

    // 4. 选择 API 配置
    const modelName = model || 'deepseek/deepseek-chat';
    let baseUrl, apiKey;
    if (String(modelName).startsWith('deepseek/')) {
      baseUrl = (process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com/v1').replace(/\/$/, '');
      apiKey = process.env.DEEPSEEK_API_KEY;
    } else {
      baseUrl = (process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1').replace(/\/$/, '');
      apiKey = process.env.OPENROUTER_API_KEY;
    }

    // 5. 调用 AI API
    const headers = {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`
    };
    if (baseUrl.includes('openrouter')) {
      headers['HTTP-Referer'] = process.env.APP_URL || 'https://ombre-console.app';
      headers['X-Title'] = 'Ombre Console';
    }

    const apiModel = String(modelName).startsWith('deepseek/') ? String(modelName).replace('deepseek/', '') : modelName;

    const response = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: apiModel,
        messages: apiMessages,
        stream: false,
        temperature: parseFloat(settings.temperature) || 0.7,
        max_tokens: parseInt(settings.max_reply_tokens) || 4096
      })
    });

    if (!response.ok) {
      let errMsg;
      try { const d = await response.json(); errMsg = d.error?.message || JSON.stringify(d); } catch { errMsg = `HTTP ${response.status}`; }
      throw new Error(`AI API 错误: ${errMsg}`);
    }

    const result = await response.json();
    const aiMsg = result.choices?.[0]?.message;
    const content = aiMsg?.content || '';
    const reasoning = aiMsg?.reasoning_content || '';

    // 6. 保存 AI 回复
    if (content.trim()) {
      await supabase.from('messages').insert([{
        session_id: id,
        role: 'assistant',
        content,
        reasoning_content: reasoning || null
      }]);
    }

    // 7. 返回结果
    let text = content;
    if (reasoning) {
      text = `💭 思考过程：\n${reasoning}\n\n✨ 正式回复：\n${content}`;
    }

    return {
      content: [{ type: 'text', text }]
    };
  },

  /**
   * 列出记忆摘要
   */
  async list_memories() {
    const { data, error } = await supabase
      .from('memories')
      .select('*')
      .order('timestamp', { ascending: false });

    if (error) throw error;

    const memories = (data || []).map((m, i) =>
      `[${i + 1}] ${new Date(m.timestamp).toLocaleString()}\n${m.summary}`
    ).join('\n---\n');

    return {
      content: [{
        type: 'text',
        text: data?.length ? memories : '暂无记忆摘要。AI 会在对话变长时自动创建。'
      }]
    };
  },

  /**
   * 获取系统设置
   */
  async get_settings() {
    const { data, error } = await supabase
      .from('settings')
      .select('*')
      .eq('id', 1)
      .single();

    if (error) throw error;

    const lines = [
      `🤖 AI 性格设定: "${data.system_prompt}"`,
      `🌡️ 温度 (随机性): ${data.temperature}`,
      `📚 最大上下文轮数: ${data.max_context_rounds}`,
      `🗜️ 压缩阈值: ${data.compress_threshold} tokens`,
      `💾 压缩保留轮数: ${data.compress_keep_rounds}`,
      `📝 最大回复长度: ${data.max_reply_tokens} tokens`
    ];

    return {
      content: [{ type: 'text', text: lines.join('\n') }]
    };
  },

  /**
   * 更新系统设置
   */
  async update_settings(updates) {
    const ALLOWED = ['system_prompt', 'temperature', 'max_context_rounds', 'compress_threshold', 'compress_keep_rounds', 'max_reply_tokens'];
    const updateData = {};

    for (const key of ALLOWED) {
      if (updates[key] !== undefined) updateData[key] = updates[key];
    }

    if (Object.keys(updateData).length === 0) {
      throw new Error('没有提供有效的更新字段');
    }

    updateData.updated_at = new Date();

    const { data, error } = await supabase
      .from('settings')
      .update(updateData)
      .eq('id', 1)
      .select()
      .single();

    if (error) throw error;

    const changed = Object.keys(updateData).filter(k => k !== 'updated_at').join(', ');
    return {
      content: [{
        type: 'text',
        text: `✅ 设置已更新 (${changed})。\n\n当前 AI 性格: "${data.system_prompt}"`
      }]
    };
  }
};

// ─── JSON-RPC 处理器 ──────────────────────────────────────────

/**
 * 处理单个 JSON-RPC 请求
 */
async function handleJSONRPCRequest(request) {
  const { id, method, params = {} } = request;

  // 不需要 id 的通知消息（initialize 的响应需要 id）
  const isNotification = id === undefined;

  try {
    switch (method) {
      // ── 协议握手 ──
      case 'initialize': {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION }
          }
        };
      }

      case 'initialized': {
        // 客户端确认初始化完成，无需响应
        return null;
      }

      // ── 工具发现 ──
      case 'tools/list': {
        return {
          jsonrpc: '2.0',
          id,
          result: { tools: TOOL_DEFINITIONS }
        };
      }

      // ── 工具调用 ──
      case 'tools/call': {
        const { name, arguments: args = {} } = params;
        const handler = TOOL_HANDLERS[name];

        if (!handler) {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: `未知工具: ${name}` }
          };
        }

        const result = await handler(args);
        return { jsonrpc: '2.0', id, result };
      }

      // ── 心跳/保持连接 ──
      case 'ping': {
        return { jsonrpc: '2.0', id, result: {} };
      }

      default: {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `未知方法: ${method}` }
        };
      }
    }
  } catch (err) {
    console.error(`[MCP] 工具执行错误 (${method}):`, err.message);
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: err.message || '内部错误' }
    };
  }
}

// ─── SSE 传输层 ───────────────────────────────────────────────

/**
 * MCP SSE 传输管理器
 * 管理 SSE 连接和消息路由
 */
class MCPSSETransport {
  constructor() {
    // sessionId -> { res, messageEndpoint }
    this.sessions = new Map();
    this.sessionCounter = 0;
  }

  /**
   * 创建新的 SSE 连接
   */
  async connect(req, res) {
    const sessionId = `mcp_${Date.now()}_${++this.sessionCounter}`;
    const messageEndpoint = `/mcp/messages?sessionId=${sessionId}`;

    // 设置 SSE 响应头
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');

    // 保存会话
    this.sessions.set(sessionId, { res, messageEndpoint });

    console.log(`[MCP] 新连接: ${sessionId}`);

    // 发送 endpoint 事件（告诉客户端消息发送地址）
    res.write(`event: endpoint\ndata: ${encodeURIComponent(messageEndpoint)}\n\n`);

    // 处理断开连接
    req.on('close', () => {
      console.log(`[MCP] 连接断开: ${sessionId}`);
      this.sessions.delete(sessionId);
    });

    req.on('error', () => {
      this.sessions.delete(sessionId);
    });

    // 保持连接活跃（可选的心跳）
    const heartbeat = setInterval(() => {
      if (!this.sessions.has(sessionId)) {
        clearInterval(heartbeat);
        return;
      }
      try {
        res.write(': heartbeat\n\n');
      } catch {
        clearInterval(heartbeat);
        this.sessions.delete(sessionId);
      }
    }, 30000);
  }

  /**
   * 处理客户端发来的 JSON-RPC 消息
   */
  async handleMessage(sessionId, requestBody) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error('会话不存在或已断开');
    }

    // 解析请求（可能是单个对象或数组）
    const requests = Array.isArray(requestBody) ? requestBody : [requestBody];
    const responses = [];

    for (const req of requests) {
      const response = await handleJSONRPCRequest(req);
      if (response !== null) {
        responses.push(response);
      }
    }

    // 通过 SSE 发送响应
    const payload = responses.length === 1 ? responses[0] : responses;
    session.res.write(`data: ${JSON.stringify(payload)}\n\n`);

    return { sent: true };
  }

  /**
   * 获取活跃连接数
   */
  getConnectionCount() {
    return this.sessions.size;
  }
}

// ─── 导出 ─────────────────────────────────────────────────────

module.exports = {
  MCPSSETransport,
  TOOL_DEFINITIONS,
  TOOL_HANDLERS,
  handleJSONRPCRequest
};
