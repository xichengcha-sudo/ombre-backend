/**
 * 工具编排层 (Tool Orchestration Service)
 *
 * 架构定位：后端四条独立线之一的"工具整合层"
 *   ├─ Tavily — 搜索（本地代理）
 *   ├─ Ombre MCP Client — 通用外部连接（MCP 协议）
 *   ├─ Ombre Brain — 独立记忆层（通过 MCP 或本地 fallback）
 *   └─ StackChan Controller — 硬件控制（转头、表情）
 *
 * 本文件统一管理和暴露所有工具，供 AI 在 Function Calling 中自主调用。
 *
 * 工具格式遵循 OpenAI Function Calling 规范。
 */

// ─── 本地工具定义 ─────────────────────────────────────────────

/** Tavily 搜索工具 */
const TAVILY_SEARCH_TOOL = {
  type: 'function',
  function: {
    name: 'tavily_search',
    description: '使用 Tavily AI 搜索引擎搜索网络信息。当用户询问需要实时数据、新闻、事实核查、或你知识范围之外的问题时使用。支持中文和英文搜索。',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: '搜索关键词，建议用中文搜索中文内容，英文搜索英文内容'
        },
        max_results: {
          type: 'number',
          description: '返回结果数量（1-10，默认5）',
          default: 5
        },
        search_depth: {
          type: 'string',
          enum: ['basic', 'advanced'],
          description: '搜索深度：basic 快速搜索，advanced 深度搜索（更准但更慢）',
          default: 'basic'
        }
      },
      required: ['query']
    }
  }
};

/**
 * Ombre Brain — 独立记忆层工具
 *
 * Brain 是 Ombre 的长期记忆系统，独立存在。
 * 优先通过 MCP 协议连接远程 Brain 服务；
 * 如果 Brain MCP 未连接，自动 fallback 到本地 Supabase 数据库。
 */

/** Brain: 保存记忆 */
const BRAIN_SAVE_TOOL = {
  type: 'function',
  function: {
    name: 'brain_save_memory',
    description: '[Ombre Brain] 将重要信息保存到长期记忆中。当用户提到个人信息、偏好、重要事件、约定、或需要跨会话记住的内容时使用。保存后会自动分类。',
    parameters: {
      type: 'object',
      properties: {
        content: {
          type: 'string',
          description: '要保存的记忆内容，用简洁的自然语言描述。例如："用户喜欢喝拿铁不加糖"、"用户的猫叫咪咪"'
        },
        category: {
          type: 'string',
          enum: ['personal', 'preference', 'event', 'fact', 'other'],
          description: '记忆分类：personal(个人信息), preference(偏好习惯), event(事件), fact(事实), other(其他)',
          default: 'other'
        }
      },
      required: ['content']
    }
  }
};

/** Brain: 查询记忆 */
const BRAIN_QUERY_TOOL = {
  type: 'function',
  function: {
    name: 'brain_query_memory',
    description: '[Ombre Brain] 从长期记忆中检索相关信息。在回复用户之前，如果你想确认用户之前提到的相关信息，或需要回忆之前记住的内容时使用。',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: '查询关键词，描述你想找什么信息。例如："用户喜欢什么咖啡"、"用户猫的名字"'
        }
      },
      required: ['query']
    }
  }
};

/**
 * StackChan Controller — 硬件控制工具
 *
 * StackChan 是独立的硬件控制模块，与 Tavily/Brain 完全无关。
 * 通过 HTTP API 控制 StackChan 硬件的转头、抬头/低头、表情。
 */
const STACKCHAN_ACTION_TOOL = {
  type: 'function',
  function: {
    name: 'stackchan_action',
    description: '[StackChan] 控制硬件机器人做出指定动作。当你想与用户进行更具互动性的交流时使用，比如打招呼、表达情绪、引起注意等。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['greet', 'listen', 'think', 'agree', 'disagree', 'sleep', 'wake'],
          description: '动作名称：greet(打招呼/欢迎), listen(倾听姿态), think(思考姿态), agree(同意/开心), disagree(不同意/难过), sleep(睡觉), wake(醒来/惊讶)'
        }
      },
      required: ['action']
    }
  }
};

// ─── 工具执行器 ───────────────────────────────────────────────

/**
 * 执行 Tavily 搜索
 */
async function executeTavilySearch(args) {
  const apiKey = process.env.TAVILY_API_KEY;
  if (!apiKey) {
    return {
      content: [{ type: 'text', text: '错误：TAVILY_API_KEY 未配置，无法执行搜索。' }],
      isError: true
    };
  }

  const { query, max_results: maxResults = 5, search_depth: searchDepth = 'basic' } = args;

  try {
    const response = await fetch('https://api.tavily.com/search', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        query: String(query),
        max_results: Math.min(Math.max(1, parseInt(maxResults) || 5), 10),
        search_depth: ['basic', 'advanced'].includes(searchDepth) ? searchDepth : 'basic',
        include_answer: true,
        include_images: false,
        include_raw_content: false
      })
    });

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`Tavily API ${response.status}: ${errText}`);
    }

    const data = await response.json();

    // 格式化结果
    let resultText = '';

    // Tavily 生成的答案摘要
    if (data.answer) {
      resultText += `【AI搜索摘要】\n${data.answer}\n\n`;
    }

    // 详细搜索结果
    if (data.results && data.results.length > 0) {
      resultText += `【搜索结果】\n`;
      data.results.forEach((r, i) => {
        resultText += `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.content?.substring(0, 300) || ''}${(r.content?.length > 300) ? '...' : ''}\n\n`;
      });
    }

    if (!resultText) {
      resultText = '未找到相关搜索结果。';
    }

    return {
      content: [{ type: 'text', text: resultText }],
      isError: false
    };
  } catch (err) {
    console.error('[Tavily Search Error]', err.message);
    return {
      content: [{ type: 'text', text: `搜索失败: ${err.message}` }],
      isError: true
    };
  }
}

/**
 * 执行 StackChan 硬件动作
 */
async function executeStackChanAction(args) {
  const stackChanUrl = process.env.STACKCHAN_BASE_URL;
  if (!stackChanUrl) {
    return {
      content: [{ type: 'text', text: 'StackChan 未配置：STACKCHAN_BASE_URL 环境变量未设置' }],
      isError: true
    };
  }

  const { action = 'neutral' } = args;
  const actionMap = {
    greet:    { turn: 90, tilt: 90, expression: 'happy' },
    listen:   { turn: 90, tilt: 100, expression: 'neutral' },
    think:    { turn: 75, tilt: 80, expression: 'neutral' },
    agree:    { turn: 90, tilt: 90, expression: 'happy' },
    disagree: { turn: 60, tilt: 90, expression: 'sad' },
    sleep:    { turn: 90, tilt: 60, expression: 'sleepy' },
    wake:     { turn: 90, tilt: 90, expression: 'surprised' }
  };

  const cmd = actionMap[action] || actionMap.neutral;

  try {
    const base = stackChanUrl.replace(/\/$/, '');
    await Promise.all([
      fetch(`${base}/head/turn`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ angle: cmd.turn }) }).catch(() => {}),
      fetch(`${base}/head/tilt`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ angle: cmd.tilt }) }).catch(() => {}),
      fetch(`${base}/face`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ expression: cmd.expression }) }).catch(() => {})
    ]);

    return {
      content: [{ type: 'text', text: `StackChan 执行动作: ${action} (转头${cmd.turn}° 俯仰${cmd.tilt}° 表情:${cmd.expression})` }],
      isError: false
    };
  } catch (err) {
    return {
      content: [{ type: 'text', text: `StackChan 控制失败: ${err.message}` }],
      isError: true
    };
  }
}

/**
 * 执行记忆保存（优先走 Ombre Brain MCP，fallback 到本地数据库）
 */
async function executeSaveMemory(args, { supabase, mcpManager }) {
  const { content, category = 'other' } = args;

  // 优先尝试 Ombre Brain MCP
  if (mcpManager) {
    try {
      const brainTools = mcpManager.getAllTools()
        .filter(t => t.function.name.startsWith('brain:') || t.function.name.includes('memory'));

      if (brainTools.length > 0) {
        const toolName = brainTools[0].function.name;
        const result = await mcpManager.callTool(toolName, { content, category });
        return {
          content: [{ type: 'text', text: `已保存到长期记忆（Ombre Brain）: ${content}` }],
          isError: false
        };
      }
    } catch (e) {
      console.log('[Save Memory] MCP failed, fallback to local DB:', e.message);
    }
  }

  // Fallback：保存到本地 Supabase memories 表
  try {
    const { error } = await supabase
      .from('memories')
      .insert([{
        summary: `[${category}] ${content}`,
        conversation_id: 'global',
        metadata: { category, saved_at: new Date().toISOString() }
      }]);

    if (error) throw error;

    return {
      content: [{ type: 'text', text: `已保存到本地记忆: ${content}` }],
      isError: false
    };
  } catch (err) {
    return {
      content: [{ type: 'text', text: `保存失败: ${err.message}` }],
      isError: true
    };
  }
}

/**
 * 执行记忆查询（优先走 Ombre Brain MCP，fallback 到本地数据库）
 */
async function executeQueryMemory(args, { supabase, mcpManager }) {
  const { query } = args;

  // 优先尝试 Ombre Brain MCP
  if (mcpManager) {
    try {
      const brainQueryTools = mcpManager.getAllTools()
        .filter(t => {
          const name = t.function.name;
          return (name.startsWith('brain:') || name.includes('memory')) &&
                 (name.includes('query') || name.includes('search') || name.includes('retrieve'));
        });

      if (brainQueryTools.length > 0) {
        const toolName = brainQueryTools[0].function.name;
        const result = await mcpManager.callTool(toolName, { query });
        const text = result.content?.[0]?.text || JSON.stringify(result);
        return {
          content: [{ type: 'text', text: `【长期记忆查询结果】\n${text}` }],
          isError: false
        };
      }
    } catch (e) {
      console.log('[Query Memory] MCP failed, fallback to local DB:', e.message);
    }
  }

  // Fallback：查询本地 Supabase memories 表
  try {
    const { data, error } = await supabase
      .from('memories')
      .select('*')
      .order('timestamp', { ascending: false })
      .limit(20);

    if (error) throw error;

    if (!data || data.length === 0) {
      return {
        content: [{ type: 'text', text: '本地记忆库为空，没有找到相关记忆。' }],
        isError: false
      };
    }

    // 简单关键词匹配（实际可用向量搜索）
    const keywords = String(query).toLowerCase().split(/\s+/);
    const relevant = data.filter(m => {
      const text = `${m.summary} ${JSON.stringify(m.metadata)}`.toLowerCase();
      return keywords.some(k => text.includes(k));
    });

    if (relevant.length === 0) {
      // 返回最近的几条
      const recent = data.slice(0, 5).map(m => m.summary).join('\n---\n');
      return {
        content: [{ type: 'text', text: `未找到与"${query}"直接相关的记忆。以下是最近的记忆：\n---\n${recent}` }],
        isError: false
      };
    }

    const result = relevant.map(m => m.summary).join('\n---\n');
    return {
      content: [{ type: 'text', text: `【找到 ${relevant.length} 条相关记忆】\n${result}` }],
      isError: false
    };
  } catch (err) {
    return {
      content: [{ type: 'text', text: `查询失败: ${err.message}` }],
      isError: true
    };
  }
}

// ─── 工具注册表 ───────────────────────────────────────────────

/** 本地工具名称 → 执行函数的映射 */
const LOCAL_TOOL_EXECUTORS = {
  tavily_search: executeTavilySearch,
  brain_save_memory: executeSaveMemory,
  brain_query_memory: executeQueryMemory,
  stackchan_action: executeStackChanAction
};

/** 本地工具定义列表 */
const LOCAL_TOOL_DEFINITIONS = [
  TAVILY_SEARCH_TOOL,
  BRAIN_SAVE_TOOL,
  BRAIN_QUERY_TOOL,
  STACKCHAN_ACTION_TOOL
];

// ─── 工具服务 ─────────────────────────────────────────────────

class ToolService {
  /**
   * @param {Object} options
   * @param {Object} options.supabase     — Supabase 客户端
   * @param {Object} options.mcpManager   — MCPClientManager 实例（可选）
   */
  constructor(options = {}) {
    this.supabase = options.supabase || null;
    this.mcpManager = options.mcpManager || null;
  }

  /**
   * 获取所有可用工具定义（本地 + MCP 外部），用于注入 AI 上下文
   */
  getAllToolDefinitions() {
    const tools = [...LOCAL_TOOL_DEFINITIONS];

    // 添加 MCP 外部工具
    if (this.mcpManager) {
      const mcpTools = this.mcpManager.getAllTools();
      tools.push(...mcpTools);
    }

    return tools;
  }

  /**
   * 判断是否有任何工具可用
   */
  hasTools() {
    if (LOCAL_TOOL_DEFINITIONS.length > 0) return true;
    if (this.mcpManager) {
      const mcpTools = this.mcpManager.getAllTools();
      return mcpTools.length > 0;
    }
    return false;
  }

  /**
   * 执行工具调用
   *
   * @param {string} toolName  — 工具名（可能是本地工具或 MCP 工具）
   * @param {Object} args      — 工具参数
   * @returns {Object}         — { content: [{type, text}], isError }
   */
  async executeTool(toolName, args) {
    console.log(`[ToolService] 执行工具: ${toolName}`, args);

    // 1. 本地工具
    if (LOCAL_TOOL_EXECUTORS[toolName]) {
      const executor = LOCAL_TOOL_EXECUTORS[toolName];
      // Brain 工具需要额外上下文（supabase + mcpManager）用于 fallback
      if (toolName === 'brain_save_memory' || toolName === 'query_memory') {
        return await executor(args, { supabase: this.supabase, mcpManager: this.mcpManager });
      }
      return await executor(args);
    }

    // 2. MCP 外部工具（格式: serverName:toolName）
    if (toolName.includes(':') && this.mcpManager) {
      try {
        const result = await this.mcpManager.callTool(toolName, args);
        // 统一结果格式
        if (result.content) {
          return { content: result.content, isError: false };
        }
        const text = typeof result === 'string' ? result : JSON.stringify(result, null, 2);
        return { content: [{ type: 'text', text }], isError: false };
      } catch (err) {
        return {
          content: [{ type: 'text', text: `MCP 工具调用失败 (${toolName}): ${err.message}` }],
          isError: true
        };
      }
    }

    return {
      content: [{ type: 'text', text: `未知工具: ${toolName}` }],
      isError: true
    };
  }

  /**
   * 将工具调用结果格式化为工具消息，用于回传给 AI
   */
  formatToolResult(toolName, result) {
    const text = result.content?.map(c => c.text).join('\n') || '';
    return {
      role: 'tool',
      name: toolName,
      content: text
    };
  }
}

module.exports = {
  ToolService,
  LOCAL_TOOL_DEFINITIONS,
  LOCAL_TOOL_EXECUTORS
};
