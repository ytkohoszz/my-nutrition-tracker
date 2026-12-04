import { App } from "obsidian";
import { callAiChat } from "./ai-client";
import { FoodQuality } from "./types";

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

export async function requestAiFoodNutrition(
  app: App,
  ctx: AiFoodRequestContext
): Promise<AiFoodEstimateResult> {
  const cleanName = ctx.name.trim();
  if (!cleanName) {
    return { ok: false, error: "Сначала введи название продукта." };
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

  const res = await callAiChat<AiFoodEstimate>(app, {
    systemPrompt,
    userPrompt,
    temperature: 0.15,
    maxTokens: 4096,
    validate: (rawContent) => {
      const jsonMatch = rawContent.match(/\{[\s\S]*\}/);
      if (!jsonMatch) return { ok: false, error: "Ответ не в JSON" };

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(jsonMatch[0]) as Record<string, unknown>;
      } catch {
        return { ok: false, error: "Битый JSON" };
      }

      const kcal = parseFiniteNum(parsed.kcalPer100);
      if (kcal === null || kcal < 0) {
        return { ok: false, error: "Нет калорийности в ответе" };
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

      return {
        ok: true,
        value: {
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
    },
  });

  if (!res.ok) return res;
  return { ok: true, data: res.value, model: res.model };
}