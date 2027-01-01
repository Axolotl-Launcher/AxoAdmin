import { AdminAuthError, getAdminSession, type AdminSession } from "@/lib/auth/access";
import { ZodError } from "zod";

const DEFAULT_TIMEOUT_MS = 10000;

export class AnnouncementError extends Error {
  constructor(
    message: string,
    public status = 503,
    public code = "announcement_error",
    public details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "AnnouncementError";
  }
}

function adminConfig() {
  const origin = process.env.ANNOUNCEMENTS_ORIGIN?.trim();
  const token = process.env.ANNOUNCEMENTS_ADMIN_TOKEN?.trim();
  if (!origin || !token) throw new AnnouncementError("公告服务尚未配置", 503, "announcements_unconfigured");
  return { origin, token };
}

function originConfig() {
  const origin = process.env.ANNOUNCEMENTS_ORIGIN?.trim();
  if (!origin) throw new AnnouncementError("公告服务尚未配置", 503, "announcements_unconfigured");
  return { origin };
}

function buildUrl(origin: string, path: string, query?: URLSearchParams) {
  let base: URL;
  try {
    base = new URL(origin);
  } catch {
    throw new AnnouncementError("公告服务地址无效，请检查 ANNOUNCEMENTS_ORIGIN", 503, "announcements_unconfigured");
  }
  if (base.protocol !== "http:" && base.protocol !== "https:") {
    throw new AnnouncementError("公告服务地址无效，请检查 ANNOUNCEMENTS_ORIGIN", 503, "announcements_unconfigured");
  }
  const url = new URL(path.replace(/^\//, ""), base.href.endsWith("/") ? base.href : base.href + "/");
  if (query) {
    for (const [key, value] of query) url.searchParams.set(key, value);
  }
  return url;
}

function requestFailure(error: unknown) {
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
    return new AnnouncementError("公告服务请求超时，请稍后重试", 503, "announcements_timeout");
  }
  return new AnnouncementError("公告服务连接失败，请稍后重试", 503, "announcements_unreachable");
}

type BackendErrorEnvelope = {
  error?: { code?: unknown; message?: unknown; request_id?: unknown; details?: unknown };
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function normalizeBackendError(status: number, payload: unknown): AnnouncementError {
  const envelope = asRecord(payload) as BackendErrorEnvelope | undefined;
  const rawCode = envelope?.error?.code;
  const code = typeof rawCode === "string" && rawCode !== "" ? rawCode : "announcements_upstream_error";
  const rawMessage = envelope?.error?.message;
  const backendMessage = typeof rawMessage === "string" ? rawMessage.trim() : "";
  const details = asRecord(envelope?.error?.details);

  switch (code) {
    case "announcements_unconfigured":
      return new AnnouncementError("公告服务尚未配置", 503, "announcements_unconfigured");
    case "revision_conflict":
      return new AnnouncementError("公告已被其他人修改，请重新加载后再编辑", 409, "revision_conflict", details);
    case "if_match_required":
      return new AnnouncementError("缺少公告版本号（If-Match）", 400, "if_match_required", details);
    case "validation_failed":
      return new AnnouncementError(backendMessage || "公告内容校验失败", 400, "validation_failed", details);
    case "not_found":
      return new AnnouncementError("公告不存在", 404, "not_found", details);
    case "announcement_not_draft":
      return new AnnouncementError("仅草稿状态的公告可以执行此操作", 409, "announcement_not_draft", details);
    case "announcement_not_published":
      return new AnnouncementError("仅已发布的公告可以撤回", 409, "announcement_not_published", details);
    default:
      break;
  }
  if (status === 401 || status === 403) {
    return new AnnouncementError("公告服务鉴权失败，请检查服务端配置", 502, "announcements_auth_failed", details);
  }
  if (status === 404) return new AnnouncementError("公告不存在", 404, code, details);
  if (status === 400) return new AnnouncementError(backendMessage || "公告请求无效", 400, code, details);
  if (status === 409) return new AnnouncementError("公告状态冲突，请刷新后重试", 409, code, details);
  if (status === 413) return new AnnouncementError("公告内容过长", 413, code, details);
  if (status === 429) return new AnnouncementError("公告服务请求过于频繁，请稍后重试", 503, code, details);
  if (status >= 500) return new AnnouncementError("公告服务暂时不可用，请稍后重试", 503, code, details);
  return new AnnouncementError(backendMessage || `公告服务请求失败（${status}）`, status >= 400 && status < 600 ? status : 502, code, details);
}

export type AnnouncementsFetchOptions = {
  method?: "GET" | "POST" | "PATCH" | "DELETE";
  path: string;
  query?: URLSearchParams;
  body?: unknown;
  operator?: string;
  ifMatch?: number;
  timeoutMs?: number;
};

/** Server-side client for the announcements admin API. Never called from the browser. */
export async function announcementsFetch<T = unknown>(options: AnnouncementsFetchOptions): Promise<T> {
  const { origin, token } = adminConfig();
  const url = buildUrl(origin, options.path, options.query);
  const headers = new Headers({ accept: "application/json", authorization: `Bearer ${token}` });
  if (options.operator) headers.set("x-axl-operator", options.operator.slice(0, 128));
  if (options.ifMatch !== undefined) headers.set("if-match", `"${options.ifMatch}"`);
  const init: RequestInit = {
    method: options.method ?? "GET",
    headers,
    cache: "no-store",
    signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
  };
  if (options.body !== undefined) {
    headers.set("content-type", "application/json");
    init.body = JSON.stringify(options.body);
  }
  let response: Response;
  try {
    response = await fetch(url, init);
  } catch (error) {
    throw requestFailure(error);
  }
  if (response.status === 204) return undefined as T;
  const raw = await response.text().catch(() => "");
  let payload: unknown = null;
  if (raw !== "") {
    try {
      payload = JSON.parse(raw);
    } catch {
      payload = null;
    }
  }
  if (!response.ok) throw normalizeBackendError(response.status, payload);
  if (payload === null) throw new AnnouncementError("公告服务返回了无效响应", 502, "announcements_invalid_response");
  return payload as T;
}

/** Server-side proxy fetch for the anonymous legacy public announcements endpoint. */
export async function publicAnnouncementsFetch(request: Request): Promise<Response> {
  const { origin } = originConfig();
  const incoming = new URL(request.url).searchParams;
  const query = new URLSearchParams();
  const version = incoming.get("version");
  if (version !== null) query.set("version", version);
  const channel = incoming.get("channel");
  if (channel !== null) query.set("channel", channel);
  const url = buildUrl(origin, "/api/public/announcements", query);
  const headers = new Headers({ accept: "application/json" });
  const ifNoneMatch = request.headers.get("if-none-match");
  if (ifNoneMatch) headers.set("if-none-match", ifNoneMatch);
  try {
    return await fetch(url, {
      method: "GET",
      headers,
      cache: "no-store",
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    });
  } catch (error) {
    throw requestFailure(error);
  }
}

function sameOrigin(request: Request) {
  const origin = request.headers.get("origin");
  if (!origin) return true;
  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host") ?? new URL(request.url).host;
  const proto = request.headers.get("x-forwarded-proto") ?? new URL(request.url).protocol.replace(/:$/, "");
  try {
    return new URL(origin).host === host && new URL(origin).protocol === `${proto}:`;
  } catch {
    return false;
  }
}

export async function admin(request: Request) {
  const session = await getAdminSession(request.headers);
  if (request.method !== "GET" && !sameOrigin(request)) {
    throw new AnnouncementError("不允许跨站修改公告", 403, "forbidden");
  }
  return session;
}

/** Operator identity forwarded to the announcements service; never accepted from the browser. */
export function operatorFromSession(session: AdminSession) {
  const identity = session.identity.email?.trim() || session.identity.name?.trim() || "admin";
  return identity.slice(0, 128);
}

export async function body(request: Request) {
  const raw = await request.text();
  if (raw.length > 200000) throw new AnnouncementError("公告内容过长", 413, "payload_too_large");
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new AnnouncementError("无效 JSON", 400, "invalid_json");
  }
}

export async function optionalBody(request: Request) {
  const raw = await request.text();
  if (raw.trim() === "") return undefined;
  if (raw.length > 200000) throw new AnnouncementError("公告内容过长", 413, "payload_too_large");
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new AnnouncementError("无效 JSON", 400, "invalid_json");
  }
}

export function assertAnnouncementId(id: string) {
  if (id.length === 0 || id.length > 100) throw new AnnouncementError("公告 ID 无效", 400, "validation_failed");
  return id;
}

/** Parses a revision from an `If-Match` header value, JSON body field, or query string. */
export function parseRevision(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed === "") return undefined;
  const unquoted = trimmed.replace(/^W\//, "").replace(/^"|"$/g, "");
  if (!/^\d+$/.test(unquoted)) return undefined;
  const parsed = Number(unquoted);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

export function revisionFromRequest(request: Request, bodyValue: unknown, options: { required: boolean }) {
  const header = request.headers.get("if-match");
  let revision: number | undefined;
  if (header !== null) {
    revision = parseRevision(header);
    if (revision === undefined) throw new AnnouncementError("If-Match 必须携带公告版本号", 400, "if_match_required");
  }
  if (revision === undefined && bodyValue !== undefined) {
    const raw = asRecord(bodyValue)?.revision;
    if (raw !== undefined) {
      revision = parseRevision(raw);
      if (revision === undefined) throw new AnnouncementError("公告版本号无效", 400, "if_match_required");
    }
  }
  if (revision === undefined) {
    const raw = new URL(request.url).searchParams.get("revision");
    if (raw !== null) {
      revision = parseRevision(raw);
      if (revision === undefined) throw new AnnouncementError("公告版本号无效", 400, "if_match_required");
    }
  }
  if (revision === undefined && options.required) {
    throw new AnnouncementError("缺少公告版本号（If-Match）", 400, "if_match_required");
  }
  return revision;
}

export function failure(error: unknown) {
  if (error instanceof ZodError) {
    const message = error.issues
      .map((issue) => (issue.path.length > 0 ? `${issue.path.join(".")}: ${issue.message}` : issue.message))
      .join("；");
    return Response.json(
      { error: { code: "validation_failed", message } },
      { status: 400, headers: { "cache-control": "no-store" } },
    );
  }
  if (error instanceof AnnouncementError) {
    return Response.json(
      {
        error: {
          code: error.code,
          message: error.message,
          ...(error.details !== undefined ? { details: error.details } : {}),
        },
      },
      { status: error.status, headers: { "cache-control": "no-store" } },
    );
  }
  if (error instanceof AdminAuthError) {
    return Response.json(
      { error: { code: error.code, message: error.message } },
      { status: error.status, headers: { "cache-control": "no-store" } },
    );
  }
  return Response.json(
    { error: { code: "INTERNAL_ERROR", message: "服务暂时不可用，请稍后重试" } },
    { status: 500, headers: { "cache-control": "no-store" } },
  );
}

export function jsonResponse(payload: unknown, status = 200) {
  return Response.json(payload, { status, headers: { "cache-control": "no-store" } });
}
