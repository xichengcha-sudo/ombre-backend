/**
 * Ombre Console Backend — Entry Point (V2.1)
 *
 * 四条独立线架构：
 *   ├─ REST API → 前端 (Kimi 生成的 React 界面)
 *   ├─ MCP Server → Cursor 等外部 AI 客户端 (SSE @ /mcp/sse)
 *   └─ MCP Client → 外部 MCP 服务
 *        ├─ Tavily (搜索代理 @ /api/search)
 *        ├─ Ombre Brain (独立记忆层)
 *        ├─ StackChan Controller (硬件控制 @ /api/stackchan)
 *        └─ 其他 MCP 插件...
 *
 * Function Calling: AI 通过 OpenAI-compatible tools 自主调用上述服务。
 */

require('dotenv').config();

const express = require('express');
const cors = require('cors');

const errorHandler = require('./middleware/errorHandler');
const { MCPSSETransport } = require('./mcp');
const { MCPClientManager } = require('./mcp/client');
const { ToolService } = require('./services/tools');
const supabase = require('./config/database');

// Route modules
// ─── 四条独立线路由 ───────────────────────────────────────────
const sessionsRouter = require('./routes/sessions');
const messagesRouter = require('./routes/messages');
const chatRouter = require('./routes/chat');
const memoriesRouter = require('./routes/memories');
const settingsRouter = require('./routes/settings');
const searchRouter = require('./routes/search');       // ① Tavily 搜索
const stackchanRouter = require('./routes/stackchan'); // ④ StackChan 硬件控制

const app = express();
const PORT = process.env.PORT || 10000;

// ─── MCP 初始化 ───────────────────────────────────────────────

// MCP Server（让别人连 Ombre）
const mcpServerTransport = new MCPSSETransport();

// MCP Client（Ombre 连外部服务：Ombre Brain, Stack Chan 等）
const mcpClientManager = new MCPClientManager();

// Tool Service（整合 MCP 工具 + 本地工具）
const toolService = new ToolService({ supabase, mcpManager: mcpClientManager });

// 将 toolService 挂载到 app.locals，供路由使用
app.locals.toolService = toolService;
app.locals.mcpClientManager = mcpClientManager;

// ─── Middleware ───────────────────────────────────────────────

app.use(cors({
  origin: '*',
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));

app.use(express.json({ limit: '10mb' }));

// ─── Routes ───────────────────────────────────────────────────

// Health check
app.get('/health', (req, res) => {
  const mcpStatus = mcpClientManager.getStatus();
  const mcpConnected = Object.values(mcpStatus).filter(s => s.connected).length;
  const mcpTotal = Object.keys(mcpStatus).length;

  res.json({
    status: 'ok',
    mcp: {
      connected: mcpConnected,
      total: mcpTotal,
      servers: mcpStatus
    }
  });
});

// ─── REST API 路由（给前端）────────────────────────────────────
app.use('/api/sessions', sessionsRouter);
app.use('/api/sessions', messagesRouter);
app.use('/api/chat', chatRouter);
app.use('/api/memories', memoriesRouter);
app.use('/api/settings', settingsRouter);
app.use('/api/search', searchRouter);       // ① Tavily 搜索
app.use('/api/stackchan', stackchanRouter); // ④ StackChan 硬件控制

// ─── MCP Server Endpoints (外部 AI 客户端连 Ombre) ────────────

app.get('/mcp/sse', async (req, res, next) => {
  try {
    await mcpServerTransport.connect(req, res);
  } catch (err) {
    next(err);
  }
});

app.post('/mcp/messages', async (req, res, next) => {
  try {
    const { sessionId } = req.query;
    if (!sessionId) {
      return res.status(400).json({ error: 'Missing sessionId query parameter' });
    }
    await mcpServerTransport.handleMessage(sessionId, req.body);
    res.status(202).json({ status: 'accepted' });
  } catch (err) {
    const statusCode = err.message?.includes('不存在') ? 400 : 500;
    res.status(statusCode).json({ error: err.message || 'MCP message handling failed' });
  }
});

// ─── MCP Management API (管理外部 MCP 连接) ──────────────────

/**
 * GET /api/mcp/status — 查看所有 MCP 连接状态
 */
app.get('/api/mcp/status', (req, res) => {
  res.json({
    data: mcpClientManager.getStatus()
  });
});

/**
 * POST /api/mcp/connect — 手动添加 MCP 连接
 * Body: { "name": "brain", "url": "https://brain.ombre.ai/sse" }
 */
app.post('/api/mcp/connect', async (req, res, next) => {
  try {
    const { name, url, headers } = req.body;
    if (!name || !url) {
      const err = new Error('name and url are required');
      err.statusCode = 400;
      return next(err);
    }
    const client = await mcpClientManager.addConnection(name, url, { headers: headers || {} });
    res.json({
      message: `MCP connection ${name} established`,
      tools: client.tools.map(t => t.name)
    });
  } catch (err) {
    next(err);
  }
});

/**
 * DELETE /api/mcp/disconnect/:name — 断开 MCP 连接
 */
app.delete('/api/mcp/disconnect/:name', (req, res) => {
  const { name } = req.params;
  mcpClientManager.removeConnection(name);
  res.json({ message: `MCP connection ${name} removed` });
});

// ─── Error Handling ───────────────────────────────────────────

app.use((req, res) => {
  res.status(404).json({ error: 'Not found', details: `Route ${req.method} ${req.path} does not exist` });
});

app.use(errorHandler);

// ─── Start Server ─────────────────────────────────────────────

async function startServer() {
  // 1. 从环境变量自动初始化 MCP 客户端连接
  try {
    await mcpClientManager.initFromEnv();
  } catch (err) {
    console.error('[MCP] 自动初始化失败:', err.message);
    // 不阻断启动
  }

  // 2. 启动 Express
  app.listen(PORT, () => {
    const mcpStatus = mcpClientManager.getStatus();
    const mcpConnected = Object.values(mcpStatus).filter(s => s.connected).length;
    const mcpTotal = Object.keys(mcpStatus).length;

    console.log(`[Ombre Backend] Server running on port ${PORT}`);
    console.log(`[Ombre Backend] Environment: ${process.env.NODE_ENV || 'development'}`);
    console.log(`[Ombre Backend] Health check: http://localhost:${PORT}/health`);

    console.log(`[Ombre Backend] ├─ REST API (→ frontend): /api/*`);
    console.log(`[Ombre Backend] ├─ MCP Server (→ Cursor/AI): /mcp/sse`);
    console.log(`[Ombre Backend] ├─ ① Tavily (search): ${process.env.TAVILY_API_KEY ? 'enabled' : 'disabled'}`);
    console.log(`[Ombre Backend] ├─ ② Ombre MCP Client: ${mcpConnected}/${mcpTotal} connected ${mcpTotal > 0 ? `(${Object.keys(mcpStatus).join(', ')})` : ''}`);
    console.log(`[Ombre Backend] ├─ ③ Ombre Brain (memory): ${mcpStatus.brain?.connected ? 'connected via MCP' : 'local DB fallback'}`);
    console.log(`[Ombre Backend] ├─ ④ StackChan (hardware): ${process.env.STACKCHAN_BASE_URL ? 'enabled (' + process.env.STACKCHAN_BASE_URL + ')' : 'disabled'}`);
    console.log(`[Ombre Backend] ├─ Reasoning chain: enabled`);
    console.log(`[Ombre Backend] └─ Function Calling: ${toolService.hasTools() ? 'enabled (' + toolService.getAllToolDefinitions().map(t => t.function.name).join(', ') + ')' : 'disabled'}`);
  });
}

startServer().catch(err => {
  console.error('[FATAL] Failed to start server:', err);
  process.exit(1);
});

module.exports = app;
