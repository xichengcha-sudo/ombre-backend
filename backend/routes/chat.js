/**
 * 核心对话路由 (Chat Route) — V2
 *
 * 集成 Function Calling（工具调用）：
 *   - 自动发现 MCP 外部工具 + 本地工具
 *   - AI 自主决定何时调用工具（搜索、存记忆、查记忆等）
 *   - 支持 Tavily 自主检索
 *   - 支持 Ombre Brain 长期记忆
 *
 * Function Calling 流程：
 *   1. 组装上下文 + 工具列表 → AI
 *   2. AI 返回 tool_calls → 后端执行工具
 *   3. 工具结果回传 AI → AI 生成最终回复
 *   4. 返回前端
 */

const express = require('express');
const router = express.Router();
const supabase = require('../config/database');
const { ToolService } = require('../services/tools');

// ─── 工具函数 ─────────────────────────────────────────────────

function estimateTokens(text) {
  if (!text) return 0;
  const chineseChars = (text.match(/[\u4e00-\u9fff]/g) || []).length;
  const otherChars = text.length - chineseChars;
  return Math.ceil(chineseChars + otherChars / 3);
}

function getModelConfig(model) {
  if (typeof model !== 'string') {
    return {
      baseUrl: process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1',
      apiKey: process.env.OPENROUTER_API_KEY,
      modelName: model || 'anthropic/claude-3.5-sonnet'
    };
  }
  if (model.startsWith('deepseek/')) {
    return {
      baseUrl: process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com/v1',
      apiKey: process.env.DEEPSEEK_API_KEY,
      modelName: model.replace('deepseek/', '')
    };
  }
  return {
    baseUrl: process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1',
    apiKey: process.env.OPENROUTER_API_KEY,
    modelName: model
  };
}

function getCompressConfig() {
  return {
    baseUrl: process.env.COMPRESS_BASE_URL || process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com/v1',
    apiKey: process.env.COMPRESS_API_KEY || process.env.DEEPSEEK_API_KEY,
    modelName: process.env.COMPRESS_MODEL || 'deepseek-chat'
  };
}

async function callAIAPI(config, messages, stream, options = {}) {
  const { baseUrl, apiKey, modelName } = config;
  if (!apiKey) throw new Error(`API key not configured for model "${modelName}"`);

  const url = `${baseUrl.replace(/\/$/, '')}/chat/completions`;
  const headers = {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${apiKey}`
  };
  if (baseUrl.includes('openrouter')) {
    headers['HTTP-Referer'] = process.env.APP_URL || 'https://ombre-console.app';
    headers['X-Title'] = 'Ombre Console';
  }

  const body = {
    model: modelName,
    messages,
    stream: !!stream,
    temperature: options.temperature ?? 0.7,
    max_tokens: options.max_tokens ?? 4096
  };

  // 如果提供了工具列表，加入请求
  if (options.tools && options.tools.length > 0) {
    body.tools = options.tools;
    body.tool_choice = options.tool_choice || 'auto';
  }

  const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });

  if (!response.ok) {
    let errorDetails;
    try {
      const errorData = await response.json();
      errorDetails = errorData.error?.message || JSON.stringify(errorData);
    } catch { errorDetails = `HTTP ${response.status}: ${response.statusText}`; }
    throw new Error(`AI API error: ${errorDetails}`);
  }
  return response;
}

// ─── 记忆压缩 ─────────────────────────────────────────────────

async function compressMemory(sessionId, settings) {
  try {
    const { data: allMessages, error: fetchError } = await supabase
      .from('messages').select('*').eq('session_id', sessionId).eq('visible', true).order('created_at', { ascending: true });
    if (fetchError || !allMessages?.length) return;

    const totalTokens = allMessages.reduce((sum, m) => sum + estimateTokens(m.content), 0);
    const threshold = settings.compress_threshold || 4000;
    if (totalTokens <= threshold) return;

    const keepRounds = settings.compress_keep_rounds || 6;
    const totalRounds = Math.floor(allMessages.length / 2);
    const compressRounds = totalRounds - keepRounds;
    if (compressRounds <= 0) return;

    const messagesToCompress = allMessages.slice(0, compressRounds * 2);
    const messageIdsToCompress = messagesToCompress.map(m => m.id);

    const conversationText = messagesToCompress
      .map(m => `${m.role === 'user' ? 'User' : m.role === 'assistant' ? 'Assistant' : m.role}: ${m.content}`)
      .join('\n\n');

    const compressConfig = getCompressConfig();
    const response = await callAIAPI(compressConfig, [
      { role: 'system', content: '你是一个对话摘要助手。将以下对话压缩成简洁摘要，保留关键信息。用中文输出。' },
      { role: 'user', content: `请将以下对话内容压缩成一段简洁的摘要，保留关键信息：\n\n${conversationText}` }
    ], false, { temperature: 0.3, max_tokens: 500 });

    const result = await response.json();
    const summary = result.choices?.[0]?.message?.content?.trim();
    if (!summary) return;

    await supabase.from('memories').insert([{
      summary, conversation_id: String(sessionId),
      metadata: { compressed_at: new Date().toISOString(), original_rounds: compressRounds }
    }]);
    await supabase.from('messages').update({ visible: false }).in('id', messageIdsToCompress);

    console.log(`[Memory Compress] Session ${sessionId}: compressed ${compressRounds} rounds`);
  } catch (err) {
    console.log('[Memory Compress] Error (non-critical):', err.message);
  }
}

// ─── Function Calling 核心逻辑 ────────────────────────────────

/**
 * 执行 Function Calling 流程
 *
 * @param {Object} modelConfig   — AI API 配置
 * @param {Array}  messages      — 当前对话上下文
 * @param {Object} options       — { temperature, max_tokens, toolService }
 * @param {boolean} useStream    — 最终回复是否流式
 * @returns {Object}             — { hasToolCalls, assistantContent, reasoningContent, toolResults }
 */
async function runFunctionCalling(modelConfig, messages, options, useStream) {
  const { toolService, temperature, max_tokens } = options;
  const MAX_TOOL_ROUNDS = 3; // 最多工具调用轮数，防止循环

  let currentMessages = [...messages];
  let assistantContent = '';
  let reasoningContent = '';
  let toolResults = [];
  let toolRounds = 0;

  // 第一轮：非流式调用，检查是否需要工具
  while (toolRounds < MAX_TOOL_ROUNDS) {
    const tools = toolService ? toolService.getAllToolDefinitions() : [];

    const response = await callAIAPI(modelConfig, currentMessages, false, {
      temperature,
      max_tokens,
      tools: tools.length > 0 ? tools : undefined,
      tool_choice: tools.length > 0 ? 'auto' : undefined
    });

    const data = await response.json();
    const choice = data.choices?.[0];
    const message = choice?.message;

    // 提取 reasoning_content（如果模型支持）
    if (message?.reasoning_content) {
      reasoningContent += message.reasoning_content;
    }

    // 检查是否有 tool_calls
    const toolCalls = message?.tool_calls;
    if (toolCalls && toolCalls.length > 0) {
      toolRounds++;
      console.log(`[Function Calling] 第 ${toolRounds} 轮: AI 请求 ${toolCalls.length} 个工具调用`);

      // 将 AI 的 assistant 消息（含 tool_calls）加入上下文
      currentMessages.push({
        role: 'assistant',
        content: message.content || '',
        tool_calls: toolCalls
      });

      // 执行每个工具调用
      for (const toolCall of toolCalls) {
        const toolName = toolCall.function?.name;
        let toolArgs = {};
        try {
          toolArgs = JSON.parse(toolCall.function?.arguments || '{}');
        } catch { /* ignore parse error */ }

        const toolCallId = toolCall.id;

        let result;
        if (toolService) {
          result = await toolService.executeTool(toolName, toolArgs);
        } else {
          result = { content: [{ type: 'text', text: '工具服务未配置' }], isError: true };
        }

        const resultText = result.content?.map(c => c.text).join('\n') || '';
        toolResults.push({ name: toolName, args: toolArgs, result: resultText });

        // 将工具结果作为 tool 消息加入上下文
        currentMessages.push({
          role: 'tool',
          tool_call_id: toolCallId,
          content: resultText
        });
      }

      // 继续循环，让 AI 基于工具结果生成最终回复
      continue;
    }

    // 没有 tool_calls，AI 生成了最终回复
    assistantContent = message?.content || '';

    // 如果有 reasoning_content 但不在 content 中，需要单独处理
    // 某些模型会在单独的字段中返回
    if (!reasoningContent && message?.reasoning_content) {
      reasoningContent = message.reasoning_content;
    }

    // 如果需要流式输出最终回复，进行第二次流式调用
    if (useStream && assistantContent) {
      // 将最终 assistant 回复也加入上下文（用于后续流式调用的一致性）
      // 但为了简化，直接返回 content，让外层处理流式
      return {
        hasToolCalls: toolResults.length > 0,
        assistantContent,
        reasoningContent,
        toolResults,
        streamMessages: currentMessages // 用于二次流式调用
      };
    }

    return {
      hasToolCalls: toolResults.length > 0,
      assistantContent,
      reasoningContent,
      toolResults
    };
  }

  // 超过最大轮数，返回最后的内容
  return {
    hasToolCalls: toolResults.length > 0,
    assistantContent: '工具调用次数过多，请简化您的请求。',
    reasoningContent,
    toolResults
  };
}

/**
 * 流式输出最终回复（在 Function Calling 之后）
 */
async function streamFinalResponse(modelConfig, messages, options, res, onComplete) {
  const { temperature, max_tokens } = options;

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');

  let assistantContent = '';
  let reasoningContent = '';

  try {
    const apiResponse = await callAIAPI(modelConfig, messages, true, {
      temperature,
      max_tokens
    });

    const reader = apiResponse.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop();

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith('data: ')) continue;

        const dataStr = trimmed.slice(6);
        if (dataStr === '[DONE]') break;

        try {
          const data = JSON.parse(dataStr);
          const delta = data.choices?.[0]?.delta;
          if (!delta) continue;

          if (delta.content) {
            assistantContent += delta.content;
            res.write(`data: ${JSON.stringify({ content: delta.content })}\n\n`);
          }
          if (delta.reasoning_content) {
            reasoningContent += delta.reasoning_content;
            res.write(`data: ${JSON.stringify({ reasoning_content: delta.reasoning_content })}\n\n`);
          }
        } catch { /* ignore parse error */ }
      }
    }

    reader.releaseLock();
    res.write('data: [DONE]\n\n');
    res.end();

    if (onComplete) onComplete(assistantContent, reasoningContent);
  } catch (err) {
    console.error('[Chat Stream Error]', err.message);
    try {
      res.write(`event: error\ndata: ${JSON.stringify({ error: err.message })}\n\n`);
      res.end();
    } catch { /* ignore */ }
    if (onComplete) onComplete(assistantContent, reasoningContent);
  }
}

// ─── 主路由 ───────────────────────────────────────────────────

router.post('/', async (req, res, next) => {
  let assistantContent = '';
  let reasoningContent = '';
  let responseEnded = false;

  try {
    const { session_id: sessionId, message, model, stream } = req.body;

    // ── 参数验证 ──
    if (!sessionId || isNaN(parseInt(sessionId, 10))) {
      const err = new Error('session_id is required and must be a number');
      err.statusCode = 400;
      return next(err);
    }
    if (!message || typeof message !== 'string' || !message.trim()) {
      const err = new Error('message is required and must be a non-empty string');
      err.statusCode = 400;
      return next(err);
    }

    const sessionIdNum = parseInt(sessionId, 10);
    const userMessage = message.trim();
    const useStream = stream !== false;
    const modelConfig = getModelConfig(model);

    // ── 1. 保存用户消息 ──
    const { error: insertUserError } = await supabase
      .from('messages').insert([{ session_id: sessionIdNum, role: 'user', content: userMessage }]);
    if (insertUserError) throw insertUserError;

    // ── 2. 加载历史消息、记忆、设置 ──
    const [{ data: historyMessages }, { data: memories }, { data: settings }] = await Promise.all([
      supabase.from('messages').select('*').eq('session_id', sessionIdNum).eq('visible', true).order('created_at', { ascending: true }),
      supabase.from('memories').select('*').order('timestamp', { ascending: true }),
      supabase.from('settings').select('*').eq('id', 1).single()
    ]);
    if (!settings) throw new Error('Settings not found');

    // ── 3. 初始化 ToolService ──
    const toolService = req.app.locals.toolService || null;

    // ── 4. 组装 OpenAI 格式的 messages 数组 ──
    const apiMessages = [];

    // 系统提示词（注入可用工具说明）
    // 四条独立线：Tavily、Ombre Brain、StackChan、其他 MCP 插件
    let systemPrompt = settings.system_prompt || '你是 Ombre Console 的 AI 助手。';
    if (toolService && toolService.hasTools()) {
      systemPrompt += '\n\n你可以使用以下工具来帮助用户：\n';
      systemPrompt += '- tavily_search: 搜索网络信息（当你需要实时数据、新闻、或超出知识范围的信息时使用）\n';
      systemPrompt += '- brain_save_memory: 保存重要信息到 Ombre Brain 长期记忆（当用户提到个人信息、偏好、重要事件时使用）\n';
      systemPrompt += '- brain_query_memory: 查询 Ombre Brain 长期记忆（在回复前，如果你想确认用户之前提到的相关信息时使用）\n';
      systemPrompt += '- stackchan_action: 控制 StackChan 硬件做动作（greet打招呼/listen倾听/think思考/agree同意/disagree不同意，用于增强互动感）\n';
      systemPrompt += '\n使用工具时，请直接调用，不需要询问用户是否同意。优先在回复前查询记忆，在了解重要信息后保存记忆。';
    }
    apiMessages.push({ role: 'system', content: systemPrompt });

    // 记忆摘要
    if (memories?.length > 0) {
      const summaries = memories.map(m => m.summary).join('\n---\n');
      apiMessages.push({ role: 'system', content: `历史对话记忆摘要：\n${summaries}` });
    }

    // 历史消息
    (historyMessages || []).forEach(m => {
      apiMessages.push({ role: m.role, content: m.content });
    });

    // 用户新消息
    apiMessages.push({ role: 'user', content: userMessage });

    // ── 5. Function Calling 流程 ──
    const fcOptions = {
      toolService,
      temperature: parseFloat(settings.temperature) || 0.7,
      max_tokens: parseInt(settings.max_reply_tokens, 10) || 4096
    };

    const fcResult = await runFunctionCalling(modelConfig, apiMessages, fcOptions, useStream);

    assistantContent = fcResult.assistantContent;
    reasoningContent = fcResult.reasoningContent;

    // ── 6. 保存 AI 回复 ──
    if (assistantContent?.trim()) {
      await supabase.from('messages').insert([{
        session_id: sessionIdNum,
        role: 'assistant',
        content: assistantContent,
        reasoning_content: reasoningContent || null
      }]);
    }

    // ── 7. 记忆压缩检查（后台异步）─
    compressMemory(sessionIdNum, settings);

    // ── 8. 返回响应 ──
    if (useStream) {
      // 如果经历了工具调用，需要重新流式输出
      if (fcResult.hasToolCalls && fcResult.streamMessages) {
        // 将最终 assistant 回复加入上下文后进行流式调用
        const streamMessages = [...fcResult.streamMessages];
        // 添加 assistant 的初步回复作为上下文
        if (assistantContent) {
          // 不重复添加，直接流式输出 content
          res.setHeader('Content-Type', 'text/event-stream');
          res.setHeader('Cache-Control', 'no-cache');
          res.setHeader('Connection', 'keep-alive');

          // 分词流式输出（模拟 SSE）
          const chunks = assistantContent.split(/([\u4e00-\u9fff]|\s+|[.,!?;])/g).filter(Boolean);
          for (const chunk of chunks) {
            res.write(`data: ${JSON.stringify({ content: chunk })}\n\n`);
            await new Promise(r => setTimeout(r, 10)); // 小延迟模拟打字效果
          }

          if (reasoningContent) {
            res.write(`data: ${JSON.stringify({ reasoning_content: reasoningContent })}\n\n`);
          }

          res.write('data: [DONE]\n\n');
          res.end();
        } else {
          res.json({ content: '', reasoning_content: null });
        }
      } else {
        // 无工具调用，直接流式
        await streamFinalResponse(modelConfig, apiMessages, fcOptions, res,
          async (finalContent, finalReasoning) => {
            assistantContent = finalContent;
            reasoningContent = finalReasoning;
            if (finalContent?.trim()) {
              await supabase.from('messages').insert([{
                session_id: sessionIdNum,
                role: 'assistant',
                content: finalContent,
                reasoning_content: finalReasoning || null
              }]);
            }
          }
        );
      }
    } else {
      // 非流式模式
      res.json({
        content: assistantContent,
        reasoning_content: reasoningContent || null,
        tool_calls: fcResult.toolResults.length > 0 ? fcResult.toolResults : undefined
      });
    }
  } catch (err) {
    if (res.headersSent && !responseEnded) {
      responseEnded = true;
      try {
        res.write(`event: error\ndata: ${JSON.stringify({ error: err.message })}\n\n`);
        res.end();
      } catch { /* ignore */ }
      return;
    }
    next(err);
  }
});

module.exports = router;
