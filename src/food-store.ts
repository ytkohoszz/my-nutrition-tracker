import { App, TFile, normalizePath } from "obsidian";
import {
  DEFAULT_FLUID_FOODS,
  FoodCatalogFileData,
  FoodItem,
  FoodQuality,
  PriceSource,
  cloneDefaultFoods,
  inferFoodQuality,
  makeFoodId,
} from "./types";

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function sanitizeFoodItem(raw: unknown): FoodItem | null {
  if (!raw || typeof raw !== "object") return null;
  const f = raw as Record<string, unknown>;
  const name = typeof f.name === "string" ? f.name.trim() : "";
  if (!name) return null;

  const num = (v: unknown, def = 0): number => {
    const n = typeof v === "number" ? v : Number(String(v ?? "").replace(",", "."));
    return Number.isFinite(n) && n >= 0 ? round1(n) : def;
  };

  const id =
    typeof f.id === "string" && f.id.trim() ? f.id.trim() : makeFoodId();

  const kcalPer100 = num(f.kcalPer100, 0);
  const proteinPer100 = num(f.proteinPer100, 0);
  const fatPer100 = num(f.fatPer100, 0);
  const carbsPer100 = num(f.carbsPer100, 0);
  const quality: FoodQuality =
    f.quality === "base" || f.quality === "treat"
      ? f.quality
      : inferFoodQuality({
          name,
          kcalPer100,
          proteinPer100,
          fatPer100,
          carbsPer100,
        });

  const optNum = (v: unknown): number | undefined => {
    if (v === undefined || v === null || v === "") return undefined;
    const n = typeof v === "number" ? v : Number(String(v).replace(",", "."));
    return Number.isFinite(n) && n >= 0 ? round1(n) : undefined;
  };

  const isFluid = Boolean(f.isFluid);
  const rawWaterPct = optNum(f.waterPercent);
  const waterPercent = isFluid
    ? Math.min(100, Math.max(0, Math.round(rawWaterPct ?? 100)))
    : undefined;

  const sodiumRaw = optNum(f.sodiumMgPer100);
  const potassiumRaw = optNum(f.potassiumMgPer100);
  const sugarRaw = optNum(f.sugarPer100);
  const packGramsRaw = optNum(f.packGrams);
  const priceRubRaw = optNum(f.priceRub);
  const priceSource: PriceSource | undefined =
    f.priceSource === "manual" || f.priceSource === "ai"
      ? f.priceSource
      : undefined;

  return {
    id,
    name,
    kcalPer100,
    proteinPer100,
    fatPer100,
    carbsPer100,
    defaultGrams: num(f.defaultGrams, 100) || 100,
    isFavorite: Boolean(f.isFavorite),
    quality,
    ...(isFluid ? { isFluid: true, waterPercent } : {}),
    ...(sodiumRaw !== undefined ? { sodiumMgPer100: Math.round(sodiumRaw) } : {}),
    ...(potassiumRaw !== undefined
      ? { potassiumMgPer100: Math.round(potassiumRaw) }
      : {}),
    ...(sugarRaw !== undefined ? { sugarPer100: sugarRaw } : {}),
    ...(packGramsRaw !== undefined && packGramsRaw > 0
      ? { packGrams: Math.round(packGramsRaw) }
      : {}),
    ...(priceRubRaw !== undefined && priceRubRaw > 0
      ? { priceRub: round1(priceRubRaw) }
      : {}),
    ...(priceRubRaw !== undefined && priceRubRaw > 0 && priceSource
      ? { priceSource }
      : {}),
    useCount: Math.max(0, Math.round(num(f.useCount, 0))),
    lastUsedAt: Math.max(0, Math.round(num(f.lastUsedAt, 0))),
  };
}

async function ensureParentFolder(app: App, filePath: string): Promise<void> {
  const parts = normalizePath(filePath).split("/").filter(Boolean);
  parts.pop();
  let cur = "";
  for (const part of parts) {
    cur = cur ? `${cur}/${part}` : part;
    if (!app.vault.getAbstractFileByPath(cur)) {
      try {
        await app.vault.createFolder(cur);
      } catch {
        // уже создана
      }
    }
  }
}

export class FoodCatalogStore {
  private app: App;
  private dbPath: string;
  private foods: FoodItem[] = cloneDefaultFoods();
  private saveTimer: number | null = null;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(app: App, dbPath: string) {
    this.app = app;
    this.dbPath = normalizePath(dbPath || "Знания/База продуктов.json");
  }

  async setDbPath(nextPath: string): Promise<void> {
    const clean = normalizePath(nextPath.trim() || "Знания/База продуктов.json");
    if (clean === this.dbPath) return;
    // Отложенные изменения должны уйти в старый файл до смены пути
    await this.flushAsync();
    this.dbPath = clean;
    if (this.app.vault.getAbstractFileByPath(clean) instanceof TFile) {
      await this.load();
    } else {
      // Нового файла ещё нет — переносим текущую базу, а не сбрасываем к дефолтам
      await this.saveNow();
    }
  }

  getDbPath(): string {
    return this.dbPath;
  }

async load(): Promise<void> {
    await this.flushAsync();
    const existing = this.app.vault.getAbstractFileByPath(this.dbPath);
    if (existing instanceof TFile) {
      try {
        const raw = await this.app.vault.read(existing);
        const parsed = JSON.parse(raw) as Partial<FoodCatalogFileData>;
        if (parsed && Array.isArray(parsed.foods)) {
          const valid = parsed.foods
            .map(sanitizeFoodItem)
            .filter((x): x is FoodItem => x !== null);
          this.foods = valid;
          if (this.ensureDefaultFluids()) {
            await this.saveNow();
          }
          return;
        }
      } catch {
        return;
      }
    }

    this.foods = cloneDefaultFoods();
    await this.saveNow();
  }

  private ensureDefaultFluids(): boolean {
    if (this.foods.some((f) => f.isFluid)) return false;
    const existingNames = new Set(
      this.foods.map((f) => f.name.trim().toLowerCase())
    );
    let added = false;
    for (const preset of DEFAULT_FLUID_FOODS) {
      if (!existingNames.has(preset.name.toLowerCase())) {
        this.foods.push({ ...preset });
        added = true;
      }
    }
    return added;
  }

  getAllFoods(): readonly FoodItem[] {
    return this.foods;
  }

  getSortedFoods(query = ""): FoodItem[] {
    const q = query.trim().toLowerCase();
    const filtered = q
      ? this.foods.filter((f) => f.name.toLowerCase().includes(q))
      : [...this.foods];

    return filtered.sort((a, b) => {
      if (Boolean(a.isFavorite) !== Boolean(b.isFavorite)) {
        return a.isFavorite ? -1 : 1;
      }
      if (b.lastUsedAt !== a.lastUsedAt) {
        return b.lastUsedAt - a.lastUsedAt;
      }
      if (b.useCount !== a.useCount) {
        return b.useCount - a.useCount;
      }
      return a.name.localeCompare(b.name, "ru");
    });
  }

  findById(id: string): FoodItem | undefined {
    return this.foods.find((f) => f.id === id);
  }

  upsertFood(
    draft: Omit<FoodItem, "id" | "useCount" | "lastUsedAt"> & { id?: string }
  ): FoodItem {
    const cleanName = draft.name.replace(/\s+/g, " ").trim();
    const existing = draft.id
      ? this.foods.find((f) => f.id === draft.id)
      : this.foods.find(
          (f) => f.name.toLowerCase() === cleanName.toLowerCase()
        );

    const resolvedQuality: FoodQuality =
      draft.quality === "base" || draft.quality === "treat"
        ? draft.quality
        : inferFoodQuality({
            name: cleanName,
            kcalPer100: draft.kcalPer100,
            proteinPer100: draft.proteinPer100,
            fatPer100: draft.fatPer100,
            carbsPer100: draft.carbsPer100,
          });

    const isFluid = Boolean(draft.isFluid);
    const waterPercent = isFluid
      ? Math.min(100, Math.max(0, Math.round(draft.waterPercent ?? 100)))
      : undefined;
    const sodiumMgPer100 =
      typeof draft.sodiumMgPer100 === "number" &&
      Number.isFinite(draft.sodiumMgPer100) &&
      draft.sodiumMgPer100 >= 0
        ? Math.round(draft.sodiumMgPer100)
        : undefined;
    const potassiumMgPer100 =
      typeof draft.potassiumMgPer100 === "number" &&
      Number.isFinite(draft.potassiumMgPer100) &&
      draft.potassiumMgPer100 >= 0
        ? Math.round(draft.potassiumMgPer100)
        : undefined;
    const sugarPer100 =
      typeof draft.sugarPer100 === "number" &&
      Number.isFinite(draft.sugarPer100) &&
      draft.sugarPer100 >= 0
        ? round1(draft.sugarPer100)
        : undefined;
    const packGrams =
      typeof draft.packGrams === "number" &&
      Number.isFinite(draft.packGrams) &&
      draft.packGrams > 0
        ? Math.round(draft.packGrams)
        : undefined;
    const priceRub =
      typeof draft.priceRub === "number" &&
      Number.isFinite(draft.priceRub) &&
      draft.priceRub > 0
        ? round1(draft.priceRub)
        : undefined;
    const priceSource: PriceSource | undefined =
      priceRub !== undefined
        ? draft.priceSource === "ai"
          ? "ai"
          : "manual"
        : undefined;

    if (existing) {
      existing.name = cleanName;
      existing.kcalPer100 = round1(draft.kcalPer100);
      existing.proteinPer100 = round1(draft.proteinPer100);
      existing.fatPer100 = round1(draft.fatPer100);
      existing.carbsPer100 = round1(draft.carbsPer100);
      existing.defaultGrams = round1(draft.defaultGrams || 100);
      existing.isFavorite = Boolean(draft.isFavorite);
      existing.quality = resolvedQuality;
      if (isFluid) {
        existing.isFluid = true;
        existing.waterPercent = waterPercent;
      } else {
        delete existing.isFluid;
        delete existing.waterPercent;
      }
      if (sodiumMgPer100 !== undefined) existing.sodiumMgPer100 = sodiumMgPer100;
      else delete existing.sodiumMgPer100;
      if (potassiumMgPer100 !== undefined)
        existing.potassiumMgPer100 = potassiumMgPer100;
      else delete existing.potassiumMgPer100;
      if (sugarPer100 !== undefined) existing.sugarPer100 = sugarPer100;
      else delete existing.sugarPer100;
      if (packGrams !== undefined) existing.packGrams = packGrams;
      else delete existing.packGrams;
      if (priceRub !== undefined) {
        existing.priceRub = priceRub;
        existing.priceSource = priceSource;
      } else {
        delete existing.priceRub;
        delete existing.priceSource;
      }
      this.requestSave();
      return existing;
    }

    const created: FoodItem = {
      id: makeFoodId(),
      name: cleanName,
      kcalPer100: round1(draft.kcalPer100),
      proteinPer100: round1(draft.proteinPer100),
      fatPer100: round1(draft.fatPer100),
      carbsPer100: round1(draft.carbsPer100),
      defaultGrams: round1(draft.defaultGrams || 100),
      isFavorite: Boolean(draft.isFavorite),
      quality: resolvedQuality,
      ...(isFluid ? { isFluid: true, waterPercent } : {}),
      ...(sodiumMgPer100 !== undefined ? { sodiumMgPer100 } : {}),
      ...(potassiumMgPer100 !== undefined ? { potassiumMgPer100 } : {}),
      ...(sugarPer100 !== undefined ? { sugarPer100 } : {}),
      ...(packGrams !== undefined ? { packGrams } : {}),
      ...(priceRub !== undefined ? { priceRub, priceSource } : {}),
      useCount: 1,
      lastUsedAt: Date.now(),
    };
    this.foods.push(created);
    this.requestSave();
    return created;
  }

  recordFoodUsage(foodId: string, usedGrams: number): void {
    const item = this.findById(foodId);
    if (!item) return;
    item.useCount = (item.useCount || 0) + 1;
    item.lastUsedAt = Date.now();
    if (usedGrams > 0) {
      item.defaultGrams = round1(usedGrams);
    }
    this.requestSave();
  }

  toggleFavorite(foodId: string): void {
    const item = this.findById(foodId);
    if (!item) return;
    item.isFavorite = !item.isFavorite;
    this.requestSave();
  }

  toggleQuality(foodId: string): FoodQuality | null {
    const item = this.findById(foodId);
    if (!item) return null;
    const cur: FoodQuality =
      item.quality === "base" || item.quality === "treat"
        ? item.quality
        : inferFoodQuality(item);
    item.quality = cur === "treat" ? "base" : "treat";
    this.requestSave();
    return item.quality;
  }

  updateFoodPurchaseMeta(
    foodId: string,
    patch: {
      packGrams?: number;
      priceRub?: number;
      priceSource?: PriceSource;
    }
  ): boolean {
    const item = this.findById(foodId);
    if (!item) return false;

    if (
      typeof patch.packGrams === "number" &&
      Number.isFinite(patch.packGrams) &&
      patch.packGrams > 0
    ) {
      item.packGrams = Math.round(patch.packGrams);
    } else {
      delete item.packGrams;
    }

    if (
      typeof patch.priceRub === "number" &&
      Number.isFinite(patch.priceRub) &&
      patch.priceRub > 0
    ) {
      item.priceRub = round1(patch.priceRub);
      item.priceSource = patch.priceSource === "ai" ? "ai" : "manual";
    } else {
      delete item.priceRub;
      delete item.priceSource;
    }

    this.requestSave();
    return true;
  }

  deleteFood(foodId: string): boolean {
    const idx = this.foods.findIndex((f) => f.id === foodId);
    if (idx === -1) return false;
    this.foods.splice(idx, 1);
    this.requestSave();
    return true;
  }

  requestSave(): void {
    if (this.saveTimer !== null) window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => {
      this.saveTimer = null;
      void this.saveNow();
    }, 200);
  }

async saveNow(): Promise<void> {
    const payload: FoodCatalogFileData = {
      version: 3,
      foods: this.foods.map((f) => ({ ...f })),
    };
    const jsonText = JSON.stringify(payload, null, 2);
    const targetPath = this.dbPath;

    const write = this.writeQueue.then(async () => {
      try {
        await ensureParentFolder(this.app, targetPath);
        const existing = this.app.vault.getAbstractFileByPath(targetPath);
        if (existing instanceof TFile) {
          await this.app.vault.modify(existing, jsonText);
        } else {
          await this.app.vault.create(targetPath, jsonText);
        }
      } catch {
        // игнорируем ошибки записи
      }
    });
    this.writeQueue = write;
    await write;
  }

  async flushAsync(): Promise<void> {
    if (this.saveTimer !== null) {
      window.clearTimeout(this.saveTimer);
      this.saveTimer = null;
      await this.saveNow();
    } else {
      await this.writeQueue;
    }
  }

  flush(): void {
    void this.flushAsync();
  }
}
