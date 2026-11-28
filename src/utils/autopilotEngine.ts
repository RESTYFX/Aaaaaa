export const MIN_DERIV_STAKE = 0.35;

export type AutopilotPhase = 'base' | 'recovery' | 'virtual_probe' | 'budget_exhausted';

export interface AutopilotInput {
  riskAmount: number;
  accountBalance: number;
  accumulatedLoss: number;
  realLossStreak: number;
  virtualLossCount: number;
  virtualWinCount: number;
  isVirtual: boolean;
  sessionPnl: number;
  payoutPercent?: number;
}

export interface AutopilotPlan {
  isValidRiskBudget: boolean;
  validationError: string | null;
  effectiveBudget: number;
  usedBudget: number;
  remainingBudget: number;
  utilizationPercent: number;
  baseStake: number;
  nextStake: number;
  armedRealStake: number;
  phase: AutopilotPhase;
  phaseLabel: string;
  recoverySteps: number;
  streakBreakThreshold: number;
  requiredVirtualWins: number;
  consecutiveLossBuffer: number;
}

function floor2(value: number): number {
  return Math.floor((value + 1e-9) * 100) / 100;
}

function ceil2(value: number): number {
  return Math.ceil((value - 1e-9) * 100) / 100;
}

export function validateAutopilotRisk(
  riskAmount: number | undefined,
  accountBalance: number
): { isValid: boolean; error: string | null } {
  const safeBalance = Number.isFinite(accountBalance) ? Number(accountBalance.toFixed(2)) : 0;
  const safeRisk = typeof riskAmount === 'number' && Number.isFinite(riskAmount) ? Number(riskAmount.toFixed(2)) : 0;

  if (safeBalance < MIN_DERIV_STAKE) {
    return {
      isValid: false,
      error: `Account balance ($${safeBalance.toFixed(2)}) is below the minimum $${MIN_DERIV_STAKE.toFixed(2)} required to trade.`,
    };
  }
  if (safeRisk < MIN_DERIV_STAKE) {
    return {
      isValid: false,
      error: `Minimum Autopilot risk capital is $${MIN_DERIV_STAKE.toFixed(2)}.`,
    };
  }
  if (safeRisk - safeBalance > 1e-6) {
    return {
      isValid: false,
      error: `Risk amount ($${safeRisk.toFixed(2)}) exceeds your available account balance ($${safeBalance.toFixed(2)}).`,
    };
  }

  return { isValid: true, error: null };
}

function computeNextRealRecoveryStake(params: {
  effectiveBudget: number;
  remainingBudget: number;
  baseStake: number;
  accumulatedLoss: number;
  realLossStreak: number;
  utilization: number;
  payoutRate: number;
}): { stake: number; recoverySteps: number } {
  const {
    effectiveBudget,
    remainingBudget,
    baseStake,
    accumulatedLoss,
    realLossStreak,
    utilization,
    payoutRate,
  } = params;

  if (remainingBudget < MIN_DERIV_STAKE) {
    return { stake: 0, recoverySteps: 1 };
  }

  if (accumulatedLoss <= 0.01) {
    return {
      stake: Number(Math.max(MIN_DERIV_STAKE, Math.min(baseStake, remainingBudget)).toFixed(2)),
      recoverySteps: 1,
    };
  }

  const singleWinStake = Math.max(MIN_DERIV_STAKE, ceil2(accumulatedLoss / payoutRate));

  // If remaining loss is tiny enough to recover cleanly in 1 trade within conservative risk limits
  if (
    realLossStreak <= 1 &&
    singleWinStake <= Math.max(baseStake * 2.25, 0.9) &&
    singleWinStake <= remainingBudget * 0.06
  ) {
    return {
      stake: Number(Math.max(MIN_DERIV_STAKE, Math.min(singleWinStake, remainingBudget)).toFixed(2)),
      recoverySteps: 1,
    };
  }

  let recoverySteps = 3;
  if (realLossStreak >= 9 || utilization >= 0.35) {
    recoverySteps = 6;
  } else if (realLossStreak >= 6) {
    recoverySteps = 5;
  } else if (realLossStreak >= 3) {
    recoverySteps = 4;
  } else {
    recoverySteps = effectiveBudget >= 25 ? 3 : 4;
  }

  const stepRawStake = ceil2((accumulatedLoss / recoverySteps) / payoutRate);

  // Adaptive per-trade cap prevents exponential stake blowups even during 10-12+ consecutive losses
  const maxPct =
    utilization >= 0.5
      ? 0.08
      : realLossStreak <= 1
      ? 0.06
      : realLossStreak <= 4
      ? 0.08
      : realLossStreak <= 8
      ? 0.1
      : 0.12;

  const budgetCap = Math.max(MIN_DERIV_STAKE, floor2(remainingBudget * maxPct));
  const boundedStake = Math.max(
    MIN_DERIV_STAKE,
    Math.min(stepRawStake, singleWinStake, budgetCap, remainingBudget)
  );

  return {
    stake: Number(boundedStake.toFixed(2)),
    recoverySteps,
  };
}

function estimateConsecutiveLossBuffer(
  effectiveBudget: number,
  startingRemainingBudget: number,
  startingAccLoss: number,
  startingStreak: number,
  payoutRate: number,
  baseStake: number
): number {
  let rem = startingRemainingBudget;
  let loss = startingAccLoss;
  let streak = startingStreak;
  let count = 0;

  while (rem >= MIN_DERIV_STAKE && count < 50) {
    const used = Math.max(0, effectiveBudget - rem);
    const utilization = effectiveBudget > 0 ? Math.min(1, used / effectiveBudget) : 1;
    const { stake } = computeNextRealRecoveryStake({
      effectiveBudget,
      remainingBudget: rem,
      baseStake,
      accumulatedLoss: loss,
      realLossStreak: streak,
      utilization,
      payoutRate,
    });
    if (stake < MIN_DERIV_STAKE || stake > rem + 1e-6) break;
    rem = Number((rem - stake).toFixed(2));
    loss = Number((loss + stake).toFixed(2));
    streak += 1;
    count += 1;
  }

  return count;
}

export function calculateAutopilotPlan(input: AutopilotInput): AutopilotPlan {
  const safeRisk = Number.isFinite(input.riskAmount) ? Math.max(0, Number(input.riskAmount.toFixed(2))) : 0;
  const safeBalance = Number.isFinite(input.accountBalance) ? Math.max(0, Number(input.accountBalance.toFixed(2))) : 0;
  const validation = validateAutopilotRisk(safeRisk, safeBalance);

  const effectiveBudget = safeBalance > 0 ? Math.min(safeRisk, safeBalance) : safeRisk;
  const sessionPnl = Number.isFinite(input.sessionPnl) ? Number(input.sessionPnl.toFixed(2)) : 0;
  const usedBudget = Math.max(0, Number((-sessionPnl).toFixed(2)));
  const remainingFromRisk = Math.max(0, Number((effectiveBudget - usedBudget).toFixed(2)));
  const remainingBudget = safeBalance > 0
    ? Math.max(0, Number(Math.min(remainingFromRisk, safeBalance).toFixed(2)))
    : remainingFromRisk;

  const utilization = effectiveBudget > 0 ? Math.min(1, usedBudget / effectiveBudget) : 1;
  const utilizationPercent = Number((utilization * 100).toFixed(1));
  const payoutRate = Math.max(0.1, (input.payoutPercent || 83) / 100);

  // Conservative base lot (~0.8% of risk budget, floored at $0.35 and capped at $25)
  const rawBase = floor2(effectiveBudget * 0.008);
  const baseStake = Number(Math.max(MIN_DERIV_STAKE, Math.min(25, rawBase)).toFixed(2));

  const accumulatedLoss = Math.max(0, Number((input.accumulatedLoss || 0).toFixed(2)));
  const realLossStreak = Math.max(0, Math.floor(input.realLossStreak || 0));

  // Streak Breaker engages Virtual Probing after 2 consecutive real losses (or 1 when >55% budget drawn)
  const streakBreakThreshold = utilization >= 0.55 ? 1 : 2;
  const requiredVirtualWins = utilization >= 0.45 ? 2 : 1;

  const { stake: armedRealStake, recoverySteps } = computeNextRealRecoveryStake({
    effectiveBudget,
    remainingBudget,
    baseStake,
    accumulatedLoss,
    realLossStreak,
    utilization,
    payoutRate,
  });

  const consecutiveLossBuffer = estimateConsecutiveLossBuffer(
    effectiveBudget,
    remainingBudget,
    accumulatedLoss,
    realLossStreak,
    payoutRate,
    baseStake
  );

  if (!validation.isValid) {
    return {
      isValidRiskBudget: false,
      validationError: validation.error,
      effectiveBudget,
      usedBudget,
      remainingBudget,
      utilizationPercent,
      baseStake,
      nextStake: baseStake,
      armedRealStake: baseStake,
      phase: 'budget_exhausted',
      phaseLabel: 'Risk Budget Invalid',
      recoverySteps: 1,
      streakBreakThreshold,
      requiredVirtualWins,
      consecutiveLossBuffer: 0,
    };
  }

  if (remainingBudget < MIN_DERIV_STAKE) {
    return {
      isValidRiskBudget: true,
      validationError: null,
      effectiveBudget,
      usedBudget,
      remainingBudget,
      utilizationPercent,
      baseStake,
      nextStake: 0,
      armedRealStake: 0,
      phase: 'budget_exhausted',
      phaseLabel: 'Budget Protected (Stopped)',
      recoverySteps,
      streakBreakThreshold,
      requiredVirtualWins,
      consecutiveLossBuffer: 0,
    };
  }

  if (input.isVirtual) {
    return {
      isValidRiskBudget: true,
      validationError: null,
      effectiveBudget,
      usedBudget,
      remainingBudget,
      utilizationPercent,
      baseStake,
      nextStake: baseStake,
      armedRealStake,
      phase: 'virtual_probe',
      phaseLabel: `Streak Breaker → Virtual Probe (${input.virtualWinCount}/${requiredVirtualWins} Win)`,
      recoverySteps,
      streakBreakThreshold,
      requiredVirtualWins,
      consecutiveLossBuffer,
    };
  }

  if (accumulatedLoss > 0.01) {
    return {
      isValidRiskBudget: true,
      validationError: null,
      effectiveBudget,
      usedBudget,
      remainingBudget,
      utilizationPercent,
      baseStake,
      nextStake: armedRealStake,
      armedRealStake,
      phase: 'recovery',
      phaseLabel:
        recoverySteps === 1
          ? `Precision Recovery (1 Win)`
          : `Adaptive Recovery (${recoverySteps}-Win Plan)`,
      recoverySteps,
      streakBreakThreshold,
      requiredVirtualWins,
      consecutiveLossBuffer,
    };
  }

  const nextBaseStake = Number(Math.max(MIN_DERIV_STAKE, Math.min(baseStake, remainingBudget)).toFixed(2));
  return {
    isValidRiskBudget: true,
    validationError: null,
    effectiveBudget,
    usedBudget,
    remainingBudget,
    utilizationPercent,
    baseStake,
    nextStake: nextBaseStake,
    armedRealStake: nextBaseStake,
    phase: 'base',
    phaseLabel: 'Base Compounding',
    recoverySteps: 1,
    streakBreakThreshold,
    requiredVirtualWins,
    consecutiveLossBuffer,
  };
}
