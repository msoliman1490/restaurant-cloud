
export class ApiError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
    public readonly details?: unknown
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export class UnauthorizedError extends ApiError {
  constructor(message = 'جلسة المستخدم منتهية أو غير مصرح بها. يرجى تسجيل الدخول مجدداً.') {
    super(401, message);
    this.name = 'UnauthorizedError';
  }
}

export class ForbiddenError extends ApiError {
  constructor(message = 'ليس لديك الصلاحيات الكافية للوصول إلى هذا المورد أو الباقة.') {
    super(403, message);
    this.name = 'ForbiddenError';
  }
}

export interface ApiRequestOptions extends RequestInit {
  idempotencyKey?: string;
}

export function generateIdempotencyKey(prefix = 'rc'): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

type UnauthorizedHandler = () => void;

class ApiClient {
  private token: string | null = null;
  private onUnauthorized: UnauthorizedHandler | null = null;
  private readonly baseUrl: string;

  constructor() {
    // Uses same-origin /api/v1 by default to benefit from Cloudflare reverse proxy / Vite proxy
    const envUrl = (import.meta as any).env?.VITE_API_URL;
    this.baseUrl = envUrl ? `${envUrl}/api/v1` : '/api/v1';
  }

  setToken(token: string | null) {
    this.token = token;
  }

  setOnUnauthorized(handler: UnauthorizedHandler | null) {
    this.onUnauthorized = handler;
  }

  async request<T>(
    endpoint: string,
    options: ApiRequestOptions = {},
    timeoutMs = 15000
  ): Promise<T> {
    const { idempotencyKey, ...fetchOptions } = options;
    const stripped = endpoint.replace(/^\/api\/v1(?=\/|$)/, '');
    const cleanEndpoint = stripped.startsWith('/') ? stripped : `/${stripped}`;
    const url = `${this.baseUrl}${cleanEndpoint}`;

    const headers = new Headers(fetchOptions.headers || {});
    headers.set('Accept', 'application/json');

    if (fetchOptions.body !== undefined && !(fetchOptions.body instanceof FormData)) {
      headers.set('Content-Type', 'application/json');
    }

    if (idempotencyKey && !headers.has('Idempotency-Key')) {
      headers.set('Idempotency-Key', idempotencyKey);
    }

    if (this.token) {
      headers.set('Authorization', `Bearer ${this.token}`);
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(url, {
        ...fetchOptions,
        headers,
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      // Handle 401 Unauthorized
      if (response.status === 401) {
        if (cleanEndpoint === '/auth/login') {
          let errorMsg = 'البريد الإلكتروني أو كلمة المرور غير صحيحة.';
          try {
            const errJson = await response.json();
            if (errJson.error?.message) {
              const msg = Array.isArray(errJson.error.message)
                ? errJson.error.message.join('، ')
                : errJson.error.message;
              if (msg === 'Invalid email or password') {
                errorMsg = 'البريد الإلكتروني أو كلمة المرور غير صحيحة.';
              } else {
                errorMsg = msg;
              }
            } else if (errJson.message) {
              errorMsg = errJson.message;
            }
          } catch {
            // Fallback to errorMsg
          }
          throw new ApiError(401, errorMsg);
        }

        if (this.onUnauthorized) {
          this.onUnauthorized();
        }
        throw new UnauthorizedError();
      }

      // Handle 403 Forbidden (supports GlobalExceptionFilter { error: { message } } and flat { message })
      if (response.status === 403) {
        let errorMsg = 'غير مصرح بالوصول إلى هذه البيانات أو الخاصية.';
        try {
          const errJson = await response.json();
          const nested = errJson?.error?.message;
          if (nested) {
            errorMsg = Array.isArray(nested) ? nested.join('، ') : String(nested);
          } else if (errJson?.message) {
            errorMsg = Array.isArray(errJson.message) ? errJson.message.join('، ') : String(errJson.message);
          }
        } catch {
          // Fallback
        }
        throw new ForbiddenError(errorMsg);
      }

      // Handle 204 No Content cleanly
      if (response.status === 204) {
        return undefined as T;
      }

      // Parse JSON body
      let json: any;
      try {
        json = await response.json();
      } catch {
        let fallbackMessage = 'استجابة غير صالحة من الخادم';
        if (
          response.status === 500 ||
          response.status === 502 ||
          response.status === 503 ||
          response.status === 504
        ) {
          fallbackMessage = `خادم API غير متاح أو تعذر الاتصال به (${response.status}). يرجى التحقق من تشغيل خدمة الـ Backend وقاعدة البيانات.`;
        } else if (response.status === 404) {
          fallbackMessage = `نقطة النهاية المطلوبة غير متوفرة على الخادم (${cleanEndpoint}).`;
        }
        throw new ApiError(response.status, fallbackMessage);
      }

      if (!response.ok || json.success === false) {
        let errorMsg =
          json.message ||
          (typeof json.error === 'object' && json.error?.message
            ? (Array.isArray(json.error.message) ? json.error.message.join('، ') : json.error.message)
            : typeof json.error === 'string'
            ? json.error
            : `خطأ من الخادم (${response.status})`);

        if (json.error?.details && Array.isArray(json.error.details) && json.error.details.length > 0) {
          const detailMsgs = json.error.details
            .map((d: any) => (d.path ? `${d.path}: ${d.message}` : d.message))
            .join('، ');
          if (detailMsgs && !errorMsg.includes(detailMsgs)) {
            errorMsg = `${errorMsg} (${detailMsgs})`;
          }
        }

        throw new ApiError(response.status, errorMsg, json);
      }

      // Only unwrap standard { success: true, data } envelopes so non-enveloped paginated responses
      // (e.g. ZATCA { data: rows, total, page, limit, totalPages }) preserve pagination metadata.
      const isStandardEnvelope =
        json !== null &&
        typeof json === 'object' &&
        'success' in json &&
        json.success === true &&
        'data' in json;

      return (isStandardEnvelope ? json.data : (json as unknown)) as T;
    } catch (err: unknown) {
      clearTimeout(timeoutId);

      if (err instanceof ApiError) {
        throw err;
      }

      if ((err as Error)?.name === 'AbortError') {
        throw new ApiError(
          504,
          'انتهت مهلة الاتصال بالخادم. يرجى التحقق من اتصال الشبكة وإعادة المحاولة.'
        );
      }

      throw new ApiError(
        500,
        (err as Error)?.message || 'تعذر الاتصال بخادم النظام المركزي. تأكد من عمل الخدمة.'
      );
    }
  }

  get<T>(endpoint: string, options?: ApiRequestOptions): Promise<T> {
    return this.request<T>(endpoint, { ...options, method: 'GET' });
  }

  post<T>(endpoint: string, body: unknown, options?: ApiRequestOptions): Promise<T> {
    return this.request<T>(endpoint, {
      ...options,
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  put<T>(endpoint: string, body: unknown, options?: ApiRequestOptions): Promise<T> {
    return this.request<T>(endpoint, {
      ...options,
      method: 'PUT',
      body: JSON.stringify(body),
    });
  }

  patch<T>(endpoint: string, body: unknown, options?: ApiRequestOptions): Promise<T> {
    return this.request<T>(endpoint, {
      ...options,
      method: 'PATCH',
      body: JSON.stringify(body),
    });
  }

  delete<T>(endpoint: string, options?: ApiRequestOptions): Promise<T> {
    return this.request<T>(endpoint, { ...options, method: 'DELETE' });
  }
}

export const apiClient = new ApiClient();
