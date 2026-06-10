/**
 * 系统设置路由 (Settings Routes)
 *
 * 管理系统全局配置（全局唯一，始终操作 id=1 的行）：
 *   GET /  — 获取系统设置
 *   PUT /  — 更新系统设置
 *
 * 允许更新的字段（白名单）：
 *   - system_prompt
 *   - temperature
 *   - max_context_rounds
 *   - compress_threshold
 *   - compress_keep_rounds
 *   - max_reply_tokens
 */

const express = require('express');
const router = express.Router();
const supabase = require('../config/database');

/** 允许客户端更新的字段白名单 */
const ALLOWED_FIELDS = [
  'system_prompt',
  'temperature',
  'max_context_rounds',
  'compress_threshold',
  'compress_keep_rounds',
  'max_reply_tokens'
];

/**
 * GET /api/settings
 * 获取系统设置（id=1 的单行配置）
 * 如果设置不存在，自动创建默认设置
 */
router.get('/', async (req, res, next) => {
  try {
    let { data: settings, error } = await supabase
      .from('settings')
      .select('*')
      .eq('id', 1)
      .single();

    if (error) {
      // 如果是因为没有数据导致的错误，自动创建默认设置
      if (error.code === 'PGRST116') {
        const { data: newSettings, error: insertError } = await supabase
          .from('settings')
          .insert([{ id: 1 }])
          .select()
          .single();

        if (insertError) throw insertError;
        settings = newSettings;
      } else {
        throw error;
      }
    }

    res.json({ data: settings });
  } catch (err) {
    next(err);
  }
});

/**
 * PUT /api/settings
 * 更新系统设置（只更新白名单中的字段）
 * Body: 包含要更新的字段，例如 { "temperature": 0.5, "system_prompt": "新提示词" }
 */
router.put('/', async (req, res, next) => {
  try {
    // 只提取白名单中的字段
    const updateData = {};
    for (const field of ALLOWED_FIELDS) {
      if (req.body[field] !== undefined) {
        updateData[field] = req.body[field];
      }
    }

    // 如果没有有效字段可更新
    if (Object.keys(updateData).length === 0) {
      const err = new Error(`No valid fields to update. Allowed fields: ${ALLOWED_FIELDS.join(', ')}`);
      err.statusCode = 400;
      return next(err);
    }

    // 自动更新 updated_at
    updateData.updated_at = new Date();

    const { data: settings, error } = await supabase
      .from('settings')
      .update(updateData)
      .eq('id', 1)
      .select()
      .single();

    if (error) throw error;

    res.json({ data: settings });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
