import {
  DailyMicroSummary,
  FoodItem,
  NutritionPluginSettings,
  calculatePortionNutrition,
  inferFoodQuality,
} from "./types";

export type RiskLevel = "ok" | "warn" | "critical";

export interface EdemaMetricStatus {
  current: number;
  target: number;
  pct: number;
  level: RiskLevel;
}

export interface EdemaSignalItem {
  kind: "avoid" | "action";
  icon: "ban" | "moon" | "plus" | "droplet" | "info";
  title: string;
  detail?: string;
  badge?: string;
}

export interface DailyEdemaReport {
  level: RiskLevel;
  headline: string;
  signals: EdemaSignalItem[];
  hasMicroData: boolean;
  isEvening: boolean;
  sodium: EdemaMetricStatus;
  potassium: EdemaMetricStatus;
  sugar: EdemaMetricStatus;
  kToNaRatio: number | null;
}

export interface PortionRiskAssessment {
  level: RiskLevel;
  title: string;
  reasons: string[];
  projectedSodiumMg: number;
  projectedPotassiumMg: number;
  projectedSugarG: number;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function maxLevel(a: RiskLevel, b: RiskLevel): RiskLevel {
  const rank: Record<RiskLevel, number> = { ok: 0, warn: 1, critical: 2 };
  return rank[a] >= rank[b] ? a : b;
}

export function analyzeDailyEdemaRisk(params: {
  micros: DailyMicroSummary;
  waterMl: number;
  waterGoalMl: number | null;
  settings: NutritionPluginSettings;
  nowHour: number;
  isToday: boolean;
  totalEntriesCount: number;
}): DailyEdemaReport {
  const {
    micros,
    waterMl,
    waterGoalMl,
    settings,
    nowHour,
    isToday,
    totalEntriesCount,
  } = params;

  const naLimit = Math.max(500, settings.dailySodiumLimitMg || 2300);
  const kGoal = Math.max(1000, settings.dailyPotassiumGoalMg || 3500);
  const sugarLimit = Math.max(5, settings.dailySugarLimitG || 35);
  const eveningHour = settings.eveningCutoffHour ?? 19;
  const isEvening = isToday && nowHour >= eveningHour;

  const hasMicroData = micros.trackedEntriesCount > 0;

  const naPct = Math.round((micros.sodiumMg / naLimit) * 100);
  const kPct = Math.round((micros.potassiumMg / kGoal) * 100);
  const sugarPct = Math.round((micros.sugarG / sugarLimit) * 100);

  const naLevel: RiskLevel =
    naPct >= 100 ? "critical" : naPct >= 80 ? "warn" : "ok";
  const sugarLevel: RiskLevel =
    sugarPct >= 100 ? "critical" : sugarPct >= 80 ? "warn" : "ok";

  const kToNaRatio =
    micros.sodiumMg >= 300
      ? round1(micros.potassiumMg / micros.sodiumMg)
      : null;

  let kLevel: RiskLevel = "ok";
  if (hasMicroData && kToNaRatio !== null) {
    if (kToNaRatio < 0.9 && micros.sodiumMg >= naLimit * 0.65) {
      kLevel = "critical";
    } else if (kToNaRatio < 1.3 && micros.sodiumMg >= naLimit * 0.5) {
      kLevel = "warn";
    }
  }

  let overall: RiskLevel = maxLevel(maxLevel(naLevel, sugarLevel), kLevel);
  const avoidSignals: EdemaSignalItem[] = [];
  const actionSignals: EdemaSignalItem[] = [];

  // 1. Натрий
  const naLeft = Math.max(0, naLimit - micros.sodiumMg);
  const naOver = Math.max(0, micros.sodiumMg - naLimit);
  if (naLevel === "critical") {
    avoidSignals.push({
      kind: "avoid",
      icon: "ban",
      title: "Без соли и соусов",
      detail: "сыры, полуфабрикаты",
      badge: naOver > 0 ? `+${naOver} мг` : "лимит",
    });
  } else if (naLevel === "warn") {
    avoidSignals.push({
      kind: "avoid",
      icon: "ban",
      title: "Осторожнее с солью",
      detail: "соусы, сыры",
      badge: `ост. ${naLeft} мг`,
    });
  }

  // 2. Добавленный сахар (природный из фруктов/сухофруктов не входит в лимит)
  const sugarLeft = round1(Math.max(0, sugarLimit - micros.sugarG));
  const sugarOver = round1(Math.max(0, micros.sugarG - sugarLimit));
  if (sugarLevel === "critical") {
    avoidSignals.push({
      kind: "avoid",
      icon: "ban",
      title: "Без добавленного сахара",
      detail: "сладости, выпечка, напитки",
      badge: sugarOver > 0 ? `+${sugarOver} г` : "лимит",
    });
  } else if (sugarLevel === "warn") {
    avoidSignals.push({
      kind: "avoid",
      icon: "ban",
      title: "Сладкое у лимита",
      detail: "десерты, сладкие напитки",
      badge: `ост. ${sugarLeft} г`,
    });
  }

  // 3. Вечернее окно
  if (isEvening && avoidSignals.length < 3) {
    avoidSignals.push({
      kind: "avoid",
      icon: "moon",
      title: "Вечернее окно",
      detail: "без солёного и сладкого",
      badge: `после ${eveningHour}:00`,
    });
  }

  // 4. Компенсация калием
  if (hasMicroData && kToNaRatio !== null && kToNaRatio < 1.5) {
    const kLeft = Math.max(0, kGoal - micros.potassiumMg);
    actionSignals.push({
      kind: "action",
      icon: "plus",
      title: "Добавить калий",
      detail: "овощи, зелень, банан, творог",
      badge: kLeft > 0 ? `+${kLeft} мг` : `K/Na ${kToNaRatio}`,
    });
  }

  // 5. Темп потребления воды (для текущего дня)
  if (isToday && waterGoalMl && waterGoalMl > 0) {
    const waterPct = Math.round((waterMl / waterGoalMl) * 100);
    const waterLeft = Math.max(0, waterGoalMl - waterMl);

    if (nowHour >= 14 && nowHour < eveningHour && waterPct < 45) {
      overall = maxLevel(overall, "warn");
      actionSignals.push({
        kind: "action",
        icon: "droplet",
        title: "Добрать воду",
        detail: `равномерно до ${eveningHour}:00`,
        badge: `−${waterLeft} мл`,
      });
    } else if (isEvening && waterPct < 70) {
      overall = maxLevel(overall, "warn");
      actionSignals.push({
        kind: "action",
        icon: "droplet",
        title: "Вода малыми глотками",
        detail: "не залпом перед сном",
        badge: `−${waterLeft} мл`,
      });
    } else if (naLevel !== "ok" && waterLeft >= 400 && nowHour < 21) {
      actionSignals.push({
        kind: "action",
        icon: "droplet",
        title: "Вывести лишний натрий",
        detail: "чистая вода днём",
        badge: `+${Math.min(waterLeft, 600)} мл`,
      });
    }
  }

  // 6. Если за день есть записи, но у продуктов ещё не заполнены микронутриенты
  if (!hasMicroData && totalEntriesCount > 0 && actionSignals.length === 0) {
    actionSignals.push({
      kind: "action",
      icon: "info",
      title: "Нет данных Na / K",
      detail: "заполни в карточке продукта",
    });
  }

  const signals = [...avoidSignals, ...actionSignals];

  let headline: string;
  if (overall === "critical") {
    headline = "Высокий риск утренней отёчности";
  } else if (overall === "warn") {
    headline = isEvening
      ? "Вечерний режим — минимум соли и сахара"
      : "Баланс близок к границе";
  } else if (!hasMicroData && totalEntriesCount === 0) {
    headline = "День чистый — баланс под контролем";
  } else {
    headline = "Водный баланс в норме";
  }

  return {
    level: overall,
    headline,
    signals,
    hasMicroData,
    isEvening,
    sodium: {
      current: micros.sodiumMg,
      target: naLimit,
      pct: naPct,
      level: naLevel,
    },
    potassium: {
      current: micros.potassiumMg,
      target: kGoal,
      pct: kPct,
      level: kLevel,
    },
    sugar: {
      current: micros.sugarG,
      target: sugarLimit,
      pct: sugarPct,
      level: sugarLevel,
    },
    kToNaRatio,
  };
}

export function evaluatePortionRisk(params: {
  food: FoodItem;
  amount: number;
  currentMicros: DailyMicroSummary;
  settings: NutritionPluginSettings;
  nowHour: number;
  isToday: boolean;
}): PortionRiskAssessment {
  const { food, amount, currentMicros, settings, nowHour, isToday } = params;
  const portion = calculatePortionNutrition(food, amount);

  const naLimit = Math.max(500, settings.dailySodiumLimitMg || 2300);
  const sugarLimit = Math.max(5, settings.dailySugarLimitG || 35);
  const eveningHour = settings.eveningCutoffHour ?? 19;
  const isEvening = isToday && nowHour >= eveningHour;

  const pNa = portion.sodiumMg ?? 0;
  const pK = portion.potassiumMg ?? 0;
  const pSugar = portion.sugarG ?? 0;

  const nextNa = currentMicros.sodiumMg + pNa;
  const nextK = currentMicros.potassiumMg + pK;
  const nextSugar = round1(currentMicros.sugarG + pSugar);

  let level: RiskLevel = "ok";
  const reasons: string[] = [];

  // Проверка натрия
  if (pNa > 0) {
    if (nextNa > naLimit && pNa >= 150) {
      level = maxLevel(level, "critical");
      reasons.push(
        `Натрий превысит лимит: ${nextNa} / ${naLimit} мг (+${pNa} мг)`
      );
    } else if (pNa >= naLimit * 0.45) {
      level = maxLevel(level, "critical");
      reasons.push(`Очень много соли в порции: +${pNa} мг натрия`);
    } else if (isEvening && (pNa >= 450 || (nextNa > naLimit * 0.85 && pNa >= 200))) {
      level = maxLevel(level, "critical");
      reasons.push(
        `После ${eveningHour}:00 порция даст +${pNa} мг натрия (итого ${nextNa} мг)`
      );
    } else if (nextNa >= naLimit * 0.85 && pNa >= 180) {
      level = maxLevel(level, "warn");
      reasons.push(
        `Натрий подойдёт к лимиту: ${nextNa} / ${naLimit} мг (+${pNa} мг)`
      );
    }
  }

  // Проверка добавленного (свободного) сахара — природный сахар сюда не попадает
  if (pSugar > 0) {
    if (nextSugar > sugarLimit && pSugar >= 6) {
      level = maxLevel(level, "critical");
      reasons.push(
        `Добавленный сахар превысит лимит: ${nextSugar} / ${sugarLimit} г (+${pSugar} г)`
      );
    } else if (pSugar >= 20) {
      level = maxLevel(level, "critical");
      reasons.push(
        `Резкий скачок инсулина: +${pSugar} г добавленного сахара за раз задержит воду`
      );
    } else if (
      isEvening &&
      (pSugar >= 12 || (nextSugar > sugarLimit * 0.85 && pSugar >= 8))
    ) {
      level = maxLevel(level, "critical");
      reasons.push(
        `После ${eveningHour}:00 +${pSugar} г добавленного сахара усилит задержку жидкости`
      );
    } else if (nextSugar >= sugarLimit * 0.85 && pSugar >= 6) {
      level = maxLevel(level, "warn");
      reasons.push(
        `Добавленный сахар почти у лимита: ${nextSugar} / ${sugarLimit} г (+${pSugar} г)`
      );
    }
  }

  // Проверка перекоса K/Na (солёная порция без калия при уже высоком натрии)
  if (
    pNa >= 400 &&
    pK < pNa * 0.4 &&
    nextNa >= naLimit * 0.75 &&
    nextK / Math.max(1, nextNa) < 1.0
  ) {
    level = maxLevel(level, "critical");
    const ratio = round1(nextK / Math.max(1, nextNa));
    reasons.push(`Сильный перекос в соль без калия (K/Na станет ${ratio})`);
  }

  // Мягкий fallback для снеков без заполненных электролитов в вечернее окно
  const hasAnyMicroOnFood =
    food.sodiumMgPer100 !== undefined ||
    food.potassiumMgPer100 !== undefined ||
    food.sugarPer100 !== undefined;
  const quality =
    food.quality === "base" || food.quality === "treat"
      ? food.quality
      : inferFoodQuality(food);

  if (!hasAnyMicroOnFood && quality === "treat" && isEvening) {
    level = maxLevel(level, "warn");
    reasons.push(
      `Снек после ${eveningHour}:00 (соль и сахар не указаны) — риск утренней отёчности`
    );
  }

  const title =
    level === "critical"
      ? "Сегодня лучше не употреблять"
      : level === "warn"
        ? "Осторожно: близко к лимиту"
        : "";

  return {
    level,
    title,
    reasons,
    projectedSodiumMg: nextNa,
    projectedPotassiumMg: nextK,
    projectedSugarG: nextSugar,
  };
}