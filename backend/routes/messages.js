/**
 * 消息管理路由 (Message Routes)
 *
 * 挂载在 /api/sessions/:id/messages 下，提供消息的读写功能：
 *   GET  /:id/messages  — 获取指定会话的可见消息（按 created_at 正序，包含思考链)
 *   POST /:id/messages  — 保存单条消息到指定会话（支持保存思考链)
 *
 * 使用 mergeParams: true 以获取父路由的 :id 参数
 *
 * 每条消息的结构：
 *   {
 *     id, session_id, role, content, created_at, visible,
 *     reasoning_content  ← AI 的思考过程（如 DeepSeek R1 的推理内容）
 *   }
 */

const express = require('express');
const router = express.Router({ mergeParams: true });
const supabase = require('../config/database');

/** 允许的消息角色 */
const VALID_ROLES = ['user', 'assistant', 'system', 'tool'];

/**
 * GET /api/sessions/:id/messages
 * 获取指定会话的所有可见消息（visible=true），按 created_at 正序排列
 */
router.get('/:id/messages', async (req, res, next) => {
  try {
    const sessionId = parseInt(req.params.id, 10);
    if (isNaN(sessionId)) {
      const err = new Error('Invalid session ID');
      err.statusCode = 400;
      return next(err);
    }

    const { data: messages, error } = await supabase
      .from('messages')
      .select('*')
      .eq('session_id', sessionId)
      .eq('visible', true)
      .order('created_at', { ascending: true });

    if (error) throw error;

    res.json({ data: messages || [] });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/sessions/:id/messages
 * 保存单条消息到指定会话
 * Body: { "role": "user|assistant|system|tool", "content": "消息内容" }
 */
router.post('/:id/messages', async (req, res, next) => {
  try {
    const sessionId = parseInt(req.params.id, 10);
    if (isNaN(sessionId)) {
      const err = new Error('Invalid session ID');
      err.statusCode = 400;
      return next(err);
    }

    const { role, content, reasoning_content: reasoningContent } = req.body;

    // 验证 role 字段
    if (!role || !VALID_ROLES.includes(role)) {
      const err = new Error(`Role must be one of: ${VALID_ROLES.join(', ')}`);
      err.statusCode = 400;
      return next(err);
    }

    // 验证 content 字段
    if (!content || typeof content !== 'string') {
      const err = new Error('Content is required and must be a string');
      err.statusCode = 400;
      return next(err);
    }

    // 构建插入数据（reasoning_content 可选）
    const insertData = {
      session_id: sessionId,
      role,
      content: content.trim()
    };
    if (reasoningContent && typeof reasoningContent === 'string') {
      insertData.reasoning_content = reasoningContent;
    }

    const { data: message, error } = await supabase
      .from('messages')
      .insert([insertData])
      .select()
      .single();

    if (error) throw error;

    res.status(201).json({ data: message });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
