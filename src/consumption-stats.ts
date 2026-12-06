import { App, TFile, normalizePath } from "obsidian";
import type { FoodCatalogStore } from "./food-store";
import type { PantryStore } from "./pantry-store";
import { parseMealsFromDiaryContent, sumDailyMacros, todayLocalISO } from "./diary";
import {
  DIARY_KEYS,
  FoodItem,
  FoodUnit,
  NutritionPluginSettings,
  PantryItem,
} from "./types";

export const DEFAULT_CONSUMPTION_WINDOW_DAYS = 28;
export const DEFAULT_LOW_STOCK_DAYS = 3;

export interface ProductConsumptionStat {
  key: string;
  name: string;
  foodId?: string;
  unit: FoodUnit;
  totalGrams: number;
  daysEaten: number;
  entriesCount: number;
  avgPortionGrams: number;
  weeklyGrams: number;
  dailyGrams: number;
  isRegular: boolean;
  hasReliableRate: boolean;
  isNew: boolean;
  activeValidDays: number;
  effectiveDays: number;
  firstEatenISO: string;
  lastEatenISO: string;
}

export interface ConsumptionReport {
  windowDays: number;
  validDays: number;
  byKey: Map<string, ProductConsumptionStat>;
  byFoodId: Map<string, ProductConsumptionStat>;
  items: ProductConsumptionStat[];
}

export interface PantryStockStatus {
  daysLeft: number;
  weeklyGrams: number;
  unit: FoodUnit;
  isLow: boolean;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function normName(s: string): string {
  return s.replace(/\s+/g, " ").trim().toLowerCase();
}

function extractISODate(v: unknown): string {
  if (v === null || v === undefined) return "";
  const s = String(v).trim().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : "";
}

function shiftLocalISO(baseISO: string, deltaDays: number): string {
  const parts = baseISO.split("-").map(Number);
  const d = new Date(parts[0] ?? 2026, (parts[1] ?? 1) - 1, parts[2] ?? 1);
  d.setDate(d.getDate() + deltaDays);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export async function computeConsumptionReport(params: {
  app: App;
  settings: NutritionPluginSettings;
  foodStore: FoodCatalogStore;
  calorieGoal: number | null;
  windowDays?: number;
}): Promise<ConsumptionReport> {
  const { app, settings, foodStore, calorieGoal } = params;
  const windowDays = Math.max(7, Math.round(params.windowDays ?? DEFAULT_CONSUMPTION_WINDOW_DAYS));

  const todayISO = todayLocalISO();
  const minISO = shiftLocalISO(todayISO, -windowDays);
  const maxISO = shiftLocalISO(todayISO, -1);

  const folder = normalizePath(settings.diaryFolder || "Ежедневник").replace(/\/+$/, "");
  const prefix = `${folder}/`;

  // Один проход по заметкам ежедневника: для каждой даты берём самый свежий файл
  const fileByDate = new Map<string, TFile>();
  for (const f of app.vault.getMarkdownFiles()) {
    if (!f.path.startsWith(prefix)) continue;
    const fm = app.metadataCache.getFileCache(f)?.frontmatter;
    const iso =
      (fm ? extractISODate(fm[DIARY_KEYS.date]) : "") ||
      extractISODate(f.basename);
    if (!iso || iso < minISO || iso > maxISO) continue;
    const prev = fileByDate.get(iso);
    if (!prev || f.stat.mtime > prev.stat.mtime) {
      fileByDate.set(iso, f);
    }
  }

  interface DayRecord {
    iso: string;
    totalKcal: number;
    entries: ReturnType<typeof parseMealsFromDiaryContent>;
  }

  const dayRecords: DayRecord[] = [];
  for (const [iso, file] of fileByDate) {
    try {
      const content = await app.vault.cachedRead(file);
      const entries = parseMealsFromDiaryContent(content);
      if (entries.length === 0) continue;
      const totals = sumDailyMacros(entries);
      dayRecords.push({ iso, totalKcal: totals.kcal, entries });
    } catch {
      // пропускаем нечитаемый файл
    }
  }

  const minFullDayKcal =
    calorieGoal !== null && calorieGoal > 0
      ? Math.round(calorieGoal * 0.5)
      : 1000;

  const fullDays = dayRecords.filter((d) => d.totalKcal >= minFullDayKcal);
  const usedDays = [...(fullDays.length >= 3 ? fullDays : dayRecords)].sort(
    (a, b) => a.iso.localeCompare(b.iso)
  );
  const validDays = usedDays.length;

  const byKey = new Map<string, ProductConsumptionStat>();
  const byFoodId = new Map<string, ProductConsumptionStat>();

  if (validDays === 0) {
    return { windowDays, validDays: 0, byKey, byFoodId, items: [] };
  }

  const foodByName = new Map<string, FoodItem>();
  for (const f of foodStore.getAllFoods()) {
    foodByName.set(normName(f.name), f);
  }

  const aggMap = new Map<
    string,
    {
      name: string;
      food?: FoodItem;
      unit: FoodUnit;
      totalGrams: number;
      daysSet: Set<string>;
      entriesCount: number;
      firstEatenISO: string;
      lastEatenISO: string;
    }
  >();

  for (const day of usedDays) {
    for (const e of day.entries) {
      if (!e.name || e.grams <= 0) continue;
      const key = normName(e.name);
      const matchedFood = foodByName.get(key);
      let agg = aggMap.get(key);
      if (!agg) {
        agg = {
          name: matchedFood?.name ?? e.name.trim(),
          food: matchedFood,
          unit: matchedFood?.isFluid ? "мл" : (e.unit ?? "г"),
          totalGrams: 0,
          daysSet: new Set<string>(),
          entriesCount: 0,
          firstEatenISO: day.iso,
          lastEatenISO: day.iso,
        };
        aggMap.set(key, agg);
      }
      agg.totalGrams += e.grams;
      agg.daysSet.add(day.iso);
      agg.entriesCount += 1;
      if (day.iso < agg.firstEatenISO) agg.firstEatenISO = day.iso;
      if (day.iso > agg.lastEatenISO) agg.lastEatenISO = day.iso;
    }
  }

  const minRegularDays = validDays >= 10 ? 3 : 2;
  const items: ProductConsumptionStat[] = [];

  for (const [key, agg] of aggMap) {
    const daysEaten = agg.daysSet.size;
    const isRegular = daysEaten >= minRegularDays;
    const hasReliableRate = isRegular;
    const avgPortionGrams = round1(
      agg.totalGrams / Math.max(1, agg.entriesCount)
    );

    const activeValidDays = usedDays.reduce(
      (acc, d) => acc + (d.iso >= agg.firstEatenISO ? 1 : 0),
      0
    );
    const daysBeforeFirst = Math.max(0, validDays - activeValidDays);
    const avgActiveGap = activeValidDays / Math.max(1, daysEaten);
    const isNew =
      hasReliableRate &&
      daysBeforeFirst >= 7 &&
      daysBeforeFirst >= avgActiveGap * 2.5;
    const effectiveDays = isNew ? Math.max(7, activeValidDays) : validDays;

    const dailyGrams = hasReliableRate ? agg.totalGrams / effectiveDays : 0;
    const weeklyGrams = hasReliableRate ? dailyGrams * 7 : 0;

    const stat: ProductConsumptionStat = {
      key,
      name: agg.name,
      foodId: agg.food?.id,
      unit: agg.unit,
      totalGrams: round1(agg.totalGrams),
      daysEaten,
      entriesCount: agg.entriesCount,
      avgPortionGrams,
      weeklyGrams: round1(weeklyGrams),
      dailyGrams: round1(dailyGrams),
      isRegular,
      hasReliableRate,
      isNew,
      activeValidDays,
      effectiveDays,
      firstEatenISO: agg.firstEatenISO,
      lastEatenISO: agg.lastEatenISO,
    };
    byKey.set(key, stat);
    if (stat.foodId) byFoodId.set(stat.foodId, stat);
    items.push(stat);
  }

  items.sort((a, b) => {
    if (a.isRegular !== b.isRegular) return a.isRegular ? -1 : 1;
    if (b.daysEaten !== a.daysEaten) return b.daysEaten - a.daysEaten;
    return a.isRegular
      ? b.weeklyGrams - a.weeklyGrams
      : b.totalGrams - a.totalGrams;
  });

  return { windowDays, validDays, byKey, byFoodId, items };
}

export function getPantryStockStatus(
  item: PantryItem,
  food: FoodItem | undefined,
  pantryStore: PantryStore,
  report: ConsumptionReport | null,
  thresholdDays = DEFAULT_LOW_STOCK_DAYS
): PantryStockStatus | null {
  if (!report || item.unlimited) return null;

  const stat =
    (item.foodId ? report.byFoodId.get(item.foodId) : undefined) ??
    report.byKey.get(normName(food?.name ?? item.foodName));

  if (!stat || !stat.isRegular || stat.dailyGrams <= 0) return null;

  const currentGrams = pantryStore.getEffectiveGrams(item, food);
  if (currentGrams === null) return null;

  const daysLeft = currentGrams / stat.dailyGrams;
  return {
    daysLeft: round1(daysLeft),
    weeklyGrams: Math.round(stat.weeklyGrams),
    unit: food?.isFluid ? "мл" : stat.unit,
    isLow: daysLeft < thresholdDays,
  };
}