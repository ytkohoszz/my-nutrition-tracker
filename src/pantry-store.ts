import { App, normalizePath } from "obsidian";
import {
  FoodItem,
  LoggedPantryDeduction,
  PANTRY_FILE_PATH,
  PantryDeduction,
  PantryDeductionUnitMode,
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

const DEDUCTION_TTL_MS = 14 * 24 * 60 * 60 * 1000;

function sanitizeLoggedDeduction(raw: unknown): LoggedPantryDeduction | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const dateISO = typeof r.dateISO === "string" ? r.dateISO.trim() : "";
  const rawLine = typeof r.rawLine === "string" ? r.rawLine.trim() : "";
  const dRaw = r.deduction as Record<string, unknown> | undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateISO) || !rawLine || !dRaw || typeof dRaw !== "object") {
    return null;
  }
  const foodId = typeof dRaw.foodId === "string" ? dRaw.foodId.trim() : "";
  const foodName = typeof dRaw.foodName === "string" ? dRaw.foodName.trim() : "";
  const grams = parsePositive(dRaw.grams);
  if ((!foodId && !foodName) || grams === undefined) return null;

  const unitMode: PantryDeductionUnitMode =
    dRaw.unitMode === "pieces" || dRaw.unitMode === "pieces_grams"
      ? dRaw.unitMode
      : "grams";
  const pieceGrams = parsePositive(dRaw.pieceGrams);
  const pieces = parsePositive(dRaw.pieces);
  const createdAt =
    typeof r.createdAt === "number" && Number.isFinite(r.createdAt)
      ? Math.round(r.createdAt)
      : Date.now();

  return {
    dateISO,
    rawLine,
    deduction: {
      foodId,
      foodName,
      grams,
      unitMode,
      ...(pieceGrams !== undefined ? { pieceGrams } : {}),
      ...(pieces !== undefined ? { pieces } : {}),
    },
    createdAt,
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
  private loggedDeductions: LoggedPantryDeduction[] = [];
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
        this.loggedDeductions = [];
        return;
      }
      const raw = (await adapter.read(this.filePath)).replace(/^\uFEFF/, "");
      const parsed = JSON.parse(raw) as Partial<PantryFileData>;
      if (parsed && Array.isArray(parsed.items)) {
        this.items = parsed.items
          .map(sanitizePantryItem)
          .filter((x): x is PantryItem => x !== null);
      }
      if (parsed && Array.isArray(parsed.loggedDeductions)) {
        const cutoff = Date.now() - DEDUCTION_TTL_MS;
        this.loggedDeductions = parsed.loggedDeductions
          .map(sanitizeLoggedDeduction)
          .filter(
            (x): x is LoggedPantryDeduction =>
              x !== null && x.createdAt >= cutoff
          );
      } else {
        this.loggedDeductions = [];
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
   * Списание продукта из наличия (при добавлении в план или дневник).
   * Возвращает чек фактически списанного количества для точного возврата при отмене.
   */
  consumeByFood(
    foodId: string | undefined,
    foodName: string,
    consumedGrams: number,
    food?: FoodItem
  ): PantryDeduction | null {
    if (!Number.isFinite(consumedGrams) || consumedGrams <= 0) return null;
    const item = this.findByFood(foodId, foodName);
    if (!item || item.unlimited) return null;

    if (
      item.pieces !== undefined &&
      item.pieces > 0 &&
      item.grams !== undefined &&
      item.grams > 0
    ) {
      const pieceGrams = item.grams;
      const totalGrams = item.pieces * pieceGrams;
      const actualGrams = round1(Math.min(totalGrams, consumedGrams));
      if (actualGrams <= 0) return null;

      const receipt: PantryDeduction = {
        foodId: item.foodId,
        foodName: item.foodName,
        grams: actualGrams,
        unitMode: "pieces_grams",
        pieceGrams,
        pieces: round1(actualGrams / pieceGrams),
      };

      const nextTotal = round1(totalGrams - actualGrams);
      if (nextTotal <= 0.5) {
        this.removeItem(item.id);
        return receipt;
      }
      const nextPieces = round1(nextTotal / pieceGrams);
      if (item.pieces <= 1 || nextPieces < 0.95) {
        item.grams = nextTotal;
        delete item.pieces;
      } else {
        item.pieces = nextPieces;
      }
      item.updatedAt = Date.now();
      this.requestSave();
      return receipt;
    }

    if (item.grams !== undefined && item.grams > 0) {
      const actualGrams = round1(Math.min(item.grams, consumedGrams));
      if (actualGrams <= 0) return null;

      const receipt: PantryDeduction = {
        foodId: item.foodId,
        foodName: item.foodName,
        grams: actualGrams,
        unitMode: "grams",
      };

      const nextGrams = round1(item.grams - actualGrams);
      if (nextGrams <= 0.5) {
        this.removeItem(item.id);
        return receipt;
      }
      item.grams = nextGrams;
      item.updatedAt = Date.now();
      this.requestSave();
      return receipt;
    }

    if (item.pieces !== undefined && item.pieces > 0) {
      const gramsPerPiece =
        food?.defaultGrams && food.defaultGrams > 0 ? food.defaultGrams : 100;
      const totalGrams = item.pieces * gramsPerPiece;
      const actualGrams = round1(Math.min(totalGrams, consumedGrams));
      const actualPieces = round1(
        Math.min(item.pieces, actualGrams / gramsPerPiece)
      );
      if (actualPieces <= 0) return null;

      const receipt: PantryDeduction = {
        foodId: item.foodId,
        foodName: item.foodName,
        grams: actualGrams,
        unitMode: "pieces",
        pieceGrams: gramsPerPiece,
        pieces: actualPieces,
      };

      const nextPieces = round1(item.pieces - actualPieces);
      if (nextPieces <= 0.05) {
        this.removeItem(item.id);
        return receipt;
      }
      item.pieces = nextPieces;
      item.updatedAt = Date.now();
      this.requestSave();
      return receipt;
    }

    return null;
  }

  /**
   * Точный возврат ранее списанного объёма при удалении позиции из плана.
   * Восстанавливает как частично списанные, так и полностью удалённые позиции.
   */
  restoreDeduction(deduction: PantryDeduction): boolean {
    if (!deduction || !Number.isFinite(deduction.grams) || deduction.grams <= 0) {
      return false;
    }

    const existing = this.findByFood(deduction.foodId, deduction.foodName);
    if (existing) {
      if (existing.unlimited) return false;

      if (
        existing.pieces !== undefined &&
        existing.pieces > 0 &&
        existing.grams !== undefined &&
        existing.grams > 0
      ) {
        const nextTotal = existing.pieces * existing.grams + deduction.grams;
        existing.pieces = round1(nextTotal / existing.grams);
      } else if (existing.grams !== undefined && existing.grams > 0) {
        const nextTotal = round1(existing.grams + deduction.grams);
        if (
          deduction.unitMode === "pieces_grams" &&
          deduction.pieceGrams &&
          deduction.pieceGrams > 0 &&
          nextTotal >= deduction.pieceGrams - 0.5
        ) {
          existing.pieces = round1(nextTotal / deduction.pieceGrams);
          existing.grams = deduction.pieceGrams;
        } else {
          existing.grams = nextTotal;
        }
      } else if (existing.pieces !== undefined && existing.pieces > 0) {
        const addPieces =
          deduction.pieces && deduction.pieces > 0
            ? deduction.pieces
            : deduction.pieceGrams && deduction.pieceGrams > 0
              ? deduction.grams / deduction.pieceGrams
              : 1;
        existing.pieces = round1(existing.pieces + addPieces);
      } else {
        existing.grams = round1(deduction.grams);
      }

      existing.updatedAt = Date.now();
      this.requestSave();
      return true;
    }

    const created: PantryItem = {
      id: makePantryId(),
      foodId: deduction.foodId,
      foodName: deduction.foodName,
      updatedAt: Date.now(),
    };

    if (
      deduction.unitMode === "pieces_grams" &&
      deduction.pieceGrams &&
      deduction.pieceGrams > 0
    ) {
      const restoredPieces = round1(deduction.grams / deduction.pieceGrams);
      if (restoredPieces >= 0.95) {
        created.pieces = restoredPieces;
        created.grams = deduction.pieceGrams;
      } else {
        created.grams = round1(deduction.grams);
      }
    } else if (deduction.unitMode === "pieces") {
      const restoredPieces = round1(
        deduction.pieces && deduction.pieces > 0
          ? deduction.pieces
          : deduction.pieceGrams && deduction.pieceGrams > 0
            ? deduction.grams / deduction.pieceGrams
            : 1
      );
      created.pieces = restoredPieces;
    } else {
      created.grams = round1(deduction.grams);
    }

    this.items.push(created);
    this.requestSave();
    return true;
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

  /** Пополнение запаса при переносе купленного из списка покупок */
  addPurchasedStock(params: {
    foodId?: string;
    foodName: string;
    grams: number;
    packs?: number;
    packGrams?: number;
    food?: FoodItem;
  }): boolean {
    const addedGrams = round1(params.grams);
    if (!Number.isFinite(addedGrams) || addedGrams <= 0) return false;
    const cleanName = params.foodName.replace(/\s+/g, " ").trim();
    if (!cleanName) return false;

    const existing = this.findByFood(params.foodId, cleanName);
    if (existing) {
      if (existing.unlimited) return false;

      if (
        existing.pieces !== undefined &&
        existing.pieces > 0 &&
        existing.grams !== undefined &&
        existing.grams > 0
      ) {
        const nextTotal = existing.pieces * existing.grams + addedGrams;
        existing.pieces = round1(nextTotal / existing.grams);
      } else if (existing.grams !== undefined && existing.grams > 0) {
        existing.grams = round1(existing.grams + addedGrams);
      } else if (existing.pieces !== undefined && existing.pieces > 0) {
        const perPiece =
          params.food?.defaultGrams && params.food.defaultGrams > 0
            ? params.food.defaultGrams
            : params.packGrams && params.packGrams > 0
              ? params.packGrams
              : 100;
        existing.pieces = round1(existing.pieces + addedGrams / perPiece);
      } else {
        existing.grams = addedGrams;
      }

      if (params.foodId && !existing.foodId) existing.foodId = params.foodId;
      existing.updatedAt = Date.now();
      this.requestSave();
      return true;
    }

    const created: PantryItem = {
      id: makePantryId(),
      foodId: params.foodId ?? "",
      foodName: cleanName,
      updatedAt: Date.now(),
    };

    if (
      params.packs &&
      params.packs > 0 &&
      params.packGrams &&
      params.packGrams > 0
    ) {
      created.pieces = Math.round(params.packs);
      created.grams = Math.round(params.packGrams);
    } else {
      created.grams = addedGrams;
    }

    this.items.push(created);
    this.requestSave();
    return true;
  }

  recordLoggedDeduction(
    dateISO: string,
    rawLine: string,
    deduction: PantryDeduction
  ): void {
    const cleanLine = rawLine.trim();
    if (!dateISO || !cleanLine) return;
    const cutoff = Date.now() - DEDUCTION_TTL_MS;
    this.loggedDeductions = this.loggedDeductions.filter(
      (d) => d.createdAt >= cutoff
    );
    this.loggedDeductions.push({
      dateISO,
      rawLine: cleanLine,
      deduction: { ...deduction },
      createdAt: Date.now(),
    });
    this.requestSave();
  }

  popLoggedDeduction(
    dateISO: string,
    rawLine: string | undefined,
    foodName: string,
    grams: number
  ): PantryDeduction | null {
    const cleanLine = rawLine?.trim() ?? "";
    let matchIdx = -1;

    if (cleanLine) {
      for (let i = this.loggedDeductions.length - 1; i >= 0; i--) {
        const entry = this.loggedDeductions[i];
        if (entry && entry.dateISO === dateISO && entry.rawLine === cleanLine) {
          matchIdx = i;
          break;
        }
      }
    }

    if (matchIdx === -1) {
      const cleanName = foodName.trim().toLowerCase();
      for (let i = this.loggedDeductions.length - 1; i >= 0; i--) {
        const entry = this.loggedDeductions[i];
        if (
          entry &&
          entry.dateISO === dateISO &&
          entry.deduction.foodName.trim().toLowerCase() === cleanName &&
          entry.deduction.grams <= grams + 0.5
        ) {
          matchIdx = i;
          break;
        }
      }
    }

    if (matchIdx === -1) return null;
    const [removed] = this.loggedDeductions.splice(matchIdx, 1);
    this.requestSave();
    return removed ? removed.deduction : null;
  }

  requestSave(): void {
    if (this.saveTimer !== null) window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => {
      this.saveTimer = null;
      void this.saveNow();
    }, 200);
  }

  async saveNow(): Promise<void> {
    const cutoff = Date.now() - DEDUCTION_TTL_MS;
    this.loggedDeductions = this.loggedDeductions.filter(
      (d) => d.createdAt >= cutoff
    );
    const payload: PantryFileData = {
      version: 1,
      items: this.items.map((i) => ({ ...i })),
      ...(this.loggedDeductions.length > 0
        ? {
            loggedDeductions: this.loggedDeductions.map((d) => ({
              ...d,
              deduction: { ...d.deduction },
            })),
          }
        : {}),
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