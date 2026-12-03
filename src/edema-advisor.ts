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

export interface DailyEdemaReport {
  level: RiskLevel;
  headline: string;
  avoidList: string[];
  tips: string[];
  hasMicroData: boolean;
  isEvening: boolean;
  sodium: EdemaMetricStatus;
  potassium: EdemaMetricStatus;
  sugar: EdemaMetricStatus;
  naturalSugarG: number;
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
  const avoidList: string[] = [];
  const tips: string[] = [];

  // 1. Натрий
  const naLeft = Math.max(0, naLimit - micros.sodiumMg);
  if (naLevel === "critical") {
    avoidList.push(
      `Солёное, соусы, сыры и полуфабрикаты — натрий уже ${micros.sodiumMg} / ${naLimit} мг`
    );
  } else if (naLevel === "warn") {
    avoidList.push(
      `Блюда с солью и соусами — до лимита натрия осталось ${naLeft} мг`
    );
  }

  // 2. Добавленный сахар (по ВОЗ; природный из фруктов/сухофруктов не входит в лимит)
  const sugarLeft = round1(Math.max(0, sugarLimit - micros.sugarG));
  if (sugarLevel === "critical") {
    avoidList.push(
      `Сладкое, выпечку и сладкие напитки — добавленный сахар ${micros.sugarG} / ${sugarLimit} г`
    );
  } else if (sugarLevel === "warn") {
    avoidList.push(
      `Десерты и сладкие напитки — по добавленному сахару осталось ${sugarLeft} г`
    );
  }

  // 3. Вечернее окно
  if (isEvening && avoidList.length < 3) {
    avoidList.push(
      `После ${eveningHour}:00 не добавляй солёное и сладкое — за ночь это сильнее задерживает воду`
    );
  }

  // 4. Компенсация калием
  if (hasMicroData && kToNaRatio !== null && kToNaRatio < 1.4) {
    const kLeft = Math.max(0, kGoal - micros.potassiumMg);
    tips.push(
      `Добавь калий (овощи, зелень, банан, творог): сейчас K/Na = ${kToNaRatio} (цель ≥ 1.5, до нормы ${kLeft} мг)`
    );
  }

  // 5. Темп потребления воды (для текущего дня)
  if (isToday && waterGoalMl && waterGoalMl > 0) {
    const waterPct = Math.round((waterMl / waterGoalMl) * 100);
    const waterLeft = Math.max(0, waterGoalMl - waterMl);

    if (nowHour >= 14 && nowHour < eveningHour && waterPct < 45) {
      overall = maxLevel(overall, "warn");
      tips.push(
        `Отставание по воде (${waterMl} / ${waterGoalMl} мл) — добирай равномерно до ${eveningHour}:00, дефицит усиливает задержку жидкости`
      );
    } else if (isEvening && waterPct < 70) {
      overall = maxLevel(overall, "warn");
      tips.push(
        `По воде недобор (${waterLeft} мл) — пей небольшими глотками, но не залпом прямо перед сном`
      );
    } else if (naLevel !== "ok" && waterLeft >= 400 && nowHour < 21) {
      tips.push(
        `Допей ещё ~${Math.min(waterLeft, 600)} мл чистой воды, чтобы мягко вывести лишний натрий`
      );
    }
  }

  // 6. Если за день есть записи, но у продуктов ещё не заполнены микронутриенты
  if (!hasMicroData && totalEntriesCount > 0 && tips.length === 0) {
    tips.push(
      "У сегодняшних продуктов не указаны Na, K и сахар — заполни их в карточке продукта для точного контроля отёчности"
    );
  }

  let headline: string;
  if (overall === "critical") {
    headline = "Высокий риск утренней отёчности";
  } else if (overall === "warn") {
    headline = isEvening
      ? "Вечерний режим — держи соль и сахар на минимуме"
      : "Баланс близок к границе";
  } else if (!hasMicroData && totalEntriesCount === 0) {
    headline = "День чистый — водный баланс под контролем";
  } else {
    headline = "Водный баланс в норме";
  }

  return {
    level: overall,
    headline,
    avoidList,
    tips,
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
    naturalSugarG: micros.naturalSugarG,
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