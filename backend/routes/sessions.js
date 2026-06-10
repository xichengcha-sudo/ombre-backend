/**
 * 会话管理路由 (Session Routes)
 *
 * 提供会话的增删改查功能：
 *   GET    /           — 获取所有会话列表（按 updated_at 倒序）
 *   POST   /           — 创建新会话
 *   PUT    /:id        — 重命名会话
 *   DELETE /:id        — 删除会话（级联删除消息由数据库外键处理）
 */

const express = require('express');
const router = express.Router();
const supabase = require('../config/database');

/**
 * GET /api/sessions
 * 获取所有会话列表，按 updated_at 倒序排列
 */
router.get('/', async (req, res, next) => {
  try {
    const { data: sessions, error } = await supabase
      .from('sessions')
      .select('*')
      .order('updated_at', { ascending: false });

    if (error) throw error;

    res.json({ data: sessions || [] });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/sessions
 * 创建新会话
 * Body: { "name": "会话名" }
 */
router.post('/', async (req, res, next) => {
  try {
    const { name } = req.body;
    const sessionName = (name && name.trim()) ? name.trim() : '新会话';

    const { data: session, error } = await supabase
      .from('sessions')
      .insert([{ name: sessionName }])
      .select()
      .single();

    if (error) throw error;

    res.status(201).json({ data: session });
  } catch (err) {
    next(err);
  }
});

/**
 * PUT /api/sessions/:id
 * 重命名会话
 * Body: { "name": "新名称" }
 */
router.put('/:id', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) {
      const err = new Error('Invalid session ID');
      err.statusCode = 400;
      return next(err);
    }

    const { name } = req.body;
    if (!name || !name.trim()) {
      const err = new Error('Session name is required');
      err.statusCode = 400;
      return next(err);
    }

    const { data: session, error } = await supabase
      .from('sessions')
      .update({ name: name.trim(), updated_at: new Date() })
      .eq('id', id)
      .select()
      .single();

    if (error) throw error;

    res.json({ data: session });
  } catch (err) {
    next(err);
  }
});

/**
 * DELETE /api/sessions/:id
 * 删除会话（messages 表通过外键 ON DELETE CASCADE 自动级联删除）
 */
router.delete('/:id', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) {
      const err = new Error('Invalid session ID');
      err.statusCode = 400;
      return next(err);
    }

    const { error } = await supabase
      .from('sessions')
      .delete()
      .eq('id', id);

    if (error) throw error;

    res.json({ message: 'Session deleted' });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
