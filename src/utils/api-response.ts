// Helpers for the standard success/error response envelope. See docs/08 §1.

import type { Response } from 'express';

export interface PaginationMeta {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  // Admin listing queue tab badges (docs/08 §6.7)
  statusCounts?: Record<string, number>;
}

export interface ApiSuccessResponse<T = unknown> {
  success: true;
  message: string;
  data?: T;
  meta?: PaginationMeta;
}

export interface ApiFieldError {
  field: string;
  message: string;
}

export interface ApiErrorResponse {
  success: false;
  message: string;
  errors?: ApiFieldError[];
}

export function sendResponse<T>(
  res: Response,
  statusCode: number,
  message: string,
  data?: T,
  meta?: PaginationMeta,
): void {
  const body: ApiSuccessResponse<T> = { success: true, message };

  if (data !== undefined) {
    body.data = data;
  }
  if (meta !== undefined) {
    body.meta = meta;
  }

  res.status(statusCode).json(body);
}
