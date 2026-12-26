export class AppError extends Error {
  constructor(status, code, message, details = undefined) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const badRequest = (message, details, code = 'VALIDATION_ERROR') =>
  new AppError(400, code, message, details);

export const unauthorized = (message = 'Authentication required', code = 'UNAUTHORIZED') =>
  new AppError(401, code, message);

export const forbidden = (message = 'You are not allowed to perform this action', code = 'FORBIDDEN') =>
  new AppError(403, code, message);

export const notFound = (message = 'Resource not found', code = 'NOT_FOUND') =>
  new AppError(404, code, message);

export const conflict = (code, message, details) =>
  new AppError(409, code, message, details);

export function errorHandler(err, req, res, _next) {
  let status = 500;
  let code = 'INTERNAL_ERROR';
  let message = 'An unexpected error occurred';
  let details;

  if (err instanceof AppError) {
    status = err.status;
    code = err.code;
    message = err.message;
    details = err.details;
  } else if (err?.type === 'entity.parse.failed' || err instanceof SyntaxError) {
    status = 400;
    code = 'INVALID_JSON';
    message = 'Malformed JSON body';
  } else if (err?.name === 'ZodError' || err?.issues) {
    status = 400;
    code = 'VALIDATION_ERROR';
    message = 'Request validation failed';
    details = err.issues.map((i) => ({
      path: Array.isArray(i.path) ? i.path.join('.') : String(i.path ?? ''),
      message: i.message,
    }));
  } else if (err?.code === 'SQLITE_CONSTRAINT_UNIQUE' || err?.code === 'SQLITE_CONSTRAINT_PRIMARYKEY') {
    status = 409;
    code = 'CONFLICT';
    message = 'Resource already exists';
  }

  if (status >= 500) {
    console.error('[error]', req.method, req.originalUrl, err);
  }

  const body = { error: { code, message } };
  if (details !== undefined) body.error.details = details;
  if (req.requestId) body.request_id = req.requestId;
  res.status(status).json(body);
}

export function notFoundHandler(req, _res, next) {
  next(notFound(`Route ${req.method} ${req.path} does not exist`, 'ROUTE_NOT_FOUND'));
}
