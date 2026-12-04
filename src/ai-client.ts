import { App, normalizePath, requestUrl } from "obsidian";
import { OPENROUTER_CONFIG_FILE_PATH } from "./types";

export interface AiProviderConfig {
  name: string;
  url: string;
  apiKey: string;
  model: string;
  reasoning?: Record<string, unknown>;
}

export interface AiChatRequest<T> {
  systemPrompt: string;
  userPrompt: string;
  temperature?: number;
  maxTokens?: number;
  title?: string;
  validate: (rawContent: string) => { ok: true; value: T } | { ok: false; error: string };
}

export type AiChatResult<T> =
  | { ok: true; value: T; model: string }
  | { ok: false; error: string };

const DEFAULT_OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";

export async function loadAiProviders(app: App): Promise<AiProviderConfig[] | null> {
  try {
    const adapter = app.vault.adapter;
    const path = normalizePath(OPENROUTER_CONFIG_FILE_PATH);
    if (!(await adapter.exists(path))) return null;
    const raw = (await adapter.read(path)).replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return null;

    if (Array.isArray(parsed.providers)) {
      const list: AiProviderConfig[] = [];
      for (const rawItem of parsed.providers) {
        if (!rawItem || typeof rawItem !== "object") continue;
        const item = rawItem as Record<string, unknown>;
        if (item.enabled === false) continue;
        const url =
          typeof item.url === "string" && item.url.trim()
            ? item.url.trim()
            : DEFAULT_OPENROUTER_URL;
        const model =
          typeof item.model === "string" && item.model.trim()
            ? item.model.trim()
            : url.includes("openrouter.ai")
              ? "openrouter/free"
              : "";
        const apiKey = typeof item.apiKey === "string" ? item.apiKey.trim() : "";
        if (!model) continue;
        const name =
          typeof item.name === "string" && item.name.trim() ? item.name.trim() : model;
        const reasoning =
          item.reasoning && typeof item.reasoning === "object"
            ? (item.reasoning as Record<string, unknown>)
            : undefined;
        list.push({ name, url, apiKey, model, reasoning });
      }
      return list;
    }

    return [
      {
        name: "OpenRouter",
        url: DEFAULT_OPENROUTER_URL,
        apiKey: typeof parsed.apiKey === "string" ? parsed.apiKey.trim() : "",
        model:
          typeof parsed.model === "string" && parsed.model.trim()
            ? parsed.model.trim()
            : "openrouter/free",
        reasoning: { effort: "low" },
      },
    ];
  } catch {
    return null;
  }
}

function normalizeHttpHeaders(hdrs: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!hdrs || typeof hdrs !== "object") return out;
  for (const [k, v] of Object.entries(hdrs as Record<string, unknown>)) {
    if (v != null) out[k.toLowerCase()] = String(v);
  }
  return out;
}

function parseRateLimitResetMs(
  headers: Record<string, string>,
  nowMs: number
): number | null {
  const retryAfter = headers["retry-after"]?.trim();
  if (retryAfter) {
    const sec = Number(retryAfter);
    if (Number.isFinite(sec) && sec > 0) return nowMs + Math.ceil(sec * 1000);
    const parsedDate = Date.parse(retryAfter);
    if (Number.isFinite(parsedDate)) return parsedDate;
  }

  for (const key of [
    "x-ratelimit-reset",
    "x-ratelimit-reset-requests",
    "ratelimit-reset",
  ]) {
    const val = headers[key]?.trim();
    if (!val) continue;
    const num = Number(val);
    if (Number.isFinite(num) && num > 0) {
      if (num >= 1e12) return num;
      if (num >= 1e9) return num * 1000;
      return nowMs + Math.ceil(num * 1000);
    }
    const durMatch = val.match(
      /^(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m(?!s))?(?:(\d+(?:\.\d+)?)s)?(?:(\d+(?:\.\d+)?)ms)?$/i
    );
    if (durMatch && (durMatch[1] || durMatch[2] || durMatch[3] || durMatch[4])) {
      const ms =
        (Number(durMatch[1] || 0) * 3600 +
          Number(durMatch[2] || 0) * 60 +
          Number(durMatch[3] || 0)) *
          1000 +
        Number(durMatch[4] || 0);
      if (ms > 0) return nowMs + Math.ceil(ms);
    }
    const parsedDate = Date.parse(val);
    if (Number.isFinite(parsedDate)) return parsedDate;
  }
  return null;
}

function formatRateLimitMessage(
  headers: Record<string, string>,
  apiErr: string
): string {
  const now = Date.now();
  const resetMs = parseRateLimitResetMs(headers, now);
  if (resetMs !== null && resetMs > now - 5000) {
    const diffSec = Math.max(1, Math.ceil((resetMs - now) / 1000));
    if (diffSec <= 90) return `Попробуй через ${diffSec} с`;
    const dt = new Date(resetMs);
    const pad2 = (n: number) => String(n).padStart(2, "0");
    const timeStr = `${pad2(dt.getHours())}:${pad2(dt.getMinutes())}`;
    const nowDt = new Date(now);
    const sameDay =
      dt.getFullYear() === nowDt.getFullYear() &&
      dt.getMonth() === nowDt.getMonth() &&
      dt.getDate() === nowDt.getDate();
    return sameDay
      ? `Лимит до ${timeStr}`
      : `Лимит до ${pad2(dt.getDate())}.${pad2(dt.getMonth() + 1)} в ${timeStr}`;
  }
  return apiErr || "Лимит запросов (HTTP 429)";
}

function extractMessageContent(msg: unknown): string {
  if (!msg || typeof msg !== "object") return "";
  const content = (msg as Record<string, unknown>).content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          const t = (part as Record<string, unknown>).text;
          return typeof t === "string" ? t : "";
        }
        return "";
      })
      .join("\n");
  }
  return "";
}

export async function callAiChat<T>(
  app: App,
  req: AiChatRequest<T>
): Promise<AiChatResult<T>> {
  const allProviders = await loadAiProviders(app);
  if (!allProviders) {
    return {
      ok: false,
      error: `Файл ${OPENROUTER_CONFIG_FILE_PATH} не найден или повреждён.`,
    };
  }
  const providers = allProviders.filter(
    (p) => p.apiKey && !p.apiKey.includes("сюда-вставь")
  );
  if (providers.length === 0) {
    return {
      ok: false,
      error: `Вставь API-ключ в ${OPENROUTER_CONFIG_FILE_PATH}.`,
    };
  }

  const errors: string[] = [];
  const prefixErr = (p: AiProviderConfig, msg: string) =>
    providers.length > 1 ? `${p.name}: ${msg}` : msg;

  for (const provider of providers) {
    const payload: Record<string, unknown> = {
      model: provider.model,
      temperature: req.temperature ?? 0.2,
      max_tokens: req.maxTokens ?? 4096,
      messages: [
        { role: "system", content: req.systemPrompt },
        { role: "user", content: req.userPrompt },
      ],
    };
    if (provider.reasoning) payload.reasoning = provider.reasoning;
    const reqBody = JSON.stringify(payload);

    const headers: Record<string, string> = {
      Authorization: `Bearer ${provider.apiKey}`,
      "Content-Type": "application/json",
    };
    if (provider.url.includes("openrouter.ai")) {
      headers["HTTP-Referer"] = "https://obsidian.md";
      headers["X-Title"] = req.title ?? "Obsidian Nutrition Tracker";
    }

    const maxAttempts =
      providers.length === 1 || provider.model === "openrouter/free" ? 2 : 1;
    let providerErr = "";

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      let status = 0;
      let rawText = "";
      let resHeaders: Record<string, string> = {};

      try {
        const res = await requestUrl({
          url: provider.url,
          method: "POST",
          headers,
          body: reqBody,
          throw: false,
        });
        status = res.status;
        rawText = typeof res.text === "string" ? res.text : "";
        resHeaders = normalizeHttpHeaders(res.headers);
      } catch (err: unknown) {
        providerErr = `Нет ответа (${err instanceof Error ? err.message : String(err)})`;
        break;
      }

      let data: Record<string, unknown> | null = null;
      if (rawText) {
        try {
          const parsedRaw = JSON.parse(rawText) as unknown;
          if (parsedRaw && typeof parsedRaw === "object") {
            data = parsedRaw as Record<string, unknown>;
          }
        } catch {
          // игнорируем
        }
      }

      if (status < 200 || status >= 300) {
        const errObj = data?.error as Record<string, unknown> | undefined;
        const apiErr =
          typeof errObj?.message === "string"
            ? errObj.message
            : typeof data?.message === "string"
              ? data.message
              : "";
        if (status === 429) {
          const errMeta = errObj?.metadata as Record<string, unknown> | undefined;
          const mergedHeaders = {
            ...normalizeHttpHeaders(errMeta?.headers),
            ...resHeaders,
          };
          providerErr = formatRateLimitMessage(mergedHeaders, apiErr);
        } else if (status === 401 || status === 403) {
          providerErr = "Ключ отклонён";
        } else if (status === 402) {
          providerErr = apiErr || "Нужна бесплатная модель";
        } else {
          providerErr = apiErr || `HTTP ${status}`;
        }
        break;
      }

      const choices = Array.isArray(data?.choices) ? data.choices : [];
      const firstChoice = choices[0] as Record<string, unknown> | undefined;
      const rawContent = extractMessageContent(firstChoice?.message)
        .replace(/<think>[\s\S]*?<\/think>/gi, "")
        .replace(/<think>[\s\S]*$/gi, "")
        .trim();

      if (!rawContent) {
        const msgObj = firstChoice?.message as Record<string, unknown> | undefined;
        const finish =
          typeof firstChoice?.finish_reason === "string"
            ? firstChoice.finish_reason
            : "нет";
        const hasReasoning = Boolean(
          msgObj?.reasoning || msgObj?.reasoning_content
        );
        providerErr = `Пустой ответ (finish: ${finish}${hasReasoning ? ", ушло в reasoning" : ""})`;
        continue;
      }

      const checked = req.validate(rawContent);
      if (!checked.ok) {
        providerErr = checked.error;
        continue;
      }

      const modelName =
        typeof data?.model === "string" && data.model.trim()
          ? data.model.trim()
          : provider.model;
      return { ok: true, value: checked.value, model: modelName };
    }

    if (providerErr) errors.push(prefixErr(provider, providerErr));
  }

  return {
    ok: false,
    error: errors.length ? errors.join(" | ") : "Все ИИ-провайдеры недоступны.",
  };
}