/**
 * StackChan Controller 路由
 *
 * StackChan 是独立的硬件控制模块，与 Tavily 完全无关。
 * 负责控制 StackChan 硬件的物理动作：转头、抬头/低头、表情切换。
 *
 * 架构定位（四条独立线之一）：
 *   ┌─ Tavily (搜索)
 *   ├─ Ombre MCP Client (通用外部连接)
 *   ├─ Ombre Brain (记忆层)
 *   └─ StackChan Controller (硬件控制) ← 本文件
 *
 * 控制方式：
 *   - 直接 HTTP 调用 StackChan 的 API
 *   - 或通过 MCP 工具暴露给 AI（AI 可自主控制硬件动作）
 *
 * 环境变量：
 *   STACKCHAN_BASE_URL — StackChan HTTP API 地址
 *   STACKCHAN_API_KEY  — 可选认证
 */

const express = require('express');
const router = express.Router();

const STACKCHAN_URL = process.env.STACKCHAN_BASE_URL;

/**
 * 发送控制命令到 StackChan 硬件
 */
async function sendStackChanCommand(endpoint, body = {}) {
  if (!STACKCHAN_URL) {
    throw new Error('StackChan not configured: STACKCHAN_BASE_URL is not set');
  }

  const url = `${STACKCHAN_URL.replace(/\/$/, '')}${endpoint}`;
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(process.env.STACKCHAN_API_KEY ? { 'Authorization': `Bearer ${process.env.STACKCHAN_API_KEY}` } : {})
    },
    body: JSON.stringify(body)
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`StackChan ${response.status}: ${text}`);
  }

  return await response.json().catch(() => ({ success: true }));
}

// ─── 头部控制 ────────────────────────────────────────────────

/**
 * POST /api/stackchan/head/turn
 * 控制头部水平转动
 * Body: { "angle": 90 } — 0=左, 90=中, 180=右, 或任意角度
 */
router.post('/head/turn', async (req, res, next) => {
  try {
    const { angle = 90 } = req.body;
    const result = await sendStackChanCommand('/head/turn', { angle: parseInt(angle, 10) });
    res.json({ success: true, action: 'head_turn', angle, result });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/stackchan/head/tilt
 * 控制头部俯仰（抬头/低头）
 * Body: { "angle": 90 } — 0=下, 90=中, 180=上
 */
router.post('/head/tilt', async (req, res, next) => {
  try {
    const { angle = 90 } = req.body;
    const result = await sendStackChanCommand('/head/tilt', { angle: parseInt(angle, 10) });
    res.json({ success: true, action: 'head_tilt', angle, result });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/stackchan/head/center
 * 头部回正
 */
router.post('/head/center', async (req, res, next) => {
  try {
    const result = await sendStackChanCommand('/head/center', {});
    res.json({ success: true, action: 'head_center', result });
  } catch (err) {
    next(err);
  }
});

// ─── 表情控制 ────────────────────────────────────────────────

/**
 * POST /api/stackchan/face
 * 切换表情
 * Body: { "expression": "happy|neutral|sad|surprised|angry|sleepy" }
 */
router.post('/face', async (req, res, next) => {
  try {
    const { expression = 'neutral' } = req.body;
    const validExpressions = ['happy', 'neutral', 'sad', 'surprised', 'angry', 'sleepy'];

    if (!validExpressions.includes(expression)) {
      const err = new Error(`Invalid expression. Must be one of: ${validExpressions.join(', ')}`);
      err.statusCode = 400;
      return next(err);
    }

    const result = await sendStackChanCommand('/face', { expression });
    res.json({ success: true, action: 'face_expression', expression, result });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/stackchan/face
 * 获取当前表情
 */
router.get('/face', async (req, res, next) => {
  try {
    if (!STACKCHAN_URL) {
      return res.status(503).json({ error: 'StackChan not configured' });
    }

    const response = await fetch(`${STACKCHAN_URL.replace(/\/$/, '')}/face`);
    const data = await response.json();
    res.json({ success: true, current_expression: data.expression || 'unknown' });
  } catch (err) {
    next(err);
  }
});

// ─── 复合动作 ────────────────────────────────────────────────

/**
 * POST /api/stackchan/action
 * 执行预设复合动作
 * Body: { "action": "greet|listen|think|agree|disagree|sleep|wake" }
 */
router.post('/action', async (req, res, next) => {
  try {
    const { action = 'neutral' } = req.body;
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

    // 并行发送三个命令
    const [turnResult, tiltResult, faceResult] = await Promise.all([
      sendStackChanCommand('/head/turn', { angle: cmd.turn }).catch(() => ({})),
      sendStackChanCommand('/head/tilt', { angle: cmd.tilt }).catch(() => ({})),
      sendStackChanCommand('/face', { expression: cmd.expression }).catch(() => ({}))
    ]);

    res.json({
      success: true,
      action,
      executed: cmd,
      results: { turn: turnResult, tilt: tiltResult, face: faceResult }
    });
  } catch (err) {
    next(err);
  }
});

// ─── 状态查询 ────────────────────────────────────────────────

/**
 * GET /api/stackchan/status
 * 获取 StackChan 当前状态（连接状态、角度、表情）
 */
router.get('/status', async (req, res, next) => {
  try {
    if (!STACKCHAN_URL) {
      return res.json({
        connected: false,
        message: 'STACKCHAN_BASE_URL not configured'
      });
    }

    try {
      const response = await fetch(`${STACKCHAN_URL.replace(/\/$/, '')}/status`, { timeout: 3000 });
      const data = await response.json();
      res.json({ connected: true, ...data });
    } catch {
      res.json({ connected: false, message: 'Cannot reach StackChan hardware' });
    }
  } catch (err) {
    next(err);
  }
});

module.exports = router;
