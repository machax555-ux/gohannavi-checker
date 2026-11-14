import { GoogleGenerativeAI, GenerativeModel } from "@google/generative-ai";

export interface AdditiveInfo {
  name: string;
  category: string;
  reason: string;
}

export interface AdditiveCheckResult {
  judgment: "safe" | "caution" | "danger";
  detected_additives: AdditiveInfo[];
  safe_ingredients: string[];
  product_category: string;
  summary: string;
  blog_keyword: string;
}

export const GEMINI_MODEL_PRIORITY = [
  "gemini-3.7-flash",
  "gemini-3.5-flash",
  "gemini-3.5-flash-lite",
] as const;

export const GEMINI_MODEL_TIMEOUT_MS = 10_000;
export const GEMINI_TOTAL_TIMEOUT_MS = 36_000;

export type GeminiModelName = (typeof GEMINI_MODEL_PRIORITY)[number];
export type GeminiErrorClassification =
  | "transient"
  | "model_not_found"
  | "invalid_request"
  | "authentication"
  | "permission_denied"
  | "quota_exceeded"
  | "unknown";

export interface GeminiAttempt {
  model: GeminiModelName;
  attempt: number;
  classification: GeminiErrorClassification | "success";
  status?: number;
}

interface ErrorLike {
  status?: unknown;
  statusCode?: unknown;
  code?: unknown;
  message?: unknown;
  name?: unknown;
}

export class GeminiRequestError extends Error {
  constructor(
    public readonly classification: Exclude<GeminiErrorClassification, "transient"> | "transient_exhausted",
    public readonly status: number | undefined,
    public readonly attempts: GeminiAttempt[],
    public readonly durationMs: number,
  ) {
    super("Gemini request could not be completed safely.");
    this.name = "GeminiRequestError";
  }
}

export function getSafeGeminiFailure(error: GeminiRequestError): {
  message: string;
  status: number;
} {
  switch (error.classification) {
    case "invalid_request":
      return { message: "入力内容を確認して、もう一度お試しください。", status: 400 };
    case "authentication":
    case "permission_denied":
      return { message: "判定サービスの認証に問題があるため、現在利用できません。", status: 503 };
    case "quota_exceeded":
      return { message: "判定サービスの利用上限に達しています。時間をおいてお試しください。", status: 503 };
    case "model_not_found":
      return { message: "判定サービスのモデル設定を確認中です。時間をおいてお試しください。", status: 503 };
    case "transient_exhausted":
      return { message: "アクセス集中につき、時間おいて再度お試しください。", status: 503 };
    default:
      return { message: "判定サービスで一時的なエラーが発生しました。時間をおいてお試しください。", status: 503 };
  }
}

function getErrorDetails(error: unknown): { status: number | undefined; message: string; name: string } {
  if (typeof error !== "object" || error === null) {
    return { status: undefined, message: "", name: "" };
  }

  const candidate = error as ErrorLike;
  let status: number | undefined;
  for (const value of [candidate.status, candidate.statusCode, candidate.code]) {
    if (typeof value === "number" && Number.isInteger(value)) {
      status = value;
      break;
    }
  }

  const message = typeof candidate.message === "string" ? candidate.message.toLowerCase() : "";
  if (status === undefined) {
    const match = message.match(/\b([1-5]\d\d)\b/);
    status = match ? Number(match[1]) : undefined;
  }

  return {
    status,
    message,
    name: typeof candidate.name === "string" ? candidate.name.toLowerCase() : "",
  };
}

export function classifyGeminiError(error: unknown): {
  classification: GeminiErrorClassification;
  status: number | undefined;
} {
  const { status, message, name } = getErrorDetails(error);

  if (status === 404 || message.includes("model_not_found")) {
    return { classification: "model_not_found", status };
  }
  if (status === 429) {
    const isQuotaError = /(quota|daily|per day|daily limit|billing|resource_exhausted)/i.test(message);
    return { classification: isQuotaError ? "quota_exceeded" : "transient", status };
  }
  if (status === 400 || message.includes("invalid_request") || message.includes("parameter_unknown")) {
    return { classification: "invalid_request", status };
  }
  if (status === 401 || message.includes("authentication") || message.includes("api key")) {
    return { classification: "authentication", status };
  }
  if (status === 403 || message.includes("permission_denied")) {
    return { classification: "permission_denied", status };
  }
  if (
    status === 503 ||
    status === 504 ||
    message.includes("service unavailable") ||
    message.includes("deadline_exceeded") ||
    message.includes("timed out") ||
    message.includes("timeout") ||
    name.includes("timeout") ||
    name.includes("abort")
  ) {
    return { classification: "transient", status };
  }

  return { classification: "unknown", status };
}

export function getGeminiModel(modelName: GeminiModelName): GenerativeModel {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY_MISSING");
  }

  return new GoogleGenerativeAI(apiKey).getGenerativeModel({ model: modelName });
}

export async function generateWithGeminiFallback<T>(
  generate: (modelName: GeminiModelName, timeoutMs: number) => Promise<T>,
): Promise<{
  result: T;
  model: GeminiModelName;
  attempts: GeminiAttempt[];
  fallbackOccurred: boolean;
  durationMs: number;
}> {
  const startedAt = Date.now();
  const deadline = startedAt + GEMINI_TOTAL_TIMEOUT_MS;
  const attempts: GeminiAttempt[] = [];
  let lastStatus: number | undefined;

  for (const [modelIndex, model] of GEMINI_MODEL_PRIORITY.entries()) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      break;
    }

    const requestStartedAt = Date.now();
    const requestTimeoutMs = Math.min(GEMINI_MODEL_TIMEOUT_MS, remainingMs);
    try {
      const result = await generate(model, requestTimeoutMs);
      attempts.push({ model, attempt: 1, classification: "success", status: 200 });
      return {
        result,
        model,
        attempts,
        fallbackOccurred: modelIndex > 0,
        durationMs: Date.now() - startedAt,
      };
    } catch (error: unknown) {
      const classified = classifyGeminiError(error);
      const requestDurationMs = Date.now() - requestStartedAt;
      const classification =
        classified.classification === "unknown" && requestDurationMs >= requestTimeoutMs - 250
          ? "transient"
          : classified.classification;
      const { status } = classified;
      lastStatus = status;
      attempts.push({ model, attempt: 1, classification, status });

      if (classification === "transient" || classification === "model_not_found") {
        continue;
      }

      throw new GeminiRequestError(classification, status, attempts, Date.now() - startedAt);
    }
  }

  throw new GeminiRequestError("transient_exhausted", lastStatus, attempts, Date.now() - startedAt);
}
