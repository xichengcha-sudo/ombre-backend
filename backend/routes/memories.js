/**
 * 记忆管理路由 (Memory Routes)
 *
 * 提供记忆摘要的读写功能（全局共享）：
 *   GET  /  — 获取所有记忆摘要（按 timestamp 倒序）
 *   POST /  — 保存新的记忆摘要
 */

const express = require('express');
const router = express.Router();
const supabase = require('../config/database');

/**
 * GET /api/memories
 * 获取所有记忆摘要，按 timestamp 倒序排列
 */
router.get('/', async (req, res, next) => {
  try {
    const { data: memories, error } = await supabase
      .from('memories')
      .select('*')
      .order('timestamp', { ascending: false });

    if (error) throw error;

    res.json({ data: memories || [] });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/memories
 * 保存新的记忆摘要
 * Body: { "summary": "摘要内容", "conversation_id": "可选的会话ID" }
 */
router.post('/', async (req, res, next) => {
  try {
    const { summary, conversation_id: conversationId } = req.body;

    // 验证 summary 字段
    if (!summary || typeof summary !== 'string' || !summary.trim()) {
      const err = new Error('summary is required and must be a non-empty string');
      err.statusCode = 400;
      return next(err);
    }

    const { data: memory, error } = await supabase
      .from('memories')
      .insert([{
        summary: summary.trim(),
        conversation_id: conversationId || null
      }])
      .select()
      .single();

    if (error) throw error;

    res.status(201).json({ data: memory });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
