export class HttpJsonError extends Error {
  status: number;
  code: string;
  authRequired: boolean;
  constructor(
    message: string,
    options?: { status?: number; code?: string; authRequired?: boolean },
  );
}

export function classifyNonJsonResponse(
  response: Pick<Response, "status" | "headers"> & {
    url?: string;
    redirected?: boolean;
    type?: ResponseType;
  },
  rawText?: string,
  fallbackError?: string,
): HttpJsonError;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function readJsonResponse<T = any>(
  response: Response,
  fallbackError?: string,
): Promise<T>;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function readJsonResponseSafe<T = Record<string, any>>(
  response: Response,
  fallback?: T | null,
): Promise<T & { error?: string; code?: string }>;
