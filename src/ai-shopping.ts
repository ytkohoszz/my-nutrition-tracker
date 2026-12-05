import { App } from "obsidian";
import { callAiChat } from "./ai-client";
import type { FoodCatalogStore } from "./food-store";
import type { PantryStore } from "./pantry-store";
import {
  FoodItem,
  HEALTH_GOAL_MODE_LABELS,
  HealthGoalSnapshot,
  NutritionPluginSettings,
  ShoppingListItem,
} from "./types";

export interface AiPriceEstimate {
  foodId: string;
  packGrams?: number;
  priceRub: number;
}

export type AiShoppingPricesResult =
  | { ok: true; estimates: AiPriceEstimate[]; model: string }
  | { ok: false; error: string };

export type AiCartReviewResult =
  | { ok: true; verdict: "ok" | "warn"; lines: string[]; model: string }
  | { ok: false; error: string };

function parsePosNum(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) && v > 0 ? v : null;
  if (typeof v === "string") {
    const s = v.trim().replace(",", ".").replace(/[^\d.]/g, "");
    if (!s) return null;
    const n = Number(s);
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  return null;
}

function cleanLine(raw: unknown): string {
  return String(raw ?? "")
    .replace(/^\s*(?:[-*•—–]\s+|\d+[.)]\s+)/, "")
    .replace(/\*\*/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export async function requestAiShoppingPrices(
  app: App,
  foods: FoodItem[]
): Promise<AiShoppingPricesResult> {
  if (foods.length === 0) {
    return { ok: false, error: "У всех позиций цены уже указаны." };
  }

  const indexed = foods.map((food, i) => ({ idx: i + 1, food }));
  const byIdx = new Map(indexed.map((x) => [x.idx, x.food]));

  const lines = indexed.map(({ idx, food }) => {
    const unit = food.isFluid ? "мл" : "г";
    const packPart = food.packGrams
      ? `упаковка задана: ${food.packGrams} ${unit} (оцени цену ровно за неё)`
      : `упаковка не задана (укажи типичную магазинную packGrams в ${unit} и цену за неё)`;
    return `[${idx}] ${food.name} — ${packPart}`;
  });

  const systemPrompt = [
    "Ты оцениваешь ориентировочные розничные цены продуктов в обычных супермаркетах (Москва / РФ) в рублях (₽).",
    "Правила:",
    "1. Для каждого номера [idx] верни realistic priceRub (целое число рублей за 1 упаковку).",
    "2. Если упаковка уже задана — верни цену ровно за неё и то же packGrams. Если не задана — укажи стандартную фасовку магазина (например: молоко 1000, творог 180, яйца 550, крупа 800, фрукты/овощи 1000).",
    "3. Оценивай быстро, без длинных рассуждений.",
    "Верни СТРОГО один валидный JSON без markdown и пояснений:",
    '{"prices":[{"idx":1,"packGrams":1000,"priceRub":115}]}',
  ].join("\n");

  const userPrompt = ["Продукты без цены:", ...lines].join("\n");

  const res = await callAiChat<AiPriceEstimate[]>(app, {
    systemPrompt,
    userPrompt,
    temperature: 0.15,
    maxTokens: 8192,
    validate: (rawContent) => {
      const jsonMatch = rawContent.match(/\{[\s\S]*\}/);
      if (!jsonMatch) return { ok: false, error: "Ответ не в JSON" };

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(jsonMatch[0]) as Record<string, unknown>;
      } catch {
        return { ok: false, error: "Битый JSON" };
      }

      const rawList = Array.isArray(parsed.prices) ? parsed.prices : [];
      if (rawList.length === 0) {
        return { ok: false, error: "Пустой список цен" };
      }

      const estimates: AiPriceEstimate[] = [];
      const seen = new Set<string>();

      for (const rawItem of rawList) {
        if (!rawItem || typeof rawItem !== "object") continue;
        const obj = rawItem as Record<string, unknown>;
        const idx = parsePosNum(obj.idx ?? obj.id);
        if (idx === null) continue;
        const food = byIdx.get(Math.round(idx));
        if (!food || seen.has(food.id)) continue;

        const price = parsePosNum(obj.priceRub ?? obj.price);
        if (price === null || price < 5 || price > 50000) continue;

        const rawPack = parsePosNum(obj.packGrams ?? obj.pack);
        const packGrams = food.packGrams
          ? food.packGrams
          : rawPack !== null && rawPack >= 10 && rawPack <= 10000
            ? Math.round(rawPack)
            : undefined;

        seen.add(food.id);
        estimates.push({
          foodId: food.id,
          ...(packGrams !== undefined ? { packGrams } : {}),
          priceRub: Math.round(price),
        });
      }

      if (estimates.length === 0) {
        return { ok: false, error: "Цены не сопоставились с корзиной" };
      }

      return { ok: true, value: estimates };
    },
  });

  if (!res.ok) return res;
  return { ok: true, estimates: res.value, model: res.model };
}

export async function requestAiCartReview(
  app: App,
  ctx: {
    horizonDays: number;
    items: readonly ShoppingListItem[];
    foodStore: FoodCatalogStore;
    pantryStore: PantryStore;
    calorieGoal: number | null;
    healthGoal: HealthGoalSnapshot | null;
    settings: NutritionPluginSettings;
  }
): Promise<AiCartReviewResult> {
  if (ctx.items.length === 0) {
    return { ok: false, error: "Корзина пустая." };
  }

  const allFoods = ctx.foodStore.getAllFoods();
  const resolveFood = (foodId?: string, foodName?: string): FoodItem | undefined => {
    if (foodId) {
      const f = ctx.foodStore.findById(foodId);
      if (f) return f;
    }
    const clean = (foodName ?? "").trim().toLowerCase();
    return clean
      ? allFoods.find((f) => f.name.trim().toLowerCase() === clean)
      : undefined;
  };

  let sumKcal = 0;
  let sumProt = 0;
  let sumFat = 0;
  let sumCarbs = 0;
  let sumNa = 0;
  let sumK = 0;
  let sumSugar = 0;

  const addNutrition = (food: FoodItem | undefined, grams: number) => {
    if (!food || grams <= 0) return;
    const r = grams / 100;
    sumKcal += food.kcalPer100 * r;
    sumProt += food.proteinPer100 * r;
    sumFat += food.fatPer100 * r;
    sumCarbs += food.carbsPer100 * r;
    if (food.sodiumMgPer100 !== undefined) sumNa += food.sodiumMgPer100 * r;
    if (food.potassiumMgPer100 !== undefined) sumK += food.potassiumMgPer100 * r;
    if (food.sugarPer100 !== undefined) sumSugar += food.sugarPer100 * r;
  };

  const homeLines: string[] = [];
  for (const p of ctx.pantryStore.getSortedItems()) {
    const food = resolveFood(p.foodId, p.foodName);
    if (p.unlimited) continue;
    const g = ctx.pantryStore.getEffectiveGrams(p, food);
    if (!g || g <= 0) continue;
    addNutrition(food, g);
    homeLines.push(`${food?.name ?? p.foodName} ${Math.round(g)}${food?.isFluid ? "мл" : "г"}`);
  }

  const cartLines: string[] = [];
  for (const it of ctx.items) {
    const food = resolveFood(it.foodId, it.foodName);
    addNutrition(food, it.grams);
    cartLines.push(`${food?.name ?? it.foodName} ${Math.round(it.grams)}${food?.isFluid ? "мл" : "г"}`);
  }

  const days = Math.max(1, ctx.horizonDays);
  const perDay = (v: number) => Math.round(v / days);
  const modeLabel = ctx.healthGoal?.mode
    ? HEALTH_GOAL_MODE_LABELS[ctx.healthGoal.mode]
    : "не задан";
  const kNa = sumNa >= 500 ? Math.round((sumK / sumNa) * 10) / 10 : null;

  const summaryLines = [
    `Горизонт: ${days} дн. Режим: ${modeLabel}.`,
    `В среднем на день из запаса (Дома + Покупки):`,
    `- Ккал: ${perDay(sumKcal)} / цель ${ctx.calorieGoal ?? "—"}`,
    `- БЖУ: Б ${perDay(sumProt)}г (цель ≥${ctx.healthGoal?.targetProteinG ?? "—"}), Ж ${perDay(sumFat)}г (потолок ≤${ctx.healthGoal?.targetFatMaxG ?? "—"}), У ${perDay(sumCarbs)}г`,
    `- Электролиты и доб. сахар: Na ${perDay(sumNa)}/${ctx.settings.dailySodiumLimitMg}мг, K ${perDay(sumK)}/${ctx.settings.dailyPotassiumGoalMg}мг${kNa !== null ? ` (K/Na ${kNa})` : ""}, доб. сахар ${perDay(sumSugar)}/${ctx.settings.dailySugarLimitG}г`,
    `Покупки: ${cartLines.join(", ")}.`,
    homeLines.length > 0 ? `Уже дома: ${homeLines.join(", ")}.` : "",
  ].filter(Boolean);

  const systemPrompt = [
    "Ты коротко проверяешь недельный запас продуктов (Дома + Покупки) на реальные перекосы: нехватка белка или калия, перебор соли/жиров/доб. сахара, явный перекос объёма.",
    "Не выдумывай замечания ради галочки. Без приветствий, вступлений и воды.",
    "Верни СТРОГО один валидный JSON без markdown:",
    '{"verdict":"ok"|"warn","lines":["до 14 слов, с цифрами"]}',
    "В массиве lines ровно 1–3 короткие строки на русском.",
  ].join("\n");

  const res = await callAiChat<{ verdict: "ok" | "warn"; lines: string[] }>(app, {
    systemPrompt,
    userPrompt: summaryLines.join("\n"),
    temperature: 0.2,
    maxTokens: 8192,
    validate: (rawContent) => {
      const jsonMatch = rawContent.match(/\{[\s\S]*\}/);
      if (!jsonMatch) return { ok: false, error: "Ответ не в JSON" };

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(jsonMatch[0]) as Record<string, unknown>;
      } catch {
        return { ok: false, error: "Битый JSON" };
      }

      const rawLines = Array.isArray(parsed.lines)
        ? parsed.lines.map(cleanLine).filter(Boolean).slice(0, 3)
        : [];
      if (rawLines.length === 0) {
        return { ok: false, error: "Пустой разбор" };
      }

      const verdict: "ok" | "warn" = parsed.verdict === "warn" ? "warn" : "ok";
      return { ok: true, value: { verdict, lines: rawLines } };
    },
  });

  if (!res.ok) return res;
  return {
    ok: true,
    verdict: res.value.verdict,
    lines: res.value.lines,
    model: res.model,
  };
}