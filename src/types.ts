export const DIARY_KEYS = {
  date: "дата",
  weightKg: "вес_кг",
  caloriesKcal: "калории_ккал",
  proteinG: "белки_г",
  fatG: "жиры_г",
  carbsG: "углеводы_г",
  waterMl: "вода_мл",
  sodiumMg: "натрий_мг",
  potassiumMg: "калий_мг",
  sugarG: "сахар_г",
  naturalSugarG: "сахар_природный_г",
  dietFlag: "диета",
} as const;

export const NUTRITION_SECTION_HEADING = "## Питание";
export const WATER_SECTION_HEADING = "## Вода";
export const MANUAL_HABITS_PREFIX = "dh_today_manual_habits_v1:";
export const HEALTH_GOAL_FILE_PATH = "_system/health-goal.json";
export const NUTRITION_PLAN_FILE_PATH = "_system/nutrition-plan.json";

export type HealthGoalMode = "cut" | "maintain" | "bulk";

export interface HealthGoalSnapshot {
  version?: number;
  mode: HealthGoalMode;
  estimatedTdee?: number | null;
  targetCalories?: number | null;
  targetProteinG?: number | null;
  targetFatMaxG?: number | null;
  targetCarbsG?: number | null;
  targetWaterMl?: number | null;
  updatedAt?: string;
}

export interface FluidPreset {
  id: string;
  label: string;
  factor: number;
}

export const FLUID_PRESETS: readonly FluidPreset[] = [
  { id: "water", label: "Вода", factor: 1.0 },
  { id: "tea", label: "Чай", factor: 0.95 },
  { id: "coffee", label: "Кофе", factor: 0.8 },
  { id: "milk", label: "Молоко", factor: 0.9 },
  { id: "juice", label: "Сок", factor: 0.85 },
  { id: "other", label: "Другое", factor: 0.8 },
];

export const WATER_QUICK_AMOUNTS = [150, 200, 250, 300, 500] as const;

export interface LoggedFluidEntry {
  lineIndex: number;
  timeStr: string;
  name: string;
  volumeMl: number;
  waterMl: number;
}

export interface DailyWaterSummary {
  volumeMl: number;
  waterMl: number;
  count: number;
}

export type FoodUnit = "г" | "мл";
export type SugarType = "added" | "natural";

export interface PlannedMealEntry {
  id: string;
  foodId?: string;
  name: string;
  grams: number;
  unit?: FoodUnit;
  kcal: number;
  protein: number;
  fat: number;
  carbs: number;
  waterMl?: number;
  sodiumMg?: number;
  potassiumMg?: number;
  sugarG?: number;
  naturalSugarG?: number;
}

export interface NutritionPlanFileData {
  version: number;
  byDate: Record<string, PlannedMealEntry[]>;
}

export function makePlanId(): string {
  return (
    "pl_" +
    Date.now().toString(36) +
    "_" +
    Math.random().toString(36).slice(2, 7)
  );
}

export const HEALTH_GOAL_MODE_LABELS: Record<HealthGoalMode, string> = {
  cut: "Сушка",
  maintain: "Поддержание",
  bulk: "Набор",
};

export type FoodQuality = "base" | "treat";

export interface FoodItem {
  id: string;
  name: string;
  kcalPer100: number;
  proteinPer100: number;
  fatPer100: number;
  carbsPer100: number;
  defaultGrams: number;
  isFavorite?: boolean;
  quality?: FoodQuality;
  /** Является ли продукт жидкостью (учитывается в дневной цели воды) */
  isFluid?: boolean;
  /** Процент содержания воды в жидкости (0–100) */
  waterPercent?: number;
  /** Натрий, мг на 100 г/мл */
  sodiumMgPer100?: number;
  /** Калий, мг на 100 г/мл */
  potassiumMgPer100?: number;
  /** Сахар, г на 100 г/мл */
  sugarPer100?: number;
  /** Тип сахара: добавленный/свободный (входит в лимит ВОЗ) или природный */
  sugarType?: SugarType;
  useCount: number;
  lastUsedAt: number;
}

const TREAT_NAME_RE =
  /сникерс|милки|твикс|марс|баунти|киткат|шоколад|конфет|печень|вафл|пряник|торт|пирожн|пончик|круассан|булочк|чипс|сухарик|бургер|пицц|шаурм|фри|наггетс|кола|пепси|фанта|спрайт|газировк|энергетик|морожен|зефир|мармелад|нутелл|сырок|глазир|фастфуд|майонез|сосиск|колбас|кекс|маффин|брауни|донат|халв|козинак|батончик/i;
const BASE_NAME_RE =
  /протеин|орех|миндал|фундук|кешью|арахис|фисташк|семечк|авокадо|масло|яйц|творог|сырник|рыб|лосос|семг|форел|скумбр|сельд|куриц|курин|индейк|говядин|свинин|мясо|гречк|рис|овсян|макарон|хлеб|банан|яблок|ягод|овощ|капуст|молок|кефир|йогурт|плов|сыр\b/i;

export function inferFoodQuality(item: {
  name: string;
  kcalPer100: number;
  proteinPer100: number;
  fatPer100: number;
  carbsPer100: number;
}): FoodQuality {
  const n = (item.name || "").trim();
  if (/протеин/i.test(n)) return "base";
  if (TREAT_NAME_RE.test(n)) return "treat";
  if (BASE_NAME_RE.test(n)) return "base";

  // Ультрапереработанная связка: много жиров + много углеводов + мало белка
  if (
    item.kcalPer100 >= 320 &&
    item.fatPer100 >= 12 &&
    item.carbsPer100 >= 30 &&
    item.proteinPer100 < 10
  ) {
    return "treat";
  }
  // Сахарные сладости / конфеты
  if (
    item.kcalPer100 >= 300 &&
    item.carbsPer100 >= 70 &&
    item.proteinPer100 < 5
  ) {
    return "treat";
  }
  return "base";
}

const ADDED_SUGAR_NAME_RE =
  /сахар|сироп|мёд|мед\b|варень|джем|повидл|сгущен|сгущён|глазир|шоколад|конфет|печень|вафл|пряник|торт|пирожн|пончик|круассан|булочк|кекс|маффин|брауни|донат|халв|козинак|батончик|зефир|мармелад|пастил|морожен|нутелл|кола|пепси|фанта|спрайт|газировк|энергетик|лимонад|сок\b|нектар|компот|морс|сладк|кетчуп|соус|барбекю|терияки|сникерс|милки|твикс|марс|баунти|киткат|сырок/i;

const NATURAL_SUGAR_NAME_RE =
  /кураг|чернослив|изюм|финик|инжир|сухофрукт|банан|яблок|груш|апельсин|мандарин|киви|манго|ананас|виноград|персик|абрикос|слив[аыу]|черешн|вишн|клубник|малин|черник|голубик|ежевик|смородин|арбуз|дын[яи]|гранат|хурм|ягод|фрукт|морков|свекл|свёкл|тыкв|томат|помидор|перец|огурец|капуст|овощ|молок|кефир|ряженк|простокваш|творог|айран|тан\b|йогурт|латте|капучино|кофе с молоком/i;

export function inferSugarType(item: {
  name: string;
  quality?: FoodQuality;
}): SugarType {
  const n = (item.name || "").trim();
  if (ADDED_SUGAR_NAME_RE.test(n)) return "added";
  if (NATURAL_SUGAR_NAME_RE.test(n)) return "natural";
  return "added";
}

export interface FoodCatalogFileData {
  version: number;
  foods: FoodItem[];
}

export interface LoggedMealEntry {
  lineIndex: number;
  rawLine?: string;
  timeStr: string;
  name: string;
  grams: number;
  unit?: FoodUnit;
  kcal: number;
  protein: number;
  fat: number;
  carbs: number;
  waterMl?: number;
  sodiumMg?: number;
  potassiumMg?: number;
  /** Добавленный (свободный) сахар, г */
  sugarG?: number;
  /** Природный сахар, г (не входит в лимит ВОЗ) */
  naturalSugarG?: number;
}

export interface DailyMacrosSummary {
  kcal: number;
  protein: number;
  fat: number;
  carbs: number;
}

export interface DailyMicroSummary {
  waterMl: number;
  sodiumMg: number;
  potassiumMg: number;
  /** Добавленный (свободный) сахар, г */
  sugarG: number;
  /** Природный сахар, г */
  naturalSugarG: number;
  trackedEntriesCount: number;
}

export interface PortionNutrition extends DailyMacrosSummary {
  unit: FoodUnit;
  waterMl: number;
  sodiumMg?: number;
  potassiumMg?: number;
  sugarG?: number;
  naturalSugarG?: number;
}

export function calculatePortionNutrition(
  food: FoodItem | undefined,
  amount: number
): PortionNutrition {
  const isFluid = Boolean(food?.isFluid);
  const unit: FoodUnit = isFluid ? "мл" : "г";
  if (!food || !Number.isFinite(amount) || amount <= 0) {
    return { kcal: 0, protein: 0, fat: 0, carbs: 0, unit, waterMl: 0 };
  }
  const ratio = amount / 100;
  const r1 = (n: number) => Math.round(n * 10) / 10;

  let waterMl = 0;
  if (isFluid) {
    const pct =
      typeof food.waterPercent === "number" && Number.isFinite(food.waterPercent)
        ? Math.min(100, Math.max(0, food.waterPercent))
        : 100;
    waterMl = Math.round((amount * pct) / 100);
  }

  const rawSugarVal =
    typeof food.sugarPer100 === "number"
      ? r1(food.sugarPer100 * ratio)
      : undefined;
  const sugarType: SugarType = food.sugarType ?? inferSugarType(food);

  return {
    kcal: Math.round(food.kcalPer100 * ratio),
    protein: r1(food.proteinPer100 * ratio),
    fat: r1(food.fatPer100 * ratio),
    carbs: r1(food.carbsPer100 * ratio),
    unit,
    waterMl,
    sodiumMg:
      typeof food.sodiumMgPer100 === "number"
        ? Math.round(food.sodiumMgPer100 * ratio)
        : undefined,
    potassiumMg:
      typeof food.potassiumMgPer100 === "number"
        ? Math.round(food.potassiumMgPer100 * ratio)
        : undefined,
    sugarG:
      rawSugarVal !== undefined && sugarType === "added"
        ? rawSugarVal
        : undefined,
    naturalSugarG:
      rawSugarVal !== undefined && sugarType === "natural"
        ? rawSugarVal
        : undefined,
  };
}

export interface NutritionPluginSettings {
  diaryFolder: string;
  foodDbPath: string;
  /** null или 0 означает, что цель отключена (считается только факт) */
  dailyCalorieGoal: number | null;
  /** Дневная цель воды в мл (null или 0 — отключена) */
  dailyWaterGoalMl: number | null;
  /** Порог в % от дневной цели для автопроставления диета: true (50–100, по умолчанию 95) */
  dietThresholdPercent: number;
  /** Автосинхронизация цели калорий, БЖУ и воды из _system/health-goal.json */
  syncWithHealthGoal: boolean;
  /** Суточный потолок натрия (мг) для контроля отёчности */
  dailySodiumLimitMg: number;
  /** Суточная цель калия (мг) */
  dailyPotassiumGoalMg: number;
  /** Суточный лимит сахара (г) */
  dailySugarLimitG: number;
  /** Час начала вечернего окна (0–23), после которого усиливается контроль соли/сахара */
  eveningCutoffHour: number;
}

export const DEFAULT_SETTINGS: NutritionPluginSettings = {
  diaryFolder: "Ежедневник",
  foodDbPath: "Знания/База продуктов.json",
  dailyCalorieGoal: 2600,
  dailyWaterGoalMl: 2650,
  dietThresholdPercent: 95,
  syncWithHealthGoal: true,
  dailySodiumLimitMg: 2300,
  dailyPotassiumGoalMg: 3500,
  dailySugarLimitG: 35,
  eveningCutoffHour: 19,
};

export function makeFoodId(): string {
  return (
    "fd_" +
    Date.now().toString(36) +
    "_" +
    Math.random().toString(36).slice(2, 7)
  );
}

export const DEFAULT_FOODS: readonly FoodItem[] = [
  {
    id: "fd_cottage_cheese_5",
    name: "Творог 5%",
    kcalPer100: 121,
    proteinPer100: 17,
    fatPer100: 5,
    carbsPer100: 1.8,
    defaultGrams: 200,
    isFavorite: true,
    useCount: 5,
    lastUsedAt: 0,
  },
  {
    id: "fd_syrniki",
    name: "Сырники творожные",
    kcalPer100: 185,
    proteinPer100: 14.5,
    fatPer100: 7.5,
    carbsPer100: 15,
    defaultGrams: 180,
    isFavorite: true,
    useCount: 4,
    lastUsedAt: 0,
  },
  {
    id: "fd_whey_protein",
    name: "Протеин сывороточный",
    kcalPer100: 390,
    proteinPer100: 78,
    fatPer100: 5.5,
    carbsPer100: 7,
    defaultGrams: 30,
    isFavorite: true,
    useCount: 5,
    lastUsedAt: 0,
  },
  {
    id: "fd_eggs",
    name: "Яйцо куриное C1",
    kcalPer100: 157,
    proteinPer100: 12.7,
    fatPer100: 11.5,
    carbsPer100: 0.7,
    defaultGrams: 150,
    isFavorite: true,
    useCount: 4,
    lastUsedAt: 0,
  },
  {
    id: "fd_rice_boiled",
    name: "Рис отварной",
    kcalPer100: 116,
    proteinPer100: 2.2,
    fatPer100: 0.5,
    carbsPer100: 24.9,
    defaultGrams: 200,
    isFavorite: true,
    useCount: 3,
    lastUsedAt: 0,
  },
  {
    id: "fd_buckwheat_boiled",
    name: "Гречка отварная",
    kcalPer100: 110,
    proteinPer100: 4.2,
    fatPer100: 1.1,
    carbsPer100: 21.3,
    defaultGrams: 200,
    isFavorite: true,
    useCount: 3,
    lastUsedAt: 0,
  },
  {
    id: "fd_chicken_breast",
    name: "Куриное филе (готовое)",
    kcalPer100: 165,
    proteinPer100: 31,
    fatPer100: 3.6,
    carbsPer100: 0,
    defaultGrams: 150,
    isFavorite: true,
    useCount: 4,
    lastUsedAt: 0,
  },
  {
    id: "fd_oats_dry",
    name: "Овсяные хлопья (сухие)",
    kcalPer100: 352,
    proteinPer100: 12.3,
    fatPer100: 6.2,
    carbsPer100: 61.8,
    defaultGrams: 80,
    isFavorite: false,
    useCount: 2,
    lastUsedAt: 0,
  },
  {
    id: "fd_banana",
    name: "Банан",
    kcalPer100: 96,
    proteinPer100: 1.5,
    fatPer100: 0.5,
    carbsPer100: 21,
    defaultGrams: 120,
    isFavorite: false,
    useCount: 2,
    lastUsedAt: 0,
  },
];

export const DEFAULT_FLUID_FOODS: readonly FoodItem[] = [
  {
    id: "fd_fluid_water",
    name: "Вода",
    kcalPer100: 0,
    proteinPer100: 0,
    fatPer100: 0,
    carbsPer100: 0,
    defaultGrams: 300,
    isFavorite: true,
    quality: "base",
    isFluid: true,
    waterPercent: 100,
    sodiumMgPer100: 0,
    potassiumMgPer100: 0,
    sugarPer100: 0,
    useCount: 0,
    lastUsedAt: 0,
  },
  {
    id: "fd_fluid_tea",
    name: "Чай без сахара",
    kcalPer100: 0,
    proteinPer100: 0,
    fatPer100: 0,
    carbsPer100: 0,
    defaultGrams: 250,
    isFavorite: false,
    quality: "base",
    isFluid: true,
    waterPercent: 95,
    sodiumMgPer100: 2,
    potassiumMgPer100: 25,
    sugarPer100: 0,
    useCount: 0,
    lastUsedAt: 0,
  },
  {
    id: "fd_fluid_coffee",
    name: "Кофе чёрный",
    kcalPer100: 2,
    proteinPer100: 0.1,
    fatPer100: 0,
    carbsPer100: 0,
    defaultGrams: 200,
    isFavorite: false,
    quality: "base",
    isFluid: true,
    waterPercent: 85,
    sodiumMgPer100: 2,
    potassiumMgPer100: 49,
    sugarPer100: 0,
    useCount: 0,
    lastUsedAt: 0,
  },
  {
    id: "fd_fluid_milk_25",
    name: "Молоко 2.5%",
    kcalPer100: 52,
    proteinPer100: 2.8,
    fatPer100: 2.5,
    carbsPer100: 4.7,
    defaultGrams: 250,
    isFavorite: false,
    quality: "base",
    isFluid: true,
    waterPercent: 87,
    sodiumMgPer100: 44,
    potassiumMgPer100: 146,
    sugarPer100: 4.7,
    sugarType: "natural",
    useCount: 0,
    lastUsedAt: 0,
  },
];

export function cloneDefaultFoods(): FoodItem[] {
  return [...DEFAULT_FOODS, ...DEFAULT_FLUID_FOODS].map((f) => ({ ...f }));
}
