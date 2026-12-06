import { App, EventRef, Modal, Notice, setIcon } from "obsidian";
import type MyNutritionTrackerPlugin from "./main";
import {
  DIARY_KEYS,
  DailyMacrosSummary,
  DailyMicroSummary,
  DailyWaterSummary,
  FoodItem,
  FoodQuality,
  HEALTH_GOAL_MODE_LABELS,
  LoggedFluidEntry,
  LoggedMealEntry,
  PANTRY_FILE_PATH,
  PantryItem,
  PlannedMealEntry,
  SHOPPING_LIST_FILE_PATH,
  calculatePortionNutrition,
  inferFoodQuality,
} from "./types";
import {
  addPlannedMeal,
  appendMealToDiary,
  deleteFluidFromDiary,
  deleteMealFromDiary,
  evaluateDietCompletion,
  findAllDiaryFilesForDate,
  findDiaryFileForDate,
  formatDateRu,
  getDietThresholdPercent,
  loadPlannedMealsForDate,
  parseFluidsFromDiaryContent,
  parseMealsFromDiaryContent,
  removePlannedMeal,
  sumDailyMacros,
  sumDailyMicros,
  sumDailyWater,
  sumPlannedMacros,
  syncMacrosToDiaryFrontmatter,
  todayLocalISO,
} from "./diary";
import { analyzeDailyEdemaRisk, evaluatePortionRisk } from "./edema-advisor";
import { requestAiFoodNutrition } from "./ai-nutrition";
import {
  AI_MEAL_TYPE_META,
  AiMealOption,
  AiMealType,
  requestAiMealRecommendation,
} from "./ai-meal-advisor";
import {
  ConsumptionReport,
  DEFAULT_LOW_STOCK_DAYS,
  ProductConsumptionStat,
  computeConsumptionReport,
  getPantryStockStatus,
} from "./consumption-stats";
import { estimateItemCostRub } from "./shopping-store";
import {
  requestAiCartReview,
  requestAiShoppingPrices,
} from "./ai-shopping";

export type NutritionModalTab = "diary" | "shopping";

export interface OpenNutritionOptions {
  dateISO?: string;
  tab?: NutritionModalTab;
}

const AI_MEAL_CACHE_KEY = "my_nt_ai_meal_cache_v1";

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

export class NutritionTrackerModal extends Modal {
  private plugin: MyNutritionTrackerPlugin;
  private dateISO: string;
  private closed = false;

  private searchQuery = "";
  private selectedFoodId = "";
  private gramsInputVal = 100;

  private isEditingGoal = false;
  private goalDraftStr = "";
  private confirmDeleteFoodId: string | null = null;
  private isDeletingMeal = false;

  private isDeletingFluid = false;
  private isMutatingPlan = false;

  private currentDiaryPath: string | null = null;
  private vaultModifyRef: EventRef | null = null;
  private syncRefreshTimer: number | null = null;
  private yamlMismatchKcal: number | null = null;
  private duplicateDiaryPaths: string[] = [];

  private currentTotals: DailyMacrosSummary = {
    kcal: 0,
    protein: 0,
    fat: 0,
    carbs: 0,
  };
  private currentMicros: DailyMicroSummary = {
    waterMl: 0,
    sodiumMg: 0,
    potassiumMg: 0,
    sugarG: 0,
    trackedEntriesCount: 0,
  };
  private currentWaterTotals: DailyWaterSummary = {
    volumeMl: 0,
    waterMl: 0,
    count: 0,
  };
  private currentEntriesCount = 0;

  private isEatenOpen = false;
  private lastLoggedEntries: LoggedMealEntry[] = [];
  private lastPlannedEntries: PlannedMealEntry[] = [];
  private lastLoggedFluids: LoggedFluidEntry[] = [];
  private lastDiaryFile: ReturnType<typeof findDiaryFileForDate> = null;

  private isPantryFormOpen = false;
  private pantryEditingId: string | null = null;
  private pantrySearchQuery = "";
  private pantryDraftFoodId = "";
  private pantryDraftGrams = "";
  private pantryDraftPieces = "";
  private pantryDraftUnlimited = false;
  private returnNewFoodToPantry = false;

  private activeTab: NutritionModalTab = "diary";
  private consumptionReport: ConsumptionReport | null = null;
  private isLoadingConsumption = false;
  private consumptionFilter: "regular" | "all" = "regular";
  private consumptionSort: "stock" | "weekly" = "stock";
  private editingPurchaseFoodId: string | null = null;
  private purchasePackDraft = "";
  private purchasePriceDraft = "";
  private isCartSearchOpen = false;
  private cartSearchQuery = "";
  private isAiPricing = false;
  private isAiReviewingCart = false;
  private aiCartError = "";
  private aiCartReview: {
    sig: string;
    verdict: "ok" | "warn";
    lines: string[];
    model: string;
  } | null = null;

  private isAiAdvising = false;
  private aiMealLoadingType: AiMealType | null = null;
  private aiMealType: AiMealType = "topup";
  private isApplyingAiOption = false;
  private aiMealOptions: AiMealOption[] | null = null;
  private aiMealModel = "";
  private aiMealError = "";

  private isCreateFoodOpen = false;
  private editingFoodId: string | null = null;
  private confirmDeleteInDrawer = false;
  private isAiFilling = false;
  private aiFillError = "";
  private isDefaultGramsTouched = false;
  private isFluidTouched = false;
  private newFoodDraft: {
    name: string;
    kcalPer100: string;
    proteinPer100: string;
    fatPer100: string;
    carbsPer100: string;
    defaultGrams: string;
    isFavorite: boolean;
    quality: FoodQuality | null;
    isFluid: boolean;
    waterPercent: string;
    sodiumInput: string;
    sodiumInputMode: "mg" | "salt";
    potassiumMgPer100: string;
    sugarPer100: string;
    packGrams: string;
    priceRub: string;
  } = {
    name: "",
    kcalPer100: "",
    proteinPer100: "",
    fatPer100: "",
    carbsPer100: "",
    defaultGrams: "100",
    isFavorite: true,
    quality: null,
    isFluid: false,
    waterPercent: "100",
    sodiumInput: "",
    sodiumInputMode: "mg",
    potassiumMgPer100: "",
    sugarPer100: "",
    packGrams: "",
    priceRub: "",
  };

  private headerEl!: HTMLElement;
  private summaryEl!: HTMLElement;
  private adderEl!: HTMLElement;
  private rightColEl!: HTMLElement;
  private logEl!: HTMLElement;
  private pantryEl!: HTMLElement;
  private shoppingEl!: HTMLElement;

  constructor(
    app: App,
    plugin: MyNutritionTrackerPlugin,
    options: OpenNutritionOptions = {}
  ) {
    super(app);
    this.plugin = plugin;
    this.dateISO =
      options.dateISO && /^\d{4}-\d{2}-\d{2}$/.test(options.dateISO)
        ? options.dateISO
        : todayLocalISO();
    this.activeTab = options.tab === "shopping" ? "shopping" : "diary";
    (this as unknown as { shouldRestoreSelection?: boolean }).shouldRestoreSelection =
      false;
  }

  private focusSafeContainer(): void {
    if (this.closed) return;
    const active = document.activeElement;
    if (
      active instanceof HTMLSelectElement ||
      active instanceof HTMLInputElement ||
      active instanceof HTMLButtonElement
    ) {
      active.blur();
    }
    this.contentEl.focus({ preventScroll: true });
  }

  onOpen(): void {
    this.closed = false;
    this.restoreAiMealCache();
    this.modalEl.addClass("my-nt-modal-container");
    this.contentEl.addClass("my-nt-modal");
    this.contentEl.setAttribute("tabindex", "-1");

    this.headerEl = this.contentEl.createDiv("my-nt-header");
    this.summaryEl = this.contentEl.createDiv("my-nt-summary-card");
    this.adderEl = this.contentEl.createDiv("my-nt-adder-card");
    this.rightColEl = this.contentEl.createDiv("my-nt-right-col");
    this.logEl = this.rightColEl.createDiv("my-nt-log-card");
    this.pantryEl = this.rightColEl.createDiv("my-nt-pantry-card");
    this.shoppingEl = this.contentEl.createDiv("my-nt-shopping-view");
    this.applyActiveTabClass();

    this.vaultModifyRef = this.app.vault.on("modify", (file) => {
      if (this.closed || this.isCreateFoodOpen) return;
      if (file.path === PANTRY_FILE_PATH) {
        if (!this.isPantryFormOpen) {
          void this.plugin.pantryStore.load().then(() => {
            if (!this.closed) {
              this.renderPantry();
              if (this.activeTab === "shopping") this.renderShoppingTab();
            }
          });
        }
        return;
      }
      if (file.path === SHOPPING_LIST_FILE_PATH) {
        if (!this.isCartSearchOpen) {
          void this.plugin.shoppingStore.load().then(() => {
            if (!this.closed && this.activeTab === "shopping") {
              this.renderShoppingTab();
            }
          });
        }
        return;
      }
      if (
        file.path !== this.currentDiaryPath &&
        !file.path.endsWith(`/${this.dateISO}.md`)
      ) {
        return;
      }
      if (this.syncRefreshTimer !== null) {
        window.clearTimeout(this.syncRefreshTimer);
      }
      this.syncRefreshTimer = window.setTimeout(() => {
        this.syncRefreshTimer = null;
        if (!this.closed && !this.isCreateFoodOpen) {
          void this.refreshAll();
        }
      }, 250);
    });

    void this.refreshAll().then(() => {
      this.focusSafeContainer();
      window.setTimeout(() => this.focusSafeContainer(), 30);
      void this.refreshConsumptionStats();
    });
  }

  onClose(): void {
    this.closed = true;
    if (this.syncRefreshTimer !== null) {
      window.clearTimeout(this.syncRefreshTimer);
      this.syncRefreshTimer = null;
    }
    if (this.vaultModifyRef) {
      this.app.vault.offref(this.vaultModifyRef);
      this.vaultModifyRef = null;
    }
    this.contentEl.empty();
  }

  private selectFood(food: FoodItem, rerender = true): void {
    this.selectedFoodId = food.id;
    this.confirmDeleteFoodId = null;
    this.gramsInputVal = food.defaultGrams || 100;
    if (rerender) {
      this.renderAdder();
    }
  }

  private openCreateFoodDrawer(initialName = ""): void {
    this.isCreateFoodOpen = true;
    this.editingFoodId = null;
    this.confirmDeleteInDrawer = false;
    this.isAiFilling = false;
    this.aiFillError = "";
    this.isDefaultGramsTouched = false;
    this.isFluidTouched = false;
    this.newFoodDraft = {
      name: initialName.trim(),
      kcalPer100: "",
      proteinPer100: "",
      fatPer100: "",
      carbsPer100: "",
      defaultGrams: "100",
      isFavorite: true,
      quality: null,
      isFluid: false,
      waterPercent: "100",
      sodiumInput: "",
      sodiumInputMode: "mg",
      potassiumMgPer100: "",
      sugarPer100: "",
      packGrams: "",
      priceRub: "",
    };
    this.renderAdder();
  }

  private openEditFoodDrawer(food: FoodItem): void {
    this.isCreateFoodOpen = true;
    this.editingFoodId = food.id;
    this.confirmDeleteInDrawer = false;
    this.isAiFilling = false;
    this.aiFillError = "";
    this.isDefaultGramsTouched = true;
    this.isFluidTouched = true;
    this.newFoodDraft = {
      name: food.name,
      kcalPer100: String(food.kcalPer100),
      proteinPer100: String(food.proteinPer100),
      fatPer100: String(food.fatPer100),
      carbsPer100: String(food.carbsPer100),
      defaultGrams: String(food.defaultGrams || 100),
      isFavorite: Boolean(food.isFavorite),
      quality:
        food.quality === "base" || food.quality === "treat"
          ? food.quality
          : inferFoodQuality(food),
      isFluid: Boolean(food.isFluid),
      waterPercent: String(food.waterPercent ?? 100),
      sodiumInput:
        food.sodiumMgPer100 !== undefined ? String(food.sodiumMgPer100) : "",
      sodiumInputMode: "mg",
      potassiumMgPer100:
        food.potassiumMgPer100 !== undefined
          ? String(food.potassiumMgPer100)
          : "",
      sugarPer100:
        food.sugarPer100 !== undefined ? String(food.sugarPer100) : "",
      packGrams: food.packGrams !== undefined ? String(food.packGrams) : "",
      priceRub: food.priceRub !== undefined ? String(food.priceRub) : "",
    };
    this.renderAdder();
  }

  private applyActiveTabClass(): void {
    this.contentEl.toggleClass("is-tab-shopping", this.activeTab === "shopping");
  }

  private setActiveTab(tab: NutritionModalTab): void {
    if (this.activeTab === tab) return;
    this.activeTab = tab;
    this.applyActiveTabClass();
    this.renderHeader(this.lastDiaryFile);
    if (tab === "shopping") {
      this.renderShoppingTab();
      if (!this.consumptionReport && !this.isLoadingConsumption) {
        void this.refreshConsumptionStats();
      }
    }
  }

  private async refreshConsumptionStats(): Promise<void> {
    this.isLoadingConsumption = true;
    if (this.activeTab === "shopping") this.renderShoppingTab();

    const activeGoalSnap = this.plugin.settings.syncWithHealthGoal
      ? this.plugin.healthGoal
      : null;
    const rawGoal =
      activeGoalSnap?.targetCalories ?? this.plugin.settings.dailyCalorieGoal;
    const calorieGoal =
      typeof rawGoal === "number" && rawGoal > 0 ? Math.round(rawGoal) : null;

    try {
      const report = await computeConsumptionReport({
        app: this.app,
        settings: this.plugin.settings,
        foodStore: this.plugin.foodStore,
        calorieGoal,
      });
      if (this.closed) return;
      this.consumptionReport = report;
    } finally {
      this.isLoadingConsumption = false;
      if (!this.closed) {
        this.renderPantry();
        if (this.activeTab === "shopping") this.renderShoppingTab();
      }
    }
  }

  private getActiveWaterGoalMl(): number | null {
    const activeGoalSnap = this.plugin.settings.syncWithHealthGoal
      ? this.plugin.healthGoal
      : null;
    const raw =
      activeGoalSnap?.targetWaterMl ?? this.plugin.settings.dailyWaterGoalMl;
    return typeof raw === "number" && raw > 0 ? Math.round(raw) : null;
  }

  private async refreshAll(): Promise<void> {
    if (this.closed) return;
    await this.plugin.syncFromHealthGoal();
    if (this.closed) return;

    const matchedDiaryFiles = findAllDiaryFilesForDate(
      this.app,
      this.plugin.settings,
      this.dateISO
    );
    const diaryFile = matchedDiaryFiles[0] ?? null;
    this.currentDiaryPath = diaryFile?.path ?? null;
    this.duplicateDiaryPaths =
      matchedDiaryFiles.length > 1 ? matchedDiaryFiles.map((f) => f.path) : [];

    let loggedEntries: LoggedMealEntry[] = [];
    let loggedFluids: LoggedFluidEntry[] = [];
    let yamlFallbackKcal: number | null = null;
    let yamlFallbackWaterMl: number | null = null;

    if (diaryFile) {
      try {
        const content = await this.app.vault.read(diaryFile);
        loggedEntries = parseMealsFromDiaryContent(content);
        loggedFluids = parseFluidsFromDiaryContent(content);
      } catch {
        loggedEntries = [];
        loggedFluids = [];
      }
      const fm = this.app.metadataCache.getFileCache(diaryFile)?.frontmatter;
      if (fm && typeof fm[DIARY_KEYS.caloriesKcal] === "number") {
        yamlFallbackKcal = fm[DIARY_KEYS.caloriesKcal] as number;
      }
      if (fm && typeof fm[DIARY_KEYS.waterMl] === "number") {
        yamlFallbackWaterMl = fm[DIARY_KEYS.waterMl] as number;
      }
    }

    const totals = sumDailyMacros(loggedEntries);
    if (loggedEntries.length === 0 && yamlFallbackKcal !== null) {
      totals.kcal = Math.round(yamlFallbackKcal);
    }
    this.yamlMismatchKcal =
      loggedEntries.length > 0 &&
      yamlFallbackKcal !== null &&
      Math.abs(Math.round(yamlFallbackKcal) - totals.kcal) >= 5
        ? Math.round(yamlFallbackKcal)
        : null;

    const micros = sumDailyMicros(loggedEntries);
    const legacyWaterTotals = sumDailyWater(loggedFluids);
    const mealFluidVolumeMl = loggedEntries.reduce(
      (acc, e) => acc + (e.waterMl && e.waterMl > 0 ? Math.round(e.grams) : 0),
      0
    );
    const mealFluidCount = loggedEntries.filter(
      (e) => e.waterMl && e.waterMl > 0
    ).length;

    const waterTotals: DailyWaterSummary = {
      volumeMl: legacyWaterTotals.volumeMl + mealFluidVolumeMl,
      waterMl: legacyWaterTotals.waterMl + micros.waterMl,
      count: legacyWaterTotals.count + mealFluidCount,
    };
    if (
      loggedFluids.length === 0 &&
      mealFluidCount === 0 &&
      yamlFallbackWaterMl !== null
    ) {
      waterTotals.waterMl = Math.round(yamlFallbackWaterMl);
      waterTotals.volumeMl = Math.round(yamlFallbackWaterMl);
    }

    this.currentTotals = totals;
    this.currentMicros = micros;
    this.currentWaterTotals = waterTotals;
    this.currentEntriesCount = loggedEntries.length;

    const plannedEntries = await loadPlannedMealsForDate(
      this.app,
      this.dateISO
    );
    if (this.closed) return;

    this.lastLoggedEntries = loggedEntries;
    this.lastPlannedEntries = plannedEntries;
    this.lastLoggedFluids = loggedFluids;
    this.lastDiaryFile = diaryFile;

    this.renderHeader(diaryFile);
    this.renderSummary(
      totals,
      waterTotals,
      plannedEntries,
      diaryFile,
      loggedEntries
    );
    this.renderAdder();
    this.renderLoggedMeals(
      loggedEntries,
      plannedEntries,
      loggedFluids,
      diaryFile
    );
    this.renderPantry();
    if (this.activeTab === "shopping") {
      this.renderShoppingTab();
    }
  }

private renderHeader(diaryFile: ReturnType<typeof findDiaryFileForDate>): void {
    this.headerEl.empty();

    const topRow = this.headerEl.createDiv("my-nt-top-row");
    const titleWrap = topRow.createDiv("my-nt-title-wrap");
    titleWrap.createSpan({
      cls: "my-nt-title",
      text: "Питание",
    });
    titleWrap.createSpan({
      cls: "my-nt-date",
      text: formatDateRu(this.dateISO),
    });

    const rightControls = topRow.createDiv("my-nt-header-controls");
    const tabSeg = rightControls.createDiv("my-nt-tab-seg");
    const tabs: Array<{ id: NutritionModalTab; label: string }> = [
      { id: "diary", label: "Дневник" },
      { id: "shopping", label: "Закупки" },
    ];
    for (const t of tabs) {
      const btn = tabSeg.createEl("button", {
        cls: "my-nt-tab-btn" + (this.activeTab === t.id ? " is-active" : ""),
        text: t.label,
        attr: { type: "button" },
      });
      btn.onclick = () => this.setActiveTab(t.id);
    }

    if (diaryFile) {
      const openBtn = rightControls.createEl("button", {
        cls: "my-nt-icon-btn my-nt-diary-btn",
        attr: {
          type: "button",
          title: `Открыть дневник (${diaryFile.path})`,
        },
      });
      setIcon(openBtn, "book-open");
      openBtn.onclick = () => {
        this.close();
        void this.app.workspace.openLinkText(diaryFile.path, "", false);
      };
    }
  }

  private renderSummary(
    totals: DailyMacrosSummary,
    waterTotals: DailyWaterSummary,
    plannedEntries: PlannedMealEntry[],
    diaryFile: ReturnType<typeof findDiaryFileForDate>,
    loggedEntries: LoggedMealEntry[]
  ): void {
    this.summaryEl.empty();

    const activeGoalSnap = this.plugin.settings.syncWithHealthGoal
      ? this.plugin.healthGoal
      : null;
    const activeMode = activeGoalSnap?.mode ?? null;

    const rawGoal =
      activeGoalSnap?.targetCalories ?? this.plugin.settings.dailyCalorieGoal;
    const goal =
      typeof rawGoal === "number" && rawGoal > 0 ? Math.round(rawGoal) : null;
    const thresholdPercent = getDietThresholdPercent(this.plugin.settings);
    const dietEval =
      goal !== null
        ? evaluateDietCompletion(totals.kcal, goal, thresholdPercent, activeMode)
        : null;
    const isDietDone = Boolean(dietEval?.isDone);
    const isOverLimit = Boolean(dietEval?.isOverLimit);
    const isFullGoalReached =
      goal !== null && activeMode !== "cut" && totals.kcal >= goal;

    const kcalRow = this.summaryEl.createDiv("my-nt-kcal-row");
    const leftKcal = kcalRow.createDiv("my-nt-kcal-main");
    leftKcal.createSpan({
      cls:
        "my-nt-kcal-big" +
        (isOverLimit ? " is-over" : isDietDone ? " is-done" : ""),
      text: String(totals.kcal),
    });
    leftKcal.createSpan({
      cls: "my-nt-kcal-unit",
      text: "ккал",
    });

    const goalTrigger = leftKcal.createEl("button", {
      cls: "my-nt-goal-trigger" + (this.isEditingGoal ? " is-active" : ""),
      text: goal !== null ? `/ ${goal}` : "+ цель",
      attr: {
        type: "button",
        title: activeGoalSnap
          ? `Синхронизировано с режимом «${HEALTH_GOAL_MODE_LABELS[activeGoalSnap.mode]}». Нажми, чтобы задать вручную`
          : "Нажми, чтобы изменить дневную цель",
      },
    });
    goalTrigger.onclick = () => {
      this.isEditingGoal = !this.isEditingGoal;
      this.goalDraftStr = goal !== null ? String(goal) : "2600";
      this.renderSummary(
        totals,
        waterTotals,
        plannedEntries,
        diaryFile,
        loggedEntries
      );
    };

    if (activeMode) {
      leftKcal.createSpan({
        cls: `my-nt-mode-badge is-${activeMode}`,
        text: HEALTH_GOAL_MODE_LABELS[activeMode],
      });
    }

    if (goal !== null && dietEval !== null) {
      const toGoal = Math.max(0, goal - totals.kcal);
      let statusText: string;
      let statusTitle: string;

      if (activeMode === "cut") {
        const overGoal = Math.max(0, totals.kcal - goal);
        if (isOverLimit) {
          statusText = `Перебор +${overGoal} ккал`;
        } else if (isDietDone) {
          statusText =
            overGoal > 0
              ? `В коридоре (+${overGoal})`
              : `В коридоре · ещё ${toGoal}`;
        } else {
          statusText = `осталось ${toGoal} · лимит ${dietEval.maxKcal}`;
        }
        statusTitle = `На сушке «диета: true» зачитывается в коридоре ${dietEval.minKcal}–${dietEval.maxKcal} ккал`;
      } else {
        if (isFullGoalReached) {
          statusText = "Цель закрыта";
        } else if (isDietDone) {
          statusText = `Диета зачтена · ещё ${toGoal}`;
        } else if (dietEval.minKcal < goal) {
          statusText = `ещё ${toGoal} · зачёт от ${dietEval.minKcal}`;
        } else {
          statusText = `ещё ${toGoal}`;
        }
        statusTitle = `Порог автозачёта «диета: true» — ${thresholdPercent}% (${dietEval.minKcal} ккал)`;
      }

      kcalRow.createSpan({
        cls:
          "my-nt-diet-status" +
          (isOverLimit ? " is-over" : isDietDone ? " is-done" : ""),
        text: statusText,
        attr: { title: statusTitle },
      });
    }

    const plannedTotals = sumPlannedMacros(plannedEntries);
    const hasPlan = plannedEntries.length > 0 && plannedTotals.kcal > 0;
    const projectedKcal = totals.kcal + plannedTotals.kcal;
    const projectedEval =
      hasPlan && goal !== null
        ? evaluateDietCompletion(
            projectedKcal,
            goal,
            thresholdPercent,
            activeMode
          )
        : null;

    if (hasPlan) {
      kcalRow.createSpan({
        cls:
          "my-nt-plan-pill" +
          (projectedEval?.isOverLimit
            ? " is-over"
            : projectedEval?.isDone
              ? " is-done"
              : ""),
        text: `план +${plannedTotals.kcal} → ${projectedKcal}`,
        attr: {
          title: `Если съешь запланированное (${plannedEntries.length} поз.), за день выйдет ${projectedKcal} ккал`,
        },
      });
    }

    if (this.isEditingGoal) {
      const goalDrawer = this.summaryEl.createDiv("my-nt-goal-drawer");
      goalDrawer.createSpan({
        cls: "my-nt-field-caption",
        text: "Дневная цель (ккал):",
      });
      const gInp = goalDrawer.createEl("input", {
        cls: "my-nt-goal-input",
        attr: {
          type: "number",
          inputmode: "numeric",
          min: "100",
          max: "15000",
          step: "50",
          placeholder: "Напр. 2600",
          value: this.goalDraftStr,
        },
      });
      gInp.oninput = () => {
        this.goalDraftStr = gInp.value;
      };

const doSaveGoal = async () => {
        const parsed = Math.round(Number(this.goalDraftStr.trim()));
        if (!Number.isFinite(parsed) || parsed <= 0) {
          new Notice("Введи число больше 0 или нажми «Убрать цель».");
          return;
        }
        this.plugin.settings.syncWithHealthGoal = false;
        this.plugin.settings.dailyCalorieGoal = parsed;
        this.plugin.requestSaveSettings();
        this.isEditingGoal = false;
        if (diaryFile && loggedEntries.length > 0) {
          await syncMacrosToDiaryFrontmatter(
            this.app,
            this.plugin.settings,
            diaryFile,
            this.dateISO,
            loggedEntries,
            false,
            null
          );
        }
        new Notice(`Ручная цель: ${parsed} ккал`);
        await this.refreshAll();
      };

      gInp.onkeydown = (e: KeyboardEvent) => {
        if (e.key === "Enter") {
          e.preventDefault();
          void doSaveGoal();
        }
      };

      const saveGoalBtn = goalDrawer.createEl("button", {
        cls: "mod-cta my-nt-btn",
        text: "Сохранить",
        attr: { type: "button" },
      });
      saveGoalBtn.onclick = () => void doSaveGoal();

      if (
        !this.plugin.settings.syncWithHealthGoal &&
        this.plugin.healthGoal?.targetCalories
      ) {
        const syncedSnap = this.plugin.healthGoal;
        const syncBtn = goalDrawer.createEl("button", {
          cls: "my-nt-btn",
          text: `↺ Из режима (${syncedSnap.targetCalories})`,
          attr: {
            type: "button",
            title: `Вернуть синхронизацию с режимом «${HEALTH_GOAL_MODE_LABELS[syncedSnap.mode]}»`,
          },
        });
        syncBtn.onclick = async () => {
          this.plugin.settings.syncWithHealthGoal = true;
          await this.plugin.syncFromHealthGoal();
          this.plugin.requestSaveSettings();
          this.isEditingGoal = false;
          if (diaryFile && loggedEntries.length > 0) {
            await syncMacrosToDiaryFrontmatter(
              this.app,
              this.plugin.settings,
              diaryFile,
              this.dateISO,
              loggedEntries,
              false,
              this.plugin.healthGoal
            );
          }
          new Notice(
            `Синхронизировано: ${this.plugin.settings.dailyCalorieGoal} ккал`
          );
          await this.refreshAll();
        };
      }

      if (goal !== null) {
        const removeGoalBtn = goalDrawer.createEl("button", {
          cls: "my-nt-btn is-danger",
          text: "Убрать цель",
          attr: { type: "button" },
        });
        removeGoalBtn.onclick = async () => {
          this.plugin.settings.syncWithHealthGoal = false;
          this.plugin.settings.dailyCalorieGoal = null;
          this.plugin.requestSaveSettings();
          this.isEditingGoal = false;
          new Notice("Дневная цель калорий отключена.");
          await this.refreshAll();
        };
      }
    }

    if (goal !== null) {
      const pct = Math.min(100, Math.round((totals.kcal / goal) * 100));
      const track = this.summaryEl.createDiv("my-nt-progress-track");

      if (hasPlan) {
        const projPct = Math.min(100, Math.round((projectedKcal / goal) * 100));
        const planFill = track.createDiv(
          "my-nt-progress-plan" +
            (projectedEval?.isOverLimit
              ? " is-over"
              : projectedEval?.isDone
                ? " is-done"
                : "")
        );
        planFill.style.width = `${projPct}%`;
      }

      const fill = track.createDiv(
        "my-nt-progress-fill" +
          (isOverLimit ? " is-over" : isDietDone ? " is-done" : "")
      );
      fill.style.width = `${pct}%`;

      if (activeMode !== "cut" && thresholdPercent < 100) {
        const mark = track.createDiv("my-nt-progress-mark");
        mark.style.left = `${thresholdPercent}%`;
      }
    }

    const macrosGrid = this.summaryEl.createDiv("my-nt-macros-grid");
    const addMacroPill = (
      label: string,
      val: number,
      targetText?: string,
      stateCls?: "" | " is-done" | " is-over",
      plannedDelta = 0
    ) => {
      const box = macrosGrid.createDiv("my-nt-macro-box");
      box.createSpan({ cls: "my-nt-macro-label", text: label });
      const valWrap = box.createSpan({ cls: "my-nt-macro-val-wrap" });
      valWrap.createSpan({
        cls: "my-nt-macro-val" + (stateCls ?? ""),
        text: `${val} г`,
      });
      if (targetText) {
        valWrap.createSpan({
          cls: "my-nt-macro-target",
          text: targetText,
        });
      }
      if (plannedDelta > 0) {
        const nextTotal = round1(val + plannedDelta);
        box.createSpan({
          cls: "my-nt-macro-plan",
          text: `+${plannedDelta} → ${nextTotal}`,
          attr: { title: `В плане: +${plannedDelta} г (итого ${nextTotal} г)` },
        });
      }
    };

    const pTarget = activeGoalSnap?.targetProteinG ?? null;
    const fMax = activeGoalSnap?.targetFatMaxG ?? null;
    const cTarget = activeGoalSnap?.targetCarbsG ?? null;
    const cPrefix =
      activeMode === "cut" ? "≤" : activeMode === "bulk" ? "≥" : "~";

    addMacroPill(
      "Белки",
      totals.protein,
      pTarget ? `/ ≥${pTarget}` : undefined,
      pTarget && totals.protein >= pTarget * 0.95 ? " is-done" : "",
      plannedTotals.protein
    );
    addMacroPill(
      "Жиры",
      totals.fat,
      fMax ? `/ ≤${fMax}` : undefined,
      fMax && totals.fat > fMax * 1.05 ? " is-over" : "",
      plannedTotals.fat
    );
    addMacroPill(
      "Углеводы",
      totals.carbs,
      cTarget ? `/ ${cPrefix}${cTarget}` : undefined,
      cTarget
        ? activeMode === "cut" && totals.carbs > cTarget * 1.1
          ? " is-over"
          : activeMode === "bulk" && totals.carbs >= cTarget * 0.95
            ? " is-done"
            : ""
        : "",
      plannedTotals.carbs
    );

    const rawWaterGoal =
      activeGoalSnap?.targetWaterMl ?? this.plugin.settings.dailyWaterGoalMl;
    const waterGoal =
      typeof rawWaterGoal === "number" && rawWaterGoal > 0
        ? Math.round(rawWaterGoal)
        : null;
    const isWaterDone =
      waterGoal !== null && waterTotals.waterMl >= waterGoal * 0.95;

    const waterSummary = this.summaryEl.createDiv({
      cls: "my-nt-water-summary",
      attr: {
        title:
          waterTotals.volumeMl > waterTotals.waterMl
            ? `Всего жидкости: ${waterTotals.volumeMl} мл → в пересчёте на воду: ${waterTotals.waterMl} мл`
            : "Учёт воды в пересчёте из всех выпитых жидкостей",
      },
    });
    const waterRow = waterSummary.createDiv("my-nt-water-summary-row");
    const waterLeft = waterRow.createDiv("my-nt-water-summary-left");
    const dropIcon = waterLeft.createSpan("my-nt-water-icon");
    setIcon(dropIcon, "droplet");
    waterLeft.createSpan({ cls: "my-nt-macro-label", text: "Вода" });

    const waterRight = waterRow.createSpan("my-nt-macro-val-wrap");
    waterRight.createSpan({
      cls: "my-nt-macro-val" + (isWaterDone ? " is-done" : ""),
      text: `${waterTotals.waterMl} мл`,
    });
    if (waterGoal !== null) {
      waterRight.createSpan({
        cls: "my-nt-macro-target",
        text: `/ ${waterGoal}`,
      });
    }

    if (waterGoal !== null) {
      const wPct = Math.min(
        100,
        Math.round((waterTotals.waterMl / waterGoal) * 100)
      );
      const wTrack = waterSummary.createDiv("my-nt-water-track");
      const wFill = wTrack.createDiv(
        "my-nt-water-fill" + (isWaterDone ? " is-done" : "")
      );
      wFill.style.width = `${wPct}%`;
    }

    if (
      diaryFile &&
      (this.yamlMismatchKcal !== null || this.duplicateDiaryPaths.length > 1)
    ) {
      const warnRow = this.summaryEl.createDiv("my-nt-sync-warn");
      const warnText =
        this.duplicateDiaryPaths.length > 1
          ? `Найдено ${this.duplicateDiaryPaths.length} заметки за ${formatDateRu(this.dateISO)}: проверь дубликаты в папке Ежедневник`
          : `Рассинхрон с YAML: в шапке заметки ${this.yamlMismatchKcal} ккал, в списке ${totals.kcal} ккал (проверь историю файла)`;
      warnRow.createSpan({ cls: "my-nt-sync-warn-text", text: warnText });

      if (this.yamlMismatchKcal !== null) {
        const fixBtn = warnRow.createEl("button", {
          cls: "my-nt-btn my-nt-sync-fix-btn",
          text: "Выровнять YAML",
          attr: {
            type: "button",
            title: "Пересчитать YAML-шапку заметки по текущему списку «Съедено»",
          },
        });
        fixBtn.onclick = async () => {
          fixBtn.disabled = true;
          await syncMacrosToDiaryFrontmatter(
            this.app,
            this.plugin.settings,
            diaryFile,
            this.dateISO,
            loggedEntries,
            true,
            this.plugin.settings.syncWithHealthGoal
              ? this.plugin.healthGoal
              : null
          );
          new Notice("YAML заметки пересчитан по текущему списку.");
          await this.refreshAll();
        };
      }
    }
  }

private renderAdder(): void {
    this.adderEl.empty();

    const searchRow = this.adderEl.createDiv("my-nt-search-row");
    const searchInput = searchRow.createEl("input", {
      cls: "my-nt-search-input",
      attr: {
        type: "search",
        placeholder: "Поиск продукта или напитка…",
        value: this.searchQuery,
      },
    });

    const newFoodBtn = searchRow.createEl("button", {
      cls:
        "my-nt-icon-btn my-nt-add-food-btn" +
        (this.isCreateFoodOpen ? " is-active" : ""),
      attr: {
        type: "button",
        title: this.isCreateFoodOpen ? "Закрыть форму" : "Добавить свой продукт",
      },
    });
    setIcon(newFoodBtn, this.isCreateFoodOpen ? "x" : "plus");
    newFoodBtn.onclick = () => {
      if (this.isCreateFoodOpen) {
        this.isCreateFoodOpen = false;
        this.editingFoodId = null;
        this.confirmDeleteInDrawer = false;
        this.returnNewFoodToPantry = false;
        this.renderAdder();
      } else {
        this.returnNewFoodToPantry = false;
        this.openCreateFoodDrawer(this.searchQuery);
      }
    };

    if (this.isCreateFoodOpen) {
      this.renderCreateFoodDrawer();
      return;
    }

    const resultsHost = this.adderEl.createDiv("my-nt-search-results");
    const isToday = this.dateISO === todayLocalISO();
    const nowHour = new Date().getHours();

    const renderSearchResults = () => {
      resultsHost.empty();
      const q = this.searchQuery.trim();
      if (q.length === 0) return;
      const matches = this.plugin.foodStore.getSortedFoods(q);

      if (matches.length === 0) {
        const emptyRow = resultsHost.createDiv("my-nt-search-empty");
        emptyRow.createSpan({
          text: `По запросу «${q}» ничего не найдено.`,
        });
        const createFromQueryBtn = emptyRow.createEl("button", {
          cls: "my-nt-btn",
          text: `＋ Создать «${q}»`,
          attr: { type: "button" },
        });
        createFromQueryBtn.onclick = () => {
          this.openCreateFoodDrawer(q);
        };
        return;
      }

      const listEl = resultsHost.createDiv("my-nt-Suggest-list");
      for (const f of matches.slice(0, 6)) {
        const isSelected = f.id === this.selectedFoodId;
        const risk = evaluatePortionRisk({
          food: f,
          amount: f.defaultGrams || 100,
          currentMicros: this.currentMicros,
          settings: this.plugin.settings,
          nowHour,
          isToday,
        });
        const isCritical = risk.level === "critical";

        const itemBtn = listEl.createEl("button", {
          cls:
            "my-nt-suggest-item" +
            (isSelected ? " is-active" : "") +
            (isCritical ? " is-risk-critical" : ""),
          attr: {
            type: "button",
            title: isCritical
              ? `${risk.title}: ${risk.reasons.join("; ")}`
              : null,
          },
        });

        const leftWrap = itemBtn.createDiv("my-nt-suggest-left");
        leftWrap.createSpan({
          cls: "my-nt-suggest-name",
          text: `${f.isFavorite ? "★ " : ""}${f.name}`,
        });

        if (f.isFluid) {
          const fluidBadge = leftWrap.createSpan("my-nt-suggest-fluid");
          const dIcon = fluidBadge.createSpan("my-nt-suggest-fluid-icon");
          setIcon(dIcon, "droplet");
          fluidBadge.createSpan({ text: `${f.waterPercent ?? 100}%` });
        }

        if (isCritical) {
          const riskBadge = leftWrap.createSpan({
            cls: "my-nt-suggest-risk is-critical",
            text: "!",
            attr: { title: risk.reasons.join("; ") },
          });
          riskBadge.setAttribute("aria-label", risk.title);
        }

        const metaText = f.isFluid
          ? f.kcalPer100 === 0
            ? `${f.waterPercent ?? 100}% воды · ${f.defaultGrams || 100} мл`
            : `${f.kcalPer100} ккал · ${f.waterPercent ?? 100}% воды`
          : `${f.kcalPer100} ккал · Б:${f.proteinPer100} Ж:${f.fatPer100} У:${f.carbsPer100}`;

        itemBtn.createSpan({
          cls: "my-nt-suggest-meta",
          text: metaText,
        });

        itemBtn.onclick = () => {
          this.searchQuery = "";
          this.selectFood(f, true);
        };
      }
    };

    searchInput.oninput = () => {
      this.searchQuery = searchInput.value;
      renderSearchResults();
    };
    searchInput.onkeydown = (e: KeyboardEvent) => {
      if (e.key === "Enter") {
        const matches = this.plugin.foodStore.getSortedFoods(this.searchQuery);
        if (matches[0]) {
          e.preventDefault();
          this.searchQuery = "";
          this.selectFood(matches[0], true);
        }
      }
    };

    renderSearchResults();

    const activeFood = this.selectedFoodId
      ? this.plugin.foodStore.findById(this.selectedFoodId)
      : undefined;

    if (!activeFood) {
      this.renderEdemaAdvisor();
      return;
    }

    const isFluid = Boolean(activeFood.isFluid);
    const unitLabel = isFluid ? "мл" : "г";

    const portionBox = this.adderEl.createDiv("my-nt-portion-box");

    const selectedBar = portionBox.createDiv("my-nt-selected-bar");
    const selectedTitleWrap = selectedBar.createDiv("my-nt-selected-title-wrap");
    selectedTitleWrap.createSpan({
      cls: "my-nt-selected-name",
      text: activeFood.name,
    });
    selectedTitleWrap.createSpan({
      cls: "my-nt-selected-unit-badge",
      text: `на 100 ${unitLabel}`,
    });

    const selectedTools = selectedBar.createDiv("my-nt-selected-tools");

    const activeQuality: FoodQuality =
      activeFood.quality === "base" || activeFood.quality === "treat"
        ? activeFood.quality
        : inferFoodQuality(activeFood);
    const qualityBtn = selectedTools.createEl("button", {
      cls:
        "my-nt-quality-btn " +
        (activeQuality === "treat" ? "is-treat" : "is-base"),
      text: activeQuality === "treat" ? "Снек" : "База",
      attr: {
        type: "button",
        title:
          activeQuality === "treat"
            ? "Отмечено как вредное / снек. Нажми, чтобы переключить на «База»"
            : "Отмечено как базовый продукт. Нажми, чтобы переключить на «Снек»",
      },
    });
    qualityBtn.onclick = () => {
      this.plugin.foodStore.toggleQuality(activeFood.id);
      this.renderAdder();
    };

    const favBtn = selectedTools.createEl("button", {
      cls:
        "my-nt-icon-btn my-nt-fav-btn" +
        (activeFood.isFavorite ? " is-active" : ""),
      attr: {
        type: "button",
        title: activeFood.isFavorite
          ? "Убрать из избранных"
          : "Добавить в избранные",
      },
    });
    setIcon(favBtn, "star");
    favBtn.onclick = () => {
      this.plugin.foodStore.toggleFavorite(activeFood.id);
      this.renderAdder();
    };

    const editFoodBtn = selectedTools.createEl("button", {
      cls: "my-nt-icon-btn",
      attr: { type: "button", title: "Редактировать продукт" },
    });
    setIcon(editFoodBtn, "pencil");
    editFoodBtn.onclick = () => {
      this.openEditFoodDrawer(activeFood);
    };

    const isConfirmingDel = this.confirmDeleteFoodId === activeFood.id;
    const delFoodBtn = selectedTools.createEl("button", {
      cls: "my-nt-icon-btn" + (isConfirmingDel ? " is-danger" : ""),
      text: isConfirmingDel ? "Удалить?" : "",
      attr: {
        type: "button",
        title: "Удалить продукт из базы",
      },
    });
    if (!isConfirmingDel) {
      setIcon(delFoodBtn, "trash-2");
    }
    delFoodBtn.onclick = () => {
      if (!isConfirmingDel) {
        this.confirmDeleteFoodId = activeFood.id;
        this.renderAdder();
        return;
      }
      const deletedName = activeFood.name;
      const pantryEntry = this.plugin.pantryStore.findByFood(
        activeFood.id,
        activeFood.name
      );
      if (pantryEntry) this.plugin.pantryStore.removeItem(pantryEntry.id);
      this.plugin.foodStore.deleteFood(activeFood.id);
      this.confirmDeleteFoodId = null;
      this.selectedFoodId = "";
      new Notice(`Продукт «${deletedName}» удалён из базы.`);
      this.renderAdder();
      this.renderPantry();
    };

    const closeSelectedBtn = selectedTools.createEl("button", {
      cls: "my-nt-icon-btn",
      attr: { type: "button", title: "Скрыть и вернуться к аналитике" },
    });
    setIcon(closeSelectedBtn, "x");
    closeSelectedBtn.onclick = () => {
      this.selectedFoodId = "";
      this.confirmDeleteFoodId = null;
      this.renderAdder();
    };

    const specsWrap = portionBox.createDiv("my-nt-selected-specs");
    const macrosStrip = specsWrap.createDiv("my-nt-spec-macros");
    const addSpecCell = (label: string, val: string) => {
      const cell = macrosStrip.createDiv("my-nt-spec-cell");
      cell.createSpan({ cls: "my-nt-spec-label", text: label });
      cell.createSpan({ cls: "my-nt-spec-val", text: val });
    };
    addSpecCell("Ккал", String(activeFood.kcalPer100));
    addSpecCell("Б", String(activeFood.proteinPer100));
    addSpecCell("Ж", String(activeFood.fatPer100));
    addSpecCell("У", String(activeFood.carbsPer100));

    const hasExtras =
      isFluid ||
      activeFood.sodiumMgPer100 !== undefined ||
      activeFood.potassiumMgPer100 !== undefined ||
      activeFood.sugarPer100 !== undefined;

    if (hasExtras) {
      const extrasRow = specsWrap.createDiv("my-nt-spec-extras");
      if (isFluid) {
        const waterChip = extrasRow.createSpan("my-nt-spec-chip is-water");
        const dropEl = waterChip.createSpan("my-nt-spec-chip-icon");
        setIcon(dropEl, "droplet");
        waterChip.createSpan({
          cls: "my-nt-spec-chip-val",
          text: `${activeFood.waterPercent ?? 100}% воды`,
        });
      }
      const addExtraChip = (label: string, val: string) => {
        const chip = extrasRow.createSpan("my-nt-spec-chip");
        chip.createSpan({ cls: "my-nt-spec-chip-label", text: label });
        chip.createSpan({ cls: "my-nt-spec-chip-val", text: val });
      };
      if (activeFood.sodiumMgPer100 !== undefined) {
        addExtraChip("Na", `${activeFood.sodiumMgPer100} мг`);
      }
      if (activeFood.potassiumMgPer100 !== undefined) {
        addExtraChip("K", `${activeFood.potassiumMgPer100} мг`);
      }
      if (activeFood.sugarPer100 !== undefined) {
        addExtraChip("Сахар", `${activeFood.sugarPer100} г`);
      }
    }

    const riskBannerHost = portionBox.createDiv("my-nt-risk-banner-host");

    const gramLine = portionBox.createDiv("my-nt-gram-line");
    const gramPill = gramLine.createEl("label", { cls: "my-nt-gram-pill" });

    const gInp = gramPill.createEl("input", {
      cls: "my-nt-step-input",
      attr: {
        type: "number",
        inputmode: "decimal",
        min: "1",
        placeholder: isFluid ? "250" : "100",
        value: String(this.gramsInputVal),
      },
    });
    gInp.onfocus = () => gInp.select();
    gramPill.createSpan({ cls: "my-nt-gram-unit", text: unitLabel });

    const previewEl = gramLine.createSpan({ cls: "my-nt-portion-preview" });
    const submitRow = this.adderEl.createDiv("my-nt-submit-row");
    const submitBtn = submitRow.createEl("button", {
      cls: "mod-cta my-nt-primary-btn",
      attr: { type: "button" },
    });
    const planBtn = submitRow.createEl("button", {
      cls: "my-nt-plan-btn",
      attr: {
        type: "button",
        title: "Добавить в план на день (не пойдёт в итог, пока не отметишь съеденным)",
      },
    });
    const planBtnIcon = planBtn.createSpan("my-nt-plan-btn-icon");
    setIcon(planBtnIcon, "clock");
    planBtn.createSpan({ text: "В план" });

    const updatePortionPreview = () => {
      const effAmount = round1(Math.max(0, this.gramsInputVal || 0));
      const calc = calculatePortionNutrition(activeFood, effAmount);

      if (calc.waterMl > 0 && calc.kcal === 0) {
        previewEl.setText(`= ${calc.waterMl} мл воды`);
        previewEl.addClass("is-water");
        submitBtn.setText(`Добавить · +${calc.waterMl} мл воды`);
      } else if (calc.waterMl > 0) {
        previewEl.setText(
          `Б ${calc.protein} · Ж ${calc.fat} · У ${calc.carbs} · = ${calc.waterMl} мл`
        );
        previewEl.removeClass("is-water");
        submitBtn.setText(
          `Добавить · +${calc.kcal} ккал · +${calc.waterMl} мл`
        );
      } else {
        previewEl.setText(
          `Б ${calc.protein} · Ж ${calc.fat} · У ${calc.carbs}`
        );
        previewEl.removeClass("is-water");
        submitBtn.setText(`Добавить · +${calc.kcal} ккал`);
      }

      riskBannerHost.empty();
      const risk = evaluatePortionRisk({
        food: activeFood,
        amount: effAmount,
        currentMicros: this.currentMicros,
        settings: this.plugin.settings,
        nowHour: new Date().getHours(),
        isToday: this.dateISO === todayLocalISO(),
      });

      if (risk.level === "critical" || risk.level === "warn") {
        const banner = riskBannerHost.createDiv(
          `my-nt-risk-banner is-${risk.level}`
        );
        const iconWrap = banner.createSpan("my-nt-risk-icon");
        setIcon(
          iconWrap,
          risk.level === "critical" ? "alert-triangle" : "alert-circle"
        );
        const body = banner.createDiv("my-nt-risk-body");
        body.createDiv({
          cls: "my-nt-risk-title",
          text:
            risk.level === "critical" ? `! ${risk.title}` : risk.title,
        });
        for (const reason of risk.reasons) {
          body.createDiv({ cls: "my-nt-risk-reason", text: reason });
        }
      }
    };

    gInp.oninput = () => {
      const n = Number(gInp.value.replace(",", "."));
      this.gramsInputVal = Number.isFinite(n) && n >= 0 ? n : 0;
      updatePortionPreview();
    };

    const doSubmitMeal = async () => {
      if (submitBtn.disabled) return;
      const effAmount = round1(Number(gInp.value.replace(",", ".")) || 0);
      if (!Number.isFinite(effAmount) || effAmount <= 0) {
        new Notice(
          isFluid ? "Введи объём больше 0 мл." : "Введи вес больше 0 г."
        );
        gInp.focus();
        return;
      }
      const calc = calculatePortionNutrition(activeFood, effAmount);

      submitBtn.disabled = true;
      planBtn.disabled = true;
      try {
        const writtenLine = await appendMealToDiary(
          this.app,
          this.plugin.settings,
          this.dateISO,
          {
            name: activeFood.name,
            grams: effAmount,
            unit: calc.unit,
            kcal: calc.kcal,
            protein: calc.protein,
            fat: calc.fat,
            carbs: calc.carbs,
            waterMl: calc.waterMl > 0 ? calc.waterMl : undefined,
            sodiumMg: calc.sodiumMg,
            potassiumMg: calc.potassiumMg,
            sugarG: calc.sugarG,
          },
          this.plugin.settings.syncWithHealthGoal ? this.plugin.healthGoal : null
        );
        this.plugin.foodStore.recordFoodUsage(activeFood.id, effAmount);
        const deduction = this.plugin.pantryStore.consumeByFood(
          activeFood.id,
          activeFood.name,
          effAmount,
          activeFood
        );
        if (deduction) {
          this.plugin.pantryStore.recordLoggedDeduction(
            this.dateISO,
            writtenLine,
            deduction
          );
        }
        this.clearAiMealOptions();
        this.selectedFoodId = "";
        const noticeTail =
          calc.waterMl > 0 && calc.kcal === 0
            ? `+${calc.waterMl} мл воды`
            : calc.waterMl > 0
              ? `${calc.kcal} ккал · +${calc.waterMl} мл воды`
              : `${calc.kcal} ккал`;
        new Notice(
          `Добавлено: ${activeFood.name} (${effAmount} ${calc.unit} · ${noticeTail})`
        );
        await this.refreshAll();
      } catch (err: unknown) {
        new Notice(
          "Ошибка записи питания: " +
            (err instanceof Error ? err.message : String(err))
        );
        submitBtn.disabled = false;
        planBtn.disabled = false;
      }
    };

    const doAddToPlan = async () => {
      if (this.isMutatingPlan || planBtn.disabled) return;
      const effAmount = round1(Number(gInp.value.replace(",", ".")) || 0);
      if (!Number.isFinite(effAmount) || effAmount <= 0) {
        new Notice(
          isFluid ? "Введи объём больше 0 мл." : "Введи вес больше 0 г."
        );
        gInp.focus();
        return;
      }
      const calc = calculatePortionNutrition(activeFood, effAmount);

      this.isMutatingPlan = true;
      submitBtn.disabled = true;
      planBtn.disabled = true;
      const pantryDeduction =
        this.plugin.pantryStore.consumeByFood(
          activeFood.id,
          activeFood.name,
          effAmount,
          activeFood
        ) ?? undefined;
      try {
        await addPlannedMeal(this.app, this.dateISO, {
          foodId: activeFood.id,
          name: activeFood.name,
          grams: effAmount,
          unit: calc.unit,
          kcal: calc.kcal,
          protein: calc.protein,
          fat: calc.fat,
          carbs: calc.carbs,
          waterMl: calc.waterMl > 0 ? calc.waterMl : undefined,
          sodiumMg: calc.sodiumMg,
          potassiumMg: calc.potassiumMg,
          sugarG: calc.sugarG,
          pantryDeduction,
        });
        this.clearAiMealOptions();
        this.selectedFoodId = "";
        new Notice(
          `В плане: ${activeFood.name} (${effAmount} ${calc.unit})`
        );
        await this.refreshAll();
      } catch (err: unknown) {
        if (pantryDeduction) {
          this.plugin.pantryStore.restoreDeduction(pantryDeduction);
        }
        new Notice(
          "Ошибка сохранения плана: " +
            (err instanceof Error ? err.message : String(err))
        );
        submitBtn.disabled = false;
        planBtn.disabled = false;
      } finally {
        this.isMutatingPlan = false;
      }
    };

    gInp.onkeydown = (e: KeyboardEvent) => {
      if (e.key === "Enter") {
        e.preventDefault();
        void doSubmitMeal();
      }
    };
    submitBtn.onclick = () => void doSubmitMeal();
    planBtn.onclick = () => void doAddToPlan();

    updatePortionPreview();
  }

  private renderEdemaAdvisor(): void {
    const report = analyzeDailyEdemaRisk({
      micros: this.currentMicros,
      waterMl: this.currentWaterTotals.waterMl,
      waterGoalMl: this.getActiveWaterGoalMl(),
      settings: this.plugin.settings,
      nowHour: new Date().getHours(),
      isToday: this.dateISO === todayLocalISO(),
      totalEntriesCount: this.currentEntriesCount,
    });

    const card = this.adderEl.createDiv(`my-nt-advisor-card is-${report.level}`);

    const head = card.createDiv("my-nt-advisor-head");
    const headLeft = head.createDiv("my-nt-advisor-title-wrap");
    const statusIcon = headLeft.createSpan("my-nt-advisor-icon");
    setIcon(
      statusIcon,
      report.level === "critical"
        ? "alert-triangle"
        : report.level === "warn"
          ? "alert-circle"
          : "shield-check"
    );
    headLeft.createSpan({
      cls: "my-nt-advisor-title",
      text: report.headline,
    });

    if (report.kToNaRatio !== null) {
      head.createSpan({
        cls:
          "my-nt-advisor-ratio" +
          (report.kToNaRatio < 0.9
            ? " is-critical"
            : report.kToNaRatio < 1.5
              ? " is-warn"
              : " is-ok"),
        text: `K/Na ${report.kToNaRatio}`,
        attr: {
          title: "Соотношение калия к натрию (цель ≥ 1.5 для профилактики отёков)",
        },
      });
    }

    const metricsGrid = card.createDiv("my-nt-advisor-metrics");
    const renderMetric = (
      label: string,
      current: number,
      target: number,
      unit: string,
      level: "ok" | "warn" | "critical",
      isMinGoal = false,
      extraSub?: string
    ) => {
      const box = metricsGrid.createDiv("my-nt-advisor-metric");
      const top = box.createDiv("my-nt-advisor-metric-top");
      top.createSpan({ cls: "my-nt-advisor-metric-label", text: label });
      top.createSpan({
        cls: `my-nt-advisor-metric-val is-${level}`,
        text: `${current}`,
      });

      const pct = Math.min(100, Math.round((current / Math.max(1, target)) * 100));
      const track = box.createDiv("my-nt-advisor-bar");
      const fill = track.createDiv(
        "my-nt-advisor-bar-fill " +
          (isMinGoal
            ? pct >= 85
              ? "is-ok"
              : `is-${level}`
            : `is-${level}`)
      );
      fill.style.width = `${pct}%`;

      const baseSub = `${isMinGoal ? "цель" : "лимит"} ${target} ${unit}`;
      box.createSpan({
        cls: "my-nt-advisor-metric-sub",
        text: baseSub,
        attr: { title: extraSub ?? null },
      });
    };

    renderMetric(
      "Натрий",
      report.sodium.current,
      report.sodium.target,
      "мг",
      report.sodium.level
    );
    renderMetric(
      "Калий",
      report.potassium.current,
      report.potassium.target,
      "мг",
      report.potassium.level,
      true
    );
    renderMetric(
      "Сахар",
      report.sugar.current,
      report.sugar.target,
      "г",
      report.sugar.level,
      false,
      "Добавленный сахар (сладости, снеки, соусы) — природный из фруктов и молочки не учитывается"
    );

    if (report.signals.length > 0) {
      const list = card.createDiv("my-nt-advisor-signals");
      for (const sig of report.signals) {
        const row = list.createDiv(`my-nt-advisor-sig is-${sig.kind}`);
        const iconEl = row.createSpan("my-nt-advisor-sig-icon");
        setIcon(iconEl, sig.icon);

        const main = row.createDiv("my-nt-advisor-sig-main");
        main.createSpan({ cls: "my-nt-advisor-sig-title", text: sig.title });
        if (sig.detail) {
          main.createSpan({ cls: "my-nt-advisor-sig-detail", text: sig.detail });
        }

        if (sig.badge) {
          row.createSpan({ cls: "my-nt-advisor-sig-badge", text: sig.badge });
        }
      }
    } else {
      const cutoff = this.plugin.settings.eveningCutoffHour ?? 19;
      card.createDiv({
        cls: "my-nt-advisor-calm",
        text: `Ограничений нет · вода равномерно до ${cutoff}:00`,
      });
    }
  }

  private renderCreateFoodDrawer(): void {
    const drawer = this.adderEl.createDiv("my-nt-create-drawer");
    const isFluid = this.newFoodDraft.isFluid;
    const unitLabel = isFluid ? "мл" : "г";

    const head = drawer.createDiv("my-nt-drawer-head");
    head.createSpan({
      cls: "my-nt-drawer-title",
      text: this.editingFoodId
        ? "Редактирование"
        : this.returnNewFoodToPantry
          ? "Новый продукт → Дома"
          : "Новый продукт",
    });
    const perBadge = head.createSpan({
      cls: "my-nt-drawer-badge",
      text: `на 100 ${unitLabel}`,
    });

    const mkField = (
      parent: HTMLElement,
      caption: string,
      placeholder: string,
      val: string,
      isNumeric: boolean,
      onChange: (v: string) => void
    ) => {
      const lbl = parent.createEl("label", { cls: "my-nt-labeled-field" });
      const capEl = lbl.createSpan({ cls: "my-nt-field-caption", text: caption });
      const inp = lbl.createEl("input", {
        cls: "my-nt-field-input",
        attr: {
          type: isNumeric ? "number" : "text",
          inputmode: isNumeric ? "decimal" : "text",
          step: isNumeric ? "0.1" : null,
          placeholder,
          value: val,
        },
      });
      inp.oninput = () => onChange(inp.value);
      return { lbl, capEl, inp };
    };

    // Ряд 1: Название + ручная кнопка ИИ
    const nameRow = drawer.createDiv("my-nt-name-ai-row");
    const nameField = mkField(
      nameRow,
      "Название *",
      "Напр. Творог 5% или Зелёный чай",
      this.newFoodDraft.name,
      false,
      (v) => {
        this.newFoodDraft.name = v;
        if (this.aiFillError) this.aiFillError = "";
      }
    );
    nameField.lbl.addClass("my-nt-name-field");

    const hasAnyValue = Boolean(
      this.newFoodDraft.kcalPer100.trim() ||
        this.newFoodDraft.proteinPer100.trim() ||
        this.newFoodDraft.fatPer100.trim() ||
        this.newFoodDraft.carbsPer100.trim() ||
        this.newFoodDraft.sodiumInput.trim() ||
        this.newFoodDraft.potassiumMgPer100.trim() ||
        this.newFoodDraft.sugarPer100.trim()
    );
    const aiFillBtn = nameRow.createEl("button", {
      cls: "my-nt-ai-fill-btn",
      attr: {
        type: "button",
        title: this.editingFoodId
          ? "Заполнить пустые поля с помощью ИИ (уже введённые не изменятся)"
          : "Оценить КБЖУ, электролиты и добавленный сахар по названию",
      },
    });
    aiFillBtn.disabled = this.isAiFilling;
    const aiIcon = aiFillBtn.createSpan("my-nt-btn-icon");
    setIcon(aiIcon, this.isAiFilling ? "loader" : "sparkles");
    aiFillBtn.createSpan({
      text: this.isAiFilling
        ? "Думаю…"
        : this.editingFoodId || hasAnyValue
          ? "Дополнить"
          : "Заполнить",
    });

    aiFillBtn.onclick = async () => {
      if (this.isAiFilling) return;
      const name = this.newFoodDraft.name.trim();
      if (!name) {
        new Notice("Сначала введи название продукта.");
        nameField.inp.focus();
        return;
      }

      const needKcal = !this.newFoodDraft.kcalPer100.trim();
      const needP = !this.newFoodDraft.proteinPer100.trim();
      const needF = !this.newFoodDraft.fatPer100.trim();
      const needC = !this.newFoodDraft.carbsPer100.trim();
      const needPortion =
        !this.newFoodDraft.defaultGrams.trim() ||
        (!this.editingFoodId && !this.isDefaultGramsTouched);
      const needQuality = this.newFoodDraft.quality === null;
      const needFluid = !this.editingFoodId && !this.isFluidTouched;
      const needNa = !this.newFoodDraft.sodiumInput.trim();
      const needK = !this.newFoodDraft.potassiumMgPer100.trim();
      const needSugar = !this.newFoodDraft.sugarPer100.trim();

      if (
        !needKcal &&
        !needP &&
        !needF &&
        !needC &&
        !needPortion &&
        !needQuality &&
        !needFluid &&
        !needNa &&
        !needK &&
        !needSugar
      ) {
        new Notice(
          "Все поля уже заполнены — очисти нужные, чтобы ИИ пересчитал их."
        );
        return;
      }

      const reqEditId = this.editingFoodId;
      this.isAiFilling = true;
      this.aiFillError = "";
      this.renderAdder();

      const res = await requestAiFoodNutrition(this.app, {
        name,
        kcalPer100: this.newFoodDraft.kcalPer100,
        proteinPer100: this.newFoodDraft.proteinPer100,
        fatPer100: this.newFoodDraft.fatPer100,
        carbsPer100: this.newFoodDraft.carbsPer100,
        isFluid: this.newFoodDraft.isFluid,
      });

      if (this.closed || !this.isCreateFoodOpen || this.editingFoodId !== reqEditId) {
        this.isAiFilling = false;
        return;
      }

      this.isAiFilling = false;
      if (!res.ok) {
        this.aiFillError = res.error;
        this.renderAdder();
        return;
      }

      const est = res.data;
      let filled = 0;

      if (needKcal) {
        this.newFoodDraft.kcalPer100 = String(est.kcalPer100);
        filled++;
      }
      if (needP) {
        this.newFoodDraft.proteinPer100 = String(est.proteinPer100);
        filled++;
      }
      if (needF) {
        this.newFoodDraft.fatPer100 = String(est.fatPer100);
        filled++;
      }
      if (needC) {
        this.newFoodDraft.carbsPer100 = String(est.carbsPer100);
        filled++;
      }
      if (needPortion) {
        this.newFoodDraft.defaultGrams = String(est.defaultGrams);
        filled++;
      }
      if (needQuality) {
        this.newFoodDraft.quality = est.quality;
        filled++;
      }
      if (needFluid) {
        this.newFoodDraft.isFluid = est.isFluid;
        if (est.isFluid) {
          this.newFoodDraft.waterPercent = String(est.waterPercent);
        }
        filled++;
      }
      if (needNa) {
        this.newFoodDraft.sodiumInput =
          this.newFoodDraft.sodiumInputMode === "salt"
            ? String(Math.round((est.sodiumMgPer100 / 400) * 100) / 100)
            : String(est.sodiumMgPer100);
        filled++;
      }
      if (needK) {
        this.newFoodDraft.potassiumMgPer100 = String(est.potassiumMgPer100);
        filled++;
      }
      if (needSugar) {
        this.newFoodDraft.sugarPer100 = String(est.sugarPer100);
        filled++;
      }

      this.renderAdder();
      new Notice(
        filled > 0
          ? `ИИ заполнил поля (${res.model}) — проверь и сохрани.`
          : "Новых полей для заполнения нет."
      );
    };

    if (this.aiFillError) {
      drawer.createDiv({
        cls: "my-nt-ai-error",
        text: this.aiFillError,
      });
    }

    // Ряд 2: КБЖУ в 4 равные колонки
    const macrosRow = drawer.createDiv("my-nt-form-macros");
    mkField(
      macrosRow,
      "Ккал *",
      "0",
      this.newFoodDraft.kcalPer100,
      true,
      (v) => {
        this.newFoodDraft.kcalPer100 = v;
      }
    );
    mkField(
      macrosRow,
      "Белки",
      "0",
      this.newFoodDraft.proteinPer100,
      true,
      (v) => {
        this.newFoodDraft.proteinPer100 = v;
      }
    );
    mkField(
      macrosRow,
      "Жиры",
      "0",
      this.newFoodDraft.fatPer100,
      true,
      (v) => {
        this.newFoodDraft.fatPer100 = v;
      }
    );
    mkField(
      macrosRow,
      "Углеводы",
      "0",
      this.newFoodDraft.carbsPer100,
      true,
      (v) => {
        this.newFoodDraft.carbsPer100 = v;
      }
    );

    // Ряд 3: Порция + Категория + Жидкость (% воды)
    const metaRow = drawer.createDiv("my-nt-form-meta");

    const portionField = mkField(
      metaRow,
      `Порция, ${unitLabel}`,
      isFluid ? "250" : "100",
      this.newFoodDraft.defaultGrams,
      true,
      (v) => {
        this.newFoodDraft.defaultGrams = v;
        this.isDefaultGramsTouched = true;
      }
    );
    portionField.lbl.addClass("my-nt-field-portion");

    const qualityField = metaRow.createDiv("my-nt-labeled-field my-nt-field-quality");
    qualityField.createSpan({ cls: "my-nt-field-caption", text: "Категория" });
    const qSeg = qualityField.createDiv("my-nt-quality-seg");
    const qOpts: Array<{ val: FoodQuality; label: string }> = [
      { val: "base", label: "База" },
      { val: "treat", label: "Снек" },
    ];
    const currentDraftQ = this.newFoodDraft.quality;
    const qBtns: HTMLButtonElement[] = [];
    for (const opt of qOpts) {
      const b = qSeg.createEl("button", {
        cls:
          "my-nt-quality-seg-btn" +
          (currentDraftQ === opt.val ? " is-active" : "") +
          (opt.val === "treat" ? " is-treat" : ""),
        text: opt.label,
        attr: { type: "button" },
      });
      b.onclick = () => {
        this.newFoodDraft.quality = opt.val;
        qBtns.forEach((el, idx) =>
          el.toggleClass("is-active", qOpts[idx]?.val === opt.val)
        );
      };
      qBtns.push(b);
    }

    const fluidField = metaRow.createDiv("my-nt-labeled-field my-nt-field-fluid");
    fluidField.createSpan({ cls: "my-nt-field-caption", text: "Гидратация" });
    const fluidControls = fluidField.createDiv("my-nt-fluid-controls");

    const fluidToggleBtn = fluidControls.createEl("button", {
      cls: "my-nt-fluid-toggle" + (isFluid ? " is-active" : ""),
      attr: {
        type: "button",
        title: "Учитывать продукт в дневной цели воды",
      },
    });
    const dropIcon = fluidToggleBtn.createSpan("my-nt-fluid-toggle-icon");
    setIcon(dropIcon, "droplet");
    fluidToggleBtn.createSpan({ text: "Жидкость" });

    const waterPctWrap = fluidControls.createEl("label", {
      cls: "my-nt-water-pct-wrap" + (isFluid ? "" : " is-hidden"),
      attr: { title: "Процент воды в напитке (вода 100%, чай 95%, молоко 87%, кофе 85%)" },
    });
    const waterPctInp = waterPctWrap.createEl("input", {
      cls: "my-nt-water-pct-input",
      attr: {
        type: "number",
        inputmode: "numeric",
        min: "0",
        max: "100",
        step: "1",
        placeholder: "100",
        value: this.newFoodDraft.waterPercent,
      },
    });
    waterPctInp.oninput = () => {
      this.newFoodDraft.waterPercent = waterPctInp.value;
    };
    waterPctWrap.createSpan({ cls: "my-nt-water-pct-unit", text: "%" });

    fluidToggleBtn.onclick = () => {
      const next = !this.newFoodDraft.isFluid;
      this.newFoodDraft.isFluid = next;
      this.isFluidTouched = true;
      if (next && !this.newFoodDraft.waterPercent.trim()) {
        this.newFoodDraft.waterPercent = "100";
        waterPctInp.value = "100";
      }
      fluidToggleBtn.toggleClass("is-active", next);
      waterPctWrap.toggleClass("is-hidden", !next);
      const nextUnit = next ? "мл" : "г";
      perBadge.setText(`на 100 ${nextUnit}`);
      portionField.capEl.setText(`Порция, ${nextUnit}`);
    };

    // Ряд 4: Контроль отёчности (Натрий / Калий / Сахар)
    const microSection = drawer.createDiv("my-nt-form-micro-section");
    microSection.createDiv({
      cls: "my-nt-form-section-label",
      text: "Контроль отёчности (необязательно)",
    });

    const microsRow = microSection.createDiv("my-nt-form-micros");

    // Натрий с переключателем мг / соль г
    const naWrap = microsRow.createDiv("my-nt-labeled-field");
    const naCapRow = naWrap.createDiv("my-nt-field-caption-row");
    naCapRow.createSpan({ cls: "my-nt-field-caption", text: "Натрий" });
    const naUnitBtn = naCapRow.createEl("button", {
      cls:
        "my-nt-unit-switch" +
        (this.newFoodDraft.sodiumInputMode === "salt" ? " is-salt" : ""),
      text: this.newFoodDraft.sodiumInputMode === "salt" ? "соль г" : "мг",
      attr: {
        type: "button",
        title: "Переключить ввод: мг натрия ↔ г соли (1 г соли = 400 мг Na)",
      },
    });
    const naInp = naWrap.createEl("input", {
      cls: "my-nt-field-input",
      attr: {
        type: "number",
        inputmode: "decimal",
        step: this.newFoodDraft.sodiumInputMode === "salt" ? "0.1" : "1",
        placeholder: this.newFoodDraft.sodiumInputMode === "salt" ? "0.5" : "200",
        value: this.newFoodDraft.sodiumInput,
      },
    });
    naInp.oninput = () => {
      this.newFoodDraft.sodiumInput = naInp.value;
    };
    naUnitBtn.onclick = () => {
      const prevMode = this.newFoodDraft.sodiumInputMode;
      const nextMode: "mg" | "salt" = prevMode === "mg" ? "salt" : "mg";
      const curNum = Number(this.newFoodDraft.sodiumInput.trim().replace(",", "."));
      if (this.newFoodDraft.sodiumInput.trim() && Number.isFinite(curNum) && curNum >= 0) {
        this.newFoodDraft.sodiumInput =
          nextMode === "salt"
            ? String(Math.round((curNum / 400) * 100) / 100)
            : String(Math.round(curNum * 400));
        naInp.value = this.newFoodDraft.sodiumInput;
      }
      this.newFoodDraft.sodiumInputMode = nextMode;
      naUnitBtn.setText(nextMode === "salt" ? "соль г" : "мг");
      naUnitBtn.toggleClass("is-salt", nextMode === "salt");
      naInp.setAttribute("step", nextMode === "salt" ? "0.1" : "1");
      naInp.setAttribute("placeholder", nextMode === "salt" ? "0.5" : "200");
    };

    mkField(
      microsRow,
      "Калий, мг",
      "150",
      this.newFoodDraft.potassiumMgPer100,
      true,
      (v) => {
        this.newFoodDraft.potassiumMgPer100 = v;
      }
    );
    mkField(
      microsRow,
      "Сахар, г",
      "необяз.",
      this.newFoodDraft.sugarPer100,
      true,
      (v) => {
        this.newFoodDraft.sugarPer100 = v;
      }
    );

    microSection.createDiv({
      cls: "my-nt-form-micro-hint",
      text: "Сахар — только добавленный (сладости, снеки, соусы). Для фруктов, сухофруктов и обычной молочки — 0.",
    });

    // Ряд 5: Закупка (упаковка и цена — необязательно)
    const purchaseRow = drawer.createDiv("my-nt-form-purchase");
    mkField(
      purchaseRow,
      `Упаковка, ${unitLabel}`,
      isFluid ? "1000" : "180",
      this.newFoodDraft.packGrams,
      true,
      (v) => {
        this.newFoodDraft.packGrams = v;
      }
    );
    mkField(
      purchaseRow,
      "Цена, ₽",
      "необяз.",
      this.newFoodDraft.priceRub,
      true,
      (v) => {
        this.newFoodDraft.priceRub = v;
      }
    );

    // Футер: слева удаление, справа отмена + сохранить
    const actions = drawer.createDiv("my-nt-drawer-actions");
    const leftActions = actions.createDiv("my-nt-drawer-actions-left");
    const rightActions = actions.createDiv("my-nt-drawer-actions-right");

    if (this.editingFoodId) {
      const delFromDrawerBtn = leftActions.createEl("button", {
        cls: "my-nt-btn is-danger my-nt-drawer-del-btn",
        attr: { type: "button", title: "Удалить продукт из базы" },
      });
      const delIcon = delFromDrawerBtn.createSpan("my-nt-btn-icon");
      setIcon(delIcon, "trash-2");
      delFromDrawerBtn.createSpan({
        text: this.confirmDeleteInDrawer ? "Точно удалить?" : "Удалить",
      });
      delFromDrawerBtn.onclick = () => {
        if (!this.editingFoodId) return;
        if (!this.confirmDeleteInDrawer) {
          this.confirmDeleteInDrawer = true;
          this.renderAdder();
          return;
        }
        const target = this.plugin.foodStore.findById(this.editingFoodId);
        const pantryEntry = this.plugin.pantryStore.findByFood(
          this.editingFoodId,
          target?.name
        );
        if (pantryEntry) this.plugin.pantryStore.removeItem(pantryEntry.id);
        this.plugin.foodStore.deleteFood(this.editingFoodId);
        this.isCreateFoodOpen = false;
        this.editingFoodId = null;
        this.confirmDeleteInDrawer = false;
        this.returnNewFoodToPantry = false;
        this.selectedFoodId = "";
        new Notice(`Продукт «${target?.name ?? ""}» удалён из базы.`);
        this.renderAdder();
        this.renderPantry();
      };
    }

    const cancelBtn = rightActions.createEl("button", {
      cls: "my-nt-btn my-nt-btn-ghost",
      text: "Отмена",
      attr: { type: "button" },
    });
    cancelBtn.onclick = () => {
      this.isCreateFoodOpen = false;
      this.editingFoodId = null;
      this.confirmDeleteInDrawer = false;
      this.returnNewFoodToPantry = false;
      this.renderAdder();
    };

    const saveFoodBtn = rightActions.createEl("button", {
      cls: "mod-cta my-nt-btn my-nt-drawer-save-btn",
      attr: { type: "button" },
    });
    saveFoodBtn.disabled = this.isAiFilling;
    const saveIcon = saveFoodBtn.createSpan("my-nt-btn-icon");
    setIcon(saveIcon, "check");
    saveFoodBtn.createSpan({ text: "Сохранить" });

    saveFoodBtn.onclick = () => {
      const name = this.newFoodDraft.name.trim();
      const rawKcalStr = this.newFoodDraft.kcalPer100.trim().replace(",", ".");
      const kcal = rawKcalStr === "" ? NaN : Number(rawKcalStr);
      if (!name || !Number.isFinite(kcal) || kcal < 0) {
        new Notice("Укажи название и калорийность (0 или больше).");
        return;
      }
      if (!this.editingFoodId) {
        const lower = name.replace(/\s+/g, " ").toLowerCase();
        const dup = this.plugin.foodStore
          .getAllFoods()
          .some((x) => x.name.trim().toLowerCase() === lower);
        if (dup) {
          new Notice(
            `Продукт «${name}» уже есть в базе — найди его в поиске и отредактируй.`
          );
          return;
        }
      }

      const parseOptNum = (raw: string): number | undefined => {
        const clean = raw.trim().replace(",", ".");
        if (!clean) return undefined;
        const n = Number(clean);
        return Number.isFinite(n) && n >= 0 ? n : undefined;
      };

      const p = parseOptNum(this.newFoodDraft.proteinPer100) ?? 0;
      const f = parseOptNum(this.newFoodDraft.fatPer100) ?? 0;
      const c = parseOptNum(this.newFoodDraft.carbsPer100) ?? 0;
      const defG = parseOptNum(this.newFoodDraft.defaultGrams) || 100;

      const rawNa = parseOptNum(this.newFoodDraft.sodiumInput);
      const sodiumMgPer100 =
        rawNa !== undefined
          ? this.newFoodDraft.sodiumInputMode === "salt"
            ? Math.round(rawNa * 400)
            : Math.round(rawNa)
          : undefined;
      const potassiumMgPer100 = parseOptNum(this.newFoodDraft.potassiumMgPer100);
      const sugarPer100 = parseOptNum(this.newFoodDraft.sugarPer100);
      const packGramsRaw = parseOptNum(this.newFoodDraft.packGrams);
      const priceRubRaw = parseOptNum(this.newFoodDraft.priceRub);

      const rawWaterPct = parseOptNum(this.newFoodDraft.waterPercent);
      const waterPercent = this.newFoodDraft.isFluid
        ? Math.min(100, Math.max(0, Math.round(rawWaterPct ?? 100)))
        : undefined;

      const saved = this.plugin.foodStore.upsertFood({
        id: this.editingFoodId ?? undefined,
        name,
        kcalPer100: kcal,
        proteinPer100: p,
        fatPer100: f,
        carbsPer100: c,
        defaultGrams: defG > 0 ? defG : 100,
        isFavorite: Boolean(this.newFoodDraft.isFavorite),
        quality: this.newFoodDraft.quality ?? undefined,
        isFluid: this.newFoodDraft.isFluid,
        waterPercent,
        sodiumMgPer100,
        potassiumMgPer100:
          potassiumMgPer100 !== undefined
            ? Math.round(potassiumMgPer100)
            : undefined,
        sugarPer100,
        packGrams:
          packGramsRaw !== undefined && packGramsRaw > 0
            ? Math.round(packGramsRaw)
            : undefined,
        priceRub:
          priceRubRaw !== undefined && priceRubRaw > 0
            ? round1(priceRubRaw)
            : undefined,
        priceSource:
          priceRubRaw !== undefined && priceRubRaw > 0 ? "manual" : undefined,
      });

      this.plugin.pantryStore.syncFoodName(saved.id, saved.name);
      const goToPantry = this.returnNewFoodToPantry;
      this.isCreateFoodOpen = false;
      this.editingFoodId = null;
      this.confirmDeleteInDrawer = false;
      this.returnNewFoodToPantry = false;
      this.searchQuery = "";

      if (goToPantry) {
        this.selectedFoodId = "";
        this.renderAdder();
        this.openPantryFoodQuantity(saved);
        new Notice(`Продукт «${saved.name}» создан — укажи количество в «Дома».`);
      } else {
        this.selectFood(saved, true);
        this.renderPantry();
        new Notice(`Продукт «${saved.name}» сохранён.`);
      }
    };
  }

  private renderLoggedMeals(
    entries: LoggedMealEntry[],
    plannedEntries: PlannedMealEntry[],
    fluidEntries: LoggedFluidEntry[],
    _diaryFile: ReturnType<typeof findDiaryFileForDate>
  ): void {
    this.logEl.empty();
    this.logEl.toggleClass("is-open", this.isEatenOpen);

    const toggleBtn = this.logEl.createEl("button", {
      cls: "my-nt-log-toggle",
      attr: {
        type: "button",
        "aria-expanded": String(this.isEatenOpen),
      },
    });

    const leftHead = toggleBtn.createDiv("my-nt-log-toggle-left");
    const chevron = leftHead.createSpan("my-nt-log-chevron");
    setIcon(chevron, "chevron-right");
    leftHead.createSpan({
      cls: "my-nt-section-title",
      text: entries.length > 0 ? `Съедено · ${entries.length}` : "Съедено",
    });

    const rightHead = toggleBtn.createDiv("my-nt-log-toggle-meta");
    if (plannedEntries.length > 0) {
      const planTotals = sumPlannedMacros(plannedEntries);
      rightHead.createSpan({
        cls: "my-nt-plan-head-meta",
        text: `План ${plannedEntries.length} (+${planTotals.kcal})`,
      });
    }
    if (entries.length > 0) {
      rightHead.createSpan({
        cls: "my-nt-log-kcal-meta",
        text: `${this.currentTotals.kcal} ккал`,
      });
    }

    toggleBtn.onclick = () => {
      this.isEatenOpen = !this.isEatenOpen;
      this.renderLoggedMeals(
        this.lastLoggedEntries,
        this.lastPlannedEntries,
        this.lastLoggedFluids,
        this.lastDiaryFile
      );
    };

    if (!this.isEatenOpen) return;

    const bodyEl = this.logEl.createDiv("my-nt-log-body");

    if (plannedEntries.length > 0) {
      const planList = bodyEl.createDiv("my-nt-plan-list");
      plannedEntries.forEach((p) => {
        const row = planList.createDiv("my-nt-plan-row");

        row.createSpan({
          cls: "my-nt-plan-tag",
          text: "План",
        });

        const pUnit = p.unit ?? "г";
        const pSubParts = [`${p.grams} ${pUnit}`];
        if (p.waterMl && p.waterMl > 0 && p.kcal === 0) {
          pSubParts.push(`= ${p.waterMl} мл воды`);
        } else {
          pSubParts.push(`Б ${p.protein} · Ж ${p.fat} · У ${p.carbs}`);
          if (p.waterMl && p.waterMl > 0) {
            pSubParts.push(`+${p.waterMl} мл воды`);
          }
        }

        const main = row.createDiv("my-nt-meal-main");
        main.createDiv({ cls: "my-nt-meal-name", text: p.name });
        main.createDiv({
          cls: "my-nt-meal-sub",
          text: pSubParts.join(" · "),
        });

        const right = row.createDiv("my-nt-meal-right");
        right.createSpan({
          cls:
            "my-nt-plan-kcal" +
            (p.waterMl && p.waterMl > 0 && p.kcal === 0 ? " is-water" : ""),
          text:
            p.waterMl && p.waterMl > 0 && p.kcal === 0
              ? `+${p.waterMl} мл`
              : `+${p.kcal} ккал`,
        });

        const confirmBtn = right.createEl("button", {
          cls: "my-nt-plan-confirm",
          attr: { type: "button", title: "Отметить съеденным" },
        });
        setIcon(confirmBtn, "check");
        confirmBtn.onclick = async () => {
          if (this.isMutatingPlan) return;
          this.isMutatingPlan = true;
          confirmBtn.disabled = true;
          try {
            const writtenLine = await appendMealToDiary(
              this.app,
              this.plugin.settings,
              this.dateISO,
              {
                name: p.name,
                grams: p.grams,
                unit: p.unit,
                kcal: p.kcal,
                protein: p.protein,
                fat: p.fat,
                carbs: p.carbs,
                waterMl: p.waterMl,
                sodiumMg: p.sodiumMg,
                potassiumMg: p.potassiumMg,
                sugarG: p.sugarG,
              },
              this.plugin.settings.syncWithHealthGoal
                ? this.plugin.healthGoal
                : null
            );
            const matchedFood = p.foodId
              ? this.plugin.foodStore.findById(p.foodId)
              : undefined;
            if (p.foodId) {
              this.plugin.foodStore.recordFoodUsage(p.foodId, p.grams);
            }
            const deduction =
              p.pantryDeduction ??
              this.plugin.pantryStore.consumeByFood(
                p.foodId,
                p.name,
                p.grams,
                matchedFood
              );
            if (deduction) {
              this.plugin.pantryStore.recordLoggedDeduction(
                this.dateISO,
                writtenLine,
                deduction
              );
            }
            this.clearAiMealOptions();
            await removePlannedMeal(this.app, this.dateISO, p.id);
            new Notice(`Добавлено: ${p.name} (${p.grams} ${pUnit})`);
            await this.refreshAll();
          } catch (err: unknown) {
            new Notice(
              "Ошибка подтверждения плана: " +
                (err instanceof Error ? err.message : String(err))
            );
            confirmBtn.disabled = false;
          } finally {
            this.isMutatingPlan = false;
          }
        };

        const delBtn = right.createEl("button", {
          cls: "my-nt-meal-del",
          attr: {
            type: "button",
            title: p.pantryDeduction
              ? "Убрать из плана и вернуть в «Дома»"
              : "Убрать из плана",
          },
        });
        setIcon(delBtn, "x");
        delBtn.onclick = async () => {
          if (this.isMutatingPlan) return;
          this.isMutatingPlan = true;
          delBtn.disabled = true;
          try {
            await removePlannedMeal(this.app, this.dateISO, p.id);
            if (p.pantryDeduction) {
              this.plugin.pantryStore.restoreDeduction(p.pantryDeduction);
            }
            this.clearAiMealOptions();
            await this.refreshAll();
          } catch (err: unknown) {
            new Notice(
              "Ошибка обновления плана: " +
                (err instanceof Error ? err.message : String(err))
            );
            delBtn.disabled = false;
          } finally {
            this.isMutatingPlan = false;
          }
        };
      });
    }

    if (entries.length === 0 && plannedEntries.length === 0 && fluidEntries.length === 0) {
      bodyEl.createDiv({ cls: "my-nt-empty", text: "За сегодня записей пока нет." });
      return;
    }

    const listEl = bodyEl.createDiv("my-nt-meals-list");
    entries.forEach((e) => {
      const row = listEl.createDiv("my-nt-meal-row");

      row.createSpan({
        cls: "my-nt-meal-time",
        text: e.timeStr || "—",
      });

      const eUnit = e.unit ?? "г";
      const isPureFluid = Boolean(e.waterMl && e.waterMl > 0 && e.kcal === 0);
      const subParts = [`${e.grams} ${eUnit}`];
      if (isPureFluid) {
        subParts.push(`= ${e.waterMl} мл воды`);
      } else {
        subParts.push(`Б ${e.protein} · Ж ${e.fat} · У ${e.carbs}`);
        if (e.waterMl && e.waterMl > 0) {
          subParts.push(`+${e.waterMl} мл воды`);
        }
      }
      if (e.sodiumMg && e.sodiumMg > 0) subParts.push(`Na ${e.sodiumMg}`);
      if (e.potassiumMg && e.potassiumMg > 0) subParts.push(`K ${e.potassiumMg}`);
      if (e.sugarG && e.sugarG > 0) subParts.push(`Сах ${e.sugarG}`);

      const main = row.createDiv("my-nt-meal-main");
      main.createDiv({ cls: "my-nt-meal-name", text: e.name });
      main.createDiv({
        cls: "my-nt-meal-sub",
        text: subParts.join(" · "),
      });

      const right = row.createDiv("my-nt-meal-right");
      right.createSpan({
        cls: "my-nt-meal-kcal" + (isPureFluid ? " is-water" : ""),
        text: isPureFluid ? `+${e.waterMl} мл` : `${e.kcal} ккал`,
      });

      const delBtn = right.createEl("button", {
        cls: "my-nt-meal-del",
        attr: { type: "button", title: "Удалить приём пищи" },
      });
      setIcon(delBtn, "x");
      delBtn.onclick = async () => {
        if (this.isDeletingMeal) return;
        this.isDeletingMeal = true;
        delBtn.disabled = true;
        try {
          await deleteMealFromDiary(
            this.app,
            this.plugin.settings,
            this.dateISO,
            e.lineIndex,
            this.plugin.settings.syncWithHealthGoal
              ? this.plugin.healthGoal
              : null,
            e.rawLine
          );
          const loggedReceipt = this.plugin.pantryStore.popLoggedDeduction(
            this.dateISO,
            e.rawLine,
            e.name,
            e.grams
          );
          if (loggedReceipt) {
            this.plugin.pantryStore.restoreDeduction(loggedReceipt);
          }
          this.clearAiMealOptions();
          await this.refreshAll();
        } finally {
          this.isDeletingMeal = false;
        }
      };
    });

    if (fluidEntries.length === 0) return;

    const waterTotals = sumDailyWater(fluidEntries);
    const waterLog = bodyEl.createDiv("my-nt-water-log");
    const waterHead = waterLog.createDiv("my-nt-water-log-head");
    waterHead.createSpan({
      cls: "my-nt-section-title",
      text: `Жидкость · ${fluidEntries.length}`,
    });
    waterHead.createSpan({
      cls: "my-nt-water-rate",
      text:
        waterTotals.volumeMl !== waterTotals.waterMl
          ? `${waterTotals.volumeMl} → ${waterTotals.waterMl} мл воды`
          : `${waterTotals.waterMl} мл`,
    });

    const chipsWrap = waterLog.createDiv("my-nt-water-log-list");
    fluidEntries.forEach((f) => {
      const chip = chipsWrap.createDiv("my-nt-water-chip");
      if (f.timeStr) {
        chip.createSpan({ cls: "my-nt-water-chip-time", text: f.timeStr });
      }
      chip.createSpan({ cls: "my-nt-water-chip-name", text: f.name });
      chip.createSpan({
        cls: "my-nt-water-chip-val",
        text:
          f.volumeMl === f.waterMl
            ? `${f.volumeMl} мл`
            : `${f.volumeMl}→${f.waterMl}`,
      });
      const delBtn = chip.createEl("button", {
        cls: "my-nt-water-chip-del",
        attr: { type: "button", title: "Удалить запись жидкости" },
      });
      setIcon(delBtn, "x");
      delBtn.onclick = async () => {
        if (this.isDeletingFluid) return;
        this.isDeletingFluid = true;
        delBtn.disabled = true;
        try {
          await deleteFluidFromDiary(
            this.app,
            this.plugin.settings,
            this.dateISO,
            f.lineIndex,
            f.rawLine
          );
          await this.refreshAll();
        } finally {
          this.isDeletingFluid = false;
        }
      };
    });
  }

  private openPantryAddSearch(): void {
    this.isPantryFormOpen = true;
    this.pantryEditingId = null;
    this.pantrySearchQuery = "";
    this.pantryDraftFoodId = "";
    this.pantryDraftGrams = "";
    this.pantryDraftPieces = "";
    this.pantryDraftUnlimited = false;
    this.renderPantry();
  }

  private openPantryFoodQuantity(food: FoodItem, existing?: PantryItem): void {
    const found =
      existing ?? this.plugin.pantryStore.findByFood(food.id, food.name);
    this.isPantryFormOpen = true;
    this.pantryEditingId = found?.id ?? null;
    this.pantryDraftFoodId = food.id;
    this.pantrySearchQuery = "";
    if (found) {
      this.pantryDraftUnlimited = Boolean(found.unlimited);
      this.pantryDraftGrams =
        found.grams !== undefined ? String(found.grams) : "";
      this.pantryDraftPieces =
        found.pieces !== undefined ? String(found.pieces) : "";
    } else {
      this.pantryDraftUnlimited = false;
      this.pantryDraftGrams = String(food.defaultGrams || 100);
      this.pantryDraftPieces = "";
    }
    this.renderPantry();
  }

  private closePantryForm(): void {
    this.isPantryFormOpen = false;
    this.pantryEditingId = null;
    this.pantrySearchQuery = "";
    this.pantryDraftFoodId = "";
    this.pantryDraftGrams = "";
    this.pantryDraftPieces = "";
    this.pantryDraftUnlimited = false;
    this.renderPantry();
  }

  private restoreAiMealCache(): void {
    try {
      const raw = window.localStorage?.getItem(AI_MEAL_CACHE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as {
        dateISO?: string;
        mealType?: AiMealType;
        model?: string;
        options?: AiMealOption[];
      };
      if (
        !parsed ||
        parsed.dateISO !== this.dateISO ||
        !Array.isArray(parsed.options) ||
        parsed.options.length === 0
      ) {
        return;
      }
      const validTypes: AiMealType[] = ["breakfast", "lunch", "dinner", "topup"];
      this.aiMealType =
        parsed.mealType && validTypes.includes(parsed.mealType)
          ? parsed.mealType
          : "topup";
      this.aiMealOptions = parsed.options;
      this.aiMealModel = typeof parsed.model === "string" ? parsed.model : "";
    } catch {
      // игнорируем
    }
  }

  private saveAiMealCache(): void {
    try {
      if (!this.aiMealOptions || this.aiMealOptions.length === 0) {
        window.localStorage?.removeItem(AI_MEAL_CACHE_KEY);
        return;
      }
      window.localStorage?.setItem(
        AI_MEAL_CACHE_KEY,
        JSON.stringify({
          dateISO: this.dateISO,
          mealType: this.aiMealType,
          model: this.aiMealModel,
          options: this.aiMealOptions,
        })
      );
    } catch {
      // игнорируем
    }
  }

  private clearAiMealOptions(): void {
    this.aiMealOptions = null;
    this.aiMealModel = "";
    this.aiMealError = "";
    this.saveAiMealCache();
  }

  private async runAiMealAdvisor(mealType: AiMealType): Promise<void> {
    if (this.isAiAdvising) return;
    const activeGoalSnap = this.plugin.settings.syncWithHealthGoal
      ? this.plugin.healthGoal
      : null;
    const rawGoal =
      activeGoalSnap?.targetCalories ?? this.plugin.settings.dailyCalorieGoal;
    const calorieGoal =
      typeof rawGoal === "number" && rawGoal > 0 ? Math.round(rawGoal) : null;

    this.isAiAdvising = true;
    this.aiMealLoadingType = mealType;
    this.aiMealType = mealType;
    this.aiMealError = "";
    this.renderPantry();

    const res = await requestAiMealRecommendation(this.app, {
      mealType,
      totals: this.currentTotals,
      micros: this.currentMicros,
      waterMl: this.currentWaterTotals.waterMl,
      plannedEntries: this.lastPlannedEntries,
      calorieGoal,
      waterGoalMl: this.getActiveWaterGoalMl(),
      healthGoal: activeGoalSnap,
      settings: this.plugin.settings,
      foodStore: this.plugin.foodStore,
      pantryStore: this.plugin.pantryStore,
      nowHour: new Date().getHours(),
      isToday: this.dateISO === todayLocalISO(),
    });

    if (res.ok) {
      this.aiMealType = mealType;
      this.aiMealOptions = res.options;
      this.aiMealModel = res.model;
      this.aiMealError = "";
      this.saveAiMealCache();
    }

    if (this.closed) return;
    this.isAiAdvising = false;
    this.aiMealLoadingType = null;
    if (!res.ok) {
      this.aiMealError = res.error;
      this.aiMealOptions = null;
    }
    this.renderPantry();
  }

  private async applyAiMealOption(opt: AiMealOption): Promise<void> {
    if (this.isApplyingAiOption || this.isMutatingPlan) return;
    this.isApplyingAiOption = true;
    this.isMutatingPlan = true;
    this.renderPantry();

    try {
      for (const it of opt.items) {
        const pantryDeduction =
          this.plugin.pantryStore.consumeByFood(
            it.food.id,
            it.food.name,
            it.grams,
            it.food
          ) ?? undefined;
        try {
          await addPlannedMeal(this.app, this.dateISO, {
            foodId: it.food.id,
            name: it.food.name,
            grams: it.grams,
            unit: it.unit,
            kcal: it.kcal,
            protein: it.protein,
            fat: it.fat,
            carbs: it.carbs,
            waterMl: it.waterMl > 0 ? it.waterMl : undefined,
            sodiumMg: it.sodiumMg,
            potassiumMg: it.potassiumMg,
            sugarG: it.sugarG,
            pantryDeduction,
          });
        } catch (innerErr) {
          if (pantryDeduction) {
            this.plugin.pantryStore.restoreDeduction(pantryDeduction);
          }
          throw innerErr;
        }
      }
      this.clearAiMealOptions();
      new Notice(`В плане: ${opt.items.length} поз. (+${opt.kcal} ккал)`);
      await this.refreshAll();
    } catch (err: unknown) {
      new Notice(
        "Ошибка сохранения плана: " +
          (err instanceof Error ? err.message : String(err))
      );
    } finally {
      this.isApplyingAiOption = false;
      this.isMutatingPlan = false;
      if (!this.closed) this.renderPantry();
    }
  }

  private renderPantry(): void {
    this.pantryEl.empty();

    const items = this.plugin.pantryStore.getSortedItems();

    const head = this.pantryEl.createDiv("my-nt-pantry-head");
    head.createSpan({
      cls: "my-nt-section-title",
      text: items.length > 0 ? `Дома · ${items.length}` : "Дома",
    });

    const addBtn = head.createEl("button", {
      cls:
        "my-nt-icon-btn my-nt-pantry-add-btn" +
        (this.isPantryFormOpen ? " is-active" : ""),
      attr: {
        type: "button",
        title: this.isPantryFormOpen ? "Закрыть" : "Добавить в наличие",
      },
    });
    setIcon(addBtn, this.isPantryFormOpen ? "x" : "plus");
    addBtn.onclick = () => {
      if (this.isPantryFormOpen) this.closePantryForm();
      else this.openPantryAddSearch();
    };

    const mealButtons: Array<{
      type: AiMealType;
      label: string;
      title: string;
    }> = [
      {
        type: "breakfast",
        label: "Завтрак",
        title: "Подобрать завтрак из продуктов в наличии",
      },
      {
        type: "lunch",
        label: "Обед",
        title: "Подобрать обед из продуктов в наличии",
      },
      {
        type: "dinner",
        label: "Ужин",
        title: "Подобрать ужин с учётом баланса соли и калия",
      },
      {
        type: "topup",
        label: "Что съесть",
        title: "Подобрать добор оставшихся калорий и нутриентов",
      },
    ];

    const mealBar = this.pantryEl.createDiv("my-nt-ai-meal-bar");
    for (const mb of mealButtons) {
      const isLoadingThis = this.aiMealLoadingType === mb.type;
      const isActive =
        !this.isAiAdvising &&
        Boolean(this.aiMealOptions?.length) &&
        this.aiMealType === mb.type;
      const btn = mealBar.createEl("button", {
        cls:
          `my-nt-ai-meal-btn is-${mb.type}` +
          (isActive ? " is-active" : "") +
          (isLoadingThis ? " is-loading" : ""),
        attr: {
          type: "button",
          title:
            items.length > 0 ? mb.title : "Сначала добавь продукты в наличие",
        },
      });
      btn.disabled = this.isAiAdvising || items.length === 0;
      if (isLoadingThis) {
        const spin = btn.createSpan("my-nt-btn-icon");
        setIcon(spin, "loader");
      }
      btn.createSpan({ text: isLoadingThis ? "…" : mb.label });
      btn.onclick = () => void this.runAiMealAdvisor(mb.type);
    }

    // Блок ошибки или рекомендаций ИИ
    if (this.aiMealError) {
      const errBox = this.pantryEl.createDiv("my-nt-ai-rec-err");
      errBox.createSpan({ text: this.aiMealError });
      const closeErr = errBox.createEl("button", {
        cls: "my-nt-meal-del",
        attr: { type: "button", title: "Скрыть" },
      });
      setIcon(closeErr, "x");
      closeErr.onclick = () => {
        this.aiMealError = "";
        this.renderPantry();
      };
    } else if (this.aiMealOptions && this.aiMealOptions.length > 0) {
      const recWrap = this.pantryEl.createDiv(
        `my-nt-ai-recs is-${this.aiMealType}`
      );
      const recHead = recWrap.createDiv("my-nt-ai-recs-head");
      const recTitle = recHead.createSpan({
        cls: "my-nt-ai-recs-title",
        text: AI_MEAL_TYPE_META[this.aiMealType].headerTitle,
        attr: this.aiMealModel ? { title: `Модель: ${this.aiMealModel}` } : {},
      });
      void recTitle;

      const recTools = recHead.createDiv("my-nt-ai-recs-tools");
      const refreshBtn = recTools.createEl("button", {
        cls: "my-nt-meal-del",
        attr: { type: "button", title: "Другие варианты" },
      });
      refreshBtn.disabled = this.isAiAdvising || this.isApplyingAiOption;
      setIcon(refreshBtn, "refresh-cw");
      refreshBtn.onclick = () => void this.runAiMealAdvisor(this.aiMealType);

      const closeRec = recTools.createEl("button", {
        cls: "my-nt-meal-del",
        attr: { type: "button", title: "Скрыть" },
      });
      setIcon(closeRec, "x");
      closeRec.onclick = () => {
        this.clearAiMealOptions();
        this.renderPantry();
      };

      for (const opt of this.aiMealOptions) {
        const card = recWrap.createDiv("my-nt-ai-rec-card");

        const topRow = card.createDiv("my-nt-ai-rec-top");
        const itemsCol = topRow.createDiv("my-nt-ai-rec-items");
        for (const it of opt.items) {
          const line = itemsCol.createDiv("my-nt-ai-rec-item");
          line.createSpan({ cls: "my-nt-ai-rec-name", text: it.food.name });
          line.createSpan({
            cls: "my-nt-ai-rec-qty",
            text: `${it.grams} ${it.unit}`,
          });
        }

        const applyBtn = topRow.createEl("button", {
          cls: "mod-cta my-nt-btn my-nt-ai-rec-apply",
          text: "В план",
          attr: {
            type: "button",
            title: "Добавить в план на день (отметишь съеденным в «Съедено»)",
          },
        });
        applyBtn.disabled = this.isApplyingAiOption;
        applyBtn.onclick = () => void this.applyAiMealOption(opt);

        const statsParts = [
          `+${opt.kcal} ккал`,
          `Б ${opt.protein}`,
          `Ж ${opt.fat}`,
          `У ${opt.carbs}`,
        ];
        if (opt.potassiumMg > 0) statsParts.push(`K +${opt.potassiumMg}`);
        if (opt.sodiumMg > 0) statsParts.push(`Na +${opt.sodiumMg}`);
        if (opt.sugarG > 0) statsParts.push(`Сах +${opt.sugarG}`);
        if (opt.waterMl > 0) statsParts.push(`+${opt.waterMl} мл`);

        card.createDiv({
          cls: "my-nt-ai-rec-stats",
          text: statsParts.join(" · "),
        });

        if (opt.note) {
          card.createDiv({ cls: "my-nt-ai-rec-note", text: opt.note });
        }
      }
    }

    // Форма добавления / редактирования позиции инвентаря
    if (this.isPantryFormOpen) {
      this.renderPantryForm();
    }

    // Список наличия
    if (items.length === 0) {
      if (!this.isPantryFormOpen) {
        this.pantryEl.createDiv({
          cls: "my-nt-empty",
          text: "Добавь продукты дома кнопкой +",
        });
      }
      return;
    }

    const listEl = this.pantryEl.createDiv("my-nt-pantry-list");
    for (const item of items) {
      const food =
        (item.foodId ? this.plugin.foodStore.findById(item.foodId) : undefined) ??
        this.plugin.foodStore
          .getAllFoods()
          .find(
            (f) => f.name.trim().toLowerCase() === item.foodName.trim().toLowerCase()
          );

      const row = listEl.createDiv("my-nt-pantry-row");

      const tooltip = food
        ? `На 100 ${food.isFluid ? "мл" : "г"}: ${food.kcalPer100} ккал · Б ${food.proteinPer100} · Ж ${food.fatPer100} · У ${food.carbsPer100}` +
          (food.sodiumMgPer100 !== undefined ? ` · Na ${food.sodiumMgPer100}` : "") +
          (food.potassiumMgPer100 !== undefined ? ` · K ${food.potassiumMgPer100}` : "")
        : item.foodName;

      const nameBtn = row.createEl("button", {
        cls: "my-nt-pantry-name-btn",
        text: food?.name ?? item.foodName,
        attr: {
          type: "button",
          title: food ? `${tooltip}\nНажми, чтобы записать порцию` : tooltip,
        },
      });
      nameBtn.onclick = () => {
        if (!food) {
          new Notice("Продукт не найден в базе.");
          return;
        }
        this.isCreateFoodOpen = false;
        this.editingFoodId = null;
        this.returnNewFoodToPantry = false;
        this.selectedFoodId = food.id;
        this.confirmDeleteFoodId = null;
        const effGrams = this.plugin.pantryStore.getEffectiveGrams(item, food);
        const defG = food.defaultGrams || 100;
        this.gramsInputVal =
          effGrams !== null && effGrams > 0 && effGrams < defG ? effGrams : defG;
        this.renderAdder();
        this.adderEl.scrollIntoView({ behavior: "smooth", block: "nearest" });
      };

      const right = row.createDiv("my-nt-pantry-right");

      const stockStatus = getPantryStockStatus(
        item,
        food,
        this.plugin.pantryStore,
        this.consumptionReport
      );
      if (stockStatus?.isLow) {
        right.createSpan({
          cls: "my-nt-pantry-low",
          text: "!",
          attr: {
            title: `~${stockStatus.daysLeft} дн. · ${stockStatus.weeklyGrams} ${stockStatus.unit}/нед`,
            "aria-label": `Мало запаса (~${stockStatus.daysLeft} дн.)`,
          },
        });
      }

      const qtyBtn = right.createEl("button", {
        cls: "my-nt-pantry-qty-btn" + (item.unlimited ? " is-unlimited" : ""),
        text: this.plugin.pantryStore.formatAmount(item, food),
        attr: { type: "button", title: "Изменить количество" },
      });
      qtyBtn.onclick = () => {
        if (food) {
          this.openPantryFoodQuantity(food, item);
        } else {
          this.isPantryFormOpen = true;
          this.pantryEditingId = item.id;
          this.pantryDraftFoodId = item.foodId;
          this.pantryDraftUnlimited = Boolean(item.unlimited);
          this.pantryDraftGrams =
            item.grams !== undefined ? String(item.grams) : "";
          this.pantryDraftPieces =
            item.pieces !== undefined ? String(item.pieces) : "";
          this.renderPantry();
        }
      };

      const delBtn = right.createEl("button", {
        cls: "my-nt-meal-del",
        attr: { type: "button", title: "Убрать из наличия" },
      });
      setIcon(delBtn, "x");
      delBtn.onclick = () => {
        this.plugin.pantryStore.removeItem(item.id);
        if (this.pantryEditingId === item.id) {
          this.closePantryForm();
        } else {
          this.renderPantry();
        }
      };
    }
  }

  private renderPantryForm(): void {
    const box = this.pantryEl.createDiv("my-nt-pantry-form");

    if (!this.pantryDraftFoodId) {
      const searchInp = box.createEl("input", {
        cls: "my-nt-field-input my-nt-pantry-search",
        attr: {
          type: "search",
          placeholder: "Найти продукт в базе…",
          value: this.pantrySearchQuery,
        },
      });

      const listHost = box.createDiv("my-nt-pantry-suggest");

      const renderMatches = () => {
        listHost.empty();
        const q = this.pantrySearchQuery.trim();
        const matches = this.plugin.foodStore.getSortedFoods(q).slice(0, 6);

        for (const f of matches) {
          const inPantry = this.plugin.pantryStore.findByFood(f.id, f.name);
          const btn = listHost.createEl("button", {
            cls: "my-nt-pantry-pick-btn",
            attr: { type: "button" },
          });
          btn.createSpan({ cls: "my-nt-pantry-pick-name", text: f.name });
          btn.createSpan({
            cls: "my-nt-pantry-pick-meta",
            text: inPantry
              ? this.plugin.pantryStore.formatAmount(inPantry, f)
              : `${f.kcalPer100} ккал`,
          });
          btn.onclick = () => this.openPantryFoodQuantity(f, inPantry);
        }

        const createBtn = listHost.createEl("button", {
          cls: "my-nt-pantry-create-btn",
          text: q ? `＋ Создать «${q}» в базе` : "＋ Создать новый продукт",
          attr: { type: "button" },
        });
        createBtn.onclick = () => {
          this.returnNewFoodToPantry = true;
          this.isPantryFormOpen = false;
          this.renderPantry();
          this.openCreateFoodDrawer(q);
          this.adderEl.scrollIntoView({ behavior: "smooth", block: "nearest" });
        };
      };

      searchInp.oninput = () => {
        this.pantrySearchQuery = searchInp.value;
        renderMatches();
      };
      searchInp.onkeydown = (e: KeyboardEvent) => {
        if (e.key === "Enter") {
          const first = this.plugin.foodStore.getSortedFoods(
            this.pantrySearchQuery
          )[0];
          if (first) {
            e.preventDefault();
            this.openPantryFoodQuantity(
              first,
              this.plugin.pantryStore.findByFood(first.id, first.name)
            );
          }
        }
      };

      renderMatches();
      window.setTimeout(() => searchInp.focus(), 10);
      return;
    }

    const food = this.plugin.foodStore.findById(this.pantryDraftFoodId);
    const existingItem = this.pantryEditingId
      ? this.plugin.pantryStore.findById(this.pantryEditingId)
      : undefined;
    const foodName = food?.name ?? existingItem?.foodName ?? "";
    const unitLabel = food?.isFluid ? "мл" : "г";

    const top = box.createDiv("my-nt-pantry-qty-head");
    if (!this.pantryEditingId) {
      const backBtn = top.createEl("button", {
        cls: "my-nt-meal-del",
        attr: { type: "button", title: "Выбрать другой продукт" },
      });
      setIcon(backBtn, "arrow-left");
      backBtn.onclick = () => {
        this.pantryDraftFoodId = "";
        this.renderPantry();
      };
    }
    top.createSpan({ cls: "my-nt-pantry-qty-title", text: foodName });

    const inputsRow = box.createDiv("my-nt-pantry-qty-row");

    const gramsWrap = inputsRow.createEl("label", {
      cls: "my-nt-labeled-field",
    });
    const gramsCap = gramsWrap.createSpan({
      cls: "my-nt-field-caption",
      text: this.pantryDraftPieces.trim()
        ? food?.isFluid
          ? "1 шт, мл"
          : "1 шт, г"
        : food?.isFluid
          ? "Объём, мл"
          : "Вес, г",
    });
    const gramsInp = gramsWrap.createEl("input", {
      cls: "my-nt-field-input",
      attr: {
        type: "number",
        inputmode: "decimal",
        min: "0",
        step: "1",
        placeholder: String(food?.defaultGrams || 100),
        value: this.pantryDraftGrams,
      },
    });
    gramsInp.disabled = this.pantryDraftUnlimited;
    gramsInp.oninput = () => {
      this.pantryDraftGrams = gramsInp.value;
    };

    const piecesWrap = inputsRow.createEl("label", {
      cls: "my-nt-labeled-field",
    });
    piecesWrap.createSpan({
      cls: "my-nt-field-caption",
      text: "Штук",
    });
    const piecesInp = piecesWrap.createEl("input", {
      cls: "my-nt-field-input",
      attr: {
        type: "number",
        inputmode: "decimal",
        min: "0",
        step: "0.5",
        placeholder: "необяз.",
        value: this.pantryDraftPieces,
      },
    });
    piecesInp.disabled = this.pantryDraftUnlimited;
    piecesInp.oninput = () => {
      this.pantryDraftPieces = piecesInp.value;
      gramsCap.setText(
        this.pantryDraftPieces.trim()
          ? food?.isFluid
            ? "1 шт, мл"
            : "1 шт, г"
          : food?.isFluid
            ? "Объём, мл"
            : "Вес, г"
      );
    };

    const unlimBtn = inputsRow.createEl("button", {
      cls:
        "my-nt-pantry-unlim-btn" +
        (this.pantryDraftUnlimited ? " is-active" : ""),
      text: "∞",
      attr: {
        type: "button",
        title: "Всегда в наличии (вода, чай, кофе — не списывается)",
      },
    });
    unlimBtn.onclick = () => {
      this.pantryDraftUnlimited = !this.pantryDraftUnlimited;
      unlimBtn.toggleClass("is-active", this.pantryDraftUnlimited);
      gramsInp.disabled = this.pantryDraftUnlimited;
      piecesInp.disabled = this.pantryDraftUnlimited;
    };

    const doSavePantry = () => {
      const parseNum = (s: string): number | undefined => {
        const clean = s.trim().replace(",", ".");
        if (!clean) return undefined;
        const n = Number(clean);
        return Number.isFinite(n) && n > 0 ? n : undefined;
      };
      const grams = this.pantryDraftUnlimited
        ? undefined
        : parseNum(this.pantryDraftGrams);
      const pieces = this.pantryDraftUnlimited
        ? undefined
        : parseNum(this.pantryDraftPieces);

      if (!this.pantryDraftUnlimited && grams === undefined && pieces === undefined) {
        new Notice(`Укажи ${unitLabel}, штуки или нажми ∞.`);
        gramsInp.focus();
        return;
      }

      this.plugin.pantryStore.upsertItem({
        id: this.pantryEditingId ?? undefined,
        foodId: this.pantryDraftFoodId,
        foodName,
        unlimited: this.pantryDraftUnlimited,
        grams,
        pieces,
      });
      this.closePantryForm();
    };

    const onEnter = (e: KeyboardEvent) => {
      if (e.key === "Enter") {
        e.preventDefault();
        doSavePantry();
      }
    };
    gramsInp.onkeydown = onEnter;
    piecesInp.onkeydown = onEnter;

    const foot = box.createDiv("my-nt-pantry-qty-foot");
    const cancelBtn = foot.createEl("button", {
      cls: "my-nt-btn my-nt-btn-ghost",
      text: "Отмена",
      attr: { type: "button" },
    });
    cancelBtn.onclick = () => this.closePantryForm();

    const saveBtn = foot.createEl("button", {
      cls: "mod-cta my-nt-btn",
      text: "Сохранить",
      attr: { type: "button" },
    });
    saveBtn.onclick = () => doSavePantry();

    if (!this.pantryDraftUnlimited) {
      window.setTimeout(() => {
        gramsInp.focus();
        gramsInp.select();
      }, 10);
    }
  }

private renderShoppingTab(): void {
    this.shoppingEl.empty();

    const cartCard = this.shoppingEl.createDiv("my-nt-cart-card");
    const consCard = this.shoppingEl.createDiv("my-nt-consumption-card");

    this.renderShoppingCart(cartCard);
    this.renderConsumptionTable(consCard);
  }

  private renderShoppingCart(card: HTMLElement): void {
    const items = this.plugin.shoppingStore.getAllItems();
    const allFoods = this.plugin.foodStore.getAllFoods();
    const horizon = this.plugin.shoppingStore.getHorizonDays();

    const resolveFood = (foodId?: string, foodName?: string): FoodItem | undefined => {
      if (foodId) {
        const byId = this.plugin.foodStore.findById(foodId);
        if (byId) return byId;
      }
      const clean = (foodName ?? "").trim().toLowerCase();
      return clean
        ? allFoods.find((f) => f.name.trim().toLowerCase() === clean)
        : undefined;
    };

    // Подсчёт бюджета и покрытия недельного калоража (Дома + Корзина)
    let totalRub = 0;
    let pricedCount = 0;
    let hasApproxPrice = false;
    let cartKcal = 0;
    let checkedCount = 0;

    for (const item of items) {
      if (item.checked) checkedCount++;
      const food = resolveFood(item.foodId, item.foodName);
      if (food) {
        cartKcal += (item.grams / 100) * food.kcalPer100;
        const cost = estimateItemCostRub(item, food);
        if (cost) {
          totalRub += cost.rub;
          pricedCount++;
          if (cost.approx) hasApproxPrice = true;
        }
      }
    }

    let homeKcal = 0;
    for (const p of this.plugin.pantryStore.getAllItems()) {
      if (p.unlimited) continue;
      const food = resolveFood(p.foodId, p.foodName);
      if (!food) continue;
      const effG = this.plugin.pantryStore.getEffectiveGrams(p, food);
      if (effG && effG > 0) {
        homeKcal += (effG / 100) * food.kcalPer100;
      }
    }

    const activeGoalSnap = this.plugin.settings.syncWithHealthGoal
      ? this.plugin.healthGoal
      : null;
    const rawDailyGoal =
      activeGoalSnap?.targetCalories ?? this.plugin.settings.dailyCalorieGoal;
    const weeklyGoalKcal =
      typeof rawDailyGoal === "number" && rawDailyGoal > 0
        ? Math.round(rawDailyGoal * horizon)
        : null;
    const combinedKcal = Math.round(homeKcal + cartKcal);
    const coveragePct =
      weeklyGoalKcal && weeklyGoalKcal > 0
        ? Math.round((combinedKcal / weeklyGoalKcal) * 100)
        : null;

    // Шапка корзины
    const head = card.createDiv("my-nt-cart-head");
    const headLeft = head.createDiv("my-nt-cart-head-left");
    headLeft.createSpan({
      cls: "my-nt-section-title",
      text: items.length > 0 ? `Покупки · ${items.length}` : "Покупки",
    });

    if (pricedCount > 0) {
      const approxPrefix = hasApproxPrice || pricedCount < items.length ? "~" : "";
      headLeft.createSpan({
        cls: "my-nt-cart-pill is-budget",
        text: `${approxPrefix}${Math.round(totalRub).toLocaleString("ru-RU")} ₽`,
        attr: {
          title:
            pricedCount < items.length
              ? `Цены указаны у ${pricedCount} из ${items.length} поз.`
              : `Итого по ${items.length} поз.`,
        },
      });
    }

    if (coveragePct !== null) {
      const covCls =
        coveragePct >= 85
          ? "is-ok"
          : coveragePct >= 55
            ? "is-mid"
            : "is-low";
      headLeft.createSpan({
        cls: `my-nt-cart-pill ${covCls}`,
        text: `${coveragePct}%`,
        attr: {
          title: `Покрытие ${horizon} дн.: дома ${Math.round(homeKcal).toLocaleString("ru-RU")} + покупки ${Math.round(cartKcal).toLocaleString("ru-RU")} = ${combinedKcal.toLocaleString("ru-RU")} / ${weeklyGoalKcal?.toLocaleString("ru-RU")} ккал`,
        },
      });
    }

    const actions = head.createDiv("my-nt-cart-actions");

    const buildBtn = actions.createEl("button", {
      cls: "my-nt-cart-build-btn",
      attr: {
        type: "button",
        title: `Собрать дефицит регулярных продуктов на ${horizon} дн.`,
      },
    });
    buildBtn.disabled =
      this.isLoadingConsumption ||
      !this.consumptionReport ||
      this.consumptionReport.validDays === 0;
    const buildIcon = buildBtn.createSpan("my-nt-btn-icon");
    setIcon(buildIcon, "wand-2");
    buildBtn.createSpan({ text: "Собрать" });
    buildBtn.onclick = () => {
      if (!this.consumptionReport) return;
      const added = this.plugin.shoppingStore.rebuildFromConsumption({
        report: this.consumptionReport,
        foodStore: this.plugin.foodStore,
        pantryStore: this.plugin.pantryStore,
      });
      new Notice(
        added > 0
          ? `Собрано позиций: ${added}`
          : "Дефицита по регулярным продуктам нет."
      );
      this.renderShoppingTab();
    };

    const unpricedFoods: FoodItem[] = [];
    const seenUnpriced = new Set<string>();
    for (const item of items) {
      const f = resolveFood(item.foodId, item.foodName);
      if (f && (!f.priceRub || f.priceRub <= 0) && !seenUnpriced.has(f.id)) {
        seenUnpriced.add(f.id);
        unpricedFoods.push(f);
      }
    }

    const cartSig = items
      .map((i) => `${i.foodId ?? i.foodName}:${i.grams}`)
      .join("|");

    if (unpricedFoods.length > 0) {
      const priceBtn = actions.createEl("button", {
        cls: "my-nt-cart-ai-btn",
        attr: {
          type: "button",
          title: `Оценить цены у ${unpricedFoods.length} поз. через ИИ (ручные цены не трогаются)`,
        },
      });
      priceBtn.disabled = this.isAiPricing || this.isAiReviewingCart;
      const pIcon = priceBtn.createSpan("my-nt-btn-icon");
      setIcon(pIcon, this.isAiPricing ? "loader" : "sparkles");
      priceBtn.createSpan({ text: this.isAiPricing ? "…" : "~₽" });
      priceBtn.onclick = () => void this.runAiShoppingPrices(unpricedFoods);
    }

    if (items.length > 0) {
      const reviewBtn = actions.createEl("button", {
        cls:
          "my-nt-icon-btn my-nt-cart-ai-icon-btn" +
          (this.aiCartReview && this.aiCartReview.sig === cartSig
            ? " is-active"
            : ""),
        attr: {
          type: "button",
          title: "Проверить баланс корзины на неделю (ИИ)",
        },
      });
      reviewBtn.disabled = this.isAiReviewingCart || this.isAiPricing;
      setIcon(reviewBtn, this.isAiReviewingCart ? "loader" : "shield-check");
      reviewBtn.onclick = () => void this.runAiCartReview(cartSig);
    }

    const addBtn = actions.createEl("button", {
      cls:
        "my-nt-icon-btn my-nt-pantry-add-btn" +
        (this.isCartSearchOpen ? " is-active" : ""),
      attr: {
        type: "button",
        title: this.isCartSearchOpen ? "Закрыть" : "Добавить продукт в покупки",
      },
    });
    setIcon(addBtn, this.isCartSearchOpen ? "x" : "plus");
    addBtn.onclick = () => {
      this.isCartSearchOpen = !this.isCartSearchOpen;
      this.cartSearchQuery = "";
      this.renderShoppingTab();
    };

    // Ошибка или разбор корзины от ИИ
    if (this.aiCartError) {
      const errBox = card.createDiv("my-nt-ai-rec-err");
      errBox.createSpan({ text: this.aiCartError });
      const closeErr = errBox.createEl("button", {
        cls: "my-nt-meal-del",
        attr: { type: "button", title: "Скрыть" },
      });
      setIcon(closeErr, "x");
      closeErr.onclick = () => {
        this.aiCartError = "";
        this.renderShoppingTab();
      };
    } else if (this.aiCartReview && this.aiCartReview.sig === cartSig) {
      const rev = this.aiCartReview;
      const box = card.createDiv(`my-nt-cart-ai-box is-${rev.verdict}`);
      const rHead = box.createDiv("my-nt-cart-ai-head");
      const status = rHead.createSpan({
        cls: "my-nt-cart-ai-status",
        attr: rev.model ? { title: `Модель: ${rev.model}` } : {},
      });
      const stIcon = status.createSpan("my-nt-btn-icon");
      setIcon(stIcon, rev.verdict === "warn" ? "alert-triangle" : "check-circle");
      status.createSpan({
        text: rev.verdict === "warn" ? "Есть перекос" : "Корзина ок",
      });

      const tools = rHead.createDiv("my-nt-ai-recs-tools");
      const retryBtn = tools.createEl("button", {
        cls: "my-nt-meal-del",
        attr: { type: "button", title: "Перепроверить" },
      });
      retryBtn.disabled = this.isAiReviewingCart;
      setIcon(retryBtn, "refresh-cw");
      retryBtn.onclick = () => void this.runAiCartReview(cartSig);

      const closeBtn = tools.createEl("button", {
        cls: "my-nt-meal-del",
        attr: { type: "button", title: "Скрыть" },
      });
      setIcon(closeBtn, "x");
      closeBtn.onclick = () => {
        this.aiCartReview = null;
        this.renderShoppingTab();
      };

      const linesEl = box.createDiv("my-nt-cart-ai-lines");
      for (const line of rev.lines) {
        linesEl.createDiv({ text: line });
      }
    }

    // Поиск для ручного добавления в покупки
    if (this.isCartSearchOpen) {
      const searchBox = card.createDiv("my-nt-pantry-form");
      const inp = searchBox.createEl("input", {
        cls: "my-nt-field-input my-nt-pantry-search",
        attr: {
          type: "search",
          placeholder: "Добавить продукт в покупки…",
          value: this.cartSearchQuery,
        },
      });
      const suggest = searchBox.createDiv("my-nt-pantry-suggest");

      const renderMatches = () => {
        suggest.empty();
        const matches = this.plugin.foodStore
          .getSortedFoods(this.cartSearchQuery)
          .slice(0, 6);
        for (const f of matches) {
          const btn = suggest.createEl("button", {
            cls: "my-nt-pantry-pick-btn",
            attr: { type: "button" },
          });
          btn.createSpan({ cls: "my-nt-pantry-pick-name", text: f.name });
          const unit = f.isFluid ? "мл" : "г";
          const metaParts: string[] = [];
          if (f.packGrams) metaParts.push(`${f.packGrams} ${unit}`);
          if (f.priceRub) metaParts.push(`${Math.round(f.priceRub)} ₽`);
          btn.createSpan({
            cls: "my-nt-pantry-pick-meta",
            text: metaParts.join(" · ") || `${f.kcalPer100} ккал`,
          });
          btn.onclick = () => {
            this.plugin.shoppingStore.addOrIncrement({
              food: f,
              foodName: f.name,
            });
            this.isCartSearchOpen = false;
            this.cartSearchQuery = "";
            this.renderShoppingTab();
          };
        }
      };

      inp.oninput = () => {
        this.cartSearchQuery = inp.value;
        renderMatches();
      };
      inp.onkeydown = (e: KeyboardEvent) => {
        if (e.key === "Enter") {
          const first = this.plugin.foodStore.getSortedFoods(
            this.cartSearchQuery
          )[0];
          if (first) {
            e.preventDefault();
            this.plugin.shoppingStore.addOrIncrement({
              food: first,
              foodName: first.name,
            });
            this.isCartSearchOpen = false;
            this.cartSearchQuery = "";
            this.renderShoppingTab();
          }
        }
      };

      renderMatches();
      window.setTimeout(() => inp.focus(), 10);
    }

    // Список покупок
    if (items.length === 0) {
      if (!this.isCartSearchOpen) {
        card.createDiv({
          cls: "my-nt-empty",
          text: "Нажми «Собрать» или +",
        });
      }
      return;
    }

    const listEl = card.createDiv("my-nt-cart-list");
    for (const item of items) {
      const food = resolveFood(item.foodId, item.foodName);
      const cost = estimateItemCostRub(item, food);

      const row = listEl.createDiv(
        "my-nt-cart-row" + (item.checked ? " is-checked" : "")
      );

      const checkBtn = row.createEl("button", {
        cls: "my-nt-cart-check" + (item.checked ? " is-checked" : ""),
        attr: {
          type: "button",
          "aria-pressed": String(item.checked),
          title: item.checked ? "Снять отметку" : "Отметить купленным",
        },
      });
      if (item.checked) setIcon(checkBtn, "check");
      checkBtn.onclick = () => {
        this.plugin.shoppingStore.toggleChecked(item.id);
        this.renderShoppingTab();
      };

      row.createSpan({
        cls: "my-nt-cart-name",
        text: food?.name ?? item.foodName,
      });

      const qtyCtrl = row.createDiv("my-nt-cart-stepper");
      const minusBtn = qtyCtrl.createEl("button", {
        cls: "my-nt-cart-step-btn",
        text: "−",
        attr: { type: "button" },
      });
      minusBtn.onclick = () => {
        this.plugin.shoppingStore.stepItem(item.id, -1, food);
        this.renderShoppingTab();
      };

      qtyCtrl.createSpan({
        cls: "my-nt-cart-qty",
        text: this.plugin.shoppingStore.formatAmount(item, food),
      });

      const plusBtn = qtyCtrl.createEl("button", {
        cls: "my-nt-cart-step-btn",
        text: "+",
        attr: { type: "button" },
      });
      plusBtn.onclick = () => {
        this.plugin.shoppingStore.stepItem(item.id, 1, food);
        this.renderShoppingTab();
      };

      row.createSpan({
        cls: "my-nt-cart-price" + (!cost ? " is-empty" : ""),
        text: cost ? `${cost.approx ? "~" : ""}${cost.rub} ₽` : "—",
      });

      const delBtn = row.createEl("button", {
        cls: "my-nt-meal-del",
        attr: { type: "button", title: "Убрать из покупок" },
      });
      setIcon(delBtn, "x");
      delBtn.onclick = () => {
        this.plugin.shoppingStore.removeItem(item.id);
        this.renderShoppingTab();
      };
    }

    // Кнопка переноса купленного в «Дома»
    if (checkedCount > 0) {
      const foot = card.createDiv("my-nt-cart-foot");
      const moveBtn = foot.createEl("button", {
        cls: "mod-cta my-nt-btn my-nt-cart-move-btn",
        attr: { type: "button" },
      });
      const moveIcon = moveBtn.createSpan("my-nt-btn-icon");
      setIcon(moveIcon, "package-plus");
      moveBtn.createSpan({ text: `В «Дома» · ${checkedCount}` });
      moveBtn.onclick = () => {
        const bought = this.plugin.shoppingStore.removeChecked();
        for (const b of bought) {
          const food = resolveFood(b.foodId, b.foodName);
          this.plugin.pantryStore.addPurchasedStock({
            foodId: food?.id ?? b.foodId,
            foodName: food?.name ?? b.foodName,
            grams: b.grams,
            packs: b.packs,
            packGrams: b.packGrams,
            food,
          });
        }
        new Notice(`Перенесено в «Дома»: ${bought.length}`);
        this.renderPantry();
        this.renderShoppingTab();
      };
    }
  }

  private async runAiShoppingPrices(foods: FoodItem[]): Promise<void> {
    if (this.isAiPricing || foods.length === 0) return;
    this.isAiPricing = true;
    this.aiCartError = "";
    this.renderShoppingTab();

    const res = await requestAiShoppingPrices(this.app, foods);
    if (this.closed) return;
    this.isAiPricing = false;

    if (!res.ok) {
      this.aiCartError = res.error;
      this.renderShoppingTab();
      return;
    }

    let updated = 0;
    for (const est of res.estimates) {
      const existing = this.plugin.foodStore.findById(est.foodId);
      if (!existing || (existing.priceRub && existing.priceRub > 0)) continue;
      this.plugin.foodStore.updateFoodPurchaseMeta(existing.id, {
        packGrams: existing.packGrams ?? est.packGrams,
        priceRub: est.priceRub,
        priceSource: "ai",
      });
      updated++;
    }

    new Notice(
      updated > 0
        ? `Оценено цен (~₽): ${updated}`
        : "Новых цен для обновления нет."
    );
    this.renderShoppingTab();
  }

  private async runAiCartReview(cartSig: string): Promise<void> {
    if (this.isAiReviewingCart) return;
    const activeGoalSnap = this.plugin.settings.syncWithHealthGoal
      ? this.plugin.healthGoal
      : null;
    const rawGoal =
      activeGoalSnap?.targetCalories ?? this.plugin.settings.dailyCalorieGoal;
    const calorieGoal =
      typeof rawGoal === "number" && rawGoal > 0 ? Math.round(rawGoal) : null;

    this.isAiReviewingCart = true;
    this.aiCartError = "";
    this.renderShoppingTab();

    const res = await requestAiCartReview(this.app, {
      horizonDays: this.plugin.shoppingStore.getHorizonDays(),
      items: this.plugin.shoppingStore.getAllItems(),
      foodStore: this.plugin.foodStore,
      pantryStore: this.plugin.pantryStore,
      calorieGoal,
      healthGoal: activeGoalSnap,
      settings: this.plugin.settings,
    });

    if (this.closed) return;
    this.isAiReviewingCart = false;

    if (!res.ok) {
      this.aiCartError = res.error;
      this.aiCartReview = null;
    } else {
      this.aiCartReview = {
        sig: cartSig,
        verdict: res.verdict,
        lines: res.lines,
        model: res.model,
      };
      this.aiCartError = "";
    }
    this.renderShoppingTab();
  }

  private renderConsumptionTable(card: HTMLElement): void {
    const report = this.consumptionReport;

    const head = card.createDiv("my-nt-cons-head");
    const headLeft = head.createDiv("my-nt-cons-head-left");
    headLeft.createSpan({
      cls: "my-nt-section-title",
      text: "Расход · 7 дн.",
    });

    if (report && report.validDays > 0) {
      headLeft.createSpan({
        cls: "my-nt-cons-meta-pill",
        text: `${report.validDays} дн.`,
        attr: {
          title: `Рассчитано по ${report.validDays} полным дням за ${report.windowDays} дн.`,
        },
      });
    }

    const controls = head.createDiv("my-nt-cons-controls");

    const filterSeg = controls.createDiv("my-nt-mini-seg");
    const filterOpts: Array<{ id: "regular" | "all"; label: string }> = [
      { id: "regular", label: "Регулярные" },
      { id: "all", label: "Все" },
    ];
    for (const opt of filterOpts) {
      const b = filterSeg.createEl("button", {
        cls:
          "my-nt-mini-seg-btn" +
          (this.consumptionFilter === opt.id ? " is-active" : ""),
        text: opt.label,
        attr: { type: "button" },
      });
      b.onclick = () => {
        if (this.consumptionFilter === opt.id) return;
        this.consumptionFilter = opt.id;
        this.renderShoppingTab();
      };
    }

    const sortSeg = controls.createDiv("my-nt-mini-seg");
    const sortOpts: Array<{ id: "stock" | "weekly"; label: string }> = [
      { id: "stock", label: "Запас" },
      { id: "weekly", label: "Расход" },
    ];
    for (const opt of sortOpts) {
      const b = sortSeg.createEl("button", {
        cls:
          "my-nt-mini-seg-btn" +
          (this.consumptionSort === opt.id ? " is-active" : ""),
        text: opt.label,
        attr: { type: "button" },
      });
      b.onclick = () => {
        if (this.consumptionSort === opt.id) return;
        this.consumptionSort = opt.id;
        this.renderShoppingTab();
      };
    }

    if (this.isLoadingConsumption && !report) {
      card.createDiv({ cls: "my-nt-empty", text: "Считаю расход…" });
      return;
    }

    if (!report || report.items.length === 0) {
      card.createDiv({
        cls: "my-nt-empty",
        text: "Нет завершённых дней за 28 дней.",
      });
      return;
    }

    interface EnrichedRow {
      stat: ProductConsumptionStat;
      food: FoodItem | undefined;
      pantryItem: PantryItem | undefined;
      currentGrams: number | null;
      unlimited: boolean;
      daysLeft: number | null;
      portionGrams: number;
      portionsLeft: number | null;
      usePortionBadge: boolean;
    }

    const allFoods = this.plugin.foodStore.getAllFoods();
    const enriched: EnrichedRow[] = report.items
      .filter((s) => (this.consumptionFilter === "regular" ? s.isRegular : true))
      .map((stat) => {
        const food =
          (stat.foodId ? this.plugin.foodStore.findById(stat.foodId) : undefined) ??
          allFoods.find((f) => f.name.trim().toLowerCase() === stat.key);
        const pantryItem = this.plugin.pantryStore.findByFood(
          food?.id ?? stat.foodId,
          food?.name ?? stat.name
        );
        const unlimited = Boolean(pantryItem?.unlimited);
        const currentGrams = pantryItem
          ? this.plugin.pantryStore.getEffectiveGrams(pantryItem, food)
          : 0;
        const portionGrams =
          stat.avgPortionGrams > 0
            ? stat.avgPortionGrams
            : food?.defaultGrams && food.defaultGrams > 0
              ? food.defaultGrams
              : 100;
        const portionsLeft =
          !unlimited && currentGrams !== null && currentGrams > 0
            ? round1(currentGrams / portionGrams)
            : null;
        const daysLeft =
          unlimited || currentGrams === null || !stat.hasReliableRate
            ? null
            : stat.dailyGrams > 0
              ? round1(currentGrams / stat.dailyGrams)
              : null;
        const usePortionBadge =
          !unlimited &&
          portionsLeft !== null &&
          (!stat.hasReliableRate ||
            (portionsLeft <= 1.05 && daysLeft !== null && daysLeft >= 7));
        return {
          stat,
          food,
          pantryItem,
          currentGrams,
          unlimited,
          daysLeft,
          portionGrams,
          portionsLeft,
          usePortionBadge,
        };
      });

    const lowCount = enriched.filter(
      (r) =>
        r.stat.hasReliableRate &&
        !r.unlimited &&
        r.daysLeft !== null &&
        r.daysLeft < DEFAULT_LOW_STOCK_DAYS
    ).length;

    if (lowCount > 0) {
      headLeft.createSpan({
        cls: "my-nt-cons-low-pill",
        text: `! ${lowCount}`,
        attr: { title: `Заканчивается (< ${DEFAULT_LOW_STOCK_DAYS} дн.)` },
      });
    }

    const stockRank = (r: EnrichedRow): number => {
      if (r.unlimited) return 0;
      const inStock = r.currentGrams !== null && r.currentGrams > 0;
      if (inStock && r.stat.hasReliableRate && !r.usePortionBadge) return 1;
      if (inStock) return 2;
      return 3;
    };

    enriched.sort((a, b) => {
      if (this.consumptionSort === "stock") {
        const rA = stockRank(a);
        const rB = stockRank(b);
        if (rA !== rB) return rA - rB;
        if (rA === 1) {
          const diff = (b.daysLeft ?? 0) - (a.daysLeft ?? 0);
          if (diff !== 0) return diff;
        } else if (rA === 2) {
          const diff = (b.portionsLeft ?? 0) - (a.portionsLeft ?? 0);
          if (diff !== 0) return diff;
        }
        if (a.stat.hasReliableRate !== b.stat.hasReliableRate) {
          return a.stat.hasReliableRate ? -1 : 1;
        }
        return (
          (b.stat.hasReliableRate ? b.stat.weeklyGrams : b.stat.totalGrams) -
          (a.stat.hasReliableRate ? a.stat.weeklyGrams : a.stat.totalGrams)
        );
      }
      if (a.stat.hasReliableRate !== b.stat.hasReliableRate) {
        return a.stat.hasReliableRate ? -1 : 1;
      }
      return a.stat.hasReliableRate
        ? b.stat.weeklyGrams - a.stat.weeklyGrams
        : b.stat.totalGrams - a.stat.totalGrams;
    });

    if (enriched.length === 0) {
      card.createDiv({
        cls: "my-nt-empty",
        text: "Регулярных позиций пока нет — переключи на «Все».",
      });
      return;
    }

    const colHead = card.createDiv("my-nt-cons-cols");
    colHead.createSpan({ text: "Продукт" });
    colHead.createSpan({ cls: "is-right", text: "Упак. · ₽" });
    colHead.createSpan({ cls: "is-right", text: "Нед." });
    colHead.createSpan({ cls: "is-right", text: "Дома" });
    colHead.createSpan({ cls: "is-right", text: "Запас" });
    colHead.createSpan({ text: "" });

    const listEl = card.createDiv("my-nt-cons-list");
    const fmtInt = (n: number) => Math.round(n).toLocaleString("ru-RU");
    const fmtDays = (d: number) =>
      d >= 10
        ? `${Math.round(d)} д`
        : `${String(round1(d)).replace(".", ",")} д`;
    const fmtPortions = (p: number) => {
      if (p < 0.85) return "<1 порц.";
      const rounded = Math.round(p * 2) / 2;
      if (rounded >= 10 || Number.isInteger(rounded)) {
        return `${Math.round(rounded)} порц.`;
      }
      return `${String(rounded).replace(".", ",")} порц.`;
    };

    for (const r of enriched) {
      const unit = r.food?.isFluid ? "мл" : r.stat.unit;
      const rowWrap = listEl.createDiv("my-nt-cons-item");
      const row = rowWrap.createDiv("my-nt-cons-row");

      // 1. Название
      const nameCol = row.createDiv("my-nt-cons-name-col");
      nameCol.createSpan({
        cls: "my-nt-cons-name",
        text: r.food?.name ?? r.stat.name,
        attr: {
          title: `В рационе: ${r.stat.daysEaten} из ${report.validDays} дн.`,
        },
      });

      // 2. Упаковка / цена
      const metaCol = row.createDiv("my-nt-cons-meta-col");
      if (r.food) {
        const foodRef = r.food;
        const metaParts: string[] = [];
        if (foodRef.packGrams) metaParts.push(`${foodRef.packGrams} ${unit}`);
        if (foodRef.priceRub) {
          const pref = foodRef.priceSource === "ai" ? "~" : "";
          metaParts.push(`${pref}${Math.round(foodRef.priceRub)} ₽`);
        }
        const isEditingThis = this.editingPurchaseFoodId === foodRef.id;
        const metaBtn = metaCol.createEl("button", {
          cls:
            "my-nt-cons-meta-btn" +
            (metaParts.length === 0 ? " is-empty" : "") +
            (isEditingThis ? " is-active" : ""),
          text: metaParts.length > 0 ? metaParts.join(" · ") : "+ ₽",
          attr: { type: "button", title: "Указать упаковку и цену" },
        });
        metaBtn.onclick = () => {
          if (this.editingPurchaseFoodId === foodRef.id) {
            this.editingPurchaseFoodId = null;
          } else {
            this.editingPurchaseFoodId = foodRef.id;
            this.purchasePackDraft = foodRef.packGrams
              ? String(foodRef.packGrams)
              : "";
            this.purchasePriceDraft = foodRef.priceRub
              ? String(foodRef.priceRub)
              : "";
          }
          this.renderShoppingTab();
        };
      } else {
        metaCol.createSpan({ cls: "my-nt-cons-muted", text: "—" });
      }

      // 3. Расход в неделю
      if (r.stat.hasReliableRate) {
        row.createSpan({
          cls: "my-nt-cons-num",
          text: `${r.stat.isNew ? "~" : ""}${fmtInt(r.stat.weeklyGrams)} ${unit}`,
          attr: r.stat.isNew
            ? {
                title: `Новый продукт: расчёт за ${r.stat.effectiveDays} дн. с ${formatDateRu(r.stat.firstEatenISO)}`,
              }
            : {},
        });
      } else {
        row.createSpan({
          cls: "my-nt-cons-num is-muted",
          text: "—",
          attr: {
            title: `Съедено ${fmtInt(r.stat.totalGrams)} ${unit} за ${r.stat.daysEaten} дн. — мало данных для расчёта/нед`,
          },
        });
      }

      // 4. Остаток дома
      const stockText = r.unlimited
        ? "∞"
        : r.pantryItem
          ? this.plugin.pantryStore.formatAmount(r.pantryItem, r.food)
          : "—";
      row.createSpan({
        cls:
          "my-nt-cons-stock" +
          (!r.pantryItem && !r.unlimited ? " is-zero" : "") +
          (r.unlimited ? " is-unlimited" : ""),
        text: stockText,
      });

      // 5. Запас в днях или порциях
      let daysCls = "my-nt-cons-days";
      let daysText = "—";
      let daysTitle = "";
      if (r.unlimited) {
        daysText = "∞";
        daysCls += " is-unlimited";
      } else if (r.usePortionBadge && r.portionsLeft !== null) {
        daysText = fmtPortions(r.portionsLeft);
        daysCls += " is-portion";
        daysTitle = r.stat.hasReliableRate && r.daysLeft !== null
          ? `~${fmtPortions(r.portionsLeft)} (по ${Math.round(r.portionGrams)} ${unit}) · при текущем темпе ~${fmtDays(r.daysLeft)}`
          : `~${fmtPortions(r.portionsLeft)} (порция ~${Math.round(r.portionGrams)} ${unit}) · мало истории (${r.stat.daysEaten} дн.)`;
      } else if (r.daysLeft !== null) {
        if (r.daysLeft <= 0) {
          daysText = "0 д";
          daysCls += " is-zero";
        } else {
          daysText = fmtDays(r.daysLeft);
          if (r.daysLeft < DEFAULT_LOW_STOCK_DAYS) daysCls += " is-low";
          else if (r.daysLeft < 7) daysCls += " is-mid";
          else daysCls += " is-ok";
        }
      } else {
        daysText = "—";
        daysCls += " is-zero";
      }
      row.createSpan({
        cls: daysCls,
        text: daysText,
        attr: daysTitle ? { title: daysTitle } : {},
      });

      // 6. Быстро добавить в покупки
      const inCart = this.plugin.shoppingStore.findByFood(
        r.food?.id ?? r.stat.foodId,
        r.food?.name ?? r.stat.name
      );
      const pushBtn = row.createEl("button", {
        cls: "my-nt-cons-add-btn" + (inCart ? " is-in-cart" : ""),
        attr: {
          type: "button",
          title: inCart ? "Добавить ещё в покупки" : "Добавить в покупки",
        },
      });
      setIcon(pushBtn, "plus");
      pushBtn.onclick = () => {
        let targetGrams: number | undefined;
        if (!inCart) {
          if (r.stat.hasReliableRate) {
            const deficit =
              r.currentGrams !== null
                ? Math.max(0, r.stat.weeklyGrams - r.currentGrams)
                : r.stat.weeklyGrams;
            targetGrams = deficit >= 15 ? deficit : r.stat.weeklyGrams;
          } else {
            targetGrams = r.food?.packGrams ?? r.portionGrams;
          }
        }
        this.plugin.shoppingStore.addOrIncrement({
          food: r.food,
          foodId: r.food?.id ?? r.stat.foodId,
          foodName: r.food?.name ?? r.stat.name,
          unit,
          grams: targetGrams,
        });
        this.renderShoppingTab();
      };

      // Инлайн-редактор упаковки и цены
      if (r.food && this.editingPurchaseFoodId === r.food.id) {
        const foodRef = r.food;
        const editor = rowWrap.createDiv("my-nt-cons-editor");

        const packInp = editor.createEl("input", {
          cls: "my-nt-field-input my-nt-cons-ed-inp",
          attr: {
            type: "number",
            inputmode: "numeric",
            min: "1",
            placeholder: `Упак., ${unit}`,
            value: this.purchasePackDraft,
          },
        });
        packInp.oninput = () => {
          this.purchasePackDraft = packInp.value;
        };

        const priceInp = editor.createEl("input", {
          cls: "my-nt-field-input my-nt-cons-ed-inp",
          attr: {
            type: "number",
            inputmode: "decimal",
            min: "0",
            step: "1",
            placeholder: "Цена, ₽",
            value: this.purchasePriceDraft,
          },
        });
        priceInp.oninput = () => {
          this.purchasePriceDraft = priceInp.value;
        };

        const doSaveMeta = () => {
          const pNum = Number(this.purchasePackDraft.trim().replace(",", "."));
          const rNum = Number(this.purchasePriceDraft.trim().replace(",", "."));
          this.plugin.foodStore.updateFoodPurchaseMeta(foodRef.id, {
            packGrams:
              this.purchasePackDraft.trim() && Number.isFinite(pNum) && pNum > 0
                ? pNum
                : undefined,
            priceRub:
              this.purchasePriceDraft.trim() && Number.isFinite(rNum) && rNum > 0
                ? rNum
                : undefined,
            priceSource: "manual",
          });
          this.editingPurchaseFoodId = null;
          this.renderShoppingTab();
        };

        const onKey = (e: KeyboardEvent) => {
          if (e.key === "Enter") {
            e.preventDefault();
            doSaveMeta();
          } else if (e.key === "Escape") {
            this.editingPurchaseFoodId = null;
            this.renderShoppingTab();
          }
        };
        packInp.onkeydown = onKey;
        priceInp.onkeydown = onKey;

        const okBtn = editor.createEl("button", {
          cls: "mod-cta my-nt-btn my-nt-cons-ed-ok",
          attr: { type: "button", title: "Сохранить" },
        });
        setIcon(okBtn, "check");
        okBtn.onclick = doSaveMeta;

        const cancelBtn = editor.createEl("button", {
          cls: "my-nt-meal-del",
          attr: { type: "button", title: "Отмена" },
        });
        setIcon(cancelBtn, "x");
        cancelBtn.onclick = () => {
          this.editingPurchaseFoodId = null;
          this.renderShoppingTab();
        };

        window.setTimeout(() => packInp.focus(), 10);
      }
    }
  }
}
