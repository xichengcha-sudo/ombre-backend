/**
 * MCP (Model Context Protocol) Client Manager
 *
 * Ombre Backend 作为 MCP 客户端，连接外部 MCP Server：
 *   - Ombre Brain（长期记忆存储/调用）
 *   - Stack Chan（外部工具/插件）
 *   - 其他兼容 MCP 的服务
 *
 * 每个外部 MCP Server 都是一个独立的 SSE 长连接。
 * 连接后自动执行 tools/list 发现可用工具，供 AI 在 function calling 中使用。
 *
 * 连接方式（在环境变量中配置）：
 *   MCP_BRAIN_URL=https://brain.ombre.ai/sse
 *   MCP_STACKCHAN_URL=https://stackchan.example.com/mcp/sse
 *
 * 也可以在运行时通过 API 动态添加 MCP 连接。
 */

// ─── MCP Client 类（单个连接）──────────────────────────────────

class MCPClient {
  /**
   * @param {string} name      — 连接名称（如 'ombre-brain'）
   * @param {string} sseUrl    — MCP Server SSE 端点地址
   * @param {Object} options   — 可选配置（headers 等）
   */
  constructor(name, sseUrl, options = {}) {
    this.name = name;
    this.sseUrl = sseUrl;
    this.headers = options.headers || {};
    this.connected = false;
    this.tools = [];           // 该 server 提供的工具列表
    this.messageEndpoint = ''; // 发送消息的 POST 地址
    this.sessionId = '';       // SSE session ID
    this.eventSource = null;   // EventSource 实例
    this.pendingRequests = new Map(); // id -> { resolve, reject }
    this.requestCounter = 0;
    this.messageBuffer = '';   // SSE 数据缓冲
    this.reconnectTimer = null;
    this.reconnectDelay = 5000; // 重连间隔(ms)
    this.heartbeatTimer = null;
  }

  /**
   * 建立 SSE 连接并初始化
   */
  async connect() {
    if (this.connected) {
      console.log(`[MCP Client][${this.name}] 已连接，跳过`);
      return;
    }

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error(`[MCP Client][${this.name}] 连接超时`));
      }, 30000);

      // 使用 EventSource 建立 SSE 连接
      const EventSource = require('eventsource');
      this.eventSource = new EventSource(this.sseUrl, {
        headers: this.headers
      });

      // 处理 endpoint 事件（server 告诉 client 消息发送地址）
      this.eventSource.addEventListener('endpoint', (event) => {
        try {
          this.messageEndpoint = decodeURIComponent(event.data);
          console.log(`[MCP Client][${this.name}] endpoint: ${this.messageEndpoint}`);
        } catch (e) {
          this.messageEndpoint = event.data;
        }
      });

      // 处理普通 data 事件（JSON-RPC 响应）
      this.eventSource.onmessage = (event) => {
        this._handleSSEMessage(event.data);
      };

      // 连接打开
      this.eventSource.onopen = async () => {
        clearTimeout(timeout);
        console.log(`[MCP Client][${this.name}] SSE 连接已建立`);

        try {
          // 发送 initialize 握手
          const initResult = await this._sendRequest('initialize', {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            clientInfo: { name: 'ombre-console', version: '1.0.0' }
          });

          // 发送 initialized 通知
          await this._sendNotification('initialized', {});

          // 获取工具列表
          const toolsResult = await this._sendRequest('tools/list', {});
          this.tools = toolsResult.tools || [];

          this.connected = true;
          console.log(`[MCP Client][${this.name}] 初始化完成，发现 ${this.tools.length} 个工具`);
          if (this.tools.length > 0) {
            console.log(`[MCP Client][${this.name}] 工具: ${this.tools.map(t => t.name).join(', ')}`);
          }

          // 启动心跳
          this._startHeartbeat();

          resolve();
        } catch (err) {
          console.error(`[MCP Client][${this.name}] 初始化失败:`, err.message);
          this.disconnect();
          reject(err);
        }
      };

      // 连接错误
      this.eventSource.onerror = (err) => {
        clearTimeout(timeout);
        console.error(`[MCP Client][${this.name}] SSE 错误:`, err.message || err);
        this.connected = false;

        // 清理 pending requests
        for (const [id, { reject }] of this.pendingRequests) {
          reject(new Error('SSE connection error'));
        }
        this.pendingRequests.clear();

        reject(err);
      };
    });
  }

  /**
   * 发送 JSON-RPC request，返回 Promise 等待 response
   */
  _sendRequest(method, params) {
    return new Promise((resolve, reject) => {
      if (!this.messageEndpoint) {
        reject(new Error('Message endpoint not available'));
        return;
      }

      const id = ++this.requestCounter;
      const payload = {
        jsonrpc: '2.0',
        id,
        method,
        params
      };

      // 注册 pending request
      const timeout = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new Error(`Request timeout: ${method}`));
      }, 30000);

      this.pendingRequests.set(id, {
        resolve: (value) => { clearTimeout(timeout); resolve(value); },
        reject: (reason) => { clearTimeout(timeout); reject(reason); }
      });

      // POST 发送消息
      fetch(this.messageEndpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...this.headers },
        body: JSON.stringify(payload)
      }).catch(err => {
        this.pendingRequests.delete(id);
        clearTimeout(timeout);
        reject(err);
      });
    });
  }

  /**
   * 发送 JSON-RPC notification（无需等待响应）
   */
  _sendNotification(method, params) {
    if (!this.messageEndpoint) return Promise.resolve();

    return fetch(this.messageEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...this.headers },
      body: JSON.stringify({
        jsonrpc: '2.0',
        method,
        params
      })
    }).catch(() => {
      // notifications 不需要处理错误
    });
  }

  /**
   * 处理 SSE 消息
   */
  _handleSSEMessage(data) {
    if (!data || data.trim() === '') return;

    // 处理 [DONE]
    if (data.trim() === '[DONE]') return;

    // 心跳
    if (data.startsWith(':')) return;

    try {
      const responses = JSON.parse(data);
      const responseList = Array.isArray(responses) ? responses : [responses];

      for (const response of responseList) {
        if (response.id !== undefined && this.pendingRequests.has(response.id)) {
          const { resolve, reject } = this.pendingRequests.get(response.id);
          this.pendingRequests.delete(response.id);

          if (response.error) {
            reject(new Error(response.error.message || 'MCP error'));
          } else {
            resolve(response.result);
          }
        }
      }
    } catch (e) {
      // 忽略无法解析的数据
    }
  }

  /**
   * 调用远程工具
   */
  async callTool(toolName, args = {}) {
    if (!this.connected) {
      throw new Error(`[MCP Client][${this.name}] 未连接`);
    }

    const result = await this._sendRequest('tools/call', {
      name: toolName,
      arguments: args
    });

    return result;
  }

  /**
   * 启动心跳保活
   */
  _startHeartbeat() {
    this.heartbeatTimer = setInterval(async () => {
      if (!this.connected) {
        clearInterval(this.heartbeatTimer);
        return;
      }
      try {
        await this._sendRequest('ping', {});
      } catch {
        // ping 失败，标记断开，触发重连
        this.connected = false;
        clearInterval(this.heartbeatTimer);
        this._scheduleReconnect();
      }
    }, 60000);
  }

  /**
   * 计划重连
   */
  _scheduleReconnect() {
    if (this.reconnectTimer) return;
    console.log(`[MCP Client][${this.name}] ${this.reconnectDelay}ms 后重连...`);
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      try {
        await this.connect();
      } catch {
        // 重连失败，指数退避
        this.reconnectDelay = Math.min(this.reconnectDelay * 2, 60000);
        this._scheduleReconnect();
      }
    }, this.reconnectDelay);
  }

  /**
   * 断开连接
   */
  disconnect() {
    this.connected = false;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.eventSource) {
      this.eventSource.close();
      this.eventSource = null;
    }
    // 清理 pending requests
    for (const [id, { reject }] of this.pendingRequests) {
      reject(new Error('Client disconnected'));
    }
    this.pendingRequests.clear();
    console.log(`[MCP Client][${this.name}] 已断开`);
  }
}

// ─── MCP Client Manager（管理所有连接）─────────────────────────

class MCPClientManager {
  constructor() {
    /** @type {Map<string, MCPClient>} */
    this.clients = new Map();
  }

  /**
   * 从环境变量自动初始化 MCP 连接
   *
   * 环境变量格式：
   *   MCP_<NAME>_URL=https://.../sse
   *   MCP_<NAME>_HEADER_X-Api-Key=...（可选）
   *
   * 例如：
   *   MCP_BRAIN_URL=https://brain.ombre.ai/sse
   *   MCP_BRAIN_HEADER_AUTHORIZATION=Bearer xxx
   */
  async initFromEnv() {
    const connections = [];

    for (const [key, value] of Object.entries(process.env)) {
      const match = key.match(/^MCP_([^_]+)_URL$/);
      if (match) {
        const name = match[1].toLowerCase();
        const url = value;

        // 收集该连接的所有 header
        const headers = {};
        const headerPrefix = `MCP_${match[1]}_HEADER_`;
        for (const [hKey, hValue] of Object.entries(process.env)) {
          if (hKey.startsWith(headerPrefix)) {
            const headerName = hKey.slice(headerPrefix.length).replace(/_/g, '-');
            headers[headerName] = hValue;
          }
        }

        connections.push({ name, url, headers });
      }
    }

    if (connections.length === 0) {
      console.log('[MCP Manager] 未配置任何 MCP 连接（环境变量 MCP_*_URL）');
      return;
    }

    console.log(`[MCP Manager] 发现 ${connections.length} 个 MCP 连接配置`);

    for (const { name, url, headers } of connections) {
      try {
        await this.addConnection(name, url, { headers });
      } catch (err) {
        console.error(`[MCP Manager] 连接 ${name} 失败:`, err.message);
        // 继续连接其他的，不阻断
      }
    }
  }

  /**
   * 手动添加 MCP 连接
   */
  async addConnection(name, url, options = {}) {
    if (this.clients.has(name)) {
      console.log(`[MCP Manager] 连接 ${name} 已存在，先断开`);
      this.clients.get(name).disconnect();
    }

    const client = new MCPClient(name, url, options);
    await client.connect();
    this.clients.set(name, client);
    return client;
  }

  /**
   * 移除 MCP 连接
   */
  removeConnection(name) {
    const client = this.clients.get(name);
    if (client) {
      client.disconnect();
      this.clients.delete(name);
    }
  }

  /**
   * 获取所有可用工具（聚合所有连接的 tools）
   *
   * 返回格式（OpenAI function calling 格式）：
   * [
   *   {
   *     type: 'function',
   *     function: {
   *       name: 'ombre-brain:save_memory',
   *       description: '...',
   *       parameters: { ... }
   *     }
   *   }
   * ]
   */
  getAllTools() {
    const tools = [];
    for (const [clientName, client] of this.clients) {
      if (!client.connected) continue;
      for (const tool of client.tools) {
        // 工具名格式: serverName:toolName，避免冲突
        const prefixedName = `${clientName}:${tool.name}`;
        tools.push({
          type: 'function',
          function: {
            name: prefixedName,
            description: `[${clientName}] ${tool.description || tool.name}`,
            parameters: tool.inputSchema || { type: 'object', properties: {} }
          }
        });
      }
    }
    return tools;
  }

  /**
   * 调用指定工具
   * @param {string} prefixedName — 格式: "serverName:toolName"
   */
  async callTool(prefixedName, args = {}) {
    const [clientName, toolName] = prefixedName.split(':');
    if (!clientName || !toolName) {
      throw new Error(`Invalid tool name: ${prefixedName} (expected "server:tool")`);
    }

    const client = this.clients.get(clientName);
    if (!client) {
      throw new Error(`MCP client not found: ${clientName}`);
    }
    if (!client.connected) {
      throw new Error(`MCP client not connected: ${clientName}`);
    }

    return await client.callTool(toolName, args);
  }

  /**
   * 获取所有连接状态
   */
  getStatus() {
    const status = {};
    for (const [name, client] of this.clients) {
      status[name] = {
        connected: client.connected,
        url: client.sseUrl,
        tools: client.tools.map(t => t.name)
      };
    }
    return status;
  }

  /**
   * 断开所有连接
   */
  disconnectAll() {
    for (const [name, client] of this.clients) {
      client.disconnect();
    }
    this.clients.clear();
  }
}

// ─── 导出 ─────────────────────────────────────────────────────

module.exports = {
  MCPClient,
  MCPClientManager
};
