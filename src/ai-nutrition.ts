import { App, normalizePath, requestUrl } from "obsidian";
import { FoodQuality, OPENROUTER_CONFIG_FILE_PATH } from "./types";

interface AiProviderConfig {
  name: string;
  url: string;
  apiKey: string;
  model: string;
  reasoning?: Record<string, unknown>;
}

const DEFAULT_OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";

export interface AiFoodEstimate {
  kcalPer100: number;
  proteinPer100: number;
  fatPer100: number;
  carbsPer100: number;
  defaultGrams: number;
  quality: FoodQuality;
  isFluid: boolean;
  waterPercent: number;
  sodiumMgPer100: number;
  potassiumMgPer100: number;
  sugarPer100: number;
}

export interface AiFoodRequestContext {
  name: string;
  kcalPer100?: string;
  proteinPer100?: string;
  fatPer100?: string;
  carbsPer100?: string;
  isFluid?: boolean;
}

export type AiFoodEstimateResult =
  | { ok: true; data: AiFoodEstimate; model: string }
  | { ok: false; error: string };

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function parseFiniteNum(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string") {
    const cleaned = v.trim().replace(",", ".").replace(/[^\d.-]/g, "");
    if (!cleaned) return null;
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

async function loadOpenRouterConfig(app: App): Promise<AiProviderConfig[] | null> {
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
          typeof item.name === "string" && item.name.trim()
            ? item.name.trim()
            : model;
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

export async function requestAiFoodNutrition(
  app: App,
  ctx: AiFoodRequestContext
): Promise<AiFoodEstimateResult> {
  const cleanName = ctx.name.trim();
  if (!cleanName) {
    return { ok: false, error: "Сначала введи название продукта." };
  }

  const allProviders = await loadOpenRouterConfig(app);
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

  const systemPrompt = [
    "Ты нутрициолог-справочник. По названию продукта или блюда оцени его пищевую ценность строго на 100 г (или 100 мл для напитков/жидкостей).",
    "Правила:",
    "1. Опирайся на реалистичные справочные значения (USDA / российские таблицы / типичный состав продукта).",
    "2. Если пользователь передал уже известные КБЖУ с упаковки — учитывай их, чтобы электролиты и сахар соответствовали этому продукту.",
    "3. sodiumMgPer100 и potassiumMgPer100 (мг на 100 г/мл) указывай для ВСЕХ продуктов (с учётом естественного содержания и типичной соли в готовых блюдах/сырах/хлебе/соусах).",
    "4. addedSugarPer100 (г на 100 г/мл) — СТРОГО только добавленный/вредный сахар (сладости, снеки, выпечка с сахаром, сладкие йогурты/сырки, сладкие напитки, соусы вроде кетчупа). Природный сахар (фрукты, ягоды, сухофрукты вроде кураги/чернослива/изюма, обычное молоко/кефир/творог, овощи, крупы, мясо, орехи) НЕ учитывать — для них строго пиши 0.",
    "5. quality: \"base\" (базовая/цельная еда, домашние блюда, протеин, молочка без сахара, хлеб, крупы, фрукты, орехи, обычные напитки без сахара) или \"treat\" (сладости, чипсы, фастфуд, сладкие напитки, колбасы, майонез, выпечка).",
    "6. isFluid: true только для напитков/жидкостей (вода, чай, кофе, молоко, кефир, сок, газировка, бульон). waterPercent: 0–100 (например вода 100, чай 95, молоко 87, кофе 85). Для твёрдой еды isFluid: false, waterPercent: 0.",
    "7. defaultGrams: типичная разовая порция в г или мл (целое число).",
    "Верни СТРОГО один валидный JSON-объект без пояснений и без markdown:",
    '{"kcalPer100":0,"proteinPer100":0,"fatPer100":0,"carbsPer100":0,"defaultGrams":100,"quality":"base","isFluid":false,"waterPercent":0,"sodiumMgPer100":0,"potassiumMgPer100":0,"addedSugarPer100":0}',
  ].join("\n");

  const knownParts: string[] = [];
  if (ctx.kcalPer100?.trim()) knownParts.push(`Ккал: ${ctx.kcalPer100.trim()}`);
  if (ctx.proteinPer100?.trim()) knownParts.push(`Б: ${ctx.proteinPer100.trim()}`);
  if (ctx.fatPer100?.trim()) knownParts.push(`Ж: ${ctx.fatPer100.trim()}`);
  if (ctx.carbsPer100?.trim()) knownParts.push(`У: ${ctx.carbsPer100.trim()}`);
  if (ctx.isFluid) knownParts.push("отмечено как жидкость (на 100 мл)");

  const userPrompt = [
    `Продукт: ${cleanName}`,
    knownParts.length > 0
      ? `Уже указано пользователем (на 100 г/мл): ${knownParts.join(", ")}.`
      : "",
  ]
    .filter(Boolean)
    .join("\n");

  const errors: string[] = [];
  const prefixErr = (p: AiProviderConfig, msg: string) =>
    providers.length > 1 ? `${p.name}: ${msg}` : msg;

  for (const provider of providers) {
    const payload: Record<string, unknown> = {
      model: provider.model,
      temperature: 0.15,
      max_tokens: 4096,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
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
      headers["X-Title"] = "Obsidian Nutrition Tracker";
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
        providerErr = "Пустой ответ";
        continue;
      }

      const jsonMatch = rawContent.match(/\{[\s\S]*\}/);
      if (!jsonMatch) {
        providerErr = "Ответ не в JSON";
        continue;
      }

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(jsonMatch[0]) as Record<string, unknown>;
      } catch {
        providerErr = "Битый JSON";
        continue;
      }

      const kcal = parseFiniteNum(parsed.kcalPer100);
      if (kcal === null || kcal < 0) {
        providerErr = "Нет калорийности в ответе";
        continue;
      }

      const protein = parseFiniteNum(parsed.proteinPer100) ?? 0;
      const fat = parseFiniteNum(parsed.fatPer100) ?? 0;
      const carbs = parseFiniteNum(parsed.carbsPer100) ?? 0;
      const defG = parseFiniteNum(parsed.defaultGrams) ?? 100;
      const isFluid = Boolean(parsed.isFluid);
      const rawWaterPct = parseFiniteNum(parsed.waterPercent);
      const waterPercent = isFluid
        ? Math.round(clamp(rawWaterPct ?? 90, 0, 100))
        : 0;
      const sodium = parseFiniteNum(parsed.sodiumMgPer100) ?? 0;
      const potassium = parseFiniteNum(parsed.potassiumMgPer100) ?? 0;
      const rawSugar =
        parseFiniteNum(parsed.addedSugarPer100) ??
        parseFiniteNum(parsed.sugarPer100) ??
        0;
      const quality: FoodQuality = parsed.quality === "treat" ? "treat" : "base";

      const modelName =
        typeof data?.model === "string" && data.model.trim()
          ? data.model.trim()
          : provider.model;

      return {
        ok: true,
        model: modelName,
        data: {
          kcalPer100: round1(clamp(kcal, 0, 950)),
          proteinPer100: round1(clamp(protein, 0, 100)),
          fatPer100: round1(clamp(fat, 0, 100)),
          carbsPer100: round1(clamp(carbs, 0, 100)),
          defaultGrams: Math.round(clamp(defG > 0 ? defG : 100, 1, 2000)),
          quality,
          isFluid,
          waterPercent,
          sodiumMgPer100: Math.round(clamp(sodium, 0, 40000)),
          potassiumMgPer100: Math.round(clamp(potassium, 0, 10000)),
          sugarPer100: round1(clamp(rawSugar, 0, 100)),
        },
      };
    }

    if (providerErr) errors.push(prefixErr(provider, providerErr));
  }

  return {
    ok: false,
    error: errors.length ? errors.join(" | ") : "Все ИИ-провайдеры недоступны.",
  };
}