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
  calculatePortionNutrition,
} from "./types";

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
  totals: DailyMacrosSummary;
  micros: DailyMicroSummary;
  waterMl: number;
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

  const { totals, micros, waterMl, calorieGoal, waterGoalMl, healthGoal, settings } = ctx;
  const naLimit = settings.dailySodiumLimitMg || 2300;
  const kGoal = settings.dailyPotassiumGoalMg || 3500;
  const sugarLimit = settings.dailySugarLimitG || 35;
  const eveningHour = settings.eveningCutoffHour ?? 19;
  const isEvening = ctx.isToday && ctx.nowHour >= eveningHour;

  const pad2 = (n: number) => String(n).padStart(2, "0");
  const now = new Date();
  const timeStr = `${pad2(now.getHours())}:${pad2(now.getMinutes())}`;

  const statusLines: string[] = [];
  if (healthGoal?.mode) {
    statusLines.push(`Режим: ${HEALTH_GOAL_MODE_LABELS[healthGoal.mode]}. Время: ${timeStr}${isEvening ? ` (вечернее окно после ${eveningHour}:00)` : ""}.`);
  } else {
    statusLines.push(`Время: ${timeStr}${isEvening ? ` (вечернее окно после ${eveningHour}:00)` : ""}.`);
  }

  if (calorieGoal !== null) {
    const diff = calorieGoal - totals.kcal;
    statusLines.push(
      `Калории: ${totals.kcal} / ${calorieGoal} ккал (${diff >= 0 ? `осталось ${diff}` : `перебор +${Math.abs(diff)}`}).`
    );
  } else {
    statusLines.push(`Калории за день: ${totals.kcal} ккал.`);
  }

  const macroParts: string[] = [];
  const pTarget = healthGoal?.targetProteinG ?? null;
  const fMax = healthGoal?.targetFatMaxG ?? null;
  const cTarget = healthGoal?.targetCarbsG ?? null;
  macroParts.push(
    pTarget
      ? `Белок ${totals.protein} / ≥${pTarget} г (добрать ${round1(Math.max(0, pTarget - totals.protein))} г)`
      : `Белок ${totals.protein} г`
  );
  macroParts.push(
    fMax
      ? `Жиры ${totals.fat} / ≤${fMax} г (запас ${round1(Math.max(0, fMax - totals.fat))} г)`
      : `Жиры ${totals.fat} г`
  );
  macroParts.push(
    cTarget
      ? `Углеводы ${totals.carbs} / ~${cTarget} г`
      : `Углеводы ${totals.carbs} г`
  );
  statusLines.push(`БЖУ: ${macroParts.join("; ")}.`);

  if (waterGoalMl !== null) {
    const wLeft = Math.max(0, waterGoalMl - waterMl);
    statusLines.push(`Вода: ${waterMl} / ${waterGoalMl} мл (недобор ${wLeft} мл).`);
  }

  const naLeft = naLimit - micros.sodiumMg;
  const kLeft = Math.max(0, kGoal - micros.potassiumMg);
  const sugLeft = round1(sugarLimit - micros.sugarG);
  const kNaStr =
    micros.sodiumMg >= 300
      ? `, K/Na=${round1(micros.potassiumMg / micros.sodiumMg)} (цель ≥1.5)`
      : "";
  statusLines.push(
    `Электролиты и добавленный сахар: ` +
      `Na ${micros.sodiumMg}/${naLimit} мг (${naLeft >= 0 ? `запас ${naLeft}` : `ПРЕВЫШЕН на ${Math.abs(naLeft)}`}), ` +
      `K ${micros.potassiumMg}/${kGoal} мг (недобор ${kLeft}${kNaStr}), ` +
      `добавленный сахар ${micros.sugarG}/${sugarLimit} г (${sugLeft >= 0 ? `запас ${sugLeft}` : `ПРЕВЫШЕН на ${Math.abs(sugLeft)}`}).`
  );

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

  const systemPrompt = [
    "Ты подбираешь 1–2 лаконичных варианта приёма пищи или перекуса СТРОГО из списка продуктов дома, чтобы закрыть остаток дневной цели.",
    "Правила:",
    "1. Используй ТОЛЬКО номера [idx] из переданного списка «Дома». Не превышай доступный остаток (макс г/мл).",
    "2. Закрывай остаток калорий и белка, не пробивая потолок жиров, лимит натрия и лимит добавленного сахара.",
    "3. Если натрий уже у лимита/превышен или сейчас вечернее окно — избегай солёных и сладких позиций, делай упор на калий и чистый белок.",
    "4. Если калории уже закрыты, а есть недобор по воде/калию — предложи лёгкий вариант (напиток без сахара, фрукт/овощ, творог).",
    "5. Порции реалистичные, кратные 5–10 г/мл. В одном варианте 1–3 сочетаемых позиции.",
    "6. Подбирай быстро и прикидочно, без долгих переборов — точные КБЖУ и электролиты плагин пересчитает сам.",
    "7. Поле note — предельно кратко (до 8 слов, без воды), например: «Закроет белок и калий, минимум соли».",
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