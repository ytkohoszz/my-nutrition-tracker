import { App } from "obsidian";
import { callAiChat } from "./ai-client";
import type { FoodCatalogStore } from "./food-store";
import type { PantryStore } from "./pantry-store";
import {
  DailyMacrosSummary,
  DailyMicroSummary,
  FoodItem,
  FoodUnit,
  HEALTH_GOAL_MODE_LABELS,
  HealthGoalSnapshot,
  NutritionPluginSettings,
  PantryItem,
  PlannedMealEntry,
  calculatePortionNutrition,
} from "./types";

export type AiMealType = "breakfast" | "lunch" | "dinner" | "topup";

export const AI_MEAL_TYPE_META: Record<
  AiMealType,
  { label: string; headerTitle: string }
> = {
  breakfast: { label: "Завтрак", headerTitle: "Завтрак · варианты" },
  lunch: { label: "Обед", headerTitle: "Обед · варианты" },
  dinner: { label: "Ужин", headerTitle: "Ужин · варианты" },
  topup: { label: "Что съесть", headerTitle: "Добор · варианты" },
};

export interface AiMealOptionItem {
  food: FoodItem;
  pantryItem: PantryItem;
  grams: number;
  unit: FoodUnit;
  kcal: number;
  protein: number;
  fat: number;
  carbs: number;
  waterMl: number;
  sodiumMg?: number;
  potassiumMg?: number;
  sugarG?: number;
}

export interface AiMealOption {
  note: string;
  items: AiMealOptionItem[];
  kcal: number;
  protein: number;
  fat: number;
  carbs: number;
  waterMl: number;
  sodiumMg: number;
  potassiumMg: number;
  sugarG: number;
}

export type AiMealAdvisorResult =
  | { ok: true; options: AiMealOption[]; model: string }
  | { ok: false; error: string };

export interface AiMealAdvisorContext {
  mealType: AiMealType;
  totals: DailyMacrosSummary;
  micros: DailyMicroSummary;
  waterMl: number;
  plannedEntries: PlannedMealEntry[];
  calorieGoal: number | null;
  waterGoalMl: number | null;
  healthGoal: HealthGoalSnapshot | null;
  settings: NutritionPluginSettings;
  foodStore: FoodCatalogStore;
  pantryStore: PantryStore;
  nowHour: number;
  isToday: boolean;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function cleanNote(raw: unknown): string {
  return String(raw ?? "")
    .replace(/\*\*/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 90);
}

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

function buildMealScenarioGuidance(
  mealType: AiMealType,
  calorieGoal: number | null,
  remainingKcal: number | null
): string {
  const shareBudget = (minPct: number, maxPct: number, fallback: string): string => {
    if (remainingKcal !== null && remainingKcal <= 80) {
      return "калории дня уже почти закрыты — предложи лёгкий вариант до 150–200 ккал (белок, калий или напиток без сахара)";
    }
    if (calorieGoal === null) return fallback;
    const rawMin = Math.round((calorieGoal * minPct) / 10) * 10;
    const rawMax = Math.round((calorieGoal * maxPct) / 10) * 10;
    if (remainingKcal !== null && remainingKcal < rawMax) {
      const lo = Math.min(rawMin, Math.max(150, remainingKcal - 100));
      return `~${lo}–${remainingKcal} ккал (в пределах остатка дня)`;
    }
    return `~${rawMin}–${rawMax} ккал`;
  };

  switch (mealType) {
    case "breakfast":
      return [
        `Сценарий: ЗАВТРАК (один приём пищи, НЕ на весь день). Ориентир по калориям: ${shareBudget(0.24, 0.32, "500–700 ккал")}.`,
        "Предпочитай утренние сочетания из наличия (каши, яйца, творог, хлеб, фрукты/сухофрукты, молоко, кофе/чай, протеин), хороший старт по белку (25–40 г) и энергии.",
      ].join("\n");
    case "lunch":
      return [
        `Сценарий: ОБЕД (один сытный приём пищи, НЕ на весь день). Ориентир по калориям: ${shareBudget(0.32, 0.42, "700–950 ккал")}.`,
        "Предпочитай основные блюда и гарниры из наличия (готовые блюда, крупы, макароны, мясо/птица/рыба, бобовые, яйца, хлеб), ориентир по белку 35–55 г.",
      ].join("\n");
    case "dinner":
      return [
        `Сценарий: УЖИН (один приём пищи). Ориентир по калориям: ${shareBudget(0.25, 0.35, "550–800 ккал")}.`,
        "Упор на белок и калий, умеренно по соли и добавленному сахару, чтобы не задерживать воду на ночь.",
      ].join("\n");
    case "topup":
      return [
        "Сценарий: ДОБОР ОСТАТКА ДНЯ (завтрак/обед/ужин уже были или запланированы).",
        "Закрой оставшиеся калории, белок, калий и воду, не пробивая потолок жиров, натрия и добавленного сахара. Если калории уже закрыты — предложи лёгкий калийный/белковый вариант или напиток без сахара.",
      ].join("\n");
  }
}

export async function requestAiMealRecommendation(
  app: App,
  ctx: AiMealAdvisorContext
): Promise<AiMealAdvisorResult> {
  const pantryItems = ctx.pantryStore.getSortedItems();
  const resolved: Array<{
    idx: number;
    pantryItem: PantryItem;
    food: FoodItem;
    maxGrams: number | null;
  }> = [];

  for (const p of pantryItems) {
    const food =
      (p.foodId ? ctx.foodStore.findById(p.foodId) : undefined) ??
      ctx.foodStore
        .getAllFoods()
        .find((f) => f.name.trim().toLowerCase() === p.foodName.trim().toLowerCase());
    if (!food) continue;
    const maxGrams = ctx.pantryStore.getEffectiveGrams(p, food);
    if (maxGrams !== null && maxGrams < 5) continue;
    resolved.push({
      idx: resolved.length + 1,
      pantryItem: p,
      food,
      maxGrams,
    });
  }

  if (resolved.length === 0) {
    return {
      ok: false,
      error: "Добавь продукты в «Дома», чтобы ИИ собрал приём пищи из наличия.",
    };
  }

  // Суммируем съеденное + уже запланированное на день
  const plannedKcal = ctx.plannedEntries.reduce((s, p) => s + p.kcal, 0);
  const plannedProtein = round1(
    ctx.plannedEntries.reduce((s, p) => s + p.protein, 0)
  );
  const plannedFat = round1(ctx.plannedEntries.reduce((s, p) => s + p.fat, 0));
  const plannedCarbs = round1(
    ctx.plannedEntries.reduce((s, p) => s + p.carbs, 0)
  );
  const plannedWater = ctx.plannedEntries.reduce(
    (s, p) => s + (p.waterMl ?? 0),
    0
  );
  const plannedNa = ctx.plannedEntries.reduce(
    (s, p) => s + (p.sodiumMg ?? 0),
    0
  );
  const plannedK = ctx.plannedEntries.reduce(
    (s, p) => s + (p.potassiumMg ?? 0),
    0
  );
  const plannedSugar = round1(
    ctx.plannedEntries.reduce((s, p) => s + (p.sugarG ?? 0), 0)
  );

  const effKcal = Math.round(ctx.totals.kcal + plannedKcal);
  const effProtein = round1(ctx.totals.protein + plannedProtein);
  const effFat = round1(ctx.totals.fat + plannedFat);
  const effCarbs = round1(ctx.totals.carbs + plannedCarbs);
  const effWater = Math.round(ctx.waterMl + plannedWater);
  const effNa = Math.round(ctx.micros.sodiumMg + plannedNa);
  const effK = Math.round(ctx.micros.potassiumMg + plannedK);
  const effSugar = round1(ctx.micros.sugarG + plannedSugar);

  const { calorieGoal, waterGoalMl, healthGoal, settings } = ctx;
  const naLimit = settings.dailySodiumLimitMg || 2300;
  const kGoal = settings.dailyPotassiumGoalMg || 3500;
  const sugarLimit = settings.dailySugarLimitG || 35;
  const eveningHour = settings.eveningCutoffHour ?? 19;
  const isEvening = ctx.isToday && ctx.nowHour >= eveningHour;

  const pad2 = (n: number) => String(n).padStart(2, "0");
  const now = new Date();
  const timeStr = `${pad2(now.getHours())}:${pad2(now.getMinutes())}`;

  const remainingKcal = calorieGoal !== null ? calorieGoal - effKcal : null;

  const statusLines: string[] = [];
  if (healthGoal?.mode) {
    statusLines.push(
      `Режим: ${HEALTH_GOAL_MODE_LABELS[healthGoal.mode]}. Время: ${timeStr}${isEvening ? ` (вечернее окно после ${eveningHour}:00)` : ""}.`
    );
  } else {
    statusLines.push(
      `Время: ${timeStr}${isEvening ? ` (вечернее окно после ${eveningHour}:00)` : ""}.`
    );
  }

  const scopeNote =
    ctx.plannedEntries.length > 0 ? " (съедено + уже в плане)" : "";

  if (calorieGoal !== null && remainingKcal !== null) {
    statusLines.push(
      `Калории${scopeNote}: ${effKcal} / ${calorieGoal} ккал (${remainingKcal >= 0 ? `осталось ${remainingKcal}` : `перебор +${Math.abs(remainingKcal)}`}).`
    );
  } else {
    statusLines.push(`Калории за день${scopeNote}: ${effKcal} ккал.`);
  }

  const macroParts: string[] = [];
  const pTarget = healthGoal?.targetProteinG ?? null;
  const fMax = healthGoal?.targetFatMaxG ?? null;
  const cTarget = healthGoal?.targetCarbsG ?? null;
  macroParts.push(
    pTarget
      ? `Белок ${effProtein} / ≥${pTarget} г (добрать ${round1(Math.max(0, pTarget - effProtein))} г)`
      : `Белок ${effProtein} г`
  );
  macroParts.push(
    fMax
      ? `Жиры ${effFat} / ≤${fMax} г (запас ${round1(Math.max(0, fMax - effFat))} г)`
      : `Жиры ${effFat} г`
  );
  macroParts.push(
    cTarget ? `Углеводы ${effCarbs} / ~${cTarget} г` : `Углеводы ${effCarbs} г`
  );
  statusLines.push(`БЖУ${scopeNote}: ${macroParts.join("; ")}.`);

  if (waterGoalMl !== null) {
    const wLeft = Math.max(0, waterGoalMl - effWater);
    statusLines.push(
      `Вода${scopeNote}: ${effWater} / ${waterGoalMl} мл (недобор ${wLeft} мл).`
    );
  }

  const naLeft = naLimit - effNa;
  const kLeft = Math.max(0, kGoal - effK);
  const sugLeft = round1(sugarLimit - effSugar);
  const kNaStr =
    effNa >= 300 ? `, K/Na=${round1(effK / effNa)} (цель ≥1.5)` : "";
  statusLines.push(
    `Электролиты и добавленный сахар${scopeNote}: ` +
      `Na ${effNa}/${naLimit} мг (${naLeft >= 0 ? `запас ${naLeft}` : `ПРЕВЫШЕН на ${Math.abs(naLeft)}`}), ` +
      `K ${effK}/${kGoal} мг (недобор ${kLeft}${kNaStr}), ` +
      `добавленный сахар ${effSugar}/${sugarLimit} г (${sugLeft >= 0 ? `запас ${sugLeft}` : `ПРЕВЫШЕН на ${Math.abs(sugLeft)}`}).`
  );

  if (ctx.plannedEntries.length > 0) {
    const plannedNames = ctx.plannedEntries
      .map((p) => `${p.name} ${p.grams}${p.unit ?? "г"}`)
      .join(", ");
    statusLines.push(`Уже в плане сегодня: ${plannedNames}.`);
  }

  const inventoryLines = resolved.map(({ idx, pantryItem, food, maxGrams }) => {
    const unit = food.isFluid ? "мл" : "г";
    const stockTxt =
      maxGrams === null
        ? "без лимита"
        : `${ctx.pantryStore.formatAmount(pantryItem, food)} (макс ${Math.round(maxGrams)} ${unit})`;
    const microParts: string[] = [];
    if (food.sodiumMgPer100 !== undefined) microParts.push(`Na ${food.sodiumMgPer100}`);
    if (food.potassiumMgPer100 !== undefined) microParts.push(`K ${food.potassiumMgPer100}`);
    if (food.sugarPer100 !== undefined && food.sugarPer100 > 0) {
      microParts.push(`сах ${food.sugarPer100}`);
    }
    if (food.isFluid) microParts.push(`вода ${food.waterPercent ?? 100}%`);
    return `[${idx}] ${food.name} | есть: ${stockTxt} | на 100${unit}: ${food.kcalPer100}ккал Б${food.proteinPer100} Ж${food.fatPer100} У${food.carbsPer100}${microParts.length ? " " + microParts.join(" ") : ""}`;
  });

  const scenarioGuidance = buildMealScenarioGuidance(
    ctx.mealType,
    calorieGoal,
    remainingKcal
  );

  const systemPrompt = [
    "Ты подбираешь 1–2 лаконичных варианта приёма пищи СТРОГО из списка продуктов дома.",
    scenarioGuidance,
    "Правила:",
    "1. Используй ТОЛЬКО номера [idx] из переданного списка «Дома». Не превышай доступный остаток (макс г/мл).",
    "2. Соблюдай дневные лимиты: не пробивай потолок жиров, лимит натрия и лимит добавленного сахара.",
    "3. Если натрий уже у лимита/превышен, или это ужин/вечернее окно — избегай солёного и сладкого, делай упор на калий и чистый белок.",
    "4. Порции реалистичные, кратные 5–10 г/мл (для штучных — кратно весу 1 шт, если логично). В одном варианте 1–3 сочетаемых позиции.",
    "5. Подбирай быстро и прикидочно, без долгих переборов — точные КБЖУ и электролиты плагин пересчитает сам.",
    "6. Поле note — предельно кратко (до 8 слов, без воды), например: «Белок и калий, минимум соли».",
    "Верни СТРОГО один валидный JSON без markdown и пояснений:",
    '{"options":[{"note":"краткая причина","items":[{"idx":1,"grams":180}]}]}',
  ].join("\n");

  const userPrompt = [
    ...statusLines,
    "",
    "Дома в наличии:",
    ...inventoryLines,
  ].join("\n");

  const byIdx = new Map(resolved.map((r) => [r.idx, r]));
  const byFoodId = new Map(resolved.map((r) => [r.food.id, r]));
  const byName = new Map(
    resolved.map((r) => [r.food.name.trim().toLowerCase(), r])
  );

  const res = await callAiChat<AiMealOption[]>(app, {
    systemPrompt,
    userPrompt,
    temperature: 0.25,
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

      const rawOptions = Array.isArray(parsed.options) ? parsed.options : [];
      if (rawOptions.length === 0) {
        return { ok: false, error: "Модель не вернула вариантов" };
      }

      const options: AiMealOption[] = [];

      for (const rawOpt of rawOptions.slice(0, 2)) {
        if (!rawOpt || typeof rawOpt !== "object") continue;
        const optObj = rawOpt as Record<string, unknown>;
        const rawItems = Array.isArray(optObj.items) ? optObj.items : [];
        if (rawItems.length === 0) continue;

        const merged = new Map<
          string,
          { entry: (typeof resolved)[number]; grams: number }
        >();

        for (const rawItem of rawItems) {
          if (!rawItem || typeof rawItem !== "object") continue;
          const itObj = rawItem as Record<string, unknown>;
          const idxNum = parsePosNum(itObj.idx ?? itObj.id);
          let entry =
            idxNum !== null ? byIdx.get(Math.round(idxNum)) : undefined;
          if (!entry && typeof itObj.foodId === "string") {
            entry = byFoodId.get(itObj.foodId.trim());
          }
          if (!entry && typeof itObj.name === "string") {
            entry = byName.get(itObj.name.trim().toLowerCase());
          }
          if (!entry) continue;

          const g = parsePosNum(itObj.grams ?? itObj.amount);
          if (g === null) continue;

          const prev = merged.get(entry.food.id);
          const summed = (prev ? prev.grams : 0) + g;
          const capped =
            entry.maxGrams !== null
              ? Math.min(entry.maxGrams, summed)
              : Math.min(1000, summed);
          const finalGrams = Math.max(5, Math.round(capped));
          merged.set(entry.food.id, { entry, grams: finalGrams });
        }

        if (merged.size === 0) continue;

        const items: AiMealOptionItem[] = [];
        let kcal = 0;
        let protein = 0;
        let fat = 0;
        let carbs = 0;
        let waterTotal = 0;
        let sodiumTotal = 0;
        let potassiumTotal = 0;
        let sugarTotal = 0;

        for (const { entry, grams } of merged.values()) {
          const calc = calculatePortionNutrition(entry.food, grams);
          items.push({
            food: entry.food,
            pantryItem: entry.pantryItem,
            grams,
            unit: calc.unit,
            kcal: calc.kcal,
            protein: calc.protein,
            fat: calc.fat,
            carbs: calc.carbs,
            waterMl: calc.waterMl,
            sodiumMg: calc.sodiumMg,
            potassiumMg: calc.potassiumMg,
            sugarG: calc.sugarG,
          });
          kcal += calc.kcal;
          protein += calc.protein;
          fat += calc.fat;
          carbs += calc.carbs;
          waterTotal += calc.waterMl;
          sodiumTotal += calc.sodiumMg ?? 0;
          potassiumTotal += calc.potassiumMg ?? 0;
          sugarTotal += calc.sugarG ?? 0;
        }

        options.push({
          note: cleanNote(optObj.note),
          items,
          kcal: Math.round(kcal),
          protein: round1(protein),
          fat: round1(fat),
          carbs: round1(carbs),
          waterMl: Math.round(waterTotal),
          sodiumMg: Math.round(sodiumTotal),
          potassiumMg: Math.round(potassiumTotal),
          sugarG: round1(sugarTotal),
        });
      }

      if (options.length === 0) {
        return { ok: false, error: "Варианты не совпали со списком наличия" };
      }

      return { ok: true, value: options };
    },
  });

  if (!res.ok) return res;
  return { ok: true, options: res.value, model: res.model };
}