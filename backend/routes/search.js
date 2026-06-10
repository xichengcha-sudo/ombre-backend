/**
 * Tavily 搜索路由 (Search Route)
 *
 * 代理 Tavily AI 搜索引擎，让前端可以直接调用：
 *   POST /api/search  — 执行搜索
 *
 * Tavily 是一个专为 AI 应用设计的搜索引擎，返回结构化结果
 * 包含 AI 生成的答案摘要和相关网页内容。
 *
 * 为什么走后端代理：
 *   - 保护 API Key 不暴露给前端
 *   - 可以统一处理错误和限流
 *   - 未来可以缓存搜索结果
 *
 * 环境变量：
 *   TAVILY_API_KEY — Tavily API Key (https://tavily.com)
 */

const express = require('express');
const router = express.Router();

/**
 * POST /api/search
 *
 * Body: {
 *   "query": "搜索关键词",
 *   "max_results": 5,         // 可选，1-10，默认5
 *   "search_depth": "basic",  // 可选，basic 或 advanced
 *   "include_answer": true    // 可选，是否包含 AI 生成的答案摘要
 * }
 *
 * Response: {
 *   "query": "搜索关键词",
 *   "answer": "AI生成的答案摘要",
 *   "results": [
 *     { "title": "...", "url": "...", "content": "..." }
 *   ]
 * }
 */
router.post('/', async (req, res, next) => {
  try {
    const apiKey = process.env.TAVILY_API_KEY;
    if (!apiKey) {
      return res.status(503).json({
        error: 'Tavily not configured',
        details: 'TAVILY_API_KEY 环境变量未设置。请在 Render 后台添加。'
      });
    }

    const {
      query,
      max_results: maxResults = 5,
      search_depth: searchDepth = 'basic',
      include_answer: includeAnswer = true
    } = req.body;

    // 验证 query
    if (!query || typeof query !== 'string' || !query.trim()) {
      const err = new Error('query is required and must be a non-empty string');
      err.statusCode = 400;
      return next(err);
    }

    // 调用 Tavily API
    const response = await fetch('https://api.tavily.com/search', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        query: query.trim(),
        max_results: Math.min(Math.max(1, parseInt(maxResults) || 5), 10),
        search_depth: ['basic', 'advanced'].includes(searchDepth) ? searchDepth : 'basic',
        include_answer: !!includeAnswer,
        include_images: false,
        include_raw_content: false
      })
    });

    if (!response.ok) {
      let errorDetails;
      try {
        const errorData = await response.json();
        errorDetails = errorData.detail || JSON.stringify(errorData);
      } catch {
        errorDetails = `HTTP ${response.status}: ${response.statusText}`;
      }
      throw new Error(`Tavily API error: ${errorDetails}`);
    }

    const data = await response.json();

    // 格式化返回
    res.json({
      query: data.query || query.trim(),
      answer: data.answer || null,
      results: (data.results || []).map(r => ({
        title: r.title || '',
        url: r.url || '',
        content: r.content || '',
        score: r.score || 0
      })),
      response_time: data.response_time || null
    });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/search
 *
 * 简化版搜索，通过 query 参数直接搜索
 * Example: GET /api/search?q=OpenAI&max_results=3
 */
router.get('/', async (req, res, next) => {
  try {
    const { q, max_results, search_depth } = req.query;

    if (!q || !String(q).trim()) {
      return res.status(400).json({ error: 'Missing q query parameter' });
    }

    // 转发到 POST handler
    req.body = {
      query: String(q).trim(),
      max_results: max_results ? parseInt(max_results, 10) : 5,
      search_depth: search_depth || 'basic'
    };

    // 直接调用而不是走 router，避免中间件问题
    const apiKey = process.env.TAVILY_API_KEY;
    if (!apiKey) {
      return res.status(503).json({
        error: 'Tavily not configured',
        details: 'TAVILY_API_KEY 环境变量未设置。'
      });
    }

    const response = await fetch('https://api.tavily.com/search', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        query: String(q).trim(),
        max_results: Math.min(Math.max(1, parseInt(max_results) || 5), 10),
        search_depth: ['basic', 'advanced'].includes(search_depth) ? search_depth : 'basic',
        include_answer: true,
        include_images: false
      })
    });

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`Tavily API error: ${errText}`);
    }

    const data = await response.json();
    res.json({
      query: data.query || String(q).trim(),
      answer: data.answer || null,
      results: (data.results || []).map(r => ({
        title: r.title || '',
        url: r.url || '',
        content: r.content || '',
        score: r.score || 0
      }))
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
