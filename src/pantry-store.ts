import { App, normalizePath } from "obsidian";
import {
  FoodItem,
  PANTRY_FILE_PATH,
  PantryFileData,
  PantryItem,
  makePantryId,
} from "./types";

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function parsePositive(v: unknown): number | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  const n = typeof v === "number" ? v : Number(String(v).replace(",", "."));
  return Number.isFinite(n) && n > 0 ? round1(n) : undefined;
}

function sanitizePantryItem(raw: unknown): PantryItem | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const foodId = typeof r.foodId === "string" ? r.foodId.trim() : "";
  const foodName = typeof r.foodName === "string" ? r.foodName.trim() : "";
  if (!foodId && !foodName) return null;

  const id =
    typeof r.id === "string" && r.id.trim() ? r.id.trim() : makePantryId();
  const unlimited = Boolean(r.unlimited);
  const grams = unlimited ? undefined : parsePositive(r.grams);
  const pieces = unlimited ? undefined : parsePositive(r.pieces);

  if (!unlimited && grams === undefined && pieces === undefined) return null;

  const updatedAt =
    typeof r.updatedAt === "number" && Number.isFinite(r.updatedAt)
      ? Math.round(r.updatedAt)
      : Date.now();

  return {
    id,
    foodId,
    foodName,
    ...(unlimited ? { unlimited: true } : {}),
    ...(grams !== undefined ? { grams } : {}),
    ...(pieces !== undefined ? { pieces } : {}),
    updatedAt,
  };
}

export interface PantryUpsertDraft {
  id?: string;
  foodId: string;
  foodName: string;
  unlimited?: boolean;
  grams?: number;
  pieces?: number;
}

export class PantryStore {
  private app: App;
  private filePath: string;
  private items: PantryItem[] = [];
  private saveTimer: number | null = null;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(app: App, filePath = PANTRY_FILE_PATH) {
    this.app = app;
    this.filePath = normalizePath(filePath);
  }

  async load(): Promise<void> {
    await this.flushAsync();
    const adapter = this.app.vault.adapter;
    try {
      if (!(await adapter.exists(this.filePath))) {
        this.items = [];
        return;
      }
      const raw = (await adapter.read(this.filePath)).replace(/^\uFEFF/, "");
      const parsed = JSON.parse(raw) as Partial<PantryFileData>;
      if (parsed && Array.isArray(parsed.items)) {
        this.items = parsed.items
          .map(sanitizePantryItem)
          .filter((x): x is PantryItem => x !== null);
      }
    } catch {
      // оставляем текущее состояние в памяти
    }
  }

  getAllItems(): readonly PantryItem[] {
    return this.items;
  }

  getSortedItems(): PantryItem[] {
    return [...this.items].sort((a, b) => {
      if (Boolean(a.unlimited) !== Boolean(b.unlimited)) {
        return a.unlimited ? 1 : -1;
      }
      return b.updatedAt - a.updatedAt;
    });
  }

  findById(id: string): PantryItem | undefined {
    return this.items.find((i) => i.id === id);
  }

  findByFood(foodId?: string, foodName?: string): PantryItem | undefined {
    if (foodId) {
      const byId = this.items.find((i) => i.foodId === foodId);
      if (byId) return byId;
    }
    const clean = (foodName || "").trim().toLowerCase();
    if (clean) {
      return this.items.find((i) => i.foodName.trim().toLowerCase() === clean);
    }
    return undefined;
  }

  upsertItem(draft: PantryUpsertDraft): PantryItem | null {
    const cleanName = draft.foodName.replace(/\s+/g, " ").trim();
    const unlimited = Boolean(draft.unlimited);
    const grams = unlimited ? undefined : parsePositive(draft.grams);
    const pieces = unlimited ? undefined : parsePositive(draft.pieces);

    if (!unlimited && grams === undefined && pieces === undefined) {
      return null;
    }

    const existing = draft.id
      ? this.findById(draft.id)
      : this.findByFood(draft.foodId, cleanName);

    if (existing) {
      existing.foodId = draft.foodId || existing.foodId;
      existing.foodName = cleanName || existing.foodName;
      if (unlimited) {
        existing.unlimited = true;
        delete existing.grams;
        delete existing.pieces;
      } else {
        delete existing.unlimited;
        if (grams !== undefined) existing.grams = grams;
        else delete existing.grams;
        if (pieces !== undefined) existing.pieces = pieces;
        else delete existing.pieces;
      }
      existing.updatedAt = Date.now();
      this.requestSave();
      return existing;
    }

    const created: PantryItem = {
      id: makePantryId(),
      foodId: draft.foodId,
      foodName: cleanName,
      ...(unlimited ? { unlimited: true } : {}),
      ...(grams !== undefined ? { grams } : {}),
      ...(pieces !== undefined ? { pieces } : {}),
      updatedAt: Date.now(),
    };
    this.items.push(created);
    this.requestSave();
    return created;
  }

  removeItem(id: string): boolean {
    const idx = this.items.findIndex((i) => i.id === id);
    if (idx === -1) return false;
    this.items.splice(idx, 1);
    this.requestSave();
    return true;
  }

  syncFoodName(foodId: string, nextName: string): void {
    const clean = nextName.replace(/\s+/g, " ").trim();
    if (!foodId || !clean) return;
    const item = this.items.find((i) => i.foodId === foodId);
    if (item && item.foodName !== clean) {
      item.foodName = clean;
      this.requestSave();
    }
  }

  /**
   * Автосписание при логировании продукта в дневник.
   * Возвращает true, если остаток изменился или позиция исчерпалась и была удалена.
   */
  consumeByFood(
    foodId: string | undefined,
    foodName: string,
    consumedGrams: number,
    food?: FoodItem
  ): boolean {
    if (!Number.isFinite(consumedGrams) || consumedGrams <= 0) return false;
    const item = this.findByFood(foodId, foodName);
    if (!item || item.unlimited) return false;

    if (
      item.pieces !== undefined &&
      item.pieces > 0 &&
      item.grams !== undefined &&
      item.grams > 0
    ) {
      const totalGrams = item.pieces * item.grams;
      const nextTotal = round1(totalGrams - consumedGrams);
      if (nextTotal <= 0.5) {
        this.removeItem(item.id);
        return true;
      }
      const nextPieces = round1(nextTotal / item.grams);
      if (item.pieces <= 1 || nextPieces < 0.95) {
        item.grams = nextTotal;
        delete item.pieces;
      } else {
        item.pieces = nextPieces;
      }
      item.updatedAt = Date.now();
      this.requestSave();
      return true;
    }

    if (item.grams !== undefined && item.grams > 0) {
      const nextGrams = round1(item.grams - consumedGrams);
      if (nextGrams <= 0.5) {
        this.removeItem(item.id);
        return true;
      }
      item.grams = nextGrams;
      item.updatedAt = Date.now();
      this.requestSave();
      return true;
    }

    if (item.pieces !== undefined && item.pieces > 0) {
      const gramsPerPiece =
        food?.defaultGrams && food.defaultGrams > 0 ? food.defaultGrams : 100;
      const nextPieces = round1(item.pieces - consumedGrams / gramsPerPiece);
      if (nextPieces <= 0.05) {
        this.removeItem(item.id);
        return true;
      }
      item.pieces = nextPieces;
      item.updatedAt = Date.now();
      this.requestSave();
      return true;
    }

    return false;
  }

  /** Оценка доступного веса/объёма (null = без лимита) */
  getEffectiveGrams(item: PantryItem, food?: FoodItem): number | null {
    if (item.unlimited) return null;
    if (
      item.pieces !== undefined &&
      item.pieces > 0 &&
      item.grams !== undefined &&
      item.grams > 0
    ) {
      return Math.round(item.pieces * item.grams);
    }
    if (item.grams !== undefined && item.grams > 0) return item.grams;
    if (item.pieces !== undefined && item.pieces > 0) {
      const perPiece =
        food?.defaultGrams && food.defaultGrams > 0 ? food.defaultGrams : 100;
      return Math.round(item.pieces * perPiece);
    }
    return 0;
  }

  formatAmount(item: PantryItem, food?: FoodItem): string {
    if (item.unlimited) return "∞";
    const unit = food?.isFluid ? "мл" : "г";
    const fmt = (n: number) =>
      Number.isInteger(n) ? String(n) : String(round1(n)).replace(".", ",");
    if (
      item.pieces !== undefined &&
      item.pieces > 0 &&
      item.grams !== undefined &&
      item.grams > 0
    ) {
      return `${fmt(item.pieces)} × ${fmt(item.grams)} ${unit}`;
    }
    if (item.pieces !== undefined && item.pieces > 0) {
      return `${fmt(item.pieces)} шт`;
    }
    if (item.grams !== undefined && item.grams > 0) {
      return `${fmt(item.grams)} ${unit}`;
    }
    return "—";
  }

  requestSave(): void {
    if (this.saveTimer !== null) window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => {
      this.saveTimer = null;
      void this.saveNow();
    }, 200);
  }

  async saveNow(): Promise<void> {
    const payload: PantryFileData = {
      version: 1,
      items: this.items.map((i) => ({ ...i })),
    };
    const jsonText = JSON.stringify(payload, null, 2);
    const targetPath = this.filePath;

    const write = this.writeQueue.then(async () => {
      try {
        const adapter = this.app.vault.adapter;
        const folder = targetPath.split("/").slice(0, -1).join("/");
        if (folder && !(await adapter.exists(folder))) {
          try {
            await this.app.vault.createFolder(folder);
          } catch {
            // уже создана
          }
        }
        await adapter.write(targetPath, jsonText);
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