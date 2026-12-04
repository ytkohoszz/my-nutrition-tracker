import { App, normalizePath, requestUrl } from "obsidian";
import { FoodQuality, OPENROUTER_CONFIG_FILE_PATH } from "./types";

interface OpenRouterConfig {
  apiKey: string;
  model: string;
}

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

async function loadOpenRouterConfig(app: App): Promise<OpenRouterConfig | null> {
  try {
    const adapter = app.vault.adapter;
    const path = normalizePath(OPENROUTER_CONFIG_FILE_PATH);
    if (!(await adapter.exists(path))) return null;
    const raw = (await adapter.read(path)).replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return null;
    return {
      apiKey: typeof parsed.apiKey === "string" ? parsed.apiKey.trim() : "",
      model:
        typeof parsed.model === "string" && parsed.model.trim()
          ? parsed.model.trim()
          : "openrouter/free",
    };
  } catch {
    return null;
  }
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

  const cfg = await loadOpenRouterConfig(app);
  if (!cfg) {
    return {
      ok: false,
      error: `Файл ${OPENROUTER_CONFIG_FILE_PATH} не найден или повреждён.`,
    };
  }
  if (!cfg.apiKey || cfg.apiKey.includes("сюда-вставь")) {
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

  const reqBody = JSON.stringify({
    model: cfg.model,
    temperature: 0.15,
    max_tokens: 2500,
    reasoning: { effort: "low" },
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ],
  });

  const headers = {
    Authorization: `Bearer ${cfg.apiKey}`,
    "Content-Type": "application/json",
    "HTTP-Referer": "https://obsidian.md",
    "X-Title": "Obsidian Nutrition Tracker",
  };

  let data: Record<string, unknown> | null = null;
  let rawContent = "";

  for (let attempt = 0; attempt < 2; attempt++) {
    let status = 0;
    let rawText = "";
    try {
      const res = await requestUrl({
        url: "https://openrouter.ai/api/v1/chat/completions",
        method: "POST",
        headers,
        body: reqBody,
        throw: false,
      });
      status = res.status;
      rawText = typeof res.text === "string" ? res.text : "";
    } catch (err: unknown) {
      return {
        ok: false,
        error: `Нет ответа от OpenRouter: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    data = null;
    if (rawText) {
      try {
        const parsed = JSON.parse(rawText) as unknown;
        if (parsed && typeof parsed === "object") {
          data = parsed as Record<string, unknown>;
        }
      } catch {
        // игнорируем
      }
    }

    if (status < 200 || status >= 300) {
      const errObj = data?.error as Record<string, unknown> | undefined;
      const apiErr = typeof errObj?.message === "string" ? errObj.message : "";
      if (status === 401 || status === 403) {
        return {
          ok: false,
          error: `Ключ OpenRouter отклонён — проверь ${OPENROUTER_CONFIG_FILE_PATH}.`,
        };
      }
      if (status === 402) {
        return {
          ok: false,
          error: 'Проверь, что в конфиге указано "model": "openrouter/free".',
        };
      }
      if (status === 429) {
        return {
          ok: false,
          error: "Лимит бесплатных запросов OpenRouter — попробуй через минуту.",
        };
      }
      return { ok: false, error: apiErr || `Ошибка OpenRouter (HTTP ${status}).` };
    }

    const choices = Array.isArray(data?.choices) ? data.choices : [];
    const firstChoice = choices[0] as Record<string, unknown> | undefined;
    rawContent = extractMessageContent(firstChoice?.message)
      .replace(/<think>[\s\S]*?<\/think>/gi, "")
      .replace(/<think>[\s\S]*$/gi, "")
      .trim();

    if (rawContent) break;
  }

  if (!rawContent) {
    return {
      ok: false,
      error: "Модель вернула пустой ответ — нажми кнопку ещё раз.",
    };
  }

  const jsonMatch = rawContent.match(/\{[\s\S]*\}/);
  if (!jsonMatch) {
    return {
      ok: false,
      error: "Модель вернула не JSON — попробуй ещё раз.",
    };
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(jsonMatch[0]) as Record<string, unknown>;
  } catch {
    return {
      ok: false,
      error: "Не удалось разобрать JSON от модели — попробуй ещё раз.",
    };
  }

  const kcal = parseFiniteNum(parsed.kcalPer100);
  if (kcal === null || kcal < 0) {
    return {
      ok: false,
      error: "Модель не вернула калорийность — попробуй уточнить название.",
    };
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
    typeof data?.model === "string" ? data.model : cfg.model;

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