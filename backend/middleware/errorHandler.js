/**
 * Global Error Handler Middleware
 *
 * Catches all unhandled errors from route handlers and async functions.
 * Returns structured JSON error responses.
 *
 * Error response format:
 *   { "error": "Short error name", "details": "Human-readable description" }
 */

function errorHandler(err, req, res, next) {
  // Log error details for server-side debugging
  console.error(`[ERROR] ${req.method} ${req.path}:`, err);

  // Database-related errors
  if (err.code && err.code.startsWith('PGRST')) {
    return res.status(500).json({
      error: 'Database error',
      details: err.message || 'An unexpected database error occurred'
    });
  }

  // Supabase/postgrest specific error patterns
  if (err.message && err.message.includes('fetch failed')) {
    return res.status(503).json({
      error: 'Service unavailable',
      details: 'Unable to connect to the database. Please try again later.'
    });
  }

  // AI API errors
  if (err.message && (
    err.message.includes('API') ||
    err.message.includes('timeout') ||
    err.message.includes('fetch')
  )) {
    return res.status(502).json({
      error: 'AI API error',
      details: err.message || 'Failed to communicate with AI service'
    });
  }

  // Validation errors (thrown manually in routes)
  if (err.statusCode === 400 || err.name === 'ValidationError') {
    return res.status(400).json({
      error: 'Invalid request',
      details: err.message || 'The request data is invalid'
    });
  }

  // Default: internal server error
  const statusCode = err.statusCode || err.status || 500;
  res.status(statusCode).json({
    error: err.name || 'Internal server error',
    details: err.message || 'Something went wrong on the server'
  });
}

module.exports = errorHandler;
