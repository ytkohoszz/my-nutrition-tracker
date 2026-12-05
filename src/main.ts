import { App, Plugin, PluginSettingTab, Setting } from "obsidian";
import {
  DEFAULT_SETTINGS,
  HealthGoalSnapshot,
  NutritionPluginSettings,
} from "./types";
import { loadHealthGoalSnapshot } from "./diary";
import { FoodCatalogStore } from "./food-store";
import { PantryStore } from "./pantry-store";
import { ShoppingListStore } from "./shopping-store";
import { NutritionTrackerModal, OpenNutritionOptions } from "./modal";

function migrateSettings(raw: unknown): NutritionPluginSettings {
  const s =
    raw && typeof raw === "object"
      ? (raw as Partial<NutritionPluginSettings>)
      : {};

  let goal: number | null = DEFAULT_SETTINGS.dailyCalorieGoal;
  if (s.dailyCalorieGoal === null || s.dailyCalorieGoal === 0) {
    goal = null;
  } else if (
    typeof s.dailyCalorieGoal === "number" &&
    Number.isFinite(s.dailyCalorieGoal) &&
    s.dailyCalorieGoal > 0
  ) {
    goal = Math.round(s.dailyCalorieGoal);
  }

  let waterGoal: number | null = DEFAULT_SETTINGS.dailyWaterGoalMl;
  if (s.dailyWaterGoalMl === null || s.dailyWaterGoalMl === 0) {
    waterGoal = null;
  } else if (
    typeof s.dailyWaterGoalMl === "number" &&
    Number.isFinite(s.dailyWaterGoalMl) &&
    s.dailyWaterGoalMl > 0
  ) {
    waterGoal = Math.round(s.dailyWaterGoalMl);
  }

  let thresholdPercent = DEFAULT_SETTINGS.dietThresholdPercent;
  if (
    typeof s.dietThresholdPercent === "number" &&
    Number.isFinite(s.dietThresholdPercent)
  ) {
    thresholdPercent = Math.min(
      100,
      Math.max(50, Math.round(s.dietThresholdPercent))
    );
  }

  const clampInt = (
    val: unknown,
    min: number,
    max: number,
    fallback: number
  ): number => {
    if (typeof val === "number" && Number.isFinite(val)) {
      return Math.min(max, Math.max(min, Math.round(val)));
    }
    return fallback;
  };

  return {
    diaryFolder:
      typeof s.diaryFolder === "string" && s.diaryFolder.trim()
        ? s.diaryFolder.trim()
        : DEFAULT_SETTINGS.diaryFolder,
    foodDbPath:
      typeof s.foodDbPath === "string" && s.foodDbPath.trim()
        ? s.foodDbPath.trim()
        : DEFAULT_SETTINGS.foodDbPath,
    dailyCalorieGoal: goal,
    dailyWaterGoalMl: waterGoal,
    dietThresholdPercent: thresholdPercent,
    syncWithHealthGoal:
      typeof s.syncWithHealthGoal === "boolean"
        ? s.syncWithHealthGoal
        : DEFAULT_SETTINGS.syncWithHealthGoal,
    dailySodiumLimitMg: clampInt(
      s.dailySodiumLimitMg,
      500,
      10000,
      DEFAULT_SETTINGS.dailySodiumLimitMg
    ),
    dailyPotassiumGoalMg: clampInt(
      s.dailyPotassiumGoalMg,
      1000,
      10000,
      DEFAULT_SETTINGS.dailyPotassiumGoalMg
    ),
    dailySugarLimitG: clampInt(
      s.dailySugarLimitG,
      5,
      300,
      DEFAULT_SETTINGS.dailySugarLimitG
    ),
    eveningCutoffHour: clampInt(
      s.eveningCutoffHour,
      12,
      23,
      DEFAULT_SETTINGS.eveningCutoffHour
    ),
  };
}

class NutritionTrackerSettingTab extends PluginSettingTab {
  plugin: MyNutritionTrackerPlugin;
  private dbPathTimer: number | null = null;

  constructor(app: App, plugin: MyNutritionTrackerPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  hide(): void {
    if (this.dbPathTimer !== null) {
      window.clearTimeout(this.dbPathTimer);
      this.dbPathTimer = null;
      void this.plugin.foodStore.setDbPath(this.plugin.settings.foodDbPath);
    }
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl("h3", { text: "Питание и БЖУ" });

    new Setting(containerEl)
      .setName("Синхронизация цели с дашбордом «Здоровье»")
      .setDesc(
        "Автоматически подтягивать калории, режим (Сушка/Поддержание/Набор) и ориентиры БЖУ из _system/health-goal.json"
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.syncWithHealthGoal)
          .onChange((val) => {
            this.plugin.settings.syncWithHealthGoal = val;
            this.plugin.requestSaveSettings();
            if (val) {
              void this.plugin.syncFromHealthGoal().then(() => this.display());
            }
          })
      );

    new Setting(containerEl)
      .setName("Дневная цель калорий (необязательно)")
      .setDesc(
        "Оставь поле пустым, чтобы отключить цель и считать только факт. При ручном изменении автосинхронизация с режимом отключается"
      )
      .addText((text) =>
        text
          .setPlaceholder("Без цели (или напр. 2600)")
          .setValue(
            this.plugin.settings.dailyCalorieGoal !== null
              ? String(this.plugin.settings.dailyCalorieGoal)
              : ""
          )
          .onChange((val) => {
            const clean = val.trim();
            if (!clean) {
              this.plugin.settings.dailyCalorieGoal = null;
              this.plugin.settings.syncWithHealthGoal = false;
              this.plugin.requestSaveSettings();
              return;
            }
            const n = Math.round(Number(clean));
            if (Number.isFinite(n) && n > 0 && n <= 15000) {
              this.plugin.settings.dailyCalorieGoal = n;
              this.plugin.settings.syncWithHealthGoal = false;
              this.plugin.requestSaveSettings();
            }
          })
      );

    new Setting(containerEl)
      .setName("Дневная цель воды (мл, необязательно)")
      .setDesc(
        "Ориентир в пересчёте на чистую воду. При включённой синхронизации с «Здоровьем» (35 мл/кг) введённое вручную значение будет перезаписано"
      )
      .addText((text) =>
        text
          .setPlaceholder("Напр. 2600")
          .setValue(
            this.plugin.settings.dailyWaterGoalMl !== null
              ? String(this.plugin.settings.dailyWaterGoalMl)
              : ""
          )
          .onChange((val) => {
            const clean = val.trim();
            if (!clean) {
              this.plugin.settings.dailyWaterGoalMl = null;
              this.plugin.requestSaveSettings();
              return;
            }
            const n = Math.round(Number(clean));
            if (Number.isFinite(n) && n > 0 && n <= 15000) {
              this.plugin.settings.dailyWaterGoalMl = n;
              this.plugin.requestSaveSettings();
            }
          })
      );

    new Setting(containerEl)
      .setName("Мягкий порог зачёта «диета» (%)")
      .setDesc(
        "Процент от дневной цели (50–100%, по умолчанию 95%), при котором автоматически ставится «диета: true»"
      )
      .addText((text) =>
        text
          .setPlaceholder("95")
          .setValue(String(this.plugin.settings.dietThresholdPercent))
          .onChange((val) => {
            const n = Math.round(Number(val.trim()));
            if (Number.isFinite(n) && n >= 50 && n <= 100) {
              this.plugin.settings.dietThresholdPercent = n;
              this.plugin.requestSaveSettings();
            }
          })
      );

    new Setting(containerEl)
      .setName("Папка ежедневника")
      .setDesc("По умолчанию: Ежедневник (заметки «ГГГГ-ММ-ДД.md»)")
      .addText((text) =>
        text.setValue(this.plugin.settings.diaryFolder).onChange((val) => {
          this.plugin.settings.diaryFolder =
            val.trim() || DEFAULT_SETTINGS.diaryFolder;
          this.plugin.requestSaveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Файл базы продуктов в хранилище")
      .setDesc(
        "Читаемый JSON-файл в хранилище (по умолчанию: Знания/База продуктов.json)"
      )
      .addText((text) =>
        text.setValue(this.plugin.settings.foodDbPath).onChange((val) => {
          const next = val.trim() || DEFAULT_SETTINGS.foodDbPath;
          this.plugin.settings.foodDbPath = next;
          this.plugin.requestSaveSettings();
          if (this.dbPathTimer !== null) window.clearTimeout(this.dbPathTimer);
          this.dbPathTimer = window.setTimeout(() => {
            this.dbPathTimer = null;
            void this.plugin.foodStore.setDbPath(next);
          }, 800);
        })
      );

    containerEl.createEl("h4", { text: "Контроль водного баланса и отёчности" });

    new Setting(containerEl)
      .setName("Дневной лимит натрия (мг)")
      .setDesc("По умолчанию 2300 мг (≈ 5.8 г соли)")
      .addText((text) =>
        text
          .setPlaceholder("2300")
          .setValue(String(this.plugin.settings.dailySodiumLimitMg))
          .onChange((val) => {
            const n = Math.round(Number(val.trim()));
            if (Number.isFinite(n) && n >= 500 && n <= 10000) {
              this.plugin.settings.dailySodiumLimitMg = n;
              this.plugin.requestSaveSettings();
            }
          })
      );

    new Setting(containerEl)
      .setName("Дневная цель калия (мг)")
      .setDesc("По умолчанию 3500 мг — противовес натрию для вывода жидкости")
      .addText((text) =>
        text
          .setPlaceholder("3500")
          .setValue(String(this.plugin.settings.dailyPotassiumGoalMg))
          .onChange((val) => {
            const n = Math.round(Number(val.trim()));
            if (Number.isFinite(n) && n >= 1000 && n <= 10000) {
              this.plugin.settings.dailyPotassiumGoalMg = n;
              this.plugin.requestSaveSettings();
            }
          })
      );

    new Setting(containerEl)
      .setName("Дневной лимит добавленного сахара (г)")
      .setDesc(
        "По рекомендациям ВОЗ (по умолчанию 35 г). Природный сахар из фруктов, сухофруктов и молочных продуктов в лимит не входит"
      )
      .addText((text) =>
        text
          .setPlaceholder("35")
          .setValue(String(this.plugin.settings.dailySugarLimitG))
          .onChange((val) => {
            const n = Math.round(Number(val.trim()));
            if (Number.isFinite(n) && n >= 5 && n <= 300) {
              this.plugin.settings.dailySugarLimitG = n;
              this.plugin.requestSaveSettings();
            }
          })
      );

    new Setting(containerEl)
      .setName("Начало вечернего окна (час)")
      .setDesc("После этого часа (по умолчанию 19:00) усиливаются предупреждения по соли и сахару")
      .addText((text) =>
        text
          .setPlaceholder("19")
          .setValue(String(this.plugin.settings.eveningCutoffHour))
          .onChange((val) => {
            const n = Math.round(Number(val.trim()));
            if (Number.isFinite(n) && n >= 12 && n <= 23) {
              this.plugin.settings.eveningCutoffHour = n;
              this.plugin.requestSaveSettings();
            }
          })
      );
  }
}

export default class MyNutritionTrackerPlugin extends Plugin {
  settings!: NutritionPluginSettings;
  foodStore!: FoodCatalogStore;
  pantryStore!: PantryStore;
  shoppingStore!: ShoppingListStore;
  healthGoal: HealthGoalSnapshot | null = null;
  private saveTimer: number | null = null;

  async onload() {
    this.settings = migrateSettings(await this.loadData());
    this.foodStore = new FoodCatalogStore(this.app, this.settings.foodDbPath);
    this.pantryStore = new PantryStore(this.app);
    this.shoppingStore = new ShoppingListStore(this.app);

    this.app.workspace.onLayoutReady(() => {
      void this.foodStore.load();
      void this.pantryStore.load();
      void this.shoppingStore.load();
      void this.syncFromHealthGoal();
    });

    this.addSettingTab(new NutritionTrackerSettingTab(this.app, this));

    this.addRibbonIcon("utensils", "Открыть дневник питания и БЖУ", () => {
      this.openNutrition();
    });

    this.registerObsidianProtocolHandler("my-nutrition", (params) => {
      this.openNutrition({
        dateISO: params.date || undefined,
        tab: params.tab === "shopping" ? "shopping" : undefined,
      });
    });

    this.addCommand({
      id: "open-nutrition-tracker",
      name: "Открыть дневник питания и БЖУ",
      callback: () => this.openNutrition(),
    });

    this.addCommand({
      id: "open-nutrition-shopping",
      name: "Открыть закупки и расход продуктов",
      callback: () => this.openNutrition({ tab: "shopping" }),
    });
  }

  async syncFromHealthGoal(): Promise<HealthGoalSnapshot | null> {
    const snap = await loadHealthGoalSnapshot(this.app);
    this.healthGoal = snap;
    if (this.settings.syncWithHealthGoal && snap) {
      let dirty = false;
      if (
        snap.targetCalories &&
        snap.targetCalories > 0 &&
        this.settings.dailyCalorieGoal !== snap.targetCalories
      ) {
        this.settings.dailyCalorieGoal = snap.targetCalories;
        dirty = true;
      }
      if (
        snap.targetWaterMl &&
        snap.targetWaterMl > 0 &&
        this.settings.dailyWaterGoalMl !== snap.targetWaterMl
      ) {
        this.settings.dailyWaterGoalMl = snap.targetWaterMl;
        dirty = true;
      }
      if (dirty) this.requestSaveSettings();
    }
    return snap;
  }

  openNutrition(options: OpenNutritionOptions = {}) {
    void Promise.all([
      this.foodStore.load(),
      this.pantryStore.load(),
      this.shoppingStore.load(),
      this.syncFromHealthGoal(),
    ]).then(() => {
      new NutritionTrackerModal(this.app, this, options).open();
    });
  }

  requestSaveSettings() {
    if (this.saveTimer !== null) window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => {
      this.saveTimer = null;
      void this.saveData(this.settings);
    }, 250);
  }

  onunload() {
    if (this.saveTimer !== null) {
      window.clearTimeout(this.saveTimer);
      this.saveTimer = null;
      void this.saveData(this.settings);
    }
    this.foodStore?.flush();
    this.pantryStore?.flush();
    this.shoppingStore?.flush();
  }
}
