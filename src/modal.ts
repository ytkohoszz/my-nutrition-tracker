import { App, Modal, Notice, setIcon } from "obsidian";
import type MyNutritionTrackerPlugin from "./main";
import {
  DIARY_KEYS,
  DailyMacrosSummary,
  DailyWaterSummary,
  FLUID_PRESETS,
  FluidPreset,
  FoodItem,
  FoodQuality,
  HEALTH_GOAL_MODE_LABELS,
  LoggedFluidEntry,
  LoggedMealEntry,
  PlannedMealEntry,
  WATER_QUICK_AMOUNTS,
  inferFoodQuality,
} from "./types";
import {
  addPlannedMeal,
  appendFluidToDiary,
  appendMealToDiary,
  deleteFluidFromDiary,
  deleteMealFromDiary,
  evaluateDietCompletion,
  findDiaryFileForDate,
  formatDateRu,
  getDietThresholdPercent,
  loadPlannedMealsForDate,
  parseFluidsFromDiaryContent,
  parseMealsFromDiaryContent,
  removePlannedMeal,
  sumDailyMacros,
  sumDailyWater,
  sumPlannedMacros,
  syncMacrosToDiaryFrontmatter,
  todayLocalISO,
} from "./diary";

export interface OpenNutritionOptions {
  dateISO?: string;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function getFluidPresetById(id: string): FluidPreset {
  return (
    FLUID_PRESETS.find((p) => p.id === id) ?? {
      id: "water",
      label: "Вода",
      factor: 1,
    }
  );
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

  private selectedFluidId = "water";
  private customFluidMlStr = "";
  private isSubmittingFluid = false;
  private isDeletingFluid = false;
  private isMutatingPlan = false;

  private isCreateFoodOpen = false;
  private editingFoodId: string | null = null;
  private newFoodDraft: {
    name: string;
    kcalPer100: string;
    proteinPer100: string;
    fatPer100: string;
    carbsPer100: string;
    defaultGrams: string;
    isFavorite: boolean;
    quality: FoodQuality | null;
  } = {
    name: "",
    kcalPer100: "",
    proteinPer100: "",
    fatPer100: "",
    carbsPer100: "",
    defaultGrams: "100",
    isFavorite: true,
    quality: null,
  };

  private headerEl!: HTMLElement;
  private summaryEl!: HTMLElement;
  private adderEl!: HTMLElement;
  private logEl!: HTMLElement;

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
    this.modalEl.addClass("my-nt-modal-container");
    this.contentEl.addClass("my-nt-modal");
    this.contentEl.setAttribute("tabindex", "-1");

    this.headerEl = this.contentEl.createDiv("my-nt-header");
    this.summaryEl = this.contentEl.createDiv("my-nt-summary-card");
    this.adderEl = this.contentEl.createDiv("my-nt-adder-card");
    this.logEl = this.contentEl.createDiv("my-nt-log-card");

    const firstFood = this.plugin.foodStore.getSortedFoods()[0];
    if (firstFood) {
      this.selectFood(firstFood, false);
    }

    void this.refreshAll().then(() => {
      this.focusSafeContainer();
      window.setTimeout(() => this.focusSafeContainer(), 30);
    });
  }

  onClose(): void {
    this.closed = true;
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

  private calculatePortionMacros(
    food: FoodItem | undefined,
    grams: number
  ): DailyMacrosSummary {
    if (!food || grams <= 0) {
      return { kcal: 0, protein: 0, fat: 0, carbs: 0 };
    }
    const ratio = grams / 100;
    return {
      kcal: Math.round(food.kcalPer100 * ratio),
      protein: round1(food.proteinPer100 * ratio),
      fat: round1(food.fatPer100 * ratio),
      carbs: round1(food.carbsPer100 * ratio),
    };
  }

  private async refreshAll(): Promise<void> {
    if (this.closed) return;
    await this.plugin.syncFromHealthGoal();
    if (this.closed) return;

    const diaryFile = findDiaryFileForDate(
      this.app,
      this.plugin.settings,
      this.dateISO
    );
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

    const waterTotals = sumDailyWater(loggedFluids);
    if (loggedFluids.length === 0 && yamlFallbackWaterMl !== null) {
      waterTotals.waterMl = Math.round(yamlFallbackWaterMl);
      waterTotals.volumeMl = Math.round(yamlFallbackWaterMl);
    }

    const plannedEntries = await loadPlannedMealsForDate(
      this.app,
      this.dateISO
    );
    if (this.closed) return;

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

    if (diaryFile) {
      const openBtn = topRow.createEl("button", {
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
  }

private renderAdder(): void {
    this.adderEl.empty();

    const allFoods = this.plugin.foodStore.getSortedFoods();
    if (!this.selectedFoodId && allFoods[0]) {
      this.selectedFoodId = allFoods[0].id;
    }

    const searchRow = this.adderEl.createDiv("my-nt-search-row");
    const searchInput = searchRow.createEl("input", {
      cls: "my-nt-search-input",
      attr: {
        type: "search",
        placeholder: "Поиск продукта…",
        value: this.searchQuery,
      },
    });

    const newFoodBtn = searchRow.createEl("button", {
      cls: "my-nt-icon-btn my-nt-add-food-btn" + (this.isCreateFoodOpen ? " is-active" : ""),
      attr: {
        type: "button",
        title: this.isCreateFoodOpen ? "Закрыть форму" : "Добавить свой продукт",
      },
    });
    setIcon(newFoodBtn, this.isCreateFoodOpen ? "x" : "plus");
    newFoodBtn.onclick = () => {
      this.isCreateFoodOpen = !this.isCreateFoodOpen;
      this.editingFoodId = null;
      this.newFoodDraft = {
        name: this.searchQuery.trim(),
        kcalPer100: "",
        proteinPer100: "",
        fatPer100: "",
        carbsPer100: "",
        defaultGrams: "100",
        isFavorite: true,
        quality: null,
      };
      this.renderAdder();
    };

    if (this.isCreateFoodOpen) {
      this.renderCreateFoodDrawer();
    }

    const resultsHost = this.adderEl.createDiv("my-nt-search-results");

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
          this.isCreateFoodOpen = true;
          this.editingFoodId = null;
          this.newFoodDraft = {
            name: q,
            kcalPer100: "",
            proteinPer100: "",
            fatPer100: "",
            carbsPer100: "",
            defaultGrams: "100",
            isFavorite: true,
            quality: null,
          };
          this.renderAdder();
        };
        return;
      }

      const listEl = resultsHost.createDiv("my-nt-Suggest-list");
      for (const f of matches.slice(0, 6)) {
        const isSelected = f.id === this.selectedFoodId;
        const itemBtn = listEl.createEl("button", {
          cls: "my-nt-suggest-item" + (isSelected ? " is-active" : ""),
          attr: { type: "button" },
        });
        itemBtn.createSpan({
          cls: "my-nt-suggest-name",
          text: `${f.isFavorite ? "★ " : ""}${f.name}`,
        });
        itemBtn.createSpan({
          cls: "my-nt-suggest-meta",
          text: `${f.kcalPer100} ккал · Б:${f.proteinPer100} Ж:${f.fatPer100} У:${f.carbsPer100}`,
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

    const activeFood =
      this.plugin.foodStore.findById(this.selectedFoodId) ?? allFoods[0];

    if (!activeFood) {
      this.adderEl.createDiv({
        cls: "my-nt-empty",
        text: "В базе пока нет продуктов. Нажми «+» справа от поиска.",
      });
      this.renderFluidAdder();
      return;
    }

    // Единая компактная карточка выбранного продукта с одним полем ввода граммов
    const portionBox = this.adderEl.createDiv("my-nt-portion-box");

const selectedBar = portionBox.createDiv("my-nt-selected-bar");
    const selectedInfo = selectedBar.createDiv("my-nt-selected-info");
    selectedInfo.createSpan({
      cls: "my-nt-selected-name",
      text: activeFood.name,
    });
    selectedInfo.createSpan({
      cls: "my-nt-selected-per100",
      text: `${activeFood.kcalPer100} ккал / 100 г · Б ${activeFood.proteinPer100} · Ж ${activeFood.fatPer100} · У ${activeFood.carbsPer100}`,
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
      cls: "my-nt-icon-btn my-nt-fav-btn" + (activeFood.isFavorite ? " is-active" : ""),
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
      attr: { type: "button", title: "Изменить КБЖУ этого продукта" },
    });
    setIcon(editFoodBtn, "pencil");
    editFoodBtn.onclick = () => {
      this.editingFoodId = activeFood.id;
      this.isCreateFoodOpen = true;
      this.newFoodDraft = {
        name: activeFood.name,
        kcalPer100: String(activeFood.kcalPer100),
        proteinPer100: String(activeFood.proteinPer100),
        fatPer100: String(activeFood.fatPer100),
        carbsPer100: String(activeFood.carbsPer100),
        defaultGrams: String(activeFood.defaultGrams || 100),
        isFavorite: Boolean(activeFood.isFavorite),
        quality:
          activeFood.quality === "base" || activeFood.quality === "treat"
            ? activeFood.quality
            : inferFoodQuality(activeFood),
      };
      this.renderAdder();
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
      this.plugin.foodStore.deleteFood(activeFood.id);
      this.confirmDeleteFoodId = null;
      const nextFirst = this.plugin.foodStore.getSortedFoods()[0];
      this.selectedFoodId = nextFirst?.id ?? "";
      if (nextFirst) {
        this.gramsInputVal = nextFirst.defaultGrams || 100;
      }
      new Notice(`Продукт «${deletedName}» удалён из базы.`);
      this.renderAdder();
    };

const gramLine = portionBox.createDiv("my-nt-gram-line");
    const gramPill = gramLine.createEl("label", { cls: "my-nt-gram-pill" });

    const gInp = gramPill.createEl("input", {
      cls: "my-nt-step-input",
      attr: {
        type: "number",
        inputmode: "decimal",
        min: "1",
        placeholder: "100",
        value: String(this.gramsInputVal),
      },
    });
    gInp.onfocus = () => gInp.select();
    gramPill.createSpan({ cls: "my-nt-gram-unit", text: "г" });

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
      const effGrams = round1(Math.max(0, this.gramsInputVal || 0));
      const calc = this.calculatePortionMacros(activeFood, effGrams);
      previewEl.setText(
        `Б ${calc.protein} · Ж ${calc.fat} · У ${calc.carbs}`
      );
      submitBtn.setText(`Добавить · +${calc.kcal} ккал`);
    };

    gInp.oninput = () => {
      const n = Number(gInp.value.replace(",", "."));
      this.gramsInputVal = Number.isFinite(n) && n >= 0 ? n : 0;
      updatePortionPreview();
    };

    const doSubmitMeal = async () => {
      if (submitBtn.disabled) return;
      const effGrams = round1(Number(gInp.value.replace(",", ".")) || 0);
      if (!Number.isFinite(effGrams) || effGrams <= 0) {
        new Notice("Введи количество граммов больше 0.");
        gInp.focus();
        return;
      }
      const calc = this.calculatePortionMacros(activeFood, effGrams);

      submitBtn.disabled = true;
      planBtn.disabled = true;
      try {
        await appendMealToDiary(
          this.app,
          this.plugin.settings,
          this.dateISO,
          {
            name: activeFood.name,
            grams: effGrams,
            ...calc,
          },
          this.plugin.settings.syncWithHealthGoal ? this.plugin.healthGoal : null
        );
        this.plugin.foodStore.recordFoodUsage(activeFood.id, effGrams);
        new Notice(
          `Добавлено: ${activeFood.name} (${effGrams} г · ${calc.kcal} ккал)`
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
      const effGrams = round1(Number(gInp.value.replace(",", ".")) || 0);
      if (!Number.isFinite(effGrams) || effGrams <= 0) {
        new Notice("Введи количество граммов больше 0.");
        gInp.focus();
        return;
      }
      const calc = this.calculatePortionMacros(activeFood, effGrams);

      this.isMutatingPlan = true;
      submitBtn.disabled = true;
      planBtn.disabled = true;
      try {
        await addPlannedMeal(this.app, this.dateISO, {
          foodId: activeFood.id,
          name: activeFood.name,
          grams: effGrams,
          ...calc,
        });
        new Notice(
          `В плане: ${activeFood.name} (${effGrams} г · +${calc.kcal} ккал)`
        );
        await this.refreshAll();
      } catch (err: unknown) {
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
    this.renderFluidAdder();
  }

  private renderFluidAdder(): void {
    const box = this.adderEl.createDiv("my-nt-water-box");

    const head = box.createDiv("my-nt-water-head");
    const titleEl = head.createDiv("my-nt-water-title");
    const dropEl = titleEl.createSpan("my-nt-water-icon");
    setIcon(dropEl, "droplet");
    titleEl.createSpan({ text: "Жидкость" });
    const rateEl = head.createSpan("my-nt-water-rate");

    const updateRateHint = () => {
      const preset = getFluidPresetById(this.selectedFluidId);
      const customVal = Math.round(
        Number(this.customFluidMlStr.replace(",", "."))
      );
      if (Number.isFinite(customVal) && customVal > 0) {
        const eq = Math.round(customVal * preset.factor);
        rateEl.setText(
          eq === customVal ? `${eq} мл воды` : `${customVal} → ${eq} мл воды`
        );
      } else {
        rateEl.setText(
          `${preset.label} · ${Math.round(preset.factor * 100)}% воды`
        );
      }
    };

    const typesRow = box.createDiv("my-nt-fluid-types");
    const typeBtns: Array<{ id: string; btn: HTMLButtonElement }> = [];
    for (const preset of FLUID_PRESETS) {
      const btn = typesRow.createEl("button", {
        cls:
          "my-nt-fluid-type-btn" +
          (preset.id === this.selectedFluidId ? " is-active" : ""),
        text: preset.label,
        attr: {
          type: "button",
          title: `${preset.label} (${Math.round(preset.factor * 100)}% в пересчёте на воду)`,
        },
      });
      btn.onclick = () => {
        this.selectedFluidId = preset.id;
        for (const item of typeBtns) {
          item.btn.toggleClass("is-active", item.id === this.selectedFluidId);
        }
        updateRateHint();
      };
      typeBtns.push({ id: preset.id, btn });
    }

    const doLogFluid = async (volumeMl: number) => {
      if (this.isSubmittingFluid) return;
      const cleanVol = Math.round(volumeMl);
      if (!Number.isFinite(cleanVol) || cleanVol <= 0 || cleanVol > 5000) {
        new Notice("Введи объём от 1 до 5000 мл.");
        return;
      }
      const preset = getFluidPresetById(this.selectedFluidId);
      const waterMl = Math.max(1, Math.round(cleanVol * preset.factor));

      this.isSubmittingFluid = true;
      try {
        await appendFluidToDiary(this.app, this.plugin.settings, this.dateISO, {
          name: preset.label,
          volumeMl: cleanVol,
          waterMl,
        });
        this.customFluidMlStr = "";
        new Notice(
          waterMl === cleanVol
            ? `${preset.label}: +${waterMl} мл`
            : `${preset.label} ${cleanVol} мл → +${waterMl} мл воды`
        );
        await this.refreshAll();
      } catch (err: unknown) {
        new Notice(
          "Ошибка записи воды: " +
            (err instanceof Error ? err.message : String(err))
        );
      } finally {
        this.isSubmittingFluid = false;
      }
    };

    const amountsRow = box.createDiv("my-nt-fluid-amounts");
    for (const amt of WATER_QUICK_AMOUNTS) {
      const btn = amountsRow.createEl("button", {
        cls: "my-nt-fluid-amt-btn",
        text: `+${amt}`,
        attr: { type: "button", title: `Добавить ${amt} мл` },
      });
      btn.onclick = () => void doLogFluid(amt);
    }

    const customWrap = amountsRow.createDiv("my-nt-fluid-custom");
    const customInp = customWrap.createEl("input", {
      cls: "my-nt-fluid-input",
      attr: {
        type: "number",
        inputmode: "numeric",
        min: "10",
        max: "5000",
        step: "50",
        placeholder: "мл",
        value: this.customFluidMlStr,
      },
    });
    customInp.oninput = () => {
      this.customFluidMlStr = customInp.value;
      updateRateHint();
    };
    const submitCustom = () => {
      const val = Number(customInp.value.replace(",", "."));
      void doLogFluid(val);
    };
    customInp.onkeydown = (e: KeyboardEvent) => {
      if (e.key === "Enter") {
        e.preventDefault();
        submitCustom();
      }
    };

    const addCustomBtn = customWrap.createEl("button", {
      cls: "my-nt-fluid-add-btn",
      attr: { type: "button", title: "Добавить указанный объём" },
    });
    setIcon(addCustomBtn, "plus");
    addCustomBtn.onclick = submitCustom;

    updateRateHint();
  }

  private renderCreateFoodDrawer(): void {
    const drawer = this.adderEl.createDiv("my-nt-create-drawer");
    drawer.createDiv({
      cls: "my-nt-drawer-title",
      text: this.editingFoodId
        ? "Редактирование продукта в базе (КБЖУ на 100 г)"
        : "Новый продукт или блюдо в личную базу (КБЖУ на 100 г)",
    });

    const fieldsGrid = drawer.createDiv("my-nt-create-grid");

    const mkField = (
      caption: string,
      placeholder: string,
      val: string,
      isNumeric: boolean,
      onChange: (v: string) => void
    ) => {
      const lbl = fieldsGrid.createEl("label", { cls: "my-nt-labeled-field" });
      lbl.createSpan({ cls: "my-nt-field-caption", text: caption });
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
      return inp;
    };

    mkField(
      "Название продукта *",
      "Напр. Творожная запеканка",
      this.newFoodDraft.name,
      false,
      (v) => {
        this.newFoodDraft.name = v;
      }
    );
    mkField(
      "Ккал на 100 г *",
      "185",
      this.newFoodDraft.kcalPer100,
      true,
      (v) => {
        this.newFoodDraft.kcalPer100 = v;
      }
    );
    mkField(
      "Белки на 100 г",
      "14.5",
      this.newFoodDraft.proteinPer100,
      true,
      (v) => {
        this.newFoodDraft.proteinPer100 = v;
      }
    );
    mkField("Жиры на 100 г", "7.5", this.newFoodDraft.fatPer100, true, (v) => {
      this.newFoodDraft.fatPer100 = v;
    });
    mkField(
      "Углеводы на 100 г",
      "15",
      this.newFoodDraft.carbsPer100,
      true,
      (v) => {
        this.newFoodDraft.carbsPer100 = v;
      }
    );
    mkField(
      "Стандартная порция (г)",
      "Напр. 150",
      this.newFoodDraft.defaultGrams,
      true,
      (v) => {
        this.newFoodDraft.defaultGrams = v;
      }
    );

    const qualityRow = drawer.createDiv("my-nt-quality-row");
    qualityRow.createSpan({
      cls: "my-nt-field-caption",
      text: "Категория:",
    });
    const qSeg = qualityRow.createDiv("my-nt-quality-seg");
    const qOpts: Array<{ val: FoodQuality; label: string }> = [
      { val: "base", label: "База" },
      { val: "treat", label: "Снек / вредное" },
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
    if (currentDraftQ === null) {
      qualityRow.createSpan({
        cls: "my-nt-quality-auto",
        text: "авто при сохранении",
      });
    }

    const actions = drawer.createDiv("my-nt-drawer-actions");
    if (this.editingFoodId) {
      const delFromDrawerBtn = actions.createEl("button", {
        cls: "my-nt-btn is-danger",
        text: "✕ Удалить продукт из базы",
        attr: { type: "button" },
      });
      delFromDrawerBtn.onclick = () => {
        if (!this.editingFoodId) return;
        const target = this.plugin.foodStore.findById(this.editingFoodId);
        this.plugin.foodStore.deleteFood(this.editingFoodId);
        this.isCreateFoodOpen = false;
        this.editingFoodId = null;
        const nextFirst = this.plugin.foodStore.getSortedFoods()[0];
        this.selectedFoodId = nextFirst?.id ?? "";
        new Notice(`Продукт «${target?.name ?? ""}» удалён из базы.`);
        this.renderAdder();
      };
    }

    const saveFoodBtn = actions.createEl("button", {
      cls: "mod-cta my-nt-btn",
      text: "✓ Сохранить в базу продуктов",
      attr: { type: "button" },
    });
    saveFoodBtn.onclick = () => {
      const name = this.newFoodDraft.name.trim();
      const kcal = Number(this.newFoodDraft.kcalPer100.replace(",", "."));
      if (!name || !Number.isFinite(kcal) || kcal < 0) {
        new Notice("Укажи название продукта и калорийность на 100 г.");
        return;
      }
      const p = Number(this.newFoodDraft.proteinPer100.replace(",", ".")) || 0;
      const f = Number(this.newFoodDraft.fatPer100.replace(",", ".")) || 0;
      const c = Number(this.newFoodDraft.carbsPer100.replace(",", ".")) || 0;
      const defG =
        Number(this.newFoodDraft.defaultGrams.replace(",", ".")) || 100;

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
      });

      this.isCreateFoodOpen = false;
      this.editingFoodId = null;
      this.searchQuery = "";
      this.selectFood(saved, true);
      new Notice(`Продукт «${saved.name}» сохранён в базу.`);
    };
  }

  private renderLoggedMeals(
    entries: LoggedMealEntry[],
    plannedEntries: PlannedMealEntry[],
    fluidEntries: LoggedFluidEntry[],
    _diaryFile: ReturnType<typeof findDiaryFileForDate>
  ): void {
    this.logEl.empty();

    const head = this.logEl.createDiv("my-nt-section-head");
    head.createSpan({
      cls: "my-nt-section-title",
      text: entries.length > 0 ? `Съедено · ${entries.length}` : "Съедено",
    });

    if (plannedEntries.length > 0) {
      const planTotals = sumPlannedMacros(plannedEntries);
      head.createSpan({
        cls: "my-nt-plan-head-meta",
        text: `План · ${plannedEntries.length} · +${planTotals.kcal} ккал`,
      });

      const planList = this.logEl.createDiv("my-nt-plan-list");
      plannedEntries.forEach((p) => {
        const row = planList.createDiv("my-nt-plan-row");

        row.createSpan({
          cls: "my-nt-plan-tag",
          text: "План",
        });

        const main = row.createDiv("my-nt-meal-main");
        main.createDiv({ cls: "my-nt-meal-name", text: p.name });
        main.createDiv({
          cls: "my-nt-meal-sub",
          text: `${p.grams} г · Б ${p.protein} · Ж ${p.fat} · У ${p.carbs}`,
        });

        const right = row.createDiv("my-nt-meal-right");
        right.createSpan({
          cls: "my-nt-plan-kcal",
          text: `+${p.kcal} ккал`,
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
            await appendMealToDiary(
              this.app,
              this.plugin.settings,
              this.dateISO,
              {
                name: p.name,
                grams: p.grams,
                kcal: p.kcal,
                protein: p.protein,
                fat: p.fat,
                carbs: p.carbs,
              },
              this.plugin.settings.syncWithHealthGoal
                ? this.plugin.healthGoal
                : null
            );
            if (p.foodId) {
              this.plugin.foodStore.recordFoodUsage(p.foodId, p.grams);
            }
            await removePlannedMeal(this.app, this.dateISO, p.id);
            new Notice(`Съедено: ${p.name} (${p.grams} г · ${p.kcal} ккал)`);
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
          attr: { type: "button", title: "Убрать из плана" },
        });
        setIcon(delBtn, "x");
        delBtn.onclick = async () => {
          if (this.isMutatingPlan) return;
          this.isMutatingPlan = true;
          delBtn.disabled = true;
          try {
            await removePlannedMeal(this.app, this.dateISO, p.id);
            await this.refreshAll();
          } finally {
            this.isMutatingPlan = false;
          }
        };
      });
    }

    const listEl = this.logEl.createDiv("my-nt-meals-list");
    entries.forEach((e) => {
      const row = listEl.createDiv("my-nt-meal-row");

      row.createSpan({
        cls: "my-nt-meal-time",
        text: e.timeStr || "—",
      });

      const main = row.createDiv("my-nt-meal-main");
      main.createDiv({ cls: "my-nt-meal-name", text: e.name });
      main.createDiv({
        cls: "my-nt-meal-sub",
        text: `${e.grams} г · Б ${e.protein} · Ж ${e.fat} · У ${e.carbs}`,
      });

      const right = row.createDiv("my-nt-meal-right");
      right.createSpan({
        cls: "my-nt-meal-kcal",
        text: `${e.kcal} ккал`,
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
              : null
          );
          await this.refreshAll();
        } finally {
          this.isDeletingMeal = false;
        }
      };
    });

    if (fluidEntries.length === 0) return;

    const waterTotals = sumDailyWater(fluidEntries);
    const waterLog = this.logEl.createDiv("my-nt-water-log");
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
            f.lineIndex
          );
          await this.refreshAll();
        } finally {
          this.isDeletingFluid = false;
        }
      };
    });
  }
}
