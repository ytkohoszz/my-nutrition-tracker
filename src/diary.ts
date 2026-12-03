import { App, TFile, normalizePath } from "obsidian";
import {
  DIARY_KEYS,
  DailyMacrosSummary,
  DailyMicroSummary,
  DailyWaterSummary,
  FoodUnit,
  HEALTH_GOAL_FILE_PATH,
  HealthGoalMode,
  HealthGoalSnapshot,
  LoggedFluidEntry,
  LoggedMealEntry,
  MANUAL_HABITS_PREFIX,
  NUTRITION_PLAN_FILE_PATH,
  NUTRITION_SECTION_HEADING,
  NutritionPlanFileData,
  NutritionPluginSettings,
  PlannedMealEntry,
  WATER_SECTION_HEADING,
  makePlanId,
} from "./types";

const MEAL_LINE_REGEX =
  /^-\s*(?:(\d{1,2}:\d{2})\s*·\s*)?(.+?)\s*·\s*([0-9]+(?:[.,][0-9]+)?)\s*(г|мл)(?:\s*\([^)]*\))?\s*·\s*([0-9]+(?:[.,][0-9]+)?)\s*ккал\s*·\s*Б:\s*([0-9]+(?:[.,][0-9]+)?)\s*·\s*Ж:\s*([0-9]+(?:[.,][0-9]+)?)\s*·\s*У:\s*([0-9]+(?:[.,][0-9]+)?)(?:\s*·\s*(.+))?\s*$/i;

const TAIL_WATER_RE = /(?:^|·)\s*Вода:\s*([0-9]+(?:[.,][0-9]+)?)\s*мл/i;
const TAIL_NA_RE = /(?:^|·)\s*Na:\s*([0-9]+(?:[.,][0-9]+)?)\s*мг/i;
const TAIL_K_RE = /(?:^|·)\s*K:\s*([0-9]+(?:[.,][0-9]+)?)\s*мг/i;
const TAIL_SUGAR_RE = /(?:^|·)\s*Сах:\s*([0-9]+(?:[.,][0-9]+)?)\s*г/i;
const TAIL_NATURAL_SUGAR_RE =
  /(?:^|·)\s*Прир\.?\s*сах(?:ар)?:\s*([0-9]+(?:[.,][0-9]+)?)\s*г/i;

const diaryWriteQueues = new Map<string, Promise<unknown>>();

function enqueueDiaryWrite<T>(filePath: string, task: () => Promise<T>): Promise<T> {
  const prev = diaryWriteQueues.get(filePath) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(task);
  diaryWriteQueues.set(filePath, next);
  void next.finally(() => {
    if (diaryWriteQueues.get(filePath) === next) {
      diaryWriteQueues.delete(filePath);
    }
  });
  return next;
}

function patchFrontmatterScalars(
  content: string,
  updates: Record<string, number | boolean | null>,
  eol: string
): string {
  const match = content.match(
    /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?=\r?\n|$)/
  );
  const emptyMatch = !match
    ? content.match(/^---[ \t]*\r?\n---[ \t]*(?=\r?\n|$)/)
    : null;

  let fmLines: string[];
  let bodyRest: string;

  if (match) {
    fmLines = (match[1] ?? "").split(/\r?\n/);
    bodyRest = content.slice(match[0].length);
  } else if (emptyMatch) {
    fmLines = [];
    bodyRest = content.slice(emptyMatch[0].length);
  } else {
    fmLines = [];
    bodyRest = content.length > 0 ? eol + content : "";
  }

  for (const [key, val] of Object.entries(updates)) {
    const keyRe = new RegExp(`^${key}\\s*:`);
    const idx = fmLines.findIndex((l) => keyRe.test(l));
    if (val === null) {
      if (idx !== -1) fmLines.splice(idx, 1);
    } else {
      const nextLine = `${key}: ${val}`;
      if (idx !== -1) {
        fmLines[idx] = nextLine;
      } else {
        fmLines.push(nextLine);
      }
    }
  }

  const fmBlock =
    fmLines.length > 0
      ? `---${eol}${fmLines.join(eol)}${eol}---`
      : `---${eol}---`;
  return fmBlock + bodyRest;
}

const FLUID_LINE_REGEX =
  /^-\s*(?:(\d{1,2}:\d{2})\s*·\s*)?(.+?)\s*·\s*([0-9]+(?:[.,][0-9]+)?)\s*мл(?:\s*·\s*=\s*([0-9]+(?:[.,][0-9]+)?)\s*мл(?:\s*воды)?)?\s*$/i;

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

export function todayLocalISO(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function currentTimeHHMM(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function formatDateRu(iso: string): string {
  const parts = iso.split("-");
  if (parts.length !== 3) return iso;
  return `${parts[2]}.${parts[1]}.${parts[0]}`;
}

function extractISODate(v: unknown): string {
  if (v === null || v === undefined) return "";
  const s = String(v).trim().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : "";
}

export function clearManualHabitOverrideForDate(
  dateISO: string,
  habitKey: string
): void {
  try {
    const storageKey = MANUAL_HABITS_PREFIX + dateISO;
    const raw = window.localStorage?.getItem(storageKey);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed && typeof parsed === "object" && habitKey in parsed) {
      delete parsed[habitKey];
      window.localStorage?.setItem(storageKey, JSON.stringify(parsed));
    }
  } catch {
    // игнорируем
  }
}

async function ensureFolder(app: App, folderPath: string): Promise<void> {
  let current = "";
  for (const part of normalizePath(folderPath).split("/").filter(Boolean)) {
    current = current ? `${current}/${part}` : part;
    if (!app.vault.getAbstractFileByPath(current)) {
      try {
        await app.vault.createFolder(current);
      } catch {
        // уже существует
      }
    }
  }
}

export function findAllDiaryFilesForDate(
  app: App,
  settings: NutritionPluginSettings,
  dateISO: string
): TFile[] {
  const folder = normalizePath(settings.diaryFolder || "Ежедневник").replace(
    /\/+$/,
    ""
  );
  const prefix = `${folder}/`;
  const matches: TFile[] = [];

  for (const f of app.vault.getMarkdownFiles()) {
    if (!f.path.startsWith(prefix)) continue;
    const fm = app.metadataCache.getFileCache(f)?.frontmatter;
    const byFm = fm && extractISODate(fm[DIARY_KEYS.date]) === dateISO;
    const byName = f.basename === dateISO;
    if (byFm || byName) {
      matches.push(f);
    }
  }

  return matches.sort((a, b) => {
    if (b.stat.mtime !== a.stat.mtime) return b.stat.mtime - a.stat.mtime;
    // При равном mtime предпочитаем вложенный путь ГГГГ/ММ - месяц/
    return b.path.split("/").length - a.path.split("/").length;
  });
}

export function findDiaryFileForDate(
  app: App,
  settings: NutritionPluginSettings,
  dateISO: string
): TFile | null {
  return findAllDiaryFilesForDate(app, settings, dateISO)[0] ?? null;
}

const MONTHS_RU: readonly string[] = [
  "январь",
  "февраль",
  "март",
  "апрель",
  "май",
  "июнь",
  "июль",
  "август",
  "сентябрь",
  "октябрь",
  "ноябрь",
  "декабрь",
];

export async function getOrCreateDiaryFile(
  app: App,
  settings: NutritionPluginSettings,
  dateISO: string
): Promise<TFile> {
  const found = findDiaryFileForDate(app, settings, dateISO);
  if (found) return found;

  const baseFolder = normalizePath(
    settings.diaryFolder || "Ежедневник"
  ).replace(/\/+$/, "");

  // Проверяем, используются ли в папке Ежедневник подпапки вида ГГГГ/ММ - месяц
  const prefix = `${baseFolder}/`;
  const usesNestedYearMonth = app.vault
    .getMarkdownFiles()
    .some(
      (f) =>
        f.path.startsWith(prefix) &&
        /\/\d{4}\/\d{2}\s*-\s*[^/]+\/\d{4}-\d{2}-\d{2}\.md$/i.test(f.path)
    );

  let targetFolder = baseFolder;
  const parts = dateISO.split("-");
  const yyyy = parts[0];
  const mm = parts[1];
  const mIdx = mm ? Number(mm) - 1 : -1;
  if (
    usesNestedYearMonth &&
    yyyy &&
    mm &&
    mIdx >= 0 &&
    mIdx < MONTHS_RU.length
  ) {
    targetFolder = normalizePath(
      `${baseFolder}/${yyyy}/${mm} - ${MONTHS_RU[mIdx]}`
    );
  }

  await ensureFolder(app, targetFolder);
  const targetPath = normalizePath(`${targetFolder}/${dateISO}.md`);
  const content = [
    "---",
    `${DIARY_KEYS.date}: "${dateISO}"`,
    "---",
    "",
    NUTRITION_SECTION_HEADING,
    "",
  ].join("\n");
  return await app.vault.create(targetPath, content);
}

function findAllNutritionSectionBounds(lines: string[]): Array<{
  headingIdx: number;
  endIdx: number;
}> {
  const sections: Array<{ headingIdx: number; endIdx: number }> = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = (lines[i] ?? "").trim();
    if (!/^##\s+Питание\s*$/i.test(trimmed)) continue;
    let endIdx = lines.length;
    for (let j = i + 1; j < lines.length; j++) {
      const nextTrimmed = (lines[j] ?? "").trim();
      if (/^#{1,2}\s+\S/.test(nextTrimmed)) {
        endIdx = j;
        break;
      }
    }
    sections.push({ headingIdx: i, endIdx });
    i = endIdx - 1;
  }
  return sections;
}

function findNutritionSectionBounds(lines: string[]): {
  headingIdx: number;
  endIdx: number;
} | null {
  return findAllNutritionSectionBounds(lines)[0] ?? null;
}

export function parseMealsFromDiaryContent(content: string): LoggedMealEntry[] {
  const lines = content.split(/\r?\n/);
  const sections = findAllNutritionSectionBounds(lines);
  if (sections.length === 0) return [];

  const entries: LoggedMealEntry[] = [];
  for (const bounds of sections) {
    for (let i = bounds.headingIdx + 1; i < bounds.endIdx; i++) {
      const line = (lines[i] ?? "").trim();
      if (!line.startsWith("-")) continue;
      const m = line.match(MEAL_LINE_REGEX);
      if (!m) continue;

      const timeStr = (m[1] ?? "").trim();
      const name = (m[2] ?? "").trim();
      const grams = Number((m[3] ?? "0").replace(",", "."));
      const rawUnit = (m[4] ?? "г").toLowerCase();
      const unit: FoodUnit = rawUnit === "мл" ? "мл" : "г";
      const kcal = Number((m[5] ?? "0").replace(",", "."));
      const protein = Number((m[6] ?? "0").replace(",", "."));
      const fat = Number((m[7] ?? "0").replace(",", "."));
      const carbs = Number((m[8] ?? "0").replace(",", "."));
      const tail = (m[9] ?? "").trim();

      if (!name || !Number.isFinite(grams)) continue;

      const parseTailNum = (re: RegExp): number | undefined => {
        if (!tail) return undefined;
        const tm = tail.match(re);
        if (!tm || !tm[1]) return undefined;
        const n = Number(tm[1].replace(",", "."));
        return Number.isFinite(n) && n >= 0 ? n : undefined;
      };

      const waterMl = parseTailNum(TAIL_WATER_RE);
      const sodiumMg = parseTailNum(TAIL_NA_RE);
      const potassiumMg = parseTailNum(TAIL_K_RE);
      const sugarG = parseTailNum(TAIL_SUGAR_RE);
      const naturalSugarG = parseTailNum(TAIL_NATURAL_SUGAR_RE);

      entries.push({
        lineIndex: i,
        rawLine: line,
        timeStr,
        name,
        grams: round1(grams),
        unit,
        kcal: Math.round(kcal),
        protein: round1(protein),
        fat: round1(fat),
        carbs: round1(carbs),
        ...(waterMl !== undefined ? { waterMl: Math.round(waterMl) } : {}),
        ...(sodiumMg !== undefined ? { sodiumMg: Math.round(sodiumMg) } : {}),
        ...(potassiumMg !== undefined
          ? { potassiumMg: Math.round(potassiumMg) }
          : {}),
        ...(sugarG !== undefined ? { sugarG: round1(sugarG) } : {}),
        ...(naturalSugarG !== undefined
          ? { naturalSugarG: round1(naturalSugarG) }
          : {}),
      });
    }
  }
  return entries;
}

export function sumDailyMacros(entries: LoggedMealEntry[]): DailyMacrosSummary {
  let kcal = 0;
  let protein = 0;
  let fat = 0;
  let carbs = 0;
  for (const e of entries) {
    kcal += e.kcal;
    protein += e.protein;
    fat += e.fat;
    carbs += e.carbs;
  }
  return {
    kcal: Math.round(kcal),
    protein: round1(protein),
    fat: round1(fat),
    carbs: round1(carbs),
  };
}

export function sumDailyMicros(entries: LoggedMealEntry[]): DailyMicroSummary {
  let waterMl = 0;
  let sodiumMg = 0;
  let potassiumMg = 0;
  let sugarG = 0;
  let naturalSugarG = 0;
  let trackedEntriesCount = 0;

  for (const e of entries) {
    if (typeof e.waterMl === "number" && e.waterMl > 0) {
      waterMl += e.waterMl;
    }
    const hasMicro =
      e.sodiumMg !== undefined ||
      e.potassiumMg !== undefined ||
      e.sugarG !== undefined ||
      e.naturalSugarG !== undefined;
    if (hasMicro) {
      trackedEntriesCount++;
      if (typeof e.sodiumMg === "number") sodiumMg += e.sodiumMg;
      if (typeof e.potassiumMg === "number") potassiumMg += e.potassiumMg;
      if (typeof e.sugarG === "number") sugarG += e.sugarG;
      if (typeof e.naturalSugarG === "number") naturalSugarG += e.naturalSugarG;
    }
  }

  return {
    waterMl: Math.round(waterMl),
    sodiumMg: Math.round(sodiumMg),
    potassiumMg: Math.round(potassiumMg),
    sugarG: round1(sugarG),
    naturalSugarG: round1(naturalSugarG),
    trackedEntriesCount,
  };
}

export function formatMealMarkdownLine(entry: {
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
  sugarG?: number;
  naturalSugarG?: number;
}): string {
  const unit = entry.unit ?? "г";
  const parts = [
    `- ${entry.timeStr} · ${entry.name} · ${round1(entry.grams)} ${unit} · ${Math.round(entry.kcal)} ккал · Б: ${round1(entry.protein)} · Ж: ${round1(entry.fat)} · У: ${round1(entry.carbs)}`,
  ];
  if (typeof entry.waterMl === "number" && entry.waterMl > 0) {
    parts.push(`Вода: ${Math.round(entry.waterMl)} мл`);
  }
  if (typeof entry.sodiumMg === "number" && entry.sodiumMg > 0) {
    parts.push(`Na: ${Math.round(entry.sodiumMg)} мг`);
  }
  if (typeof entry.potassiumMg === "number" && entry.potassiumMg > 0) {
    parts.push(`K: ${Math.round(entry.potassiumMg)} мг`);
  }
  if (typeof entry.sugarG === "number" && entry.sugarG > 0) {
    parts.push(`Сах: ${round1(entry.sugarG)} г`);
  }
  if (typeof entry.naturalSugarG === "number" && entry.naturalSugarG > 0) {
    parts.push(`Прир.сах: ${round1(entry.naturalSugarG)} г`);
  }
  return parts.join(" · ");
}

export function getDietThresholdPercent(
  settings: Pick<NutritionPluginSettings, "dietThresholdPercent">
): number {
  const raw = settings.dietThresholdPercent;
  if (typeof raw !== "number" || !Number.isFinite(raw)) return 95;
  return Math.min(100, Math.max(50, Math.round(raw)));
}

export function getDietThresholdKcal(
  goal: number | null | undefined,
  thresholdPercent = 95
): number | null {
  if (typeof goal !== "number" || !Number.isFinite(goal) || goal <= 0) {
    return null;
  }
  const pct = Math.min(100, Math.max(50, Math.round(thresholdPercent)));
  return Math.round((goal * pct) / 100);
}

export async function loadHealthGoalSnapshot(
  app: App
): Promise<HealthGoalSnapshot | null> {
  try {
    const adapter = app.vault.adapter;
    const path = normalizePath(HEALTH_GOAL_FILE_PATH);
    if (!(await adapter.exists(path))) return null;
    const raw = await adapter.read(path);
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return null;

    const modeRaw = parsed.mode;
    const mode: HealthGoalMode =
      modeRaw === "cut" || modeRaw === "bulk" || modeRaw === "maintain"
        ? modeRaw
        : "maintain";

    const toPos = (v: unknown): number | null => {
      if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return null;
      return Math.round(v);
    };

    return {
      version: typeof parsed.version === "number" ? parsed.version : 1,
      mode,
      estimatedTdee: toPos(parsed.estimatedTdee),
      targetCalories: toPos(parsed.targetCalories),
      targetProteinG: toPos(parsed.targetProteinG),
      targetFatMaxG: toPos(parsed.targetFatMaxG),
      targetCarbsG: toPos(parsed.targetCarbsG),
      targetWaterMl: toPos(parsed.targetWaterMl),
      updatedAt:
        typeof parsed.updatedAt === "string" ? parsed.updatedAt : undefined,
    };
  } catch {
    return null;
  }
}

export interface DietEvaluation {
  isDone: boolean;
  isOverLimit: boolean;
  minKcal: number;
  maxKcal: number | null;
}

export function evaluateDietCompletion(
  kcal: number,
  goal: number,
  thresholdPercent: number,
  mode: HealthGoalMode | null
): DietEvaluation {
  const pct = Math.min(100, Math.max(50, Math.round(thresholdPercent)));
  if (mode === "cut") {
    const tolerance = Math.max(5, 100 - pct);
    const maxKcal = Math.round((goal * (100 + tolerance)) / 100);
    const minKcal = Math.round(goal * 0.7);
    const isOverLimit = kcal > maxKcal;
    return {
      isDone: kcal >= minKcal && !isOverLimit,
      isOverLimit,
      minKcal,
      maxKcal,
    };
  }
  const minKcal = Math.round((goal * pct) / 100);
  return {
    isDone: kcal >= minKcal,
    isOverLimit: false,
    minKcal,
    maxKcal: null,
  };
}

function buildDiaryFrontmatterUpdates(
  settings: NutritionPluginSettings,
  dateISO: string,
  entries: LoggedMealEntry[],
  legacyFluidEntries: LoggedFluidEntry[],
  healthGoal: HealthGoalSnapshot | null,
  syncWaterClear: boolean
): {
  totals: DailyMacrosSummary;
  updates: Record<string, number | boolean | null>;
} {
  const totals = sumDailyMacros(entries);
  const micros = sumDailyMicros(entries);
  const legacyWaterMl = sumDailyWater(legacyFluidEntries).waterMl;
  const combinedWaterMl = micros.waterMl + legacyWaterMl;

  const activeGoalSnap = settings.syncWithHealthGoal ? healthGoal : null;
  const syncedGoal =
    activeGoalSnap?.targetCalories && activeGoalSnap.targetCalories > 0
      ? activeGoalSnap.targetCalories
      : null;

  const goal =
    syncedGoal ??
    (typeof settings.dailyCalorieGoal === "number" &&
    settings.dailyCalorieGoal > 0
      ? settings.dailyCalorieGoal
      : null);
  const thresholdPercent = getDietThresholdPercent(settings);

  if (goal !== null) {
    clearManualHabitOverrideForDate(dateISO, DIARY_KEYS.dietFlag);
  }

  const updates: Record<string, number | boolean | null> = {};

  if (entries.length === 0) {
    updates[DIARY_KEYS.caloriesKcal] = null;
    updates[DIARY_KEYS.proteinG] = null;
    updates[DIARY_KEYS.fatG] = null;
    updates[DIARY_KEYS.carbsG] = null;
    updates[DIARY_KEYS.sodiumMg] = null;
    updates[DIARY_KEYS.potassiumMg] = null;
    updates[DIARY_KEYS.sugarG] = null;
    updates[DIARY_KEYS.naturalSugarG] = null;
    if (goal !== null) {
      updates[DIARY_KEYS.dietFlag] = false;
    }
  } else {
    updates[DIARY_KEYS.caloriesKcal] = totals.kcal;
    updates[DIARY_KEYS.proteinG] = totals.protein;
    updates[DIARY_KEYS.fatG] = totals.fat;
    updates[DIARY_KEYS.carbsG] = totals.carbs;
    updates[DIARY_KEYS.sodiumMg] = micros.sodiumMg > 0 ? micros.sodiumMg : null;
    updates[DIARY_KEYS.potassiumMg] =
      micros.potassiumMg > 0 ? micros.potassiumMg : null;
    updates[DIARY_KEYS.sugarG] = micros.sugarG > 0 ? micros.sugarG : null;
    updates[DIARY_KEYS.naturalSugarG] =
      micros.naturalSugarG > 0 ? micros.naturalSugarG : null;

    if (goal !== null) {
      const ev = evaluateDietCompletion(
        totals.kcal,
        goal,
        thresholdPercent,
        activeGoalSnap?.mode ?? null
      );
      updates[DIARY_KEYS.dietFlag] = ev.isDone;
    }
  }

  if (combinedWaterMl > 0) {
    updates[DIARY_KEYS.waterMl] = combinedWaterMl;
  } else if (syncWaterClear) {
    updates[DIARY_KEYS.waterMl] = null;
  }

  return { totals, updates };
}

export async function syncMacrosToDiaryFrontmatter(
  app: App,
  settings: NutritionPluginSettings,
  diaryFile: TFile,
  dateISO: string,
  entries: LoggedMealEntry[],
  allowClearWhenEmpty = false,
  healthGoal: HealthGoalSnapshot | null = null,
  legacyFluidEntries: LoggedFluidEntry[] = [],
  syncWaterClear = false
): Promise<DailyMacrosSummary> {
  if (entries.length === 0 && !allowClearWhenEmpty) {
    return sumDailyMacros(entries);
  }

  let latestTotals = sumDailyMacros(entries);
  await enqueueDiaryWrite(diaryFile.path, async () => {
    await app.vault.process(diaryFile, (raw) => {
      const eol = raw.includes("\r\n") ? "\r\n" : "\n";
      const freshEntries = parseMealsFromDiaryContent(raw);
      const freshFluids = parseFluidsFromDiaryContent(raw);
      if (freshEntries.length === 0 && !allowClearWhenEmpty) {
        return raw;
      }
      const { totals, updates } = buildDiaryFrontmatterUpdates(
        settings,
        dateISO,
        freshEntries,
        freshFluids,
        healthGoal,
        syncWaterClear
      );
      latestTotals = totals;
      return patchFrontmatterScalars(raw, updates, eol);
    });
  });

  return latestTotals;
}

export async function appendMealToDiary(
  app: App,
  settings: NutritionPluginSettings,
  dateISO: string,
  meal: {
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
  },
  healthGoal: HealthGoalSnapshot | null = null
): Promise<void> {
  const file = await getOrCreateDiaryFile(app, settings, dateISO);
  const newLine = formatMealMarkdownLine({
    timeStr: currentTimeHHMM(),
    ...meal,
  });

  await enqueueDiaryWrite(file.path, async () => {
    await app.vault.process(file, (raw) => {
      const eol = raw.includes("\r\n") ? "\r\n" : "\n";
      const lines = raw.split(/\r?\n/);

      const bounds = findNutritionSectionBounds(lines);
      if (!bounds) {
        if (lines.length > 0 && (lines[lines.length - 1] ?? "").trim() !== "") {
          lines.push("");
        }
        lines.push(NUTRITION_SECTION_HEADING, newLine, "");
      } else {
        let insertIdx = bounds.endIdx;
        while (
          insertIdx > bounds.headingIdx + 1 &&
          (lines[insertIdx - 1] ?? "").trim() === ""
        ) {
          insertIdx--;
        }
        lines.splice(insertIdx, 0, newLine);
      }

      const withMeal = lines.join(eol);
      const updatedEntries = parseMealsFromDiaryContent(withMeal);
      const legacyFluids = parseFluidsFromDiaryContent(withMeal);
      const { updates } = buildDiaryFrontmatterUpdates(
        settings,
        dateISO,
        updatedEntries,
        legacyFluids,
        healthGoal,
        Boolean(meal.waterMl && meal.waterMl > 0)
      );
      return patchFrontmatterScalars(withMeal, updates, eol);
    });
  });
}

function findWaterSectionBounds(lines: string[]): {
  headingIdx: number;
  endIdx: number;
} | null {
  let headingIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = (lines[i] ?? "").trim();
    if (/^##\s+Вода\s*$/i.test(trimmed)) {
      headingIdx = i;
      break;
    }
  }
  if (headingIdx === -1) return null;

  let endIdx = lines.length;
  for (let i = headingIdx + 1; i < lines.length; i++) {
    const trimmed = (lines[i] ?? "").trim();
    if (/^#{1,2}\s+\S/.test(trimmed)) {
      endIdx = i;
      break;
    }
  }
  return { headingIdx, endIdx };
}

export function parseFluidsFromDiaryContent(
  content: string
): LoggedFluidEntry[] {
  const lines = content.split(/\r?\n/);
  const bounds = findWaterSectionBounds(lines);
  if (!bounds) return [];

  const entries: LoggedFluidEntry[] = [];
  for (let i = bounds.headingIdx + 1; i < bounds.endIdx; i++) {
    const line = (lines[i] ?? "").trim();
    if (!line.startsWith("-")) continue;
    const m = line.match(FLUID_LINE_REGEX);
    if (!m) continue;

    const timeStr = (m[1] ?? "").trim();
    const name = (m[2] ?? "").trim();
    const volumeMl = Number((m[3] ?? "0").replace(",", "."));
    const rawWaterMl = m[4] ? Number(m[4].replace(",", ".")) : volumeMl;

    if (!name || !Number.isFinite(volumeMl) || volumeMl <= 0) continue;
    const waterMl =
      Number.isFinite(rawWaterMl) && rawWaterMl > 0 ? rawWaterMl : volumeMl;

    entries.push({
      lineIndex: i,
      timeStr,
      name,
      volumeMl: Math.round(volumeMl),
      waterMl: Math.round(waterMl),
    });
  }
  return entries;
}

export function sumDailyWater(entries: LoggedFluidEntry[]): DailyWaterSummary {
  let volumeMl = 0;
  let waterMl = 0;
  for (const e of entries) {
    volumeMl += e.volumeMl;
    waterMl += e.waterMl;
  }
  return {
    volumeMl: Math.round(volumeMl),
    waterMl: Math.round(waterMl),
    count: entries.length,
  };
}

export function formatFluidMarkdownLine(entry: {
  timeStr: string;
  name: string;
  volumeMl: number;
  waterMl: number;
}): string {
  return `- ${entry.timeStr} · ${entry.name} · ${Math.round(entry.volumeMl)} мл · = ${Math.round(entry.waterMl)} мл воды`;
}

export async function syncWaterToDiaryFrontmatter(
  app: App,
  diaryFile: TFile,
  entries: LoggedFluidEntry[],
  allowClearWhenEmpty = false,
  mealWaterMl = 0
): Promise<DailyWaterSummary> {
  const totals = sumDailyWater(entries);
  const combinedWaterMl = totals.waterMl + Math.max(0, Math.round(mealWaterMl));
  if (entries.length === 0 && mealWaterMl <= 0 && !allowClearWhenEmpty) {
    return totals;
  }

  await app.fileManager.processFrontMatter(
    diaryFile,
    (fm: Record<string, unknown>) => {
      if (combinedWaterMl <= 0) {
        delete fm[DIARY_KEYS.waterMl];
      } else {
        fm[DIARY_KEYS.waterMl] = combinedWaterMl;
      }
    }
  );

  return {
    volumeMl: totals.volumeMl,
    waterMl: combinedWaterMl,
    count: totals.count,
  };
}

export async function appendFluidToDiary(
  app: App,
  settings: NutritionPluginSettings,
  dateISO: string,
  fluid: {
    name: string;
    volumeMl: number;
    waterMl: number;
  }
): Promise<void> {
  const file = await getOrCreateDiaryFile(app, settings, dateISO);
  const raw = await app.vault.read(file);
  const lines = raw.split(/\r?\n/);
  const newLine = formatFluidMarkdownLine({
    timeStr: currentTimeHHMM(),
    ...fluid,
  });

  const bounds = findWaterSectionBounds(lines);
  if (!bounds) {
    if (lines.length > 0 && (lines[lines.length - 1] ?? "").trim() !== "") {
      lines.push("");
    }
    lines.push(WATER_SECTION_HEADING, newLine, "");
  } else {
    let insertIdx = bounds.endIdx;
    while (
      insertIdx > bounds.headingIdx + 1 &&
      (lines[insertIdx - 1] ?? "").trim() === ""
    ) {
      insertIdx--;
    }
    lines.splice(insertIdx, 0, newLine);
  }

  const nextContent = lines.join("\n");
  await app.vault.modify(file, nextContent);

  const updatedEntries = parseFluidsFromDiaryContent(nextContent);
  const mealWaterMl = sumDailyMicros(parseMealsFromDiaryContent(nextContent)).waterMl;
  await syncWaterToDiaryFrontmatter(app, file, updatedEntries, true, mealWaterMl);
}

function sanitizePlannedMeal(raw: unknown): PlannedMealEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const name = typeof r.name === "string" ? r.name.trim() : "";
  const grams = Number(r.grams);
  const kcal = Number(r.kcal);
  const protein = Number(r.protein);
  const fat = Number(r.fat);
  const carbs = Number(r.carbs);
  if (!name || !Number.isFinite(grams) || grams <= 0) return null;

  const optPos = (v: unknown): number | undefined => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : undefined;
  };
  const waterMl = optPos(r.waterMl);
  const sodiumMg = optPos(r.sodiumMg);
  const potassiumMg = optPos(r.potassiumMg);
  const sugarG = optPos(r.sugarG);
  const naturalSugarG = optPos(r.naturalSugarG);
  const unit: FoodUnit | undefined = r.unit === "мл" ? "мл" : r.unit === "г" ? "г" : undefined;

  return {
    id: typeof r.id === "string" && r.id.trim() ? r.id.trim() : makePlanId(),
    foodId: typeof r.foodId === "string" && r.foodId.trim() ? r.foodId.trim() : undefined,
    name,
    grams: round1(grams),
    ...(unit ? { unit } : {}),
    kcal: Number.isFinite(kcal) && kcal >= 0 ? Math.round(kcal) : 0,
    protein: Number.isFinite(protein) && protein >= 0 ? round1(protein) : 0,
    fat: Number.isFinite(fat) && fat >= 0 ? round1(fat) : 0,
    carbs: Number.isFinite(carbs) && carbs >= 0 ? round1(carbs) : 0,
    ...(waterMl !== undefined ? { waterMl: Math.round(waterMl) } : {}),
    ...(sodiumMg !== undefined ? { sodiumMg: Math.round(sodiumMg) } : {}),
    ...(potassiumMg !== undefined ? { potassiumMg: Math.round(potassiumMg) } : {}),
    ...(sugarG !== undefined ? { sugarG: round1(sugarG) } : {}),
    ...(naturalSugarG !== undefined
      ? { naturalSugarG: round1(naturalSugarG) }
      : {}),
  };
}

async function readNutritionPlanFile(app: App): Promise<NutritionPlanFileData> {
  const empty: NutritionPlanFileData = { version: 1, byDate: {} };
  try {
    const adapter = app.vault.adapter;
    const path = normalizePath(NUTRITION_PLAN_FILE_PATH);
    if (!(await adapter.exists(path))) return empty;
    const raw = await adapter.read(path);
    const parsed = JSON.parse(raw) as Partial<NutritionPlanFileData>;
    if (!parsed || typeof parsed !== "object" || !parsed.byDate || typeof parsed.byDate !== "object") {
      return empty;
    }
    const cleanByDate: Record<string, PlannedMealEntry[]> = {};
    for (const [dateKey, list] of Object.entries(parsed.byDate)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey) || !Array.isArray(list)) continue;
      const valid = list
        .map(sanitizePlannedMeal)
        .filter((x): x is PlannedMealEntry => x !== null);
      if (valid.length > 0) cleanByDate[dateKey] = valid;
    }
    return { version: 1, byDate: cleanByDate };
  } catch {
    return empty;
  }
}

async function writeNutritionPlanFile(
  app: App,
  data: NutritionPlanFileData
): Promise<void> {
  const cutoffDate = new Date();
  cutoffDate.setDate(cutoffDate.getDate() - 14);
  const p = (n: number) => String(n).padStart(2, "0");
  const cutoffISO = `${cutoffDate.getFullYear()}-${p(cutoffDate.getMonth() + 1)}-${p(cutoffDate.getDate())}`;

  const pruned: Record<string, PlannedMealEntry[]> = {};
  for (const [dateKey, list] of Object.entries(data.byDate)) {
    if (dateKey >= cutoffISO && list.length > 0) {
      pruned[dateKey] = list;
    }
  }

  await ensureFolder(app, "_system");
  const path = normalizePath(NUTRITION_PLAN_FILE_PATH);
  await app.vault.adapter.write(
    path,
    JSON.stringify({ version: 1, byDate: pruned }, null, 2)
  );
}

export async function loadPlannedMealsForDate(
  app: App,
  dateISO: string
): Promise<PlannedMealEntry[]> {
  const data = await readNutritionPlanFile(app);
  return data.byDate[dateISO] ?? [];
}

export async function addPlannedMeal(
  app: App,
  dateISO: string,
  meal: Omit<PlannedMealEntry, "id">
): Promise<PlannedMealEntry> {
  const data = await readNutritionPlanFile(app);
  const created: PlannedMealEntry = {
    id: makePlanId(),
    foodId: meal.foodId,
    name: meal.name,
    grams: round1(meal.grams),
    ...(meal.unit ? { unit: meal.unit } : {}),
    kcal: Math.round(meal.kcal),
    protein: round1(meal.protein),
    fat: round1(meal.fat),
    carbs: round1(meal.carbs),
    ...(typeof meal.waterMl === "number" && meal.waterMl > 0
      ? { waterMl: Math.round(meal.waterMl) }
      : {}),
    ...(typeof meal.sodiumMg === "number"
      ? { sodiumMg: Math.round(meal.sodiumMg) }
      : {}),
    ...(typeof meal.potassiumMg === "number"
      ? { potassiumMg: Math.round(meal.potassiumMg) }
      : {}),
    ...(typeof meal.sugarG === "number" ? { sugarG: round1(meal.sugarG) } : {}),
    ...(typeof meal.naturalSugarG === "number"
      ? { naturalSugarG: round1(meal.naturalSugarG) }
      : {}),
  };
  const current = data.byDate[dateISO] ?? [];
  data.byDate[dateISO] = [...current, created];
  await writeNutritionPlanFile(app, data);
  return created;
}

export async function removePlannedMeal(
  app: App,
  dateISO: string,
  planId: string
): Promise<void> {
  const data = await readNutritionPlanFile(app);
  const current = data.byDate[dateISO];
  if (!current) return;
  const next = current.filter((item) => item.id !== planId);
  if (next.length > 0) {
    data.byDate[dateISO] = next;
  } else {
    delete data.byDate[dateISO];
  }
  await writeNutritionPlanFile(app, data);
}

export function sumPlannedMacros(
  entries: PlannedMealEntry[]
): DailyMacrosSummary {
  let kcal = 0;
  let protein = 0;
  let fat = 0;
  let carbs = 0;
  for (const e of entries) {
    kcal += e.kcal;
    protein += e.protein;
    fat += e.fat;
    carbs += e.carbs;
  }
  return {
    kcal: Math.round(kcal),
    protein: round1(protein),
    fat: round1(fat),
    carbs: round1(carbs),
  };
}

export async function deleteFluidFromDiary(
  app: App,
  settings: NutritionPluginSettings,
  dateISO: string,
  lineIndex: number
): Promise<void> {
  const file = findDiaryFileForDate(app, settings, dateISO);
  if (!file) return;

  await enqueueDiaryWrite(file.path, async () => {
    await app.vault.process(file, (raw) => {
      const eol = raw.includes("\r\n") ? "\r\n" : "\n";
      const lines = raw.split(/\r?\n/);
      if (lineIndex < 0 || lineIndex >= lines.length) return raw;
      if (!FLUID_LINE_REGEX.test((lines[lineIndex] ?? "").trim())) return raw;

      lines.splice(lineIndex, 1);
      const nextContent = lines.join(eol);
      const updatedFluids = parseFluidsFromDiaryContent(nextContent);
      const mealWaterMl = sumDailyMicros(
        parseMealsFromDiaryContent(nextContent)
      ).waterMl;
      const combinedWaterMl =
        sumDailyWater(updatedFluids).waterMl + mealWaterMl;
      return patchFrontmatterScalars(
        nextContent,
        { [DIARY_KEYS.waterMl]: combinedWaterMl > 0 ? combinedWaterMl : null },
        eol
      );
    });
  });
}

export async function deleteMealFromDiary(
  app: App,
  settings: NutritionPluginSettings,
  dateISO: string,
  lineIndex: number,
  healthGoal: HealthGoalSnapshot | null = null,
  expectedRawLine?: string
): Promise<void> {
  const file = findDiaryFileForDate(app, settings, dateISO);
  if (!file) return;

  await enqueueDiaryWrite(file.path, async () => {
    await app.vault.process(file, (raw) => {
      const eol = raw.includes("\r\n") ? "\r\n" : "\n";
      const lines = raw.split(/\r?\n/);

      let targetIdx = -1;
      const expectedTrim = expectedRawLine?.trim();
      if (
        lineIndex >= 0 &&
        lineIndex < lines.length &&
        MEAL_LINE_REGEX.test((lines[lineIndex] ?? "").trim()) &&
        (!expectedTrim || (lines[lineIndex] ?? "").trim() === expectedTrim)
      ) {
        targetIdx = lineIndex;
      } else if (expectedTrim) {
        for (const bounds of findAllNutritionSectionBounds(lines)) {
          for (let i = bounds.headingIdx + 1; i < bounds.endIdx; i++) {
            if ((lines[i] ?? "").trim() === expectedTrim) {
              targetIdx = i;
              break;
            }
          }
          if (targetIdx !== -1) break;
        }
      }

      if (targetIdx === -1) return raw;
      const targetLine = (lines[targetIdx] ?? "").trim();
      const removedHadWater = TAIL_WATER_RE.test(targetLine);
      lines.splice(targetIdx, 1);

      const withoutMeal = lines.join(eol);
      const updatedEntries = parseMealsFromDiaryContent(withoutMeal);
      const legacyFluids = parseFluidsFromDiaryContent(withoutMeal);
      const { updates } = buildDiaryFrontmatterUpdates(
        settings,
        dateISO,
        updatedEntries,
        legacyFluids,
        healthGoal,
        removedHadWater
      );
      return patchFrontmatterScalars(withoutMeal, updates, eol);
    });
  });
}
