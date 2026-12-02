export class SnapshotError extends Error {
  constructor(message, options = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = 'SnapshotError';
    this.code = options.code || 'error';
    this.detail = options.detail || '';
  }
}

export function errorMessage(error) {
  if (error instanceof Error) return error.message;
  return String(error);
}

export function toSnapshotError(error, fallback = '操作失败，请重试。') {
  if (error instanceof SnapshotError) return error;
  return new SnapshotError(errorMessage(error) || fallback, { cause: error });
}
