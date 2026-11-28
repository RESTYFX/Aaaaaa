/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useRef, useCallback } from 'react';
import { Header } from './components/Header';
import { BalanceCards } from './components/BalanceCards';
import { LightweightCandleChart } from './components/LightweightCandleChart';
import { MarketSelector } from './components/MarketSelector';
import { TradingSection } from './components/TradingSection';
import { TradeHistoryTable } from './components/TradeHistoryTable';
import { LoginModal, isPlausibleDerivToken } from './components/LoginModal';
import { ActiveTradeBanner } from './components/ActiveTradeBanner';
import { NetworkGlitchBanner } from './components/NetworkGlitchBanner';
import { CorrectedLossAlertBox } from './components/CorrectedLossAlertBox';
import {
  ConnectionState,
  DerivAccount,
  DerivUserStatus,
  BalanceStats,
  TradeParameters,
  TradingStrategy,
  TradeRecord,
  MarketTick,
  CandleData,
  MultiMarketScanItem,
  NetworkSignalState,
  CorrectedLossItem,
  DEFAULT_IN_INTER_MODES,
  normalizeModesConfig,
  MarketMartingaleState,
} from './types';
import { TRADING_STRATEGIES, POPULAR_SYMBOLS } from './data/strategies';
import { VOLATILITY_MARKETS, MarketDefinition } from './data/markets';
import { derivWs } from './services/derivWs';
import { networkEngine } from './services/networkEngine';
import { AlertCircle, CheckCircle2, TrendingUp, KeyRound, Sparkles, RefreshCw } from 'lucide-react';
import { SmcAnalysisResult, calculateSMC, DEFAULT_SMC_CONFIG, SmcIndicatorConfig } from './indicators/smcIndicator';
import { autoRecoveryStorage } from './services/autoRecoveryStorage';
import { inBuiltSearcher } from './services/inBuiltReconnectionSearcher';

import { getTradeProfit, playEscalationChime, isVirtualRecord } from './utils/tradeUtils';
import { calculateAutopilotPlan, validateAutopilotRisk, AutopilotPlan } from './utils/autopilotEngine';
export { getTradeProfit, isVirtualRecord };

export function formatSpotPrice(quote: number | string | undefined, symbol?: string, pipSize?: number): string {
  if (quote === undefined || quote === null || quote === '') return '';
  const num = Number(quote);
  if (isNaN(num)) return String(quote);
  if (typeof pipSize === 'number' && pipSize >= 0 && pipSize <= 6) {
    return num.toFixed(pipSize);
  }
  const s = (symbol || '').toUpperCase();
  const inferred =
    s === 'R_50' ? 4 :
    (s === 'R_10' || s === 'R_25') ? 3 :
    s.startsWith('STPRNG') ? 1 :
    2;
  const rawStr = typeof quote === 'string' ? quote : String(num);
  const dotIdx = rawStr.indexOf('.');
  const nativeDec = dotIdx >= 0 ? Math.min(5, rawStr.length - dotIdx - 1) : 0;
  return num.toFixed(Math.max(inferred, nativeDec));
}

/**
 * Calculates the total consecutive unrecovered losses in the current loss cycle
 * for REAL ACCOUNT TRADES ONLY.
 * Virtual trades are strictly ignored so simulated losses never inflate real loss recovery.
 */
export function calculateConsecutiveCycleLoss(
  records: TradeRecord[],
  targetContractId?: number | string
): { totalLoss: number; consecutiveCount: number; lostStakes: number[] } {
  if (!records || records.length === 0) {
    return { totalLoss: 0, consecutiveCount: 0, lostStakes: [] };
  }

  let startIndex = 0;
  if (targetContractId !== undefined) {
    const foundIdx = records.findIndex((t) => Number(t.contractId) === Number(targetContractId));
    if (foundIdx >= 0) {
      startIndex = foundIdx;
    }
  }

  let totalLoss = 0;
  let consecutiveCount = 0;
  const lostStakes: number[] = [];

  for (let i = startIndex; i < records.length; i++) {
    const t = records[i];
    // Skip virtual trades completely: virtual trades never affect real loss recovery or martingale calculations!
    if (isVirtualRecord(t)) {
      continue;
    }
    // If we reach a won real trade, the previous sequence was complete! Stop counting.
    if (t.status === 'won') {
      break;
    }
    if (t.status === 'lost') {
      const stakeAmt = Number(t.stake || 0);
      totalLoss = Number((totalLoss + stakeAmt).toFixed(2));
      consecutiveCount++;
      lostStakes.push(stakeAmt);
    }
  }

  return { totalLoss, consecutiveCount, lostStakes };
}

/**
 * Counts ALL consecutive losses (both Virtual and Real) from the target trade backwards
 * until a WON trade is reached. Used for Post-Martingale enforcement across all modes.
 */
export function calculateConsecutiveLossesAll(
  records: TradeRecord[],
  targetContractId?: number | string
): number {
  if (!records || records.length === 0) return 0;

  let startIndex = 0;
  if (targetContractId !== undefined) {
    const foundIdx = records.findIndex((t) => Number(t.contractId) === Number(targetContractId));
    if (foundIdx >= 0) {
      startIndex = foundIdx;
    }
  }

  let consecutiveCount = 0;
  for (let i = startIndex; i < records.length; i++) {
    const t = records[i];
    if (t.status === 'won') {
      break;
    }
    if (t.status === 'lost') {
      consecutiveCount++;
    }
  }

  return consecutiveCount;
}

function roundInInterStake(val: number): number {
  return Math.max(0.35, Math.floor((val + 1e-9) * 100) / 100);
}

// Calculate a Mode's 1st stake so that winning `steps` trades at `payoutPercent` (default 83%)
// recovers 100% of `totalLoss` (targetProfitPerTrade = totalLoss / steps, stake = targetProfitPerTrade / payoutRate)
function calculateStepFirstStake(totalLoss: number, steps: number, payoutPercent: number = 83): number {
  const safeSteps = Math.max(1, Math.round(steps || 1));
  const safePayoutRate = Math.max(0.1, (payoutPercent || 83) / 100);
  const targetProfitPerTrade = Math.max(0, totalLoss) / safeSteps;
  const rawStake = targetProfitPerTrade / safePayoutRate;
  return Math.max(0.35, Math.ceil((rawStake - 1e-9) * 100) / 100);
}

export default function App() {
  // Check if session restoration is active
  const [isRestoringSession, setIsRestoringSession] = useState<boolean>(() => {
    const s = autoRecoveryStorage.loadActiveSession();
    return Boolean(s && s.token);
  });

  // Connection & Auth states
  const [connectionState, setConnectionState] = useState<ConnectionState>('disconnected');
  const connectionStateRef = useRef<ConnectionState>('disconnected');
  connectionStateRef.current = connectionState;
  const reconnectSessionTimerRef = useRef<any>(null);
  const [connectionError, setConnectionError] = useState<string | undefined>();
  const [account, setAccount] = useState<DerivAccount | null>(() => {
    const s = autoRecoveryStorage.loadActiveSession();
    if (s && s.token && s.accountId) {
      return {
        loginid: s.accountId,
        currency: s.currency || 'USD',
        balance: s.balance || 0,
        isVirtual: s.isVirtual ?? false,
        fullname: s.isVirtual ? `Deriv Demo (${s.accountId})` : `Deriv Real (${s.accountId})`,
        email: 'tradevoult@gmail.com',
        token: s.token,
        appId: s.appId || '33IM5dIMuFaBupAhk042L',
      };
    }
    return null;
  });
  const [isLoginModalOpen, setIsLoginModalOpen] = useState(false);
  const [appId, setAppId] = useState('33IM5dIMuFaBupAhk042L');
  const appIdRef = useRef<string>('33IM5dIMuFaBupAhk042L');
  appIdRef.current = appId;

  // Network Signal Strength & Glitch Auto-Recovery states
  const [networkSignal, setNetworkSignal] = useState<NetworkSignalState>(() => networkEngine.getState());
  const [isNetworkGlitch, setIsNetworkGlitch] = useState<boolean>(false);
  const [networkGlitchMessage, setNetworkGlitchMessage] = useState<string>('');
  const [networkGlitchCountdown, setNetworkGlitchCountdown] = useState<number>(10);
  const [networkRestoredNotification, setNetworkRestoredNotification] = useState<string | null>(null);
  const [virtualSwitchEscalationNotice, setVirtualSwitchEscalationNotice] = useState<string | null>(null);
  const isNetworkGlitchRef = useRef<boolean>(false);
  const isGlitchAutoRefreshingRef = useRef<boolean>(false);
  const glitchHardReloadTimeoutRef = useRef<any>(null);
  const lastCandleDataTimeRef = useRef<number>(Date.now());

  // Load persisted Martingale & Loss recovery state
  const persistedMartingale = autoRecoveryStorage.loadMartingaleState();

  // Balance & Session P&L states
  const [startingBalance, setStartingBalance] = useState<number>(() => {
    const s = autoRecoveryStorage.loadActiveSession();
    if (s?.accountId) {
      const accBal = autoRecoveryStorage.loadAccountStartingBalance(s.accountId);
      if (accBal > 0) return accBal;
    }
    return autoRecoveryStorage.loadStartingBalance() || persistedMartingale?.startingBalance || 0;
  });
  const [currentBalance, setCurrentBalance] = useState<number>(() => {
    const s = autoRecoveryStorage.loadActiveSession();
    return s && typeof s.balance === 'number' && !isNaN(s.balance) ? s.balance : 0;
  });
  const [currency, setCurrency] = useState<string>(() => {
    const s = autoRecoveryStorage.loadActiveSession();
    return s?.currency || 'USD';
  });

  // Deriv Verified Corrected Losses tracking & alert state
  const [correctedLossItems, setCorrectedLossItems] = useState<CorrectedLossItem[]>(() => {
    const records = autoRecoveryStorage.loadTradeRecords();
    const { consecutiveCount } = calculateConsecutiveCycleLoss(records);
    if (consecutiveCount === 0) {
      // The most recent real trade was a WIN: cycle is complete, no losses to recover!
      autoRecoveryStorage.clearCorrectedLossItems();
      return [];
    }

    const rawItems = autoRecoveryStorage.loadCorrectedLossItems();
    const payoutRate = 0.83; // Deriv Rise/Fall 83% payout
    return rawItems.map((item) => {
      if (item.status === 'pending_recovery') {
        const { totalLoss } = calculateConsecutiveCycleLoss(records, item.contractId);
        const aggregatedLoss = Math.max(item.lossAmount, totalLoss);
        const accurateRecovery = Math.ceil((aggregatedLoss / payoutRate) * 100) / 100;
        return {
          ...item,
          lossAmount: aggregatedLoss,
          recoveryStake: accurateRecovery,
        };
      }
      return item;
    });
  });

  // Market & Trading state
  const [ticks, setTicks] = useState<MarketTick[]>([]);
  const [candles, setCandles] = useState<CandleData[]>([]);
  const [isLoadingCandles, setIsLoadingCandles] = useState<boolean>(false);
  const [selectedStrategy, setSelectedStrategy] = useState<TradingStrategy>(() => {
    const savedStratId = autoRecoveryStorage.loadStrategyId();
    if (savedStratId) {
      const found = TRADING_STRATEGIES.find((s) => s.id === savedStratId);
      if (found) return found;
    }
    return TRADING_STRATEGIES[0];
  });
  const [tradeRecords, setTradeRecords] = useState<TradeRecord[]>(() => {
    const s = autoRecoveryStorage.loadActiveSession();
    if (s?.accountId) {
      const accTrades = autoRecoveryStorage.loadAccountTradeRecords(s.accountId);
      if (accTrades.length > 0) return accTrades;
    }
    return autoRecoveryStorage.loadTradeRecords();
  });
  const [isTradePending, setIsTradePending] = useState<boolean>(false);
  const [botStatusMessage, setBotStatusMessage] = useState<string>('Bot idle. Ready for manual or auto execution.');
  const [activeTradeCountdown, setActiveTradeCountdown] = useState<number>(() => {
    const now = Date.now();
    const single = autoRecoveryStorage.loadActiveTrade();
    if (single && single.status === 'open' && single.purchaseTime && (now - single.purchaseTime) < 65000) {
      const elapsed = Math.floor((now - single.purchaseTime) / 1000);
      return Math.max(0, 59 - elapsed);
    }
    const list = autoRecoveryStorage.loadActiveTrades();
    if (Array.isArray(list)) {
      const running = list.find((t) => t.status === 'open' && t.purchaseTime && (now - t.purchaseTime) < 65000);
      if (running) {
        const elapsed = Math.floor((now - running.purchaseTime) / 1000);
        return Math.max(0, 59 - elapsed);
      }
    }
    const records = autoRecoveryStorage.loadTradeRecords();
    if (Array.isArray(records)) {
      const running = records.find((t) => t.status === 'open' && t.purchaseTime && (now - t.purchaseTime) < 65000);
      if (running) {
        const elapsed = Math.floor((now - running.purchaseTime) / 1000);
        return Math.max(0, 59 - elapsed);
      }
    }
    return 59;
  });

  // Trading parameters requested by user:
  // Default strategy: Rise and Fall with 1-Minute expiry time and 59-second settlement
  const [params, setParams] = useState<TradeParameters>(() => {
    const saved = autoRecoveryStorage.loadTradingParams();
    if (saved) {
      return {
        ...saved,
        takeProfit: typeof saved.takeProfit === 'number' && !isNaN(saved.takeProfit) ? saved.takeProfit : 10.0,
        stopLoss: typeof saved.stopLoss === 'number' && !isNaN(saved.stopLoss) ? saved.stopLoss : 10.0,
        settleAtSecond: 59,
        pauseTradeEnabled: saved.pauseTradeEnabled !== false,
        pauseLossThreshold: saved.pauseLossThreshold ?? 2,
        autoMartingaleEnabled: saved.autoMartingaleEnabled ?? true,
        autoMartingalePayoutPercent: saved.autoMartingalePayoutPercent ?? 83,
        maxMultiplier: saved.maxMultiplier ?? 5,
        maxMartingaleAction: saved.maxMartingaleAction ?? 'stop',
        inInterModeEnabled: saved.inInterModeEnabled ?? false,
        consecutivesToSwitchMode: saved.consecutivesToSwitchMode ?? 3,
        modesConfig: normalizeModesConfig(saved.modesConfig),
        inInterModeVirtualCountEnabled: saved.inInterModeVirtualCountEnabled ?? false,
        inInterModeVirtualCountThreshold: saved.inInterModeVirtualCountThreshold ?? 2,
        virtualHookEnabled: saved.virtualHookEnabled ?? false,
        virtualHookLossThreshold: saved.virtualHookLossThreshold ?? 1,
        virtualHookVirtualStake: saved.virtualHookVirtualStake ?? (saved.stake || 0.35),
        virtualShiftEnabled: saved.virtualShiftEnabled ?? false,
        virtualShiftThreshold: saved.virtualShiftThreshold ?? 3,
        virtualSwitchEnabled: saved.virtualSwitchEnabled ?? false,
        virtualSwitchBoxes: Array.isArray(saved.virtualSwitchBoxes) && saved.virtualSwitchBoxes.length > 0
          ? saved.virtualSwitchBoxes
          : [1, 2, 3],
        virtualSwitchTakeProfit: saved.virtualSwitchTakeProfit ?? 0.5,
        virtualCountEnabled: saved.virtualCountEnabled ?? false,
        virtualCountThreshold: saved.virtualCountThreshold ?? 3,
        individualMultiMarketEnabled: saved.individualMultiMarketEnabled ?? false,
        maxConcurrentTrades: saved.maxConcurrentTrades ? Math.max(1, Number(saved.maxConcurrentTrades)) : 1,
        autopilotEnabled: saved.autopilotEnabled ?? false,
        autopilotRiskAmount:
          typeof saved.autopilotRiskAmount === 'number' && !isNaN(saved.autopilotRiskAmount)
            ? saved.autopilotRiskAmount
            : 50,
      };
    }
    return {
      stake: 1.0,
      multiplier: 2.0,
      takeProfit: 10.0,
      stopLoss: 10.0,
      maxMultiplier: 5,
      maxMartingaleAction: 'stop',
      symbol: 'R_100',
      symbolName: 'Volatility 100 Index',
      contractType: 'CALL',
      duration: 1,
      durationUnit: 'm',
      settleAtSecond: 59,
      pauseTradeEnabled: true,
      pauseLossThreshold: 2,
      autoMartingaleEnabled: true,
      autoMartingalePayoutPercent: 83,
      inInterModeEnabled: false,
      consecutivesToSwitchMode: 3,
      modesConfig: DEFAULT_IN_INTER_MODES,
      inInterModeVirtualCountEnabled: false,
      inInterModeVirtualCountThreshold: 2,
      virtualHookEnabled: false,
      virtualHookLossThreshold: 1,
      virtualHookVirtualStake: 0.35,
      virtualShiftEnabled: false,
      virtualShiftThreshold: 3,
      virtualSwitchEnabled: false,
      virtualSwitchBoxes: [1, 2, 3],
      virtualSwitchTakeProfit: 0.5,
      virtualCountEnabled: false,
      virtualCountThreshold: 3,
      individualMultiMarketEnabled: false,
      maxConcurrentTrades: 1,
      autopilotEnabled: false,
      autopilotRiskAmount: 50,
    };
  });

  // Martingale & Pause Trade State
  const [currentMartingaleStep, setCurrentMartingaleStep] = useState<number>(() => {
    const records = autoRecoveryStorage.loadTradeRecords();
    const { consecutiveCount } = calculateConsecutiveCycleLoss(records);
    if (consecutiveCount === 0) return 0;
    return persistedMartingale?.currentMartingaleStep ?? 0;
  });
  const [accumulatedLoss, setAccumulatedLoss] = useState<number>(() => {
    const savedParams = autoRecoveryStorage.loadTradingParams();
    const savedSeqLoss = Math.max(
      persistedMartingale?.modeAccumulatedLoss ?? 0,
      persistedMartingale?.accumulatedLoss ?? 0
    );
    if (savedParams?.inInterModeEnabled && savedSeqLoss > 0.01) {
      return savedSeqLoss;
    }
    const records = autoRecoveryStorage.loadTradeRecords();
    const { consecutiveCount, totalLoss } = calculateConsecutiveCycleLoss(records);
    if (consecutiveCount === 0) return 0;

    const rawItems = autoRecoveryStorage.loadCorrectedLossItems();
    const pendingLosses = rawItems.filter((item) => item.status === 'pending_recovery');
    const totalPending = pendingLosses.reduce((acc, curr) => {
      const { totalLoss: itemCycleLoss } = calculateConsecutiveCycleLoss(records, curr.contractId);
      return acc + Math.max(curr.lossAmount, itemCycleLoss);
    }, 0);
    const savedLoss = persistedMartingale?.accumulatedLoss ?? 0;
    return Math.max(savedLoss, totalLoss, totalPending);
  });
  const [isAutoTrading, setIsAutoTrading] = useState<boolean>(() => {
    const glitchState = autoRecoveryStorage.getGlitchReloadState();
    if (glitchState && glitchState.isPending) {
      return glitchState.shouldResumeAutoTrading;
    }
    return autoRecoveryStorage.loadAutoTradingState();
  });
  const [autoTraderStartedAt, setAutoTraderStartedAt] = useState<number | null>(() => {
    const saved = autoRecoveryStorage.loadAutoTraderTimer();
    if (saved.startedAt) return saved.startedAt;
    const glitchState = autoRecoveryStorage.getGlitchReloadState();
    const initialRunning =
      (glitchState && glitchState.isPending && glitchState.shouldResumeAutoTrading) ||
      autoRecoveryStorage.loadAutoTradingState();
    if (initialRunning) {
      const nowMs = Date.now();
      autoRecoveryStorage.saveAutoTraderTimer(nowMs, null);
      return nowMs;
    }
    return null;
  });
  const [autoTraderStoppedElapsedMs, setAutoTraderStoppedElapsedMs] = useState<number | null>(() => {
    const saved = autoRecoveryStorage.loadAutoTraderTimer();
    return saved.stoppedElapsedMs ?? null;
  });
  const [cycleLossCount, setCycleLossCount] = useState<number>(() => {
    return persistedMartingale?.cycleLossCount ?? 0;
  });
  const [isPausedAwaitingSignal, setIsPausedAwaitingSignal] = useState<boolean>(() => {
    return persistedMartingale?.isPausedAwaitingSignal ?? false;
  });
  const [currentPhase, setCurrentPhase] = useState<number>(() => {
    return persistedMartingale?.currentPhase ?? 1;
  });

  // In-Mode & Inter-Mode Martingale state (10 Escalating Modes)
  const [currentMode, setCurrentMode] = useState<number>(() => {
    return persistedMartingale?.currentMode ?? 0;
  });
  const [maxModeReached, setMaxModeReached] = useState<number>(() => {
    return Math.max(persistedMartingale?.maxModeReached ?? 0, persistedMartingale?.currentMode ?? 0);
  });
  const [defaultModeLossCount, setDefaultModeLossCount] = useState<number>(() => {
    return persistedMartingale?.defaultModeLossCount ?? 0;
  });
  const [inModeLossCount, setInModeLossCount] = useState<number>(() => {
    return persistedMartingale?.inModeLossCount ?? 0;
  });
  const [modeFirstStake, setModeFirstStake] = useState<number>(() => {
    return persistedMartingale?.modeFirstStake ?? 0;
  });
  const [modeAccumulatedLoss, setModeAccumulatedLoss] = useState<number>(() => {
    return persistedMartingale?.modeAccumulatedLoss ?? 0;
  });
  const [isInModeShiftVirtual, setIsInModeShiftVirtual] = useState<boolean>(() => {
    const savedParams = autoRecoveryStorage.loadTradingParams();
    if (!savedParams?.inInterModeEnabled || !savedParams?.inInterModeVirtualCountEnabled) return false;
    if ((persistedMartingale?.currentMode ?? 0) < 1) return false;
    const active = autoRecoveryStorage.loadActiveTrade();
    if (active && active.status === 'open') {
      if (active.isVirtualTrade === true || (typeof active.id === 'string' && active.id.startsWith('VIRTUAL-'))) {
        return true;
      }
      return false;
    }
    return persistedMartingale?.isInModeShiftVirtual ?? false;
  });
  const [modeShiftVirtualLosses, setModeShiftVirtualLosses] = useState<number>(() => {
    const savedParams = autoRecoveryStorage.loadTradingParams();
    if (!savedParams?.inInterModeEnabled || !savedParams?.inInterModeVirtualCountEnabled) return 0;
    if ((persistedMartingale?.currentMode ?? 0) < 1) return 0;
    return persistedMartingale?.modeShiftVirtualLosses ?? 0;
  });

  // Virtual Hook State (Absorbs drawdowns in simulated trades until a win occurs)
  const [isInVirtualHook, setIsInVirtualHook] = useState<boolean>(() => {
    const savedParams = autoRecoveryStorage.loadTradingParams();
    if (!savedParams?.virtualHookEnabled) return false;
    const active = autoRecoveryStorage.loadActiveTrade();
    if (active && typeof active.id === 'string' && active.id.startsWith('VIRTUAL-')) {
      return true;
    }
    return persistedMartingale?.isInVirtualHook ?? false;
  });
  const [virtualHookLossCount, setVirtualHookLossCount] = useState<number>(() => {
    const savedParams = autoRecoveryStorage.loadTradingParams();
    if (!savedParams?.virtualHookEnabled) return 0;
    return persistedMartingale?.virtualHookLossCount ?? 0;
  });
  const [realConsecutiveLosses, setRealConsecutiveLosses] = useState<number>(() => {
    return persistedMartingale?.realConsecutiveLosses ?? 0;
  });

  // Virtual Shift State (N consecutive real losses -> virtual trades until 1 virtual win occurs, then resumes real Martingale)
  const [isInVirtualShift, setIsInVirtualShift] = useState<boolean>(() => {
    const savedParams = autoRecoveryStorage.loadTradingParams();
    if (!savedParams?.virtualShiftEnabled) return false;
    const active = autoRecoveryStorage.loadActiveTrade();
    if (active && active.status === 'open') {
      if (
        (active.isVirtualTrade === true || (typeof active.id === 'string' && active.id.startsWith('VIRTUAL-'))) &&
        persistedMartingale?.isInVirtualShift
      ) {
        return true;
      }
    }
    return persistedMartingale?.isInVirtualShift ?? false;
  });
  const [virtualShiftRealLosses, setVirtualShiftRealLosses] = useState<number>(() => {
    const savedParams = autoRecoveryStorage.loadTradingParams();
    if (!savedParams?.virtualShiftEnabled) return 0;
    return persistedMartingale?.virtualShiftRealLosses ?? 0;
  });
  const [virtualShiftLossCount, setVirtualShiftLossCount] = useState<number>(() => {
    const savedParams = autoRecoveryStorage.loadTradingParams();
    if (!savedParams?.virtualShiftEnabled) return 0;
    return persistedMartingale?.virtualShiftLossCount ?? 0;
  });

  const isInVirtualShiftRef = useRef<boolean>(isInVirtualShift);
  isInVirtualShiftRef.current = isInVirtualShift;

  const virtualShiftRealLossesRef = useRef<number>(virtualShiftRealLosses);
  virtualShiftRealLossesRef.current = virtualShiftRealLosses;

  const virtualShiftLossCountRef = useRef<number>(virtualShiftLossCount);
  virtualShiftLossCountRef.current = virtualShiftLossCount;

  // Virtual Switch State (Escalates between checked boxes 1-5 upon achieving defined stage Take Profit)
  const [isInVirtualSwitch, setIsInVirtualSwitch] = useState<boolean>(() => {
    const savedParams = autoRecoveryStorage.loadTradingParams();
    if (!savedParams?.virtualSwitchEnabled) return false;
    const active = autoRecoveryStorage.loadActiveTrade();
    if (active && typeof active.id === 'string' && active.id.startsWith('VIRTUAL-')) {
      return true;
    }
    return persistedMartingale?.isInVirtualSwitch ?? false;
  });
  const [currentVirtualSwitchStage, setCurrentVirtualSwitchStage] = useState<number>(() => {
    const saved = persistedMartingale?.currentVirtualSwitchStage;
    if (typeof saved === 'number' && saved >= 1 && saved <= 5) return saved;
    const initialBoxes = params?.virtualSwitchBoxes;
    if (Array.isArray(initialBoxes) && initialBoxes.length > 0) return initialBoxes[0];
    return 1;
  });
  const [virtualSwitchStageProfit, setVirtualSwitchStageProfit] = useState<number>(() => {
    const savedParams = autoRecoveryStorage.loadTradingParams();
    if (!savedParams?.virtualSwitchEnabled) return 0;
    return persistedMartingale?.virtualSwitchStageProfit ?? 0;
  });
  const [virtualSwitchLossCount, setVirtualSwitchLossCount] = useState<number>(() => {
    const savedParams = autoRecoveryStorage.loadTradingParams();
    if (!savedParams?.virtualSwitchEnabled) return 0;
    return persistedMartingale?.virtualSwitchLossCount ?? 0;
  });

  const isInVirtualSwitchRef = useRef<boolean>(isInVirtualSwitch);
  isInVirtualSwitchRef.current = isInVirtualSwitch;

  const currentVirtualSwitchStageRef = useRef<number>(currentVirtualSwitchStage);
  currentVirtualSwitchStageRef.current = currentVirtualSwitchStage;

  const virtualSwitchStageProfitRef = useRef<number>(virtualSwitchStageProfit);
  virtualSwitchStageProfitRef.current = virtualSwitchStageProfit;

  const virtualSwitchLossCountRef = useRef<number>(virtualSwitchLossCount);
  virtualSwitchLossCountRef.current = virtualSwitchLossCount;

  // Virtual Count State (Executes N consecutive losses virtually before switching to real account until profit)
  const [isInVirtualCount, setIsInVirtualCount] = useState<boolean>(() => {
    const savedParams = autoRecoveryStorage.loadTradingParams();
    if (!savedParams?.virtualCountEnabled) return false;
    const active = autoRecoveryStorage.loadActiveTrade();
    if (active && active.status === 'open') {
      if (active.isVirtualTrade === true || (typeof active.id === 'string' && active.id.startsWith('VIRTUAL-'))) {
        return true;
      }
      return false;
    }
    if (typeof persistedMartingale?.isInVirtualCount === 'boolean') {
      return persistedMartingale.isInVirtualCount;
    }
    return true;
  });
  const [virtualCountLosses, setVirtualCountLosses] = useState<number>(() => {
    const savedParams = autoRecoveryStorage.loadTradingParams();
    if (!savedParams?.virtualCountEnabled) return 0;
    return persistedMartingale?.virtualCountLosses ?? 0;
  });

  const isInVirtualCountRef = useRef<boolean>(isInVirtualCount);
  isInVirtualCountRef.current = isInVirtualCount;

  const virtualCountLossesRef = useRef<number>(virtualCountLosses);
  virtualCountLossesRef.current = virtualCountLosses;

  // Autopilot Smart Money Management State
  const [autopilotAccumulatedLoss, setAutopilotAccumulatedLoss] = useState<number>(() => {
    return persistedMartingale?.autopilotAccumulatedLoss ?? 0;
  });
  const [autopilotRealLossStreak, setAutopilotRealLossStreak] = useState<number>(() => {
    return persistedMartingale?.autopilotRealLossStreak ?? 0;
  });
  const [autopilotVirtualLossCount, setAutopilotVirtualLossCount] = useState<number>(() => {
    return persistedMartingale?.autopilotVirtualLossCount ?? 0;
  });
  const [autopilotVirtualWinCount, setAutopilotVirtualWinCount] = useState<number>(() => {
    return persistedMartingale?.autopilotVirtualWinCount ?? 0;
  });
  const [autopilotIsVirtual, setAutopilotIsVirtual] = useState<boolean>(() => {
    const savedParams = autoRecoveryStorage.loadTradingParams();
    if (!savedParams?.autopilotEnabled) return false;
    const active = autoRecoveryStorage.loadActiveTrade();
    if (active && active.status === 'open') {
      if (active.isVirtualTrade === true || (typeof active.id === 'string' && active.id.startsWith('VIRTUAL-'))) {
        return true;
      }
      return false;
    }
    return persistedMartingale?.autopilotIsVirtual ?? false;
  });
  const [autopilotSessionPnl, setAutopilotSessionPnl] = useState<number>(() => {
    return persistedMartingale?.autopilotSessionPnl ?? 0;
  });

  const autopilotAccumulatedLossRef = useRef<number>(autopilotAccumulatedLoss);
  autopilotAccumulatedLossRef.current = autopilotAccumulatedLoss;
  const autopilotRealLossStreakRef = useRef<number>(autopilotRealLossStreak);
  autopilotRealLossStreakRef.current = autopilotRealLossStreak;
  const autopilotVirtualLossCountRef = useRef<number>(autopilotVirtualLossCount);
  autopilotVirtualLossCountRef.current = autopilotVirtualLossCount;
  const autopilotVirtualWinCountRef = useRef<number>(autopilotVirtualWinCount);
  autopilotVirtualWinCountRef.current = autopilotVirtualWinCount;
  const autopilotIsVirtualRef = useRef<boolean>(autopilotIsVirtual);
  autopilotIsVirtualRef.current = autopilotIsVirtual;
  const autopilotSessionPnlRef = useRef<number>(autopilotSessionPnl);
  autopilotSessionPnlRef.current = autopilotSessionPnl;

  // Refs for tracking mutable state in WS callbacks without re-triggering effects
  const isAutoTradingRef = useRef(isAutoTrading);
  isAutoTradingRef.current = isAutoTrading;

  const autoTraderStartedAtRef = useRef<number | null>(autoTraderStartedAt);
  autoTraderStartedAtRef.current = autoTraderStartedAt;

  const currentMartingaleStepRef = useRef(currentMartingaleStep);
  currentMartingaleStepRef.current = currentMartingaleStep;

  const accumulatedLossRef = useRef<number>(accumulatedLoss);
  accumulatedLossRef.current = accumulatedLoss;

  const currentPhaseRef = useRef<number>(1);
  currentPhaseRef.current = currentPhase;

  const cycleLossCountRef = useRef<number>(0);
  cycleLossCountRef.current = cycleLossCount;

  const isPausedAwaitingSignalRef = useRef<boolean>(false);
  isPausedAwaitingSignalRef.current = isPausedAwaitingSignal;

  const currentModeRef = useRef<number>(0);
  currentModeRef.current = currentMode;

  const maxModeReachedRef = useRef<number>(maxModeReached);
  maxModeReachedRef.current = maxModeReached;

  const defaultModeLossCountRef = useRef<number>(0);
  defaultModeLossCountRef.current = defaultModeLossCount;

  const inModeLossCountRef = useRef<number>(0);
  inModeLossCountRef.current = inModeLossCount;

  const modeFirstStakeRef = useRef<number>(0);
  modeFirstStakeRef.current = modeFirstStake;

  const modeAccumulatedLossRef = useRef<number>(0);
  modeAccumulatedLossRef.current = modeAccumulatedLoss;

  const isInModeShiftVirtualRef = useRef<boolean>(isInModeShiftVirtual);
  isInModeShiftVirtualRef.current = isInModeShiftVirtual;

  const modeShiftVirtualLossesRef = useRef<number>(modeShiftVirtualLosses);
  modeShiftVirtualLossesRef.current = modeShiftVirtualLosses;

  const isInVirtualHookRef = useRef<boolean>(isInVirtualHook);
  isInVirtualHookRef.current = isInVirtualHook;

  const virtualHookLossCountRef = useRef<number>(virtualHookLossCount);
  virtualHookLossCountRef.current = virtualHookLossCount;

  const realConsecutiveLossesRef = useRef<number>(realConsecutiveLosses);
  realConsecutiveLossesRef.current = realConsecutiveLosses;

  const correctedLossItemsRef = useRef<CorrectedLossItem[]>(correctedLossItems);
  correctedLossItemsRef.current = correctedLossItems;

  const lastTradeDirectionRef = useRef<'CALL' | 'PUT'>('CALL');

  const paramsRef = useRef(params);
  paramsRef.current = params;

  const startingBalanceRef = useRef(startingBalance);
  startingBalanceRef.current = startingBalance;

  const currentBalanceRef = useRef(currentBalance);
  currentBalanceRef.current = currentBalance;

  const accountRef = useRef<DerivAccount | null>(account);
  accountRef.current = account;

  const selectedStrategyRef = useRef(selectedStrategy);
  selectedStrategyRef.current = selectedStrategy;

  const ticksRef = useRef<MarketTick[]>([]);
  ticksRef.current = ticks;

  const tradeRecordsRef = useRef<TradeRecord[]>([]);
  tradeRecordsRef.current = tradeRecords;

  const candlesRef = useRef<CandleData[]>([]);
  candlesRef.current = candles;

  // Strict Virtual Features Synchronization:
  // Whenever any virtual feature is not enabled, ensure its tracking state is immediately deactivated and reset
  useEffect(() => {
    if (!params.virtualHookEnabled) {
      setIsInVirtualHook(false);
      isInVirtualHookRef.current = false;
      setVirtualHookLossCount(0);
      virtualHookLossCountRef.current = 0;
    }
    if (!params.virtualSwitchEnabled) {
      setIsInVirtualSwitch(false);
      isInVirtualSwitchRef.current = false;
      setVirtualSwitchLossCount(0);
      virtualSwitchLossCountRef.current = 0;
    }
    if (!params.virtualCountEnabled) {
      setIsInVirtualCount(false);
      isInVirtualCountRef.current = false;
      setVirtualCountLosses(0);
      virtualCountLossesRef.current = 0;
    }
    if (!params.inInterModeEnabled || !params.inInterModeVirtualCountEnabled) {
      setIsInModeShiftVirtual(false);
      isInModeShiftVirtualRef.current = false;
      setModeShiftVirtualLosses(0);
      modeShiftVirtualLossesRef.current = 0;
    }
    if (!params.virtualShiftEnabled) {
      setIsInVirtualShift(false);
      isInVirtualShiftRef.current = false;
      setVirtualShiftRealLosses(0);
      virtualShiftRealLossesRef.current = 0;
      setVirtualShiftLossCount(0);
      virtualShiftLossCountRef.current = 0;
    }
    if (!params.autopilotEnabled) {
      setAutopilotIsVirtual(false);
      autopilotIsVirtualRef.current = false;
    }
  }, [params.virtualHookEnabled, params.virtualSwitchEnabled, params.virtualCountEnabled, params.inInterModeEnabled, params.inInterModeVirtualCountEnabled, params.virtualShiftEnabled, params.autopilotEnabled]);

  const latestSmcResultRef = useRef<SmcAnalysisResult | null>(null);

  // SMC Indicator Configuration (synchronized with chart settings and user-selected swing point)
  const [smcConfig, setSmcConfig] = useState<SmcIndicatorConfig>(() => {
    try {
      const saved = localStorage.getItem('deriv_smc_indicator_config');
      if (saved) {
        const parsed = JSON.parse(saved);
        const sp = Math.max(2, Math.min(100, Math.round(Number(parsed.swingPoint ?? parsed.swingLength ?? 10))));
        return {
          ...DEFAULT_SMC_CONFIG,
          ...parsed,
          showInternals: false,
          confluenceFilter: parsed.confluenceFilter ?? true,
          swingPoint: sp,
          swingLength: sp,
        };
      }
    } catch {}
    return DEFAULT_SMC_CONFIG;
  });

  const smcConfigRef = useRef<SmcIndicatorConfig>(smcConfig);
  smcConfigRef.current = smcConfig;

  const handleUpdateSmcConfig = useCallback((newConfig: SmcIndicatorConfig) => {
    setSmcConfig(newConfig);
    smcConfigRef.current = newConfig;
    try {
      localStorage.setItem('deriv_smc_indicator_config', JSON.stringify(newConfig));
    } catch {}
    // Immediately re-evaluate multi-market SMC analysis using the updated swing point
    Object.keys(marketCandlesRef.current).forEach((sym) => {
      const cList = marketCandlesRef.current[sym];
      if (cList && cList.length >= 10) {
        marketSmcRef.current[sym] = calculateSMC(cList, newConfig);
      }
    });
  }, []);

  // Active trade tracking, execution locking, and SMC execution refs
  const activeTradeRef = useRef<TradeRecord | null>(
    (() => {
      const now = Date.now();
      const isRunning = (t?: TradeRecord | null) =>
        Boolean(t && t.status === 'open' && t.contractId && (now - (t.purchaseTime || 0)) < 65000);
      const single = autoRecoveryStorage.loadActiveTrade();
      if (isRunning(single)) return single;
      const list = autoRecoveryStorage.loadActiveTrades();
      if (Array.isArray(list)) {
        const found = list.find(isRunning);
        if (found) return found;
      }
      const records = autoRecoveryStorage.loadTradeRecords();
      if (Array.isArray(records)) {
        const found = records.find(isRunning);
        if (found) return found;
      }
      return null;
    })()
  );
  const isTradePendingRef = useRef<boolean>(false);
  const isExecutingTradeRef = useRef<boolean>(false);
  const lastExecutedCandleMinuteRef = useRef<number>(0);
  const lastExecutedCandleEpochRef = useRef<number>(
    (() => {
      const now = Date.now();
      const checkTrade = (t?: TradeRecord | null) => {
        if (t && t.purchaseTime && (now - t.purchaseTime) < 65000 && t.status === 'open') {
          const curSec = Math.floor(now / 1000);
          return curSec - (curSec % 60);
        }
        return 0;
      };
      return checkTrade(autoRecoveryStorage.loadActiveTrade()) || 0;
    })()
  );
  const continuousCandleEpochTradedRef = useRef<Record<string, number>>({});
  const tradedStructureIdsRef = useRef<Set<string>>(new Set());
  const handledContractIdsRef = useRef<Set<number>>(new Set());
  const settledContractOutcomesRef = useRef<Map<number, 'won' | 'lost'>>(new Map());
  const derivOfficialSettledIdsRef = useRef<Set<number>>(new Set());
  const settlingVirtualContractsRef = useRef<Set<number>>(new Set());
  const pendingBrokerSettlementRef = useRef<Map<number, { symbol: string; expiresAt: number }>>(new Map());
  const pendingContinuousCandleRef = useRef<Record<string, { candleEpoch: number; createdAt: number }>>({});
  const deferredSmcReentryRef = useRef<Record<string, { direction: 'CALL' | 'PUT'; symbolName: string; createdAt: number }>>({});
  const triggerPostSettlementExecutionRef = useRef<(sym?: string) => void>(() => {});
  const isAwaitingBrokerSettlement = useCallback((sym?: string): boolean => {
    const now = Date.now();
    for (const [cid, entry] of pendingBrokerSettlementRef.current.entries()) {
      if (now >= entry.expiresAt || derivOfficialSettledIdsRef.current.has(cid)) {
        pendingBrokerSettlementRef.current.delete(cid);
      }
    }
    if (pendingBrokerSettlementRef.current.size === 0) return false;
    if (sym && individualMultiMarketEnabledRef.current) {
      for (const entry of pendingBrokerSettlementRef.current.values()) {
        if (entry.symbol === sym) return true;
      }
      return false;
    }
    return true;
  }, []);
  const preWinPhaseStateRef = useRef<
    Map<
      number,
      {
        cycleLossCount: number;
        currentPhase: number;
        isPausedAwaitingSignal: boolean;
        isInVirtualCount: boolean;
        virtualCountLosses: number;
        defaultModeLossCount: number;
        inModeLossCount: number;
        currentMode: number;
        modeFirstStake: number;
        modeAccumulatedLoss: number;
        isInModeShiftVirtual: boolean;
        modeShiftVirtualLosses: number;
        isInVirtualShift: boolean;
        virtualShiftRealLosses: number;
        virtualShiftLossCount: number;
        autopilotAccumulatedLoss?: number;
        autopilotRealLossStreak?: number;
        autopilotVirtualLossCount?: number;
        autopilotVirtualWinCount?: number;
        autopilotIsVirtual?: boolean;
        autopilotSessionPnl?: number;
      }
    >
  >(new Map());
  const preLossPhaseStateRef = useRef<
    Map<
      number,
      {
        currentMartingaleStep: number;
        accumulatedLoss: number;
        cycleLossCount: number;
        currentPhase: number;
        isPausedAwaitingSignal: boolean;
        defaultModeLossCount: number;
        inModeLossCount: number;
        currentMode: number;
        modeFirstStake: number;
        modeAccumulatedLoss: number;
        isInModeShiftVirtual: boolean;
        modeShiftVirtualLosses: number;
        isInVirtualShift: boolean;
        virtualShiftRealLosses: number;
        virtualShiftLossCount: number;
        autopilotAccumulatedLoss?: number;
        autopilotRealLossStreak?: number;
        autopilotVirtualLossCount?: number;
        autopilotVirtualWinCount?: number;
        autopilotIsVirtual?: boolean;
        autopilotSessionPnl?: number;
      }
    >
  >(new Map());
  const derivProfitAdjustedContractIdsRef = useRef<Set<number>>(new Set());
  const autoTraderStartTimeRef = useRef<number>(0);
  const autoTraderStartBalanceRef = useRef<number>(0);
  const autoTraderStartPnlOffsetRef = useRef<number>(autoRecoveryStorage.loadAutoTraderPnlBaseline());
  const autoTraderStartCandleEpochRef = useRef<number>(0);
  const pendingStructureBreakRef = useRef<{
    id: string;
    type: 'BOS' | 'CHoCH';
    direction: 'bullish' | 'bearish';
    level: number;
    candleEpoch: number;
    detectedTime: number;
    symbol?: string;
    symbolName?: string;
  } | null>(null);
  const minNextSignalCandleEpochRef = useRef<number>(0);

  // Pre-populate settledContractOutcomesRef and handledContractIdsRef from loaded tradeRecords
  useEffect(() => {
    tradeRecords.forEach((t) => {
      const cId = Number(t.contractId);
      if (!isNaN(cId) && cId > 0) {
        if (t.status === 'won' || t.status === 'lost') {
          settledContractOutcomesRef.current.set(cId, t.status);
          handledContractIdsRef.current.add(cId);
        }
      }
    });
  }, [tradeRecords]);

  // Multi-Market Trading & Scanner State & Persistence
  const [multiMarketEnabled, setMultiMarketEnabled] = useState<boolean>(() => {
    try {
      return localStorage.getItem('deriv_multi_market_enabled') === 'true';
    } catch {
      return false;
    }
  });

  const [selectedMarkets, setSelectedMarkets] = useState<string[]>(() => {
    try {
      const stored = localStorage.getItem('deriv_multi_market_symbols');
      if (stored) {
        const parsed = JSON.parse(stored);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      }
    } catch {}
    return ['R_10', 'R_25', 'R_50', 'R_75', 'R_100'];
  });

  const [marketScanStatus, setMarketScanStatus] = useState<Record<string, MultiMarketScanItem>>({});

  const multiMarketEnabledRef = useRef<boolean>(multiMarketEnabled);
  multiMarketEnabledRef.current = multiMarketEnabled;

  const selectedMarketsRef = useRef<string[]>(selectedMarkets);
  selectedMarketsRef.current = selectedMarkets;

  const marketCandlesRef = useRef<Record<string, CandleData[]>>({});
  const marketTicksRef = useRef<Record<string, MarketTick>>({});
  const marketTickReceivedAtRef = useRef<Record<string, number>>({});
  const marketSmcRef = useRef<Record<string, SmcAnalysisResult>>({});
  const marketPendingBreaksRef = useRef<
    Record<
      string,
      {
        id: string;
        type: 'BOS' | 'CHoCH';
        direction: 'bullish' | 'bearish';
        level: number;
        candleEpoch: number;
        detectedTime: number;
        symbol: string;
        symbolName: string;
      } | null
    >
  >({});

  // Recovery Mode Market Lock:
  // When trading multiple markets, if a trade is executed on a volatility and loses,
  // the bot locks strictly onto that volatility for its Martingale recovery sequence until a win
  // or until the post-loss pause target is reached.
  const [recoveryLockedMarket, setRecoveryLockedMarket] = useState<{ symbol: string; symbolName: string } | null>(() => {
    return persistedMartingale?.recoveryLockedMarket || null;
  });
  const recoveryLockedMarketRef = useRef<{ symbol: string; symbolName: string } | null>(null);
  recoveryLockedMarketRef.current = recoveryLockedMarket;

  // Track symbol that just triggered pause trade so the system prioritizes other pairs on subsequent signals
  const pausedFromMarketRef = useRef<string | null>(null);

  // Individual Multi-Market Trading: Independent Martingale per market & Concurrent Trades
  const [individualMultiMarketEnabled, setIndividualMultiMarketEnabled] = useState<boolean>(() => {
    try {
      const stored = localStorage.getItem('deriv_individual_multi_market_enabled');
      if (stored !== null) return stored === 'true';
    } catch {}
    return params.individualMultiMarketEnabled ?? false;
  });
  const individualMultiMarketEnabledRef = useRef<boolean>(individualMultiMarketEnabled);
  individualMultiMarketEnabledRef.current = individualMultiMarketEnabled;

  const [marketMartingaleStates, setMarketMartingaleStates] = useState<Record<string, MarketMartingaleState>>(() => {
    return autoRecoveryStorage.loadMarketMartingaleStates();
  });
  const marketMartingaleStatesRef = useRef<Record<string, MarketMartingaleState>>(marketMartingaleStates);
  marketMartingaleStatesRef.current = marketMartingaleStates;

  // Track per-market last executed candle epoch to prevent duplicate trade on same candle for same market,
  // while allowing concurrent trades across different markets
  const marketLastExecutedCandleEpochRef = useRef<Record<string, number>>(
    (() => {
      const epochs: Record<string, number> = {};
      const now = Date.now();
      const curSec = Math.floor(now / 1000);
      const curCandle = curSec - (curSec % 60);

      const checkTrade = (t?: TradeRecord | null) => {
        if (t && t.symbol && t.purchaseTime && (now - t.purchaseTime) < 65000 && t.status === 'open') {
          epochs[t.symbol] = curCandle;
        }
      };

      const saved = autoRecoveryStorage.loadActiveTrades();
      (saved || []).forEach(checkTrade);
      checkTrade(autoRecoveryStorage.loadActiveTrade());
      (autoRecoveryStorage.loadTradeRecords() || []).forEach(checkTrade);
      return epochs;
    })()
  );
  const marketMinNextSignalCandleEpochRef = useRef<Record<string, number>>({});
  const executingMarketsRef = useRef<Set<string>>(new Set());
  const pending59sReentryMarketsRef = useRef<Set<string>>(new Set());

  // Concurrent active trades map & state:
  // Reconstitute all running trades from active trades storage, single trade storage, and trade history
  const [activeTrades, setActiveTrades] = useState<TradeRecord[]>(() => {
    const list: TradeRecord[] = [];
    const now = Date.now();
    const isRunning = (t?: TradeRecord | null) =>
      Boolean(t && t.status === 'open' && t.contractId && (now - (t.purchaseTime || 0)) < 65000);

    const savedList = autoRecoveryStorage.loadActiveTrades();
    if (Array.isArray(savedList)) {
      savedList.forEach((t) => {
        if (isRunning(t) && !list.some((x) => x.contractId === t.contractId)) list.push(t);
      });
    }
    const single = autoRecoveryStorage.loadActiveTrade();
    if (single && isRunning(single) && !list.some((x) => x.contractId === single.contractId)) {
      list.push(single);
    }
    const records = autoRecoveryStorage.loadTradeRecords();
    if (Array.isArray(records)) {
      records.forEach((t) => {
        if (isRunning(t) && !list.some((x) => x.contractId === t.contractId)) list.push(t);
      });
    }
    return list;
  });

  const activeTradesRef = useRef<Map<string, TradeRecord>>(
    new Map(
      (() => {
        const list: [string, TradeRecord][] = [];
        const now = Date.now();
        const isRunning = (t?: TradeRecord | null) =>
          Boolean(t && t.status === 'open' && t.contractId && t.symbol && (now - (t.purchaseTime || 0)) < 65000);

        const savedList = autoRecoveryStorage.loadActiveTrades();
        if (Array.isArray(savedList)) {
          savedList.forEach((t) => {
            if (isRunning(t) && !list.some(([sym]) => sym === t.symbol)) list.push([t.symbol!, t]);
          });
        }
        const single = autoRecoveryStorage.loadActiveTrade();
        if (single && isRunning(single) && !list.some(([sym]) => sym === single.symbol)) {
          list.push([single.symbol!, single]);
        }
        const records = autoRecoveryStorage.loadTradeRecords();
        if (Array.isArray(records)) {
          records.forEach((t) => {
            if (isRunning(t) && !list.some(([sym]) => sym === t.symbol)) list.push([t.symbol!, t]);
          });
        }
        return list;
      })()
    )
  );

  // Keep activeTradeRef and activeTrades synchronized, and automatically persist running trades
  useEffect(() => {
    activeTradesRef.current.clear();
    activeTrades.forEach((t) => {
      if (t.symbol) {
        activeTradesRef.current.set(t.symbol, t);
      }
    });
    activeTradeRef.current = activeTrades.length > 0 ? activeTrades[0] : null;
    autoRecoveryStorage.saveActiveTrades(activeTrades);
  }, [activeTrades]);

  const handleToggleIndividualMultiMarket = useCallback((enabled: boolean) => {
    setIndividualMultiMarketEnabled(enabled);
    individualMultiMarketEnabledRef.current = enabled;
    try {
      localStorage.setItem('deriv_individual_multi_market_enabled', String(enabled));
    } catch {}
    setParams((prev) => {
      const updated = { ...prev, individualMultiMarketEnabled: enabled };
      autoRecoveryStorage.saveTradingParams(updated);
      return updated;
    });
  }, []);

  const handleResetAllMarketMartingales = useCallback(() => {
    setMarketMartingaleStates({});
    marketMartingaleStatesRef.current = {};
    marketMinNextSignalCandleEpochRef.current = {};
    marketLastExecutedCandleEpochRef.current = {};
    autoRecoveryStorage.clearMarketMartingaleStates();
    setBotStatusMessage('All Individual Market Martingales reset to base stake ($' + paramsRef.current.stake.toFixed(2) + ').');
  }, []);

  // Credit from a previous trade that was locally settled as loss, but confirmed as WIN by Deriv while next trade was running
  const correctedWinCreditRef = useRef<number>(0);

  const executeTradeRef = useRef<
    (
      contractTypeToTrade?: 'CALL' | 'PUT' | 'DIGITEVEN' | 'DIGITODD',
      overrideStake?: number,
      associatedStructureId?: string,
      overrideSymbol?: string,
      overrideSymbolName?: string
    ) => Promise<void>
  >(async () => {});
  const evaluateAndTriggerAutoStrategyRef = useRef<() => void>(() => {});
  const checkAndExecuteSmcBreakRef = useRef<(smc?: SmcAnalysisResult | null) => void>(() => {});
  const continuousDirectionRef = useRef<Record<string, 'CALL' | 'PUT'>>({});
  const checkAndExecuteContinuousTradeRef = useRef<(smc?: SmcAnalysisResult | null) => void>(() => {});
  const handleConnectRef = useRef<
    (tokenToUse: string, requestedAppId: string, preferredAccountId?: string, preferVirtual?: boolean) => Promise<void>
  >(async () => {});

  // Active session authentication & explicit logout flag in memory
  const sessionAuthRef = useRef<{ token: string } | null>(null);
  const isLoggedOutRef = useRef<boolean>(!autoRecoveryStorage.loadActiveSession());

  // Auto-sync trading parameters, strategy, trade history & Martingale state
  useEffect(() => {
    autoRecoveryStorage.saveTradingParams(params);
  }, [params]);

  useEffect(() => {
    autoRecoveryStorage.saveStrategyId(selectedStrategy.id);
  }, [selectedStrategy]);

  useEffect(() => {
    autoRecoveryStorage.saveTradeRecords(tradeRecords);
    const activeAccId = accountRef.current?.loginid || account?.loginid;
    if (activeAccId) {
      autoRecoveryStorage.saveAccountTradeRecords(activeAccId, tradeRecords);
    }
  }, [tradeRecords, account?.loginid]);

  // Keep active session (selected Real/Demo accountId, isVirtual, balance, currency) synchronized across reloads
  useEffect(() => {
    if (connectionState === 'authorized' && account?.loginid && sessionAuthRef.current?.token && !isLoggedOutRef.current) {
      autoRecoveryStorage.saveActiveSession({
        token: sessionAuthRef.current.token,
        appId: account.appId || appId,
        accountId: account.loginid,
        isVirtual: Boolean(account.isVirtual),
        balance: currentBalance,
        currency: currency || account.currency || 'USD',
        fullname: account.fullname,
      });
    }
  }, [connectionState, account?.loginid, account?.isVirtual, account?.appId, account?.currency, account?.fullname, currentBalance, currency, appId]);

  useEffect(() => {
    if (currentMode > maxModeReachedRef.current) {
      maxModeReachedRef.current = currentMode;
      setMaxModeReached(currentMode);
    }
  }, [currentMode]);

  useEffect(() => {
    autoRecoveryStorage.saveMartingaleState({
      currentMartingaleStep,
      cycleLossCount,
      isPausedAwaitingSignal,
      recoveryLockedMarket,
      startingBalance,
      accumulatedLoss,
      currentPhase,
      currentMode,
      maxModeReached,
      defaultModeLossCount,
      inModeLossCount,
      modeFirstStake,
      modeAccumulatedLoss,
      isInVirtualHook,
      virtualHookLossCount,
      isInVirtualShift,
      virtualShiftRealLosses,
      virtualShiftLossCount,
      isInVirtualSwitch,
      currentVirtualSwitchStage,
      virtualSwitchStageProfit,
      virtualSwitchLossCount,
      realConsecutiveLosses,
      isInVirtualCount,
      virtualCountLosses,
      isInModeShiftVirtual,
      modeShiftVirtualLosses,
    });
  }, [
    currentMartingaleStep,
    cycleLossCount,
    isPausedAwaitingSignal,
    recoveryLockedMarket,
    startingBalance,
    accumulatedLoss,
    currentPhase,
    currentMode,
    maxModeReached,
    defaultModeLossCount,
    inModeLossCount,
    modeFirstStake,
    modeAccumulatedLoss,
    isInVirtualHook,
    virtualHookLossCount,
    isInVirtualShift,
    virtualShiftRealLosses,
    virtualShiftLossCount,
    isInVirtualSwitch,
    currentVirtualSwitchStage,
    virtualSwitchStageProfit,
    virtualSwitchLossCount,
    realConsecutiveLosses,
    isInVirtualCount,
    virtualCountLosses,
    isInModeShiftVirtual,
    modeShiftVirtualLosses,
  ]);

  useEffect(() => {
    autoRecoveryStorage.saveAutoTradingState(isAutoTrading);
    if (isAutoTrading) {
      if (autoTraderStartedAtRef.current === null) {
        const nowMs = Date.now();
        autoTraderStartedAtRef.current = nowMs;
        setAutoTraderStartedAt(nowMs);
        setAutoTraderStoppedElapsedMs(null);
        autoRecoveryStorage.saveAutoTraderTimer(nowMs, null);
      }
    } else if (autoTraderStartedAtRef.current !== null) {
      const elapsed = Math.max(0, Date.now() - autoTraderStartedAtRef.current);
      autoTraderStartedAtRef.current = null;
      setAutoTraderStartedAt(null);
      setAutoTraderStoppedElapsedMs(elapsed);
      autoRecoveryStorage.saveAutoTraderTimer(null, elapsed);
    }
  }, [isAutoTrading]);

  const getSettledAccountBalanceRef = useCallback((): number => {
    const openRealStake = tradeRecordsRef.current
      .filter((t) => t.status === 'open' && !isVirtualRecord(t))
      .reduce((sum, t) => sum + (typeof t.stake === 'number' ? t.stake : 0), 0);
    const rawBal = Number(currentBalanceRef.current) || 0;
    return rawBal > 0 ? Number((rawBal + openRealStake).toFixed(2)) : 0;
  }, []);

  const getLiveAutopilotPlan = useCallback((balanceOverride?: number): AutopilotPlan => {
    const p = paramsRef.current;
    const availBal = typeof balanceOverride === 'number' ? balanceOverride : getSettledAccountBalanceRef();
    return calculateAutopilotPlan({
      riskAmount: Number(p.autopilotRiskAmount ?? 0),
      accountBalance: availBal,
      accumulatedLoss: autopilotAccumulatedLossRef.current,
      realLossStreak: autopilotRealLossStreakRef.current,
      virtualLossCount: autopilotVirtualLossCountRef.current,
      virtualWinCount: autopilotVirtualWinCountRef.current,
      isVirtual: autopilotIsVirtualRef.current,
      sessionPnl: autopilotSessionPnlRef.current,
      payoutPercent: p.autoMartingalePayoutPercent || 83,
    });
  }, [getSettledAccountBalanceRef]);

  // Calculate current stake according to loss recovery (covering all unrecovered and corrected losses) or standard Martingale
  const calculateCurrentStake = useCallback((stepOverride?: number, lossOverride?: number, symbolOverride?: string): number => {
    const p = paramsRef.current;
    if (p.autopilotEnabled) {
      const plan = getLiveAutopilotPlan();
      return Math.max(0.35, Number((plan.nextStake > 0 ? plan.nextStake : plan.baseStake).toFixed(2)));
    }
    const base = p.stake;
    const step = typeof stepOverride === 'number' ? stepOverride : currentMartingaleStepRef.current;

    // When inside Virtual Hook, Virtual Shift, Virtual Switch, Virtual Count, or Mode-Shift Virtual mode, use default flat virtual stake
    const isHookActive = Boolean(p.virtualHookEnabled) && isInVirtualHookRef.current;
    const isShiftActive = Boolean(p.virtualShiftEnabled) && isInVirtualShiftRef.current;
    const isSwitchActive = Boolean(p.virtualSwitchEnabled) && isInVirtualSwitchRef.current;
    const isCountActive = Boolean(p.virtualCountEnabled) && isInVirtualCountRef.current;
    const isModeShiftVirtualActive =
      Boolean(p.inInterModeEnabled && p.inInterModeVirtualCountEnabled) &&
      isInModeShiftVirtualRef.current &&
      currentModeRef.current >= 1;

    if (isHookActive || isShiftActive || isSwitchActive || isCountActive || isModeShiftVirtualActive) {
      return Number((p.stake ?? 0.35).toFixed(2));
    }

    // Payout rate on Deriv (standard Rise/Fall is 83%, or user-configured autoMartingalePayoutPercent)
    const payoutPercent = p.autoMartingalePayoutPercent || 83;
    const payoutRate = payoutPercent / 100;

    // Check recent trade history cycle loss for real trades:
    const records = tradeRecordsRef.current.length > 0 ? tradeRecordsRef.current : autoRecoveryStorage.loadTradeRecords();
    const { totalLoss: currentCycleLoss, consecutiveCount } = calculateConsecutiveCycleLoss(records);

    const activeSeqLoss = Math.max(modeAccumulatedLossRef.current, accumulatedLossRef.current);
    const isInActiveInterModeRecovery =
      Boolean(p.inInterModeEnabled) &&
      activeSeqLoss > 0.01;

    // If stepOverride and lossOverride are not explicitly passed:
    // When consecutiveCount === 0 (or most recent real trade was a WIN), there is NO Martingale to apply
    // UNLESS we are actively recovering sequence loss inside In/Inter-Mode (Mode 0 partial recovery or Mode 1..10)!
    if (typeof stepOverride !== 'number' && typeof lossOverride !== 'number') {
      if (!isInActiveInterModeRecovery && (consecutiveCount === 0 || currentCycleLoss <= 0)) {
        currentMartingaleStepRef.current = 0;
        accumulatedLossRef.current = 0;
        defaultModeLossCountRef.current = 0;
        return Number(base.toFixed(2));
      }
    }

    // Check pending settlement corrected loss items ONLY if there is an active unrecovered cycle loss
    const pendingLossList = (
      (consecutiveCount > 0 && currentCycleLoss > 0)
        ? (
            (correctedLossItemsRef.current && correctedLossItemsRef.current.length > 0)
              ? correctedLossItemsRef.current
              : (autoRecoveryStorage.loadCorrectedLossItems() || [])
          ).filter((item) => item.status === 'pending_recovery')
        : []
    );

    let pendingCorrectedRecoveryStake = 0;
    let totalPendingCorrectedLoss = 0;
    if (pendingLossList.length > 0) {
      totalPendingCorrectedLoss = pendingLossList.reduce((acc, curr) => {
        const { totalLoss } = calculateConsecutiveCycleLoss(records, curr.contractId);
        return acc + Math.max(curr.lossAmount || 0, totalLoss);
      }, 0);

      const maxItemStake = pendingLossList.reduce((max, item) => Math.max(max, item.recoveryStake || 0), 0);
      const calculatedRecoveryStake = Math.ceil((totalPendingCorrectedLoss / payoutRate) * 100) / 100;
      pendingCorrectedRecoveryStake = Math.max(maxItemStake, calculatedRecoveryStake);
    }

    // INDIVIDUAL MULTI-MARKET MARTINGALE:
    // When enabled (and In-Mode & Steps is NOT overriding it), calculate stake based on this market's independent sequence
    if (individualMultiMarketEnabledRef.current && !p.inInterModeEnabled && symbolOverride) {
      const mState = marketMartingaleStatesRef.current[symbolOverride];
      const mStep = typeof stepOverride === 'number' ? stepOverride : (mState?.currentMartingaleStep ?? 0);
      const mLoss = typeof lossOverride === 'number' ? lossOverride : (mState?.accumulatedLoss ?? 0);

      // If no loss or steps for this market, return base stake immediately
      if (mLoss <= 0 && mStep <= 0) {
        return Number(base.toFixed(2));
      }

      let indivStake = base;
      if (mLoss > 0) {
        const requiredRecoveryStake = Math.ceil((mLoss / payoutRate) * 100) / 100;
        if (!p.autoMartingaleEnabled && mStep > 0) {
          const factor = Math.max(1.05, p.multiplier);
          const rawMultiplier = Math.pow(factor, mStep);
          const multiplierStake = Number((base * rawMultiplier).toFixed(2));
          indivStake = Math.max(multiplierStake, requiredRecoveryStake);
        } else {
          indivStake = Math.max(Number(base.toFixed(2)), requiredRecoveryStake);
        }
      } else if (mStep > 0) {
        const factor = Math.max(1.05, p.multiplier);
        const rawMultiplier = Math.pow(factor, mStep);
        indivStake = Number((base * rawMultiplier).toFixed(2));
      } else {
        indivStake = Number(base.toFixed(2));
      }

      if (pendingCorrectedRecoveryStake > 0 && consecutiveCount > 0) {
        return Math.max(indivStake, pendingCorrectedRecoveryStake);
      }

      return indivStake;
    }

    // Check In-Mode & Steps Martingale:
    if (p.inInterModeEnabled) {
      const mode = currentModeRef.current;
      if (mode >= 1 && mode <= 10) {
        if (activeSeqLoss <= 0.01 && consecutiveCount === 0) {
          return Number(base.toFixed(2));
        }

        const modes = normalizeModesConfig(p.modesConfig);
        const modeConfig = modes[mode - 1];
        const inMultiplier = modeConfig.inModeMartingale || 1.4;
        const modeSteps = Math.max(1, Math.round(modeConfig.steps || 5));

        // Mode 1st stake is calculated from accumulated loss divided by configured Steps at Deriv payout %
        const effectiveModeSeqLoss = Math.max(activeSeqLoss, currentCycleLoss, totalPendingCorrectedLoss);
        const fallbackStepStake = calculateStepFirstStake(
          effectiveModeSeqLoss,
          modeSteps,
          p.autoMartingalePayoutPercent || 83
        );
        const initialModeStake = modeFirstStakeRef.current > 0
          ? modeFirstStakeRef.current
          : fallbackStepStake;

        // If the remaining unrecovered loss is smaller than what the planned Mode stake
        // would risk, auto-reduce to the exact Deriv payout recovery stake (min $0.35).
        const singleWinRecoveryStake = Math.max(
          0.35,
          Math.ceil((effectiveModeSeqLoss / payoutRate - 1e-9) * 100) / 100
        );

        const inLoss = inModeLossCountRef.current;
        if (inLoss <= 0) {
          return Math.max(0.35, Math.min(initialModeStake, singleWinRecoveryStake));
        }

        // Apply In-Mode Martingale sequentially on losses within this mode
        let inModeStake = initialModeStake;
        for (let i = 0; i < inLoss; i++) {
          inModeStake = roundInInterStake(inModeStake * inMultiplier);
        }
        return Math.max(0.35, Math.min(inModeStake, singleWinRecoveryStake));
      }
    }

    // Total loss that must be recovered on the next win
    const lossToRecover = typeof lossOverride === 'number'
      ? lossOverride
      : (isInActiveInterModeRecovery
          ? Math.max(activeSeqLoss, currentCycleLoss, totalPendingCorrectedLoss)
          : (consecutiveCount > 0 ? Math.max(accumulatedLossRef.current, currentCycleLoss, totalPendingCorrectedLoss) : 0));

    // When there is an unrecovered loss verified from loss sequence:
    // Calculate the exact stake that guarantees full loss recovery on a win:
    // Profit = stake * payoutRate. To recover loss: stake * payoutRate >= lossToRecover
    if (lossToRecover > 0 || (pendingCorrectedRecoveryStake > 0 && consecutiveCount > 0)) {
      const calculatedRecoveryStake = lossToRecover > 0 ? Math.ceil((lossToRecover / payoutRate) * 100) / 100 : 0;
      const requiredRecoveryStake = Math.max(pendingCorrectedRecoveryStake, calculatedRecoveryStake);

      // In multiplier mode without a pending corrected loss, check if standard multiplier stake is higher:
      if (!p.autoMartingaleEnabled && pendingLossList.length === 0 && step > 0) {
        const factor = Math.max(1.05, p.multiplier);
        const rawMultiplier = Math.pow(factor, step);
        const multiplierStake = Number((base * rawMultiplier).toFixed(2));
        return Math.max(multiplierStake, requiredRecoveryStake);
      }

      return Math.max(Number(base.toFixed(2)), requiredRecoveryStake);
    }

    if (step === 0 || consecutiveCount === 0) return Number(base.toFixed(2));

    const factor = Math.max(1.05, p.multiplier);
    const rawMultiplier = Math.pow(factor, step);
    return Math.max(0.35, Number((base * rawMultiplier).toFixed(2)));
  }, []);

  // Helper to reliably detect virtual trades (Virtual Hook, Virtual Switch, Virtual Count)
  // Simulated virtual contracts have IDs starting with 'VIRTUAL-' or isVirtualTrade: true
  // Strictly returns false if no virtual feature is enabled, ensuring straight trading on account
  const isTradeRecordVirtual = useCallback((t: TradeRecord): boolean => {
    if (!t) return false;
    const p = paramsRef.current;
    const isVirtualSystemActive = Boolean(
      p.autopilotEnabled ||
      p.virtualHookEnabled ||
      p.virtualShiftEnabled ||
      p.virtualSwitchEnabled ||
      p.virtualCountEnabled ||
      (p.inInterModeEnabled && p.inInterModeVirtualCountEnabled)
    );
    if (!isVirtualSystemActive) return false;
    if (t.isVirtualTrade === true) return true;
    if (typeof t.id === 'string' && t.id.startsWith('VIRTUAL-')) return true;
    if (String(t.contractId).startsWith('VIRTUAL-')) return true;
    return false;
  }, []);

  // Derived balance statistics
  // Calculate total stake currently committed to active, open REAL contracts (virtual trades do not affect real balance)
  const activeOpenStake = tradeRecords
    .filter((t) => t.status === 'open' && !isTradeRecordVirtual(t))
    .reduce((sum, t) => sum + (typeof t.stake === 'number' ? t.stake : 0), 0);

  // Settled real trades (real account trades only: virtual trades do not affect real PnL, broker balance, or win/loss counts)
  const settledRealTrades = tradeRecords.filter(
    (t) => (t.status === 'won' || t.status === 'lost') && !isTradeRecordVirtual(t)
  );
  const wonTrades = settledRealTrades.filter((t) => t.status === 'won').length;
  const lostTrades = settledRealTrades.filter((t) => t.status === 'lost').length;
  const totalTrades = wonTrades + lostTrades;
  const winRate = totalTrades > 0 ? (wonTrades / totalTrades) * 100 : 0;

  // Real Account Gross Profit & Gross Loss details
  const grossProfit = Number(
    settledRealTrades
      .filter((t) => t.status === 'won')
      .reduce((sum, t) => sum + Math.max(0, getTradeProfit(t)), 0)
      .toFixed(2)
  );

  const grossLoss = Number(
    settledRealTrades
      .filter((t) => t.status === 'lost')
      .reduce((sum, t) => sum + Math.abs(getTradeProfit(t)), 0)
      .toFixed(2)
  );

  // Cumulative Net Profit / Loss directly from all settled REAL contracts in trade history:
  const tradesCumulativeProfit = Number((grossProfit - grossLoss).toFixed(2));
  const netProfitLoss = settledRealTrades.length > 0 ? tradesCumulativeProfit : 0;

  // Virtual Trades statistics for detailed tracking
  const settledVirtualTrades = tradeRecords.filter(
    (t) => (t.status === 'won' || t.status === 'lost') && isTradeRecordVirtual(t)
  );
  const virtualWonTrades = settledVirtualTrades.filter((t) => t.status === 'won').length;
  const virtualLostTrades = settledVirtualTrades.filter((t) => t.status === 'lost').length;
  const virtualTotalTrades = virtualWonTrades + virtualLostTrades;
  const virtualWinRate = virtualTotalTrades > 0 ? (virtualWonTrades / virtualTotalTrades) * 100 : 0;
  const virtualGrossProfit = Number(
    settledVirtualTrades
      .filter((t) => t.status === 'won')
      .reduce((sum, t) => sum + Math.max(0, getTradeProfit(t)), 0)
      .toFixed(2)
  );
  const virtualGrossLoss = Number(
    settledVirtualTrades
      .filter((t) => t.status === 'lost')
      .reduce((sum, t) => sum + Math.abs(getTradeProfit(t)), 0)
      .toFixed(2)
  );
  const virtualNetProfitLoss = Number((virtualGrossProfit - virtualGrossLoss).toFixed(2));

  // Settled current balance:
  // When a real contract is opened, broker balances deduct the active stake while the trade is running.
  // We offset activeOpenStake so that open trades do NOT artificially lower the current balance or trigger premature negative PnL.
  // Virtual hook trades never alter broker balance.
  const settledCurrentBalance = currentBalance > 0
    ? Number((currentBalance + activeOpenStake).toFixed(2))
    : 0;

  // Stable Starting Balance:
  // Anchored to startingBalance established at login or session reset.
  const resolvedStartingBalance = startingBalance > 0
    ? startingBalance
    : (settledCurrentBalance > 0
      ? (settledRealTrades.length > 0 ? Math.max(0, Number((settledCurrentBalance - netProfitLoss).toFixed(2))) : settledCurrentBalance)
      : 0);

  const netProfitLossPercentage = resolvedStartingBalance > 0 && netProfitLoss !== 0
    ? Number(((netProfitLoss / resolvedStartingBalance) * 100).toFixed(2))
    : 0;

  const balanceStats: BalanceStats = {
    startingBalance: resolvedStartingBalance,
    currentBalance: settledCurrentBalance > 0 ? settledCurrentBalance : currentBalance,
    netProfitLoss,
    netProfitLossPercentage,
    grossProfit,
    grossLoss,
    totalTrades,
    wonTrades,
    lostTrades,
    winRate: Number(winRate.toFixed(1)),
    virtualStats: {
      totalTrades: virtualTotalTrades,
      wonTrades: virtualWonTrades,
      lostTrades: virtualLostTrades,
      winRate: Number(virtualWinRate.toFixed(1)),
      grossProfit: virtualGrossProfit,
      grossLoss: virtualGrossLoss,
      netProfitLoss: virtualNetProfitLoss,
    },
  };

  // Direct client-side broker trade execution (executes trades reliably directly against Deriv API & WebSocket gateways)
  const executeBrokerTradeDirectly = useCallback(
    async (tradeParams: {
      token: string;
      accountId: string;
      appId: string;
      symbol: string;
      contractType: string;
      stake: number;
      currency?: string;
      duration?: number;
      durationUnit?: string;
    }): Promise<{ proposal: any; buy: any }> => {
      const {
        token,
        accountId,
        appId: reqAppId,
        symbol,
        contractType,
        stake,
        currency = 'USD',
        duration = 1,
        durationUnit = 'm',
      } = tradeParams;

      let lastBrokerError = '';

      // 1. If active derivWs socket is already connected and open, try instant proposal & buy
      try {
        const directWsRes = await derivWs.requestProposalAndBuy({
          symbol,
          contractType,
          amount: stake,
          currency,
          duration,
          durationUnit,
          timeoutMs: 4500,
        });
        if (directWsRes?.buy?.buy?.contract_id) {
          return directWsRes;
        }
      } catch (wsErr: any) {
        lastBrokerError = wsErr?.message || '';
        console.warn('[Direct derivWs Order Notice]:', wsErr?.message);
      }

      // 2. If PAT token and account ID present, try fresh direct Deriv Options OTP session
      if (token.startsWith('pat_') && accountId) {
        const candidates = [reqAppId, '33IM5dIMuFaBupAhk042L', '1089'].filter(Boolean) as string[];
        let otpWsUrl: string | null = null;

        for (const patApp of candidates) {
          try {
            const otpRes = await fetch(
              `https://api.derivws.com/trading/v1/options/accounts/${encodeURIComponent(accountId)}/otp`,
              {
                method: 'POST',
                headers: {
                  Authorization: `Bearer ${token}`,
                  'Deriv-App-ID': patApp,
                  'Content-Type': 'application/json',
                },
              }
            );
            if (otpRes.ok) {
              const otpJson = await otpRes.json();
              const url = otpJson?.data?.url || otpJson?.url;
              if (url) {
                otpWsUrl = url;
                break;
              }
            } else {
              const errTxt = await otpRes.text();
              try {
                const j = JSON.parse(errTxt);
                if (j?.message || j?.error) lastBrokerError = j.message || j.error;
              } catch {}
            }
          } catch (e: any) {
            lastBrokerError = e?.message || '';
          }
        }

        if (otpWsUrl) {
          try {
            const otpTradeResult = await new Promise<{ proposal: any; buy: any }>((resolve, reject) => {
              const socket = new WebSocket(otpWsUrl!);
              let proposalData: any = null;
              const timer = setTimeout(() => {
                try { socket.close(); } catch {}
                reject(new Error('Deriv Options OTP order timed out after 7s'));
              }, 7000);

              socket.onopen = () => {
                socket.send(
                  JSON.stringify({
                    proposal: 1,
                    underlying_symbol: symbol,
                    contract_type: contractType,
                    currency,
                    amount: stake,
                    basis: 'stake',
                    duration,
                    duration_unit: durationUnit,
                    req_id: 881,
                  })
                );
              };

              socket.onmessage = (event) => {
                try {
                  const msg = JSON.parse(event.data);
                  if (msg.req_id === 881) {
                    if (msg.error) {
                      clearTimeout(timer);
                      try { socket.close(); } catch {}
                      reject(new Error(msg.error.message || 'Deriv proposal rejected'));
                      return;
                    }
                    if (msg.proposal?.id) {
                      proposalData = msg;
                      socket.send(
                        JSON.stringify({
                          buy: msg.proposal.id,
                          price: Math.max(stake, Number(msg.proposal.ask_price || 0)),
                          req_id: 882,
                        })
                      );
                    }
                  } else if (msg.req_id === 882) {
                    clearTimeout(timer);
                    try { socket.close(); } catch {}
                    if (msg.error) {
                      reject(new Error(msg.error.message || 'Deriv purchase rejected'));
                    } else if (msg.buy?.contract_id) {
                      resolve({ proposal: proposalData, buy: msg });
                    } else {
                      reject(new Error('Contract ID missing in buy confirmation'));
                    }
                  }
                } catch {
                  // ignore
                }
              };

              socket.onerror = () => {
                clearTimeout(timer);
                reject(new Error('Options OTP socket connection error'));
              };
            });

            if (otpTradeResult?.buy?.buy?.contract_id) {
              return otpTradeResult;
            }
          } catch (otpSockErr: any) {
            lastBrokerError = otpSockErr?.message || lastBrokerError;
            console.warn('[Direct Broker OTP Error]:', otpSockErr?.message);
          }
        }
      }

      // 3. Fallback: Direct standard Deriv WebSocket gateway execution
      const endpoints = [
        `wss://ws.derivws.com/websockets/v3?app_id=1089&l=EN&brand=deriv`,
        `wss://ws.binaryws.com/websockets/v3?app_id=1089&l=EN&brand=deriv`,
      ];

      for (const wsEndpoint of endpoints) {
        try {
          const directResult = await new Promise<{ proposal: any; buy: any }>((resolve, reject) => {
            const socket = new WebSocket(wsEndpoint);
            let proposalData: any = null;
            const timer = setTimeout(() => {
              try { socket.close(); } catch {}
              reject(new Error('Deriv WebSocket order timed out after 6s'));
            }, 6000);

            socket.onopen = () => {
              socket.send(JSON.stringify({ authorize: token, req_id: 991 }));
            };

            socket.onmessage = (event) => {
              try {
                const msg = JSON.parse(event.data);
                if (msg.req_id === 991) {
                  if (msg.error) {
                    clearTimeout(timer);
                    try { socket.close(); } catch {}
                    reject(new Error(msg.error.message || 'Broker authorization failed'));
                    return;
                  }
                  // Authorized, send proposal
                  socket.send(
                    JSON.stringify({
                      proposal: 1,
                      symbol: symbol,
                      contract_type: contractType,
                      currency,
                      amount: stake,
                      basis: 'stake',
                      duration,
                      duration_unit: durationUnit,
                      req_id: 992,
                    })
                  );
                } else if (msg.req_id === 992) {
                  if (msg.error) {
                    clearTimeout(timer);
                    try { socket.close(); } catch {}
                    reject(new Error(msg.error.message || 'Deriv proposal rejected'));
                    return;
                  }
                  if (msg.proposal?.id) {
                    proposalData = msg;
                    socket.send(
                      JSON.stringify({
                        buy: msg.proposal.id,
                        price: Math.max(stake, Number(msg.proposal.ask_price || 0)),
                        req_id: 993,
                      })
                    );
                  }
                } else if (msg.req_id === 993) {
                  clearTimeout(timer);
                  try { socket.close(); } catch {}
                  if (msg.error) {
                    reject(new Error(msg.error.message || 'Deriv purchase rejected'));
                  } else if (msg.buy?.contract_id) {
                    resolve({ proposal: proposalData, buy: msg });
                  } else {
                    reject(new Error('Contract ID missing in buy confirmation'));
                  }
                }
              } catch {
                // ignore
              }
            };

            socket.onerror = () => {
              clearTimeout(timer);
              reject(new Error('Broker WebSocket connection error'));
            };
          });

          if (directResult?.buy?.buy?.contract_id) {
            return directResult;
          }
        } catch (wsAttemptErr: any) {
          lastBrokerError = wsAttemptErr?.message || lastBrokerError;
          console.warn('[Direct Broker WS Error]:', wsAttemptErr?.message);
        }
      }

      throw new Error(lastBrokerError || 'Trade order could not be placed. Please check broker connection or token permissions.');
    },
    []
  );

  const computeRealCumulativePnl = useCallback((records: TradeRecord[]): number => {
    const completedReal = records.filter(
      (t) => (t.status === 'won' || t.status === 'lost') && !isVirtualRecord(t)
    );
    return Number(
      completedReal
        .reduce((sum, t) => sum + getTradeProfit(t), 0)
        .toFixed(2)
    );
  }, []);

  const checkTakeProfitAndStopLoss = useCallback((recordsSnapshot: TradeRecord[]): boolean => {
    const p = paramsRef.current;
    const cumulativeRealPnl = computeRealCumulativePnl(recordsSnapshot);
    const sessionPnl = Number((cumulativeRealPnl - (autoTraderStartPnlOffsetRef.current || 0)).toFixed(2));
    const userTp = Number(p.takeProfit);
    const userSl = Number(p.stopLoss);

    if (!isNaN(userTp) && userTp > 0 && sessionPnl >= userTp) {
      setIsAutoTrading(false);
      isAutoTradingRef.current = false;
      autoRecoveryStorage.saveAutoTradingState(false);
      setBotStatusMessage(
        `TARGET ACHIEVED: Take profit target of +$${userTp.toFixed(2)} reached (Session P&L: +$${sessionPnl.toFixed(2)})! Bot stopped.`
      );
      return true;
    }

    if (p.autopilotEnabled) {
      const plan = getLiveAutopilotPlan();
      const riskBudget = Math.max(0, Number(p.autopilotRiskAmount || 0));
      if (plan.remainingBudget < 0.35 || (riskBudget > 0 && autopilotSessionPnlRef.current <= -riskBudget)) {
        setIsAutoTrading(false);
        isAutoTradingRef.current = false;
        autoRecoveryStorage.saveAutoTradingState(false);
        setBotStatusMessage(
          `AUTOPILOT BUDGET GUARD: Risk capital limit ($${riskBudget.toFixed(2)}) protected (Autopilot P&L: ${
            autopilotSessionPnlRef.current >= 0 ? '+' : '-'
          }$${Math.abs(autopilotSessionPnlRef.current).toFixed(2)}). Bot stopped safely.`
        );
        return true;
      }
      return false;
    }

    if (!isNaN(userSl) && userSl > 0 && sessionPnl <= -userSl) {
      setIsAutoTrading(false);
      isAutoTradingRef.current = false;
      autoRecoveryStorage.saveAutoTradingState(false);
      setBotStatusMessage(
        `RISK GUARD: Stop loss threshold of -$${userSl.toFixed(2)} reached (Session P&L: -$${Math.abs(sessionPnl).toFixed(2)})! Capital preserved. Bot stopped.`
      );
      return true;
    }

    return false;
  }, [computeRealCumulativePnl, getLiveAutopilotPlan]);

  // Compute exact Unix second when a running trade must settle:
  // Uses the user-selected Trade Expiry in minutes (N min -> settles at (N-1)m 59s):
  // - 1 min -> 59s, 2 min -> 1m 59s (119s), 3 min -> 2m 59s (179s), etc.
  // Under Continuous Trade & SMC Break of Structure / CHoCH:
  // - Strictly executes and settles at candle timer :59s:
  //   - Entered at :58s or :59s -> settles at candleEpoch + (expiryMin + 1) * 60 - 1 (next candle's :59s)
  //   - Entered at :00s..:57s (any earlier second) -> settles at candleEpoch + expiryMin * 60 - 1 (:59s of current candle)
  const getTradeTargetSettleSec = useCallback((t: TradeRecord): number => {
    const pMs = t.purchaseTime && t.purchaseTime > 0 ? t.purchaseTime : Date.now();
    const pSec = Math.floor(pMs / 1000);
    const expiryMin = Math.max(1, Math.round(t.durationMinutes ?? paramsRef.current.duration ?? 1));
    if (
      selectedStrategyRef.current.id === 'continuous_trade' ||
      selectedStrategyRef.current.id === 'smc_structure_confluence'
    ) {
      const secInCandle = pSec % 60;
      const candleEpoch = pSec - secInCandle;
      if (secInCandle >= 58) return candleEpoch + (expiryMin + 1) * 60 - 1;
      return candleEpoch + expiryMin * 60 - 1;
    }
    return pSec + expiryMin * 60 - 1;
  }, []);

  // Execute trade logic (Direct Deriv WebSocket flow with /api/trade and client-side fallback)
  const executeTrade = useCallback(
    async (
      contractTypeToTrade?: 'CALL' | 'PUT' | 'DIGITEVEN' | 'DIGITODD',
      overrideStake?: number,
      associatedStructureId?: string,
      overrideSymbol?: string,
      overrideSymbolName?: string
    ) => {
      const initiatedAtMs = Date.now();
      if (isAutoTradingRef.current && checkTakeProfitAndStopLoss(tradeRecordsRef.current)) {
        return;
      }
      const isIndiv = !paramsRef.current.autopilotEnabled && individualMultiMarketEnabledRef.current;
      const targetSymbol = overrideSymbol || paramsRef.current.symbol;

      // STRICT POST-MARTINGALE LOCK GUARD:
      // If the system is currently locked to a market during an active, incomplete Post-Martingale cycle,
      // all other markets are strictly blocked from executing any trade until the cycle completes or wins!
      if (recoveryLockedMarketRef.current && !isPausedAwaitingSignalRef.current) {
        const lockedSym = recoveryLockedMarketRef.current.symbol;
        if (targetSymbol !== lockedSym) {
          console.warn(
            `[Post-Martingale Lock Enforced]: Trade attempt on ${targetSymbol} blocked. Bot is strictly locked to ${lockedSym} until post-martingale completes.`
          );
          return;
        }
      }

      // Mandatory Concurrency & Pre-Settlement Guarantee:
      // Every trade MUST be settled before any new trade is executed on that market (or globally).
      // There must never be any vacancies of running trades accumulating in history.
      const isContinuous = selectedStrategyRef.current.id === 'continuous_trade';
      const isCandle59sStrategy =
        isContinuous || selectedStrategyRef.current.id === 'smc_structure_confluence';
      const nowSecGuard = Math.floor(Date.now() / 1000);

      // 1. Check if targetSymbol has an existing open trade:
      const existingOpenForTarget =
        activeTradesRef.current.get(targetSymbol) ||
        tradeRecordsRef.current.find((t) => t.symbol === targetSymbol && t.status === 'open');

      if (existingOpenForTarget && existingOpenForTarget.status === 'open') {
        if (nowSecGuard >= getTradeTargetSettleSec(existingOpenForTarget)) {
          // Reached candle :59s settlement target: settle before next trade is placed!
          settleOpenTrade(existingOpenForTarget);
          if (!isCandle59sStrategy && isAwaitingBrokerSettlement(targetSymbol)) {
            return;
          }
        } else {
          // Trade is still actively running: strictly block duplicate execution!
          return;
        }
      }

      if (executingMarketsRef.current.has(targetSymbol)) {
        return;
      }

      if (!isCandle59sStrategy && isAwaitingBrokerSettlement(isIndiv ? targetSymbol : undefined)) {
        return;
      }

      if (isIndiv) {
        // Enforce user-configured "Trade at a time" limit
        const maxConcurrent = Math.max(1, paramsRef.current.maxConcurrentTrades || 1);
        const currentActiveCount = activeTradesRef.current.size + executingMarketsRef.current.size;
        if (!isContinuous && currentActiveCount >= maxConcurrent) {
          return;
        }

        // Martingale cycle reservation: if another market has an active, unpaused immediate Next-Candle Martingale cycle,
        // do not allow a base trade to preempt that slot.
        // BUT if targetSymbol itself is in Martingale recovery (currentMartingaleStep > 0), it is a recovery trade and MUST NOT be blocked!
        const pauseLimit = Math.max(1, paramsRef.current.pauseLossThreshold ?? 2);
        const targetMState = marketMartingaleStatesRef.current[targetSymbol];
        const isTargetRecovering = Boolean(targetMState && (targetMState.currentMartingaleStep > 0 || (targetMState.cycleLossCount || 0) > 0));

        const activeNextCandleMartingaleSyms = new Set(
          Object.values(marketMartingaleStatesRef.current)
            .filter((m) => m && (m.currentMartingaleStep > 0 || (m.cycleLossCount || 0) > 0) && !m.isPausedAwaitingSignal && (m.cycleLossCount || 0) < pauseLimit)
            .map((m) => m.symbol)
        );
        const unfulfilledMartingales = Array.from(activeNextCandleMartingaleSyms).filter(
          (s) => !activeTradesRef.current.has(s) && !executingMarketsRef.current.has(s)
        ).length;
        if (!isContinuous && !activeNextCandleMartingaleSyms.has(targetSymbol) && !isTargetRecovering && (currentActiveCount + unfulfilledMartingales) >= maxConcurrent) {
          return;
        }
      } else {
        // In single-market mode or global multi-market: check if ANY trade is running across the system
        const anyOpenTrade =
          activeTradeRef.current ||
          Array.from(activeTradesRef.current.values()).find((t) => t.status === 'open') ||
          tradeRecordsRef.current.find((t) => t.status === 'open');

        if (anyOpenTrade && anyOpenTrade.status === 'open') {
          if (nowSecGuard >= getTradeTargetSettleSec(anyOpenTrade)) {
            settleOpenTrade(anyOpenTrade);
            if (!isCandle59sStrategy && isAwaitingBrokerSettlement(anyOpenTrade.symbol || targetSymbol)) {
              return;
            }
          } else {
            return;
          }
        }

        if (isExecutingTradeRef.current || isTradePendingRef.current) {
          return;
        }
      }

      if (isIndiv) {
        // If this market was paused awaiting signal (or reached pause loss threshold), unpause and reset cycle loss count upon taking this signal!
        const pauseLimit = Math.max(1, paramsRef.current.pauseLossThreshold ?? 2);
        const targetMState = marketMartingaleStatesRef.current[targetSymbol];
        if (targetMState?.isPausedAwaitingSignal || (targetMState && (targetMState.currentMartingaleStep > 0 || (targetMState.cycleLossCount || 0) > 0) && (targetMState.cycleLossCount || 0) >= pauseLimit)) {
          const updated: MarketMartingaleState = {
            ...targetMState,
            isPausedAwaitingSignal: false,
            cycleLossCount: 0,
            updatedAt: Date.now(),
          };
          marketMartingaleStatesRef.current[targetSymbol] = updated;
          setMarketMartingaleStates((prev) => {
            const next = { ...prev, [targetSymbol]: updated };
            autoRecoveryStorage.saveMarketMartingaleStates(next);
            return next;
          });
        }
        if (isPausedAwaitingSignalRef.current) {
          isPausedAwaitingSignalRef.current = false;
          setIsPausedAwaitingSignal(false);
          cycleLossCountRef.current = 0;
          setCycleLossCount(0);
        }
      } else if (isPausedAwaitingSignalRef.current) {
        setIsPausedAwaitingSignal(false);
        isPausedAwaitingSignalRef.current = false;
        pausedFromMarketRef.current = null;
        setCycleLossCount(0);
        cycleLossCountRef.current = 0;
        setRecoveryLockedMarket({ symbol: targetSymbol, symbolName: overrideSymbolName || targetSymbol });
        recoveryLockedMarketRef.current = { symbol: targetSymbol, symbolName: overrideSymbolName || targetSymbol };
      }

      const p = paramsRef.current;
      const mDef = VOLATILITY_MARKETS.find((m) => m.symbol === targetSymbol);
      const targetSymbolName = overrideSymbolName || mDef?.name || p.symbolName;
      let currentStake = typeof overrideStake === 'number'
        ? overrideStake
        : calculateCurrentStake(undefined, undefined, targetSymbol);

      const isHookActive = !p.autopilotEnabled && Boolean(p.virtualHookEnabled) && isInVirtualHookRef.current;
      const isShiftActive = !p.autopilotEnabled && Boolean(p.virtualShiftEnabled) && isInVirtualShiftRef.current;
      const isSwitchActive = !p.autopilotEnabled && Boolean(p.virtualSwitchEnabled) && isInVirtualSwitchRef.current;
      const isCountActive = !p.autopilotEnabled && Boolean(p.virtualCountEnabled) && isInVirtualCountRef.current;
      const isModeShiftVirtualActive =
        !p.autopilotEnabled &&
        Boolean(p.inInterModeEnabled && p.inInterModeVirtualCountEnabled) &&
        isInModeShiftVirtualRef.current &&
        currentModeRef.current >= 1;

      let shouldExecuteVirtual = false;
      if (p.autopilotEnabled) {
        const autoPlan = getLiveAutopilotPlan();
        if (!autoPlan.isValidRiskBudget) {
          if (isAutoTradingRef.current) {
            setIsAutoTrading(false);
            isAutoTradingRef.current = false;
            autoRecoveryStorage.saveAutoTradingState(false);
          }
          setBotStatusMessage(`Autopilot Blocked: ${autoPlan.validationError || 'Invalid risk capital.'}`);
          return;
        }
        shouldExecuteVirtual = Boolean(autopilotIsVirtualRef.current);
        if (!shouldExecuteVirtual && (autoPlan.phase === 'budget_exhausted' || autoPlan.remainingBudget < 0.35)) {
          if (isAutoTradingRef.current) {
            setIsAutoTrading(false);
            isAutoTradingRef.current = false;
            autoRecoveryStorage.saveAutoTradingState(false);
          }
          setBotStatusMessage('AUTOPILOT BUDGET GUARD: Risk capital limit reached. Account capital preserved. Bot stopped.');
          return;
        }
        currentStake = shouldExecuteVirtual
          ? autoPlan.baseStake
          : Math.max(0.35, Number(Math.min(autoPlan.nextStake, autoPlan.remainingBudget).toFixed(2)));
      } else {
        const isVirtualSystemActive = Boolean(
          p.virtualHookEnabled ||
          p.virtualShiftEnabled ||
          p.virtualSwitchEnabled ||
          p.virtualCountEnabled ||
          (p.inInterModeEnabled && p.inInterModeVirtualCountEnabled)
        );
        shouldExecuteVirtual =
          isVirtualSystemActive && (isHookActive || isShiftActive || isSwitchActive || isCountActive || isModeShiftVirtualActive);

        // Settlement Correction Guarantee:
        // If there is an active corrected loss pending recovery, guarantee currentStake is at least the recovery stake!
        // ONLY apply if there is an active unrecovered real loss sequence (consecutiveCount > 0)!
        const pendingLossList = (
          (correctedLossItemsRef.current && correctedLossItemsRef.current.length > 0)
            ? correctedLossItemsRef.current
            : (autoRecoveryStorage.loadCorrectedLossItems() || [])
        ).filter((item) => item.status === 'pending_recovery');

        if (pendingLossList.length > 0 && !shouldExecuteVirtual && !(p.inInterModeEnabled && currentModeRef.current >= 1)) {
          const records = tradeRecordsRef.current.length > 0 ? tradeRecordsRef.current : autoRecoveryStorage.loadTradeRecords();
          const { totalLoss: cycleLoss } = calculateConsecutiveCycleLoss(records);

          const payoutRate = (p.autoMartingalePayoutPercent || 83) / 100;
          const totalPending = pendingLossList.reduce((acc, curr) => acc + (curr.lossAmount || 0), 0);
          const maxItemRecovery = pendingLossList.reduce((max, item) => Math.max(max, item.recoveryStake || 0), 0);
          const effectiveLoss = Math.max(totalPending, cycleLoss, accumulatedLossRef.current);
          const reqRecovery = Math.max(maxItemRecovery, Math.ceil((effectiveLoss / payoutRate) * 100) / 100);
          if (reqRecovery > currentStake) {
            currentStake = reqRecovery;
          }
        }
      }

      const type = contractTypeToTrade || p.contractType;
      const tradeExpiryMinutes = Math.max(1, Math.round(Number(p.duration) || 1));

      if (shouldExecuteVirtual) {
        executingMarketsRef.current.add(targetSymbol);
        isExecutingTradeRef.current = true;
        try {
          const mDefTarget = VOLATILITY_MARKETS.find((m) => m.symbol === targetSymbol);
          const fallbackTargetBase = mDefTarget?.basePrice ?? 100;
          const symCandlesVirtual = targetSymbol === p.symbol ? candlesRef.current : marketCandlesRef.current[targetSymbol];
          const latestCandleClose =
            symCandlesVirtual && symCandlesVirtual.length > 0
              ? symCandlesVirtual[symCandlesVirtual.length - 1].close
              : undefined;
          let lastQuote =
            targetSymbol === p.symbol && ticksRef.current.length > 0
              ? ticksRef.current[ticksRef.current.length - 1].quote
              : (marketTicksRef.current[targetSymbol]?.quote ?? latestCandleClose ?? fallbackTargetBase);

          const lastTickReceivedAt = marketTickReceivedAtRef.current[targetSymbol] || 0;
          const tickAgeMs = lastTickReceivedAt > 0 ? (Date.now() - lastTickReceivedAt) : Infinity;
          if (!lastTickReceivedAt || tickAgeMs > 1500) {
            const liveSpot = await derivWs.fetchLiveSpot(targetSymbol);
            if (liveSpot !== null && !isNaN(liveSpot)) {
              lastQuote = liveSpot;
              const liveTick: MarketTick = {
                epoch: Math.floor(Date.now() / 1000),
                quote: liveSpot,
                symbol: targetSymbol,
              };
              marketTicksRef.current[targetSymbol] = liveTick;
              marketTickReceivedAtRef.current[targetSymbol] = Date.now();
              if (targetSymbol === p.symbol) {
                setTicks((prev) => {
                  const updated = [...prev, liveTick];
                  return updated.length > 50 ? updated.slice(-50) : updated;
                });
              }
            } else if (latestCandleClose !== undefined) {
              lastQuote = latestCandleClose;
            }
          }

          const virtualContractId = Math.floor(900000000 + Math.random() * 99999999);
          const virtualStakeVal = p.stake ?? 0.35;
          const payoutRate = 1 + ((p.autoMartingalePayoutPercent ?? 83) / 100);
          const potentialPayout = Number((virtualStakeVal * payoutRate).toFixed(2));
          const formattedEntryBarrier = formatSpotPrice(lastQuote, targetSymbol);

          const virtualPurchaseMs = Date.now();
          const openRecord: TradeRecord = {
            id: `VIRTUAL-${virtualContractId}`,
            contractId: virtualContractId,
            symbol: targetSymbol,
            symbolName: targetSymbolName,
            contractType: type,
            stake: virtualStakeVal,
            payout: potentialPayout,
            profit: 0,
            status: 'open',
            purchaseTime: virtualPurchaseMs,
            entrySpot: lastQuote,
            entryBarrier: formattedEntryBarrier,
            barrier: formattedEntryBarrier,
            settleTimeRemaining: tradeExpiryMinutes * 60 - 1,
            settleTriggered: false,
            isVirtualTrade: true,
            durationMinutes: tradeExpiryMinutes,
          };
          const virtualRem = Math.max(
            0,
            getTradeTargetSettleSec(openRecord) - Math.floor(virtualPurchaseMs / 1000)
          );
          openRecord.settleTimeRemaining = virtualRem;

          if (associatedStructureId) {
            tradedStructureIdsRef.current.add(associatedStructureId);
          }

          activeTradesRef.current.set(targetSymbol, openRecord);
          setActiveTrades(Array.from(activeTradesRef.current.values()));
          activeTradeRef.current = openRecord;
          autoRecoveryStorage.saveActiveTrade(openRecord);
          autoRecoveryStorage.saveActiveTrades(Array.from(activeTradesRef.current.values()));
          tradeRecordsRef.current = [openRecord, ...tradeRecordsRef.current.filter((t) => t.id !== openRecord.id && String(t.contractId) !== String(openRecord.contractId))];
          setTradeRecords((prev) => {
            const updated = [openRecord, ...prev.filter((t) => t.id !== openRecord.id && String(t.contractId) !== String(openRecord.contractId))];
            autoRecoveryStorage.saveTradeRecords(updated);
            return updated;
          });
          setActiveTradeCountdown(virtualRem);
          const isSwitch = isSwitchActive;
          const curBox = currentVirtualSwitchStageRef.current;
          const tag = p.autopilotEnabled
            ? `[AUTOPILOT VIRTUAL PROBE (V-Loss ${autopilotVirtualLossCountRef.current} | V-Win ${autopilotVirtualWinCountRef.current}) TRADE EXECUTED]`
            : isSwitch
            ? `[VIRTUAL SWITCH (BOX ${curBox}) TRADE EXECUTED]`
            : isHookActive
            ? `[VIRTUAL HOOK TRADE EXECUTED]`
            : isShiftActive
            ? `[VIRTUAL SHIFT (V-Loss ${virtualShiftLossCountRef.current} | Wait 1 Win) TRADE EXECUTED]`
            : isModeShiftVirtualActive
            ? `[MODE ${currentModeRef.current} VIRTUAL COUNT (Loss ${modeShiftVirtualLossesRef.current}/${p.inInterModeVirtualCountThreshold ?? 2}) TRADE EXECUTED]`
            : `[VIRTUAL COUNT (Loss ${virtualCountLossesRef.current}/${p.virtualCountThreshold ?? 3}) TRADE EXECUTED]`;
          setBotStatusMessage(
            `${tag}: #${virtualContractId} on ${targetSymbolName} (${tradeExpiryMinutes}-min ${type} @ $${virtualStakeVal.toFixed(2)} [Simulated]). Real capital protected! Settle at :59s (${virtualRem}s)`
          );
          lastTradeDirectionRef.current = (type === 'PUT' ? 'PUT' : 'CALL') as 'CALL' | 'PUT';
          return;
        } finally {
          executingMarketsRef.current.delete(targetSymbol);
          setIsTradePending(false);
          isTradePendingRef.current = false;
          isExecutingTradeRef.current = false;
        }
      }

      // Check balance safety for real trades
      if (currentBalanceRef.current > 0 && currentStake > currentBalanceRef.current) {
        setBotStatusMessage('Insufficient balance for current calculated stake.');
        setIsAutoTrading(false);
        isAutoTradingRef.current = false;
        return;
      }

      try {
        executingMarketsRef.current.add(targetSymbol);
        isExecutingTradeRef.current = true;
        setIsTradePending(true);
        isTradePendingRef.current = true;
        setBotStatusMessage(`Executing ${tradeExpiryMinutes}-min ${type} on ${targetSymbolName} ($${currentStake.toFixed(2)}) for next candle open...`);

        const activeSession = sessionAuthRef.current;
        let tokenToUse = activeSession?.token;
        if (!tokenToUse) {
          try {
            const stored = localStorage.getItem('deriv_active_session');
            if (stored) {
              const parsed = JSON.parse(stored);
              if (parsed?.token) {
                tokenToUse = parsed.token;
                sessionAuthRef.current = { token: parsed.token };
              }
            }
          } catch {}
        }
        if (!tokenToUse) {
          tokenToUse = 'DEMO';
        }

        const proposalRequest = {
          proposal: 1,
          amount: currentStake,
          basis: 'stake',
          contract_type: type,
          currency: currency || 'USD',
          duration: tradeExpiryMinutes,
          duration_unit: 'm',
          symbol: targetSymbol,
        };
        const buyRequest = {
          price: currentStake,
        };

        const isVirtualAccount = Boolean(
          accountRef.current?.isVirtual ||
          account?.isVirtual ||
          tokenToUse.startsWith('DEMO') ||
          (accountRef.current?.loginid && accountRef.current.loginid.startsWith('VRTC'))
        );

        let data: any = null;
        let isTradeSuccess = false;
        let lastTradeErrorMessage = '';

        // 0. Fast-path: execute directly on the live authenticated WebSocket (~250ms, eliminates API reconnect drift)
        if (!tokenToUse.startsWith('DEMO') && !derivWs.getIsSimulated() && derivWs.isConnectedAndAuthorized()) {
          try {
            const wsResult = await derivWs.requestProposalAndBuy({
              symbol: targetSymbol,
              contractType: type,
              amount: currentStake,
              duration: tradeExpiryMinutes,
              durationUnit: 'm',
              currency: currency || 'USD',
              timeoutMs: 2500,
            });
            if (wsResult?.buy?.buy?.contract_id) {
              data = wsResult;
              isTradeSuccess = true;
            }
          } catch (wsErr: any) {
            console.warn('[Fast WS Trade Fallback]:', wsErr?.message);
            if (wsErr?.message) {
              lastTradeErrorMessage = wsErr.message;
            }
          }
        }

        // 1. Direct client-side broker gateway (skips server proxy / Cloudflare overhead when live WS needs reconnect/OTP)
        if (!isTradeSuccess || !data?.buy?.buy) {
          if (!isVirtualAccount && tokenToUse && !tokenToUse.startsWith('DEMO')) {
            try {
              setBotStatusMessage(`Placing trade via direct Deriv broker gateway on ${targetSymbolName}...`);
              const directBrokerResult = await executeBrokerTradeDirectly({
                token: tokenToUse,
                accountId: accountRef.current?.loginid || account?.loginid || autoRecoveryStorage.loadActiveSession()?.accountId || '',
                appId: accountRef.current?.appId || appId || '33IM5dIMuFaBupAhk042L',
                symbol: targetSymbol,
                contractType: type,
                stake: currentStake,
                currency: currency || 'USD',
                duration: tradeExpiryMinutes,
                durationUnit: 'm',
              });
              if (directBrokerResult?.buy?.buy?.contract_id) {
                data = directBrokerResult;
                isTradeSuccess = true;
              }
            } catch (directErr: any) {
              console.warn('[Direct Broker Trade Exception]:', directErr?.message);
              if (directErr?.message) {
                lastTradeErrorMessage = directErr.message;
              }
            }
          }
        }

        // 2. Backend /api/trade fallback (2.5s timeout)
        if (!isTradeSuccess || !data?.buy?.buy) {
          try {
            const controller = new AbortController();
            const timerId = setTimeout(() => controller.abort(), 2500);
            const res = await fetch('/api/trade', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              signal: controller.signal,
              body: JSON.stringify({
                token: tokenToUse,
                accountId: accountRef.current?.loginid || account?.loginid || autoRecoveryStorage.loadActiveSession()?.accountId,
                appId: accountRef.current?.appId || appId,
                proposalRequest,
                buyRequest,
                isVirtual: isVirtualAccount,
              }),
            });
            clearTimeout(timerId);

            const contentType = res.headers.get('content-type') || '';
            if (contentType.includes('application/json')) {
              data = await res.json();
              if (res.ok && data?.buy?.buy) {
                isTradeSuccess = true;
              } else if (!res.ok) {
                lastTradeErrorMessage = data?.error || '';
                console.warn('[Trade Endpoint Warning]:', data?.error);
              }
            } else {
              const rawText = await res.text();
              console.warn(`[Trade Endpoint Non-JSON ${res.status}]:`, rawText.slice(0, 150));
            }
          } catch (fetchErr: any) {
            console.warn('[Trade Endpoint Fetch Exception]:', fetchErr?.message);
            lastTradeErrorMessage = fetchErr?.message || '';
          }
        }

        // 3. Fallback evaluation
        if (!isTradeSuccess || !data?.buy?.buy) {
          if (isVirtualAccount) {
            // Smooth simulation fallback for Demo accounts
            const simContractId = Math.floor(100000000 + Math.random() * 900000000);
            const simPayout = Number((currentStake * 1.95).toFixed(2));
            data = {
              proposal: {
                proposal: {
                  id: `demo_prop_${simContractId}`,
                  ask_price: currentStake,
                  payout: simPayout,
                },
              },
              buy: {
                buy: {
                  balance_after: Math.max(0, Number((currentBalanceRef.current - currentStake).toFixed(2))),
                  buy_price: currentStake,
                  contract_id: simContractId,
                  payout: simPayout,
                  purchase_time: Math.floor(Date.now() / 1000),
                  shortcode: `DEMO_${simContractId}`,
                  transaction_id: simContractId,
                },
              },
            };
          } else {
            throw new Error(
              lastTradeErrorMessage ||
                data?.error ||
                'Trade order could not be placed. Please check network connection or broker status.'
            );
          }
        }

        const buyData = data.buy?.buy || {};
        const proposalData = data.proposal?.proposal || {};
        const contractId = buyData.contract_id || Math.floor(100000000 + Math.random() * 900000000);
        const purchasePrice = Number(buyData.buy_price || currentStake);
        const potentialPayout = Number(buyData.payout || proposalData.payout || (currentStake * 1.95));
        const mDefTarget = VOLATILITY_MARKETS.find((m) => m.symbol === targetSymbol);
        const fallbackTargetBase = mDefTarget?.basePrice ?? 100;
        const lastQuote =
          targetSymbol === p.symbol && ticksRef.current.length > 0
            ? ticksRef.current[ticksRef.current.length - 1].quote
            : (marketTicksRef.current[targetSymbol]?.quote ?? fallbackTargetBase);

        if (!tokenToUse.startsWith('DEMO') && typeof buyData.balance_after === 'number') {
          setCurrentBalance(buyData.balance_after);
          currentBalanceRef.current = buyData.balance_after;
        } else if (!tokenToUse.startsWith('DEMO') && buyData.balance_after !== undefined && !isNaN(Number(buyData.balance_after))) {
          const balNum = Number(buyData.balance_after);
          setCurrentBalance(balNum);
          currentBalanceRef.current = balNum;
        } else {
          setCurrentBalance((prev) => {
            const baseBal = Number(prev) || Number(currentBalanceRef.current) || 0;
            const nextBal = Math.max(0, Number((baseBal - purchasePrice).toFixed(2)));
            currentBalanceRef.current = nextBal;
            return nextBal;
          });
        }

        // Register structure ID as officially traded on successful placement
        if (associatedStructureId) {
          tradedStructureIdsRef.current.add(associatedStructureId);
        }

        const nowPurchaseMs = Date.now();
        const serverPurchaseMs = buyData.purchase_time && !isNaN(Number(buyData.purchase_time))
          ? Number(buyData.purchase_time) * 1000
          : 0;
        const rawPurchaseMs =
          serverPurchaseMs > 0 && Math.abs(nowPurchaseMs - serverPurchaseMs) < 15000
            ? serverPurchaseMs
            : nowPurchaseMs;
        const purchaseMs = Math.max(initiatedAtMs, rawPurchaseMs);
        const openRecord: TradeRecord = {
          id: String(contractId),
          contractId,
          symbol: targetSymbol,
          symbolName: targetSymbolName,
          contractType: type,
          stake: purchasePrice,
          payout: potentialPayout,
          profit: 0,
          status: 'open',
          purchaseTime: purchaseMs,
          entrySpot: lastQuote,
          entryBarrier: formatSpotPrice(lastQuote, targetSymbol),
          barrier: formatSpotPrice(lastQuote, targetSymbol),
          settleTimeRemaining: tradeExpiryMinutes * 60 - 1,
          settleTriggered: false,
          isVirtualTrade: false,
          durationMinutes: tradeExpiryMinutes,
        };
        const initialRemaining = Math.max(
          0,
          getTradeTargetSettleSec(openRecord) - Math.floor(purchaseMs / 1000)
        );
        openRecord.settleTimeRemaining = initialRemaining;

        activeTradesRef.current.set(targetSymbol, openRecord);
        setActiveTrades(Array.from(activeTradesRef.current.values()));
        activeTradeRef.current = openRecord;
        autoRecoveryStorage.saveActiveTrade(openRecord);
        autoRecoveryStorage.saveActiveTrades(Array.from(activeTradesRef.current.values()));
        tradeRecordsRef.current = [openRecord, ...tradeRecordsRef.current.filter((t) => t.id !== openRecord.id && String(t.contractId) !== String(openRecord.contractId))];
        setTradeRecords((prev) => {
          const updated = [openRecord, ...prev.filter((t) => t.id !== openRecord.id && String(t.contractId) !== String(openRecord.contractId))];
          autoRecoveryStorage.saveTradeRecords(updated);
          return updated;
        });

        // Subscribe after openRecord is registered so live packets always match isOurTrade
        derivWs.subscribeProposalOpenContract(contractId);

        setActiveTradeCountdown(initialRemaining);
        setBotStatusMessage(`[TRADE EXECUTED]: #${contractId} on ${targetSymbolName} (${tradeExpiryMinutes}-min ${type} @ $${purchasePrice.toFixed(2)}). Settle at :59s (${initialRemaining}s)`);

        lastTradeDirectionRef.current = (type === 'PUT' ? 'PUT' : 'CALL') as 'CALL' | 'PUT';
        // If system was paused waiting for a fresh signal, executing this new signal resumes active trading
        if (isPausedAwaitingSignalRef.current) {
          isPausedAwaitingSignalRef.current = false;
          setIsPausedAwaitingSignal(false);
          cycleLossCountRef.current = 0;
          setCycleLossCount(0);
          pausedFromMarketRef.current = null;
        }

        // Fetch official entry barrier from Deriv backend
        (async () => {
          try {
            const detailsRes = await fetch('/api/contract/details', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                token: tokenToUse,
                contractId,
                accountId: accountRef.current?.loginid || account?.loginid,
                appId: accountRef.current?.appId || appId,
              }),
            });
            if (detailsRes.ok) {
              const contractDetails = await detailsRes.json();
              const entry = contractDetails.entry_spot ? Number(contractDetails.entry_spot) : undefined;
              const barrier = contractDetails.barrier || (entry !== undefined ? String(entry) : undefined);
              const returnedSymbol = contractDetails.symbol || targetSymbol;
              const mDefTrade = VOLATILITY_MARKETS.find((m) => m.symbol === returnedSymbol);
              const returnedSymbolName = contractDetails.display_name || mDefTrade?.name || targetSymbolName;

              if (activeTradeRef.current && Number(activeTradeRef.current.contractId) === contractId) {
                activeTradeRef.current = {
                  ...activeTradeRef.current,
                  symbol: activeTradeRef.current.symbol || returnedSymbol,
                  symbolName: activeTradeRef.current.symbolName || returnedSymbolName,
                  entrySpot: entry ?? activeTradeRef.current.entrySpot,
                  entryBarrier: barrier ?? activeTradeRef.current.entryBarrier,
                  barrier: barrier ?? activeTradeRef.current.barrier,
                };
              }
              const activeSymKey = returnedSymbol || targetSymbol;
              const existingMapEntry = activeTradesRef.current.get(activeSymKey) || activeTradesRef.current.get(targetSymbol);
              if (existingMapEntry && Number(existingMapEntry.contractId) === contractId) {
                const updatedMapEntry: TradeRecord = {
                  ...existingMapEntry,
                  symbol: existingMapEntry.symbol || returnedSymbol,
                  symbolName: existingMapEntry.symbolName || returnedSymbolName,
                  entrySpot: entry ?? existingMapEntry.entrySpot,
                  entryBarrier: barrier ?? existingMapEntry.entryBarrier,
                  barrier: barrier ?? existingMapEntry.barrier,
                };
                activeTradesRef.current.set(updatedMapEntry.symbol || targetSymbol, updatedMapEntry);
                setActiveTrades(Array.from(activeTradesRef.current.values()));
              }
              tradeRecordsRef.current = tradeRecordsRef.current.map((t) =>
                Number(t.contractId) === contractId
                  ? {
                      ...t,
                      symbol: t.symbol || returnedSymbol,
                      symbolName: t.symbolName || returnedSymbolName,
                      entrySpot: entry ?? t.entrySpot,
                      entryBarrier: barrier ?? t.entryBarrier,
                      barrier: barrier ?? t.barrier,
                    }
                  : t
              );
              setTradeRecords((prev) =>
                prev.map((t) =>
                  Number(t.contractId) === contractId
                    ? {
                        ...t,
                        symbol: t.symbol || returnedSymbol,
                        symbolName: t.symbolName || returnedSymbolName,
                        entrySpot: entry ?? t.entrySpot,
                        entryBarrier: barrier ?? t.entryBarrier,
                        barrier: barrier ?? t.barrier,
                      }
                    : t
                )
              );
            }
          } catch (fetchErr) {
            console.warn('Initial contract barrier fetch error:', fetchErr);
          }
        })();
      } catch (err: any) {
        setBotStatusMessage(`Trade order error: ${err.message || 'Failed to submit trade'}`);
      } finally {
        executingMarketsRef.current.delete(targetSymbol);
        setIsTradePending(false);
        isTradePendingRef.current = false;
        isExecutingTradeRef.current = false;
      }
    },
    [calculateCurrentStake, account, currency, appId, executeBrokerTradeDirectly, getTradeTargetSettleSec]
  );

  // Handle completed trade result (from 59s settlement or broker update)
  const handleTradeCompleted = useCallback(
    (finishedTrade: TradeRecord, isOfficialDerivConfirmation: boolean = false) => {
      const p = paramsRef.current;
      const contractId = Number(finishedTrade.contractId);

      const notifyOfficialSettlementDone = (sym?: string) => {
        if (isOfficialDerivConfirmation && contractId > 0) {
          derivOfficialSettledIdsRef.current.add(contractId);
          const hadPending = pendingBrokerSettlementRef.current.delete(contractId);
          if (hadPending) {
            const targetSym = sym || finishedTrade.symbol || p.symbol;
            setTimeout(() => {
              triggerPostSettlementExecutionRef.current(targetSym);
            }, 0);
          }
        }
      };

      const buildSnapshotWithRecord = (base: TradeRecord[], rec: TradeRecord): TradeRecord[] => {
        const cid = Number(rec.contractId);
        const idx = base.findIndex((t) => (rec.id && t.id === rec.id) || (cid && Number(t.contractId) === cid));
        if (idx >= 0) {
          const copy = [...base];
          copy[idx] = { ...copy[idx], ...rec };
          return copy;
        }
        return [rec, ...base];
      };

      // Prevent duplicate processing of the same finished contract
      if (handledContractIdsRef.current.has(contractId) || settledContractOutcomesRef.current.has(contractId)) {
        const existingOutcome = settledContractOutcomesRef.current.get(contractId);

        // CASE 1: Deriv confirms LOSS, but local settling marked as WON!
        // (Due to ~1s difference in exit spot, Deriv settled as a loss)
        if (existingOutcome === 'won' && finishedTrade.status === 'lost') {
          settledContractOutcomesRef.current.set(contractId, 'lost');

          const lossStake = Number(finishedTrade.stake || p.stake);
          const correctedLossRecord: TradeRecord = {
            ...finishedTrade,
            contractId,
            status: 'lost',
            profit: -lossStake,
            payout: 0,
          };
          const case1Snapshot = buildSnapshotWithRecord(tradeRecordsRef.current, correctedLossRecord);

          // 1. Correct that particular contract to a loss in trade records
          let allRecordsAfterCorrection: TradeRecord[] = [];
          setTradeRecords((prev) => {
            const existingIdx = prev.findIndex((t) => Number(t.contractId) === contractId);
            if (existingIdx >= 0) {
              const original = prev[existingIdx];
              const recordIsVirtual = isTradeRecordVirtual(original) || isTradeRecordVirtual(finishedTrade);
              const finalId = original.id && original.id.startsWith('VIRTUAL-')
                ? original.id
                : (recordIsVirtual ? `VIRTUAL-${contractId}` : (correctedLossRecord.id || String(contractId)));
              const updated = [...prev];
              updated[existingIdx] = {
                ...updated[existingIdx],
                ...correctedLossRecord,
                id: finalId,
                isVirtualTrade: recordIsVirtual,
                status: 'lost',
                profit: -lossStake,
                payout: 0,
              };
              allRecordsAfterCorrection = updated;
              tradeRecordsRef.current = updated;
              autoRecoveryStorage.saveTradeRecords(updated);
              return updated;
            }
            allRecordsAfterCorrection = prev;
            return prev;
          });

          // 2. Reverse credited win on virtual simulation accounts (skip if trade was virtual)
          if (!isTradeRecordVirtual(finishedTrade) && (account?.isVirtual || derivWs.getIsSimulated() || sessionAuthRef.current?.token?.startsWith('DEMO'))) {
            const safeStake = Number(lossStake) || Number(finishedTrade.stake) || 0;
            const previousCreditedPayout = Number(finishedTrade.payout) > 0
              ? Number(finishedTrade.payout)
              : Number((safeStake * 1.83).toFixed(2));
            setCurrentBalance((prev) => {
              const baseBal = Number(prev) || Number(currentBalanceRef.current) || 0;
              const nextBal = Math.max(0, Number((baseBal - previousCreditedPayout).toFixed(2)));
              currentBalanceRef.current = nextBal;
              return nextBal;
            });
          } else if (!isTradeRecordVirtual(finishedTrade)) {
            // Real account: fetch latest official balance from Deriv WebSocket
            derivWs.subscribeBalance();
          }

          // 3. Calculate consecutive cycle loss (real-only for monetary recovery) + Post-Martingale loss count (ALL losses: virtual + real)
          const recordsToScan = allRecordsAfterCorrection.length > 0 ? allRecordsAfterCorrection : tradeRecordsRef.current;
          const { totalLoss: cycleLossTotal, consecutiveCount } = calculateConsecutiveCycleLoss(
            recordsToScan,
            contractId
          );
          const savedPreWin = preWinPhaseStateRef.current.get(contractId);
          const allConsecCount = calculateConsecutiveLossesAll(recordsToScan, contractId);
          const case1PhaseLossCount = savedPreWin
            ? savedPreWin.cycleLossCount + 1
            : Math.max(consecutiveCount, allConsecCount);

          const finalAccumulatedLoss = Math.max(lossStake, cycleLossTotal);
          const nextStep = Math.max(consecutiveCount, currentMartingaleStepRef.current + 1);

          setCurrentMartingaleStep(nextStep);
          currentMartingaleStepRef.current = nextStep;
          setAccumulatedLoss(finalAccumulatedLoss);
          accumulatedLossRef.current = finalAccumulatedLoss;
          setCycleLossCount(case1PhaseLossCount);
          cycleLossCountRef.current = case1PhaseLossCount;

          if (p.autopilotEnabled && !isTradeRecordVirtual(finishedTrade)) {
            const autoTargetSym = finishedTrade.symbol || p.symbol;
            const autoSymName =
              finishedTrade.symbolName ||
              VOLATILITY_MARKETS.find((m) => m.symbol === autoTargetSym)?.name ||
              autoTargetSym;
            const baseAccLoss = savedPreWin?.autopilotAccumulatedLoss ?? autopilotAccumulatedLossRef.current;
            const baseStreak = savedPreWin?.autopilotRealLossStreak ?? autopilotRealLossStreakRef.current;
            const baseSessionPnl = savedPreWin?.autopilotSessionPnl ?? autopilotSessionPnlRef.current;
            const nextAccLoss = Number((baseAccLoss + lossStake).toFixed(2));
            const nextStreak = baseStreak + 1;
            const nextSessionPnl = Number((baseSessionPnl - lossStake).toFixed(2));

            const planAfter = calculateAutopilotPlan({
              riskAmount: Number(p.autopilotRiskAmount ?? 0),
              accountBalance: getSettledAccountBalanceRef(),
              accumulatedLoss: nextAccLoss,
              realLossStreak: nextStreak,
              virtualLossCount: 0,
              virtualWinCount: 0,
              isVirtual: false,
              sessionPnl: nextSessionPnl,
              payoutPercent: p.autoMartingalePayoutPercent || 83,
            });
            const shouldEnterVirtual = planAfter.remainingBudget >= 0.35 && nextStreak >= planAfter.streakBreakThreshold;

            const isPauseActiveCase1Auto = p.pauseTradeEnabled !== false;
            const pauseLimitCase1Auto = Math.max(1, p.pauseLossThreshold ?? 2);
            const shouldPauseCase1Auto = isPauseActiveCase1Auto && case1PhaseLossCount >= pauseLimitCase1Auto;
            const basePhaseCase1Auto = savedPreWin ? savedPreWin.currentPhase : (currentPhaseRef.current || 1);

            const nowSecC1 = Math.floor(Date.now() / 1000);
            const secondInCandleC1 = nowSecC1 % 60;
            const wallCandleEpochC1 = nowSecC1 - secondInCandleC1;
            const lossSymCandlesC1 = autoTargetSym === p.symbol ? candlesRef.current : marketCandlesRef.current[autoTargetSym];
            const latestCandleEpochC1 = lossSymCandlesC1 && lossSymCandlesC1.length > 0
              ? lossSymCandlesC1[lossSymCandlesC1.length - 1].epoch
              : wallCandleEpochC1;
            const effectiveSettleEpochC1 = Math.max(latestCandleEpochC1, wallCandleEpochC1);
            const nextFreshEpochC1 = secondInCandleC1 <= 5 ? effectiveSettleEpochC1 : effectiveSettleEpochC1 + 60;

            setAutopilotAccumulatedLoss(nextAccLoss);
            autopilotAccumulatedLossRef.current = nextAccLoss;
            setAutopilotRealLossStreak(nextStreak);
            autopilotRealLossStreakRef.current = nextStreak;
            setAutopilotSessionPnl(nextSessionPnl);
            autopilotSessionPnlRef.current = nextSessionPnl;
            setAutopilotIsVirtual(shouldEnterVirtual);
            autopilotIsVirtualRef.current = shouldEnterVirtual;
            setAutopilotVirtualWinCount(0);
            autopilotVirtualWinCountRef.current = 0;
            setAutopilotVirtualLossCount(0);
            autopilotVirtualLossCountRef.current = 0;

            setAccumulatedLoss(nextAccLoss);
            accumulatedLossRef.current = nextAccLoss;
            setCurrentMartingaleStep(nextStreak);
            currentMartingaleStepRef.current = nextStreak;

            if (shouldPauseCase1Auto) {
              const nextPhaseC1 = basePhaseCase1Auto + 1;
              setCurrentPhase(nextPhaseC1);
              currentPhaseRef.current = nextPhaseC1;
              setCycleLossCount(0);
              cycleLossCountRef.current = 0;
              setIsPausedAwaitingSignal(true);
              isPausedAwaitingSignalRef.current = true;
              setRecoveryLockedMarket(null);
              recoveryLockedMarketRef.current = null;
              pausedFromMarketRef.current = null;
              minNextSignalCandleEpochRef.current = nextFreshEpochC1;
              marketMinNextSignalCandleEpochRef.current[autoTargetSym] = nextFreshEpochC1;
              pendingStructureBreakRef.current = null;
              marketPendingBreaksRef.current = {};

              if (latestSmcResultRef.current?.structures) {
                latestSmcResultRef.current.structures.forEach((s) => {
                  if (s.breakTime < nextFreshEpochC1) tradedStructureIdsRef.current.add(s.id);
                });
              }
              Object.keys(marketSmcRef.current).forEach((sym) => {
                const smc = marketSmcRef.current[sym];
                if (smc?.structures) {
                  smc.structures.forEach((s) => {
                    if (s.breakTime < nextFreshEpochC1) tradedStructureIdsRef.current.add(s.id);
                  });
                }
                const q = sym === p.symbol && ticksRef.current.length > 0
                  ? ticksRef.current[ticksRef.current.length - 1].quote
                  : marketTicksRef.current[sym]?.quote;
                if (smc && q !== undefined && q !== null) {
                  if (smc.activeSwingHigh && q >= smc.activeSwingHigh.price) {
                    tradedStructureIdsRef.current.add(`${sym}-swing-high-${smc.activeSwingHigh.time}-${smc.activeSwingHigh.price.toFixed(4)}`);
                    tradedStructureIdsRef.current.add(`live-break-high-${sym}-${smc.activeSwingHigh.time}-${smc.activeSwingHigh.price.toFixed(4)}`);
                  }
                  if (smc.activeSwingLow && q <= smc.activeSwingLow.price) {
                    tradedStructureIdsRef.current.add(`${sym}-swing-low-${smc.activeSwingLow.time}-${smc.activeSwingLow.price.toFixed(4)}`);
                    tradedStructureIdsRef.current.add(`live-break-low-${sym}-${smc.activeSwingLow.time}-${smc.activeSwingLow.price.toFixed(4)}`);
                  }
                }
              });
            } else {
              const storedCycleC1 = isPauseActiveCase1Auto ? case1PhaseLossCount : 0;
              const lockedInfoC1 = isPauseActiveCase1Auto ? { symbol: autoTargetSym, symbolName: autoSymName } : null;
              setCurrentPhase(basePhaseCase1Auto);
              currentPhaseRef.current = basePhaseCase1Auto;
              setCycleLossCount(storedCycleC1);
              cycleLossCountRef.current = storedCycleC1;
              setIsPausedAwaitingSignal(false);
              isPausedAwaitingSignalRef.current = false;
              setRecoveryLockedMarket(lockedInfoC1);
              recoveryLockedMarketRef.current = lockedInfoC1;
              pausedFromMarketRef.current = null;

              if (shouldEnterVirtual) {
                pendingStructureBreakRef.current = null;
                marketPendingBreaksRef.current = {};
                if (selectedStrategyRef.current.id !== 'continuous_trade') {
                  lastExecutedCandleEpochRef.current = wallCandleEpochC1;
                  minNextSignalCandleEpochRef.current = wallCandleEpochC1 + 60;
                } else {
                  minNextSignalCandleEpochRef.current = 0;
                }
              }
            }

            autoRecoveryStorage.saveMartingaleState({
              currentMartingaleStep: nextStreak,
              cycleLossCount: shouldPauseCase1Auto ? 0 : (isPauseActiveCase1Auto ? case1PhaseLossCount : 0),
              isPausedAwaitingSignal: shouldPauseCase1Auto,
              recoveryLockedMarket: shouldPauseCase1Auto || !isPauseActiveCase1Auto ? null : { symbol: autoTargetSym, symbolName: autoSymName },
              startingBalance: startingBalanceRef.current,
              accumulatedLoss: nextAccLoss,
              currentPhase: currentPhaseRef.current,
              autopilotAccumulatedLoss: nextAccLoss,
              autopilotRealLossStreak: nextStreak,
              autopilotVirtualLossCount: 0,
              autopilotVirtualWinCount: 0,
              autopilotIsVirtual: shouldEnterVirtual,
              autopilotSessionPnl: nextSessionPnl,
            });

            setBotStatusMessage(
              shouldPauseCase1Auto
                ? `[Autopilot Official Correction | Post-Martingale Limit (${pauseLimitCase1Auto}/${pauseLimitCase1Auto})]: Contract #${contractId} confirmed LOSS by Deriv (-$${lossStake.toFixed(2)}). ${shouldEnterVirtual ? `Streak Breaker -> Virtual Probe` : `Smart Lot $${planAfter.nextStake.toFixed(2)}`} armed & paused — awaiting NEW signal...`
                : shouldEnterVirtual
                ? `[Autopilot Official Correction]: Contract #${contractId} confirmed LOSS by Deriv (-$${lossStake.toFixed(2)}). Streak Breaker engaged (${nextStreak} real losses) -> Switching to Virtual Probe until ${planAfter.requiredVirtualWins} Virtual Win! Remaining Budget: $${planAfter.remainingBudget.toFixed(2)}.`
                : `[Autopilot Official Correction]: Contract #${contractId} confirmed LOSS by Deriv (-$${lossStake.toFixed(2)}). Smart Lot $${planAfter.nextStake.toFixed(2)} (${planAfter.phaseLabel}) armed | Recovery Loss: $${nextAccLoss.toFixed(2)} | Remaining Budget: $${planAfter.remainingBudget.toFixed(2)}.`
            );

            const stoppedCase1Auto = checkTakeProfitAndStopLoss(case1Snapshot);
            if (!stoppedCase1Auto && !shouldPauseCase1Auto && !isPausedAwaitingSignalRef.current && selectedStrategyRef.current.id === 'smc_structure_confluence') {
              deferredSmcReentryRef.current[autoTargetSym] = {
                direction: (finishedTrade.contractType === 'PUT' ? 'PUT' : 'CALL') as 'CALL' | 'PUT',
                symbolName: autoSymName,
                createdAt: Date.now(),
              };
            } else {
              delete deferredSmcReentryRef.current[autoTargetSym];
            }
            notifyOfficialSettlementDone(autoTargetSym);
            return;
          }

          if (p.virtualCountEnabled && !isTradeRecordVirtual(finishedTrade)) {
            // Deriv confirmed this REAL trade LOST (reversing local win); stay on Real Account until a real win occurs
            setIsInVirtualCount(false);
            isInVirtualCountRef.current = false;
            const restoredVLosses = savedPreWin ? savedPreWin.virtualCountLosses : virtualCountLossesRef.current;
            setVirtualCountLosses(restoredVLosses);
            virtualCountLossesRef.current = restoredVLosses;
          }

          if (p.inInterModeEnabled && !isTradeRecordVirtual(finishedTrade) && savedPreWin) {
            const switchThreshold = Math.max(1, p.consecutivesToSwitchMode || 3);
            const modes = normalizeModesConfig(p.modesConfig);
            const payoutPct = p.autoMartingalePayoutPercent || 83;
            const prevMode = savedPreWin.currentMode || 0;
            const prevDefaultLoss = savedPreWin.defaultModeLossCount || 0;
            const prevInModeLoss = savedPreWin.inModeLossCount || 0;
            const prevSeqLoss = Math.max(
              Number(((savedPreWin.modeAccumulatedLoss || 0) + lossStake).toFixed(2)),
              finalAccumulatedLoss
            );
            if (prevMode === 0) {
              const nextDef = prevDefaultLoss + 1;
              if (nextDef >= switchThreshold) {
                const m1First = calculateStepFirstStake(prevSeqLoss, modes[0]?.steps || 5, payoutPct);
                setCurrentMode(1);
                currentModeRef.current = 1;
                if (1 > maxModeReachedRef.current) {
                  maxModeReachedRef.current = 1;
                  setMaxModeReached(1);
                }
                setDefaultModeLossCount(0);
                defaultModeLossCountRef.current = 0;
                setInModeLossCount(0);
                inModeLossCountRef.current = 0;
                setModeFirstStake(m1First);
                modeFirstStakeRef.current = m1First;
                setModeAccumulatedLoss(prevSeqLoss);
                modeAccumulatedLossRef.current = prevSeqLoss;
                if (p.inInterModeVirtualCountEnabled) {
                  setIsInModeShiftVirtual(true);
                  isInModeShiftVirtualRef.current = true;
                  setModeShiftVirtualLosses(0);
                  modeShiftVirtualLossesRef.current = 0;
                }
              } else {
                setCurrentMode(0);
                currentModeRef.current = 0;
                setDefaultModeLossCount(nextDef);
                defaultModeLossCountRef.current = nextDef;
                setModeAccumulatedLoss(prevSeqLoss);
                modeAccumulatedLossRef.current = prevSeqLoss;
                setIsInModeShiftVirtual(false);
                isInModeShiftVirtualRef.current = false;
                setModeShiftVirtualLosses(0);
                modeShiftVirtualLossesRef.current = 0;
              }
            } else {
              const nextInMode = prevInModeLoss + 1;
              const prevFirst = savedPreWin.modeFirstStake > 0
                ? savedPreWin.modeFirstStake
                : calculateStepFirstStake(prevSeqLoss, modes[prevMode - 1]?.steps || 5, payoutPct);
              if (nextInMode >= switchThreshold && prevMode < 10) {
                const nextM = prevMode + 1;
                const nextFirst = calculateStepFirstStake(prevSeqLoss, modes[nextM - 1]?.steps || 5, payoutPct);
                setCurrentMode(nextM);
                currentModeRef.current = nextM;
                if (nextM > maxModeReachedRef.current) {
                  maxModeReachedRef.current = nextM;
                  setMaxModeReached(nextM);
                }
                setInModeLossCount(0);
                inModeLossCountRef.current = 0;
                setModeFirstStake(nextFirst);
                modeFirstStakeRef.current = nextFirst;
                if (p.inInterModeVirtualCountEnabled) {
                  setIsInModeShiftVirtual(true);
                  isInModeShiftVirtualRef.current = true;
                  setModeShiftVirtualLosses(0);
                  modeShiftVirtualLossesRef.current = 0;
                }
                setModeAccumulatedLoss(prevSeqLoss);
                modeAccumulatedLossRef.current = prevSeqLoss;
              } else if (nextInMode >= switchThreshold && prevMode >= 10) {
                const maxAction = p.maxMartingaleAction || 'stop';
                if (maxAction === 'stop') {
                  setIsAutoTrading(false);
                  isAutoTradingRef.current = false;
                  autoRecoveryStorage.saveAutoTradingState(false);
                  setCurrentMode(prevMode);
                  currentModeRef.current = prevMode;
                  setInModeLossCount(nextInMode);
                  inModeLossCountRef.current = nextInMode;
                  setModeFirstStake(prevFirst);
                  modeFirstStakeRef.current = prevFirst;
                  setModeAccumulatedLoss(prevSeqLoss);
                  modeAccumulatedLossRef.current = prevSeqLoss;
                  autoRecoveryStorage.saveMartingaleState({
                    currentMartingaleStep: nextStep,
                    cycleLossCount: case1PhaseLossCount,
                    isPausedAwaitingSignal: false,
                    recoveryLockedMarket: null,
                    startingBalance: startingBalanceRef.current,
                    accumulatedLoss: prevSeqLoss,
                    currentPhase: savedPreWin.currentPhase,
                    currentMode: prevMode,
                    defaultModeLossCount: prevDefaultLoss,
                    inModeLossCount: nextInMode,
                    modeFirstStake: prevFirst,
                    modeAccumulatedLoss: prevSeqLoss,
                  });
                  setBotStatusMessage(
                    `[Deriv Official Correction | Max Mode 10 Reached]: Mode 10 reached ${nextInMode}/${switchThreshold} consecutive losses (-$${prevSeqLoss.toFixed(2)} total loss). Auto-trading STOPPED.`
                  );
                  delete deferredSmcReentryRef.current[finishedTrade.symbol || p.symbol];
                  checkTakeProfitAndStopLoss(case1Snapshot);
                  notifyOfficialSettlementDone(finishedTrade.symbol);
                  return;
                } else {
                  setCurrentMode(0);
                  currentModeRef.current = 0;
                  setDefaultModeLossCount(0);
                  defaultModeLossCountRef.current = 0;
                  setInModeLossCount(0);
                  inModeLossCountRef.current = 0;
                  setModeFirstStake(0);
                  modeFirstStakeRef.current = 0;
                  setModeAccumulatedLoss(0);
                  modeAccumulatedLossRef.current = 0;
                  setCurrentMartingaleStep(0);
                  currentMartingaleStepRef.current = 0;
                  setAccumulatedLoss(0);
                  accumulatedLossRef.current = 0;
                  setCycleLossCount(0);
                  cycleLossCountRef.current = 0;
                }
              } else {
                setCurrentMode(prevMode);
                currentModeRef.current = prevMode;
                setInModeLossCount(nextInMode);
                inModeLossCountRef.current = nextInMode;
                setModeFirstStake(prevFirst);
                modeFirstStakeRef.current = prevFirst;
                setIsInModeShiftVirtual(false);
                isInModeShiftVirtualRef.current = false;
                setModeShiftVirtualLosses(0);
                modeShiftVirtualLossesRef.current = 0;
                setModeAccumulatedLoss(prevSeqLoss);
                modeAccumulatedLossRef.current = prevSeqLoss;
              }
            }
          }

          const maxMartingaleLimit = Math.max(1, p.maxMultiplier || 5);
          const maxAction = p.maxMartingaleAction || 'stop';

          if (!p.inInterModeEnabled && nextStep >= maxMartingaleLimit) {
            if (maxAction === 'stop') {
              setIsAutoTrading(false);
              isAutoTradingRef.current = false;
              autoRecoveryStorage.saveAutoTradingState(false);
              setRecoveryLockedMarket(null);
              recoveryLockedMarketRef.current = null;
              setIsPausedAwaitingSignal(false);
              isPausedAwaitingSignalRef.current = false;

              autoRecoveryStorage.saveMartingaleState({
                currentMartingaleStep: nextStep,
                cycleLossCount: case1PhaseLossCount,
                isPausedAwaitingSignal: false,
                recoveryLockedMarket: null,
                startingBalance: startingBalanceRef.current,
                accumulatedLoss: finalAccumulatedLoss,
                currentPhase: savedPreWin ? savedPreWin.currentPhase : currentPhaseRef.current,
              });

              setBotStatusMessage(
                `[Max Martingale Reached (${nextStep}/${maxMartingaleLimit} Losses)]: Reached ${maxMartingaleLimit} consecutive martingale losses (-$${finalAccumulatedLoss.toFixed(2)} total loss). Auto-trading STOPPED as configured for capital protection.`
              );
              delete deferredSmcReentryRef.current[finishedTrade.symbol || p.symbol];
              checkTakeProfitAndStopLoss(case1Snapshot);
              notifyOfficialSettlementDone(finishedTrade.symbol);
              return;
            } else {
              // Reset to default stake!
              setCurrentMartingaleStep(0);
              currentMartingaleStepRef.current = 0;
              setAccumulatedLoss(0);
              accumulatedLossRef.current = 0;
              setCycleLossCount(0);
              cycleLossCountRef.current = 0;
              setRecoveryLockedMarket(null);
              recoveryLockedMarketRef.current = null;
              autoRecoveryStorage.clearCorrectedLossItems();
              setCorrectedLossItems([]);

              autoRecoveryStorage.saveMartingaleState({
                currentMartingaleStep: 0,
                cycleLossCount: 0,
                isPausedAwaitingSignal: false,
                recoveryLockedMarket: null,
                startingBalance: startingBalanceRef.current,
                accumulatedLoss: 0,
                currentPhase: 1,
              });

              setBotStatusMessage(
                `[Max Martingale Reached (${nextStep}/${maxMartingaleLimit} Losses)]: Reached ${maxMartingaleLimit} consecutive martingale losses. RESET to default stake ($${p.stake.toFixed(2)}) as configured. Bot continuing trading at base stake.`
              );
              checkTakeProfitAndStopLoss(case1Snapshot);
              notifyOfficialSettlementDone(finishedTrade.symbol);
              return;
            }
          }

          const targetSymbol = finishedTrade.symbol || p.symbol;
          const mDef = VOLATILITY_MARKETS.find((m) => m.symbol === targetSymbol);
          const symName = finishedTrade.symbolName || mDef?.name || targetSymbol;

          // Do NOT lock the volatility: let all volatilities remain free so the system can analyze other markets!
          setRecoveryLockedMarket(null);
          recoveryLockedMarketRef.current = null;

          const isPauseActiveCase1 = p.pauseTradeEnabled !== false;
          const pauseLimitCase1 = Math.max(1, p.pauseLossThreshold ?? 2);
          const shouldPauseCase1 = isPauseActiveCase1 && case1PhaseLossCount >= pauseLimitCase1;
          const basePhaseCase1 = savedPreWin ? savedPreWin.currentPhase : (currentPhaseRef.current || 1);

          const nowSecCase1 = Math.floor(Date.now() / 1000);
          const secondInCandleCase1 = nowSecCase1 % 60;
          const wallCandleEpochCase1 = nowSecCase1 - secondInCandleCase1;
          const lossSymCandlesCase1 = targetSymbol === p.symbol ? candlesRef.current : marketCandlesRef.current[targetSymbol];
          const latestCandleEpochCase1 = lossSymCandlesCase1 && lossSymCandlesCase1.length > 0
            ? lossSymCandlesCase1[lossSymCandlesCase1.length - 1].epoch
            : wallCandleEpochCase1;
          const effectiveSettleEpochCase1 = Math.max(latestCandleEpochCase1, wallCandleEpochCase1);
          const nextFreshEpochCase1 = secondInCandleCase1 <= 5 ? effectiveSettleEpochCase1 : effectiveSettleEpochCase1 + 60;

          if (shouldPauseCase1) {
            const nextPhaseCase1 = basePhaseCase1 + 1;
            setCurrentPhase(nextPhaseCase1);
            currentPhaseRef.current = nextPhaseCase1;
            setCycleLossCount(0);
            cycleLossCountRef.current = 0;
            setIsPausedAwaitingSignal(true);
            isPausedAwaitingSignalRef.current = true;
            minNextSignalCandleEpochRef.current = nextFreshEpochCase1;
            marketMinNextSignalCandleEpochRef.current[targetSymbol] = nextFreshEpochCase1;
            pendingStructureBreakRef.current = null;
            marketPendingBreaksRef.current = {};

            if (latestSmcResultRef.current?.structures) {
              latestSmcResultRef.current.structures.forEach((s) => {
                if (s.breakTime < nextFreshEpochCase1) tradedStructureIdsRef.current.add(s.id);
              });
            }
            Object.keys(marketSmcRef.current).forEach((sym) => {
              const smc = marketSmcRef.current[sym];
              if (smc?.structures) {
                smc.structures.forEach((s) => {
                  if (s.breakTime < nextFreshEpochCase1) tradedStructureIdsRef.current.add(s.id);
                });
              }
              const q = sym === p.symbol && ticksRef.current.length > 0
                ? ticksRef.current[ticksRef.current.length - 1].quote
                : marketTicksRef.current[sym]?.quote;
              if (smc && q !== undefined && q !== null) {
                if (smc.activeSwingHigh && q >= smc.activeSwingHigh.price) {
                  tradedStructureIdsRef.current.add(`${sym}-swing-high-${smc.activeSwingHigh.time}-${smc.activeSwingHigh.price.toFixed(4)}`);
                  tradedStructureIdsRef.current.add(`live-break-high-${sym}-${smc.activeSwingHigh.time}-${smc.activeSwingHigh.price.toFixed(4)}`);
                }
                if (smc.activeSwingLow && q <= smc.activeSwingLow.price) {
                  tradedStructureIdsRef.current.add(`${sym}-swing-low-${smc.activeSwingLow.time}-${smc.activeSwingLow.price.toFixed(4)}`);
                  tradedStructureIdsRef.current.add(`live-break-low-${sym}-${smc.activeSwingLow.time}-${smc.activeSwingLow.price.toFixed(4)}`);
                }
              }
            });
          } else {
            setCurrentPhase(basePhaseCase1);
            currentPhaseRef.current = basePhaseCase1;
          }

          const payoutRate = (p.autoMartingalePayoutPercent || 83) / 100;
          const isInModeRecoveryCase1 = Boolean(p.inInterModeEnabled) && currentModeRef.current >= 1;
          const nextRecoveryStake = isInModeRecoveryCase1
            ? calculateCurrentStake()
            : Math.max(
                Math.ceil((finalAccumulatedLoss / payoutRate) * 100) / 100,
                calculateCurrentStake(nextStep, finalAccumulatedLoss)
              );

          if (individualMultiMarketEnabledRef.current && !p.inInterModeEnabled) {
            const prevTargetM = marketMartingaleStatesRef.current[targetSymbol] || {
              symbol: targetSymbol,
              currentMartingaleStep: 0,
              accumulatedLoss: 0,
              cycleLossCount: 0,
              isPausedAwaitingSignal: false,
            };
            const updatedTargetM: MarketMartingaleState = {
              ...prevTargetM,
              currentMartingaleStep: nextStep,
              accumulatedLoss: finalAccumulatedLoss,
              cycleLossCount: shouldPauseCase1 ? 0 : case1PhaseLossCount,
              isPausedAwaitingSignal: shouldPauseCase1,
              updatedAt: Date.now(),
            };
            marketMartingaleStatesRef.current[targetSymbol] = updatedTargetM;
            setMarketMartingaleStates((prev) => {
              const updated = { ...prev, [targetSymbol]: updatedTargetM };
              autoRecoveryStorage.saveMarketMartingaleStates(updated);
              return updated;
            });
          }

          autoRecoveryStorage.saveMartingaleState({
            currentMartingaleStep: nextStep,
            cycleLossCount: shouldPauseCase1 ? 0 : case1PhaseLossCount,
            isPausedAwaitingSignal: shouldPauseCase1,
            recoveryLockedMarket: null,
            startingBalance: startingBalanceRef.current,
            accumulatedLoss: p.inInterModeEnabled && currentModeRef.current >= 1 ? modeAccumulatedLossRef.current : finalAccumulatedLoss,
            currentPhase: currentPhaseRef.current,
            currentMode: currentModeRef.current,
            defaultModeLossCount: defaultModeLossCountRef.current,
            inModeLossCount: inModeLossCountRef.current,
            modeFirstStake: modeFirstStakeRef.current,
            modeAccumulatedLoss: modeAccumulatedLossRef.current,
            isInVirtualCount: p.virtualCountEnabled && !isTradeRecordVirtual(finishedTrade) ? false : isInVirtualCountRef.current,
            virtualCountLosses: p.virtualCountEnabled && !isTradeRecordVirtual(finishedTrade) ? virtualCountLossesRef.current : virtualCountLossesRef.current,
            isInModeShiftVirtual: isInModeShiftVirtualRef.current,
            modeShiftVirtualLosses: modeShiftVirtualLossesRef.current,
            isInVirtualShift: isInVirtualShiftRef.current,
            virtualShiftRealLosses: virtualShiftRealLossesRef.current,
            virtualShiftLossCount: virtualShiftLossCountRef.current,
          });

          // 4. File this corrected trade in our Corrected Loss Alert Counter Box with full cycle loss!
          const newCorrectedItem: CorrectedLossItem = {
            id: `corrected-${contractId}-${Date.now()}`,
            contractId,
            symbol: targetSymbol,
            symbolName: symName,
            lossAmount: finalAccumulatedLoss,
            entryBarrier: finishedTrade.entryBarrier,
            exitBarrier: finishedTrade.exitBarrier,
            localSettledOutcome: 'won',
            derivConfirmedOutcome: 'lost',
            timestamp: Date.now(),
            status: 'pending_recovery',
            recoveryStep: nextStep,
            recoveryStake: nextRecoveryStake,
          };

          setCorrectedLossItems((prev) => {
            const filtered = prev.filter((item) => item.contractId !== contractId);
            const updated = [newCorrectedItem, ...filtered];
            autoRecoveryStorage.saveCorrectedLossItems(updated);
            correctedLossItemsRef.current = updated;
            return updated;
          });

          const nextRealLoss = realConsecutiveLossesRef.current + 1;
          setRealConsecutiveLosses(nextRealLoss);
          realConsecutiveLossesRef.current = nextRealLoss;

          let shiftEngagedCase1 = false;
          if (p.virtualShiftEnabled && !isTradeRecordVirtual(finishedTrade)) {
            const shiftThreshCase1 = Math.max(1, p.virtualShiftThreshold ?? 3);
            const nextShiftRealCase1 = (savedPreWin ? savedPreWin.virtualShiftRealLosses : virtualShiftRealLossesRef.current) + 1;
            setVirtualShiftRealLosses(nextShiftRealCase1);
            virtualShiftRealLossesRef.current = nextShiftRealCase1;
            if (nextShiftRealCase1 >= shiftThreshCase1) {
              shiftEngagedCase1 = true;
              setIsInVirtualShift(true);
              isInVirtualShiftRef.current = true;
              setVirtualShiftLossCount(0);
              virtualShiftLossCountRef.current = 0;
            } else {
              autoRecoveryStorage.saveMartingaleState({
                virtualShiftRealLosses: nextShiftRealCase1,
              });
            }
          }

          const vHookEnabled = Boolean(p.virtualHookEnabled);
          const vThreshold = Math.max(1, p.virtualHookLossThreshold || 1);
          let hookEngaged = false;
          if (vHookEnabled && nextRealLoss >= vThreshold) {
            hookEngaged = true;
            setIsInVirtualHook(true);
            isInVirtualHookRef.current = true;
            setVirtualHookLossCount(0);
            virtualHookLossCountRef.current = 0;
          }

          let switchEngaged = false;
          let curBox = currentVirtualSwitchStageRef.current;
          if (p.virtualSwitchEnabled) {
            const activeBoxes = Array.isArray(p.virtualSwitchBoxes) && p.virtualSwitchBoxes.length > 0
              ? [...p.virtualSwitchBoxes].sort((a, b) => a - b)
              : [1, 2, 3];
            if (!activeBoxes.includes(curBox)) {
              curBox = activeBoxes[0];
              setCurrentVirtualSwitchStage(curBox);
              currentVirtualSwitchStageRef.current = curBox;
            }
            if (nextRealLoss >= curBox) {
              switchEngaged = true;
              setIsInVirtualSwitch(true);
              isInVirtualSwitchRef.current = true;
              setVirtualSwitchLossCount(0);
              virtualSwitchLossCountRef.current = 0;
            }
          }

          const isHookActive = Boolean(p.virtualHookEnabled) && isInVirtualHookRef.current;
          const isSwitchActive = Boolean(p.virtualSwitchEnabled) && isInVirtualSwitchRef.current;
          const isShiftActiveCase1 = Boolean(p.virtualShiftEnabled) && isInVirtualShiftRef.current;
          if (hookEngaged || switchEngaged || shiftEngagedCase1 || isHookActive || isSwitchActive || isShiftActiveCase1) {
            pendingStructureBreakRef.current = null;
            marketPendingBreaksRef.current = {};
            const nowSec = Math.floor(Date.now() / 1000);
            const secondInCandle = nowSec % 60;
            const settleCandleEpoch = nowSec - secondInCandle;
            if (selectedStrategyRef.current.id !== 'continuous_trade') {
              lastExecutedCandleEpochRef.current = settleCandleEpoch;
              minNextSignalCandleEpochRef.current = settleCandleEpoch + 60;
            } else {
              minNextSignalCandleEpochRef.current = 0;
            }

            autoRecoveryStorage.saveMartingaleState({
              currentMartingaleStep: nextStep,
              cycleLossCount: shouldPauseCase1 ? 0 : case1PhaseLossCount,
              isPausedAwaitingSignal: shouldPauseCase1,
              recoveryLockedMarket: null,
              startingBalance: startingBalanceRef.current,
              accumulatedLoss: finalAccumulatedLoss,
              currentPhase: currentPhaseRef.current,
              currentMode: currentModeRef.current,
              defaultModeLossCount: defaultModeLossCountRef.current,
              inModeLossCount: inModeLossCountRef.current,
              modeFirstStake: modeFirstStakeRef.current,
              modeAccumulatedLoss: modeAccumulatedLossRef.current,
              isInVirtualHook: isInVirtualHookRef.current,
              virtualHookLossCount: 0,
              isInVirtualShift: isInVirtualShiftRef.current,
              virtualShiftRealLosses: virtualShiftRealLossesRef.current,
              virtualShiftLossCount: 0,
              isInVirtualSwitch: isInVirtualSwitchRef.current,
              virtualSwitchLossCount: 0,
              realConsecutiveLosses: nextRealLoss,
              currentVirtualSwitchStage: curBox,
            });

            const modeName = switchEngaged || isInVirtualSwitchRef.current
              ? `VIRTUAL SWITCH (BOX ${curBox})`
              : shiftEngagedCase1 || isInVirtualShiftRef.current
              ? 'VIRTUAL SHIFT'
              : 'VIRTUAL HOOK';
            setBotStatusMessage(
              `[Deriv Official Correction]: Contract #${contractId} confirmed as LOSS by Deriv. Hit consecutive real loss(es). Switched to ${modeName} to protect real capital! Next trades will execute in virtual until 1 Virtual Win occurs.`
            );
            const stoppedCase1V = checkTakeProfitAndStopLoss(case1Snapshot);
            if (!stoppedCase1V && !shouldPauseCase1 && !isPausedAwaitingSignalRef.current && selectedStrategyRef.current.id === 'smc_structure_confluence' && (shiftEngagedCase1 || isShiftActiveCase1) && !isHookActive && !isSwitchActive) {
              deferredSmcReentryRef.current[targetSymbol] = {
                direction: (finishedTrade.contractType === 'PUT' ? 'PUT' : 'CALL') as 'CALL' | 'PUT',
                symbolName: symName,
                createdAt: Date.now(),
              };
            } else {
              delete deferredSmcReentryRef.current[targetSymbol];
            }
            notifyOfficialSettlementDone(targetSymbol);
            return;
          }

          const cycleNote = consecutiveCount > 1 ? ` (${consecutiveCount} consecutive losses joined: $${finalAccumulatedLoss.toFixed(2)})` : '';
          setBotStatusMessage(
            isInModeRecoveryCase1
              ? `[Deriv Official Correction]: Contract #${contractId} confirmed as LOSS by Deriv exit barrier. Updated to LOSS${cycleNote}. Mode ${currentModeRef.current} Stake ($${nextRecoveryStake.toFixed(2)}) armed for NEXT signal!`
              : `[Deriv Official Correction]: Contract #${contractId} confirmed as LOSS by Deriv exit barrier. Updated to LOSS${cycleNote}. Martingale Step ${nextStep} ($${nextRecoveryStake.toFixed(2)} at 83% payout) armed for NEXT signal to recover full loss!`
          );
          const stoppedCase1 = checkTakeProfitAndStopLoss(case1Snapshot);
          if (!stoppedCase1 && !shouldPauseCase1 && !isPausedAwaitingSignalRef.current && selectedStrategyRef.current.id === 'smc_structure_confluence') {
            deferredSmcReentryRef.current[targetSymbol] = {
              direction: (finishedTrade.contractType === 'PUT' ? 'PUT' : 'CALL') as 'CALL' | 'PUT',
              symbolName: symName,
              createdAt: Date.now(),
            };
          } else {
            delete deferredSmcReentryRef.current[targetSymbol];
          }
          notifyOfficialSettlementDone(targetSymbol);
          return;
        }

        // CASE 2: Deriv confirms WIN, but previously marked as lost:
        if (existingOutcome === 'lost' && (finishedTrade.status === 'won' || (finishedTrade.profit ?? 0) > 0)) {
          settledContractOutcomesRef.current.set(contractId, 'won');
          const safePayout = Number(finishedTrade.payout) || 0;
          const safeStake = Number(finishedTrade.stake) || 0;
          const positiveProfit = typeof finishedTrade.profit === 'number' && finishedTrade.profit > 0
            ? finishedTrade.profit
            : Number(Math.max(0, safePayout - safeStake).toFixed(2));
          const case2Snapshot = buildSnapshotWithRecord(tradeRecordsRef.current, {
            ...finishedTrade,
            contractId,
            status: 'won',
            profit: positiveProfit,
            payout: safePayout,
            stake: safeStake,
          });

          // Since Deriv confirmed it WON, this was NOT a real loss!
          // Reset real consecutive losses to 0 and ensure Virtual Hook, Virtual Shift, and Virtual Switch are OFF!
          setRealConsecutiveLosses(0);
          realConsecutiveLossesRef.current = 0;
          setIsInVirtualHook(false);
          isInVirtualHookRef.current = false;
          setVirtualHookLossCount(0);
          virtualHookLossCountRef.current = 0;
          setIsInVirtualShift(false);
          isInVirtualShiftRef.current = false;
          setVirtualShiftRealLosses(0);
          virtualShiftRealLossesRef.current = 0;
          setVirtualShiftLossCount(0);
          virtualShiftLossCountRef.current = 0;
          setIsInVirtualSwitch(false);
          isInVirtualSwitchRef.current = false;
          setVirtualSwitchLossCount(0);
          virtualSwitchLossCountRef.current = 0;

          setTradeRecords((prev) => {
            const existingIdx = prev.findIndex((t) => Number(t.contractId) === contractId);
            if (existingIdx >= 0) {
              const original = prev[existingIdx];
              const recordIsVirtual = isTradeRecordVirtual(original) || isTradeRecordVirtual(finishedTrade);
              const finalId = original.id && original.id.startsWith('VIRTUAL-')
                ? original.id
                : (recordIsVirtual ? `VIRTUAL-${contractId}` : (finishedTrade.id || String(contractId)));
              const updated = [...prev];
              updated[existingIdx] = {
                ...updated[existingIdx],
                ...finishedTrade,
                id: finalId,
                isVirtualTrade: recordIsVirtual,
                contractId,
                status: 'won',
                profit: positiveProfit,
                payout: safePayout,
                stake: safeStake,
              };
              tradeRecordsRef.current = updated;
              autoRecoveryStorage.saveTradeRecords(updated);
              return updated;
            }
            return prev;
          });

          // Credit payout for virtual simulation accounts safely with numbers (skip if trade was virtual)
          if (!isTradeRecordVirtual(finishedTrade) && (account?.isVirtual || derivWs.getIsSimulated() || sessionAuthRef.current?.token?.startsWith('DEMO'))) {
            const creditAmount = safePayout > 0 ? safePayout : Number((safeStake + positiveProfit).toFixed(2));
            setCurrentBalance((prev) => {
              const baseBal = Number(prev) || Number(currentBalanceRef.current) || 0;
              const nextBal = Number((baseBal + creditAmount).toFixed(2));
              currentBalanceRef.current = nextBal;
              return nextBal;
            });
          } else if (!isTradeRecordVirtual(finishedTrade)) {
            derivWs.subscribeBalance();
          }

          // Check if a subsequent Martingale trade is currently in flight:
          const inFlightTrade = activeTradeRef.current;
          const savedPreLoss = preLossPhaseStateRef.current.get(contractId);

          if (p.autopilotEnabled && !isTradeRecordVirtual(finishedTrade)) {
            const baseAccLoss = savedPreLoss?.autopilotAccumulatedLoss ?? autopilotAccumulatedLossRef.current;
            const baseSessionPnl = savedPreLoss?.autopilotSessionPnl ?? autopilotSessionPnlRef.current;
            const nextAccLoss = Math.max(0, Number((baseAccLoss - positiveProfit).toFixed(2)));
            const nextSessionPnl = Number((baseSessionPnl + positiveProfit).toFixed(2));

            setAutopilotAccumulatedLoss(nextAccLoss);
            autopilotAccumulatedLossRef.current = nextAccLoss;
            setAutopilotRealLossStreak(0);
            autopilotRealLossStreakRef.current = 0;
            setAutopilotIsVirtual(false);
            autopilotIsVirtualRef.current = false;
            setAutopilotVirtualWinCount(0);
            autopilotVirtualWinCountRef.current = 0;
            setAutopilotVirtualLossCount(0);
            autopilotVirtualLossCountRef.current = 0;
            setAutopilotSessionPnl(nextSessionPnl);
            autopilotSessionPnlRef.current = nextSessionPnl;

            correctedWinCreditRef.current = 0;
            setAccumulatedLoss(nextAccLoss);
            accumulatedLossRef.current = nextAccLoss;
            setCurrentMartingaleStep(nextAccLoss > 0.01 ? 1 : 0);
            currentMartingaleStepRef.current = nextAccLoss > 0.01 ? 1 : 0;
            setCycleLossCount(0);
            cycleLossCountRef.current = 0;
            setIsPausedAwaitingSignal(false);
            isPausedAwaitingSignalRef.current = false;
            setRecoveryLockedMarket(null);
            recoveryLockedMarketRef.current = null;
            if (!inFlightTrade) {
              autoRecoveryStorage.clearActiveTrade();
            }
            autoRecoveryStorage.clearCorrectedLossItems();
            correctedLossItemsRef.current = [];
            setCorrectedLossItems([]);

            const planAfterCase2 = calculateAutopilotPlan({
              riskAmount: Number(p.autopilotRiskAmount ?? 0),
              accountBalance: getSettledAccountBalanceRef(),
              accumulatedLoss: nextAccLoss,
              realLossStreak: 0,
              virtualLossCount: 0,
              virtualWinCount: 0,
              isVirtual: false,
              sessionPnl: nextSessionPnl,
              payoutPercent: p.autoMartingalePayoutPercent || 83,
            });

            autoRecoveryStorage.saveMartingaleState({
              currentMartingaleStep: nextAccLoss > 0.01 ? 1 : 0,
              cycleLossCount: 0,
              isPausedAwaitingSignal: false,
              recoveryLockedMarket: null,
              startingBalance: startingBalanceRef.current,
              accumulatedLoss: nextAccLoss,
              currentPhase: 1,
              autopilotAccumulatedLoss: nextAccLoss,
              autopilotRealLossStreak: 0,
              autopilotVirtualLossCount: 0,
              autopilotVirtualWinCount: 0,
              autopilotIsVirtual: false,
              autopilotSessionPnl: nextSessionPnl,
            });

            setBotStatusMessage(
              nextAccLoss <= 0.01
                ? `[Autopilot Official Confirmation]: Contract #${contractId} confirmed WON (+$${positiveProfit.toFixed(2)})! Full recovery complete -> Next Base Lot $${planAfterCase2.baseStake.toFixed(2)} | Remaining Budget: $${planAfterCase2.remainingBudget.toFixed(2)}.`
                : `[Autopilot Official Confirmation]: Contract #${contractId} confirmed WON (+$${positiveProfit.toFixed(2)})! Remaining recovery loss reduced to $${nextAccLoss.toFixed(2)} -> Next Smart Lot $${planAfterCase2.nextStake.toFixed(2)}.`
            );

            delete deferredSmcReentryRef.current[finishedTrade.symbol || p.symbol];
            checkTakeProfitAndStopLoss(case2Snapshot);
            notifyOfficialSettlementDone(finishedTrade.symbol);
            return;
          }

          if (p.inInterModeEnabled && !isTradeRecordVirtual(finishedTrade) && savedPreLoss) {
            const restoredMode = savedPreLoss.currentMode || 0;
            if (restoredMode >= 1) {
              const baseSeqLoss = Math.max(savedPreLoss.modeAccumulatedLoss || 0, savedPreLoss.accumulatedLoss || 0);
              const remainingLoss = Math.max(0, Number((baseSeqLoss - positiveProfit).toFixed(2)));
              const restoredFirstStake = savedPreLoss.modeFirstStake > 0
                ? savedPreLoss.modeFirstStake
                : modeFirstStakeRef.current;

              if (remainingLoss <= 0.01) {
                const surplusProfit = Math.max(0, Number((positiveProfit - baseSeqLoss).toFixed(2)));
                correctedWinCreditRef.current = inFlightTrade ? surplusProfit : 0;
                setCurrentMode(0);
                currentModeRef.current = 0;
                setDefaultModeLossCount(0);
                defaultModeLossCountRef.current = 0;
                setInModeLossCount(0);
                inModeLossCountRef.current = 0;
                setModeFirstStake(0);
                modeFirstStakeRef.current = 0;
                setModeAccumulatedLoss(0);
                modeAccumulatedLossRef.current = 0;
                setAccumulatedLoss(0);
                accumulatedLossRef.current = 0;
                setCurrentMartingaleStep(0);
                currentMartingaleStepRef.current = 0;
                setCycleLossCount(0);
                cycleLossCountRef.current = 0;
                setCurrentPhase(1);
                currentPhaseRef.current = 1;
                setIsPausedAwaitingSignal(false);
                isPausedAwaitingSignalRef.current = false;
                setRecoveryLockedMarket(null);
                recoveryLockedMarketRef.current = null;
                setIsInModeShiftVirtual(false);
                isInModeShiftVirtualRef.current = false;
                setModeShiftVirtualLosses(0);
                modeShiftVirtualLossesRef.current = 0;
                if (!inFlightTrade) {
                  autoRecoveryStorage.clearActiveTrade();
                }
                autoRecoveryStorage.clearCorrectedLossItems();
                correctedLossItemsRef.current = [];
                setCorrectedLossItems([]);

                autoRecoveryStorage.saveMartingaleState({
                  currentMartingaleStep: 0,
                  cycleLossCount: 0,
                  isPausedAwaitingSignal: false,
                  recoveryLockedMarket: null,
                  startingBalance: startingBalanceRef.current,
                  accumulatedLoss: 0,
                  currentPhase: 1,
                  currentMode: 0,
                  defaultModeLossCount: 0,
                  inModeLossCount: 0,
                  modeFirstStake: 0,
                  modeAccumulatedLoss: 0,
                  isInVirtualCount: !inFlightTrade && p.virtualCountEnabled ? true : isInVirtualCountRef.current,
                  virtualCountLosses: 0,
                  isInModeShiftVirtual: false,
                  modeShiftVirtualLosses: 0,
                });

                setBotStatusMessage(
                  `[Deriv Official Confirmation]: Contract #${contractId} confirmed WON! (+$${positiveProfit.toFixed(2)}). Mode ${restoredMode} loss FULLY RECOVERED! Switched back to Default Mode ($${p.stake.toFixed(2)}).`
                );
              } else {
                // Partial recovery: undo any false inModeLossCount or bogus mode escalation,
                // keep exact restoredMode & restoredFirstStake, reset inModeLossCount to 0!
                correctedWinCreditRef.current = 0;
                setCurrentMode(restoredMode);
                currentModeRef.current = restoredMode;
                setDefaultModeLossCount(0);
                defaultModeLossCountRef.current = 0;
                setInModeLossCount(0);
                inModeLossCountRef.current = 0;
                if (restoredFirstStake > 0) {
                  setModeFirstStake(restoredFirstStake);
                  modeFirstStakeRef.current = restoredFirstStake;
                }
                setModeAccumulatedLoss(remainingLoss);
                modeAccumulatedLossRef.current = remainingLoss;
                setAccumulatedLoss(remainingLoss);
                accumulatedLossRef.current = remainingLoss;
                setCurrentMartingaleStep(0);
                currentMartingaleStepRef.current = 0;
                setCycleLossCount(0);
                cycleLossCountRef.current = 0;
                setCurrentPhase(1);
                currentPhaseRef.current = 1;
                setIsPausedAwaitingSignal(false);
                isPausedAwaitingSignalRef.current = false;
                setRecoveryLockedMarket(null);
                recoveryLockedMarketRef.current = null;
                setIsInModeShiftVirtual(false);
                isInModeShiftVirtualRef.current = false;
                setModeShiftVirtualLosses(0);
                modeShiftVirtualLossesRef.current = 0;
                if (!inFlightTrade) {
                  autoRecoveryStorage.clearActiveTrade();
                }
                autoRecoveryStorage.clearCorrectedLossItems();
                correctedLossItemsRef.current = [];
                setCorrectedLossItems([]);

                autoRecoveryStorage.saveMartingaleState({
                  currentMartingaleStep: 0,
                  cycleLossCount: 0,
                  isPausedAwaitingSignal: false,
                  recoveryLockedMarket: null,
                  startingBalance: startingBalanceRef.current,
                  accumulatedLoss: remainingLoss,
                  currentPhase: 1,
                  currentMode: restoredMode,
                  defaultModeLossCount: 0,
                  inModeLossCount: 0,
                  modeFirstStake: restoredFirstStake,
                  modeAccumulatedLoss: remainingLoss,
                  isInVirtualCount: isInVirtualCountRef.current,
                  virtualCountLosses: 0,
                  isInModeShiftVirtual: false,
                  modeShiftVirtualLosses: 0,
                });

                const nextModeStakeAfterCase2 = calculateCurrentStake();
                setBotStatusMessage(
                  nextModeStakeAfterCase2 < (restoredFirstStake || p.stake)
                    ? `[Deriv Official Confirmation]: Contract #${contractId} confirmed WON! (+$${positiveProfit.toFixed(2)}). Reduced Mode ${restoredMode} remaining loss to $${remainingLoss.toFixed(2)} — auto-reducing next stake to $${nextModeStakeAfterCase2.toFixed(2)}!`
                    : `[Deriv Official Confirmation]: Contract #${contractId} confirmed WON! (+$${positiveProfit.toFixed(2)}). Restored Mode ${restoredMode} 1st stake ($${(restoredFirstStake || p.stake).toFixed(2)}) with $${remainingLoss.toFixed(2)} remaining loss.`
                );
              }

              delete deferredSmcReentryRef.current[finishedTrade.symbol || p.symbol];
              checkTakeProfitAndStopLoss(case2Snapshot);
              notifyOfficialSettlementDone(finishedTrade.symbol);
              return;
            } else {
              // False local loss happened in Default Mode (even if it falsely triggered a Mode 1 shift):
              // Restore Default Mode 0 and deduct positiveProfit from any pre-existing sequential loss!
              const baseSeqLoss = Math.max(savedPreLoss.modeAccumulatedLoss || 0, savedPreLoss.accumulatedLoss || 0);
              const remainingLoss = baseSeqLoss > 0.01
                ? Math.max(0, Number((baseSeqLoss - positiveProfit).toFixed(2)))
                : 0;
              setCurrentMode(0);
              currentModeRef.current = 0;
              setDefaultModeLossCount(0);
              defaultModeLossCountRef.current = 0;
              setInModeLossCount(0);
              inModeLossCountRef.current = 0;
              setModeFirstStake(0);
              modeFirstStakeRef.current = 0;
              setIsInModeShiftVirtual(false);
              isInModeShiftVirtualRef.current = false;
              setModeShiftVirtualLosses(0);
              modeShiftVirtualLossesRef.current = 0;

              if (remainingLoss > 0.01) {
                correctedWinCreditRef.current = 0;
                setModeAccumulatedLoss(remainingLoss);
                modeAccumulatedLossRef.current = remainingLoss;
                setAccumulatedLoss(remainingLoss);
                accumulatedLossRef.current = remainingLoss;
                setCurrentMartingaleStep(0);
                currentMartingaleStepRef.current = 0;
                setCycleLossCount(0);
                cycleLossCountRef.current = 0;
                setCurrentPhase(1);
                currentPhaseRef.current = 1;
                setIsPausedAwaitingSignal(false);
                isPausedAwaitingSignalRef.current = false;
                setRecoveryLockedMarket(null);
                recoveryLockedMarketRef.current = null;
                if (!inFlightTrade) {
                  autoRecoveryStorage.clearActiveTrade();
                }
                autoRecoveryStorage.clearCorrectedLossItems();
                correctedLossItemsRef.current = [];
                setCorrectedLossItems([]);
                autoRecoveryStorage.saveMartingaleState({
                  currentMartingaleStep: 0,
                  cycleLossCount: 0,
                  isPausedAwaitingSignal: false,
                  recoveryLockedMarket: null,
                  startingBalance: startingBalanceRef.current,
                  accumulatedLoss: remainingLoss,
                  currentPhase: 1,
                  currentMode: 0,
                  defaultModeLossCount: 0,
                  inModeLossCount: 0,
                  modeFirstStake: 0,
                  modeAccumulatedLoss: remainingLoss,
                  isInVirtualCount: isInVirtualCountRef.current,
                  virtualCountLosses: 0,
                  isInModeShiftVirtual: false,
                  modeShiftVirtualLosses: 0,
                });
                setBotStatusMessage(
                  `[Deriv Official Confirmation]: Contract #${contractId} confirmed WON! (+$${positiveProfit.toFixed(2)}). Reduced Default Mode sequential loss to $${remainingLoss.toFixed(2)} remaining.`
                );
                delete deferredSmcReentryRef.current[finishedTrade.symbol || p.symbol];
                checkTakeProfitAndStopLoss(case2Snapshot);
                notifyOfficialSettlementDone(finishedTrade.symbol);
                return;
              }

              setModeAccumulatedLoss(0);
              modeAccumulatedLossRef.current = 0;
            }
          }

          if (inFlightTrade) {
            // A subsequent Martingale trade is already running!
            // Store this profit credit so that if that in-flight trade happens to lose,
            // we subtract this positiveProfit to recover only the exact net loss on the next signal!
            correctedWinCreditRef.current = Number((correctedWinCreditRef.current + positiveProfit).toFixed(2));
            setBotStatusMessage(
              `[Deriv Official Correction]: Contract #${contractId} confirmed WON! (+$${positiveProfit.toFixed(2)}). An active trade is running: if it wins, Martingale stops. If it loses, profit (+$${positiveProfit.toFixed(2)}) will be subtracted to recover exact net loss on next signal.`
            );
          } else {
            // No trade running: simply reset Martingale back to base stake!
            correctedWinCreditRef.current = 0;
            setCurrentMartingaleStep(0);
            currentMartingaleStepRef.current = 0;
            setAccumulatedLoss(0);
            accumulatedLossRef.current = 0;
            setCycleLossCount(0);
            cycleLossCountRef.current = 0;
            setCurrentPhase(1);
            currentPhaseRef.current = 1;
            setIsPausedAwaitingSignal(false);
            isPausedAwaitingSignalRef.current = false;
            setRecoveryLockedMarket(null);
            recoveryLockedMarketRef.current = null;
            setCurrentMode(0);
            currentModeRef.current = 0;
            setDefaultModeLossCount(0);
            defaultModeLossCountRef.current = 0;
            setInModeLossCount(0);
            inModeLossCountRef.current = 0;
            setModeFirstStake(0);
            modeFirstStakeRef.current = 0;
            setModeAccumulatedLoss(0);
            modeAccumulatedLossRef.current = 0;
            setIsInModeShiftVirtual(false);
            isInModeShiftVirtualRef.current = false;
            setModeShiftVirtualLosses(0);
            modeShiftVirtualLossesRef.current = 0;
            autoRecoveryStorage.clearActiveTrade();
            autoRecoveryStorage.clearCorrectedLossItems();
            correctedLossItemsRef.current = [];
            setCorrectedLossItems([]);

            // Real account win confirmed by Deriv: if Virtual Count is enabled, switch back to Virtual
            if (p.virtualCountEnabled && !isTradeRecordVirtual(finishedTrade)) {
              setIsInVirtualCount(true);
              isInVirtualCountRef.current = true;
              setVirtualCountLosses(0);
              virtualCountLossesRef.current = 0;
            }

            autoRecoveryStorage.saveMartingaleState({
              currentMartingaleStep: 0,
              cycleLossCount: 0,
              isPausedAwaitingSignal: false,
              recoveryLockedMarket: null,
              startingBalance: startingBalanceRef.current,
              accumulatedLoss: 0,
              currentPhase: 1,
              currentMode: 0,
              defaultModeLossCount: 0,
              inModeLossCount: 0,
              modeFirstStake: 0,
              modeAccumulatedLoss: 0,
              isInVirtualCount: p.virtualCountEnabled ? true : isInVirtualCountRef.current,
              virtualCountLosses: 0,
              isInModeShiftVirtual: false,
              modeShiftVirtualLosses: 0,
            });

            if (individualMultiMarketEnabledRef.current && !p.inInterModeEnabled && finishedTrade.symbol) {
              const sym = finishedTrade.symbol;
              const resetMState: MarketMartingaleState = {
                symbol: sym,
                currentMartingaleStep: 0,
                accumulatedLoss: 0,
                cycleLossCount: 0,
                isPausedAwaitingSignal: false,
                lastLossStake: undefined,
                updatedAt: Date.now(),
              };
              setMarketMartingaleStates((prev) => {
                const updated = { ...prev, [sym]: resetMState };
                marketMartingaleStatesRef.current = updated;
                autoRecoveryStorage.saveMarketMartingaleStates(updated);
                return updated;
              });
              marketPendingBreaksRef.current[sym] = null;
            }

            setBotStatusMessage(
              `[Deriv Official Confirmation]: Contract #${contractId} confirmed WON! (+$${positiveProfit.toFixed(2)}). Martingale reset to base stake ($${p.stake.toFixed(2)}). All volatilities free: waiting for next valid signal...`
            );
          }
          delete deferredSmcReentryRef.current[finishedTrade.symbol || p.symbol];
          checkTakeProfitAndStopLoss(case2Snapshot);
          notifyOfficialSettlementDone(finishedTrade.symbol);
          return;
        }

        // CASE 3: Always sync exact exitBarrier and entryBarrier from Deriv on the exact settled contract ONLY
        if (finishedTrade.exitBarrier || finishedTrade.entryBarrier || finishedTrade.exitSpot) {
          const parsedProfit =
            finishedTrade.profit !== undefined &&
            finishedTrade.profit !== null &&
            !isNaN(Number(finishedTrade.profit))
              ? Number(finishedTrade.profit)
              : undefined;
          const parsedPayout =
            finishedTrade.payout !== undefined &&
            finishedTrade.payout !== null &&
            !isNaN(Number(finishedTrade.payout))
              ? Number(finishedTrade.payout)
              : undefined;
          const parsedStake = Number(finishedTrade.stake) || 0;
          let safeFinishedProfit = parsedProfit;
          if (finishedTrade.status === 'won' && (safeFinishedProfit === undefined || safeFinishedProfit <= 0)) {
            if (parsedPayout !== undefined && parsedStake > 0 && parsedPayout > parsedStake) {
              safeFinishedProfit = Number((parsedPayout - parsedStake).toFixed(2));
            } else {
              safeFinishedProfit = undefined;
            }
          }

          if (
            finishedTrade.status === 'won' &&
            safeFinishedProfit !== undefined &&
            safeFinishedProfit > 0 &&
            p.inInterModeEnabled &&
            !isTradeRecordVirtual(finishedTrade) &&
            !derivProfitAdjustedContractIdsRef.current.has(contractId)
          ) {
            const prevRec = tradeRecordsRef.current.find(
              (t) => (finishedTrade.id && t.id === finishedTrade.id) || (contractId > 0 && Number(t.contractId) === contractId)
            );
            if (prevRec && prevRec.status === 'won' && typeof prevRec.profit === 'number') {
              const profitDiff = Number((prevRec.profit - safeFinishedProfit).toFixed(2));
              derivProfitAdjustedContractIdsRef.current.add(contractId);
              const curSeqLoss = Math.max(modeAccumulatedLossRef.current, accumulatedLossRef.current);
              if (Math.abs(profitDiff) > 0.009 && (curSeqLoss > 0.01 || currentModeRef.current >= 1 || profitDiff > 0.009)) {
                const rawAdjusted = Number((curSeqLoss + profitDiff).toFixed(2));
                if (rawAdjusted <= 0.01) {
                  setCurrentMode(0);
                  currentModeRef.current = 0;
                  setDefaultModeLossCount(0);
                  defaultModeLossCountRef.current = 0;
                  setInModeLossCount(0);
                  inModeLossCountRef.current = 0;
                  setModeFirstStake(0);
                  modeFirstStakeRef.current = 0;
                  setModeAccumulatedLoss(0);
                  modeAccumulatedLossRef.current = 0;
                  setAccumulatedLoss(0);
                  accumulatedLossRef.current = 0;
                  setIsInModeShiftVirtual(false);
                  isInModeShiftVirtualRef.current = false;
                  setModeShiftVirtualLosses(0);
                  modeShiftVirtualLossesRef.current = 0;
                  autoRecoveryStorage.saveMartingaleState({
                    accumulatedLoss: 0,
                    modeAccumulatedLoss: 0,
                    currentMode: 0,
                    defaultModeLossCount: 0,
                    inModeLossCount: 0,
                    modeFirstStake: 0,
                    isInModeShiftVirtual: false,
                    modeShiftVirtualLosses: 0,
                  });
                } else {
                  setModeAccumulatedLoss(rawAdjusted);
                  modeAccumulatedLossRef.current = rawAdjusted;
                  setAccumulatedLoss(rawAdjusted);
                  accumulatedLossRef.current = rawAdjusted;
                  autoRecoveryStorage.saveMartingaleState({
                    accumulatedLoss: rawAdjusted,
                    modeAccumulatedLoss: rawAdjusted,
                  });
                }
              }
            }
          }
          setTradeRecords((prev) => {
            const idx = prev.findIndex(
              (t) =>
                (finishedTrade.id && t.id === finishedTrade.id) ||
                (contractId > 0 && Number(t.contractId) === contractId)
            );
            if (idx >= 0) {
              const original = prev[idx];
              const recordIsVirtual = isTradeRecordVirtual(original) || isTradeRecordVirtual(finishedTrade);
              const finalId = original.id && original.id.startsWith('VIRTUAL-')
                ? original.id
                : (recordIsVirtual ? `VIRTUAL-${contractId}` : (original.id || String(contractId)));
              const updatedStatus = finishedTrade.status && finishedTrade.status !== 'open' ? finishedTrade.status : original.status;
              const resolvedProfit =
                updatedStatus === 'won'
                  ? (safeFinishedProfit !== undefined && safeFinishedProfit > 0 ? safeFinishedProfit : updatedFallbackProfit(original))
                  : (safeFinishedProfit !== undefined ? safeFinishedProfit : original.profit);
              function updatedFallbackProfit(rec: TradeRecord): number {
                return typeof rec.profit === 'number' && rec.profit > 0
                  ? rec.profit
                  : (parsedPayout !== undefined && (Number(rec.stake) || parsedStake) > 0 && parsedPayout > (Number(rec.stake) || parsedStake)
                    ? Number((parsedPayout - (Number(rec.stake) || parsedStake)).toFixed(2))
                    : rec.profit);
              }
              const resolvedPayout =
                updatedStatus === 'won'
                  ? (parsedPayout !== undefined && parsedPayout > 0 ? parsedPayout : original.payout)
                  : (parsedPayout !== undefined ? parsedPayout : original.payout);
              const updated = [...prev];
              updated[idx] = {
                ...updated[idx],
                id: finalId,
                status: updatedStatus,
                isVirtualTrade: recordIsVirtual,
                exitSpot: finishedTrade.exitSpot !== undefined ? finishedTrade.exitSpot : updated[idx].exitSpot,
                exitBarrier: finishedTrade.exitBarrier || updated[idx].exitBarrier,
                entrySpot: finishedTrade.entrySpot !== undefined ? finishedTrade.entrySpot : updated[idx].entrySpot,
                entryBarrier: finishedTrade.entryBarrier || updated[idx].entryBarrier,
                profit: resolvedProfit,
                payout: resolvedPayout,
              };
              tradeRecordsRef.current = updated;
              autoRecoveryStorage.saveTradeRecords(updated);
              return updated;
            }
            return prev;
          });
          if (finishedTrade.status === 'won') {
            delete deferredSmcReentryRef.current[finishedTrade.symbol || p.symbol];
          }
        }
        if (isOfficialDerivConfirmation && !isTradeRecordVirtual(finishedTrade)) {
          derivWs.subscribeBalance();
          if (
            sessionAuthRef.current?.token &&
            !sessionAuthRef.current.token.startsWith('DEMO') &&
            !derivWs.getIsSimulated()
          ) {
            fetch('/api/account/balance', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                token: sessionAuthRef.current.token,
                accountId: accountRef.current?.loginid,
                appId,
              }),
            })
              .then((res) => res.json())
              .then((data) => {
                if (data?.balance?.balance !== undefined && !isNaN(Number(data.balance.balance))) {
                  const b = Number(data.balance.balance);
                  setCurrentBalance(b);
                  currentBalanceRef.current = b;
                }
              })
              .catch(() => {});
          }
        }
        notifyOfficialSettlementDone(finishedTrade.symbol);
        return;
      }

      const isWon = finishedTrade.status === 'won' || (typeof finishedTrade.profit === 'number' && finishedTrade.profit > 0);
      handledContractIdsRef.current.add(contractId);
      settledContractOutcomesRef.current.set(contractId, isWon ? 'won' : 'lost');
      if (isOfficialDerivConfirmation && contractId > 0) {
        derivOfficialSettledIdsRef.current.add(contractId);
        pendingBrokerSettlementRef.current.delete(contractId);
      }

      if (finishedTrade.symbol) {
        const curForSym = activeTradesRef.current.get(finishedTrade.symbol);
        if (curForSym && Number(curForSym.contractId) === contractId) {
          activeTradesRef.current.delete(finishedTrade.symbol);
        }
      }
      for (const [sym, t] of activeTradesRef.current.entries()) {
        if (Number(t.contractId) === contractId) {
          activeTradesRef.current.delete(sym);
        }
      }
      const remainingActiveTrades = Array.from(activeTradesRef.current.values());
      setActiveTrades(remainingActiveTrades);
      activeTradeRef.current = remainingActiveTrades.length > 0 ? remainingActiveTrades[0] : null;

      if (remainingActiveTrades.length === 0) {
        setIsTradePending(false);
        isTradePendingRef.current = false;
        isExecutingTradeRef.current = false;
        autoRecoveryStorage.clearActiveTrade();
      } else {
        autoRecoveryStorage.saveActiveTrade(remainingActiveTrades[0]);
      }

      const potentialPayout = finishedTrade.payout > 0
        ? finishedTrade.payout
        : Number((finishedTrade.stake * 1.84).toFixed(2));
      const finalizedProfit = isWon
        ? (finishedTrade.profit > 0 ? finishedTrade.profit : Number((potentialPayout - finishedTrade.stake).toFixed(2)))
        : -finishedTrade.stake;

      const isVirtual = isTradeRecordVirtual(finishedTrade);
      const properId = finishedTrade.id && finishedTrade.id.startsWith('VIRTUAL-')
        ? finishedTrade.id
        : (isVirtual ? `VIRTUAL-${contractId}` : String(contractId));

      const resolvedFinishedTrade: TradeRecord = {
        ...finishedTrade,
        contractId,
        id: properId,
        payout: potentialPayout,
        profit: finalizedProfit,
        status: isWon ? 'won' : 'lost',
        isVirtualTrade: isVirtual,
      };
      const resolvedSnapshot = buildSnapshotWithRecord(tradeRecordsRef.current, resolvedFinishedTrade);
      tradeRecordsRef.current = resolvedSnapshot;

      // Update trade history records with locked outcome (strictly match by id / contractId first)
      setTradeRecords((prev) => {
        let existingIdx = prev.findIndex(
          (t) =>
            (properId && t.id === properId) ||
            (contractId > 0 && Number(t.contractId) === contractId)
        );
        if (existingIdx < 0 && (!contractId || isNaN(contractId))) {
          existingIdx = prev.findIndex(
            (t) => t.symbol === resolvedFinishedTrade.symbol && t.status === 'open'
          );
        }
        let updated: TradeRecord[];
        if (existingIdx >= 0) {
          const original = prev[existingIdx];
          const resolvedSymbol = original.symbol || resolvedFinishedTrade.symbol;
          const mDef = VOLATILITY_MARKETS.find((m) => m.symbol === resolvedSymbol);
          const resolvedSymbolName = original.symbolName || mDef?.name || resolvedFinishedTrade.symbolName || resolvedSymbol;
          const recordIsVirtual = isTradeRecordVirtual(original) || isVirtual;
          const finalId = original.id && original.id.startsWith('VIRTUAL-')
            ? original.id
            : (recordIsVirtual ? `VIRTUAL-${contractId}` : resolvedFinishedTrade.id);

          updated = [...prev];
          updated[existingIdx] = {
            ...resolvedFinishedTrade,
            id: finalId,
            isVirtualTrade: recordIsVirtual,
            symbol: resolvedSymbol,
            symbolName: resolvedSymbolName,
          };
        } else {
          const mDef = VOLATILITY_MARKETS.find((m) => m.symbol === resolvedFinishedTrade.symbol);
          const resolvedTrade = {
            ...resolvedFinishedTrade,
            isVirtualTrade: isVirtual,
            symbolName: resolvedFinishedTrade.symbolName || mDef?.name || resolvedFinishedTrade.symbol,
          };
          updated = [resolvedTrade, ...prev];
        }
        autoRecoveryStorage.saveTradeRecords(updated);
        return updated;
      });

      // Update balance on settlement for real trades (skip if trade was virtual)
      if (!isTradeRecordVirtual(finishedTrade)) {
        if (isWon) {
          const safePayout = Number(resolvedFinishedTrade.payout) || 0;
          setCurrentBalance((prev) => {
            const baseBal = Number(prev) || Number(currentBalanceRef.current) || 0;
            const nextBal = Number((baseBal + safePayout).toFixed(2));
            currentBalanceRef.current = nextBal;
            return nextBal;
          });
        }
        if (isOfficialDerivConfirmation && !derivWs.getIsSimulated()) {
          derivWs.subscribeBalance();
        }
        if (
          isOfficialDerivConfirmation &&
          sessionAuthRef.current?.token &&
          !sessionAuthRef.current.token.startsWith('DEMO') &&
          !derivWs.getIsSimulated()
        ) {
          fetch('/api/account/balance', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              token: sessionAuthRef.current.token,
              accountId: accountRef.current?.loginid,
              appId,
            }),
          })
            .then((res) => res.json())
            .then((data) => {
              if (data?.balance?.balance !== undefined && !isNaN(Number(data.balance.balance))) {
                const b = Number(data.balance.balance);
                setCurrentBalance(b);
                currentBalanceRef.current = b;
              }
            })
            .catch(() => {});
        }
      }

      // Martingale stake progression logic & Multi-Phase Pause Trade continuity & Market Locking
      if (p.autopilotEnabled) {
        const autoTradeSymbol = finishedTrade.symbol || p.symbol;
        const autoMDef = VOLATILITY_MARKETS.find((m) => m.symbol === autoTradeSymbol);
        const autoSymName = finishedTrade.symbolName || autoMDef?.name || autoTradeSymbol;
        const nowSecAuto = Math.floor(Date.now() / 1000);
        const secondInCandleAuto = nowSecAuto % 60;
        const wallEpochAuto = nowSecAuto - secondInCandleAuto;

        if (isVirtual) {
          // Virtual Probe execution inside Autopilot Streak Breaker (respects Post-Martingale)
          if (isWon) {
            const nextVWins = autopilotVirtualWinCountRef.current + 1;
            const probePlan = calculateAutopilotPlan({
              riskAmount: Number(p.autopilotRiskAmount ?? 0),
              accountBalance: getSettledAccountBalanceRef(),
              accumulatedLoss: autopilotAccumulatedLossRef.current,
              realLossStreak: autopilotRealLossStreakRef.current,
              virtualLossCount: autopilotVirtualLossCountRef.current,
              virtualWinCount: nextVWins,
              isVirtual: true,
              sessionPnl: autopilotSessionPnlRef.current,
              payoutPercent: p.autoMartingalePayoutPercent || 83,
            });

            if (nextVWins >= probePlan.requiredVirtualWins) {
              setAutopilotIsVirtual(false);
              autopilotIsVirtualRef.current = false;
              setAutopilotVirtualWinCount(0);
              autopilotVirtualWinCountRef.current = 0;
              setAutopilotVirtualLossCount(0);
              autopilotVirtualLossCountRef.current = 0;
              setAutopilotRealLossStreak(0);
              autopilotRealLossStreakRef.current = 0;
              setRecoveryLockedMarket(null);
              recoveryLockedMarketRef.current = null;
              setCycleLossCount(0);
              cycleLossCountRef.current = 0;
              setIsPausedAwaitingSignal(false);
              isPausedAwaitingSignalRef.current = false;
              pausedFromMarketRef.current = null;

              const resumedPlan = calculateAutopilotPlan({
                riskAmount: Number(p.autopilotRiskAmount ?? 0),
                accountBalance: getSettledAccountBalanceRef(),
                accumulatedLoss: autopilotAccumulatedLossRef.current,
                realLossStreak: 0,
                virtualLossCount: 0,
                virtualWinCount: 0,
                isVirtual: false,
                sessionPnl: autopilotSessionPnlRef.current,
                payoutPercent: p.autoMartingalePayoutPercent || 83,
              });

              autoRecoveryStorage.saveMartingaleState({
                currentMartingaleStep: autopilotAccumulatedLossRef.current > 0.01 ? 1 : 0,
                accumulatedLoss: autopilotAccumulatedLossRef.current,
                startingBalance: startingBalanceRef.current,
                currentPhase: currentPhaseRef.current || 1,
                cycleLossCount: 0,
                isPausedAwaitingSignal: false,
                recoveryLockedMarket: null,
                autopilotAccumulatedLoss: autopilotAccumulatedLossRef.current,
                autopilotRealLossStreak: 0,
                autopilotVirtualLossCount: 0,
                autopilotVirtualWinCount: 0,
                autopilotIsVirtual: false,
                autopilotSessionPnl: autopilotSessionPnlRef.current,
              });

              pendingStructureBreakRef.current = null;
              marketPendingBreaksRef.current = {};
              if (selectedStrategyRef.current.id !== 'continuous_trade') {
                lastExecutedCandleEpochRef.current = wallEpochAuto;
                minNextSignalCandleEpochRef.current = wallEpochAuto + 60;
              } else {
                minNextSignalCandleEpochRef.current = 0;
              }

              setBotStatusMessage(
                `[Autopilot Streak Breaker WON]: Virtual trade #${contractId} on ${autoSymName} WON! Streak broken -> Returning to REAL ACCOUNT (${resumedPlan.phaseLabel}: $${resumedPlan.nextStake.toFixed(2)} | Recovery Loss: $${autopilotAccumulatedLossRef.current.toFixed(2)}).`
              );
            } else {
              setAutopilotVirtualWinCount(nextVWins);
              autopilotVirtualWinCountRef.current = nextVWins;
              setCycleLossCount(0);
              cycleLossCountRef.current = 0;
              setIsPausedAwaitingSignal(false);
              isPausedAwaitingSignalRef.current = false;
              setRecoveryLockedMarket(null);
              recoveryLockedMarketRef.current = null;
              pausedFromMarketRef.current = null;

              autoRecoveryStorage.saveMartingaleState({
                currentMartingaleStep: autopilotRealLossStreakRef.current,
                accumulatedLoss: autopilotAccumulatedLossRef.current,
                startingBalance: startingBalanceRef.current,
                currentPhase: currentPhaseRef.current || 1,
                cycleLossCount: 0,
                isPausedAwaitingSignal: false,
                recoveryLockedMarket: null,
                autopilotAccumulatedLoss: autopilotAccumulatedLossRef.current,
                autopilotRealLossStreak: autopilotRealLossStreakRef.current,
                autopilotVirtualLossCount: autopilotVirtualLossCountRef.current,
                autopilotVirtualWinCount: nextVWins,
                autopilotIsVirtual: true,
                autopilotSessionPnl: autopilotSessionPnlRef.current,
              });
              setBotStatusMessage(
                `[Autopilot Virtual Probe]: Virtual Win ${nextVWins}/${probePlan.requiredVirtualWins} confirmed. Waiting for next signal to clear Streak Breaker before resuming REAL lot ($${probePlan.armedRealStake.toFixed(2)}).`
              );
            }
          } else {
            const nextVLosses = autopilotVirtualLossCountRef.current + 1;
            setAutopilotVirtualWinCount(0);
            autopilotVirtualWinCountRef.current = 0;
            setAutopilotVirtualLossCount(nextVLosses);
            autopilotVirtualLossCountRef.current = nextVLosses;
            setAutopilotIsVirtual(true);
            autopilotIsVirtualRef.current = true;

            const isPauseActiveV = p.pauseTradeEnabled !== false;
            const pauseLimitV = Math.max(1, p.pauseLossThreshold ?? 2);
            const nextPhaseLossV = cycleLossCountRef.current + 1;
            const shouldPauseV = isPauseActiveV && nextPhaseLossV >= pauseLimitV;

            const lossSymCandlesV = autoTradeSymbol === p.symbol ? candlesRef.current : marketCandlesRef.current[autoTradeSymbol];
            const latestCandleEpochV = lossSymCandlesV && lossSymCandlesV.length > 0
              ? lossSymCandlesV[lossSymCandlesV.length - 1].epoch
              : wallEpochAuto;
            const effectiveSettleEpochV = Math.max(latestCandleEpochV, wallEpochAuto);
            const nextFreshEpochV = secondInCandleAuto <= 5 ? effectiveSettleEpochV : effectiveSettleEpochV + 60;

            if (shouldPauseV) {
              const nextPhaseV = (currentPhaseRef.current || 1) + 1;
              setCurrentPhase(nextPhaseV);
              currentPhaseRef.current = nextPhaseV;
              setCycleLossCount(0);
              cycleLossCountRef.current = 0;
              setIsPausedAwaitingSignal(true);
              isPausedAwaitingSignalRef.current = true;
              setRecoveryLockedMarket(null);
              recoveryLockedMarketRef.current = null;
              pausedFromMarketRef.current = null;
            } else if (isPauseActiveV) {
              setCycleLossCount(nextPhaseLossV);
              cycleLossCountRef.current = nextPhaseLossV;
              setIsPausedAwaitingSignal(false);
              isPausedAwaitingSignalRef.current = false;
            } else {
              setCycleLossCount(0);
              cycleLossCountRef.current = 0;
              setIsPausedAwaitingSignal(false);
              isPausedAwaitingSignalRef.current = false;
              setRecoveryLockedMarket(null);
              recoveryLockedMarketRef.current = null;
            }

            const stayPlan = calculateAutopilotPlan({
              riskAmount: Number(p.autopilotRiskAmount ?? 0),
              accountBalance: getSettledAccountBalanceRef(),
              accumulatedLoss: autopilotAccumulatedLossRef.current,
              realLossStreak: autopilotRealLossStreakRef.current,
              virtualLossCount: nextVLosses,
              virtualWinCount: 0,
              isVirtual: true,
              sessionPnl: autopilotSessionPnlRef.current,
              payoutPercent: p.autoMartingalePayoutPercent || 83,
            });

            autoRecoveryStorage.saveMartingaleState({
              currentMartingaleStep: autopilotRealLossStreakRef.current,
              accumulatedLoss: autopilotAccumulatedLossRef.current,
              startingBalance: startingBalanceRef.current,
              currentPhase: currentPhaseRef.current,
              cycleLossCount: cycleLossCountRef.current,
              isPausedAwaitingSignal: isPausedAwaitingSignalRef.current,
              recoveryLockedMarket: recoveryLockedMarketRef.current,
              autopilotAccumulatedLoss: autopilotAccumulatedLossRef.current,
              autopilotRealLossStreak: autopilotRealLossStreakRef.current,
              autopilotVirtualLossCount: nextVLosses,
              autopilotVirtualWinCount: 0,
              autopilotIsVirtual: true,
              autopilotSessionPnl: autopilotSessionPnlRef.current,
            });

            setBotStatusMessage(
              shouldPauseV
                ? `[Autopilot Virtual Probe | Post-Martingale Paused (${pauseLimitV}/${pauseLimitV})]: Simulated loss #${nextVLosses} absorbed ($0.00 real risk). Post-Martingale paused — awaiting NEW signal until ${stayPlan.requiredVirtualWins} Virtual Win!`
                : `[Autopilot Virtual Probe${isPauseActiveV ? ` | Attempt ${nextPhaseLossV}/${pauseLimitV}` : ''}]: Simulated loss #${nextVLosses} absorbed ($0.00 real risk)! Staying in Virtual until ${stayPlan.requiredVirtualWins} Virtual Win before deploying $${stayPlan.armedRealStake.toFixed(2)}.`
            );

            pendingStructureBreakRef.current = null;
            marketPendingBreaksRef.current = {};
            if (selectedStrategyRef.current.id !== 'continuous_trade') {
              lastExecutedCandleEpochRef.current = secondInCandleAuto > 5 ? effectiveSettleEpochV : effectiveSettleEpochV - 60;
              marketLastExecutedCandleEpochRef.current[autoTradeSymbol] = secondInCandleAuto > 5 ? effectiveSettleEpochV : effectiveSettleEpochV - 60;
              if (shouldPauseV) {
                minNextSignalCandleEpochRef.current = nextFreshEpochV;
                marketMinNextSignalCandleEpochRef.current[autoTradeSymbol] = nextFreshEpochV;
                if (latestSmcResultRef.current?.structures) {
                  latestSmcResultRef.current.structures.forEach((s) => {
                    if (s.breakTime < nextFreshEpochV) tradedStructureIdsRef.current.add(s.id);
                  });
                }
                Object.keys(marketSmcRef.current).forEach((sym) => {
                  const smc = marketSmcRef.current[sym];
                  if (smc?.structures) {
                    smc.structures.forEach((s) => {
                      if (s.breakTime < nextFreshEpochV) tradedStructureIdsRef.current.add(s.id);
                    });
                  }
                });
              } else {
                minNextSignalCandleEpochRef.current = 0;
                marketMinNextSignalCandleEpochRef.current[autoTradeSymbol] = 0;
                if (isAutoTradingRef.current && selectedStrategyRef.current.id === 'smc_structure_confluence' && !isPausedAwaitingSignalRef.current && secondInCandleAuto >= 58) {
                  pending59sReentryMarketsRef.current.add(autoTradeSymbol);
                  setTimeout(() => {
                    pending59sReentryMarketsRef.current.delete(autoTradeSymbol);
                    if (!isAutoTradingRef.current || selectedStrategyRef.current.id !== 'smc_structure_confluence' || isPausedAwaitingSignalRef.current) return;
                    if (checkTakeProfitAndStopLoss(tradeRecordsRef.current)) return;
                    if (activeTradeRef.current || activeTradesRef.current.size > 0 || isExecutingTradeRef.current || isTradePendingRef.current) return;
                    marketPendingBreaksRef.current[autoTradeSymbol] = null;
                    if (autoTradeSymbol === paramsRef.current.symbol) pendingStructureBreakRef.current = null;
                    const curSec = Math.floor(Date.now() / 1000);
                    const wEpoch = curSec - (curSec % 60);
                    lastExecutedCandleEpochRef.current = wEpoch;
                    marketLastExecutedCandleEpochRef.current[autoTradeSymbol] = wEpoch;
                    const smcNow = autoTradeSymbol === paramsRef.current.symbol ? latestSmcResultRef.current : marketSmcRef.current[autoTradeSymbol];
                    const trendDir = smcNow?.currentTrend === 'BEARISH' ? 'PUT' : (smcNow?.currentTrend === 'BULLISH' ? 'CALL' : null);
                    const chosenType: 'CALL' | 'PUT' = trendDir || (finishedTrade.contractType === 'PUT' ? 'PUT' : 'CALL') || lastTradeDirectionRef.current || 'CALL';
                    const nextStakeNow = calculateCurrentStake();
                    executeTradeRef.current(chosenType, nextStakeNow, undefined, autoTradeSymbol, autoSymName);
                  }, 0);
                }
              }
            } else {
              minNextSignalCandleEpochRef.current = shouldPauseV ? nextFreshEpochV : 0;
              marketMinNextSignalCandleEpochRef.current[autoTradeSymbol] = shouldPauseV ? nextFreshEpochV : 0;
            }
          }
          return;
        }

        // REAL trade settlement under Autopilot (respects full Post-Martingale phase, pause & lock logic)
        if (isWon) {
          preWinPhaseStateRef.current.set(contractId, {
            cycleLossCount: cycleLossCountRef.current,
            currentPhase: currentPhaseRef.current || 1,
            isPausedAwaitingSignal: isPausedAwaitingSignalRef.current,
            isInVirtualCount: false,
            virtualCountLosses: 0,
            defaultModeLossCount: 0,
            inModeLossCount: 0,
            currentMode: 0,
            modeFirstStake: 0,
            modeAccumulatedLoss: 0,
            isInModeShiftVirtual: false,
            modeShiftVirtualLosses: 0,
            isInVirtualShift: false,
            virtualShiftRealLosses: 0,
            virtualShiftLossCount: 0,
            autopilotAccumulatedLoss: autopilotAccumulatedLossRef.current,
            autopilotRealLossStreak: autopilotRealLossStreakRef.current,
            autopilotVirtualLossCount: autopilotVirtualLossCountRef.current,
            autopilotVirtualWinCount: autopilotVirtualWinCountRef.current,
            autopilotIsVirtual: autopilotIsVirtualRef.current,
            autopilotSessionPnl: autopilotSessionPnlRef.current,
          });
          if (preWinPhaseStateRef.current.size > 50) {
            const oldestKey = preWinPhaseStateRef.current.keys().next().value;
            if (oldestKey !== undefined) preWinPhaseStateRef.current.delete(oldestKey);
          }

          const winProfit = Math.max(0, Number(finalizedProfit));
          const prevAccLoss = autopilotAccumulatedLossRef.current;
          const nextAccLoss = Math.max(0, Number((prevAccLoss - winProfit).toFixed(2)));
          const nextSessionPnl = Number((autopilotSessionPnlRef.current + winProfit).toFixed(2));

          setAutopilotAccumulatedLoss(nextAccLoss);
          autopilotAccumulatedLossRef.current = nextAccLoss;
          setAutopilotRealLossStreak(0);
          autopilotRealLossStreakRef.current = 0;
          setAutopilotIsVirtual(false);
          autopilotIsVirtualRef.current = false;
          setAutopilotVirtualWinCount(0);
          autopilotVirtualWinCountRef.current = 0;
          setAutopilotVirtualLossCount(0);
          autopilotVirtualLossCountRef.current = 0;
          setAutopilotSessionPnl(nextSessionPnl);
          autopilotSessionPnlRef.current = nextSessionPnl;

          setAccumulatedLoss(nextAccLoss);
          accumulatedLossRef.current = nextAccLoss;
          setCurrentMartingaleStep(nextAccLoss > 0.01 ? 1 : 0);
          currentMartingaleStepRef.current = nextAccLoss > 0.01 ? 1 : 0;
          setCycleLossCount(0);
          cycleLossCountRef.current = 0;
          setCurrentPhase(1);
          currentPhaseRef.current = 1;
          setIsPausedAwaitingSignal(false);
          isPausedAwaitingSignalRef.current = false;
          setRecoveryLockedMarket(null);
          recoveryLockedMarketRef.current = null;
          pausedFromMarketRef.current = null;
          pendingStructureBreakRef.current = null;
          marketPendingBreaksRef.current = {};

          const nextPlan = calculateAutopilotPlan({
            riskAmount: Number(p.autopilotRiskAmount ?? 0),
            accountBalance: getSettledAccountBalanceRef(),
            accumulatedLoss: nextAccLoss,
            realLossStreak: 0,
            virtualLossCount: 0,
            virtualWinCount: 0,
            isVirtual: false,
            sessionPnl: nextSessionPnl,
            payoutPercent: p.autoMartingalePayoutPercent || 83,
          });

          autoRecoveryStorage.saveMartingaleState({
            currentMartingaleStep: nextAccLoss > 0.01 ? 1 : 0,
            cycleLossCount: 0,
            isPausedAwaitingSignal: false,
            recoveryLockedMarket: null,
            startingBalance: startingBalanceRef.current,
            accumulatedLoss: nextAccLoss,
            currentPhase: 1,
            autopilotAccumulatedLoss: nextAccLoss,
            autopilotRealLossStreak: 0,
            autopilotVirtualLossCount: 0,
            autopilotVirtualWinCount: 0,
            autopilotIsVirtual: false,
            autopilotSessionPnl: nextSessionPnl,
          });

          setBotStatusMessage(
            nextAccLoss <= 0.01
              ? `[Autopilot WON]: Trade #${contractId} on ${autoSymName} WON (+$${winProfit.toFixed(2)})! Drawdown cleared -> Returning to Base Lot $${nextPlan.baseStake.toFixed(2)} | All volatilities free & Remaining Budget: $${nextPlan.remainingBudget.toFixed(2)}.`
              : `[Autopilot WON]: Trade #${contractId} on ${autoSymName} WON (+$${winProfit.toFixed(2)})! Remaining recovery reduced to $${nextAccLoss.toFixed(2)} -> Next Smart Lot $${nextPlan.nextStake.toFixed(2)} (${nextPlan.phaseLabel}).`
          );

          if (selectedStrategyRef.current.id !== 'continuous_trade') {
            const winSymCandles = autoTradeSymbol === p.symbol ? candlesRef.current : marketCandlesRef.current[autoTradeSymbol];
            const latestCandleEpochW = winSymCandles && winSymCandles.length > 0 ? winSymCandles[winSymCandles.length - 1].epoch : wallEpochAuto;
            const effectiveSettleEpoch = Math.max(latestCandleEpochW, wallEpochAuto);
            const nextFreshEpoch = secondInCandleAuto <= 5 ? effectiveSettleEpoch : effectiveSettleEpoch + 60;
            if (secondInCandleAuto <= 5) {
              const prevClosedEpoch = effectiveSettleEpoch - 60;
              lastExecutedCandleEpochRef.current = prevClosedEpoch;
              marketLastExecutedCandleEpochRef.current[autoTradeSymbol] = prevClosedEpoch;
            } else {
              lastExecutedCandleEpochRef.current = effectiveSettleEpoch;
              marketLastExecutedCandleEpochRef.current[autoTradeSymbol] = effectiveSettleEpoch;
            }
            minNextSignalCandleEpochRef.current = nextFreshEpoch;
            marketMinNextSignalCandleEpochRef.current[autoTradeSymbol] = nextFreshEpoch;

            if (latestSmcResultRef.current) {
              const res = latestSmcResultRef.current;
              (res.structures || []).forEach((s) => tradedStructureIdsRef.current.add(s.id));
              const sym = p.symbol;
              if (res.activeSwingHigh) {
                tradedStructureIdsRef.current.add(`${sym}-swing-high-${res.activeSwingHigh.time}-${res.activeSwingHigh.price.toFixed(4)}`);
                tradedStructureIdsRef.current.add(`live-break-high-${sym}-${res.activeSwingHigh.time}-${res.activeSwingHigh.price.toFixed(4)}`);
              }
              if (res.activeSwingLow) {
                tradedStructureIdsRef.current.add(`${sym}-swing-low-${res.activeSwingLow.time}-${res.activeSwingLow.price.toFixed(4)}`);
                tradedStructureIdsRef.current.add(`live-break-low-${sym}-${res.activeSwingLow.time}-${res.activeSwingLow.price.toFixed(4)}`);
              }
            }
            Object.keys(marketSmcRef.current).forEach((mSym) => {
              const bgSmc = marketSmcRef.current[mSym];
              if (bgSmc?.structures) {
                bgSmc.structures.forEach((s) => tradedStructureIdsRef.current.add(s.id));
              }
              if (bgSmc?.activeSwingHigh) {
                tradedStructureIdsRef.current.add(`${mSym}-swing-high-${bgSmc.activeSwingHigh.time}-${bgSmc.activeSwingHigh.price.toFixed(4)}`);
                tradedStructureIdsRef.current.add(`live-break-high-${mSym}-${bgSmc.activeSwingHigh.time}-${bgSmc.activeSwingHigh.price.toFixed(4)}`);
              }
              if (bgSmc?.activeSwingLow) {
                tradedStructureIdsRef.current.add(`${mSym}-swing-low-${bgSmc.activeSwingLow.time}-${bgSmc.activeSwingLow.price.toFixed(4)}`);
                tradedStructureIdsRef.current.add(`live-break-low-${mSym}-${bgSmc.activeSwingLow.time}-${bgSmc.activeSwingLow.price.toFixed(4)}`);
              }
            });
          } else {
            minNextSignalCandleEpochRef.current = 0;
          }

          checkTakeProfitAndStopLoss(resolvedSnapshot);
          return;
        } else {
          // Real Loss under Autopilot (Follows ALL Post-Martingale phase, pause & lock rules)
          const lossStake = Number(finishedTrade.stake || 0);
          preLossPhaseStateRef.current.set(contractId, {
            currentMartingaleStep: currentMartingaleStepRef.current,
            accumulatedLoss: accumulatedLossRef.current,
            cycleLossCount: cycleLossCountRef.current,
            currentPhase: currentPhaseRef.current || 1,
            isPausedAwaitingSignal: isPausedAwaitingSignalRef.current,
            defaultModeLossCount: 0,
            inModeLossCount: 0,
            currentMode: 0,
            modeFirstStake: 0,
            modeAccumulatedLoss: 0,
            isInModeShiftVirtual: false,
            modeShiftVirtualLosses: 0,
            isInVirtualShift: false,
            virtualShiftRealLosses: 0,
            virtualShiftLossCount: 0,
            autopilotAccumulatedLoss: autopilotAccumulatedLossRef.current,
            autopilotRealLossStreak: autopilotRealLossStreakRef.current,
            autopilotVirtualLossCount: autopilotVirtualLossCountRef.current,
            autopilotVirtualWinCount: autopilotVirtualWinCountRef.current,
            autopilotIsVirtual: autopilotIsVirtualRef.current,
            autopilotSessionPnl: autopilotSessionPnlRef.current,
          });
          if (preLossPhaseStateRef.current.size > 50) {
            const oldestKey = preLossPhaseStateRef.current.keys().next().value;
            if (oldestKey !== undefined) preLossPhaseStateRef.current.delete(oldestKey);
          }

          const nextAccLoss = Number((autopilotAccumulatedLossRef.current + lossStake).toFixed(2));
          const nextStreak = autopilotRealLossStreakRef.current + 1;
          const nextSessionPnl = Number((autopilotSessionPnlRef.current - lossStake).toFixed(2));

          const lossPlan = calculateAutopilotPlan({
            riskAmount: Number(p.autopilotRiskAmount ?? 0),
            accountBalance: getSettledAccountBalanceRef(),
            accumulatedLoss: nextAccLoss,
            realLossStreak: nextStreak,
            virtualLossCount: 0,
            virtualWinCount: 0,
            isVirtual: false,
            sessionPnl: nextSessionPnl,
            payoutPercent: p.autoMartingalePayoutPercent || 83,
          });

          const shouldEngageVirtual = lossPlan.remainingBudget >= 0.35 && nextStreak >= lossPlan.streakBreakThreshold;

          setAutopilotAccumulatedLoss(nextAccLoss);
          autopilotAccumulatedLossRef.current = nextAccLoss;
          setAutopilotRealLossStreak(nextStreak);
          autopilotRealLossStreakRef.current = nextStreak;
          setAutopilotSessionPnl(nextSessionPnl);
          autopilotSessionPnlRef.current = nextSessionPnl;
          setAutopilotIsVirtual(shouldEngageVirtual);
          autopilotIsVirtualRef.current = shouldEngageVirtual;
          setAutopilotVirtualWinCount(0);
          autopilotVirtualWinCountRef.current = 0;
          setAutopilotVirtualLossCount(0);
          autopilotVirtualLossCountRef.current = 0;

          setAccumulatedLoss(nextAccLoss);
          accumulatedLossRef.current = nextAccLoss;
          setCurrentMartingaleStep(nextStreak);
          currentMartingaleStepRef.current = nextStreak;

          const isPauseActiveAuto = p.pauseTradeEnabled !== false;
          const pauseLimitAuto = Math.max(1, p.pauseLossThreshold ?? 2);
          const nextPhaseLossCount = cycleLossCountRef.current + 1;
          const currentPhaseNum = currentPhaseRef.current || 1;
          const lockedInfoAuto = { symbol: autoTradeSymbol, symbolName: autoSymName };

          const lossSymCandlesAuto = autoTradeSymbol === p.symbol ? candlesRef.current : marketCandlesRef.current[autoTradeSymbol];
          const latestCandleEpochAuto = lossSymCandlesAuto && lossSymCandlesAuto.length > 0
            ? lossSymCandlesAuto[lossSymCandlesAuto.length - 1].epoch
            : wallEpochAuto;
          const effectiveSettleEpochAuto = Math.max(latestCandleEpochAuto, wallEpochAuto);
          const nextFreshEpochAuto = secondInCandleAuto <= 5 ? effectiveSettleEpochAuto : effectiveSettleEpochAuto + 60;

          if (isPauseActiveAuto && nextPhaseLossCount >= pauseLimitAuto) {
            if (selectedStrategyRef.current.id !== 'continuous_trade') {
              const executedEpochMark = secondInCandleAuto > 5 ? effectiveSettleEpochAuto : effectiveSettleEpochAuto - 60;
              lastExecutedCandleEpochRef.current = executedEpochMark;
              marketLastExecutedCandleEpochRef.current[autoTradeSymbol] = executedEpochMark;
            }
            const nextPhase = currentPhaseNum + 1;
            setCurrentPhase(nextPhase);
            currentPhaseRef.current = nextPhase;
            setCycleLossCount(0);
            cycleLossCountRef.current = 0;
            setRecoveryLockedMarket(null);
            recoveryLockedMarketRef.current = null;
            pausedFromMarketRef.current = null;
            setIsPausedAwaitingSignal(true);
            isPausedAwaitingSignalRef.current = true;

            minNextSignalCandleEpochRef.current = nextFreshEpochAuto;
            marketMinNextSignalCandleEpochRef.current[autoTradeSymbol] = nextFreshEpochAuto;

            pendingStructureBreakRef.current = null;
            marketPendingBreaksRef.current = {};

            if (latestSmcResultRef.current?.structures) {
              latestSmcResultRef.current.structures.forEach((s) => {
                if (s.breakTime < nextFreshEpochAuto) {
                  tradedStructureIdsRef.current.add(s.id);
                }
              });
            }
            Object.keys(marketSmcRef.current).forEach((sym) => {
              const smc = marketSmcRef.current[sym];
              if (smc?.structures) {
                smc.structures.forEach((s) => {
                  if (s.breakTime < nextFreshEpochAuto) {
                    tradedStructureIdsRef.current.add(s.id);
                  }
                });
              }
            });
            const checkSymsAuto = multiMarketEnabledRef.current ? selectedMarketsRef.current : [p.symbol];
            checkSymsAuto.forEach((sym) => {
              const bgSmc = sym === p.symbol ? latestSmcResultRef.current : marketSmcRef.current[sym];
              const q =
                sym === p.symbol && ticksRef.current.length > 0
                  ? ticksRef.current[ticksRef.current.length - 1].quote
                  : marketTicksRef.current[sym]?.quote;
              if (bgSmc && q !== undefined && q !== null) {
                if (bgSmc.activeSwingHigh && q >= bgSmc.activeSwingHigh.price) {
                  tradedStructureIdsRef.current.add(`${sym}-swing-high-${bgSmc.activeSwingHigh.time}-${bgSmc.activeSwingHigh.price.toFixed(4)}`);
                  tradedStructureIdsRef.current.add(`live-break-high-${sym}-${bgSmc.activeSwingHigh.time}-${bgSmc.activeSwingHigh.price.toFixed(4)}`);
                }
                if (bgSmc.activeSwingLow && q <= bgSmc.activeSwingLow.price) {
                  tradedStructureIdsRef.current.add(`${sym}-swing-low-${bgSmc.activeSwingLow.time}-${bgSmc.activeSwingLow.price.toFixed(4)}`);
                  tradedStructureIdsRef.current.add(`live-break-low-${sym}-${bgSmc.activeSwingLow.time}-${bgSmc.activeSwingLow.price.toFixed(4)}`);
                }
              }
            });

            autoRecoveryStorage.saveMartingaleState({
              currentMartingaleStep: nextStreak,
              cycleLossCount: 0,
              isPausedAwaitingSignal: true,
              recoveryLockedMarket: null,
              startingBalance: startingBalanceRef.current,
              accumulatedLoss: nextAccLoss,
              currentPhase: nextPhase,
              autopilotAccumulatedLoss: nextAccLoss,
              autopilotRealLossStreak: nextStreak,
              autopilotVirtualLossCount: 0,
              autopilotVirtualWinCount: 0,
              autopilotIsVirtual: shouldEngageVirtual,
              autopilotSessionPnl: nextSessionPnl,
            });

            setBotStatusMessage(
              `[Post-Martingale Limit Reached (${pauseLimitAuto}/${pauseLimitAuto} Losses)]: ${
                shouldEngageVirtual
                  ? `Autopilot Streak Breaker engaged -> Paused next-candle re-entry. Awaiting a NEW signal to execute Virtual Probe (Remaining Budget: $${lossPlan.remainingBudget.toFixed(2)})`
                  : `Autopilot Smart Lot $${lossPlan.nextStake.toFixed(2)} (${lossPlan.phaseLabel}) armed -> Paused next-candle re-entry. Awaiting a NEW signal from any volatility (Remaining Budget: $${lossPlan.remainingBudget.toFixed(2)})`
              }...`
            );

            checkTakeProfitAndStopLoss(resolvedSnapshot);
            return;
          } else {
            const storedCycleCountAuto = isPauseActiveAuto ? nextPhaseLossCount : 0;
            const targetLockedAuto = isPauseActiveAuto ? lockedInfoAuto : null;
            setCycleLossCount(storedCycleCountAuto);
            cycleLossCountRef.current = storedCycleCountAuto;
            setRecoveryLockedMarket(targetLockedAuto);
            recoveryLockedMarketRef.current = targetLockedAuto;
            setIsPausedAwaitingSignal(false);
            isPausedAwaitingSignalRef.current = false;
            pausedFromMarketRef.current = null;
            lastTradeDirectionRef.current = (finishedTrade.contractType === 'PUT' ? 'PUT' : 'CALL') as 'CALL' | 'PUT';

            autoRecoveryStorage.saveMartingaleState({
              currentMartingaleStep: nextStreak,
              cycleLossCount: storedCycleCountAuto,
              isPausedAwaitingSignal: false,
              recoveryLockedMarket: targetLockedAuto,
              startingBalance: startingBalanceRef.current,
              accumulatedLoss: nextAccLoss,
              currentPhase: currentPhaseNum,
              autopilotAccumulatedLoss: nextAccLoss,
              autopilotRealLossStreak: nextStreak,
              autopilotVirtualLossCount: 0,
              autopilotVirtualWinCount: 0,
              autopilotIsVirtual: shouldEngageVirtual,
              autopilotSessionPnl: nextSessionPnl,
            });

            const attemptPrefix = isPauseActiveAuto ? `[Attempt ${nextPhaseLossCount}/${pauseLimitAuto} Lost] ` : '';
            setBotStatusMessage(
              shouldEngageVirtual
                ? `${attemptPrefix}[Autopilot Streak Breaker]: Real loss #${nextStreak} (-$${lossStake.toFixed(2)}) on ${autoSymName}. Protecting remaining $${lossPlan.remainingBudget.toFixed(2)} budget -> Engaging Virtual Probe until ${lossPlan.requiredVirtualWins} Virtual Win!`
                : `${attemptPrefix}[Autopilot Recovery]: Loss #${nextStreak} (-$${lossStake.toFixed(2)}) on ${autoSymName}. Next Smart Lot: $${lossPlan.nextStake.toFixed(2)} (${lossPlan.phaseLabel}) | Remaining Budget: $${lossPlan.remainingBudget.toFixed(2)}.`
            );

            const stoppedAuto = checkTakeProfitAndStopLoss(resolvedSnapshot);
            if (!stoppedAuto && isAutoTradingRef.current && selectedStrategyRef.current.id === 'smc_structure_confluence' && !isPausedAwaitingSignalRef.current && secondInCandleAuto >= 58) {
              pending59sReentryMarketsRef.current.add(autoTradeSymbol);
              setTimeout(() => {
                pending59sReentryMarketsRef.current.delete(autoTradeSymbol);
                if (!isAutoTradingRef.current || selectedStrategyRef.current.id !== 'smc_structure_confluence' || isPausedAwaitingSignalRef.current) return;
                if (checkTakeProfitAndStopLoss(tradeRecordsRef.current)) return;
                if (activeTradeRef.current || activeTradesRef.current.size > 0 || isExecutingTradeRef.current || isTradePendingRef.current) return;
                marketPendingBreaksRef.current[autoTradeSymbol] = null;
                if (autoTradeSymbol === paramsRef.current.symbol) pendingStructureBreakRef.current = null;
                const curSec = Math.floor(Date.now() / 1000);
                const wEpoch = curSec - (curSec % 60);
                lastExecutedCandleEpochRef.current = wEpoch;
                marketLastExecutedCandleEpochRef.current[autoTradeSymbol] = wEpoch;
                const smcNow = autoTradeSymbol === paramsRef.current.symbol ? latestSmcResultRef.current : marketSmcRef.current[autoTradeSymbol];
                const trendDir = smcNow?.currentTrend === 'BEARISH' ? 'PUT' : (smcNow?.currentTrend === 'BULLISH' ? 'CALL' : null);
                const chosenType: 'CALL' | 'PUT' = trendDir || (finishedTrade.contractType === 'PUT' ? 'PUT' : 'CALL') || lastTradeDirectionRef.current || 'CALL';
                const nextStakeNow = calculateCurrentStake();
                executeTradeRef.current(chosenType, nextStakeNow, undefined, autoTradeSymbol, autoSymName);
              }, 0);
            }
            return;
          }
        }
      }

      // 1. Virtual Hook, Virtual Switch & Virtual Shift Simulation Settlement
      // (Take flat simulated trades to absorb drawdowns until 1 virtual win occurs, then resume real Martingale)
      const isSwitchActiveAtTrade = Boolean(p.virtualSwitchEnabled) && isInVirtualSwitchRef.current;
      const isHookActiveAtTrade = Boolean(p.virtualHookEnabled) && isInVirtualHookRef.current;
      const isShiftActiveAtTrade = Boolean(p.virtualShiftEnabled) && isInVirtualShiftRef.current && isTradeRecordVirtual(finishedTrade);

      if (isSwitchActiveAtTrade || isHookActiveAtTrade || isShiftActiveAtTrade) {
        if (isWon) {
          // Virtual Hook / Switch / Shift WON!
          if (isSwitchActiveAtTrade) {
            const simProfit = finalizedProfit > 0
              ? finalizedProfit
              : Number((finishedTrade.payout - finishedTrade.stake).toFixed(2));
            const curBox = currentVirtualSwitchStageRef.current;
            const targetTp = Math.max(0.1, p.virtualSwitchTakeProfit ?? 0.5);
            const currentStageProfit = virtualSwitchStageProfitRef.current;

            isInVirtualSwitchRef.current = false;
            isInVirtualHookRef.current = false;
            isInVirtualShiftRef.current = false;
            const nextRealStake = calculateCurrentStake();
            const curStep = currentMartingaleStepRef.current;
            setBotStatusMessage(
              `[Virtual Switch WON]: Virtual trade #${contractId} WON! (+$${simProfit.toFixed(2)} [Simulated]). Returning to REAL account! Next trade will execute on REAL account (${curStep > 0 ? `Recovery Step ${curStep}` : 'Base Stake'} → $${nextRealStake.toFixed(2)}). Box ${curBox} Real Profit: +$${currentStageProfit.toFixed(2)} / +$${targetTp.toFixed(2)}.`
            );
          }

          if (isHookActiveAtTrade) {
            isInVirtualHookRef.current = false;
            isInVirtualSwitchRef.current = false;
            isInVirtualShiftRef.current = false;
            const nextRealStake = calculateCurrentStake();
            const curStep = currentMartingaleStepRef.current;
            setBotStatusMessage(
              `[Virtual Hook WON!]: Virtual trade #${contractId} WON! (+$${finalizedProfit.toFixed(2)} [Simulated]). Switching back to REAL ACCOUNT! Next trade will execute on REAL account with Martingale recovery (${curStep > 0 ? `Step ${curStep}` : 'Base Stake'} → $${nextRealStake.toFixed(2)}).`
            );
          }

          if (isShiftActiveAtTrade && !isSwitchActiveAtTrade && !isHookActiveAtTrade) {
            isInVirtualShiftRef.current = false;
            const nextRealStake = calculateCurrentStake();
            const curStep = currentMartingaleStepRef.current;
            const curMode = currentModeRef.current;
            const armedDesc = p.inInterModeEnabled && curMode >= 1
              ? `Mode ${curMode}`
              : (curStep > 0 ? `Step ${curStep}` : 'Base Stake');
            setBotStatusMessage(
              `[Virtual Shift WON!]: Virtual trade #${contractId} WON! (+$${finalizedProfit.toFixed(2)} [Simulated]). Resuming REAL ACCOUNT! Next trade will execute on REAL account (${armedDesc} → $${nextRealStake.toFixed(2)}).`
            );
          }

          setIsInVirtualHook(false);
          isInVirtualHookRef.current = false;
          setVirtualHookLossCount(0);
          virtualHookLossCountRef.current = 0;
          setIsInVirtualShift(false);
          isInVirtualShiftRef.current = false;
          setVirtualShiftRealLosses(0);
          virtualShiftRealLossesRef.current = 0;
          setVirtualShiftLossCount(0);
          virtualShiftLossCountRef.current = 0;
          setIsInVirtualSwitch(false);
          isInVirtualSwitchRef.current = false;
          setVirtualSwitchLossCount(0);
          virtualSwitchLossCountRef.current = 0;
          setRealConsecutiveLosses(0);
          realConsecutiveLossesRef.current = 0;
          setRecoveryLockedMarket(null);
          recoveryLockedMarketRef.current = null;
          setCycleLossCount(0);
          cycleLossCountRef.current = 0;
          setIsPausedAwaitingSignal(false);
          isPausedAwaitingSignalRef.current = false;
          pausedFromMarketRef.current = null;

          autoRecoveryStorage.saveMartingaleState({
            currentMartingaleStep: currentMartingaleStepRef.current,
            accumulatedLoss: accumulatedLossRef.current,
            startingBalance: startingBalanceRef.current,
            currentPhase: currentPhaseRef.current,
            currentMode: currentModeRef.current,
            defaultModeLossCount: defaultModeLossCountRef.current,
            inModeLossCount: inModeLossCountRef.current,
            modeFirstStake: modeFirstStakeRef.current,
            modeAccumulatedLoss: modeAccumulatedLossRef.current,
            isInVirtualHook: false,
            virtualHookLossCount: 0,
            isInVirtualShift: false,
            virtualShiftRealLosses: 0,
            virtualShiftLossCount: 0,
            isInVirtualSwitch: false,
            virtualSwitchLossCount: 0,
            realConsecutiveLosses: 0,
            cycleLossCount: 0,
            isPausedAwaitingSignal: false,
            currentVirtualSwitchStage: currentVirtualSwitchStageRef.current,
            virtualSwitchStageProfit: virtualSwitchStageProfitRef.current,
            recoveryLockedMarket: null,
            isInVirtualCount: isInVirtualCountRef.current,
            virtualCountLosses: virtualCountLossesRef.current,
          });

          pendingStructureBreakRef.current = null;
          marketPendingBreaksRef.current = {};
          const nowSec = Math.floor(Date.now() / 1000);
          const secondInCandle = nowSec % 60;
          const settleCandleEpoch = nowSec - secondInCandle;
          if (selectedStrategyRef.current.id !== 'continuous_trade') {
            lastExecutedCandleEpochRef.current = settleCandleEpoch;
            minNextSignalCandleEpochRef.current = settleCandleEpoch + 60;
          } else {
            minNextSignalCandleEpochRef.current = 0;
          }
          return;
        } else {
          // Virtual Hook / Switch / Shift trade LOST
          const isPauseActiveV = p.pauseTradeEnabled !== false;
          const pauseLimitV = Math.max(1, p.pauseLossThreshold ?? 2);
          const nextPhaseLossV = cycleLossCountRef.current + 1;
          const shouldPauseV = isPauseActiveV && nextPhaseLossV >= pauseLimitV;

          const tradeSymbolV = finishedTrade.symbol || p.symbol;
          const nowSec = Math.floor(Date.now() / 1000);
          const secondInCandle = nowSec % 60;
          const wallCandleEpoch = nowSec - secondInCandle;
          const lossSymCandlesV = tradeSymbolV === p.symbol ? candlesRef.current : marketCandlesRef.current[tradeSymbolV];
          const latestCandleEpochV = lossSymCandlesV && lossSymCandlesV.length > 0
            ? lossSymCandlesV[lossSymCandlesV.length - 1].epoch
            : wallCandleEpoch;
          const effectiveSettleEpoch = Math.max(latestCandleEpochV, wallCandleEpoch);
          const nextFreshEpoch = secondInCandle <= 5 ? effectiveSettleEpoch : effectiveSettleEpoch + 60;

          if (shouldPauseV) {
            const nextPhaseV = (currentPhaseRef.current || 1) + 1;
            setCurrentPhase(nextPhaseV);
            currentPhaseRef.current = nextPhaseV;
            setCycleLossCount(0);
            cycleLossCountRef.current = 0;
            setIsPausedAwaitingSignal(true);
            isPausedAwaitingSignalRef.current = true;
            setRecoveryLockedMarket(null);
            recoveryLockedMarketRef.current = null;
          } else if (isPauseActiveV) {
            setCycleLossCount(nextPhaseLossV);
            cycleLossCountRef.current = nextPhaseLossV;
            setIsPausedAwaitingSignal(false);
            isPausedAwaitingSignalRef.current = false;
          } else {
            setCycleLossCount(0);
            cycleLossCountRef.current = 0;
            setIsPausedAwaitingSignal(false);
            isPausedAwaitingSignalRef.current = false;
          }

          if (isInVirtualSwitchRef.current) {
            const nextVCount = virtualSwitchLossCountRef.current + 1;
            setVirtualSwitchLossCount(nextVCount);
            virtualSwitchLossCountRef.current = nextVCount;
            setIsInVirtualSwitch(true);
            isInVirtualSwitchRef.current = true;
            const curBox = currentVirtualSwitchStageRef.current;
            setBotStatusMessage(
              shouldPauseV
                ? `[Virtual Switch Loss #${nextVCount} | Post-Martingale Paused (${pauseLimitV}/${pauseLimitV})]: Virtual trade #${contractId} LOST (-$0.00 Real Impact). Post-Martingale paused — awaiting NEW signal for Virtual Switch (Box ${curBox})...`
                : `[Virtual Switch Loss #${nextVCount}]: Virtual trade #${contractId} LOST (-$0.00 Real Impact). Real capital safe! Continuing in Virtual Switch (Box ${curBox}) - scanning markets to continue trading in virtual until 1 Virtual Win occurs...`
            );
          }

          if (isInVirtualHookRef.current) {
            const nextVCount = virtualHookLossCountRef.current + 1;
            setVirtualHookLossCount(nextVCount);
            virtualHookLossCountRef.current = nextVCount;
            setIsInVirtualHook(true);
            isInVirtualHookRef.current = true;

            setBotStatusMessage(
              shouldPauseV
                ? `[Virtual Hook Loss #${nextVCount} | Post-Martingale Paused (${pauseLimitV}/${pauseLimitV})]: Virtual trade #${contractId} LOST (-$0.00 Real Impact). Post-Martingale paused — awaiting NEW signal for Virtual Hook...`
                : `[Virtual Hook Loss #${nextVCount}]: Virtual trade #${contractId} LOST (-$0.00 Real Impact). Real capital safe! Continuing in Virtual Hook - scanning markets to continue trading in virtual until 1 Virtual Win occurs...`
            );
          }

          if (isShiftActiveAtTrade) {
            const nextVCount = virtualShiftLossCountRef.current + 1;
            setVirtualShiftLossCount(nextVCount);
            virtualShiftLossCountRef.current = nextVCount;
            setIsInVirtualShift(true);
            isInVirtualShiftRef.current = true;

            if (!isInVirtualSwitchRef.current && !isInVirtualHookRef.current) {
              setBotStatusMessage(
                shouldPauseV
                  ? `[Virtual Shift Loss #${nextVCount} | Post-Martingale Paused (${pauseLimitV}/${pauseLimitV})]: Virtual trade #${contractId} LOST (-$0.00 Real Impact). Real Martingale remains armed — awaiting NEW signal in Virtual Shift...`
                  : `[Virtual Shift Loss #${nextVCount}]: Virtual trade #${contractId} LOST (-$0.00 Real Impact). Continuing in Virtual Shift at base stake ($${(p.stake ?? 0.35).toFixed(2)}) until 1 Virtual Win occurs...`
              );
            }
          }

          autoRecoveryStorage.saveMartingaleState({
            cycleLossCount: cycleLossCountRef.current,
            isPausedAwaitingSignal: isPausedAwaitingSignalRef.current,
            currentPhase: currentPhaseRef.current,
            recoveryLockedMarket: recoveryLockedMarketRef.current,
            isInVirtualHook: isInVirtualHookRef.current,
            virtualHookLossCount: virtualHookLossCountRef.current,
            isInVirtualShift: isInVirtualShiftRef.current,
            virtualShiftRealLosses: virtualShiftRealLossesRef.current,
            virtualShiftLossCount: virtualShiftLossCountRef.current,
            isInVirtualSwitch: isInVirtualSwitchRef.current,
            virtualSwitchLossCount: virtualSwitchLossCountRef.current,
            currentVirtualSwitchStage: currentVirtualSwitchStageRef.current,
            virtualSwitchStageProfit: virtualSwitchStageProfitRef.current,
            isInVirtualCount: isInVirtualCountRef.current,
            virtualCountLosses: virtualCountLossesRef.current,
          });

          pendingStructureBreakRef.current = null;
          marketPendingBreaksRef.current = {};
          if (selectedStrategyRef.current.id !== 'continuous_trade') {
            lastExecutedCandleEpochRef.current = secondInCandle > 5 ? effectiveSettleEpoch : effectiveSettleEpoch - 60;
            marketLastExecutedCandleEpochRef.current[tradeSymbolV] = secondInCandle > 5 ? effectiveSettleEpoch : effectiveSettleEpoch - 60;
            if (shouldPauseV) {
              minNextSignalCandleEpochRef.current = nextFreshEpoch;
              marketMinNextSignalCandleEpochRef.current[tradeSymbolV] = nextFreshEpoch;
              if (latestSmcResultRef.current?.structures) {
                latestSmcResultRef.current.structures.forEach((s) => {
                  if (s.breakTime < nextFreshEpoch) tradedStructureIdsRef.current.add(s.id);
                });
              }
              Object.keys(marketSmcRef.current).forEach((sym) => {
                const smc = marketSmcRef.current[sym];
                if (smc?.structures) {
                  smc.structures.forEach((s) => {
                    if (s.breakTime < nextFreshEpoch) tradedStructureIdsRef.current.add(s.id);
                  });
                }
              });
            } else {
              minNextSignalCandleEpochRef.current = 0;
              marketMinNextSignalCandleEpochRef.current[tradeSymbolV] = 0;
              if (secondInCandle >= 58 && isShiftActiveAtTrade && !isSwitchActiveAtTrade && !isHookActiveAtTrade && isAutoTradingRef.current && !isPausedAwaitingSignalRef.current) {
                // Immediately execute next Virtual Shift trade at 59s if Post-Martingale did NOT pause!
                const tradeDirV = (finishedTrade.contractType === 'PUT' ? 'PUT' : 'CALL') as 'CALL' | 'PUT';
                pending59sReentryMarketsRef.current.add(tradeSymbolV);
                setTimeout(() => {
                  pending59sReentryMarketsRef.current.delete(tradeSymbolV);
                  if (!isAutoTradingRef.current || selectedStrategyRef.current.id !== 'smc_structure_confluence' || isPausedAwaitingSignalRef.current) return;
                  if (checkTakeProfitAndStopLoss(tradeRecordsRef.current)) return;
                  if (activeTradeRef.current || activeTradesRef.current.size > 0 || isExecutingTradeRef.current || isTradePendingRef.current) return;
                  marketPendingBreaksRef.current[tradeSymbolV] = null;
                  if (tradeSymbolV === paramsRef.current.symbol) pendingStructureBreakRef.current = null;
                  const curSec = Math.floor(Date.now() / 1000);
                  const wallEpoch = curSec - (curSec % 60);
                  lastExecutedCandleEpochRef.current = wallEpoch;
                  marketLastExecutedCandleEpochRef.current[tradeSymbolV] = wallEpoch;
                  const smcNow = tradeSymbolV === paramsRef.current.symbol ? latestSmcResultRef.current : marketSmcRef.current[tradeSymbolV];
                  const trendDir = smcNow?.currentTrend === 'BEARISH' ? 'PUT' : (smcNow?.currentTrend === 'BULLISH' ? 'CALL' : null);
                  const chosenType: 'CALL' | 'PUT' = trendDir || tradeDirV || lastTradeDirectionRef.current || 'CALL';
                  const nextStakeNow = calculateCurrentStake();
                  const mDefV = VOLATILITY_MARKETS.find((m) => m.symbol === tradeSymbolV);
                  const targetDef = mDefV || { name: finishedTrade.symbolName || tradeSymbolV, shortName: tradeSymbolV };
                  setBotStatusMessage(
                    `[${targetDef.shortName} Virtual Shift 59s Re-Entry]: Virtual loss settled → Opening next virtual trade immediately (${chosenType} @ $${nextStakeNow.toFixed(2)})...`
                  );
                  executeTradeRef.current(chosenType, nextStakeNow, undefined, tradeSymbolV, targetDef.name);
                }, 0);
              }
            }
          } else {
            minNextSignalCandleEpochRef.current = shouldPauseV ? nextFreshEpoch : 0;
            marketMinNextSignalCandleEpochRef.current[tradeSymbolV] = shouldPauseV ? nextFreshEpoch : 0;
          }
          return;
        }
      }

      // 2. Standard Martingale & Post-Martingale Settlement (Runs for both Virtual Count and Real Trades)
      if (isWon) {
        // Snapshot pre-win Post-Martingale / Virtual Count / In-Inter-Mode / Virtual Shift state in case Deriv later corrects this win to LOSS (CASE 1)
        preWinPhaseStateRef.current.set(contractId, {
          cycleLossCount: cycleLossCountRef.current,
          currentPhase: currentPhaseRef.current || 1,
          isPausedAwaitingSignal: isPausedAwaitingSignalRef.current,
          isInVirtualCount: isInVirtualCountRef.current,
          virtualCountLosses: virtualCountLossesRef.current,
          defaultModeLossCount: defaultModeLossCountRef.current,
          inModeLossCount: inModeLossCountRef.current,
          currentMode: currentModeRef.current,
          modeFirstStake: modeFirstStakeRef.current,
          modeAccumulatedLoss: modeAccumulatedLossRef.current,
          isInModeShiftVirtual: isInModeShiftVirtualRef.current,
          modeShiftVirtualLosses: modeShiftVirtualLossesRef.current,
          isInVirtualShift: isInVirtualShiftRef.current,
          virtualShiftRealLosses: virtualShiftRealLossesRef.current,
          virtualShiftLossCount: virtualShiftLossCountRef.current,
        });
        if (preWinPhaseStateRef.current.size > 50) {
          const oldestKey = preWinPhaseStateRef.current.keys().next().value;
          if (oldestKey !== undefined) preWinPhaseStateRef.current.delete(oldestKey);
        }

        if (!isVirtual) {
          // Reset real consecutive losses on real win
          setRealConsecutiveLosses(0);
          realConsecutiveLossesRef.current = 0;
          setIsInVirtualHook(false);
          isInVirtualHookRef.current = false;
          setVirtualHookLossCount(0);
          virtualHookLossCountRef.current = 0;
          setIsInVirtualShift(false);
          isInVirtualShiftRef.current = false;
          setVirtualShiftRealLosses(0);
          virtualShiftRealLossesRef.current = 0;
          setVirtualShiftLossCount(0);
          virtualShiftLossCountRef.current = 0;
          setIsInVirtualSwitch(false);
          isInVirtualSwitchRef.current = false;
          setVirtualSwitchLossCount(0);
          virtualSwitchLossCountRef.current = 0;

          // If Virtual Count is enabled, a real win resets consecutive virtual losses to 0 and returns to Virtual Count!
          if (p.virtualCountEnabled) {
            setIsInVirtualCount(true);
            isInVirtualCountRef.current = true;
            setVirtualCountLosses(0);
            virtualCountLossesRef.current = 0;
          }

        // Virtual Switch Stage Profit Accumulation & Escalation Check:
        if (p.virtualSwitchEnabled) {
          const winProfit = finalizedProfit > 0
            ? finalizedProfit
            : Number((finishedTrade.payout - finishedTrade.stake).toFixed(2));
          const currentStageProfit = virtualSwitchStageProfitRef.current;
          const nextStageProfit = Number((currentStageProfit + Math.max(0, winProfit)).toFixed(2));
          const targetTp = Math.max(0.1, p.virtualSwitchTakeProfit ?? 0.5);

          const activeBoxes = Array.isArray(p.virtualSwitchBoxes) && p.virtualSwitchBoxes.length > 0
            ? [...p.virtualSwitchBoxes].sort((a, b) => a - b)
            : [1, 2, 3];

          let curBox = currentVirtualSwitchStageRef.current;
          if (!activeBoxes.includes(curBox)) {
            curBox = activeBoxes[0];
            setCurrentVirtualSwitchStage(curBox);
            currentVirtualSwitchStageRef.current = curBox;
          }

          if (nextStageProfit >= targetTp) {
            // Reached stage Take Profit! Escalate to next box or loop cycle
            const curIdx = activeBoxes.indexOf(curBox);
            let nextBox: number;
            let escalationMsg = '';
            if (curIdx === -1 || curIdx >= activeBoxes.length - 1) {
              // Reached final active box! Reset cycle to first active box!
              nextBox = activeBoxes[0];
              escalationMsg = `Virtual Switch Take Profit Hit! Target profit of +$${nextStageProfit.toFixed(2)} reached in Box ${curBox} (Target: +$${targetTp.toFixed(2)})! Cycle reset back to Box ${nextBox} (${nextBox} consecutive loss threshold before switching to virtual).`;
            } else {
              // Escalate to next checked box!
              nextBox = activeBoxes[curIdx + 1];
              escalationMsg = `Virtual Switch Take Profit Hit! Target profit of +$${nextStageProfit.toFixed(2)} reached in Box ${curBox} (Target: +$${targetTp.toFixed(2)})! Escalating to Box ${nextBox} (${nextBox} consecutive loss threshold before switching to virtual).`;
            }
            setCurrentVirtualSwitchStage(nextBox);
            currentVirtualSwitchStageRef.current = nextBox;
            setVirtualSwitchStageProfit(0);
            virtualSwitchStageProfitRef.current = 0;
            setRealConsecutiveLosses(0);
            realConsecutiveLossesRef.current = 0;

            setVirtualSwitchEscalationNotice(escalationMsg);
            setBotStatusMessage(`[VIRTUAL SWITCH ESCALATED]: ${escalationMsg}`);
            playEscalationChime();
            setTimeout(() => {
              setVirtualSwitchEscalationNotice((prev) => (prev === escalationMsg ? null : prev));
            }, 10000);
          } else {
            setVirtualSwitchStageProfit(nextStageProfit);
            virtualSwitchStageProfitRef.current = nextStageProfit;
            setBotStatusMessage(
              `[Real Trade WON]: Trade #${contractId} WON (+${winProfit.toFixed(2)})! Virtual Switch (Box ${curBox}): +$${nextStageProfit.toFixed(2)} / +$${targetTp.toFixed(2)} Take Profit.`
            );
          }
        }

        const currentSeqLossGlobal = Math.max(modeAccumulatedLossRef.current, accumulatedLossRef.current);
        const winProfitForInter = finalizedProfit > 0
          ? finalizedProfit
          : Number(Math.max(0, potentialPayout - finishedTrade.stake).toFixed(2));
        const remainingSeqLossGlobal = p.inInterModeEnabled
          ? Math.max(0, Number((currentSeqLossGlobal - winProfitForInter).toFixed(2)))
          : 0;
        const isActiveInInterPartialRecovery =
          Boolean(p.inInterModeEnabled) &&
          remainingSeqLossGlobal > 0.01;

        // Clear corrected loss items and pause state on win; keep remaining sequential loss if partial recovery
        correctedWinCreditRef.current = 0;
        setCurrentMartingaleStep(0);
        currentMartingaleStepRef.current = 0;
        if (!isActiveInInterPartialRecovery) {
          setAccumulatedLoss(0);
          accumulatedLossRef.current = 0;
        }
        setCycleLossCount(0);
        cycleLossCountRef.current = 0;
        setCurrentPhase(1);
        currentPhaseRef.current = 1;
        setIsPausedAwaitingSignal(false);
        isPausedAwaitingSignalRef.current = false;
        setRecoveryLockedMarket(null);
        recoveryLockedMarketRef.current = null;
        pausedFromMarketRef.current = null;

        // Clear all pending corrected loss items from memory and storage on win
        autoRecoveryStorage.clearCorrectedLossItems();
        correctedLossItemsRef.current = [];
        setCorrectedLossItems([]);

        // Check if Individual Multi-Market mode is active (yields to In-Mode & Steps when enabled)
        if (individualMultiMarketEnabledRef.current && !p.inInterModeEnabled) {
          const sym = finishedTrade.symbol || p.symbol;
          const mDef = VOLATILITY_MARKETS.find((m) => m.symbol === sym);

          const resetMState: MarketMartingaleState = {
            symbol: sym,
            currentMartingaleStep: 0,
            accumulatedLoss: 0,
            cycleLossCount: 0,
            isPausedAwaitingSignal: false,
            currentPhase: 1,
            lastTradeDirection: (finishedTrade.contractType === 'PUT' ? 'PUT' : 'CALL') as 'CALL' | 'PUT',
            lastLossStake: undefined,
            updatedAt: Date.now(),
          };

          setMarketMartingaleStates((prev) => {
            const updated = { ...prev, [sym]: resetMState };
            marketMartingaleStatesRef.current = updated;
            autoRecoveryStorage.saveMarketMartingaleStates(updated);
            return updated;
          });

          const threshold = Math.max(1, p.virtualCountThreshold ?? 3);
          const vCountWinInfo = p.virtualCountEnabled
            ? (isTradeRecordVirtual(finishedTrade)
                ? ` [Virtual Win (0/${threshold} losses). Stays on Virtual]`
                : ` [Real Account Won! Switched back to Virtual Count (0/${threshold} losses)]`)
            : '';
          setBotStatusMessage(
            `[${mDef?.shortName || sym} WON]: Trade #${contractId} WON! (+$${finalizedProfit.toFixed(2)}). Independent Martingale for ${mDef?.shortName || sym} reset to base ($${p.stake.toFixed(2)}).${vCountWinInfo} Waiting for next signal...`
          );

          autoRecoveryStorage.saveMartingaleState({
            currentMartingaleStep: 0,
            cycleLossCount: 0,
            isPausedAwaitingSignal: false,
            recoveryLockedMarket: null,
            startingBalance: startingBalanceRef.current,
            accumulatedLoss: 0,
            currentPhase: 1,
            currentMode: 0,
            inModeLossCount: 0,
            modeFirstStake: 0,
            modeAccumulatedLoss: 0,
            isInVirtualCount: p.virtualCountEnabled ? true : isInVirtualCountRef.current,
            virtualCountLosses: 0,
            realConsecutiveLosses: 0,
          });
        } else if (p.inInterModeEnabled) {
          const mode = currentModeRef.current;
          const winProfit = winProfitForInter;
          const currentSeqLoss = currentSeqLossGlobal;
          const remainingLoss = remainingSeqLossGlobal;

          if (remainingLoss <= 0.01) {
            // Full recovery complete! Reset to Default Mode and base stake
            setCurrentMode(0);
            currentModeRef.current = 0;
            setDefaultModeLossCount(0);
            defaultModeLossCountRef.current = 0;
            setInModeLossCount(0);
            inModeLossCountRef.current = 0;
            setModeFirstStake(0);
            modeFirstStakeRef.current = 0;
            setModeAccumulatedLoss(0);
            modeAccumulatedLossRef.current = 0;
            setAccumulatedLoss(0);
            accumulatedLossRef.current = 0;
            setIsInModeShiftVirtual(false);
            isInModeShiftVirtualRef.current = false;
            setModeShiftVirtualLosses(0);
            modeShiftVirtualLossesRef.current = 0;

            autoRecoveryStorage.saveMartingaleState({
              currentMartingaleStep: 0,
              cycleLossCount: 0,
              isPausedAwaitingSignal: false,
              recoveryLockedMarket: null,
              startingBalance: startingBalanceRef.current,
              accumulatedLoss: 0,
              currentPhase: 1,
              currentMode: 0,
              defaultModeLossCount: 0,
              inModeLossCount: 0,
              modeFirstStake: 0,
              modeAccumulatedLoss: 0,
              isInVirtualCount: p.virtualCountEnabled ? true : isInVirtualCountRef.current,
              virtualCountLosses: 0,
              realConsecutiveLosses: 0,
              isInModeShiftVirtual: false,
              modeShiftVirtualLosses: 0,
            });

            setBotStatusMessage(
              mode >= 1
                ? `Trade #${contractId} WON! (+$${winProfit.toFixed(2)}). Mode ${mode} sequence loss FULLY RECOVERED! Switched back to Default Mode and base stake ($${p.stake.toFixed(2)}).`
                : `Trade #${contractId} WON! (+$${winProfit.toFixed(2)}). Sequential loss FULLY RECOVERED! Stake reset to base ($${p.stake.toFixed(2)}).`
            );
          } else if (mode >= 1) {
            // Partial recovery inside Mode 1..10: reset in-mode consecutive losses and Post-Martingale phase attempts, keep Mode M & 1st stake until all loss is recovered!
            // Never return to Mode-Shift Virtual on a win within the same mode.
            const modes = normalizeModesConfig(p.modesConfig);
            const fallbackFirstStake = calculateStepFirstStake(
              remainingLoss,
              modes[mode - 1]?.steps || 5,
              p.autoMartingalePayoutPercent || 83
            );
            const mode1stStake = modeFirstStakeRef.current > 0
              ? modeFirstStakeRef.current
              : fallbackFirstStake;

            setModeFirstStake(mode1stStake);
            modeFirstStakeRef.current = mode1stStake;
            setModeAccumulatedLoss(remainingLoss);
            modeAccumulatedLossRef.current = remainingLoss;
            setAccumulatedLoss(remainingLoss);
            accumulatedLossRef.current = remainingLoss;
            setDefaultModeLossCount(0);
            defaultModeLossCountRef.current = 0;
            setInModeLossCount(0);
            inModeLossCountRef.current = 0;
            setIsInModeShiftVirtual(false);
            isInModeShiftVirtualRef.current = false;
            setModeShiftVirtualLosses(0);
            modeShiftVirtualLossesRef.current = 0;

            autoRecoveryStorage.saveMartingaleState({
              currentMartingaleStep: 0,
              cycleLossCount: 0,
              isPausedAwaitingSignal: false,
              recoveryLockedMarket: null,
              startingBalance: startingBalanceRef.current,
              accumulatedLoss: remainingLoss,
              currentPhase: 1,
              currentMode: mode,
              defaultModeLossCount: 0,
              inModeLossCount: 0,
              modeFirstStake: mode1stStake,
              modeAccumulatedLoss: remainingLoss,
              isInVirtualCount: p.virtualCountEnabled ? true : isInVirtualCountRef.current,
              virtualCountLosses: 0,
              realConsecutiveLosses: 0,
              isInModeShiftVirtual: false,
              modeShiftVirtualLosses: 0,
            });

            const nextModeStakeAfterWin = calculateCurrentStake();
            setBotStatusMessage(
              nextModeStakeAfterWin < mode1stStake
                ? `Trade #${contractId} WON! (+$${winProfit.toFixed(2)}). Reduced Mode ${mode} sequential loss to $${remainingLoss.toFixed(2)} remaining — auto-reducing next stake to $${nextModeStakeAfterWin.toFixed(2)} to finish recovery.`
                : `Trade #${contractId} WON! (+$${winProfit.toFixed(2)}). Reduced Mode ${mode} sequential loss to $${remainingLoss.toFixed(2)} remaining — repeating 1st stake ($${mode1stStake.toFixed(2)}) until recovered.`
            );
          } else {
            // Partial recovery inside Default Mode (Mode 0): deduct achieved profit from remaining sequential loss!
            setCurrentMode(0);
            currentModeRef.current = 0;
            setDefaultModeLossCount(0);
            defaultModeLossCountRef.current = 0;
            setInModeLossCount(0);
            inModeLossCountRef.current = 0;
            setModeFirstStake(0);
            modeFirstStakeRef.current = 0;
            setModeAccumulatedLoss(remainingLoss);
            modeAccumulatedLossRef.current = remainingLoss;
            setAccumulatedLoss(remainingLoss);
            accumulatedLossRef.current = remainingLoss;
            setIsInModeShiftVirtual(false);
            isInModeShiftVirtualRef.current = false;
            setModeShiftVirtualLosses(0);
            modeShiftVirtualLossesRef.current = 0;

            autoRecoveryStorage.saveMartingaleState({
              currentMartingaleStep: 0,
              cycleLossCount: 0,
              isPausedAwaitingSignal: false,
              recoveryLockedMarket: null,
              startingBalance: startingBalanceRef.current,
              accumulatedLoss: remainingLoss,
              currentPhase: 1,
              currentMode: 0,
              defaultModeLossCount: 0,
              inModeLossCount: 0,
              modeFirstStake: 0,
              modeAccumulatedLoss: remainingLoss,
              isInVirtualCount: p.virtualCountEnabled ? true : isInVirtualCountRef.current,
              virtualCountLosses: 0,
              realConsecutiveLosses: 0,
              isInModeShiftVirtual: false,
              modeShiftVirtualLosses: 0,
            });

            const nextRecoveryStake = calculateCurrentStake();
            setBotStatusMessage(
              `Trade #${contractId} WON! (+$${winProfit.toFixed(2)}). Reduced Default Mode sequential loss from $${currentSeqLoss.toFixed(2)} to $${remainingLoss.toFixed(2)} remaining (Next stake: $${nextRecoveryStake.toFixed(2)}).`
            );
          }
        } else {
          // Standard / Auto-Martingale win reset
          autoRecoveryStorage.saveMartingaleState({
            currentMartingaleStep: 0,
            cycleLossCount: 0,
            isPausedAwaitingSignal: false,
            recoveryLockedMarket: null,
            startingBalance: startingBalanceRef.current,
            accumulatedLoss: 0,
            currentPhase: 1,
            currentMode: 0,
            defaultModeLossCount: 0,
            inModeLossCount: 0,
            modeFirstStake: 0,
            modeAccumulatedLoss: 0,
            isInVirtualCount: p.virtualCountEnabled ? true : isInVirtualCountRef.current,
            virtualCountLosses: 0,
            realConsecutiveLosses: 0,
            isInModeShiftVirtual: false,
            modeShiftVirtualLosses: 0,
          });

          const recoveryCycleInfo = p.autoMartingaleEnabled ? 'Auto Martingale 83% recovery cycle' : 'Martingale cycle';
          const threshold = Math.max(1, p.virtualCountThreshold ?? 3);
          const vCountWinInfo = p.virtualCountEnabled
            ? (isTradeRecordVirtual(finishedTrade)
                ? ` [Virtual Win (0/${threshold} losses). Stays on Virtual]`
                : ` [Real Account Won! Switched back to Virtual Count (0/${threshold} losses)]`)
            : '';
          const isContinuous = selectedStrategyRef.current.id === 'continuous_trade';
          const nextActionMsg = isContinuous
            ? 'Continuing execution on next candle at 59s...'
            : 'Waiting for next valid Break of Structure or CHoCH signal...';
          setBotStatusMessage(
            `Trade #${contractId} WON! (+$${finalizedProfit.toFixed(2)}). ${recoveryCycleInfo} complete! Stake reset to base ($${p.stake.toFixed(2)}).${vCountWinInfo} ${nextActionMsg}`
          );
        }

        const winSymbol = finishedTrade.symbol || p.symbol;
        if (individualMultiMarketEnabledRef.current && !p.inInterModeEnabled) {
          // Reset this individual market's Martingale state completely!
          const resetMState: MarketMartingaleState = {
            symbol: winSymbol,
            currentMartingaleStep: 0,
            accumulatedLoss: 0,
            cycleLossCount: 0,
            isPausedAwaitingSignal: false,
            lastLossStake: undefined,
            updatedAt: Date.now(),
          };
          setMarketMartingaleStates((prev) => {
            const updated = { ...prev, [winSymbol]: resetMState };
            marketMartingaleStatesRef.current = updated;
            autoRecoveryStorage.saveMarketMartingaleStates(updated);
            return updated;
          });

          marketPendingBreaksRef.current[winSymbol] = null;
          if (winSymbol === paramsRef.current.symbol) pendingStructureBreakRef.current = null;
          const nowSec = Math.floor(Date.now() / 1000);
          const secondInCandle = nowSec % 60;
          const winSymCandles = winSymbol === p.symbol ? candlesRef.current : marketCandlesRef.current[winSymbol];
          const settleCandleEpoch = winSymCandles && winSymCandles.length > 0
            ? winSymCandles[winSymCandles.length - 1].epoch
            : (nowSec - secondInCandle);
          const nextFreshEpoch = secondInCandle <= 5 ? settleCandleEpoch : settleCandleEpoch + 60;
          if (secondInCandle > 5) {
            marketLastExecutedCandleEpochRef.current[winSymbol] = settleCandleEpoch;
          }
          marketMinNextSignalCandleEpochRef.current[winSymbol] = selectedStrategyRef.current.id === 'continuous_trade' ? 0 : nextFreshEpoch;

          const smc = marketSmcRef.current[winSymbol] || (winSymbol === p.symbol ? latestSmcResultRef.current : null);
          if (smc?.structures) {
            smc.structures.forEach((s) => tradedStructureIdsRef.current.add(s.id));
          }
          if (smc?.activeSwingHigh) {
            tradedStructureIdsRef.current.add(`live-high-${smc.activeSwingHigh.time}-${smc.activeSwingHigh.price.toFixed(4)}`);
          }
          if (smc?.activeSwingLow) {
            tradedStructureIdsRef.current.add(`live-low-${smc.activeSwingLow.time}-${smc.activeSwingLow.price.toFixed(4)}`);
          }
          const cList = winSymbol === p.symbol ? candlesRef.current : marketCandlesRef.current[winSymbol];
          if (cList && cList.length >= 10) {
            const calculated = calculateSMC(cList, smcConfigRef.current);
            calculated.structures.forEach((s) => tradedStructureIdsRef.current.add(s.id));
          }

          const mDef = VOLATILITY_MARKETS.find((m) => m.symbol === winSymbol);
          setBotStatusMessage(
            `[${mDef?.shortName || winSymbol} WON! (+$${finalizedProfit.toFixed(2)})]: Recovery complete! Martingale reset to base stake ($${p.stake.toFixed(2)}). Bot stopped trading this market and is awaiting next valid Break of Structure or CHoCH signal...`
          );
        } else {
          // Discard any pending or armed break immediately
          pendingStructureBreakRef.current = null;
        }
      } else {
        // VIRTUAL TRADE WON! (Simulated Demo Trade)
        // Virtual trades NEVER cover or recover real account losses!
        // Real losses and recovery state MUST REMAIN FULLY ARMED!
        // However, any WIN breaks the consecutive loss streak, so Post-Martingale cycleLossCount resets to 0.
        if (p.virtualCountEnabled) {
          setVirtualCountLosses(0);
          virtualCountLossesRef.current = 0;
          if (isInVirtualCountRef.current) {
            setIsInVirtualCount(true);
            isInVirtualCountRef.current = true;
          }
        }
        const isModeShiftVirtualWin =
          Boolean(p.inInterModeEnabled && p.inInterModeVirtualCountEnabled) &&
          isInModeShiftVirtualRef.current &&
          currentModeRef.current >= 1;
        if (isModeShiftVirtualWin) {
          setModeShiftVirtualLosses(0);
          modeShiftVirtualLossesRef.current = 0;
          setIsInModeShiftVirtual(true);
          isInModeShiftVirtualRef.current = true;
        }

        setCycleLossCount(0);
        cycleLossCountRef.current = 0;
        setIsPausedAwaitingSignal(false);
        isPausedAwaitingSignalRef.current = false;
        setRecoveryLockedMarket(null);
        recoveryLockedMarketRef.current = null;
        pausedFromMarketRef.current = null;

        const vWinSymbol = finishedTrade.symbol || p.symbol;
        if (individualMultiMarketEnabledRef.current && !p.inInterModeEnabled && marketMartingaleStatesRef.current[vWinSymbol]) {
          const updatedM: MarketMartingaleState = {
            ...marketMartingaleStatesRef.current[vWinSymbol],
            cycleLossCount: 0,
            isPausedAwaitingSignal: false,
            updatedAt: Date.now(),
          };
          marketMartingaleStatesRef.current[vWinSymbol] = updatedM;
          setMarketMartingaleStates((prev) => {
            const next = { ...prev, [vWinSymbol]: updatedM };
            autoRecoveryStorage.saveMarketMartingaleStates(next);
            return next;
          });
        }

        const hasRealPendingLoss =
          accumulatedLossRef.current > 0 ||
          modeAccumulatedLossRef.current > 0.01 ||
          correctedLossItemsRef.current.some((item) => item.status === 'pending_recovery');
        const threshold = Math.max(1, p.virtualCountThreshold ?? 3);
        const modeVThreshold = Math.max(1, p.inInterModeVirtualCountThreshold ?? 2);

        if (isModeShiftVirtualWin) {
          setBotStatusMessage(
            `[Mode ${currentModeRef.current} Virtual Win (#${contractId})]: Virtual trade WON (+$0.00 Real Impact). Mode ${currentModeRef.current} recovery ($${Math.max(modeAccumulatedLossRef.current, accumulatedLossRef.current).toFixed(2)}) remains ARMED! Mode virtual count at 0/${modeVThreshold} losses.`
          );
        } else if (hasRealPendingLoss) {
          setBotStatusMessage(
            `[Virtual Win (#${contractId})]: Virtual trade WON (+$0.00 Real Impact). Real loss recovery ($${accumulatedLossRef.current.toFixed(2)}) remains ARMED on real account! Virtual count at 0/${threshold} losses.`
          );
        } else {
          setBotStatusMessage(
            `[Virtual Win (#${contractId})]: Virtual trade WON (+$0.00 Real Impact). Virtual count at 0/${threshold} losses.`
          );
        }

        autoRecoveryStorage.saveMartingaleState({
          currentMartingaleStep: currentMartingaleStepRef.current,
          cycleLossCount: 0,
          isPausedAwaitingSignal: false,
          recoveryLockedMarket: null,
          startingBalance: startingBalanceRef.current,
          accumulatedLoss: accumulatedLossRef.current,
          currentPhase: currentPhaseRef.current,
          currentMode: currentModeRef.current,
          defaultModeLossCount: defaultModeLossCountRef.current,
          inModeLossCount: inModeLossCountRef.current,
          modeFirstStake: modeFirstStakeRef.current,
          modeAccumulatedLoss: modeAccumulatedLossRef.current,
          isInVirtualCount: isInVirtualCountRef.current,
          virtualCountLosses: p.virtualCountEnabled ? 0 : virtualCountLossesRef.current,
          isInModeShiftVirtual: isInModeShiftVirtualRef.current,
          modeShiftVirtualLosses: modeShiftVirtualLossesRef.current,
          realConsecutiveLosses: realConsecutiveLossesRef.current,
        });

        pendingStructureBreakRef.current = null;
      }

      // When a trade is a win, wait for next valid signal (BOS or CHoCH) on a subsequent candle
      const nowSec = Math.floor(Date.now() / 1000);
      const secondInCandle = nowSec % 60;
      const winSym = finishedTrade.symbol || p.symbol;
      const winSymCandles = winSym === p.symbol ? candlesRef.current : marketCandlesRef.current[winSym];
      const settleCandleEpoch = winSymCandles && winSymCandles.length > 0
        ? winSymCandles[winSymCandles.length - 1].epoch
        : (nowSec - secondInCandle);
      const nextFreshEpoch = secondInCandle <= 5 ? settleCandleEpoch : settleCandleEpoch + 60;
      if (selectedStrategyRef.current.id !== 'continuous_trade') {
        if (secondInCandle > 5) {
          lastExecutedCandleEpochRef.current = settleCandleEpoch;
          marketLastExecutedCandleEpochRef.current[winSym] = settleCandleEpoch;
        }
        minNextSignalCandleEpochRef.current = nextFreshEpoch;
        marketMinNextSignalCandleEpochRef.current[winSym] = nextFreshEpoch;

        // Reset recovery locked market and post-martingale state upon winning
        setRecoveryLockedMarket(null);
        recoveryLockedMarketRef.current = null;
        setIsPausedAwaitingSignal(false);
        isPausedAwaitingSignalRef.current = false;
        setCycleLossCount(0);
        cycleLossCountRef.current = 0;
        pendingStructureBreakRef.current = null;
        marketPendingBreaksRef.current = {};
      } else {
        minNextSignalCandleEpochRef.current = 0;
      }

      // Mark all existing SMC structures and breached swing high/low levels as consumed/traded across all scanned markets
      if (latestSmcResultRef.current) {
        const res = latestSmcResultRef.current;
        (res.structures || []).forEach((s) => tradedStructureIdsRef.current.add(s.id));
        const sym = paramsRef.current.symbol;
        if (res.activeSwingHigh) {
          tradedStructureIdsRef.current.add(`${sym}-swing-high-${res.activeSwingHigh.time}-${res.activeSwingHigh.price.toFixed(4)}`);
          tradedStructureIdsRef.current.add(`live-break-high-${sym}-${res.activeSwingHigh.time}-${res.activeSwingHigh.price.toFixed(4)}`);
        }
        if (res.activeSwingLow) {
          tradedStructureIdsRef.current.add(`${sym}-swing-low-${res.activeSwingLow.time}-${res.activeSwingLow.price.toFixed(4)}`);
          tradedStructureIdsRef.current.add(`live-break-low-${sym}-${res.activeSwingLow.time}-${res.activeSwingLow.price.toFixed(4)}`);
        }
      }
      Object.keys(marketSmcRef.current).forEach((mSym) => {
        const bgSmc = marketSmcRef.current[mSym];
        if (bgSmc?.structures) {
          bgSmc.structures.forEach((s) => tradedStructureIdsRef.current.add(s.id));
        }
        if (bgSmc?.activeSwingHigh) {
          tradedStructureIdsRef.current.add(`${mSym}-swing-high-${bgSmc.activeSwingHigh.time}-${bgSmc.activeSwingHigh.price.toFixed(4)}`);
          tradedStructureIdsRef.current.add(`live-break-high-${mSym}-${bgSmc.activeSwingHigh.time}-${bgSmc.activeSwingHigh.price.toFixed(4)}`);
        }
        if (bgSmc?.activeSwingLow) {
          tradedStructureIdsRef.current.add(`${mSym}-swing-low-${bgSmc.activeSwingLow.time}-${bgSmc.activeSwingLow.price.toFixed(4)}`);
          tradedStructureIdsRef.current.add(`live-break-low-${mSym}-${bgSmc.activeSwingLow.time}-${bgSmc.activeSwingLow.price.toFixed(4)}`);
        }
      });
    } else {
        // Trade is a loss: Martingale MUST NEVER RESET on a loss!
        const lossStake = Number(finishedTrade.stake);

        // Snapshot pre-loss Mode, Martingale & Virtual Shift state in case Deriv later confirms this trade WON (CASE 2)
        preLossPhaseStateRef.current.set(contractId, {
          currentMartingaleStep: currentMartingaleStepRef.current,
          accumulatedLoss: accumulatedLossRef.current,
          cycleLossCount: cycleLossCountRef.current,
          currentPhase: currentPhaseRef.current || 1,
          isPausedAwaitingSignal: isPausedAwaitingSignalRef.current,
          defaultModeLossCount: defaultModeLossCountRef.current,
          inModeLossCount: inModeLossCountRef.current,
          currentMode: currentModeRef.current,
          modeFirstStake: modeFirstStakeRef.current,
          modeAccumulatedLoss: modeAccumulatedLossRef.current,
          isInModeShiftVirtual: isInModeShiftVirtualRef.current,
          modeShiftVirtualLosses: modeShiftVirtualLossesRef.current,
          isInVirtualShift: isInVirtualShiftRef.current,
          virtualShiftRealLosses: virtualShiftRealLossesRef.current,
          virtualShiftLossCount: virtualShiftLossCountRef.current,
        });
        if (preLossPhaseStateRef.current.size > 50) {
          const oldestKey = preLossPhaseStateRef.current.keys().next().value;
          if (oldestKey !== undefined) preLossPhaseStateRef.current.delete(oldestKey);
        }

        // Virtual Shift tracking: N consecutive real losses -> shift to Virtual until 1 Virtual Win occurs
        let virtualShiftTriggeredNow = false;
        if (Boolean(p.virtualShiftEnabled)) {
          if (!isTradeRecordVirtual(finishedTrade)) {
            const shiftThreshold = Math.max(1, p.virtualShiftThreshold ?? 3);
            const nextShiftReal = virtualShiftRealLossesRef.current + 1;
            setVirtualShiftRealLosses(nextShiftReal);
            virtualShiftRealLossesRef.current = nextShiftReal;
            if (nextShiftReal >= shiftThreshold) {
              virtualShiftTriggeredNow = true;
              setIsInVirtualShift(true);
              isInVirtualShiftRef.current = true;
              setVirtualShiftLossCount(0);
              virtualShiftLossCountRef.current = 0;
            }
          }
        } else {
          setIsInVirtualShift(false);
          isInVirtualShiftRef.current = false;
          setVirtualShiftRealLosses(0);
          virtualShiftRealLossesRef.current = 0;
          setVirtualShiftLossCount(0);
          virtualShiftLossCountRef.current = 0;
        }

        // Virtual Count tracking: count consecutive virtual losses ONLY if virtualCountEnabled
        let virtualCountSwitchedToReal = false;
        if (Boolean(p.virtualCountEnabled)) {
          if (isTradeRecordVirtual(finishedTrade)) {
            const threshold = Math.max(1, p.virtualCountThreshold ?? 3);
            const nextCount = virtualCountLossesRef.current + 1;
            setVirtualCountLosses(nextCount);
            virtualCountLossesRef.current = nextCount;

            if (nextCount >= threshold) {
              // Consecutive virtual losses reached! Switch to REAL account for subsequent trades!
              setIsInVirtualCount(false);
              isInVirtualCountRef.current = false;
              virtualCountSwitchedToReal = true;
              // Check if there is an existing unrecovered real account loss (e.g. from a Deriv-corrected settlement or previous real loss)
              const hasRealLossToRecover =
                accumulatedLossRef.current > 0 ||
                modeAccumulatedLossRef.current > 0.01 ||
                correctedLossItemsRef.current.some((item) => item.status === 'pending_recovery');
              if (!hasRealLossToRecover) {
                // Reset real account Martingale state completely only when there is NO prior real loss pending recovery!
                setCurrentMartingaleStep(0);
                currentMartingaleStepRef.current = 0;
                setAccumulatedLoss(0);
                accumulatedLossRef.current = 0;
              } else {
                console.log(
                  `[Virtual Count Target Hit]: ${nextCount}/${threshold} virtual losses reached. Switching to REAL account with ARMED real recovery ($${accumulatedLossRef.current.toFixed(2)}).`
                );
              }
            } else {
              setIsInVirtualCount(true);
              isInVirtualCountRef.current = true;
            }
          }
        } else {
          setVirtualCountLosses(0);
          virtualCountLossesRef.current = 0;
          setIsInVirtualCount(false);
          isInVirtualCountRef.current = false;
        }

        // In-Mode & Steps Mode-Shift Virtual Count tracking:
        // Only active after shifting into Mode 1..10 until N consecutive virtual losses occur
        let modeShiftVirtualSwitchedToReal = false;
        if (
          Boolean(p.inInterModeEnabled && p.inInterModeVirtualCountEnabled) &&
          isInModeShiftVirtualRef.current &&
          currentModeRef.current >= 1
        ) {
          if (isTradeRecordVirtual(finishedTrade)) {
            const modeVThresh = Math.max(1, p.inInterModeVirtualCountThreshold ?? 2);
            const nextModeVCount = modeShiftVirtualLossesRef.current + 1;
            setModeShiftVirtualLosses(nextModeVCount);
            modeShiftVirtualLossesRef.current = nextModeVCount;

            if (nextModeVCount >= modeVThresh) {
              // Required consecutive virtual losses on Mode shift hit! Switch back to REAL account with this mode's armed stake!
              setIsInModeShiftVirtual(false);
              isInModeShiftVirtualRef.current = false;
              modeShiftVirtualSwitchedToReal = true;
            } else {
              setIsInModeShiftVirtual(true);
              isInModeShiftVirtualRef.current = true;
            }
          }
        } else if (!p.inInterModeEnabled || !p.inInterModeVirtualCountEnabled) {
          setIsInModeShiftVirtual(false);
          isInModeShiftVirtualRef.current = false;
          setModeShiftVirtualLosses(0);
          modeShiftVirtualLossesRef.current = 0;
        }

        if (individualMultiMarketEnabledRef.current && !p.inInterModeEnabled) {
          const tradeSymbol = finishedTrade.symbol || p.symbol;
          const mDef = VOLATILITY_MARKETS.find((m) => m.symbol === tradeSymbol);

          const prevM = marketMartingaleStatesRef.current[tradeSymbol] || {
            symbol: tradeSymbol,
            currentMartingaleStep: 0,
            accumulatedLoss: 0,
            cycleLossCount: 0,
            isPausedAwaitingSignal: false,
          };

          const isVirtualTrade =
            Boolean(
              p.virtualHookEnabled ||
              p.virtualShiftEnabled ||
              p.virtualSwitchEnabled ||
              p.virtualCountEnabled ||
              (p.inInterModeEnabled && p.inInterModeVirtualCountEnabled)
            ) && isTradeRecordVirtual(finishedTrade);
          // Virtual trades strictly use default flat stake (0.35) and NEVER increment real Martingale
          const nextStep = isVirtualTrade ? (prevM.currentMartingaleStep || 0) : (prevM.currentMartingaleStep || 0) + 1;
          const newAccumulatedLoss = isVirtualTrade ? (prevM.accumulatedLoss || 0) : Number(((prevM.accumulatedLoss || 0) + lossStake).toFixed(2));
          // Post-Martingale MUST count and enforce consecutive losses for ALL features (Virtual and Real)!
          const nextCycleLossCount = (prevM.cycleLossCount || 0) + 1;
          const pauseLimit = Math.max(1, p.pauseLossThreshold ?? 2);
          const maxMartingaleLimit = Math.max(1, p.maxMultiplier || 5);
          const maxAction = p.maxMartingaleAction || 'stop';

          // Max multiplier check (applies to real trading only)
          if (!isVirtualTrade && nextStep >= maxMartingaleLimit) {
            if (maxAction === 'stop') {
              setIsAutoTrading(false);
              isAutoTradingRef.current = false;
              autoRecoveryStorage.saveAutoTradingState(false);
              setBotStatusMessage(
                `[${mDef?.shortName || tradeSymbol} Max Martingale Reached (${nextStep}/${maxMartingaleLimit} Losses)]: Auto-trading STOPPED as configured for capital protection.`
              );
              if (!isVirtualRecord(resolvedFinishedTrade)) checkTakeProfitAndStopLoss(resolvedSnapshot);
              return;
            } else {
              const resetMState: MarketMartingaleState = {
                symbol: tradeSymbol,
                currentMartingaleStep: 0,
                accumulatedLoss: 0,
                cycleLossCount: 0,
                isPausedAwaitingSignal: false,
                updatedAt: Date.now(),
              };
              marketMartingaleStatesRef.current[tradeSymbol] = resetMState;
              setMarketMartingaleStates((prev) => {
                const updated = { ...prev, [tradeSymbol]: resetMState };
                autoRecoveryStorage.saveMarketMartingaleStates(updated);
                return updated;
              });
              setBotStatusMessage(
                `[${mDef?.shortName || tradeSymbol} Max Martingale Reached (${nextStep}/${maxMartingaleLimit} Losses)]: RESET to base stake ($${p.stake.toFixed(2)}) as configured.`
              );
              if (!isVirtualRecord(resolvedFinishedTrade)) checkTakeProfitAndStopLoss(resolvedSnapshot);
              return;
            }
          }

          // Individual Multi-Market Post-Martingale Pause Check:
          // Respects Post-Martingale universally across both Virtual and Real trades!
          const isPauseActive = p.pauseTradeEnabled !== false;
          let isPausedForMarket = false;
          let storedCycleCount = nextCycleLossCount;

          const nowSec = Math.floor(Date.now() / 1000);
          const secondInCandle = nowSec % 60;
          const wallCandleEpoch = nowSec - secondInCandle;
          const lossSymCandles = tradeSymbol === p.symbol ? candlesRef.current : marketCandlesRef.current[tradeSymbol];
          const latestCandleEpoch = lossSymCandles && lossSymCandles.length > 0
            ? lossSymCandles[lossSymCandles.length - 1].epoch
            : wallCandleEpoch;
          const effectiveSettleEpoch = Math.max(latestCandleEpoch, wallCandleEpoch);
          const nextFreshEpoch = secondInCandle <= 5 ? effectiveSettleEpoch : effectiveSettleEpoch + 60;

          const lockedInfo = {
            symbol: tradeSymbol,
            symbolName: finishedTrade.symbolName || mDef?.name || tradeSymbol,
          };

          if (isPauseActive && nextCycleLossCount >= pauseLimit) {
            isPausedForMarket = true;
            storedCycleCount = 0;
            const nextPhase = (currentPhaseRef.current || 1) + 1;
            setCurrentPhase(nextPhase);
            currentPhaseRef.current = nextPhase;
            // Completed post-martingale pause limit: unlock and pause to await a NEW signal
            setRecoveryLockedMarket(null);
            recoveryLockedMarketRef.current = null;
            setCycleLossCount(0);
            cycleLossCountRef.current = 0;
            setIsPausedAwaitingSignal(true);
            isPausedAwaitingSignalRef.current = true;
            if (selectedStrategyRef.current.id !== 'continuous_trade') {
              marketLastExecutedCandleEpochRef.current[tradeSymbol] =
                secondInCandle > 5 ? effectiveSettleEpoch : effectiveSettleEpoch - 60;
            }
            marketMinNextSignalCandleEpochRef.current[tradeSymbol] = nextFreshEpoch;
            marketPendingBreaksRef.current[tradeSymbol] = null;
            if (tradeSymbol === p.symbol) pendingStructureBreakRef.current = null;

            const symSmc = tradeSymbol === p.symbol ? latestSmcResultRef.current : marketSmcRef.current[tradeSymbol];
            if (symSmc?.structures) {
              symSmc.structures.forEach((s) => {
                if (s.breakTime < nextFreshEpoch) tradedStructureIdsRef.current.add(s.id);
              });
            }
            const symQuote =
              tradeSymbol === p.symbol && ticksRef.current.length > 0
                ? ticksRef.current[ticksRef.current.length - 1].quote
                : marketTicksRef.current[tradeSymbol]?.quote;
            if (symSmc && symQuote !== undefined && symQuote !== null) {
              if (symSmc.activeSwingHigh && symQuote >= symSmc.activeSwingHigh.price) {
                tradedStructureIdsRef.current.add(`${tradeSymbol}-swing-high-${symSmc.activeSwingHigh.time}-${symSmc.activeSwingHigh.price.toFixed(4)}`);
                tradedStructureIdsRef.current.add(`live-break-high-${tradeSymbol}-${symSmc.activeSwingHigh.time}-${symSmc.activeSwingHigh.price.toFixed(4)}`);
              }
              if (symSmc.activeSwingLow && symQuote <= symSmc.activeSwingLow.price) {
                tradedStructureIdsRef.current.add(`${tradeSymbol}-swing-low-${symSmc.activeSwingLow.time}-${symSmc.activeSwingLow.price.toFixed(4)}`);
                tradedStructureIdsRef.current.add(`live-break-low-${tradeSymbol}-${symSmc.activeSwingLow.time}-${symSmc.activeSwingLow.price.toFixed(4)}`);
              }
            }
          } else {
            // Post-martingale in progress (e.g. 1 of 2) OR Post-Martingale disabled:
            isPausedForMarket = false;
            storedCycleCount = isPauseActive ? nextCycleLossCount : 0;
            if (!isVirtualTrade && isPauseActive) {
              setRecoveryLockedMarket(lockedInfo);
              recoveryLockedMarketRef.current = lockedInfo;
            } else {
              setRecoveryLockedMarket(null);
              recoveryLockedMarketRef.current = null;
            }
            setCycleLossCount(storedCycleCount);
            cycleLossCountRef.current = storedCycleCount;
            setIsPausedAwaitingSignal(false);
            isPausedAwaitingSignalRef.current = false;
            marketMinNextSignalCandleEpochRef.current[tradeSymbol] = 0;
            lastTradeDirectionRef.current = (finishedTrade.contractType === 'PUT' ? 'PUT' : 'CALL') as 'CALL' | 'PUT';
          }

          const updatedMState: MarketMartingaleState = {
            symbol: tradeSymbol,
            currentMartingaleStep: nextStep,
            accumulatedLoss: newAccumulatedLoss,
            cycleLossCount: storedCycleCount,
            isPausedAwaitingSignal: isPausedForMarket,
            lastTradeDirection: (finishedTrade.contractType === 'PUT' ? 'PUT' : 'CALL') as 'CALL' | 'PUT',
            lastLossStake: lossStake,
            updatedAt: Date.now(),
          };

          marketMartingaleStatesRef.current[tradeSymbol] = updatedMState;
          setMarketMartingaleStates((prev) => {
            const updated = { ...prev, [tradeSymbol]: updatedMState };
            autoRecoveryStorage.saveMarketMartingaleStates(updated);
            return updated;
          });

          autoRecoveryStorage.saveMartingaleState({
            cycleLossCount: cycleLossCountRef.current,
            isPausedAwaitingSignal: isPausedAwaitingSignalRef.current,
            currentPhase: currentPhaseRef.current,
            recoveryLockedMarket: recoveryLockedMarketRef.current,
            isInVirtualCount: isInVirtualCountRef.current,
            virtualCountLosses: virtualCountLossesRef.current,
            isInVirtualShift: isInVirtualShiftRef.current,
            virtualShiftRealLosses: virtualShiftRealLossesRef.current,
            virtualShiftLossCount: virtualShiftLossCountRef.current,
          });

          const nextRecoveryStake = calculateCurrentStake(nextStep, newAccumulatedLoss, tradeSymbol);

          const threshold = Math.max(1, p.virtualCountThreshold ?? 3);
          const vCountIndivTag = Boolean(p.virtualCountEnabled) && virtualCountSwitchedToReal
            ? `[Virtual Count Target Hit (${threshold}/${threshold} Losses): Switched to REAL ACCOUNT] `
            : Boolean(p.virtualCountEnabled) && isInVirtualCountRef.current
            ? `[Virtual Count Loss ${virtualCountLossesRef.current}/${threshold}] `
            : (Boolean(p.virtualCountEnabled) && !isInVirtualCountRef.current)
            ? `[Real Account Trading] `
            : '';

          if (isPausedForMarket) {
            setBotStatusMessage(
              `${vCountIndivTag}[${mDef?.shortName || tradeSymbol} Post-Martingale Paused (${pauseLimit}/${pauseLimit} Losses)]: Paused${virtualCountSwitchedToReal ? ` (Switched to REAL Account)` : isVirtualTrade ? ` (Flat Virtual Stake $${(p.stake ?? 0.35).toFixed(2)})` : ` at Step ${nextStep} (-$${newAccumulatedLoss.toFixed(2)} loss)`}. Bot holding and awaiting next confirmed breakout signal on ${mDef?.shortName || tradeSymbol}${virtualCountSwitchedToReal ? ` (will execute on REAL account starting with DEFAULT BASE STAKE $${p.stake.toFixed(2)})` : ''}...`
            );
          } else {
            setBotStatusMessage(
              `${vCountIndivTag}[${mDef?.shortName || tradeSymbol} Loss #${nextCycleLossCount}/${pauseLimit}]: Trade #${contractId} lost at 59s (-$${lossStake.toFixed(2)}${finishedTrade.isVirtualTrade ? ' [Simulated]' : ''}). ${virtualCountSwitchedToReal ? `Switched to REAL ACCOUNT! Opening next trade immediately at 59s on ${mDef?.shortName || tradeSymbol} at DEFAULT BASE STAKE ($${p.stake.toFixed(2)})` : isVirtualTrade ? `Opening next virtual trade immediately at 59s ($${(p.stake ?? 0.35).toFixed(2)})` : `Opening Martingale Step ${nextStep} immediately at 59s on ${mDef?.shortName || tradeSymbol} ($${nextRecoveryStake.toFixed(2)} stake | -$${newAccumulatedLoss.toFixed(2)} total loss)`}...`
            );
          }

          const stoppedIndivByTpSl = !isVirtualRecord(resolvedFinishedTrade) ? checkTakeProfitAndStopLoss(resolvedSnapshot) : false;
          if (!stoppedIndivByTpSl && !isPausedForMarket && isAutoTradingRef.current && selectedStrategyRef.current.id === 'smc_structure_confluence' && !updatedMState.isPausedAwaitingSignal) {
            const reentryDir = (finishedTrade.contractType === 'PUT' ? 'PUT' : 'CALL') as 'CALL' | 'PUT';
            if (secondInCandle >= 58) {
              pending59sReentryMarketsRef.current.add(tradeSymbol);
              setTimeout(() => {
                pending59sReentryMarketsRef.current.delete(tradeSymbol);
                if (!isAutoTradingRef.current || selectedStrategyRef.current.id !== 'smc_structure_confluence' || marketMartingaleStatesRef.current[tradeSymbol]?.isPausedAwaitingSignal) return;
                if (checkTakeProfitAndStopLoss(tradeRecordsRef.current)) return;
                if (activeTradesRef.current.has(tradeSymbol) || executingMarketsRef.current.has(tradeSymbol)) return;
                marketPendingBreaksRef.current[tradeSymbol] = null;
                if (tradeSymbol === paramsRef.current.symbol) pendingStructureBreakRef.current = null;
                const curSec = Math.floor(Date.now() / 1000);
                const wallEpoch = curSec - (curSec % 60);
                marketLastExecutedCandleEpochRef.current[tradeSymbol] = wallEpoch;
                const smcNow = tradeSymbol === paramsRef.current.symbol ? latestSmcResultRef.current : marketSmcRef.current[tradeSymbol];
                const trendDir = smcNow?.currentTrend === 'BEARISH' ? 'PUT' : (smcNow?.currentTrend === 'BULLISH' ? 'CALL' : null);
                const chosenType: 'CALL' | 'PUT' = trendDir || reentryDir || lastTradeDirectionRef.current || 'CALL';
                const nextStakeNow = calculateCurrentStake(undefined, undefined, tradeSymbol);
                const targetDef = VOLATILITY_MARKETS.find((m) => m.symbol === tradeSymbol) || { name: tradeSymbol, shortName: tradeSymbol };
                setBotStatusMessage(
                  `[${targetDef.shortName} 59s Re-Entry]: Loss settled at 59s → Opening next Martingale trade immediately (${chosenType} @ $${nextStakeNow.toFixed(2)})...`
                );
                executeTradeRef.current(chosenType, nextStakeNow, undefined, tradeSymbol, targetDef.name);
              }, 0);
            }
          }
          return;
        } else {

          const { totalLoss: cycleLossTotal, consecutiveCount } = calculateConsecutiveCycleLoss(
            tradeRecordsRef.current,
            finishedTrade.contractId
          );

          const nextRealLoss = !isTradeRecordVirtual(finishedTrade)
            ? realConsecutiveLossesRef.current + 1
            : realConsecutiveLossesRef.current;
          if (!isTradeRecordVirtual(finishedTrade)) {
            setRealConsecutiveLosses(nextRealLoss);
            realConsecutiveLossesRef.current = nextRealLoss;
          }

        const vHookEnabled = Boolean(p.virtualHookEnabled);
        const vThreshold = Math.max(1, p.virtualHookLossThreshold || 1);
        const shouldTriggerVirtualHook = vHookEnabled && !isTradeRecordVirtual(finishedTrade) && nextRealLoss >= vThreshold;

        // Virtual Switch Trigger Check (Box 1 = 1 loss, Box 2 = 2 losses, etc.)
        let shouldTriggerVirtualSwitch = false;
        if (p.virtualSwitchEnabled && !isTradeRecordVirtual(finishedTrade)) {
          const activeBoxes = Array.isArray(p.virtualSwitchBoxes) && p.virtualSwitchBoxes.length > 0
            ? [...p.virtualSwitchBoxes].sort((a, b) => a - b)
            : [1, 2, 3];

          let curBox = currentVirtualSwitchStageRef.current;
          if (!activeBoxes.includes(curBox)) {
            curBox = activeBoxes[0];
            setCurrentVirtualSwitchStage(curBox);
            currentVirtualSwitchStageRef.current = curBox;
          }

          const switchLossThreshold = curBox;
          if (nextRealLoss >= switchLossThreshold) {
            shouldTriggerVirtualSwitch = true;
            setIsInVirtualSwitch(true);
            isInVirtualSwitchRef.current = true;
            setVirtualSwitchLossCount(0);
            virtualSwitchLossCountRef.current = 0;
          }
        }

        if (shouldTriggerVirtualHook) {
          setIsInVirtualHook(true);
          isInVirtualHookRef.current = true;
          setVirtualHookLossCount(0);
          virtualHookLossCountRef.current = 0;
        }

        const isSwitchEngaged = shouldTriggerVirtualSwitch || (Boolean(p.virtualSwitchEnabled) && isInVirtualSwitchRef.current);
        const isHookEngaged = shouldTriggerVirtualHook || (Boolean(p.virtualHookEnabled) && isInVirtualHookRef.current);

        // Compute In-Mode & Steps progression BEFORE Virtual Switch/Hook early returns
        // so Mode 0 -> Mode 1..10 shifts and Step 1st-stake calculations are NEVER bypassed!
        let inInterModeStatusNote = '';
        let inInterHandledRealLoss = false;
        if (p.inInterModeEnabled && !isTradeRecordVirtual(finishedTrade)) {
          inInterHandledRealLoss = true;
          const switchThreshold = Math.max(1, p.consecutivesToSwitchMode || 3);
          const modes = normalizeModesConfig(p.modesConfig);
          const payoutPct = p.autoMartingalePayoutPercent || 83;
          const currentModeVal = currentModeRef.current;

          if (currentModeVal === 0) {
            const creditOffset = correctedWinCreditRef.current > 0 ? correctedWinCreditRef.current : 0;
            correctedWinCreditRef.current = 0;
            const netDefaultLossStake = Math.max(0, Number((lossStake - creditOffset).toFixed(2)));
            const nextDefaultLossCount = defaultModeLossCountRef.current + 1;
            const nextStep = Math.max(consecutiveCount, currentMartingaleStepRef.current + 1);
            const prevSeqBase = Math.max(modeAccumulatedLossRef.current, accumulatedLossRef.current);
            const newTotalSeqLoss = Math.max(
              Number((prevSeqBase + netDefaultLossStake).toFixed(2)),
              Math.max(0, Number((cycleLossTotal - creditOffset).toFixed(2)))
            );

            setAccumulatedLoss(newTotalSeqLoss);
            accumulatedLossRef.current = newTotalSeqLoss;
            setModeAccumulatedLoss(newTotalSeqLoss);
            modeAccumulatedLossRef.current = newTotalSeqLoss;
            setCurrentMartingaleStep(nextStep);
            currentMartingaleStepRef.current = nextStep;

            if (nextDefaultLossCount >= switchThreshold) {
              const mode1Config = modes[0];
              const mode1Steps = Math.max(1, Math.round(mode1Config.steps || 5));
              const mode1FirstStake = calculateStepFirstStake(newTotalSeqLoss, mode1Steps, payoutPct);
              const targetProfitPerStep = newTotalSeqLoss / mode1Steps;

              setDefaultModeLossCount(0);
              defaultModeLossCountRef.current = 0;
              setCurrentMode(1);
              currentModeRef.current = 1;
              if (1 > maxModeReachedRef.current) {
                maxModeReachedRef.current = 1;
                setMaxModeReached(1);
              }
              setInModeLossCount(0);
              inModeLossCountRef.current = 0;
              setModeFirstStake(mode1FirstStake);
              modeFirstStakeRef.current = mode1FirstStake;
              setModeAccumulatedLoss(newTotalSeqLoss);
              modeAccumulatedLossRef.current = newTotalSeqLoss;

              const enableShiftVirtual = Boolean(p.inInterModeVirtualCountEnabled);
              setIsInModeShiftVirtual(enableShiftVirtual);
              isInModeShiftVirtualRef.current = enableShiftVirtual;
              setModeShiftVirtualLosses(0);
              modeShiftVirtualLossesRef.current = 0;

              const shiftVirtualNote = enableShiftVirtual
                ? ` [Mode-Shift Virtual Count Active]: Taking virtual trades at base stake ($${(p.stake ?? 0.35).toFixed(2)}) until ${Math.max(1, p.inInterModeVirtualCountThreshold ?? 2)} consecutive virtual losses before executing Mode 1 on REAL account.`
                : '';

              inInterModeStatusNote = `[Switch to Mode 1]: Hit ${nextDefaultLossCount}/${switchThreshold} consecutive losses in Default Mode (-$${newTotalSeqLoss.toFixed(2)} total loss). Shifted to Mode 1 (${mode1Steps} steps @ ${payoutPct}% payout → $${targetProfitPerStep.toFixed(2)}/win)! 1st stake = $${mode1FirstStake.toFixed(2)}.${shiftVirtualNote}`;
            } else {
              setDefaultModeLossCount(nextDefaultLossCount);
              defaultModeLossCountRef.current = nextDefaultLossCount;
              inInterModeStatusNote = `Trade #${contractId} LOST (-$${lossStake.toFixed(2)}). Default Mode Loss ${nextDefaultLossCount}/${switchThreshold} (-$${newTotalSeqLoss.toFixed(2)} remaining loss). Continuing Default Mode Martingale.`;
            }
          } else {
            const mode = currentModeVal;
            const modeConfig = modes[mode - 1];
            const nextInModeLoss = inModeLossCountRef.current + 1;
            const nextStep = currentMartingaleStepRef.current + 1;
            const baseSeqLoss = Math.max(modeAccumulatedLossRef.current, accumulatedLossRef.current);
            const newSeqLoss = Number((baseSeqLoss + lossStake).toFixed(2));

            setModeAccumulatedLoss(newSeqLoss);
            modeAccumulatedLossRef.current = newSeqLoss;
            setAccumulatedLoss(newSeqLoss);
            accumulatedLossRef.current = newSeqLoss;
            setCurrentMartingaleStep(nextStep);
            currentMartingaleStepRef.current = nextStep;

            const fallbackFirst = calculateStepFirstStake(newSeqLoss, modeConfig.steps || 5, payoutPct);
            const currentModeFirstStake = modeFirstStakeRef.current > 0
              ? modeFirstStakeRef.current
              : fallbackFirst;

            if (nextInModeLoss >= switchThreshold) {
              if (mode < 10) {
                const nextMode = mode + 1;
                const nextConfig = modes[nextMode - 1];
                const nextSteps = Math.max(1, Math.round(nextConfig.steps || 5));
                const nextFirstStake = calculateStepFirstStake(newSeqLoss, nextSteps, payoutPct);
                const targetProfitPerStep = newSeqLoss / nextSteps;

                setCurrentMode(nextMode);
                currentModeRef.current = nextMode;
                if (nextMode > maxModeReachedRef.current) {
                  maxModeReachedRef.current = nextMode;
                  setMaxModeReached(nextMode);
                }
                setInModeLossCount(0);
                inModeLossCountRef.current = 0;
                setModeFirstStake(nextFirstStake);
                modeFirstStakeRef.current = nextFirstStake;

                const enableShiftVirtual = Boolean(p.inInterModeVirtualCountEnabled);
                setIsInModeShiftVirtual(enableShiftVirtual);
                isInModeShiftVirtualRef.current = enableShiftVirtual;
                setModeShiftVirtualLosses(0);
                modeShiftVirtualLossesRef.current = 0;

                const shiftVirtualNote = enableShiftVirtual
                  ? ` [Mode-Shift Virtual Count Active]: Taking virtual trades at base stake ($${(p.stake ?? 0.35).toFixed(2)}) until ${Math.max(1, p.inInterModeVirtualCountThreshold ?? 2)} consecutive virtual losses before executing Mode ${nextMode} on REAL account.`
                  : '';

                inInterModeStatusNote = `[Shift to Mode ${nextMode}]: Mode ${mode} hit ${nextInModeLoss}/${switchThreshold} consecutive losses (-$${newSeqLoss.toFixed(2)} total loss). Shifted to Mode ${nextMode} (${nextSteps} steps @ ${payoutPct}% payout → $${targetProfitPerStep.toFixed(2)}/win)! 1st stake = $${nextFirstStake.toFixed(2)}.${shiftVirtualNote}`;
              } else {
                const maxAction = p.maxMartingaleAction || 'stop';
                if (maxAction === 'stop') {
                  setIsAutoTrading(false);
                  isAutoTradingRef.current = false;
                  autoRecoveryStorage.saveAutoTradingState(false);
                  setBotStatusMessage(
                    `[Max Mode 10 Reached]: Mode 10 reached ${nextInModeLoss}/${switchThreshold} consecutive losses (-$${newSeqLoss.toFixed(2)} total loss). Auto-trading STOPPED as configured for capital protection.`
                  );
                  autoRecoveryStorage.saveMartingaleState({
                    currentMartingaleStep: nextStep,
                    cycleLossCount: cycleLossCountRef.current,
                    isPausedAwaitingSignal: false,
                    recoveryLockedMarket: null,
                    startingBalance: startingBalanceRef.current,
                    accumulatedLoss: newSeqLoss,
                    currentPhase: currentPhaseRef.current,
                    currentMode: mode,
                    defaultModeLossCount: defaultModeLossCountRef.current,
                    inModeLossCount: nextInModeLoss,
                    modeFirstStake: currentModeFirstStake,
                    modeAccumulatedLoss: newSeqLoss,
                    isInModeShiftVirtual: false,
                    modeShiftVirtualLosses: 0,
                  });
                  checkTakeProfitAndStopLoss(resolvedSnapshot);
                  return;
                } else {
                  setCurrentMode(0);
                  currentModeRef.current = 0;
                  setDefaultModeLossCount(0);
                  defaultModeLossCountRef.current = 0;
                  setInModeLossCount(0);
                  inModeLossCountRef.current = 0;
                  setModeFirstStake(0);
                  modeFirstStakeRef.current = 0;
                  setModeAccumulatedLoss(0);
                  modeAccumulatedLossRef.current = 0;
                  setIsInModeShiftVirtual(false);
                  isInModeShiftVirtualRef.current = false;
                  setModeShiftVirtualLosses(0);
                  modeShiftVirtualLossesRef.current = 0;
                  setCurrentMartingaleStep(0);
                  currentMartingaleStepRef.current = 0;
                  setAccumulatedLoss(0);
                  accumulatedLossRef.current = 0;
                  setCycleLossCount(0);
                  cycleLossCountRef.current = 0;
                  setCurrentPhase(1);
                  currentPhaseRef.current = 1;
                  setIsPausedAwaitingSignal(false);
                  isPausedAwaitingSignalRef.current = false;
                  setRecoveryLockedMarket(null);
                  recoveryLockedMarketRef.current = null;

                  autoRecoveryStorage.saveMartingaleState({
                    currentMartingaleStep: 0,
                    cycleLossCount: 0,
                    isPausedAwaitingSignal: false,
                    recoveryLockedMarket: null,
                    startingBalance: startingBalanceRef.current,
                    accumulatedLoss: 0,
                    currentPhase: 1,
                    currentMode: 0,
                    defaultModeLossCount: 0,
                    inModeLossCount: 0,
                    modeFirstStake: 0,
                    modeAccumulatedLoss: 0,
                    isInModeShiftVirtual: false,
                    modeShiftVirtualLosses: 0,
                  });

                  setBotStatusMessage(
                    `[Max Mode 10 Reached]: Mode 10 reached ${nextInModeLoss}/${switchThreshold} consecutive losses. RESET to Default Mode and base stake ($${p.stake.toFixed(2)}) as configured.`
                  );
                  checkTakeProfitAndStopLoss(resolvedSnapshot);
                  return;
                }
              }
            } else {
              setInModeLossCount(nextInModeLoss);
              inModeLossCountRef.current = nextInModeLoss;

              const inMult = modeConfig.inModeMartingale || 1.4;
              let nextInModeStake = currentModeFirstStake;
              for (let i = 0; i < nextInModeLoss; i++) {
                nextInModeStake = roundInInterStake(nextInModeStake * inMult);
              }
              const singleWinCap = Math.max(
                0.35,
                Math.ceil((newSeqLoss / Math.max(0.1, payoutPct / 100) - 1e-9) * 100) / 100
              );
              const effectiveNextInModeStake = Math.max(0.35, Math.min(nextInModeStake, singleWinCap));

              inInterModeStatusNote = `Trade #${contractId} LOST (-$${lossStake.toFixed(2)}). Mode ${mode} In-Mode Loss ${nextInModeLoss}/${switchThreshold}. Applying In-Mode Martingale (${inMult}x) → Next Stake: $${effectiveNextInModeStake.toFixed(2)} (Loss to recover: $${newSeqLoss.toFixed(2)}).`;
            }
          }
        }

        if (isSwitchEngaged || isHookEngaged) {
          const nextStep = inInterHandledRealLoss
            ? currentMartingaleStepRef.current
            : Math.max(consecutiveCount, currentMartingaleStepRef.current + 1);
          const newAccumulatedLoss = inInterHandledRealLoss
            ? Math.max(modeAccumulatedLossRef.current, accumulatedLossRef.current)
            : Math.max(
                Number((accumulatedLossRef.current + lossStake).toFixed(2)),
                cycleLossTotal
              );
          setCurrentMartingaleStep(nextStep);
          currentMartingaleStepRef.current = nextStep;
          setAccumulatedLoss(newAccumulatedLoss);
          accumulatedLossRef.current = newAccumulatedLoss;

          const isPauseActive = p.pauseTradeEnabled !== false;
          const pauseLimit = Math.max(1, p.pauseLossThreshold ?? 2);
          const nextPhaseLossCount = cycleLossCountRef.current + 1;
          const currentPhaseNum = currentPhaseRef.current || 1;
          const tradeSymbol = finishedTrade.symbol || paramsRef.current.symbol;
          const mDef = VOLATILITY_MARKETS.find((m) => m.symbol === tradeSymbol);
          const lockedInfo = {
            symbol: tradeSymbol,
            symbolName: finishedTrade.symbolName || mDef?.name || tradeSymbol,
          };

          let lockedToStore: { symbol: string; symbolName: string } | null = null;
          let isPausedToStore = false;

          if (isPauseActive && nextPhaseLossCount >= pauseLimit) {
            if (multiMarketEnabledRef.current) {
              setRecoveryLockedMarket(null);
              recoveryLockedMarketRef.current = null;
              lockedToStore = null;
            } else {
              setRecoveryLockedMarket(lockedInfo);
              recoveryLockedMarketRef.current = lockedInfo;
              lockedToStore = lockedInfo;
            }
            setIsPausedAwaitingSignal(true);
            isPausedAwaitingSignalRef.current = true;
            setCycleLossCount(0);
            cycleLossCountRef.current = 0;
            pausedFromMarketRef.current = null;
            const nextPhaseHook = currentPhaseNum + 1;
            setCurrentPhase(nextPhaseHook);
            currentPhaseRef.current = nextPhaseHook;
            isPausedToStore = true;
          } else if (isPauseActive) {
            setCycleLossCount(nextPhaseLossCount);
            cycleLossCountRef.current = nextPhaseLossCount;
            setIsPausedAwaitingSignal(false);
            isPausedAwaitingSignalRef.current = false;
            setRecoveryLockedMarket(lockedInfo);
            recoveryLockedMarketRef.current = lockedInfo;
            pausedFromMarketRef.current = null;
            lockedToStore = lockedInfo;
          } else {
            setCycleLossCount(0);
            cycleLossCountRef.current = 0;
            setIsPausedAwaitingSignal(false);
            isPausedAwaitingSignalRef.current = false;
            setRecoveryLockedMarket(null);
            recoveryLockedMarketRef.current = null;
          }

          const nowSec = Math.floor(Date.now() / 1000);
          const secondInCandle = nowSec % 60;
          const wallCandleEpoch = nowSec - secondInCandle;
          const lossSymCandlesHS = tradeSymbol === p.symbol ? candlesRef.current : marketCandlesRef.current[tradeSymbol];
          const latestCandleEpochHS = lossSymCandlesHS && lossSymCandlesHS.length > 0
            ? lossSymCandlesHS[lossSymCandlesHS.length - 1].epoch
            : wallCandleEpoch;
          const effectiveSettleEpochHS = Math.max(latestCandleEpochHS, wallCandleEpoch);
          const nextFreshEpochHS = secondInCandle <= 5 ? effectiveSettleEpochHS : effectiveSettleEpochHS + 60;
          if (selectedStrategyRef.current.id !== 'continuous_trade') {
            lastExecutedCandleEpochRef.current = secondInCandle > 5 ? effectiveSettleEpochHS : effectiveSettleEpochHS - 60;
            marketLastExecutedCandleEpochRef.current[tradeSymbol] = secondInCandle > 5 ? effectiveSettleEpochHS : effectiveSettleEpochHS - 60;
            minNextSignalCandleEpochRef.current = nextFreshEpochHS;
            marketMinNextSignalCandleEpochRef.current[tradeSymbol] = nextFreshEpochHS;
          } else {
            minNextSignalCandleEpochRef.current = isPausedToStore ? nextFreshEpochHS : 0;
            marketMinNextSignalCandleEpochRef.current[tradeSymbol] = isPausedToStore ? nextFreshEpochHS : 0;
          }

          pendingStructureBreakRef.current = null;
          marketPendingBreaksRef.current = {};
          if (latestSmcResultRef.current?.structures) {
            latestSmcResultRef.current.structures.forEach((s) => {
              if (s.breakTime < nextFreshEpochHS) {
                tradedStructureIdsRef.current.add(s.id);
              }
            });
          }
          Object.keys(marketSmcRef.current).forEach((sym) => {
            const smc = marketSmcRef.current[sym];
            if (smc?.structures) {
              smc.structures.forEach((s) => {
                if (s.breakTime < nextFreshEpochHS) {
                  tradedStructureIdsRef.current.add(s.id);
                }
              });
            }
          });

          if (isSwitchEngaged) {
            const curBox = currentVirtualSwitchStageRef.current;
            setIsInVirtualSwitch(true);
            isInVirtualSwitchRef.current = true;
            setVirtualSwitchLossCount(0);
            virtualSwitchLossCountRef.current = 0;

            autoRecoveryStorage.saveMartingaleState({
              currentMartingaleStep: nextStep,
              cycleLossCount: cycleLossCountRef.current,
              isPausedAwaitingSignal: isPausedToStore,
              recoveryLockedMarket: lockedToStore,
              startingBalance: startingBalanceRef.current,
              accumulatedLoss: newAccumulatedLoss,
              currentPhase: currentPhaseRef.current,
              currentMode: currentModeRef.current,
              defaultModeLossCount: defaultModeLossCountRef.current,
              inModeLossCount: inModeLossCountRef.current,
              modeFirstStake: modeFirstStakeRef.current,
              modeAccumulatedLoss: modeAccumulatedLossRef.current,
              isInVirtualSwitch: true,
              virtualSwitchLossCount: 0,
              realConsecutiveLosses: nextRealLoss,
              currentVirtualSwitchStage: curBox,
              isInVirtualCount: isInVirtualCountRef.current,
              virtualCountLosses: virtualCountLossesRef.current,
              isInModeShiftVirtual: isInModeShiftVirtualRef.current,
              modeShiftVirtualLosses: modeShiftVirtualLossesRef.current,
            });

            setBotStatusMessage(
              `${inInterModeStatusNote ? `${inInterModeStatusNote} ` : ''}[Virtual Switch Engaged]: Real trade #${contractId} LOST (-$${lossStake.toFixed(2)}). Hit threshold of ${nextRealLoss}/${curBox} consecutive real loss(es). Switched to VIRTUAL TRADING to protect real capital! The bot will continue scanning markets and trading in virtual until 1 Virtual Win occurs...`
            );
            checkTakeProfitAndStopLoss(resolvedSnapshot);
            return;
          }

          if (isHookEngaged) {
            setIsInVirtualHook(true);
            isInVirtualHookRef.current = true;
            setVirtualHookLossCount(0);
            virtualHookLossCountRef.current = 0;

            autoRecoveryStorage.saveMartingaleState({
              currentMartingaleStep: nextStep,
              cycleLossCount: cycleLossCountRef.current,
              isPausedAwaitingSignal: isPausedToStore,
              recoveryLockedMarket: lockedToStore,
              startingBalance: startingBalanceRef.current,
              accumulatedLoss: newAccumulatedLoss,
              currentPhase: currentPhaseRef.current,
              currentMode: currentModeRef.current,
              defaultModeLossCount: defaultModeLossCountRef.current,
              inModeLossCount: inModeLossCountRef.current,
              modeFirstStake: modeFirstStakeRef.current,
              modeAccumulatedLoss: modeAccumulatedLossRef.current,
              isInVirtualHook: true,
              virtualHookLossCount: 0,
              realConsecutiveLosses: nextRealLoss,
              isInVirtualCount: isInVirtualCountRef.current,
              virtualCountLosses: virtualCountLossesRef.current,
              isInModeShiftVirtual: isInModeShiftVirtualRef.current,
              modeShiftVirtualLosses: modeShiftVirtualLossesRef.current,
            });

            setBotStatusMessage(
              `${inInterModeStatusNote ? `${inInterModeStatusNote} ` : ''}[Virtual Hook Engaged]: Real trade #${contractId} LOST (-$${lossStake.toFixed(2)}). Hit threshold of ${nextRealLoss}/${vThreshold} consecutive real loss(es). Switched to VIRTUAL HOOK to protect real capital! The bot will continue scanning markets and trading in virtual until 1 Virtual Win occurs...`
            );
            checkTakeProfitAndStopLoss(resolvedSnapshot);
            return;
          }
        }

        if (inInterHandledRealLoss) {
          const modeStatusNote = inInterModeStatusNote;

          // Respect Post-Martingale (Pause Trade on Consecutive Losses) cleanly with In-Mode & Inter-Mode!
          const isPauseActiveInInter = p.pauseTradeEnabled !== false;
          const pauseLimitInInter = Math.max(1, p.pauseLossThreshold ?? 2);
          const nextPhaseLossCountInInter = cycleLossCountRef.current + 1;
          const currentPhaseNumInInter = currentPhaseRef.current || 1;
          const tradeSymbolInInter = finishedTrade.symbol || p.symbol;
          const mDefInInter = VOLATILITY_MARKETS.find((m) => m.symbol === tradeSymbolInInter);
          const lockedInfoInInter = {
            symbol: tradeSymbolInInter,
            symbolName: finishedTrade.symbolName || mDefInInter?.name || tradeSymbolInInter,
          };
          const tradeDirInInter = (finishedTrade.contractType === 'PUT' ? 'PUT' : 'CALL') as 'CALL' | 'PUT';
          lastTradeDirectionRef.current = tradeDirInInter;

          const nowSecInInter = Math.floor(Date.now() / 1000);
          const secondInCandleInInter = nowSecInInter % 60;
          const wallCandleEpochInInter = nowSecInInter - secondInCandleInInter;
          const lossSymCandlesInInter = tradeSymbolInInter === p.symbol ? candlesRef.current : marketCandlesRef.current[tradeSymbolInInter];
          const latestCandleEpochInInter = lossSymCandlesInInter && lossSymCandlesInInter.length > 0
            ? lossSymCandlesInInter[lossSymCandlesInInter.length - 1].epoch
            : wallCandleEpochInInter;
          const effectiveSettleEpochInInter = Math.max(latestCandleEpochInInter, wallCandleEpochInInter);
          const nextFreshEpochInInter = secondInCandleInInter <= 5 ? effectiveSettleEpochInInter : effectiveSettleEpochInInter + 60;

          if (isPauseActiveInInter && nextPhaseLossCountInInter >= pauseLimitInInter) {
            if (selectedStrategyRef.current.id !== 'continuous_trade') {
              const executedEpochMark = secondInCandleInInter > 5 ? effectiveSettleEpochInInter : effectiveSettleEpochInInter - 60;
              lastExecutedCandleEpochRef.current = executedEpochMark;
              marketLastExecutedCandleEpochRef.current[tradeSymbolInInter] = executedEpochMark;
            }
            const nextPhase = currentPhaseNumInInter + 1;
            setCurrentPhase(nextPhase);
            currentPhaseRef.current = nextPhase;
            setCycleLossCount(0);
            cycleLossCountRef.current = 0;
            setRecoveryLockedMarket(null);
            recoveryLockedMarketRef.current = null;
            pausedFromMarketRef.current = null;
            setIsPausedAwaitingSignal(true);
            isPausedAwaitingSignalRef.current = true;

            minNextSignalCandleEpochRef.current = nextFreshEpochInInter;
            marketMinNextSignalCandleEpochRef.current[tradeSymbolInInter] = nextFreshEpochInInter;

            pendingStructureBreakRef.current = null;
            marketPendingBreaksRef.current = {};

            if (latestSmcResultRef.current?.structures) {
              latestSmcResultRef.current.structures.forEach((s) => {
                if (s.breakTime < nextFreshEpochInInter) {
                  tradedStructureIdsRef.current.add(s.id);
                }
              });
            }
            Object.keys(marketSmcRef.current).forEach((sym) => {
              const smc = marketSmcRef.current[sym];
              if (smc?.structures) {
                smc.structures.forEach((s) => {
                  if (s.breakTime < nextFreshEpochInInter) {
                    tradedStructureIdsRef.current.add(s.id);
                  }
                });
              }
            });
            // Mark already-breached active swing levels so paused mode requires a genuinely NEW break
            const checkSymsInter = multiMarketEnabledRef.current ? selectedMarketsRef.current : [p.symbol];
            checkSymsInter.forEach((sym) => {
              const bgSmc = sym === p.symbol ? latestSmcResultRef.current : marketSmcRef.current[sym];
              const q =
                sym === p.symbol && ticksRef.current.length > 0
                  ? ticksRef.current[ticksRef.current.length - 1].quote
                  : marketTicksRef.current[sym]?.quote;
              if (bgSmc && q !== undefined && q !== null) {
                if (bgSmc.activeSwingHigh && q >= bgSmc.activeSwingHigh.price) {
                  tradedStructureIdsRef.current.add(`${sym}-swing-high-${bgSmc.activeSwingHigh.time}-${bgSmc.activeSwingHigh.price.toFixed(4)}`);
                  tradedStructureIdsRef.current.add(`live-break-high-${sym}-${bgSmc.activeSwingHigh.time}-${bgSmc.activeSwingHigh.price.toFixed(4)}`);
                }
                if (bgSmc.activeSwingLow && q <= bgSmc.activeSwingLow.price) {
                  tradedStructureIdsRef.current.add(`${sym}-swing-low-${bgSmc.activeSwingLow.time}-${bgSmc.activeSwingLow.price.toFixed(4)}`);
                  tradedStructureIdsRef.current.add(`live-break-low-${sym}-${bgSmc.activeSwingLow.time}-${bgSmc.activeSwingLow.price.toFixed(4)}`);
                }
              }
            });

            autoRecoveryStorage.saveMartingaleState({
              currentMartingaleStep: currentMartingaleStepRef.current,
              cycleLossCount: 0,
              isPausedAwaitingSignal: true,
              recoveryLockedMarket: null,
              startingBalance: startingBalanceRef.current,
              accumulatedLoss: accumulatedLossRef.current,
              currentPhase: nextPhase,
              currentMode: currentModeRef.current,
              defaultModeLossCount: defaultModeLossCountRef.current,
              inModeLossCount: inModeLossCountRef.current,
              modeFirstStake: modeFirstStakeRef.current,
              modeAccumulatedLoss: modeAccumulatedLossRef.current,
              isInVirtualHook: isInVirtualHookRef.current,
              virtualHookLossCount: virtualHookLossCountRef.current,
              isInVirtualCount: isInVirtualCountRef.current,
              virtualCountLosses: virtualCountLossesRef.current,
              isInModeShiftVirtual: isInModeShiftVirtualRef.current,
              modeShiftVirtualLosses: modeShiftVirtualLossesRef.current,
              isInVirtualShift: isInVirtualShiftRef.current,
              virtualShiftRealLosses: virtualShiftRealLossesRef.current,
              virtualShiftLossCount: virtualShiftLossCountRef.current,
            });

            const nextStakeOnResume = calculateCurrentStake();
            const resumeModeDesc = isInVirtualShiftRef.current
              ? `Virtual Shift ($${nextStakeOnResume.toFixed(2)} base stake)`
              : isInModeShiftVirtualRef.current
              ? `Mode ${currentModeRef.current} Virtual ($${nextStakeOnResume.toFixed(2)} base stake)`
              : `Mode ${currentModeRef.current} ($${nextStakeOnResume.toFixed(2)} stake)`;
            const shiftInterNote = virtualShiftTriggeredNow
              ? ` [Virtual Shift Engaged (${virtualShiftRealLossesRef.current}/${Math.max(1, p.virtualShiftThreshold ?? 3)} Real Losses)]: Shifted to VIRTUAL until 1 Virtual Win!`
              : '';
            setBotStatusMessage(
              `${modeStatusNote}${shiftInterNote} [Post-Martingale Limit Reached (${pauseLimitInInter}/${pauseLimitInInter} Losses)]: Paused next-candle re-entry. Awaiting a NEW Break of Structure or CHoCH signal from any volatility to resume ${resumeModeDesc}...`
            );
            checkTakeProfitAndStopLoss(resolvedSnapshot);
            return;
          }

          if (isPauseActiveInInter) {
            setCycleLossCount(nextPhaseLossCountInInter);
            cycleLossCountRef.current = nextPhaseLossCountInInter;
            setRecoveryLockedMarket(lockedInfoInInter);
            recoveryLockedMarketRef.current = lockedInfoInInter;
          } else {
            setCycleLossCount(0);
            cycleLossCountRef.current = 0;
            setRecoveryLockedMarket(null);
            recoveryLockedMarketRef.current = null;
          }
          setIsPausedAwaitingSignal(false);
          isPausedAwaitingSignalRef.current = false;
          pausedFromMarketRef.current = null;

          autoRecoveryStorage.saveMartingaleState({
            currentMartingaleStep: currentMartingaleStepRef.current,
            cycleLossCount: cycleLossCountRef.current,
            isPausedAwaitingSignal: false,
            recoveryLockedMarket: recoveryLockedMarketRef.current,
            startingBalance: startingBalanceRef.current,
            accumulatedLoss: accumulatedLossRef.current,
            currentPhase: currentPhaseNumInInter,
            currentMode: currentModeRef.current,
            defaultModeLossCount: defaultModeLossCountRef.current,
            inModeLossCount: inModeLossCountRef.current,
            modeFirstStake: modeFirstStakeRef.current,
            modeAccumulatedLoss: modeAccumulatedLossRef.current,
            isInVirtualHook: isInVirtualHookRef.current,
            virtualHookLossCount: virtualHookLossCountRef.current,
            isInVirtualShift: isInVirtualShiftRef.current,
            virtualShiftRealLosses: virtualShiftRealLossesRef.current,
            virtualShiftLossCount: virtualShiftLossCountRef.current,
            isInVirtualCount: isInVirtualCountRef.current,
            virtualCountLosses: virtualCountLossesRef.current,
            isInModeShiftVirtual: isInModeShiftVirtualRef.current,
            modeShiftVirtualLosses: modeShiftVirtualLossesRef.current,
          });

          const shiftInterInlineNote = virtualShiftTriggeredNow
            ? ` [Virtual Shift Engaged (${virtualShiftRealLossesRef.current}/${Math.max(1, p.virtualShiftThreshold ?? 3)} Real Losses)]: Switching to VIRTUAL ($${(p.stake ?? 0.35).toFixed(2)}) until 1 Virtual Win!`
            : '';
          setBotStatusMessage(
            isPauseActiveInInter
              ? `[Attempt ${nextPhaseLossCountInInter}/${pauseLimitInInter} Lost] ${modeStatusNote}${shiftInterInlineNote}`
              : `${modeStatusNote}${shiftInterInlineNote}`
          );

          const stoppedInInterByTpSl = checkTakeProfitAndStopLoss(resolvedSnapshot);
          if (!stoppedInInterByTpSl && isAutoTradingRef.current && selectedStrategyRef.current.id === 'smc_structure_confluence' && !isPausedAwaitingSignalRef.current) {
            const reentrySym = finishedTrade.symbol || p.symbol;
            const reentryDir = tradeDirInInter;
            const curSecInCandleInter = Math.floor(Date.now() / 1000) % 60;
            if (curSecInCandleInter >= 58) {
              pending59sReentryMarketsRef.current.add(reentrySym);
              setTimeout(() => {
                pending59sReentryMarketsRef.current.delete(reentrySym);
                if (!isAutoTradingRef.current || selectedStrategyRef.current.id !== 'smc_structure_confluence' || isPausedAwaitingSignalRef.current) return;
                if (checkTakeProfitAndStopLoss(tradeRecordsRef.current)) return;
                if (activeTradeRef.current || activeTradesRef.current.size > 0 || isExecutingTradeRef.current || isTradePendingRef.current) return;
                marketPendingBreaksRef.current[reentrySym] = null;
                if (reentrySym === paramsRef.current.symbol) pendingStructureBreakRef.current = null;
                const curSec = Math.floor(Date.now() / 1000);
                const wallEpoch = curSec - (curSec % 60);
                lastExecutedCandleEpochRef.current = wallEpoch;
                marketLastExecutedCandleEpochRef.current[reentrySym] = wallEpoch;
                const smcNow = reentrySym === paramsRef.current.symbol ? latestSmcResultRef.current : marketSmcRef.current[reentrySym];
                const trendDir = smcNow?.currentTrend === 'BEARISH' ? 'PUT' : (smcNow?.currentTrend === 'BULLISH' ? 'CALL' : null);
                const chosenType: 'CALL' | 'PUT' = trendDir || reentryDir || lastTradeDirectionRef.current || 'CALL';
                const nextStakeNow = calculateCurrentStake();
                const targetDef = VOLATILITY_MARKETS.find((m) => m.symbol === reentrySym) || { name: reentrySym, shortName: reentrySym };
                setBotStatusMessage(
                  `[${targetDef.shortName} 59s Re-Entry]: Loss settled at 59s → Opening Mode ${currentModeRef.current} trade immediately (${chosenType} @ $${nextStakeNow.toFixed(2)})...`
                );
                executeTradeRef.current(chosenType, nextStakeNow, undefined, reentrySym, targetDef.name);
              }, 0);
            }
          }
          return;
        }

        // Standard Martingale progression (also handles Virtual trades during Mode-Shift Virtual Count)
        const isVirtual = Boolean(
          p.virtualHookEnabled ||
          p.virtualShiftEnabled ||
          p.virtualSwitchEnabled ||
          p.virtualCountEnabled ||
          (p.inInterModeEnabled && p.inInterModeVirtualCountEnabled)
        ) && isTradeRecordVirtual(finishedTrade);
        // Virtual trades strictly use default flat stake (0.35); Martingale only kicks in on real trading!
        // When a virtual trade loses, it does NOT alter or wipe real accumulated loss or real Martingale step!
        let nextStep = isVirtual ? currentMartingaleStepRef.current : Math.max(consecutiveCount, currentMartingaleStepRef.current + 1);
        let newAccumulatedLoss = isVirtual ? accumulatedLossRef.current : Math.max(
          Number((accumulatedLossRef.current + lossStake).toFixed(2)),
          cycleLossTotal
        );
        let nextStakeToExecute: number;

        if (isVirtual) {
          nextStakeToExecute = p.stake ?? 0.35;
        } else if (correctedWinCreditRef.current > 0) {
          const profitCredit = correctedWinCreditRef.current;
          correctedWinCreditRef.current = 0; // consumed

          // Subtract the profit made from the corrected win to recover only the exact net loss
          const netLoss = Math.max(0, Number((lossStake - profitCredit).toFixed(2)));
          newAccumulatedLoss = netLoss;

          const payoutRate = (p.autoMartingalePayoutPercent || 83) / 100;
          const targetRecovery = Math.max(
            Number(p.stake.toFixed(2)),
            Math.ceil(((netLoss + p.stake * payoutRate) / payoutRate) * 100) / 100
          );
          nextStakeToExecute = targetRecovery;

          // Calibrate step for this net loss stake
          const factor = Math.max(1.05, p.multiplier);
          nextStep = Math.max(1, Math.round(Math.log(targetRecovery / p.stake) / Math.log(factor)));
        } else if (p.autoMartingaleEnabled) {
          const payoutRate = (p.autoMartingalePayoutPercent || 83) / 100;
          const requiredStake = Math.ceil((newAccumulatedLoss / payoutRate) * 100) / 100;
          nextStakeToExecute = Math.max(
            Number(p.stake.toFixed(2)),
            Number(requiredStake.toFixed(2))
          );
        } else {
          const rawMultiplier = Math.pow(p.multiplier, nextStep);
          const calculatedMultiplierStake = Number((p.stake * rawMultiplier).toFixed(2));
          // Strictly apply Martingale multiplier to the lost stake: NEVER repeat the same stake on a loss!
          const strictlyMultipliedStake = Number((finishedTrade.stake * p.multiplier).toFixed(2));
          nextStakeToExecute = Math.max(calculatedMultiplierStake, strictlyMultipliedStake);
        }

        if (!isVirtual) {
          setCurrentMartingaleStep(nextStep);
          currentMartingaleStepRef.current = nextStep;
          setAccumulatedLoss(newAccumulatedLoss);
          accumulatedLossRef.current = newAccumulatedLoss;
        }

        const maxMartingaleLimit = Math.max(1, p.maxMultiplier || 5);
        const maxAction = p.maxMartingaleAction || 'stop';

        // Check if Max Martingale consecutive losses limit reached! Only applies to real trading!
        if (!isVirtual && nextStep >= maxMartingaleLimit) {
          if (maxAction === 'stop') {
            setIsAutoTrading(false);
            isAutoTradingRef.current = false;
            autoRecoveryStorage.saveAutoTradingState(false);
            setRecoveryLockedMarket(null);
            recoveryLockedMarketRef.current = null;
            setIsPausedAwaitingSignal(false);
            isPausedAwaitingSignalRef.current = false;

            autoRecoveryStorage.saveMartingaleState({
              currentMartingaleStep: nextStep,
              cycleLossCount: nextStep,
              isPausedAwaitingSignal: false,
              recoveryLockedMarket: null,
              startingBalance: startingBalanceRef.current,
              accumulatedLoss: newAccumulatedLoss,
              currentPhase: currentPhaseRef.current,
            });

            setBotStatusMessage(
              `[Max Martingale Reached (${nextStep}/${maxMartingaleLimit} Losses)]: Reached ${maxMartingaleLimit} consecutive martingale losses (-$${newAccumulatedLoss.toFixed(2)} total loss). Auto-trading STOPPED as configured for capital protection.`
            );
            if (!isVirtualRecord(resolvedFinishedTrade)) checkTakeProfitAndStopLoss(resolvedSnapshot);
            return;
          } else {
            // Reset to default stake!
            setCurrentMartingaleStep(0);
            currentMartingaleStepRef.current = 0;
            setAccumulatedLoss(0);
            accumulatedLossRef.current = 0;
            setCycleLossCount(0);
            cycleLossCountRef.current = 0;
            setCurrentPhase(1);
            currentPhaseRef.current = 1;
            setRecoveryLockedMarket(null);
            recoveryLockedMarketRef.current = null;
            setIsPausedAwaitingSignal(false);
            isPausedAwaitingSignalRef.current = false;
            autoRecoveryStorage.clearCorrectedLossItems();
            setCorrectedLossItems([]);

            autoRecoveryStorage.saveMartingaleState({
              currentMartingaleStep: 0,
              cycleLossCount: 0,
              isPausedAwaitingSignal: false,
              recoveryLockedMarket: null,
              startingBalance: startingBalanceRef.current,
              accumulatedLoss: 0,
              currentPhase: 1,
            });

            setBotStatusMessage(
              `[Max Martingale Reached (${nextStep}/${maxMartingaleLimit} Losses)]: Reached ${maxMartingaleLimit} consecutive martingale losses. RESET to default stake ($${p.stake.toFixed(2)}) as configured. Bot continuing trading at base stake.`
            );
            if (!isVirtualRecord(resolvedFinishedTrade)) checkTakeProfitAndStopLoss(resolvedSnapshot);
            return;
          }
        }

        const isPauseActive = p.pauseTradeEnabled !== false;
        const pauseLimit = Math.max(1, p.pauseLossThreshold ?? 2);
        // Post-Martingale MUST apply to ALL trades (both Virtual and Real)!
        const nextPhaseLossCount = cycleLossCountRef.current + 1;
        const currentPhaseNum = currentPhaseRef.current || 1;
        const tradeSymbol = finishedTrade.symbol || paramsRef.current.symbol;
        const mDef = VOLATILITY_MARKETS.find((m) => m.symbol === tradeSymbol);
        const lockedInfo = {
          symbol: tradeSymbol,
          symbolName: finishedTrade.symbolName || mDef?.name || tradeSymbol,
        };
        const threshold = Math.max(1, p.virtualCountThreshold ?? 3);

        const nowSec = Math.floor(Date.now() / 1000);
        const secondInCandle = nowSec % 60;
        const wallCandleEpoch = nowSec - secondInCandle;
        const lossSymCandles = tradeSymbol === p.symbol ? candlesRef.current : marketCandlesRef.current[tradeSymbol];
        const latestCandleEpoch = lossSymCandles && lossSymCandles.length > 0
          ? lossSymCandles[lossSymCandles.length - 1].epoch
          : wallCandleEpoch;
        const effectiveSettleEpoch = Math.max(latestCandleEpoch, wallCandleEpoch);
        const nextFreshEpoch = secondInCandle <= 5 ? effectiveSettleEpoch : effectiveSettleEpoch + 60;

        if (isPauseActive && nextPhaseLossCount >= pauseLimit) {
          // Reached the Post-Martingale pause limit (e.g. 1/1 or 2/2 losses) across virtual or real trades!
          if (selectedStrategyRef.current.id !== 'continuous_trade') {
            const executedEpochMark = secondInCandle > 5 ? effectiveSettleEpoch : effectiveSettleEpoch - 60;
            lastExecutedCandleEpochRef.current = executedEpochMark;
            marketLastExecutedCandleEpochRef.current[tradeSymbol] = executedEpochMark;
          }
          const nextPhase = currentPhaseNum + 1;
          setCurrentPhase(nextPhase);
          currentPhaseRef.current = nextPhase;
          setCycleLossCount(0);
          cycleLossCountRef.current = 0;
          // Completed post-martingale pause limit: unlock so bot waits for a NEW signal across allowed markets
          setRecoveryLockedMarket(null);
          recoveryLockedMarketRef.current = null;
          pausedFromMarketRef.current = null;
          setIsPausedAwaitingSignal(true);
          isPausedAwaitingSignalRef.current = true;

          // Prevent immediate re-entry from the loss candle
          minNextSignalCandleEpochRef.current = nextFreshEpoch;
          marketMinNextSignalCandleEpochRef.current[tradeSymbol] = nextFreshEpoch;

          // Discard any armed/pending breaks
          pendingStructureBreakRef.current = null;
          marketPendingBreaksRef.current = {};

          // Invalidate past structures up to the paused candle
          if (latestSmcResultRef.current?.structures) {
            latestSmcResultRef.current.structures.forEach((s) => {
              if (s.breakTime < nextFreshEpoch) {
                tradedStructureIdsRef.current.add(s.id);
              }
            });
          }
          Object.keys(marketSmcRef.current).forEach((sym) => {
            const smc = marketSmcRef.current[sym];
            if (smc?.structures) {
              smc.structures.forEach((s) => {
                if (s.breakTime < nextFreshEpoch) {
                  tradedStructureIdsRef.current.add(s.id);
                }
              });
            }
          });
          // Mark already-breached active swing levels so paused mode requires a genuinely NEW break
          const checkSymsStd = multiMarketEnabledRef.current ? selectedMarketsRef.current : [p.symbol];
          checkSymsStd.forEach((sym) => {
            const bgSmc = sym === p.symbol ? latestSmcResultRef.current : marketSmcRef.current[sym];
            const q =
              sym === p.symbol && ticksRef.current.length > 0
                ? ticksRef.current[ticksRef.current.length - 1].quote
                : marketTicksRef.current[sym]?.quote;
            if (bgSmc && q !== undefined && q !== null) {
              if (bgSmc.activeSwingHigh && q >= bgSmc.activeSwingHigh.price) {
                tradedStructureIdsRef.current.add(`${sym}-swing-high-${bgSmc.activeSwingHigh.time}-${bgSmc.activeSwingHigh.price.toFixed(4)}`);
                tradedStructureIdsRef.current.add(`live-break-high-${sym}-${bgSmc.activeSwingHigh.time}-${bgSmc.activeSwingHigh.price.toFixed(4)}`);
              }
              if (bgSmc.activeSwingLow && q <= bgSmc.activeSwingLow.price) {
                tradedStructureIdsRef.current.add(`${sym}-swing-low-${bgSmc.activeSwingLow.time}-${bgSmc.activeSwingLow.price.toFixed(4)}`);
                tradedStructureIdsRef.current.add(`live-break-low-${sym}-${bgSmc.activeSwingLow.time}-${bgSmc.activeSwingLow.price.toFixed(4)}`);
              }
            }
          });

          autoRecoveryStorage.saveMartingaleState({
            currentMartingaleStep: nextStep,
            cycleLossCount: 0,
            isPausedAwaitingSignal: true,
            recoveryLockedMarket: null,
            startingBalance: startingBalanceRef.current,
            accumulatedLoss: newAccumulatedLoss,
            currentPhase: nextPhase,
            currentMode: currentModeRef.current,
            defaultModeLossCount: defaultModeLossCountRef.current,
            inModeLossCount: inModeLossCountRef.current,
            modeFirstStake: modeFirstStakeRef.current,
            modeAccumulatedLoss: modeAccumulatedLossRef.current,
            isInVirtualCount: isInVirtualCountRef.current,
            virtualCountLosses: virtualCountLossesRef.current,
            isInModeShiftVirtual: isInModeShiftVirtualRef.current,
            modeShiftVirtualLosses: modeShiftVirtualLossesRef.current,
            isInVirtualShift: isInVirtualShiftRef.current,
            virtualShiftRealLosses: virtualShiftRealLossesRef.current,
            virtualShiftLossCount: virtualShiftLossCountRef.current,
          });

          const modeVThresh = Math.max(1, p.inInterModeVirtualCountThreshold ?? 2);
          const armedModeNextStake = calculateCurrentStake();
          const isModeShiftVActiveNow =
            Boolean(p.inInterModeEnabled && p.inInterModeVirtualCountEnabled) &&
            isInModeShiftVirtualRef.current &&
            currentModeRef.current >= 1;

          const pauseModeStr = virtualShiftTriggeredNow
            ? `Virtual Shift flat stake $${(p.stake ?? 0.35).toFixed(2)} (until 1 Virtual Win)`
            : modeShiftVirtualSwitchedToReal
            ? `REAL account starting Mode ${currentModeRef.current} at armed stake $${armedModeNextStake.toFixed(2)}`
            : virtualCountSwitchedToReal
            ? `REAL account starting with DEFAULT BASE STAKE $${(p.stake ?? 0.35).toFixed(2)}`
            : isVirtual
            ? `Virtual flat stake $${(p.stake ?? 0.35).toFixed(2)}`
            : p.autoMartingaleEnabled
            ? `Auto Martingale 83% ($${newAccumulatedLoss.toFixed(2)} total loss)`
            : `Step ${nextStep} ($${nextStakeToExecute.toFixed(2)} stake)`;

          const vCountTag = virtualShiftTriggeredNow
            ? `[Virtual Shift Engaged (${virtualShiftRealLossesRef.current}/${Math.max(1, p.virtualShiftThreshold ?? 3)} Real Losses)] `
            : modeShiftVirtualSwitchedToReal
            ? `[Mode ${currentModeRef.current} Virtual Target Hit (${modeVThresh}/${modeVThresh} Losses): Switched to REAL ACCOUNT] `
            : isModeShiftVActiveNow
            ? `[Mode ${currentModeRef.current} Virtual Loss ${modeShiftVirtualLossesRef.current}/${modeVThresh}] `
            : Boolean(p.virtualCountEnabled) && virtualCountSwitchedToReal
            ? `[Virtual Count Target Hit (${threshold}/${threshold} Losses): Switched to REAL ACCOUNT] `
            : Boolean(p.virtualCountEnabled) && isInVirtualCountRef.current
            ? `[Virtual Count Loss ${virtualCountLossesRef.current}/${threshold}] `
            : (Boolean(p.virtualCountEnabled) && !isInVirtualCountRef.current)
            ? `[Real Account Trading] `
            : '';

          setBotStatusMessage(
            `${vCountTag}[Post-Martingale Limit Reached (${pauseLimit}/${pauseLimit} Losses)]: Paused${modeShiftVirtualSwitchedToReal || virtualCountSwitchedToReal ? ` (Switched to REAL Account)` : (isVirtual || virtualShiftTriggeredNow) ? ` (Flat Virtual Stake $${(p.stake ?? 0.35).toFixed(2)})` : ` at Step ${nextStep} (-$${newAccumulatedLoss.toFixed(2)} loss)`}. Bot paused next-candle re-entry. Awaiting a NEW Break of Structure or CHoCH signal from any volatility to resume (${pauseModeStr})...`
          );
          if (!isVirtualRecord(resolvedFinishedTrade)) checkTakeProfitAndStopLoss(resolvedSnapshot);
          return;
        } else {
          // Within pause attempts (e.g. Attempt 1 of 2, or 2 of 3) OR Post-Martingale OFF:
          const storedCycleCount = isPauseActive ? nextPhaseLossCount : 0;
          setCycleLossCount(storedCycleCount);
          cycleLossCountRef.current = storedCycleCount;
          if (!isVirtual && isPauseActive) {
            setRecoveryLockedMarket(lockedInfo);
            recoveryLockedMarketRef.current = lockedInfo;
          } else {
            setRecoveryLockedMarket(null);
            recoveryLockedMarketRef.current = null;
          }
          setIsPausedAwaitingSignal(false);
          isPausedAwaitingSignalRef.current = false;
          pausedFromMarketRef.current = null;

          const tradeDir = (finishedTrade.contractType === 'PUT' ? 'PUT' : 'CALL') as 'CALL' | 'PUT';
          lastTradeDirectionRef.current = tradeDir;

          autoRecoveryStorage.saveMartingaleState({
            currentMartingaleStep: nextStep,
            cycleLossCount: storedCycleCount,
            isPausedAwaitingSignal: false,
            recoveryLockedMarket: !isVirtual && isPauseActive ? lockedInfo : null,
            startingBalance: startingBalanceRef.current,
            accumulatedLoss: newAccumulatedLoss,
            currentPhase: currentPhaseNum,
            currentMode: currentModeRef.current,
            defaultModeLossCount: defaultModeLossCountRef.current,
            inModeLossCount: inModeLossCountRef.current,
            modeFirstStake: modeFirstStakeRef.current,
            modeAccumulatedLoss: modeAccumulatedLossRef.current,
            realConsecutiveLosses: nextRealLoss,
            currentVirtualSwitchStage: currentVirtualSwitchStageRef.current,
            virtualSwitchStageProfit: virtualSwitchStageProfitRef.current,
            isInVirtualCount: isInVirtualCountRef.current,
            virtualCountLosses: virtualCountLossesRef.current,
            isInModeShiftVirtual: isInModeShiftVirtualRef.current,
            modeShiftVirtualLosses: modeShiftVirtualLossesRef.current,
            isInVirtualShift: isInVirtualShiftRef.current,
            virtualShiftRealLosses: virtualShiftRealLossesRef.current,
            virtualShiftLossCount: virtualShiftLossCountRef.current,
          });

          const recoveryModeText = p.autoMartingaleEnabled
            ? `Auto Martingale 83% ($${newAccumulatedLoss.toFixed(2)} loss)`
            : `Step ${nextStep} (${p.multiplier}x Multiplier)`;

          const curBox = currentVirtualSwitchStageRef.current;
          const switchInfo = p.virtualSwitchEnabled
            ? ` [Box ${curBox} Loss ${nextRealLoss}/${curBox}: Stays on REAL account until ${curBox} loss${curBox > 1 ? 'es' : ''}]`
            : '';

          const modeVThresh = Math.max(1, p.inInterModeVirtualCountThreshold ?? 2);
          const armedModeNextStake = calculateCurrentStake();
          const isModeShiftVActiveNow =
            Boolean(p.inInterModeEnabled && p.inInterModeVirtualCountEnabled) &&
            isInModeShiftVirtualRef.current &&
            currentModeRef.current >= 1;

          const vCountTag = virtualShiftTriggeredNow
            ? `[Virtual Shift Engaged (${virtualShiftRealLossesRef.current}/${Math.max(1, p.virtualShiftThreshold ?? 3)} Real Losses)] `
            : modeShiftVirtualSwitchedToReal
            ? `[Mode ${currentModeRef.current} Virtual Target Hit (${modeVThresh}/${modeVThresh} Losses): Switched to REAL ACCOUNT] `
            : isModeShiftVActiveNow
            ? `[Mode ${currentModeRef.current} Virtual Loss ${modeShiftVirtualLossesRef.current}/${modeVThresh}] `
            : Boolean(p.virtualCountEnabled) && virtualCountSwitchedToReal
            ? `[Virtual Count Target Hit (${threshold}/${threshold} Losses): Switched to REAL ACCOUNT] `
            : Boolean(p.virtualCountEnabled) && isInVirtualCountRef.current
            ? `[Virtual Count Loss ${virtualCountLossesRef.current}/${threshold}] `
            : (Boolean(p.virtualCountEnabled) && !isInVirtualCountRef.current)
            ? `[Real Account Trading] `
            : '';

          setBotStatusMessage(
            `${vCountTag}[Attempt ${nextPhaseLossCount}/${pauseLimit} Lost]${switchInfo}: Trade #${finishedTrade.contractId} on ${lockedInfo.symbolName} LOST at 59s (-$${lossStake.toFixed(2)}${finishedTrade.isVirtualTrade ? ' [Simulated]' : ''}). ${virtualShiftTriggeredNow ? `Shifted to VIRTUAL! Opening next trade in Virtual at base stake ($${(p.stake ?? 0.35).toFixed(2)}) until 1 Virtual Win (Martingale Step ${nextStep} armed)` : modeShiftVirtualSwitchedToReal ? `Switched to REAL ACCOUNT! Opening Mode ${currentModeRef.current} trade immediately at 59s on ${lockedInfo.symbolName} at armed stake ($${armedModeNextStake.toFixed(2)})` : virtualCountSwitchedToReal ? `Switched to REAL ACCOUNT! Opening next trade immediately at 59s on ${lockedInfo.symbolName} starting with DEFAULT BASE STAKE ($${(p.stake ?? 0.35).toFixed(2)})` : isVirtual ? `Opening next virtual trade immediately at 59s ($${nextStakeToExecute.toFixed(2)})` : `Opening Martingale Step ${nextStep} immediately at 59s ($${nextStakeToExecute.toFixed(2)} stake | ${recoveryModeText})`}...`
          );

          const stoppedStdByTpSl = !isVirtualRecord(resolvedFinishedTrade) ? checkTakeProfitAndStopLoss(resolvedSnapshot) : false;
          if (!stoppedStdByTpSl && isAutoTradingRef.current && selectedStrategyRef.current.id === 'smc_structure_confluence' && !isPausedAwaitingSignalRef.current) {
            if (secondInCandle >= 58) {
              pending59sReentryMarketsRef.current.add(tradeSymbol);
              setTimeout(() => {
                pending59sReentryMarketsRef.current.delete(tradeSymbol);
                if (!isAutoTradingRef.current || selectedStrategyRef.current.id !== 'smc_structure_confluence' || isPausedAwaitingSignalRef.current) return;
                if (checkTakeProfitAndStopLoss(tradeRecordsRef.current)) return;
                if (activeTradeRef.current || activeTradesRef.current.size > 0 || isExecutingTradeRef.current || isTradePendingRef.current) return;
                marketPendingBreaksRef.current[tradeSymbol] = null;
                if (tradeSymbol === paramsRef.current.symbol) pendingStructureBreakRef.current = null;
                const curSec = Math.floor(Date.now() / 1000);
                const wallEpoch = curSec - (curSec % 60);
                lastExecutedCandleEpochRef.current = wallEpoch;
                marketLastExecutedCandleEpochRef.current[tradeSymbol] = wallEpoch;
                const smcNow = tradeSymbol === paramsRef.current.symbol ? latestSmcResultRef.current : marketSmcRef.current[tradeSymbol];
                const trendDir = smcNow?.currentTrend === 'BEARISH' ? 'PUT' : (smcNow?.currentTrend === 'BULLISH' ? 'CALL' : null);
                const chosenType: 'CALL' | 'PUT' = trendDir || tradeDir || lastTradeDirectionRef.current || 'CALL';
                const nextStakeNow = calculateCurrentStake();
                const targetDef = VOLATILITY_MARKETS.find((m) => m.symbol === tradeSymbol) || { name: lockedInfo.symbolName, shortName: tradeSymbol };
                setBotStatusMessage(
                  `[${targetDef.shortName} 59s Re-Entry]: Loss settled at 59s → Opening next Martingale trade immediately (${chosenType} @ $${nextStakeNow.toFixed(2)})...`
                );
                executeTradeRef.current(chosenType, nextStakeNow, undefined, tradeSymbol, targetDef.name);
              }, 0);
            }
          }
          return;
        }
        }
      }

      // Check Risk Management: User-defined Take Profit and Stop Loss triggers on settled contracts (real/demo account trades only)
      if (!isVirtualRecord(resolvedFinishedTrade)) {
        checkTakeProfitAndStopLoss(resolvedSnapshot);
      }
    },
    [account, checkTakeProfitAndStopLoss, calculateCurrentStake, getSettledAccountBalanceRef]
  );

  // Settle active trade at exactly 59 seconds using entry barrier comparison
  const settleOpenTrade = useCallback((targetTrade?: TradeRecord) => {
    const openTrade =
      targetTrade ||
      activeTradeRef.current ||
      Array.from(activeTradesRef.current.values()).find((t) => t.status === 'open') ||
      tradeRecordsRef.current.find((t) => t.status === 'open');
    if (!openTrade || openTrade.status !== 'open') return;

    const p = paramsRef.current;
    const isVirtualSystemActive = Boolean(
      p.autopilotEnabled ||
      p.virtualHookEnabled ||
      p.virtualShiftEnabled ||
      p.virtualSwitchEnabled ||
      p.virtualCountEnabled ||
      (p.inInterModeEnabled && p.inInterModeVirtualCountEnabled)
    );
    const isVirtual = isVirtualSystemActive && isTradeRecordVirtual(openTrade);
    const contractIdNum = Number(openTrade.contractId);

    if (isVirtual && settlingVirtualContractsRef.current.has(contractIdNum)) {
      return;
    }

    const tradeSymbol = openTrade.symbol || p.symbol;
    const mDef = VOLATILITY_MARKETS.find((m) => m.symbol === tradeSymbol);
    const tradeSymbolName = openTrade.symbolName || mDef?.name || tradeSymbol;
    const fallbackBasePrice = mDef?.basePrice ?? 100;
    const symCandles = tradeSymbol === p.symbol ? candlesRef.current : marketCandlesRef.current[tradeSymbol];
    const latestCandleClose = symCandles && symCandles.length > 0 ? symCandles[symCandles.length - 1].close : undefined;
    const cachedQuote =
      tradeSymbol === p.symbol && ticksRef.current.length > 0
        ? ticksRef.current[ticksRef.current.length - 1].quote
        : marketTicksRef.current[tradeSymbol]?.quote;
    const lastQuote = cachedQuote ?? latestCandleClose ?? fallbackBasePrice;

    const entryBarrier =
      openTrade.entrySpot !== undefined && !isNaN(openTrade.entrySpot)
        ? openTrade.entrySpot
        : openTrade.entryBarrier !== undefined && !isNaN(Number(openTrade.entryBarrier))
        ? Number(openTrade.entryBarrier)
        : lastQuote;

    const finalizeSettlement = (resolvedQuote: number) => {
      const currentQuote = resolvedQuote;

      // Determine win/loss by comparing current exit price against entry barrier (equal price is NOT a win on Rise/Fall)
      const cType = (openTrade.contractType || '').toUpperCase();
      let won = false;
      if (cType === 'CALL' || cType === 'CALLE' || cType === 'RISE' || cType === 'HIGHER') {
        won = currentQuote > entryBarrier;
      } else if (cType === 'PUT' || cType === 'PUTE' || cType === 'FALL' || cType === 'LOWER') {
        won = currentQuote < entryBarrier;
      } else if (cType === 'DIGITEVEN') {
        const lastDigit = parseInt(formatSpotPrice(currentQuote, tradeSymbol).slice(-1), 10);
        won = lastDigit % 2 === 0;
      } else if (cType === 'DIGITODD') {
        const lastDigit = parseInt(formatSpotPrice(currentQuote, tradeSymbol).slice(-1), 10);
        won = lastDigit % 2 !== 0;
      } else {
        won = currentQuote > entryBarrier;
      }

      const purchasePrice = openTrade.stake;
      const potentialPayout = openTrade.payout > 0
        ? openTrade.payout
        : Number((purchasePrice * 1.84).toFixed(2));
      const profit = won ? Number((potentialPayout - purchasePrice).toFixed(2)) : -purchasePrice;
      const formattedExitBarrier = formatSpotPrice(currentQuote, tradeSymbol);
      const formattedEntryBarrier = openTrade.entryBarrier || formatSpotPrice(entryBarrier, tradeSymbol);

      openTrade.status = won ? 'won' : 'lost';
      openTrade.profit = profit;
      openTrade.exitSpot = currentQuote;
      openTrade.exitBarrier = formattedExitBarrier;
      openTrade.settleTimeRemaining = 0;
      openTrade.settleTriggered = true;
      openTrade.isVirtualTrade = isVirtual;

      const finishedRecord: TradeRecord = {
        ...openTrade,
        id: isVirtual && openTrade.id && openTrade.id.startsWith('VIRTUAL-')
          ? openTrade.id
          : (isVirtual ? `VIRTUAL-${openTrade.contractId}` : String(openTrade.contractId)),
        symbol: tradeSymbol,
        symbolName: tradeSymbolName,
        payout: potentialPayout,
        profit,
        status: won ? 'won' : 'lost',
        sellTime: Date.now(),
        entrySpot: entryBarrier,
        entryBarrier: formattedEntryBarrier,
        exitSpot: currentQuote,
        exitBarrier: formattedExitBarrier,
        settleTimeRemaining: 0,
        settleTriggered: true,
        isVirtualTrade: isVirtual,
      };

      const hasSpecificIdentity = Boolean(
        openTrade.id || (openTrade.contractId && !isNaN(Number(openTrade.contractId)))
      );
      const matchesRecord = (t: TradeRecord) => {
        if (openTrade.id && t.id === openTrade.id) return true;
        if (openTrade.contractId && Number(t.contractId) === Number(openTrade.contractId)) return true;
        return !hasSpecificIdentity && t.symbol === tradeSymbol && t.status === 'open';
      };

      if (openTrade.symbol) {
        activeTradesRef.current.delete(openTrade.symbol);
      }
      for (const [sym, t] of activeTradesRef.current.entries()) {
        if (matchesRecord(t)) {
          activeTradesRef.current.delete(sym);
        }
      }
      const remainingActive = Array.from(activeTradesRef.current.values());
      setActiveTrades(remainingActive);
      activeTradeRef.current = remainingActive.length > 0 ? remainingActive[0] : null;
      if (remainingActive.length === 0) {
        setActiveTradeCountdown(0);
        autoRecoveryStorage.clearActiveTrade();
        autoRecoveryStorage.saveActiveTrades([]);
      } else {
        autoRecoveryStorage.saveActiveTrade(remainingActive[0]);
        autoRecoveryStorage.saveActiveTrades(remainingActive);
      }

      // Immediately and unconditionally update both tradeRecordsRef and React state setTradeRecords
      setTradeRecords((prev) => {
        const idx = prev.findIndex(matchesRecord);
        let updated: TradeRecord[];
        if (idx >= 0) {
          updated = [...prev];
          updated[idx] = finishedRecord;
        } else {
          updated = [finishedRecord, ...prev];
        }
        autoRecoveryStorage.saveTradeRecords(updated);
        tradeRecordsRef.current = updated;
        return updated;
      });

      tradeRecordsRef.current = tradeRecordsRef.current.map((t) =>
        matchesRecord(t) ? finishedRecord : t
      );
      isExecutingTradeRef.current = false;
      isTradePendingRef.current = false;
      setIsTradePending(false);

      const shouldAwaitDerivSettlement = Boolean(
        !isVirtual &&
        !derivWs.getIsSimulated() &&
        contractIdNum &&
        !isNaN(contractIdNum) &&
        contractIdNum > 0 &&
        !derivOfficialSettledIdsRef.current.has(contractIdNum)
      );

      if (shouldAwaitDerivSettlement) {
        pendingBrokerSettlementRef.current.set(contractIdNum, {
          symbol: tradeSymbol,
          expiresAt: Date.now() + 12000,
        });
        setTimeout(() => {
          if (pendingBrokerSettlementRef.current.delete(contractIdNum)) {
            triggerPostSettlementExecutionRef.current(tradeSymbol);
          }
        }, 12000);
      }

      handleTradeCompleted(finishedRecord, false);

      // If virtual trade, skip Deriv broker verification because contract is settled locally against live market feed
      if (isVirtual) {
        return;
      }

      // Immediately check WebSocket and verify that particular contract on Deriv
      if (contractIdNum && !isNaN(contractIdNum)) {
        [0, 700, 1500, 2500, 3800, 5200, 7000, 9000].forEach((delayMs) => {
          setTimeout(() => {
            if (!derivOfficialSettledIdsRef.current.has(contractIdNum)) {
              derivWs.requestContractStatus(contractIdNum);
            }
          }, delayMs);
        });

        // Poll official exit barrier and outcome from Deriv until settled (up to 10 attempts)
        (async () => {
          try {
            const activeSession = sessionAuthRef.current;
            const tokenToUse = activeSession?.token || autoRecoveryStorage.loadActiveSession()?.token;
            if (!tokenToUse) return;

            for (let attempt = 0; attempt < 10; attempt++) {
              if (derivOfficialSettledIdsRef.current.has(contractIdNum)) {
                break;
              }
              const res = await fetch('/api/contract/details', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  token: tokenToUse,
                  contractId: contractIdNum,
                  accountId: accountRef.current?.loginid || account?.loginid,
                  appId: accountRef.current?.appId || appId,
                }),
              });
              if (res.ok) {
                const details = await res.json();
                if (details && details.contract_id) {
                  const officialExitBarrier = details.exit_barrier || (details.exit_tick !== undefined ? String(details.exit_tick) : undefined);
                  const officialEntryBarrier = details.entry_barrier || details.barrier || (details.entry_spot !== undefined ? String(details.entry_spot) : undefined);
                  const officialStatus = details.status === 'won' || details.status === 'lost' ? details.status : undefined;
                  const parsedOfficialPayout = details.payout !== undefined && details.payout !== null && !isNaN(Number(details.payout))
                    ? Number(details.payout)
                    : (Number(openTrade.payout) || 0);
                  const parsedOfficialProfit = details.profit !== undefined && details.profit !== null && details.profit !== '' && !isNaN(Number(details.profit))
                    ? Number(details.profit)
                    : undefined;
                  const parsedOfficialSell = details.sell_price !== undefined && details.sell_price !== null && details.sell_price !== '' && !isNaN(Number(details.sell_price))
                    ? Number(details.sell_price)
                    : undefined;
                  const parsedOfficialBuy = details.buy_price !== undefined && details.buy_price !== null && details.buy_price !== '' && !isNaN(Number(details.buy_price))
                    ? Number(details.buy_price)
                    : (Number(openTrade.stake) || 0);
                  const safeOfficialProfit = (() => {
                    const effectiveStatus = officialStatus || (won ? 'won' : 'lost');
                    if (effectiveStatus === 'won') {
                      if (parsedOfficialProfit !== undefined && parsedOfficialProfit > 0) return parsedOfficialProfit;
                      if (parsedOfficialSell !== undefined && parsedOfficialBuy > 0 && parsedOfficialSell > parsedOfficialBuy) {
                        return Number((parsedOfficialSell - parsedOfficialBuy).toFixed(2));
                      }
                      if (parsedOfficialPayout > parsedOfficialBuy && parsedOfficialBuy > 0) {
                        return Number((parsedOfficialPayout - parsedOfficialBuy).toFixed(2));
                      }
                      return Number((potentialPayout - openTrade.stake).toFixed(2));
                    }
                    return parsedOfficialProfit !== undefined && parsedOfficialProfit < 0
                      ? parsedOfficialProfit
                      : -Number(openTrade.stake);
                  })();

                  if (officialStatus) {
                    handleTradeCompletedRef.current({
                      id: String(contractIdNum),
                      contractId: contractIdNum,
                      symbol: details.symbol || tradeSymbol,
                      symbolName: details.display_name || tradeSymbolName,
                      contractType: openTrade.contractType,
                      stake: Number(openTrade.stake) || 0,
                      payout: parsedOfficialPayout,
                      profit: safeOfficialProfit,
                      status: officialStatus,
                      purchaseTime: openTrade.purchaseTime,
                      sellTime: Date.now(),
                      entrySpot: details.entry_spot ?? entryBarrier,
                      exitSpot: details.exit_tick ?? currentQuote,
                      entryBarrier: officialEntryBarrier || openTrade.entryBarrier,
                      exitBarrier: officialExitBarrier,
                    }, true);
                    break;
                  }

                  if (officialExitBarrier && details.is_expired === 1) {
                    handleTradeCompletedRef.current({
                      id: String(contractIdNum),
                      contractId: contractIdNum,
                      symbol: details.symbol || tradeSymbol,
                      symbolName: details.display_name || tradeSymbolName,
                      contractType: openTrade.contractType,
                      stake: Number(openTrade.stake) || 0,
                      payout: parsedOfficialPayout,
                      profit: safeOfficialProfit,
                      status: won ? 'won' : 'lost',
                      purchaseTime: openTrade.purchaseTime,
                      sellTime: Date.now(),
                      entrySpot: details.entry_spot ?? entryBarrier,
                      exitSpot: details.exit_tick ?? currentQuote,
                      entryBarrier: officialEntryBarrier || openTrade.entryBarrier,
                      exitBarrier: officialExitBarrier,
                    }, true);
                    break;
                  }
                }
              }

              if (attempt < 9 && !derivOfficialSettledIdsRef.current.has(contractIdNum)) {
                await new Promise((r) => setTimeout(r, 750));
              }
            }
          } catch (fetchErr) {
            console.warn('Official exit barrier check error:', fetchErr);
          }
        })();
      }
    };

    const lastTickAt = marketTickReceivedAtRef.current[tradeSymbol] || 0;
    const tickAgeMs = lastTickAt > 0 ? (Date.now() - lastTickAt) : Infinity;

    // For virtual trades, guarantee a live exit spot before deciding WON vs LOST (allow 4.5s for 2-second Volatility indices so :59s settles synchronously)
    if (isVirtual && (!cachedQuote || !lastTickAt || tickAgeMs > 4500)) {
      settlingVirtualContractsRef.current.add(contractIdNum);
      pendingBrokerSettlementRef.current.set(contractIdNum, {
        symbol: tradeSymbol,
        expiresAt: Date.now() + 4500,
      });

      (async () => {
        try {
          const freshSpot = await derivWs.fetchLiveSpot(tradeSymbol);
          let resolvedExit = freshSpot;
          if (resolvedExit !== null && !isNaN(resolvedExit)) {
            const liveTick: MarketTick = {
              epoch: Math.floor(Date.now() / 1000),
              quote: resolvedExit,
              symbol: tradeSymbol,
            };
            marketTicksRef.current[tradeSymbol] = liveTick;
            marketTickReceivedAtRef.current[tradeSymbol] = Date.now();
            if (tradeSymbol === paramsRef.current.symbol) {
              setTicks((prev) => {
                const updated = [...prev, liveTick];
                return updated.length > 50 ? updated.slice(-50) : updated;
              });
            }
          } else {
            resolvedExit = cachedQuote ?? latestCandleClose ?? entryBarrier;
          }
          pendingBrokerSettlementRef.current.delete(contractIdNum);
          settlingVirtualContractsRef.current.delete(contractIdNum);
          finalizeSettlement(resolvedExit);
          setTimeout(() => {
            triggerPostSettlementExecutionRef.current(tradeSymbol);
          }, 0);
        } finally {
          settlingVirtualContractsRef.current.delete(contractIdNum);
          pendingBrokerSettlementRef.current.delete(contractIdNum);
        }
      })();
      return;
    }

    finalizeSettlement(cachedQuote ?? latestCandleClose ?? entryBarrier);
  }, [handleTradeCompleted, appId, account]);

  // Check and execute trade ONLY when a valid Break of Structure (BOS) or Change of Character (CHoCH) break occurs and candle timer reaches 59 seconds
  const checkAndExecuteSmcBreak = useCallback(
    (smcInput?: SmcAnalysisResult | null) => {
      if (!isAutoTradingRef.current) return;
      if (selectedStrategyRef.current.id !== 'smc_structure_confluence') return;

      const isIndiv = !paramsRef.current.autopilotEnabled && individualMultiMarketEnabledRef.current;

      const nowSecCheck = Math.floor(Date.now() / 1000);

      const isTradeRunningOnSymbol = (sym: string): boolean => {
        if (pending59sReentryMarketsRef.current.has(sym)) return true;
        const activeInMap = activeTradesRef.current.get(sym);
        const openInRecords = tradeRecordsRef.current.find((t) => t.symbol === sym && t.status === 'open');
        const openTrade = openInRecords || (activeInMap?.status === 'open' ? activeInMap : null);

        if (openTrade && openTrade.status === 'open') {
          if (nowSecCheck >= getTradeTargetSettleSec(openTrade)) {
            settleOpenTrade(openTrade);
            return false;
          }
          return true;
        }
        if (activeTradeRef.current && activeTradeRef.current.symbol === sym && activeTradeRef.current.status === 'open') {
          if (nowSecCheck >= getTradeTargetSettleSec(activeTradeRef.current)) {
            settleOpenTrade(activeTradeRef.current);
            return false;
          }
          return true;
        }
        if (executingMarketsRef.current.has(sym)) return true;
        return false;
      };

      const getRunningTradesCount = (): number => {
        const runningSyms = new Set<string>();
        for (const [sym, t] of activeTradesRef.current.entries()) {
          if (t.status === 'open') {
            if (nowSecCheck >= getTradeTargetSettleSec(t)) {
              settleOpenTrade(t);
            } else {
              runningSyms.add(sym);
            }
          }
        }
        for (const t of tradeRecordsRef.current) {
          if (t.symbol && t.status === 'open' && !runningSyms.has(t.symbol)) {
            if (nowSecCheck >= getTradeTargetSettleSec(t)) {
              settleOpenTrade(t);
            } else {
              runningSyms.add(t.symbol);
            }
          }
        }
        for (const sym of executingMarketsRef.current) {
          runningSyms.add(sym);
        }
        for (const sym of pending59sReentryMarketsRef.current) {
          runningSyms.add(sym);
        }
        return runningSyms.size;
      };

      if (!isIndiv && (getRunningTradesCount() > 0 || isExecutingTradeRef.current || isTradePendingRef.current)) return;

      const nowSec = Math.floor(Date.now() / 1000);
      const secondInCandle = nowSec % 60;
      const wallCandleEpoch = nowSec - secondInCandle;
      const primaryLatestCandleEpoch =
        candlesRef.current.length > 0 ? candlesRef.current[candlesRef.current.length - 1].epoch : wallCandleEpoch;

      // When waiting for a new signal after a win or Post-Martingale pause in global mode, do not evaluate candles until minNextSignalCandleEpoch is reached
      if (!isIndiv && minNextSignalCandleEpochRef.current > 0 && Math.max(primaryLatestCandleEpoch, wallCandleEpoch) < minNextSignalCandleEpochRef.current) {
        return;
      }

      // Prevent arming or executing if we already executed a trade on this 59s candle in global mode
      if (!isIndiv && lastExecutedCandleEpochRef.current === wallCandleEpoch) {
        return;
      }

      // Determine symbols to scan (individual multi-market, global multi-market, or single-market)
      const isMulti = multiMarketEnabledRef.current;
      const pauseLimitForScan = Math.max(1, paramsRef.current.pauseLossThreshold ?? 2);
      let symbolsToScan: string[] = [];

      // Check if we are currently locked to a market during an active, incomplete Post-Martingale cycle:
      const activeLockedMarket = recoveryLockedMarketRef.current;
      const isLockedInPostMartingale = Boolean(
        activeLockedMarket &&
        !isPausedAwaitingSignalRef.current
      );

      if (isLockedInPostMartingale && activeLockedMarket) {
        // Active Post-Martingale cycle in progress on this market!
        // MUST STAY on this market until Post-Martingale completes or wins!
        symbolsToScan = [activeLockedMarket.symbol];
      } else if (isIndiv) {
        symbolsToScan = selectedMarketsRef.current.length > 0 ? selectedMarketsRef.current : [paramsRef.current.symbol];
      } else if (isMulti) {
        symbolsToScan = selectedMarketsRef.current.length > 0 ? selectedMarketsRef.current : [paramsRef.current.symbol];
      } else {
        symbolsToScan = [paramsRef.current.symbol];
      }

      const allRecoveringSyms: Set<string> = isIndiv
        ? new Set(
            Object.values(marketMartingaleStatesRef.current)
              .filter((m) => m && (m.currentMartingaleStep > 0 || (m.cycleLossCount || 0) > 0))
              .map((m) => m.symbol)
          )
        : new Set<string>();

      const activeNextCandleMartingaleSyms: Set<string> = isIndiv
        ? new Set(
            Object.values(marketMartingaleStatesRef.current)
              .filter((m) => m && (m.currentMartingaleStep > 0 || (m.cycleLossCount || 0) > 0) && !m.isPausedAwaitingSignal && (m.cycleLossCount || 0) < pauseLimitForScan)
              .map((m) => m.symbol)
          )
        : new Set<string>();

      // STRICT 59-SECOND EXECUTION GATE:
      // During 00s..58s, ONLY scan & arm forming BOS/CHoCH breakouts (never execute before 59s).
      if (secondInCandle < 59) {
        const secTo59 = 59 - secondInCandle;

        if (isLockedInPostMartingale && activeLockedMarket && !isTradeRunningOnSymbol(activeLockedMarket.symbol)) {
          const lockedDef = VOLATILITY_MARKETS.find((m) => m.symbol === activeLockedMarket.symbol) || {
            shortName: activeLockedMarket.symbol,
          };
          setBotStatusMessage(
            `[${lockedDef.shortName} Recovery Queued]: Next Post-Martingale attempt waiting for Candle 59s (in ${secTo59}s)...`
          );
          return;
        }

        for (const sym of symbolsToScan) {
          const existingPending =
            marketPendingBreaksRef.current[sym] ||
            (sym === paramsRef.current.symbol ? pendingStructureBreakRef.current : null);

          if (existingPending) {
            const minSig = isIndiv
              ? (marketMinNextSignalCandleEpochRef.current[sym] || autoTraderStartCandleEpochRef.current || 0)
              : (minNextSignalCandleEpochRef.current || 0);
            if ((minSig > 0 && existingPending.candleEpoch < minSig) || (wallCandleEpoch - existingPending.candleEpoch > 60)) {
              marketPendingBreaksRef.current[sym] = null;
              if (sym === paramsRef.current.symbol) pendingStructureBreakRef.current = null;
            } else {
              continue;
            }
          }

          if (isIndiv && marketMartingaleStatesRef.current[sym]?.isPausedAwaitingSignal === false && activeNextCandleMartingaleSyms.has(sym)) {
            continue;
          }

          const candlesList = sym === paramsRef.current.symbol ? candlesRef.current : marketCandlesRef.current[sym];
          if (!candlesList || candlesList.length < 5) continue;
          const latestCandle = candlesList[candlesList.length - 1];
          const closedCandle = candlesList[candlesList.length - 2];
          const latestCandleEpoch = latestCandle.epoch;

          if (isIndiv) {
            if (isTradeRunningOnSymbol(sym)) continue;
            if (marketLastExecutedCandleEpochRef.current[sym] === wallCandleEpoch) continue;
          } else {
            if (isTradeRunningOnSymbol(sym)) continue;
            if (lastExecutedCandleEpochRef.current === wallCandleEpoch) continue;
          }

          const smc =
            (sym === paramsRef.current.symbol ? (smcInput || latestSmcResultRef.current) : marketSmcRef.current[sym]) ||
            (candlesList.length >= 10 ? calculateSMC(candlesList, smcConfigRef.current) : null);
          if (!smc) continue;

          const currentQuote =
            sym === paramsRef.current.symbol && ticksRef.current.length > 0
              ? ticksRef.current[ticksRef.current.length - 1].quote
              : (marketTicksRef.current[sym]?.quote ?? latestCandle.close);

          const minSignalEpoch = isIndiv
            ? Math.max(autoTraderStartCandleEpochRef.current, marketMinNextSignalCandleEpochRef.current[sym] || 0)
            : Math.max(autoTraderStartCandleEpochRef.current, minNextSignalCandleEpochRef.current);

          const mState = isIndiv ? marketMartingaleStatesRef.current[sym] : null;
          const validStructures = (smc.structures || []).filter((s) => {
            if (s.type !== 'BOS' && s.type !== 'CHoCH') return false;
            if (s.direction !== 'bullish' && s.direction !== 'bearish') return false;
            if (tradedStructureIdsRef.current.has(s.id)) return false;

            const isCurrentOrJustClosed =
              s.breakTime === latestCandleEpoch ||
              s.breakTime === wallCandleEpoch ||
              (closedCandle.epoch >= wallCandleEpoch - 60 && s.breakTime === closedCandle.epoch);
            if (!isCurrentOrJustClosed) return false;

            if (minSignalEpoch > 0 && s.breakTime < minSignalEpoch) return false;
            if (isIndiv) {
              if (mState?.isPausedAwaitingSignal) {
                const minAllowed = marketMinNextSignalCandleEpochRef.current[sym] || autoTraderStartCandleEpochRef.current || 0;
                if (minAllowed > 0 && s.breakTime < minAllowed) return false;
              }
            } else if (isPausedAwaitingSignalRef.current) {
              const minAllowed = minNextSignalCandleEpochRef.current || autoTraderStartCandleEpochRef.current || 0;
              if (minAllowed > 0 && s.breakTime < minAllowed) return false;
            }
            return true;
          });

          const mDef = VOLATILITY_MARKETS.find((m) => m.symbol === sym) || { name: sym, shortName: sym };
          let formingBreak: {
            id: string;
            type: 'BOS' | 'CHoCH';
            direction: 'bullish' | 'bearish';
            level: number;
            breakTime: number;
          } | null = null;

          const detectedStruct =
            validStructures.find((s) => s.breakTime === latestCandleEpoch || s.breakTime === wallCandleEpoch) ||
            validStructures[validStructures.length - 1];
          if (detectedStruct) {
            formingBreak = {
              id: detectedStruct.id,
              type: detectedStruct.type,
              direction: detectedStruct.direction,
              level: detectedStruct.level,
              breakTime: wallCandleEpoch,
            };
          }

          const pauseMinSig = isIndiv ? (marketMinNextSignalCandleEpochRef.current[sym] || 0) : minNextSignalCandleEpochRef.current;
          const isEligibleForLiveBreak = !pauseMinSig || wallCandleEpoch >= pauseMinSig;

          if (!formingBreak && smc.activeSwingHigh && typeof smc.activeSwingHigh.price === 'number' && currentQuote > smc.activeSwingHigh.price && isEligibleForLiveBreak) {
            const liveHighId = `live-break-high-${sym}-${smc.activeSwingHigh.time}-${smc.activeSwingHigh.price.toFixed(4)}`;
            const swingHighId = `${sym}-swing-high-${smc.activeSwingHigh.time}-${smc.activeSwingHigh.price.toFixed(4)}`;
            if (!tradedStructureIdsRef.current.has(liveHighId) && !tradedStructureIdsRef.current.has(swingHighId)) {
              const tag: 'BOS' | 'CHoCH' = smc.currentTrend === 'BEARISH' ? 'CHoCH' : 'BOS';
              formingBreak = {
                id: liveHighId,
                type: tag,
                direction: 'bullish',
                level: smc.activeSwingHigh.price,
                breakTime: wallCandleEpoch,
              };
            }
          }

          if (!formingBreak && smc.activeSwingLow && typeof smc.activeSwingLow.price === 'number' && currentQuote < smc.activeSwingLow.price && isEligibleForLiveBreak) {
            const liveLowId = `live-break-low-${sym}-${smc.activeSwingLow.time}-${smc.activeSwingLow.price.toFixed(4)}`;
            const swingLowId = `${sym}-swing-low-${smc.activeSwingLow.time}-${smc.activeSwingLow.price.toFixed(4)}`;
            if (!tradedStructureIdsRef.current.has(liveLowId) && !tradedStructureIdsRef.current.has(swingLowId)) {
              const tag: 'BOS' | 'CHoCH' = smc.currentTrend === 'BULLISH' ? 'CHoCH' : 'BOS';
              formingBreak = {
                id: liveLowId,
                type: tag,
                direction: 'bearish',
                level: smc.activeSwingLow.price,
                breakTime: wallCandleEpoch,
              };
            }
          }

          if (formingBreak) {
            const pendingObj = {
              id: formingBreak.id,
              type: formingBreak.type,
              direction: formingBreak.direction,
              level: formingBreak.level,
              candleEpoch: wallCandleEpoch,
              detectedTime: nowSec,
              symbol: sym,
              symbolName: mDef.name,
            };
            marketPendingBreaksRef.current[sym] = pendingObj;
            if (sym === paramsRef.current.symbol) {
              pendingStructureBreakRef.current = pendingObj;
            }
            setBotStatusMessage(
              `[${mDef.shortName} ${secondInCandle}s/60s]: ${formingBreak.type} (${formingBreak.direction.toUpperCase()} @ ${formingBreak.level.toFixed(2)}) detected. Waiting for Candle 59s (in ${secTo59}s)...`
            );
          }
        }
        return;
      }

      // === AT CANDLE 59 SECONDS (secondInCandle >= 59) ===
      // Priority 0a: 59s Execution for Locked Market during active Post-Martingale cycle:
      if (
        activeLockedMarket &&
        !isPausedAwaitingSignalRef.current
      ) {
        const lockedSym = activeLockedMarket.symbol;
        if (isTradeRunningOnSymbol(lockedSym)) return;
        if (lastExecutedCandleEpochRef.current !== wallCandleEpoch) {
          lastExecutedCandleEpochRef.current = wallCandleEpoch;
          marketLastExecutedCandleEpochRef.current[lockedSym] = wallCandleEpoch;
          marketPendingBreaksRef.current[lockedSym] = null;
          if (lockedSym === paramsRef.current.symbol) pendingStructureBreakRef.current = null;
          delete deferredSmcReentryRef.current[lockedSym];

          const mDef = VOLATILITY_MARKETS.find((m) => m.symbol === lockedSym) || {
            name: activeLockedMarket.symbolName || lockedSym,
            shortName: lockedSym,
          };
          const smc = lockedSym === paramsRef.current.symbol
            ? (smcInput || latestSmcResultRef.current)
            : marketSmcRef.current[lockedSym];
          const trendDir = smc?.currentTrend === 'BEARISH' ? 'PUT' : (smc?.currentTrend === 'BULLISH' ? 'CALL' : null);
          const chosenType: 'CALL' | 'PUT' = trendDir || lastTradeDirectionRef.current || 'CALL';
          const currentStake = isIndiv
            ? calculateCurrentStake(undefined, undefined, lockedSym)
            : calculateCurrentStake();
          const attemptNum = cycleLossCountRef.current + 1;
          const maxAttempts = pauseLimitForScan;

          const isVirtual = paramsRef.current.autopilotEnabled
            ? autopilotIsVirtualRef.current
            : Boolean(
                (paramsRef.current.virtualCountEnabled && isInVirtualCountRef.current) ||
                (paramsRef.current.inInterModeEnabled && paramsRef.current.inInterModeVirtualCountEnabled && isInModeShiftVirtualRef.current && currentModeRef.current >= 1) ||
                (paramsRef.current.virtualHookEnabled && isInVirtualHookRef.current) ||
                (paramsRef.current.virtualShiftEnabled && isInVirtualShiftRef.current) ||
                (paramsRef.current.virtualSwitchEnabled && isInVirtualSwitchRef.current)
              );

          setBotStatusMessage(
            `[${mDef.shortName} 59s Entry]: Post-Martingale attempt ${attemptNum}/${maxAttempts} executing at 59s (1-min ${chosenType} @ $${currentStake.toFixed(2)}${isVirtual ? ' [Virtual Flat Stake]' : ''}). Settles at 59s...`
          );
          executeTrade(chosenType, currentStake, undefined, lockedSym, mDef.name);
          return;
        }
      }

      // Priority 0b: 59s Martingale Execution for Individual Multi-Market:
      if (isIndiv) {
        const maxConcurrent = Math.max(1, paramsRef.current.maxConcurrentTrades || 1);
        const pauseLimit = Math.max(1, paramsRef.current.pauseLossThreshold ?? 2);
        for (const sym of symbolsToScan) {
          const currentActiveCount = getRunningTradesCount();
          if (currentActiveCount >= maxConcurrent) break;

          if (isTradeRunningOnSymbol(sym)) continue;
          if (marketLastExecutedCandleEpochRef.current[sym] === wallCandleEpoch) continue;

          const mState = marketMartingaleStatesRef.current[sym];
          if (
            mState &&
            (mState.currentMartingaleStep > 0 || (mState.cycleLossCount || 0) > 0) &&
            !mState.isPausedAwaitingSignal &&
            (mState.cycleLossCount || 0) < pauseLimit
          ) {
            marketLastExecutedCandleEpochRef.current[sym] = wallCandleEpoch;
            marketPendingBreaksRef.current[sym] = null;
            if (sym === paramsRef.current.symbol) pendingStructureBreakRef.current = null;
            delete deferredSmcReentryRef.current[sym];

            const mDef = VOLATILITY_MARKETS.find((m) => m.symbol === sym) || {
              name: sym,
              shortName: sym,
            };
            const smc = sym === paramsRef.current.symbol
              ? (smcInput || latestSmcResultRef.current)
              : marketSmcRef.current[sym];
            const trendDir = smc?.currentTrend === 'BEARISH' ? 'PUT' : (smc?.currentTrend === 'BULLISH' ? 'CALL' : null);
            const chosenType: 'CALL' | 'PUT' = trendDir || mState.lastTradeDirection || lastTradeDirectionRef.current || 'CALL';
            const currentStake = calculateCurrentStake(undefined, undefined, sym);
            const attemptNum = (mState.cycleLossCount || 0) + 1;
            const maxAttempts = pauseLimit;

            setBotStatusMessage(
              `[${mDef.shortName} 59s Entry]: Independent Martingale attempt ${attemptNum}/${maxAttempts} executing at 59s (1-min ${chosenType} @ $${currentStake.toFixed(2)})...`
            );
            executeTrade(chosenType, currentStake, undefined, sym, mDef.name);
          } else if (
            paramsRef.current.pauseTradeEnabled !== false &&
            mState &&
            (mState.currentMartingaleStep > 0 || (mState.cycleLossCount || 0) > 0) &&
            ((mState.cycleLossCount || 0) >= pauseLimit || mState.isPausedAwaitingSignal)
          ) {
            if (!mState.isPausedAwaitingSignal) {
              const updated = { ...mState, isPausedAwaitingSignal: true };
              marketMartingaleStatesRef.current[sym] = updated;
              setMarketMartingaleStates((prev) => ({ ...prev, [sym]: updated }));
              autoRecoveryStorage.saveMarketMartingaleStates(marketMartingaleStatesRef.current);
            }
          }
        }
      }

      // Priority 0c: Any deferred re-entry queued from a late Case 1 broker correction waits until 59s:
      for (const sym of symbolsToScan) {
        const deferred = deferredSmcReentryRef.current[sym];
        if (!deferred) continue;
        delete deferredSmcReentryRef.current[sym];
        if ((Date.now() - deferred.createdAt) >= 90000) continue;
        if (isPausedAwaitingSignalRef.current) continue;
        if (isIndiv && marketMartingaleStatesRef.current[sym]?.isPausedAwaitingSignal) continue;
        if (isTradeRunningOnSymbol(sym)) continue;
        if (isIndiv && marketLastExecutedCandleEpochRef.current[sym] === wallCandleEpoch) continue;
        if (!isIndiv && lastExecutedCandleEpochRef.current === wallCandleEpoch) continue;
        if (checkTakeProfitAndStopLoss(tradeRecordsRef.current)) return;

        marketLastExecutedCandleEpochRef.current[sym] = wallCandleEpoch;
        if (!isIndiv) lastExecutedCandleEpochRef.current = wallCandleEpoch;
        marketPendingBreaksRef.current[sym] = null;
        if (sym === paramsRef.current.symbol) pendingStructureBreakRef.current = null;
        const smcNow = sym === paramsRef.current.symbol ? latestSmcResultRef.current : marketSmcRef.current[sym];
        const trendDir = smcNow?.currentTrend === 'BEARISH' ? 'PUT' : (smcNow?.currentTrend === 'BULLISH' ? 'CALL' : null);
        const chosenType: 'CALL' | 'PUT' = trendDir || deferred.direction || lastTradeDirectionRef.current || 'CALL';
        const nextStakeNow = isIndiv ? calculateCurrentStake(undefined, undefined, sym) : calculateCurrentStake();
        const targetDef = VOLATILITY_MARKETS.find((m) => m.symbol === sym) || { name: deferred.symbolName, shortName: sym };
        setBotStatusMessage(
          `[${targetDef.shortName} 59s Re-Entry]: Loss confirmed → Opening next trade at 59s (${chosenType} @ $${nextStakeNow.toFixed(2)})...`
        );
        executeTrade(chosenType, nextStakeNow, undefined, sym, targetDef.name);
        if (!isIndiv) return;
      }

      const unfulfilledMartingales = isIndiv
        ? Array.from(activeNextCandleMartingaleSyms).filter(
            (s) => !isTradeRunningOnSymbol(s)
          ).length
        : 0;

      // Step 1 (at 59s): Check armed breaks and execute IMMEDIATELY at 59s
      for (const sym of symbolsToScan) {
        const candlesList = sym === paramsRef.current.symbol ? candlesRef.current : marketCandlesRef.current[sym];
        if (!candlesList || candlesList.length < 2) continue;
        const latestCandle = candlesList[candlesList.length - 1];
        const latestCandleEpoch = latestCandle.epoch;

        if (isIndiv) {
          const maxConcurrent = Math.max(1, paramsRef.current.maxConcurrentTrades || 1);
          const currentActiveCount = getRunningTradesCount();
          if (currentActiveCount >= maxConcurrent) break;

          const isSymRecovering = Boolean(allRecoveringSyms.has(sym));
          if (!activeNextCandleMartingaleSyms.has(sym) && !isSymRecovering && (currentActiveCount + unfulfilledMartingales) >= maxConcurrent) {
            continue;
          }

          if (isTradeRunningOnSymbol(sym)) continue;
          if (marketLastExecutedCandleEpochRef.current[sym] === wallCandleEpoch) continue;
        } else {
          if (isTradeRunningOnSymbol(sym)) continue;
          if (lastExecutedCandleEpochRef.current === wallCandleEpoch) continue;
        }

        const pending =
          marketPendingBreaksRef.current[sym] ||
          (sym === paramsRef.current.symbol ? pendingStructureBreakRef.current : null);
        if (!pending) continue;

        if (isIndiv) {
          const mState = marketMartingaleStatesRef.current[sym];
          const minSig = marketMinNextSignalCandleEpochRef.current[sym] || autoTraderStartCandleEpochRef.current || 0;
          if (mState?.isPausedAwaitingSignal && minSig > 0 && pending.candleEpoch < minSig) {
            marketPendingBreaksRef.current[sym] = null;
            if (sym === paramsRef.current.symbol) pendingStructureBreakRef.current = null;
            continue;
          }
        } else {
          const minSig = minNextSignalCandleEpochRef.current || 0;
          if (minSig > 0 && pending.candleEpoch < minSig) {
            marketPendingBreaksRef.current[sym] = null;
            if (sym === paramsRef.current.symbol) pendingStructureBreakRef.current = null;
            continue;
          }
        }

        // Discard stale pending breaks older than 1 candle
        if (wallCandleEpoch - pending.candleEpoch > 60) {
          marketPendingBreaksRef.current[sym] = null;
          if (sym === paramsRef.current.symbol) pendingStructureBreakRef.current = null;
          continue;
        }

        const mDef = VOLATILITY_MARKETS.find((m) => m.symbol === sym) || { name: sym, shortName: sym };
        const smc =
          (sym === paramsRef.current.symbol ? (smcInput || latestSmcResultRef.current) : marketSmcRef.current[sym]) ||
          (candlesList.length >= 10 ? calculateSMC(candlesList, smcConfigRef.current) : null);

        const currentQuote =
          sym === paramsRef.current.symbol && ticksRef.current.length > 0
            ? ticksRef.current[ticksRef.current.length - 1].quote
            : (marketTicksRef.current[sym]?.quote ?? latestCandle.close);

        const isBrokenAt59s =
          pending.direction === 'bullish'
            ? currentQuote > pending.level
            : currentQuote < pending.level;
        const matchingEvent = (smc?.structures || []).find(
          (s) =>
            (s.breakTime === pending.candleEpoch || s.breakTime === wallCandleEpoch || s.breakTime === latestCandleEpoch) &&
            s.direction === pending.direction &&
            !tradedStructureIdsRef.current.has(s.id)
        );

        if (isBrokenAt59s || matchingEvent) {
          if (isIndiv) {
            marketLastExecutedCandleEpochRef.current[sym] = wallCandleEpoch;
          } else {
            lastExecutedCandleEpochRef.current = wallCandleEpoch;
          }
          const chosenType: 'CALL' | 'PUT' = pending.direction === 'bullish' ? 'CALL' : 'PUT';
          const currentStake = isIndiv
            ? calculateCurrentStake(undefined, undefined, sym)
            : calculateCurrentStake();
          const breakId = matchingEvent?.id || pending.id;
          tradedStructureIdsRef.current.add(pending.id);
          tradedStructureIdsRef.current.add(breakId);
          marketPendingBreaksRef.current[sym] = null;
          if (sym === paramsRef.current.symbol) pendingStructureBreakRef.current = null;

          const smcExpiryMin = Math.max(1, Math.round(paramsRef.current.duration || 1));
          const smcSettleLabel = smcExpiryMin > 1 ? `${smcExpiryMin - 1}m 59s` : '59s';
          setBotStatusMessage(
            `[${mDef.shortName} 59s Execution]: ${pending.type} (${pending.direction.toUpperCase()} @ ${pending.level.toFixed(2)}) confirmed at 59s (${currentQuote.toFixed(2)})! Executing ${smcExpiryMin}-min ${chosenType} ($${currentStake.toFixed(2)}) now (settles at ${smcSettleLabel})...`
          );
          executeTrade(chosenType, currentStake, breakId, sym, mDef.name);
          if (!isIndiv) {
            return;
          }
          continue;
        } else {
          // Price wicked past level mid-candle but pulled back inside by 59s: clear armed state without burning the swing level
          marketPendingBreaksRef.current[sym] = null;
          if (sym === paramsRef.current.symbol) pendingStructureBreakRef.current = null;
          setBotStatusMessage(
            `[${mDef.shortName} 59s Check]: ${pending.type} wick rejected at 59s (${currentQuote.toFixed(2)} inside ${pending.level.toFixed(2)}). Waiting for next signal...`
          );
        }
      }

      // Step 2 (at 59s): Execute any fresh BOS/CHoCH break occurring right at 59s
      for (const sym of symbolsToScan) {
        const candlesList = sym === paramsRef.current.symbol ? candlesRef.current : marketCandlesRef.current[sym];
        if (!candlesList || candlesList.length < 5) continue;
        const latestCandle = candlesList[candlesList.length - 1];
        const closedCandle = candlesList[candlesList.length - 2];
        const latestCandleEpoch = latestCandle.epoch;

        if (isIndiv) {
          const maxConcurrent = Math.max(1, paramsRef.current.maxConcurrentTrades || 1);
          const currentActiveCount = getRunningTradesCount();
          if (currentActiveCount >= maxConcurrent) break;

          const isSymRecovering = Boolean(allRecoveringSyms.has(sym));
          if (!activeNextCandleMartingaleSyms.has(sym) && !isSymRecovering && (currentActiveCount + unfulfilledMartingales) >= maxConcurrent) {
            continue;
          }

          if (isTradeRunningOnSymbol(sym)) continue;
          if (marketLastExecutedCandleEpochRef.current[sym] === wallCandleEpoch) continue;
        } else {
          if (isTradeRunningOnSymbol(sym)) continue;
          if (lastExecutedCandleEpochRef.current === wallCandleEpoch) continue;
        }

        if (marketPendingBreaksRef.current[sym]) continue;

        const smc =
          (sym === paramsRef.current.symbol ? (smcInput || latestSmcResultRef.current) : marketSmcRef.current[sym]) ||
          (candlesList.length >= 10 ? calculateSMC(candlesList, smcConfigRef.current) : null);

        if (!smc) continue;

        const currentQuote =
          sym === paramsRef.current.symbol && ticksRef.current.length > 0
            ? ticksRef.current[ticksRef.current.length - 1].quote
            : (marketTicksRef.current[sym]?.quote ?? latestCandle.close);

        const minSignalEpoch = isIndiv
          ? Math.max(autoTraderStartCandleEpochRef.current, marketMinNextSignalCandleEpochRef.current[sym] || 0)
          : Math.max(autoTraderStartCandleEpochRef.current, minNextSignalCandleEpochRef.current);

        const mState = isIndiv ? marketMartingaleStatesRef.current[sym] : null;

        const validStructures = (smc.structures || []).filter((s) => {
          if (s.type !== 'BOS' && s.type !== 'CHoCH') return false;
          if (s.direction !== 'bullish' && s.direction !== 'bearish') return false;
          if (tradedStructureIdsRef.current.has(s.id)) return false;

          const isCurrentOrRecent =
            s.breakTime === wallCandleEpoch ||
            s.breakTime === latestCandleEpoch ||
            (closedCandle.epoch >= wallCandleEpoch - 60 && s.breakTime === closedCandle.epoch);
          if (!isCurrentOrRecent) return false;

          if (minSignalEpoch > 0 && s.breakTime < minSignalEpoch) return false;

          if (isIndiv) {
            if (mState?.isPausedAwaitingSignal) {
              const minAllowed = marketMinNextSignalCandleEpochRef.current[sym] || autoTraderStartCandleEpochRef.current || 0;
              if (minAllowed > 0 && s.breakTime < minAllowed) return false;
            }
          } else {
            if (isPausedAwaitingSignalRef.current) {
              const minAllowed = minNextSignalCandleEpochRef.current || autoTraderStartCandleEpochRef.current || 0;
              if (minAllowed > 0 && s.breakTime < minAllowed) return false;
            }
          }

          return true;
        });

        const mDef = VOLATILITY_MARKETS.find((m) => m.symbol === sym) || { name: sym, shortName: sym };
        const pauseMinSig = isIndiv ? (marketMinNextSignalCandleEpochRef.current[sym] || 0) : minNextSignalCandleEpochRef.current;
        const isEligibleForLiveBreak = !pauseMinSig || wallCandleEpoch >= pauseMinSig;

        let breakAt59s: {
          id: string;
          type: 'BOS' | 'CHoCH';
          direction: 'bullish' | 'bearish';
          level: number;
        } | null = validStructures[validStructures.length - 1] || null;

        if (!breakAt59s && smc.activeSwingHigh && typeof smc.activeSwingHigh.price === 'number' && currentQuote > smc.activeSwingHigh.price && isEligibleForLiveBreak) {
          const liveHighId = `live-break-high-${sym}-${smc.activeSwingHigh.time}-${smc.activeSwingHigh.price.toFixed(4)}`;
          const swingHighId = `${sym}-swing-high-${smc.activeSwingHigh.time}-${smc.activeSwingHigh.price.toFixed(4)}`;
          if (!tradedStructureIdsRef.current.has(liveHighId) && !tradedStructureIdsRef.current.has(swingHighId)) {
            const tag: 'BOS' | 'CHoCH' = smc.currentTrend === 'BEARISH' ? 'CHoCH' : 'BOS';
            breakAt59s = {
              id: liveHighId,
              type: tag,
              direction: 'bullish',
              level: smc.activeSwingHigh.price,
            };
          }
        }

        if (!breakAt59s && smc.activeSwingLow && typeof smc.activeSwingLow.price === 'number' && currentQuote < smc.activeSwingLow.price && isEligibleForLiveBreak) {
          const liveLowId = `live-break-low-${sym}-${smc.activeSwingLow.time}-${smc.activeSwingLow.price.toFixed(4)}`;
          const swingLowId = `${sym}-swing-low-${smc.activeSwingLow.time}-${smc.activeSwingLow.price.toFixed(4)}`;
          if (!tradedStructureIdsRef.current.has(liveLowId) && !tradedStructureIdsRef.current.has(swingLowId)) {
            const tag: 'BOS' | 'CHoCH' = smc.currentTrend === 'BULLISH' ? 'CHoCH' : 'BOS';
            breakAt59s = {
              id: liveLowId,
              type: tag,
              direction: 'bearish',
              level: smc.activeSwingLow.price,
            };
          }
        }

        if (breakAt59s) {
          const chosenType: 'CALL' | 'PUT' = breakAt59s.direction === 'bullish' ? 'CALL' : 'PUT';
          const currentStake = isIndiv
            ? calculateCurrentStake(undefined, undefined, sym)
            : calculateCurrentStake();
          if (isIndiv) {
            marketLastExecutedCandleEpochRef.current[sym] = wallCandleEpoch;
          } else {
            lastExecutedCandleEpochRef.current = wallCandleEpoch;
          }
          tradedStructureIdsRef.current.add(breakAt59s.id);
          marketPendingBreaksRef.current[sym] = null;
          if (sym === paramsRef.current.symbol) pendingStructureBreakRef.current = null;

          const smcExpiryMin = Math.max(1, Math.round(paramsRef.current.duration || 1));
          const smcSettleLabel = smcExpiryMin > 1 ? `${smcExpiryMin - 1}m 59s` : '59s';
          setBotStatusMessage(
            `[${mDef.shortName} 59s Execution]: ${breakAt59s.type} (${breakAt59s.direction.toUpperCase()} @ ${breakAt59s.level.toFixed(2)}) confirmed at 59s! Executing ${smcExpiryMin}-min ${chosenType} ($${currentStake.toFixed(2)}) now (settles at ${smcSettleLabel})...`
          );
          executeTrade(chosenType, currentStake, breakAt59s.id, sym, mDef.name);
          if (!isIndiv) {
            return;
          }
          continue;
        }
      }
    },
    [calculateCurrentStake, checkTakeProfitAndStopLoss, executeTrade, getTradeTargetSettleSec, settleOpenTrade]
  );

  // Helper to extract latest Change of Character (CHoCH) direction for any market
  const getLatestChochDirection = useCallback(
    (sym: string, smcInput?: SmcAnalysisResult | null): 'CALL' | 'PUT' => {
      const smc = sym === paramsRef.current.symbol ? (smcInput || latestSmcResultRef.current) : marketSmcRef.current[sym];
      if (smc && smc.structures && smc.structures.length > 0) {
        const chochEvents = smc.structures
          .filter((s) => s.type === 'CHoCH')
          .sort((a, b) => (b.breakTime || 0) - (a.breakTime || 0));
        if (chochEvents.length > 0) {
          return chochEvents[0].direction === 'bullish' ? 'CALL' : 'PUT';
        }
      }
      if (smc?.currentTrend === 'BEARISH') return 'PUT';
      return 'CALL';
    },
    []
  );

  // Continuous Trade Strategy Execution Engine:
  // - Executes every 1-minute candle at 59 seconds
  // - Settles at 59 seconds
  // - Direction is dictated by latest Change of Character (CHoCH):
  //   Bullish CHoCH -> Continuous BUY (CALL) every candle until Bearish CHoCH
  //   Bearish CHoCH -> Continuous SELL (PUT) every candle until Bullish CHoCH
  // - Respects Post-Martingale pause, Multi-Market lock, Virtual Count, and Auto-Martingale loss recovery
  // Continuous Trade Strategy Execution Engine:
  // - Executes every candle at 59 seconds
  // - At 59 seconds:
  //   1. Settles any completed running trade at 59 seconds:
  //      - If WON: next trade executes with default/base stake (e.g. 0.35)
  //      - If LOST: next trade applies Martingale (multiplies stake / loss recovery)
  //   2. Direction is dictated by latest Change of Character (CHoCH):
  //      Bullish CHoCH -> Continuous BUY (CALL) every candle until Bearish CHoCH
  //      Bearish CHoCH -> Continuous SELL (PUT) every candle until Bullish CHoCH
  const checkAndExecuteContinuousTrade = useCallback(
    async (smcInput?: SmcAnalysisResult | null) => {
      if (!isAutoTradingRef.current) return;
      if (selectedStrategyRef.current.id !== 'continuous_trade') return;

      const isIndiv = !paramsRef.current.autopilotEnabled && individualMultiMarketEnabledRef.current;
      const nowSec = Math.floor(Date.now() / 1000);
      const secondInCandle = nowSec % 60;
      const currentCandleEpoch = nowSec - secondInCandle;

      // Determine active target symbols
      const isMulti = multiMarketEnabledRef.current;
      const activeLockedMarket = recoveryLockedMarketRef.current;
      const isLockedInPostMartingale = Boolean(activeLockedMarket && !isPausedAwaitingSignalRef.current);

      let targetSymbols: string[] = [];
      if (isLockedInPostMartingale && activeLockedMarket) {
        targetSymbols = [activeLockedMarket.symbol];
      } else if (isIndiv) {
        targetSymbols = selectedMarketsRef.current.length > 0 ? selectedMarketsRef.current : [paramsRef.current.symbol];
      } else if (isMulti) {
        targetSymbols = selectedMarketsRef.current.length > 0 ? selectedMarketsRef.current : [paramsRef.current.symbol];
      } else {
        targetSymbols = [paramsRef.current.symbol];
      }

      const hasPendingContinuousCandle = targetSymbols.some((sym) => {
        const pending = pendingContinuousCandleRef.current[sym];
        if (!pending) return false;
        if (Date.now() - pending.createdAt >= 20000 || continuousCandleEpochTradedRef.current[sym] === pending.candleEpoch) {
          delete pendingContinuousCandleRef.current[sym];
          return false;
        }
        return !isAwaitingBrokerSettlement(isIndiv ? sym : undefined);
      });

      // Continuous Trade places & settles trades strictly at 59 seconds candle time
      if (secondInCandle < 59 && !hasPendingContinuousCandle) {
        const secTo59 = 59 - secondInCandle;
        const sym = targetSymbols[0] || paramsRef.current.symbol;
        const mDef = VOLATILITY_MARKETS.find((m) => m.symbol === sym);
        const dir = getLatestChochDirection(sym, smcInput);
        const dirLabel = dir === 'CALL' ? 'BUY (Bullish CHoCH)' : 'SELL (Bearish CHoCH)';

        setBotStatusMessage(
          `[Continuous Trade | ${mDef?.shortName || sym}]: Current direction: ${dirLabel}. Waiting for Candle 59s (in ${secTo59}s)...`
        );
        return;
      }

      // At second 59 (or pending virtual spot resolution):
      for (const sym of targetSymbols) {
        const mDef = VOLATILITY_MARKETS.find((m) => m.symbol === sym) || {
          symbol: sym,
          name: sym,
          shortName: sym,
          category: 'volatility',
          basePrice: 100,
        };

        const pendingEntry = pendingContinuousCandleRef.current[sym];
        const hasValidPendingForSym = Boolean(
          pendingEntry &&
          (Date.now() - pendingEntry.createdAt) < 20000 &&
          continuousCandleEpochTradedRef.current[sym] !== pendingEntry.candleEpoch
        );
        if (pendingEntry && !hasValidPendingForSym) {
          delete pendingContinuousCandleRef.current[sym];
        }
        if (secondInCandle < 59 && !hasValidPendingForSym) {
          continue;
        }

        const effectiveCandleEpoch = (secondInCandle < 59 && hasValidPendingForSym && pendingEntry)
          ? pendingEntry.candleEpoch
          : currentCandleEpoch;

        const lastCandleTraded = continuousCandleEpochTradedRef.current[sym] || 0;
        if (lastCandleTraded === effectiveCandleEpoch) {
          delete pendingContinuousCandleRef.current[sym];
          continue; // Already placed trade for this 59s candle
        }

        // Respect Post-Martingale pause in Continuous Trade: skip if currently paused awaiting a new candle signal
        const isPausedBeforeContinuous = isIndiv
          ? Boolean(marketMartingaleStatesRef.current[sym]?.isPausedAwaitingSignal)
          : Boolean(isPausedAwaitingSignalRef.current);
        const minSigBeforeContinuous = isIndiv
          ? (marketMinNextSignalCandleEpochRef.current[sym] || 0)
          : (minNextSignalCandleEpochRef.current || 0);
        if (isPausedBeforeContinuous && minSigBeforeContinuous > 0 && effectiveCandleEpoch < minSigBeforeContinuous) {
          delete pendingContinuousCandleRef.current[sym];
          const pauseLim = paramsRef.current.pauseLossThreshold ?? 2;
          setBotStatusMessage(
            `[Continuous Trade | ${mDef.shortName}]: Post-Martingale Paused (${pauseLim}/${pauseLim} Losses). Awaiting next candle signal...`
          );
          continue;
        }

        // Find any currently running trade for this symbol
        const runningTrade =
          activeTradesRef.current.get(sym) ||
          (activeTradeRef.current?.symbol === sym && activeTradeRef.current.status === 'open' ? activeTradeRef.current : null) ||
          tradeRecordsRef.current.find((t) => t.symbol === sym && t.status === 'open');

        let nextStake: number = paramsRef.current.stake ?? 0.35;
        const p = paramsRef.current;
        const isVirtualSystemActive = Boolean(
          p.autopilotEnabled ||
          p.virtualHookEnabled ||
          p.virtualShiftEnabled ||
          p.virtualSwitchEnabled ||
          p.virtualCountEnabled ||
          (p.inInterModeEnabled && p.inInterModeVirtualCountEnabled)
        );
        const isHookActiveNow = Boolean(p.virtualHookEnabled) && isInVirtualHookRef.current;
        const isSwitchActiveNow = Boolean(p.virtualSwitchEnabled) && isInVirtualSwitchRef.current;
        const isCountActive = Boolean(p.virtualCountEnabled) && isInVirtualCountRef.current;
        const isShiftActiveNow = Boolean(p.virtualShiftEnabled) && isInVirtualShiftRef.current;
        const isModeShiftVActive =
          Boolean(p.inInterModeEnabled && p.inInterModeVirtualCountEnabled) &&
          isInModeShiftVirtualRef.current &&
          currentModeRef.current >= 1;
        const isAnyCountActive = isHookActiveNow || isSwitchActiveNow || isCountActive || isModeShiftVActive || isShiftActiveNow;

        if (runningTrade && runningTrade.status === 'open') {
          const nowSecTrade = Math.floor(Date.now() / 1000);
          if (nowSecTrade < getTradeTargetSettleSec(runningTrade)) {
            continue;
          }

          // Reached candle 59s target: settle running trade immediately before opening next candle trade
          settleOpenTrade(runningTrade);

          if (!isAutoTradingRef.current) {
            delete pendingContinuousCandleRef.current[sym];
            break;
          }

          // Only wait if a virtual trade had an ultra-stale feed (>4.5s) needing async live-spot fetch
          if (isTradeRecordVirtual(runningTrade) && isAwaitingBrokerSettlement(sym)) {
            pendingContinuousCandleRef.current[sym] = {
              candleEpoch: effectiveCandleEpoch,
              createdAt: Date.now(),
            };
            continue;
          }

          // If settling this trade triggered a Post-Martingale pause, pause immediately instead of opening next trade!
          const isPausedAfterSettle = isIndiv
            ? Boolean(marketMartingaleStatesRef.current[sym]?.isPausedAwaitingSignal)
            : Boolean(isPausedAwaitingSignalRef.current);
          const minSigAfterSettle = isIndiv
            ? (marketMinNextSignalCandleEpochRef.current[sym] || 0)
            : (minNextSignalCandleEpochRef.current || 0);
          if (isPausedAfterSettle && (minSigAfterSettle === 0 || effectiveCandleEpoch < minSigAfterSettle)) {
            continuousCandleEpochTradedRef.current[sym] = effectiveCandleEpoch;
            delete pendingContinuousCandleRef.current[sym];
            const pauseLim = paramsRef.current.pauseLossThreshold ?? 2;
            setBotStatusMessage(
              `[Continuous Trade | ${mDef.shortName}]: Post-Martingale Paused (${pauseLim}/${pauseLim} Losses). Holding & awaiting next candle signal...`
            );
            continue;
          }

          const wasWon = (runningTrade.status as string) === 'won' || (runningTrade.profit !== undefined && runningTrade.profit > 0);
          const isRunningVirtual = isVirtualSystemActive && isTradeRecordVirtual(runningTrade);
          const isHookActiveAfterSettle = Boolean(p.virtualHookEnabled) && isInVirtualHookRef.current;
          const isSwitchActiveAfterSettle = Boolean(p.virtualSwitchEnabled) && isInVirtualSwitchRef.current;
          const isShiftActiveAfterSettle = Boolean(p.virtualShiftEnabled) && isInVirtualShiftRef.current;
          const isModeShiftVActiveAfterSettle =
            Boolean(p.inInterModeEnabled && p.inInterModeVirtualCountEnabled) &&
            isInModeShiftVirtualRef.current &&
            currentModeRef.current >= 1;
          const isAnyCountActiveAfterSettle =
            isHookActiveAfterSettle ||
            isSwitchActiveAfterSettle ||
            isCountActive ||
            isModeShiftVActiveAfterSettle ||
            isShiftActiveAfterSettle;

          if (p.autopilotEnabled) {
            nextStake = calculateCurrentStake(undefined, undefined, sym);
            setBotStatusMessage(
              autopilotIsVirtualRef.current
                ? `[Continuous Trade 59s | ${mDef.shortName}]: Autopilot Streak Breaker -> Executing Virtual Probe ($${nextStake.toFixed(2)}) at 59s ($0.00 Real Risk).`
                : `[Continuous Trade 59s | ${mDef.shortName}]: Autopilot Smart Lot $${nextStake.toFixed(2)} ${wasWon ? '(Won previous)' : '(Adaptive Recovery)'} executing at 59s...`
            );
          } else if (p.inInterModeEnabled && !isRunningVirtual && !isAnyCountActiveAfterSettle) {
            nextStake = calculateCurrentStake(undefined, undefined, sym);
          } else if (wasWon) {
            if (!isRunningVirtual) {
              // Real trade WON at 59s: use default base stake!
              nextStake = p.stake ?? 0.35;
              setBotStatusMessage(
                `[Continuous Trade 59s | ${mDef.shortName}]: Trade WON at 59s! Continuing with default stake ($${nextStake.toFixed(2)})...`
              );
            } else {
              nextStake = calculateCurrentStake(undefined, undefined, sym);
              if (Boolean(p.virtualShiftEnabled) && !isInVirtualShiftRef.current) {
                setBotStatusMessage(
                  `[Continuous Trade 59s | ${mDef.shortName}]: Virtual Shift WON (+$0.00 Real Impact)! Resuming REAL ACCOUNT with armed stake: $${nextStake.toFixed(2)}.`
                );
              } else if (isModeShiftVActiveAfterSettle) {
                setBotStatusMessage(
                  `[Continuous Trade 59s | ${mDef.shortName}]: Mode ${currentModeRef.current} Virtual trade WON (+$0.00 Real Impact). Continuing Mode ${currentModeRef.current} Virtual Count (${modeShiftVirtualLossesRef.current}/${Math.max(1, p.inInterModeVirtualCountThreshold ?? 2)}). Next stake: $${nextStake.toFixed(2)}.`
                );
              } else {
                setBotStatusMessage(
                  `[Continuous Trade 59s | ${mDef.shortName}]: Virtual trade WON (+$0.00 Real Impact). Continuing on Virtual Count (${virtualCountLossesRef.current}/${Math.max(1, p.virtualCountThreshold ?? 3)}). Next stake: $${nextStake.toFixed(2)}.`
                );
              }
            }
          } else {
            // Previous trade was a LOSS at 59s:
            if (isRunningVirtual && isShiftActiveAfterSettle) {
              nextStake = p.stake ?? 0.35;
              setBotStatusMessage(
                `[Continuous Trade 59s | ${mDef.shortName}]: Virtual Shift Loss #${virtualShiftLossCountRef.current}. Staying in Virtual ($${nextStake.toFixed(2)}) until 1 Virtual Win occurs.`
              );
            } else if (isRunningVirtual && Boolean(p.inInterModeEnabled && p.inInterModeVirtualCountEnabled) && currentModeRef.current >= 1) {
              const modeVThresh = Math.max(1, p.inInterModeVirtualCountThreshold ?? 2);
              const curModeVCount = modeShiftVirtualLossesRef.current;
              nextStake = calculateCurrentStake(undefined, undefined, sym);
              if (!isInModeShiftVirtualRef.current) {
                setBotStatusMessage(
                  `[Continuous Trade 59s | ${mDef.shortName}]: Mode ${currentModeRef.current} Virtual Count reached ${curModeVCount}/${modeVThresh} losses! Switched to REAL ACCOUNT -> Next stake: $${nextStake.toFixed(2)}.`
                );
              } else {
                setBotStatusMessage(
                  `[Continuous Trade 59s | ${mDef.shortName}]: Mode ${currentModeRef.current} Virtual loss ${curModeVCount}/${modeVThresh}. Next stake: $${nextStake.toFixed(2)}.`
                );
              }
            } else if (isRunningVirtual && Boolean(p.virtualCountEnabled)) {
              const threshold = Math.max(1, p.virtualCountThreshold ?? 3);
              const curCount = virtualCountLossesRef.current;
              nextStake = calculateCurrentStake(undefined, undefined, sym);
              if (!isInVirtualCountRef.current) {
                setBotStatusMessage(
                  `[Continuous Trade 59s | ${mDef.shortName}]: Virtual Count reached ${curCount}/${threshold} losses! Switched to REAL ACCOUNT -> Next stake: $${nextStake.toFixed(2)}.`
                );
              } else {
                setBotStatusMessage(
                  `[Continuous Trade 59s | ${mDef.shortName}]: Virtual loss ${curCount}/${threshold}. Next stake: $${nextStake.toFixed(2)}.`
                );
              }
            } else {
              // Real trade was a loss (or Max Martingale reset): apply user's active Martingale / Virtual feature stake
              if (isAnyCountActiveAfterSettle) {
                nextStake = p.stake ?? 0.35;
              } else if (currentMartingaleStepRef.current === 0 && accumulatedLossRef.current === 0) {
                nextStake = p.stake ?? 0.35;
              } else {
                nextStake = calculateCurrentStake(undefined, undefined, sym);
              }
              setBotStatusMessage(
                isShiftActiveAfterSettle
                  ? `[Continuous Trade 59s | ${mDef.shortName}]: Shifted to VIRTUAL (${virtualShiftRealLossesRef.current}/${Math.max(1, p.virtualShiftThreshold ?? 3)} Real Losses). Executing at 59s in Virtual ($${nextStake.toFixed(2)}) until 1 Virtual Win.`
                  : `[Continuous Trade 59s | ${mDef.shortName}]: Settled LOSS at 59s (-$${(runningTrade.stake || 0.35).toFixed(2)}). Opening next 59s trade with $${nextStake.toFixed(2)}.`
              );
            }
          }
        } else {
          // Trade already settled at 59s (or initial start): check most recent completed trade
          const recentTrade = tradeRecordsRef.current.find(
            (t) => (t.symbol === sym || !sym) && (t.status === 'won' || t.status === 'lost')
          ) || tradeRecordsRef.current.find(
            (t) => (t.status === 'won' || t.status === 'lost')
          );

          const isRecentVirtual = recentTrade ? (isVirtualSystemActive && isTradeRecordVirtual(recentTrade)) : false;
          const isRecentWon = recentTrade && (recentTrade.status === 'won' || (recentTrade.profit ?? 0) > 0);

          if (p.autopilotEnabled) {
            nextStake = calculateCurrentStake(undefined, undefined, sym);
            setBotStatusMessage(
              autopilotIsVirtualRef.current
                ? `[Continuous Trade 59s | ${mDef.shortName}]: Autopilot Virtual Probe active ($${nextStake.toFixed(2)}) -> Executing at 59s ($0.00 Real Risk).`
                : `[Continuous Trade 59s | ${mDef.shortName}]: Autopilot Smart Lot $${nextStake.toFixed(2)} executing at 59s...`
            );
          } else if (p.inInterModeEnabled && !isRecentVirtual && !isAnyCountActive) {
            nextStake = calculateCurrentStake(undefined, undefined, sym);
          } else if (isRecentVirtual) {
            nextStake = isAnyCountActive ? (p.stake ?? 0.35) : calculateCurrentStake(undefined, undefined, sym);
            const countLabel = isShiftActiveNow
              ? 'Virtual Shift active'
              : isModeShiftVActive
              ? `Mode ${currentModeRef.current} Virtual count active`
              : isCountActive
              ? 'Virtual count active'
              : 'Real account active';
            setBotStatusMessage(
              `[Continuous Trade 59s | ${mDef.shortName}]: Prior trade was virtual. ${countLabel} -> Executing at 59s ($${nextStake.toFixed(2)}).`
            );
          } else if (!recentTrade || isRecentWon) {
            nextStake = p.stake ?? 0.35;
            setBotStatusMessage(
              `[Continuous Trade 59s | ${mDef.shortName}]: Settled WON at 59s. Executing next 59s trade with default stake ($${nextStake.toFixed(2)})...`
            );
          } else {
            if (isAnyCountActive) {
              nextStake = p.stake ?? 0.35;
            } else if (currentMartingaleStepRef.current === 0 && accumulatedLossRef.current === 0) {
              nextStake = p.stake ?? 0.35;
            } else {
              nextStake = calculateCurrentStake(undefined, undefined, sym);
            }
            setBotStatusMessage(
              isShiftActiveNow
                ? `[Continuous Trade 59s | ${mDef.shortName}]: Virtual Shift Active (${virtualShiftRealLossesRef.current}/${Math.max(1, p.virtualShiftThreshold ?? 3)} Real Losses). Executing at 59s in Virtual ($${nextStake.toFixed(2)}) until 1 Virtual Win.`
                : `[Continuous Trade 59s | ${mDef.shortName}]: Settled LOSS at 59s (-$${(recentTrade.stake || 0.35).toFixed(2)}). Executing next 59s trade with $${nextStake.toFixed(2)}.`
            );
          }
        }

        // Direction dictated by latest Change of Character (CHoCH)
        const chosenDirection = getLatestChochDirection(sym, smcInput);
        const prevDirection = continuousDirectionRef.current[sym];

        if (prevDirection && prevDirection !== chosenDirection) {
          setBotStatusMessage(
            `[Continuous Trade CHoCH Shift]: ${mDef.shortName} flipped from ${prevDirection === 'CALL' ? 'BUY' : 'SELL'} to ${chosenDirection === 'CALL' ? 'BUY (Bullish CHoCH)' : 'SELL (Bearish CHoCH)'}! Placing new trade at 59s.`
          );
        }
        continuousDirectionRef.current[sym] = chosenDirection;

        // Mark candle epoch as executed for Continuous Trade
        continuousCandleEpochTradedRef.current[sym] = effectiveCandleEpoch;
        delete pendingContinuousCandleRef.current[sym];
        lastExecutedCandleEpochRef.current = effectiveCandleEpoch;
        marketLastExecutedCandleEpochRef.current[sym] = effectiveCandleEpoch;

        // Clear active trade references & flags immediately before executeTrade so no concurrency blockage happens
        activeTradesRef.current.delete(sym);
        if (activeTradeRef.current?.symbol === sym) {
          activeTradeRef.current = null;
        }
        isExecutingTradeRef.current = false;
        isTradePendingRef.current = false;
        setIsTradePending(false);

        // Execute the next continuous trade at 59 seconds
        executeTrade(chosenDirection, nextStake, undefined, sym, mDef.name);

        if (!isIndiv) {
          break;
        }
      }
    },
    [calculateCurrentStake, executeTrade, getLatestChochDirection, getTradeTargetSettleSec, isAwaitingBrokerSettlement, isTradeRecordVirtual, settleOpenTrade]
  );

  const triggerPostSettlementExecution = useCallback(
    (sym?: string) => {
      if (!isAutoTradingRef.current) return;

      if (selectedStrategyRef.current.id === 'continuous_trade') {
        if (isAwaitingBrokerSettlement(sym)) return;
        checkAndExecuteContinuousTrade();
        return;
      }

      if (selectedStrategyRef.current.id === 'smc_structure_confluence') {
        const curSecNow = Math.floor(Date.now() / 1000);
        const curSecInCandle = curSecNow % 60;
        if (curSecInCandle < 59) {
          // Strictly wait for Candle 59s; checkAndExecuteSmcBreak will arm or execute at 59s
          checkAndExecuteSmcBreak();
          return;
        }
        const isIndiv = !paramsRef.current.autopilotEnabled && individualMultiMarketEnabledRef.current;
        const targetKey = sym && deferredSmcReentryRef.current[sym]
          ? sym
          : (!isIndiv ? Object.keys(deferredSmcReentryRef.current)[0] : undefined);

        if (targetKey && deferredSmcReentryRef.current[targetKey]) {
          const entry = deferredSmcReentryRef.current[targetKey];
          delete deferredSmcReentryRef.current[targetKey];

          if (
            (Date.now() - entry.createdAt) < 90000 &&
            !isPausedAwaitingSignalRef.current &&
            (!isIndiv || !marketMartingaleStatesRef.current[targetKey]?.isPausedAwaitingSignal) &&
            !checkTakeProfitAndStopLoss(tradeRecordsRef.current)
          ) {
            const symOccupied = isIndiv
              ? (activeTradesRef.current.has(targetKey) || executingMarketsRef.current.has(targetKey))
              : Boolean(activeTradeRef.current || activeTradesRef.current.size > 0 || isExecutingTradeRef.current || isTradePendingRef.current);
            if (!symOccupied) {
              marketPendingBreaksRef.current[targetKey] = null;
              if (targetKey === paramsRef.current.symbol) pendingStructureBreakRef.current = null;
              const wallEpoch = curSecNow - curSecInCandle;
              lastExecutedCandleEpochRef.current = wallEpoch;
              marketLastExecutedCandleEpochRef.current[targetKey] = wallEpoch;
              const smcNow = targetKey === paramsRef.current.symbol ? latestSmcResultRef.current : marketSmcRef.current[targetKey];
              const trendDir = smcNow?.currentTrend === 'BEARISH' ? 'PUT' : (smcNow?.currentTrend === 'BULLISH' ? 'CALL' : null);
              const chosenType: 'CALL' | 'PUT' = trendDir || entry.direction || lastTradeDirectionRef.current || 'CALL';
              const nextStakeNow = isIndiv
                ? calculateCurrentStake(undefined, undefined, targetKey)
                : calculateCurrentStake();
              const targetDef = VOLATILITY_MARKETS.find((m) => m.symbol === targetKey) || { name: entry.symbolName, shortName: targetKey };
              setBotStatusMessage(
                `[${targetDef.shortName} 59s Re-Entry]: Opening next trade at 59s (${chosenType} @ $${nextStakeNow.toFixed(2)})...`
              );
              executeTrade(chosenType, nextStakeNow, undefined, targetKey, targetDef.name);
              return;
            }
          }
        }
        checkAndExecuteSmcBreak();
      }
    },
    [calculateCurrentStake, checkAndExecuteContinuousTrade, checkAndExecuteSmcBreak, checkTakeProfitAndStopLoss, executeTrade, isAwaitingBrokerSettlement]
  );
  triggerPostSettlementExecutionRef.current = triggerPostSettlementExecution;

  // Evaluate strategy and execute next trade in auto mode
  const evaluateAndTriggerAutoStrategy = useCallback(() => {
    const strategy = selectedStrategyRef.current;
    const currentTicks = ticksRef.current;
    let chosenType: 'CALL' | 'PUT' | 'DIGITEVEN' | 'DIGITODD' = strategy.defaultContractType;

    if (strategy.id === 'continuous_trade') {
      checkAndExecuteContinuousTrade();
      return;
    }

    if (strategy.id === 'smc_structure_confluence') {
      checkAndExecuteSmcBreak();
      return;
    }

    if (strategy.id === 'consecutive_ticks_trend' && currentTicks.length >= 4) {
      const last4 = currentTicks.slice(-4);
      const is3Up = last4[3].quote > last4[2].quote && last4[2].quote > last4[1].quote && last4[1].quote > last4[0].quote;
      const is3Down = last4[3].quote < last4[2].quote && last4[2].quote < last4[1].quote && last4[1].quote < last4[0].quote;

      if (is3Up) {
        chosenType = 'CALL';
      } else if (is3Down) {
        chosenType = 'PUT';
      } else {
        setBotStatusMessage('Monitoring tick momentum... waiting for 3 consecutive directional ticks.');
        setTimeout(() => {
          if (isAutoTradingRef.current) evaluateAndTriggerAutoStrategyRef.current();
        }, 1200);
        return;
      }
    } else if (strategy.id === 'digit_even_odd_martingale' && currentTicks.length > 0) {
      const latestQuote = currentTicks[currentTicks.length - 1].quote;
      const lastDigit = parseInt(latestQuote.toFixed(2).slice(-1), 10);
      chosenType = lastDigit % 2 === 0 ? 'DIGITEVEN' : 'DIGITODD';
    } else if (strategy.id === 'mean_reversion_oscillator' && currentTicks.length >= 10) {
      const window = currentTicks.slice(-10).map((t) => t.quote);
      const min = Math.min(...window);
      const max = Math.max(...window);
      const current = window[window.length - 1];

      if (current >= max * 0.999) {
        chosenType = 'PUT';
      } else if (current <= min * 1.001) {
        chosenType = 'CALL';
      }
    }

    executeTrade(chosenType);
  }, [executeTrade, checkAndExecuteSmcBreak, checkAndExecuteContinuousTrade]);

  executeTradeRef.current = executeTrade;
  evaluateAndTriggerAutoStrategyRef.current = evaluateAndTriggerAutoStrategy;
  checkAndExecuteSmcBreakRef.current = checkAndExecuteSmcBreak;
  checkAndExecuteContinuousTradeRef.current = checkAndExecuteContinuousTrade;

  // Active trade 59-second settlement & SMC structure monitoring engine
  useEffect(() => {
    let lastScanSec = 0;

    const interval = setInterval(() => {
      const nowSec = Math.floor(Date.now() / 1000);
      const secondInCandle = nowSec % 60;
      const currentCandleEpoch = nowSec - secondInCandle;

      // Auto-heal and auto-settle expired open trades in tradeRecordsRef at candle timer :59s:
      for (const rec of tradeRecordsRef.current) {
        if (rec && rec.status === 'open') {
          if (!rec.purchaseTime || rec.purchaseTime <= 0) {
            rec.purchaseTime = Date.now();
          }
          if (nowSec >= getTradeTargetSettleSec(rec)) {
            settleOpenTrade(rec);
          } else if (rec.symbol && !activeTradesRef.current.has(rec.symbol)) {
            activeTradesRef.current.set(rec.symbol, rec);
            setActiveTrades(Array.from(activeTradesRef.current.values()));
            if (!activeTradeRef.current) activeTradeRef.current = rec;
          }
        }
      }

      // 1. Active trade countdown & exact :59s candle-timer settlement
      const currentActiveTrades = Array.from(activeTradesRef.current.values());
      if (currentActiveTrades.length > 0) {
        let minRemaining = Infinity;
        for (const openTrade of currentActiveTrades) {
          if (openTrade && openTrade.status === 'open') {
            if (!openTrade.purchaseTime || openTrade.purchaseTime <= 0) {
              openTrade.purchaseTime = Date.now();
            }
            const targetSettleSec = getTradeTargetSettleSec(openTrade);
            const remaining = Math.max(0, targetSettleSec - nowSec);
            if (remaining < minRemaining) minRemaining = remaining;

            if (nowSec >= targetSettleSec) {
              settleOpenTrade(openTrade);
            }
          }
        }
        setActiveTradeCountdown(minRemaining === Infinity ? 0 : minRemaining);
      } else {
        const openTrade = activeTradeRef.current;
        if (openTrade && openTrade.status === 'open') {
          if (!openTrade.purchaseTime || openTrade.purchaseTime <= 0) {
            openTrade.purchaseTime = Date.now();
          }
          const targetSettleSec = getTradeTargetSettleSec(openTrade);
          const remaining = Math.max(0, targetSettleSec - nowSec);
          setActiveTradeCountdown(remaining);

          if (nowSec >= targetSettleSec) {
            settleOpenTrade(openTrade);
          }
        }
      }

      // 2. SMC & Continuous Auto-Trader structure break monitoring and market scan status updates
      if (nowSec !== lastScanSec) {
        lastScanSec = nowSec;

        const isIndiv = !paramsRef.current.autopilotEnabled && individualMultiMarketEnabledRef.current;
        const canScan = isIndiv
          ? true
          : (!activeTradeRef.current && !isExecutingTradeRef.current && !isTradePendingRef.current);

        if (
          isAutoTradingRef.current &&
          selectedStrategyRef.current.id === 'smc_structure_confluence' &&
          canScan
        ) {
          checkAndExecuteSmcBreakRef.current();
        } else if (
          isAutoTradingRef.current &&
          selectedStrategyRef.current.id === 'continuous_trade'
        ) {
          checkAndExecuteContinuousTradeRef.current();
        }

        // Update real-time scan status across all volatility markets
        const scanItems: Record<string, MultiMarketScanItem> = {};
        const secRemaining = Math.max(0, 60 - secondInCandle);

        VOLATILITY_MARKETS.forEach((m) => {
          const sym = m.symbol;
          const cList = sym === paramsRef.current.symbol ? candlesRef.current : marketCandlesRef.current[sym] || [];
          const q =
            sym === paramsRef.current.symbol && ticksRef.current.length > 0
              ? ticksRef.current[ticksRef.current.length - 1].quote
              : (marketTicksRef.current[sym]?.quote ?? (cList.length > 0 ? cList[cList.length - 1].close : m.basePrice));
          const smc = sym === paramsRef.current.symbol ? latestSmcResultRef.current : marketSmcRef.current[sym];
          const armed =
            marketPendingBreaksRef.current[sym] ||
            (sym === paramsRef.current.symbol ? pendingStructureBreakRef.current : null);
          const isTradedNow = activeTradesRef.current.has(sym) || activeTradeRef.current?.symbol === sym;
          const isSelected = selectedMarketsRef.current.includes(sym);

          scanItems[sym] = {
            symbol: sym,
            name: m.name,
            shortName: m.shortName,
            category: m.category,
            lastQuote: q,
            trend: smc?.currentTrend === 'BULLISH' ? 'BULLISH' : smc?.currentTrend === 'BEARISH' ? 'BEARISH' : 'NEUTRAL',
            activeSwingHigh: smc?.activeSwingHigh?.price,
            activeSwingLow: smc?.activeSwingLow?.price,
            armedBreak: armed,
            status: isTradedNow ? 'trading' : armed ? 'armed' : isAutoTradingRef.current && isSelected ? 'scanning' : 'idle',
            candleRemaining: secRemaining,
          };
        });
        setMarketScanStatus(scanItems);

        // Informative live status update when actively monitoring
        if (
          isAutoTradingRef.current &&
          (isIndiv || (!activeTradeRef.current && !isExecutingTradeRef.current)) &&
          nowSec % 2 === 0
        ) {
          const currentStake = calculateCurrentStake();
          const step = currentMartingaleStepRef.current;
          const smc = latestSmcResultRef.current;
          const currentTicks = ticksRef.current;
          const currentQuote = currentTicks.length > 0 ? currentTicks[currentTicks.length - 1].quote : null;

          const isMulti = multiMarketEnabledRef.current;
          const activeCount = selectedMarketsRef.current.length;
          const highStr = smc?.activeSwingHigh ? smc.activeSwingHigh.price.toFixed(2) : 'Scanning';
          const lowStr = smc?.activeSwingLow ? smc.activeSwingLow.price.toFixed(2) : 'Scanning';
          const quoteStr = currentQuote !== null ? currentQuote.toFixed(2) : '...';

          const phaseNum = currentPhaseRef.current || 1;
          const pauseThresh = paramsRef.current.pauseLossThreshold ?? 2;
          const pauseIndicator = isPausedAwaitingSignalRef.current
            ? ` | Phase ${phaseNum - 1} Paused (${pauseThresh}/${pauseThresh}): Awaiting Signal for Phase ${phaseNum}`
            : paramsRef.current.pauseTradeEnabled !== false
            ? ` | Phase ${phaseNum} (Attempt ${cycleLossCountRef.current + 1}/${pauseThresh})`
            : '';

          const armedPending =
            pendingStructureBreakRef.current ||
            Object.values(marketPendingBreaksRef.current).find((b) => Boolean(b)) ||
            null;

          const isVirtualCountNow = Boolean(paramsRef.current.virtualCountEnabled) && isInVirtualCountRef.current;
          const isModeShiftVirtualNow =
            Boolean(paramsRef.current.inInterModeEnabled && paramsRef.current.inInterModeVirtualCountEnabled) &&
            isInModeShiftVirtualRef.current &&
            currentModeRef.current >= 1;
          const vCountPrefix = isModeShiftVirtualNow
            ? `Mode ${currentModeRef.current} Virtual (${modeShiftVirtualLossesRef.current}/${paramsRef.current.inInterModeVirtualCountThreshold ?? 2}) | `
            : isVirtualCountNow
            ? `Virtual Count (${virtualCountLossesRef.current}/${paramsRef.current.virtualCountThreshold ?? 3}) | `
            : '';

          if (selectedStrategyRef.current.id === 'continuous_trade') {
            // Let Continuous Trade loop manage its own 59s / Post-Martingale pause status message
          } else if (paramsRef.current.autopilotEnabled) {
            const liveAutoPlan = getLiveAutopilotPlan();
            const apLabel = autopilotIsVirtualRef.current
              ? `Autopilot Virtual Probe (${autopilotVirtualWinCountRef.current}/${liveAutoPlan.requiredVirtualWins} Win)`
              : liveAutoPlan.phaseLabel;
            const targetHint = armedPending
              ? `${armedPending.type} (${armedPending.direction.toUpperCase()}) armed on ${armedPending.symbolName || armedPending.symbol}`
              : isMulti
              ? `Scanning ${activeCount} Volatilities`
              : `Monitoring ${paramsRef.current.symbolName} (${quoteStr})`;
            setBotStatusMessage(
              `[Autopilot | ${apLabel} | Lot: $${currentStake.toFixed(2)} | Rem Risk: $${liveAutoPlan.remainingBudget.toFixed(2)} | Candle ${secondInCandle}s/60s${pauseIndicator}]: ${targetHint}`
            );
          } else if (isInVirtualSwitchRef.current) {
            const curBox = currentVirtualSwitchStageRef.current;
            const vLoss = virtualSwitchLossCountRef.current;
            setBotStatusMessage(
              `[Virtual Switch (Box ${curBox}) Active | Loss #${vLoss} | Target: 1 Win${pauseIndicator}]: ${
                isMulti ? `Scanning ${activeCount} Volatilities` : `Monitoring ${paramsRef.current.symbolName}`
              } for simulated trade setup. Real capital safe!`
            );
          } else if (isInVirtualShiftRef.current) {
            const vLoss = virtualShiftLossCountRef.current;
            setBotStatusMessage(
              `[Virtual Shift Active | Loss #${vLoss} | Target: 1 Win${pauseIndicator}]: ${
                isMulti ? `Scanning ${activeCount} Volatilities` : `Monitoring ${paramsRef.current.symbolName}`
              } for simulated trade setup at base stake ($${(paramsRef.current.stake ?? 0.35).toFixed(2)}). Real Martingale armed!`
            );
          } else if (isInVirtualHookRef.current) {
            const vLoss = virtualHookLossCountRef.current;
            setBotStatusMessage(
              `[Virtual Hook Active | Loss #${vLoss} | Target: 1 Win${pauseIndicator}]: ${
                isMulti ? `Scanning ${activeCount} Volatilities` : `Monitoring ${paramsRef.current.symbolName}`
              } for simulated trade setup. Real capital safe!`
            );
          } else if (selectedStrategyRef.current.id === 'smc_structure_confluence' && armedPending) {
            setBotStatusMessage(
              `[${vCountPrefix}Candle: ${secondInCandle}s/60s | $${currentStake.toFixed(2)}${
                step > 0 ? ` (Step ${step})` : ''
              }${pauseIndicator}]: ${armedPending.type} (${armedPending.direction.toUpperCase()} @ ${armedPending.level.toFixed(2)}) detected on ${armedPending.symbolName || armedPending.symbol}. Waiting for Candle 59s (${Math.max(0, 59 - secondInCandle)}s)...`
            );
          } else if (isMulti) {
            setBotStatusMessage(
              `[${vCountPrefix}Candle: ${secondInCandle}s/60s | $${currentStake.toFixed(2)}${
                step > 0 ? ` (Step ${step})` : ''
              }${pauseIndicator}]: Multi-Market Active: Scanning ${activeCount} Volatilities for BOS/CHoCH breakouts (executes & settles at 59s)...`
            );
          } else {
            setBotStatusMessage(
              `[${vCountPrefix}Candle: ${secondInCandle}s/60s | $${currentStake.toFixed(2)}${
                step > 0 ? ` (Step ${step})` : ''
              }${pauseIndicator}]: Monitoring ${paramsRef.current.symbolName}. High: ${highStr} | Low: ${lowStr} | Price: ${quoteStr}`
            );
          }
        }
      }
    }, 100);

    return () => clearInterval(interval);
  }, [settleOpenTrade, calculateCurrentStake, getTradeTargetSettleSec]);

  /**
   * Direct Client-Side Deriv Authentication Fallback
   * Enables 100% full authentication even on static deployments (Vercel, Netlify, GitHub Pages)
   * where a backend Express proxy server is not running.
   */
  const authorizeTokenDirectly = useCallback(async (
    token: string,
    requestedAppId: string,
    preferredAccountId?: string,
    preferVirtual?: boolean
  ): Promise<{
    account: DerivAccount;
    status: DerivUserStatus;
    otpWsUrl?: string;
  }> => {
    if (!token.startsWith('DEMO') && !isPlausibleDerivToken(token)) {
      throw new Error(
        'Invalid API token format. Deriv API tokens are alphanumeric without spaces. Please check your token or use Free Demo mode.'
      );
    }

    if (token.startsWith('pat_')) {
      const candidates = [requestedAppId, '33IM5dIMuFaBupAhk042L', '1089'].filter(Boolean);
      let accounts: any[] = [];
      let successfulAppId: string = requestedAppId || '33IM5dIMuFaBupAhk042L';
      let lastError = '';

      for (const patAppId of candidates) {
        try {
          const response = await fetch('https://api.derivws.com/trading/v1/options/accounts', {
            headers: {
              Authorization: `Bearer ${token}`,
              'Deriv-App-ID': patAppId,
            },
          });
          const contentType = response.headers.get('content-type') || '';
          const rawText = await response.text();
          if (contentType.includes('application/json') || rawText.trim().startsWith('{')) {
            const json = JSON.parse(rawText);
            if (response.ok && Array.isArray(json?.data) && json.data.length > 0) {
              accounts = json.data;
              successfulAppId = patAppId;
              break;
            } else if (json?.message || json?.error) {
              lastError = json.message || json.error;
            }
          }
        } catch (err: any) {
          lastError = err?.message || 'Direct connection to Deriv API failed';
        }
      }

      if (accounts.length === 0) {
        throw new Error(
          lastError || 'Unable to authenticate Deriv PAT token. Please verify your token permissions on Deriv.com.'
        );
      }

      // Honor user's previously selected accountId or Demo/Virtual preference before defaulting to Real
      const selected =
        (preferredAccountId ? accounts.find((a: any) => a.account_id === preferredAccountId) : null) ||
        (preferVirtual === true
          ? accounts.find((a: any) => a.account_type === 'demo' || String(a.account_id).startsWith('DOT') || String(a.account_id).startsWith('VRTC'))
          : null) ||
        accounts.find((a: any) => a.account_type === 'real' || !String(a.account_id).startsWith('DOT')) ||
        accounts.find((a: any) => a.account_type === 'demo') ||
        accounts[0];
      let otpWsUrl: string | undefined;

      try {
        const otpRes = await fetch(`https://api.derivws.com/trading/v1/options/accounts/${encodeURIComponent(selected.account_id)}/otp`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Deriv-App-ID': successfulAppId,
            'Content-Type': 'application/json',
          },
        });
        const otpRaw = await otpRes.text();
        if (otpRaw.trim().startsWith('{')) {
          const otpJson = JSON.parse(otpRaw);
          otpWsUrl = otpJson?.data?.url || otpJson?.url;
        }
      } catch {
        // OTP optional; standard websocket can still be used
      }

      const authStatus: DerivUserStatus = {
        status: ['authenticated', 'options_api_active'],
        riskClassification: 'low',
        promptClientToAuthenticate: 0,
        authentication: {
          document: { status: 'verified' },
          identity: { status: 'verified' },
        },
      };

      const account: DerivAccount = {
        loginid: selected.account_id,
        currency: selected.currency || 'USD',
        balance: Number(selected.balance || 0),
        isVirtual: selected.account_type === 'demo',
        fullname: selected.account_type === 'demo' ? `Deriv Demo (${selected.account_id})` : `Deriv Real (${selected.account_id})`,
        email: 'tradevoult@gmail.com',
        token,
        appId: successfulAppId,
        scopes: ['read', 'trade', 'options'],
        accountList: accounts.map((a: any) => ({
          loginid: a.account_id,
          balance: Number(a.balance),
          currency: a.currency,
          is_virtual: a.account_type === 'demo' ? 1 : 0,
          account_type: a.account_type,
        })),
        status: authStatus,
      };

      return { account, status: authStatus, otpWsUrl };
    } else {
      // Standard Deriv WebSocket Token authorization with multi-endpoint fallback
      const candidateEndpoints = [
        `wss://ws.derivws.com/websockets/v3?app_id=1089&l=EN&brand=deriv`,
        `wss://ws.binaryws.com/websockets/v3?app_id=1089&l=EN&brand=deriv`,
        `wss://blue.derivws.com/websockets/v3?app_id=1089&l=EN&brand=deriv`,
      ];

      let lastWsError = 'Could not open WebSocket connection to Deriv';

      for (const endpoint of candidateEndpoints) {
        try {
          const result = await new Promise<{ account: DerivAccount; status: DerivUserStatus }>((resolve, reject) => {
            let socket: WebSocket | null = null;
            let timer: NodeJS.Timeout | null = null;
            let isSettled = false;

            const cleanup = () => {
              if (timer) clearTimeout(timer);
              if (socket) {
                try {
                  socket.onopen = null;
                  socket.onmessage = null;
                  socket.onerror = null;
                  socket.close();
                } catch {}
              }
            };

            try {
              socket = new WebSocket(endpoint);
            } catch (err: any) {
              reject(err);
              return;
            }

            timer = setTimeout(() => {
              if (isSettled) return;
              isSettled = true;
              cleanup();
              reject(new Error('Deriv WebSocket authorization timed out after 7 seconds'));
            }, 7000);

            socket.onopen = () => {
              if (isSettled || !socket) return;
              try {
                socket.send(JSON.stringify({ authorize: token, req_id: 1 }));
              } catch (err) {
                if (isSettled) return;
                isSettled = true;
                cleanup();
                reject(err);
              }
            };

            socket.onmessage = (event) => {
              if (isSettled) return;
              try {
                const res = JSON.parse(event.data.toString());
                if (res.req_id === 1) {
                  isSettled = true;
                  cleanup();
                  if (res.error) {
                    const errObj = new Error(res.error.message || 'Deriv token authorization failed');
                    (errObj as any).isTokenRejected = true;
                    reject(errObj);
                    return;
                  }
                  const auth = res.authorize;
                  const authStatus: DerivUserStatus = {
                    status: ['authenticated'],
                    riskClassification: 'low',
                    promptClientToAuthenticate: 0,
                  };
                  let resolvedLoginId = auth.loginid;
                  let resolvedIsVirtual = Boolean(auth.is_virtual);
                  let resolvedBalance = Number(auth.balance || 0);
                  let resolvedCurrency = auth.currency || 'USD';
                  if (Array.isArray(auth.account_list) && auth.account_list.length > 0) {
                    const matched =
                      (preferredAccountId ? auth.account_list.find((a: any) => a.loginid === preferredAccountId) : null) ||
                      (preferVirtual === true ? auth.account_list.find((a: any) => Boolean(a.is_virtual) || a.loginid?.startsWith('VRTC')) : null);
                    if (matched) {
                      resolvedLoginId = matched.loginid;
                      resolvedIsVirtual = Boolean(matched.is_virtual || matched.loginid?.startsWith('VRTC'));
                      if (typeof matched.balance === 'number') resolvedBalance = matched.balance;
                      if (matched.currency) resolvedCurrency = matched.currency;
                    }
                  }
                  const account: DerivAccount = {
                    loginid: resolvedLoginId,
                    currency: resolvedCurrency,
                    balance: resolvedBalance,
                    isVirtual: resolvedIsVirtual,
                    fullname: resolvedIsVirtual ? `Deriv Demo (${resolvedLoginId})` : (auth.fullname || auth.email || resolvedLoginId),
                    email: auth.email || '',
                    token,
                    appId: '1089',
                    scopes: auth.scopes,
                    accountList: auth.account_list,
                    status: authStatus,
                  };
                  resolve({ account, status: authStatus });
                }
              } catch (e) {
                if (isSettled) return;
                isSettled = true;
                cleanup();
                reject(e);
              }
            };

            socket.onerror = () => {
              if (isSettled) return;
              isSettled = true;
              cleanup();
              reject(new Error('Could not open WebSocket connection to ' + endpoint));
            };
          });

          return result;
        } catch (endpointErr: any) {
          lastWsError = endpointErr?.message || 'WebSocket connection error';
          // If the token was explicitly rejected by Deriv (e.g. InvalidToken), do NOT try other endpoints
          if ((endpointErr as any)?.isTokenRejected || /invalid token|token is invalid|expired/i.test(lastWsError)) {
            throw new Error(lastWsError || 'Your Deriv API token is invalid or expired. Please check your token or use Demo mode.');
          }
          continue;
        }
      }

      throw new Error(
        'Unable to establish WebSocket connection to Deriv. Please check your network connection or click "Use Free Demo Account" to trade immediately.'
      );
    }
  }, []);

  // Connect to Deriv WebSocket and fetch user status
  const handleConnect = useCallback(
    async (rawToken: string, newAppId: string, preferredAccountId?: string, preferVirtual?: boolean) => {
      isLoggedOutRef.current = false;
      setConnectionError(undefined);
      const cleanToken = (rawToken || '').trim().replace(/^["']|["']$/g, '').trim();
      const existingSession = autoRecoveryStorage.loadActiveSession();
      const targetAccountId =
        preferredAccountId ||
        (existingSession && existingSession.token === cleanToken ? existingSession.accountId : undefined);
      const targetIsVirtual =
        typeof preferVirtual === 'boolean'
          ? preferVirtual
          : (existingSession && existingSession.token === cleanToken ? Boolean(existingSession.isVirtual) : false);

      const isPat = cleanToken.startsWith('pat_');
      const candidateApp = (newAppId || '').trim();
      const resolvedAppId = isPat
        ? (candidateApp && candidateApp !== '1089' ? candidateApp : '33IM5dIMuFaBupAhk042L')
        : (candidateApp || '1089');
      setAppId(resolvedAppId);
      setConnectionState('authorizing');
      setBotStatusMessage('Connecting to Deriv WebSocket and authorizing API token...');

      // If test demo token
      if (cleanToken.startsWith('DEMO_') || cleanToken === 'DEMO') {
        const savedSession = existingSession;
        const savedMart = autoRecoveryStorage.loadMartingaleState();
        const demoId = targetAccountId || (savedSession && savedSession.accountId) || ('VRTC' + Math.floor(1000000 + Math.random() * 9000000));
        const savedStartingBal =
          autoRecoveryStorage.loadAccountStartingBalance(demoId) ||
          autoRecoveryStorage.loadStartingBalance() ||
          (savedMart?.startingBalance && savedMart.startingBalance > 0 ? savedMart.startingBalance : 0);
        const existingTrades = autoRecoveryStorage.loadAccountTradeRecords(demoId);
        const fallbackTrades = existingTrades.length > 0 ? existingTrades : autoRecoveryStorage.loadTradeRecords();
        const hasExistingHistory = fallbackTrades.filter(t => t.status === 'won' || t.status === 'lost').length > 0;
        const effectiveBal = typeof savedSession?.balance === 'number'
          ? savedSession.balance
          : (savedMart?.startingBalance && savedMart.startingBalance > 0 ? savedMart.startingBalance : 10000.0);
        const effectiveStartingBal = (hasExistingHistory && savedStartingBal > 0)
          ? savedStartingBal
          : effectiveBal;

        const demoAccount: DerivAccount = {
          loginid: demoId,
          currency: 'USD',
          balance: effectiveBal,
          isVirtual: true,
          fullname: `Demo Virtual Trader (${demoId})`,
          email: 'demo@deriv.com',
          token: cleanToken,
          appId: resolvedAppId,
          status: {
            status: ['authenticated', 'allow_document_upload'],
            riskClassification: 'low',
            promptClientToAuthenticate: 0,
          },
        };
        sessionAuthRef.current = { token: cleanToken };
        accountRef.current = demoAccount;
        startingBalanceRef.current = effectiveStartingBal;
        currentBalanceRef.current = effectiveBal;
        setAccount(demoAccount);
        setStartingBalance(effectiveStartingBal);
        setCurrentBalance(effectiveBal);
        autoRecoveryStorage.saveStartingBalance(effectiveStartingBal);
        autoRecoveryStorage.saveAccountStartingBalance(demoId, effectiveStartingBal);
        setCurrency('USD');
        setConnectionState('authorized');
        setIsLoginModalOpen(false);
        setIsRestoringSession(false);
        setBotStatusMessage(`Logged in with Demo Virtual Account (${demoId}). Balance: $${effectiveBal.toFixed(2)} USD`);

        autoRecoveryStorage.saveActiveSession({
          token: cleanToken,
          appId: resolvedAppId,
          accountId: demoId,
          isVirtual: true,
          balance: effectiveBal,
          currency: 'USD',
        });

        // Check if resuming or auto-restarting trading from network glitch or reload
        const glitchState = autoRecoveryStorage.getGlitchReloadState();
        const shouldAutoRestart =
          (glitchState && glitchState.isPending && glitchState.shouldResumeAutoTrading) ||
          autoRecoveryStorage.loadAutoTradingState() ||
          isAutoTradingRef.current;

        if (glitchState && glitchState.isPending) {
          autoRecoveryStorage.clearGlitchReloadState();
          setNetworkRestoredNotification('Network reconnected! Session restored and trading continuing.');
          setTimeout(() => setNetworkRestoredNotification(null), 6000);
        }

        if (shouldAutoRestart) {
          setIsAutoTrading(true);
          isAutoTradingRef.current = true;
          autoRecoveryStorage.saveAutoTradingState(true);
          const currentStep = currentMartingaleStepRef.current;
          const currentStake = calculateCurrentStake();
          setBotStatusMessage(
            `[Auto-Restarted]: Auto-trading resumed from where it stopped. Preserved Martingale Step ${currentStep} ($${currentStake.toFixed(2)} stake).`
          );
        }

        // Reconcile and settle any in-flight trade that was running before reload
        reconcileRunningTradeAfterReloadRef.current();

        derivWs.setAppId(resolvedAppId);
        derivWs.setAccountId(demoId);
        derivWs.connect('DEMO', resolvedAppId);
        derivWs.subscribeTicks(params.symbol);
        fetchCandlesForMarket(params.symbol);
        return;
      }

      try {
        sessionAuthRef.current = { token: cleanToken };

        let liveAccount: DerivAccount | null = null;
        let authStatus: DerivUserStatus | null = null;
        let authAppId = resolvedAppId;
        let otpWsUrl: string | undefined = undefined;

        // 1. First attempt: Authenticate via backend /api/authorize gateway
        let backendOk = false;
        try {
          const res = await fetch('/api/authorize', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              token: cleanToken,
              appId: resolvedAppId,
              accountId: targetAccountId,
              isVirtual: targetIsVirtual,
            }),
          });

          const contentType = res.headers.get('content-type') || '';
          const rawText = await res.text();
          if (contentType.includes('application/json') || rawText.trim().startsWith('{')) {
            const data = JSON.parse(rawText);
            if (res.ok && data?.account) {
              backendOk = true;
              const authAccount = data.account;
              authStatus = data.status;
              otpWsUrl = authAccount.otpWsUrl;
              authAppId = authAccount.appId || resolvedAppId;

              liveAccount = {
                loginid: authAccount.loginid,
                currency: authAccount.currency || 'USD',
                balance: Number(authAccount.balance || 0),
                isVirtual: Boolean(authAccount.isVirtual),
                fullname: authAccount.fullname || authAccount.email || authAccount.loginid,
                email: authAccount.email || '',
                token: cleanToken,
                appId: authAppId,
                scopes: authAccount.scopes,
                accountList: authAccount.accountList,
                status: authStatus || undefined,
              };
            } else if (!res.ok && data?.error) {
              const authErr: any = new Error(data.error);
              if (data.code === 'INVALID_OR_EXPIRED_TOKEN' || data.code === 'INVALID_TOKEN_FORMAT' || res.status === 401) {
                authErr.isTokenRejected = true;
              }
              throw authErr;
            }
          }
        } catch (backendErr: any) {
          if (backendErr?.isTokenRejected) {
            throw backendErr;
          }
          const bMsg = backendErr?.message || '';
          if (bMsg && !bMsg.includes('Unexpected token') && !bMsg.includes('is not valid JSON')) {
            console.warn('[Backend Auth Gateway Warning]:', bMsg);
          }
        }

        // 2. Direct client-side Deriv authorization fallback:
        // Automatically kicks in if deployed on static host (Vercel, Netlify, GitHub Pages) without an active backend container
        if (!backendOk || !liveAccount) {
          console.log('[Auth Gateway]: Backend gateway returned non-JSON / 404. Falling back to direct Deriv API...');
          const directResult = await authorizeTokenDirectly(cleanToken, resolvedAppId, targetAccountId, targetIsVirtual);
          liveAccount = directResult.account;
          authStatus = directResult.status;
          otpWsUrl = directResult.otpWsUrl;
          authAppId = directResult.account.appId || resolvedAppId;
        }

        // Restore per-account trade history & starting balance without wiping across refresh
        const savedAccountTrades = autoRecoveryStorage.loadAccountTradeRecords(liveAccount.loginid);
        const activeTradesList = tradeRecordsRef.current.length > 0
          ? tradeRecordsRef.current
          : (savedAccountTrades.length > 0 ? savedAccountTrades : autoRecoveryStorage.loadTradeRecords());
        if (savedAccountTrades.length > 0 && tradeRecordsRef.current.length === 0) {
          setTradeRecords(savedAccountTrades);
        }
        const savedStartingBal =
          autoRecoveryStorage.loadAccountStartingBalance(liveAccount.loginid) ||
          autoRecoveryStorage.loadStartingBalance();
        const hasExistingHistory = activeTradesList.filter(t => t.status === 'won' || t.status === 'lost').length > 0;
        const effectiveStartingBal = (hasExistingHistory && savedStartingBal > 0)
          ? savedStartingBal
          : liveAccount.balance;

        accountRef.current = liveAccount;
        startingBalanceRef.current = effectiveStartingBal;
        currentBalanceRef.current = liveAccount.balance;
        setAccount(liveAccount);
        setStartingBalance(effectiveStartingBal);
        setCurrentBalance(liveAccount.balance);
        autoRecoveryStorage.saveStartingBalance(effectiveStartingBal);
        autoRecoveryStorage.saveAccountStartingBalance(liveAccount.loginid, effectiveStartingBal);
        setCurrency(liveAccount.currency);
        setConnectionState('authorized');
        setIsLoginModalOpen(false);
        setIsRestoringSession(false);
        setConnectionError(undefined);

        autoRecoveryStorage.saveActiveSession({
          token: cleanToken,
          appId: authAppId,
          accountId: liveAccount.loginid,
          isVirtual: Boolean(liveAccount.isVirtual),
          balance: liveAccount.balance,
          currency: liveAccount.currency,
          fullname: liveAccount.fullname,
        });

        // Check if resuming or auto-restarting trading from network glitch or reload
        const glitchState = autoRecoveryStorage.getGlitchReloadState();
        const shouldAutoRestart =
          (glitchState && glitchState.isPending && glitchState.shouldResumeAutoTrading) ||
          autoRecoveryStorage.loadAutoTradingState() ||
          isAutoTradingRef.current;

        if (glitchState && glitchState.isPending) {
          autoRecoveryStorage.clearGlitchReloadState();
          setNetworkRestoredNotification('Network reconnected! Session restored and trading continuing.');
          setTimeout(() => setNetworkRestoredNotification(null), 6000);
        }

        if (shouldAutoRestart) {
          setIsAutoTrading(true);
          isAutoTradingRef.current = true;
          autoRecoveryStorage.saveAutoTradingState(true);
          const currentStep = currentMartingaleStepRef.current;
          const currentStake = calculateCurrentStake();
          setBotStatusMessage(
            `[Auto-Restarted]: Auto-trading resumed from where it stopped. Preserved Martingale Step ${currentStep} ($${currentStake.toFixed(2)} stake).`
          );
        }

        const statusLabel = authStatus?.status?.includes('authenticated')
          ? 'Verified'
          : authStatus?.riskClassification
          ? `Risk: ${authStatus.riskClassification}`
          : 'Active';

        setBotStatusMessage(
          `Connected to Deriv account ${liveAccount.loginid}! Status: ${statusLabel} | Balance: ${liveAccount.balance.toFixed(2)} ${liveAccount.currency}`
        );

        // 3. Connect client WebSocket directly for real-time live trading and ticks
        derivWs.setAppId(authAppId);
        derivWs.setAccountId(liveAccount.loginid);
        derivWs.connect(cleanToken, authAppId, otpWsUrl);
        derivWs.subscribeTicks(params.symbol);
        fetchCandlesForMarket(params.symbol);

        // Reconcile and settle any in-flight running trade from before reload
        reconcileRunningTradeAfterReloadRef.current();
      } catch (err: any) {
        setIsRestoringSession(false);
        sessionAuthRef.current = null;
        derivWs.disconnect(false);
        setConnectionState('error');
        const rawMsg = err.message || 'Unable to authenticate with Deriv WebSocket.';
        const cleanMsg = rawMsg
          .replace(/<style[\s\S]*?<\/style>/gi, '')
          .replace(/<script[\s\S]*?<\/script>/gi, '')
          .replace(/<[^>]*>/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        const msg = /Unexpected token.*JSON|The page could not be found/i.test(cleanMsg)
          ? 'Connecting directly to Deriv API... Please click Connect again.'
          : /502|bad gateway|cloudflare|api\.derivws\.com/i.test(cleanMsg)
          ? 'Deriv Options API server (api.derivws.com) returned 502 Bad Gateway. Deriv servers are experiencing temporary service disruption. Please try again shortly or use the Free Demo mode.'
          : /WebSocket connection error|Could not open WebSocket|Could not establish WebSocket/i.test(cleanMsg)
          ? 'Could not connect to Deriv WebSocket gateway. Please check your internet connection, verify your API token, or click "Use Free Demo Account" to continue testing immediately.'
          : cleanMsg;
        setConnectionError(msg);
        setBotStatusMessage(`Authentication notice: ${msg}`);

        // Only clear saved active session when the token was explicitly rejected/invalid/expired;
        // transient network errors keep the user's selected Demo/Real session intact for next refresh.
        const isRejectedToken = Boolean(
          (err as any)?.isTokenRejected ||
          /invalid[\s_]?token|token is invalid|invalid_or_expired_token|invalid_token_format|expired/i.test(cleanMsg)
        );
        if (isRejectedToken) {
          autoRecoveryStorage.clearActiveSession();
          setAccount(null);
          accountRef.current = null;
          isLoggedOutRef.current = true;
        } else if (!accountRef.current) {
          isLoggedOutRef.current = true;
        }

        // Open LoginModal so user can easily enter a valid token or switch to Demo mode
        setIsLoginModalOpen(true);
      }
    },
    [params.symbol, authorizeTokenDirectly]
  );

  handleConnectRef.current = handleConnect;

  // Switch between Demo and Real accounts seamlessly
  const handleSwitchAccount = useCallback(
    async (newAccountId: string) => {
      const session = sessionAuthRef.current;
      if (!session || !session.token) return;
      const cleanToken = session.token;
      setBotStatusMessage(`Switching to account ${newAccountId}...`);

      try {
        const isPat = cleanToken.startsWith('pat_');
        const effectiveAppId = isPat ? (appId && appId !== '1089' ? appId : '33IM5dIMuFaBupAhk042L') : appId;

        // 1. Immediately locate the target account in our existing account list
        const targetAcc = (accountRef.current?.accountList || []).find(
          (a: any) => a.loginid === newAccountId
        );
        const isDemoAccount = Boolean(
          targetAcc?.is_virtual ||
          targetAcc?.account_type === 'demo' ||
          newAccountId.startsWith('VRTC') ||
          newAccountId.startsWith('DOT')
        );
        const targetCurr = targetAcc?.currency || 'USD';

        // Initial known balance for the target account (Demo defaults to 10,000, Real defaults to targetAcc.balance)
        const initialBal = (targetAcc && typeof targetAcc.balance === 'number' && !isNaN(targetAcc.balance))
          ? Number(targetAcc.balance)
          : (isDemoAccount ? 10000.0 : 0.0);

        // Save outgoing account's trade history & starting balance before switching
        const prevAccId = accountRef.current?.loginid;
        if (prevAccId && prevAccId !== newAccountId) {
          autoRecoveryStorage.saveAccountTradeRecords(prevAccId, tradeRecordsRef.current);
          if (startingBalanceRef.current > 0) {
            autoRecoveryStorage.saveAccountStartingBalance(prevAccId, startingBalanceRef.current);
          }
        }

        // Load target account's persisted trade history instead of wiping it
        const targetTrades = autoRecoveryStorage.loadAccountTradeRecords(newAccountId);
        const targetHasSettled = targetTrades.some((t) => t.status === 'won' || t.status === 'lost');
        const savedTargetStartBal = autoRecoveryStorage.loadAccountStartingBalance(newAccountId);
        const effectiveTargetStartBal = (targetHasSettled && savedTargetStartBal > 0)
          ? savedTargetStartBal
          : initialBal;

        // 2. Instantly update UI states (Starting balance, Current balance, Trade history, and Account)
        setCurrentBalance(initialBal);
        setStartingBalance(effectiveTargetStartBal);
        currentBalanceRef.current = initialBal;
        startingBalanceRef.current = effectiveTargetStartBal;
        autoRecoveryStorage.saveStartingBalance(effectiveTargetStartBal);
        autoRecoveryStorage.saveAccountStartingBalance(newAccountId, effectiveTargetStartBal);
        setTradeRecords(targetTrades);
        tradeRecordsRef.current = targetTrades;
        autoRecoveryStorage.saveTradeRecords(targetTrades);
        handledContractIdsRef.current.clear();
        settledContractOutcomesRef.current.clear();
        targetTrades.forEach((t) => {
          const cid = Number(t.contractId);
          if (!isNaN(cid) && cid > 0 && (t.status === 'won' || t.status === 'lost')) {
            settledContractOutcomesRef.current.set(cid, t.status);
            handledContractIdsRef.current.add(cid);
          }
        });
        autoTraderStartPnlOffsetRef.current = 0;
        autoRecoveryStorage.saveAutoTraderPnlBaseline(0);
        setCurrency(targetCurr);

        const nextFullName = isDemoAccount ? `Deriv Demo (${newAccountId})` : `Deriv Real (${newAccountId})`;
        setAccount((prev) => {
          if (!prev) return null;
          const updatedList = (prev.accountList || []).map((a: any) =>
            a.loginid === newAccountId ? { ...a, balance: initialBal, currency: targetCurr } : a
          );
          const updated: DerivAccount = {
            ...prev,
            loginid: newAccountId,
            balance: initialBal,
            currency: targetCurr,
            isVirtual: isDemoAccount,
            fullname: nextFullName,
            accountList: updatedList,
          };
          accountRef.current = updated;
          return updated;
        });

        setBotStatusMessage(`Switched to account ${newAccountId}. Balance: $${initialBal.toFixed(2)} ${targetCurr}`);

        autoRecoveryStorage.saveActiveSession({
          token: cleanToken,
          appId: effectiveAppId,
          accountId: newAccountId,
          isVirtual: isDemoAccount,
          balance: initialBal,
          currency: targetCurr,
          fullname: nextFullName,
        });

        derivWs.setAccountId(newAccountId);

        // Asynchronously hydrate full IndexedDB history for this account if >1000 trades exist
        autoRecoveryStorage.loadAccountTradeRecordsAsync(newAccountId).then((idbTrades) => {
          if (accountRef.current?.loginid === newAccountId && idbTrades.length > targetTrades.length) {
            setTradeRecords(idbTrades);
            tradeRecordsRef.current = idbTrades;
          }
        }).catch(() => {});

        // 3. Connect live WebSocket feed & fetch verified balance in the background
        if (isPat) {
          try {
            const otpRes = await fetch('/api/otp', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ token: cleanToken, accountId: newAccountId, appId: effectiveAppId }),
            });
            const contentType = otpRes.headers.get('content-type') || '';
            const rawText = await otpRes.text();
            if (contentType.includes('application/json') || rawText.trim().startsWith('{')) {
              const otpData = JSON.parse(rawText);
              if (otpData?.url) {
                derivWs.connect(cleanToken, effectiveAppId, otpData.url);
              }
            } else {
              // Direct OTP fetch fallback
              const directOtpRes = await fetch(`https://api.derivws.com/trading/v1/options/accounts/${encodeURIComponent(newAccountId)}/otp`, {
                method: 'POST',
                headers: {
                  Authorization: `Bearer ${cleanToken}`,
                  'Deriv-App-ID': effectiveAppId,
                  'Content-Type': 'application/json',
                },
              });
              const directRaw = await directOtpRes.text();
              if (directRaw.trim().startsWith('{')) {
                const directJson = JSON.parse(directRaw);
                const url = directJson?.data?.url || directJson?.url;
                if (url) derivWs.connect(cleanToken, effectiveAppId, url);
              }
            }
          } catch {}

          // Refresh live account balance from backend or direct Deriv Options API
          let fetchedBal: number | undefined;
          let fetchedCurr: string = targetCurr;
          try {
            const balRes = await fetch('/api/account/balance', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ token: cleanToken, accountId: newAccountId, appId: effectiveAppId }),
            });
            const contentType = balRes.headers.get('content-type') || '';
            const rawText = await balRes.text();
            if (contentType.includes('application/json') || rawText.trim().startsWith('{')) {
              const balData = JSON.parse(rawText);
              if (balData?.balance?.balance !== undefined) {
                fetchedBal = Number(balData.balance.balance);
                if (balData.balance.currency) fetchedCurr = balData.balance.currency;
              }
            }
          } catch {}

          if (typeof fetchedBal !== 'number') {
            try {
              const directAccRes = await fetch('https://api.derivws.com/trading/v1/options/accounts', {
                headers: {
                  Authorization: `Bearer ${cleanToken}`,
                  'Deriv-App-ID': effectiveAppId,
                },
              });
              if (directAccRes.ok) {
                const dData = await directAccRes.json();
                const list = dData?.data || [];
                const m = list.find((a: any) => a.account_id === newAccountId);
                if (m && typeof m.balance === 'number') {
                  fetchedBal = Number(m.balance);
                  if (m.currency) fetchedCurr = m.currency;
                }
              }
            } catch {}
          }

          if (typeof fetchedBal === 'number') {
            setCurrentBalance(fetchedBal);
            currentBalanceRef.current = fetchedBal;
            if (!targetHasSettled) {
              setStartingBalance(fetchedBal);
              startingBalanceRef.current = fetchedBal;
              autoRecoveryStorage.saveStartingBalance(fetchedBal);
              autoRecoveryStorage.saveAccountStartingBalance(newAccountId, fetchedBal);
            }
            if (fetchedCurr) setCurrency(fetchedCurr);
            setAccount((prev) => {
              if (!prev || prev.loginid !== newAccountId) return prev;
              const updatedList = (prev.accountList || []).map((a: any) =>
                a.loginid === newAccountId ? { ...a, balance: fetchedBal!, currency: fetchedCurr } : a
              );
              const updated: DerivAccount = {
                ...prev,
                balance: fetchedBal!,
                currency: fetchedCurr,
                accountList: updatedList,
              };
              accountRef.current = updated;
              return updated;
            });
            setBotStatusMessage(`Switched to account ${newAccountId}. Balance: $${fetchedBal.toFixed(2)} ${fetchedCurr}`);
          }
        } else {
          derivWs.connect(cleanToken, effectiveAppId);
        }
      } catch (err: any) {
        setBotStatusMessage(`Failed to switch account: ${err.message || 'Error switching account'}`);
      }
    },
    [appId]
  );

  // Handle Disconnect / Logout
  const handleDisconnect = useCallback(() => {
    isLoggedOutRef.current = true;
    if (reconnectSessionTimerRef.current) {
      clearTimeout(reconnectSessionTimerRef.current);
      reconnectSessionTimerRef.current = null;
    }
    const activeAccId = accountRef.current?.loginid;
    setIsAutoTrading(false);
    isAutoTradingRef.current = false;
    setAutoTraderStartedAt(null);
    autoTraderStartedAtRef.current = null;
    setAutoTraderStoppedElapsedMs(null);
    autoRecoveryStorage.saveAutoTraderTimer(null, null);
    activeTradesRef.current.clear();
    activeTradeRef.current = null;
    setActiveTrades([]);
    setActiveTradeCountdown(0);
    autoRecoveryStorage.clearActiveTrade();
    autoRecoveryStorage.clearActiveTrades();
    sessionAuthRef.current = null;
    derivWs.disconnect(false);
    setAccount(null);
    accountRef.current = null;
    setConnectionState('disconnected');
    setConnectionError(undefined);
    setIsRestoringSession(false);
    setIsNetworkGlitch(false);
    isNetworkGlitchRef.current = false;
    setNetworkRestoredNotification(null);
    setStartingBalance(0);
    setCurrentBalance(0);
    setTradeRecords([]);
    setCorrectedLossItems([]);
    autoTraderStartPnlOffsetRef.current = 0;
    autoRecoveryStorage.saveAutoTraderPnlBaseline(0);
    autoRecoveryStorage.clearActiveSession();
    autoRecoveryStorage.clearGlitchReloadState();
    autoRecoveryStorage.saveAutoTradingState(false);
    autoRecoveryStorage.clearTradeRecords();
    if (activeAccId) {
      autoRecoveryStorage.clearAccountTradeRecords(activeAccId);
      autoRecoveryStorage.clearAccountStartingBalance(activeAccId);
    }
    autoRecoveryStorage.clearCorrectedLossItems();
    setIsLoginModalOpen(true);
    setBotStatusMessage('Logged out of Deriv. Enter another API token or manage saved keys.');
  }, []);

  // Synchronize balance
  const handleSyncBalance = useCallback(async () => {
    const session = sessionAuthRef.current;
    if (!session || session.token.startsWith('DEMO')) return;
    try {
      const res = await fetch('/api/account/balance', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: session.token }),
      });
      const data = await res.json();
      if (res.ok && data.balance) {
        const bal = Number(data.balance.balance);
        setCurrentBalance(bal);
        if (data.balance.currency) setCurrency(data.balance.currency);
        setBotStatusMessage(`Balance updated: ${bal.toFixed(2)} ${data.balance.currency || 'USD'}`);
      }
    } catch {
      // ignore
    }
  }, []);

  // Clear all trade history (only triggered manually by user)
  const handleClearTradeHistory = useCallback(() => {
    const activeAccId = accountRef.current?.loginid;
    // Retain currently running active contract if one is open so live monitoring remains intact
    const openTrades = tradeRecordsRef.current.filter((t) => t.status === 'open');
    setTradeRecords(openTrades);
    tradeRecordsRef.current = openTrades;
    if (openTrades.length === 0) {
      autoRecoveryStorage.clearTradeRecords();
      if (activeAccId) autoRecoveryStorage.clearAccountTradeRecords(activeAccId);
    } else {
      autoRecoveryStorage.saveTradeRecords(openTrades);
      if (activeAccId) autoRecoveryStorage.saveAccountTradeRecords(activeAccId, openTrades);
    }
    handledContractIdsRef.current.clear();
    settledContractOutcomesRef.current.clear();
    derivOfficialSettledIdsRef.current.clear();
    pendingBrokerSettlementRef.current.clear();
    pendingContinuousCandleRef.current = {};
    deferredSmcReentryRef.current = {};
    autoTraderStartPnlOffsetRef.current = 0;
    autoRecoveryStorage.saveAutoTraderPnlBaseline(0);

    // Reset starting balance and P&L baseline only when user explicitly decides to delete trade history
    const freshStartBal = currentBalanceRef.current > 0 ? currentBalanceRef.current : 0;
    setStartingBalance(freshStartBal);
    startingBalanceRef.current = freshStartBal;
    autoRecoveryStorage.saveStartingBalance(freshStartBal);
    if (activeAccId && freshStartBal > 0) {
      autoRecoveryStorage.saveAccountStartingBalance(activeAccId, freshStartBal);
    }
    setCorrectedLossItems([]);
    autoRecoveryStorage.clearCorrectedLossItems();
    const baselineMaxMode = currentModeRef.current > 0 ? currentModeRef.current : 0;
    setMaxModeReached(baselineMaxMode);
    maxModeReachedRef.current = baselineMaxMode;
    autoRecoveryStorage.saveMartingaleState({ maxModeReached: baselineMaxMode });

    setBotStatusMessage('[TRADE HISTORY CLEARED]: All past trade records removed and P&L reset to $0.00.');
  }, []);

  const handleTradeCompletedRef = useRef(handleTradeCompleted);
  handleTradeCompletedRef.current = handleTradeCompleted;

  // Reconcile and settle any in-flight running trade after browser auto-refresh or reload
  const reconcileRunningTradeAfterReload = useCallback(async () => {
    // 1. Synchronously gather ALL running in-flight trades across all storages
    const allCandidates: TradeRecord[] = [];
    const now = Date.now();
    const curSec = Math.floor(now / 1000);
    const curCandle = curSec - (curSec % 60);

    const isRunning = (t?: TradeRecord | null) =>
      Boolean(t && t.status === 'open' && t.contractId);

    const multiFromStorage = autoRecoveryStorage.loadActiveTrades();
    if (Array.isArray(multiFromStorage)) {
      multiFromStorage.forEach((t) => {
        if (isRunning(t) && !allCandidates.some((x) => x.contractId === t.contractId)) allCandidates.push(t);
      });
    }
    const singleFromStorage = autoRecoveryStorage.loadActiveTrade();
    if (singleFromStorage && isRunning(singleFromStorage) && !allCandidates.some((x) => x.contractId === singleFromStorage.contractId)) {
      allCandidates.push(singleFromStorage);
    }
    const openFromHistory = tradeRecordsRef.current.filter((t) => isRunning(t));
    openFromHistory.forEach((t) => {
      if (!allCandidates.some((x) => x.contractId === t.contractId)) allCandidates.push(t);
    });
    for (const t of activeTradesRef.current.values()) {
      if (isRunning(t) && !allCandidates.some((x) => x.contractId === t.contractId)) allCandidates.push(t);
    }

    if (allCandidates.length === 0) return;

    // 2. IMMEDIATELY (synchronously before any async network await) register and lock all running trades!
    let minRemaining = 59;
    for (const t of allCandidates) {
      if (t.symbol) {
        activeTradesRef.current.set(t.symbol, t);
        marketLastExecutedCandleEpochRef.current[t.symbol] = curCandle;
      }
      const cId = Number(t.contractId);
      if (cId > 0 && !isTradeRecordVirtual(t)) {
        derivWs.subscribeProposalOpenContract(cId);
      }
      const rem = Math.max(0, getTradeTargetSettleSec(t) - curSec);
      if (rem < minRemaining) minRemaining = rem;
    }

    if (!activeTradeRef.current && allCandidates.length > 0) {
      activeTradeRef.current = allCandidates[0];
    }
    setActiveTrades(Array.from(activeTradesRef.current.values()));
    setActiveTradeCountdown(minRemaining);
    autoRecoveryStorage.saveActiveTrades(Array.from(activeTradesRef.current.values()));

    // 3. For any trade that is STILL RUNNING (< candle :59s settlement target), maintain its position!
    const nowSecReconcile = Math.floor(Date.now() / 1000);
    const stillRunning = allCandidates.filter((t) => nowSecReconcile < getTradeTargetSettleSec(t));

    if (stillRunning.length > 0) {
      const msgs = stillRunning.map((t) => {
        const rem = Math.max(0, getTradeTargetSettleSec(t) - nowSecReconcile);
        return `#${t.contractId} on ${t.symbolName || t.symbol} (${rem}s remaining)`;
      });
      setBotStatusMessage(
        `[Trade In-Flight Resumed]: Position maintained: ${msgs.join(', ')}. Monitoring running position without opening duplicate trades.`
      );
    }

    // 4. For any trade that EXPIRED during glitch (>= candle :59s settlement target), settle it
    const expiredTrades = allCandidates.filter((t) => nowSecReconcile >= getTradeTargetSettleSec(t));

    for (const runningTrade of expiredTrades) {
      const cId = Number(runningTrade.contractId);
      if (isNaN(cId) || cId <= 0) continue;
      if (settledContractOutcomesRef.current.get(cId) === 'won') continue;

      if (isTradeRecordVirtual(runningTrade) || runningTrade.isVirtualTrade) {
        settleOpenTrade(runningTrade);
        continue;
      }

      setBotStatusMessage(`[Glitch Recovery]: In-flight trade #${cId} found. Fetching exit digit and settlement status from Deriv...`);

      const savedSession = autoRecoveryStorage.loadActiveSession();
      const tokenToUse = savedSession?.token || sessionAuthRef.current?.token || 'DEMO';
      const accountId = savedSession?.accountId || accountRef.current?.loginid;
      const appIdToUse = savedSession?.appId || appId;

      try {
        const detailsRes = await fetch('/api/contract/details', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            token: tokenToUse,
            contractId: cId,
            accountId,
            appId: appIdToUse,
          }),
        });

        if (detailsRes.ok) {
          const details = await detailsRes.json();
          const nowSecDetail = Math.floor(Date.now() / 1000);
          const targetSettleSec = getTradeTargetSettleSec(runningTrade);
          const isExpired = details.is_expired === 1 || details.status === 'won' || details.status === 'lost' || nowSecDetail >= targetSettleSec;

          if (!isExpired && details.status === 'open') {
            activeTradesRef.current.set(runningTrade.symbol!, runningTrade);
            setActiveTrades(Array.from(activeTradesRef.current.values()));
            activeTradeRef.current = runningTrade;
            const remainingSec = Math.max(0, targetSettleSec - nowSecDetail);
            setActiveTradeCountdown(remainingSec);
            derivWs.subscribeProposalOpenContract(cId);
            setBotStatusMessage(
              `[Trade In-Flight Resumed]: Monitoring Trade #${cId} (${remainingSec}s remaining). Auto-settling at 59s.`
            );
            continue;
          }

          // Contract is finished: extract exit spot, exit digit, and calculate win/loss
          const entrySpot = Number(details.entry_spot ?? runningTrade.entrySpot ?? 100);
          const exitQuote = Number(details.exit_tick ?? details.current_spot ?? entrySpot);
          const exitDigit = parseInt(exitQuote.toFixed(2).slice(-1), 10);

          let won = false;
          if (details.status === 'won') {
            won = true;
          } else if (details.status === 'lost') {
            won = false;
          } else if (typeof details.profit === 'number' && details.profit > 0) {
            won = true;
          } else if (runningTrade.contractType === 'CALL') {
            won = exitQuote > entrySpot;
          } else if (runningTrade.contractType === 'PUT') {
            won = exitQuote < entrySpot;
          } else if (runningTrade.contractType === 'DIGITEVEN') {
            won = exitDigit % 2 === 0;
          } else if (runningTrade.contractType === 'DIGITODD') {
            won = exitDigit % 2 !== 0;
          } else {
            won = exitQuote > entrySpot;
          }

          const stake = Number(runningTrade.stake || 1);
          const payout = Number(details.payout || runningTrade.payout || (stake * 1.84));
          const profit = won ? Number((payout - stake).toFixed(2)) : -stake;

          const isVirtual = isTradeRecordVirtual(runningTrade);
          const settledRecord: TradeRecord = {
            ...runningTrade,
            id: runningTrade.id && runningTrade.id.startsWith('VIRTUAL-')
              ? runningTrade.id
              : (isVirtual ? `VIRTUAL-${cId}` : (runningTrade.id || String(cId))),
            contractId: cId,
            exitSpot: exitQuote,
            exitBarrier: formatSpotPrice(exitQuote, runningTrade.symbol),
            sellTime: Date.now(),
            payout: payout,
            profit: profit,
            status: won ? 'won' : 'lost',
            settleTimeRemaining: 0,
            settleTriggered: true,
            isVirtualTrade: isVirtual,
          };

          handleTradeCompletedRef.current(settledRecord, true);
          if (runningTrade.symbol) {
            activeTradesRef.current.delete(runningTrade.symbol);
          }
          setActiveTrades(Array.from(activeTradesRef.current.values()));
          autoRecoveryStorage.saveActiveTrades(Array.from(activeTradesRef.current.values()));
          if (activeTradeRef.current?.contractId === runningTrade.contractId) {
            autoRecoveryStorage.clearActiveTrade();
          }

          setBotStatusMessage(
            `[Glitch Recovery Settled]: Trade #${cId} settled as ${won ? 'WON' : 'LOST'} (Exit: ${exitQuote.toFixed(2)}, Exit Digit: ${exitDigit}, PnL: ${profit >= 0 ? `+$${profit.toFixed(2)}` : `-$${Math.abs(profit).toFixed(2)}`}). ${won ? 'Martingale reset to base stake.' : 'Martingale applied.'} Market analysis continuing...`
          );
        }
      } catch (err) {
        console.warn('Failed to reconcile in-flight trade:', err);
      }
    }
  }, [appId, getTradeTargetSettleSec, settleOpenTrade]);

  const reconcileRunningTradeAfterReloadRef = useRef(reconcileRunningTradeAfterReload);
  reconcileRunningTradeAfterReloadRef.current = reconcileRunningTradeAfterReload;

  // Full auto-recovery function when network is restored from a glitch:
  // Re-syncs candles, recalculates SMC indicators, reconciles balances and open contracts,
  // and resumes auto-trading from where it stopped without resetting the Martingale progression.
  const handleFullNetworkRecovery = useCallback(
    async (sourceMsg?: string) => {
      setIsNetworkGlitch(false);
      isNetworkGlitchRef.current = false;
      const notice = sourceMsg || 'Network restored! Re-syncing candles, SMC indicators, and account balance...';
      setNetworkRestoredNotification(notice);
      setTimeout(() => setNetworkRestoredNotification(null), 5000);

      const curSymbol = paramsRef.current.symbol;

      // 1. Re-subscribe to fresh historical 1m candles and ticks directly from Deriv WebSocket
      derivWs.subscribeTicks(curSymbol);
      derivWs.subscribeCandles(curSymbol, 60, 120);
      fetchCandlesForMarket(curSymbol);

      // 2. If multi-market enabled, refresh candles & SMC for all selected volatilities directly from Deriv
      if (multiMarketEnabledRef.current) {
        derivWs.subscribeMultiMarkets(selectedMarketsRef.current);
      }

      // 3. Synchronize account balance
      const session = sessionAuthRef.current;
      if (session && !session.token.startsWith('DEMO')) {
        try {
          const balRes = await fetch('/api/account/balance', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token: session.token, appId }),
          });
          const balData = await balRes.json();
          if (balData.balance) {
            const newBal = Number(balData.balance.balance);
            setCurrentBalance(newBal);
          }
        } catch {}
      }

      // 4. Settle expired in-flight trades if needed, maintain and resubscribe running positions
      const nowSecRecovery = Math.floor(Date.now() / 1000);
      const currentTrades = Array.from(activeTradesRef.current.values());
      for (const openTrade of currentTrades) {
        if (openTrade && openTrade.status === 'open') {
          if (nowSecRecovery >= getTradeTargetSettleSec(openTrade)) {
            settleOpenTrade(openTrade);
          } else {
            if (openTrade.contractId) derivWs.subscribeProposalOpenContract(Number(openTrade.contractId));
          }
        }
      }
      if (currentTrades.length === 0 && activeTradeRef.current && activeTradeRef.current.status === 'open') {
        if (nowSecRecovery >= getTradeTargetSettleSec(activeTradeRef.current)) {
          settleOpenTrade(activeTradeRef.current);
        } else {
          if (activeTradeRef.current.contractId) derivWs.subscribeProposalOpenContract(Number(activeTradeRef.current.contractId));
        }
      }

      // 5. Seamlessly resume auto-trading without resetting Martingale!
      if (isAutoTradingRef.current) {
        const currentStake = calculateCurrentStake();
        const step = currentMartingaleStepRef.current;
        setBotStatusMessage(
          `[Network Restored]: Resumed live feeds & SMC calculations. Auto-trading active at Step ${step} ($${currentStake.toFixed(2)} stake).`
        );
      } else {
        setBotStatusMessage('[Network Restored]: Market feeds, candles, and SMC indicator readings resumed successfully.');
      }
    },
    [appId, calculateCurrentStake, settleOpenTrade, getTradeTargetSettleSec]
  );

  const handleFullNetworkRecoveryRef = useRef(handleFullNetworkRecovery);
  handleFullNetworkRecoveryRef.current = handleFullNetworkRecovery;

  const cancelGlitchCountdown = useCallback((reason?: string) => {
    setIsNetworkGlitch(false);
    isNetworkGlitchRef.current = false;
    if (reason) {
      setBotStatusMessage(`[Market Active]: ${reason}`);
    }
  }, []);
  const cancelGlitchCountdownRef = useRef(cancelGlitchCountdown);
  cancelGlitchCountdownRef.current = cancelGlitchCountdown;

  // Handle backend auto-refresh without browser reload or countdown session:
  // "Instead of auto refreshing the browser, you're just going to do the auto refresh in the back end.
  // Stop auto refreshing the browser, stop that auto refreshing session, stop it. Don't even show it."
  const lastBackendRefreshTimeRef = useRef<number>(0);

  const handleBackendAutoRefresh = useCallback((reason?: string) => {
    if (isLoggedOutRef.current || (!accountRef.current && !sessionAuthRef.current)) {
      return;
    }

    const now = Date.now();
    if (now - lastBackendRefreshTimeRef.current < 500) {
      return;
    }
    lastBackendRefreshTimeRef.current = now;

    const activeSession = autoRecoveryStorage.loadActiveSession() || (accountRef.current ? {
      token: accountRef.current.token,
      appId: accountRef.current.appId || appId,
      accountId: accountRef.current.loginid,
      isVirtual: accountRef.current.isVirtual,
      balance: currentBalanceRef.current,
      currency: currency,
    } : null);

    if (!activeSession || !activeSession.token) {
      return;
    }

    // 1. Silently save recovery snapshot to autoRecoveryStorage in case of offline session
    autoRecoveryStorage.saveFullSnapshot({
      params: paramsRef.current,
      strategyId: selectedStrategyRef.current.id,
      isAutoTrading: isAutoTradingRef.current,
      currentMartingaleStep: currentMartingaleStepRef.current,
      cycleLossCount: cycleLossCountRef.current,
      isPausedAwaitingSignal: isPausedAwaitingSignalRef.current,
      recoveryLockedMarket: recoveryLockedMarketRef.current,
      startingBalance: startingBalanceRef.current,
      accumulatedLoss: accumulatedLossRef.current,
      currentPhase: currentPhaseRef.current,
      isInVirtualCount: isInVirtualCountRef.current,
      virtualCountLosses: virtualCountLossesRef.current,
      isInModeShiftVirtual: isInModeShiftVirtualRef.current,
      modeShiftVirtualLosses: modeShiftVirtualLossesRef.current,
      isInVirtualShift: isInVirtualShiftRef.current,
      virtualShiftRealLosses: virtualShiftRealLossesRef.current,
      virtualShiftLossCount: virtualShiftLossCountRef.current,
      autopilotAccumulatedLoss: autopilotAccumulatedLossRef.current,
      autopilotRealLossStreak: autopilotRealLossStreakRef.current,
      autopilotVirtualLossCount: autopilotVirtualLossCountRef.current,
      autopilotVirtualWinCount: autopilotVirtualWinCountRef.current,
      autopilotIsVirtual: autopilotIsVirtualRef.current,
      autopilotSessionPnl: autopilotSessionPnlRef.current,
      trades: tradeRecordsRef.current,
      activeTrade: activeTradeRef.current,
      activeTrades: Array.from(activeTradesRef.current.values()),
      session: activeSession,
      multiMarketMaximized: autoRecoveryStorage.loadMultiMarketMaximized(),
      reason: reason || 'Background reconnect triggered.',
    });

    // 2. Perform backend auto-reconnect without browser reload or countdown session
    setBotStatusMessage('[Backend Auto-Refresh]: System disconnected. Reconnecting gateway & restoring live feeds immediately...');
    derivWs.reconnectBackend(reason);

    // If connection does not become authorized within 2.5s, trigger handleConnect to guarantee full session restore
    if (activeSession && activeSession.token) {
      if (reconnectSessionTimerRef.current) clearTimeout(reconnectSessionTimerRef.current);
      reconnectSessionTimerRef.current = setTimeout(() => {
        if (!isLoggedOutRef.current && (accountRef.current || sessionAuthRef.current) && connectionStateRef.current !== 'authorized') {
          console.log('[Auto-Recovery]: Auto-reconnecting active session in backend...');
          handleConnectRef.current(
            activeSession.token,
            activeSession.appId || appId,
            activeSession.accountId,
            activeSession.isVirtual
          ).catch(() => {});
        }
      }, 2500);
    }

    // 3. Immediately re-fetch candles & restore all functionalities
    const currentSymbol = paramsRef.current.symbol;
    fetchCandlesForMarket(currentSymbol);
    if (multiMarketEnabledRef.current) {
      derivWs.subscribeMultiMarkets(selectedMarketsRef.current);
    }

    // 4. Settle expired in-flight trades if needed, maintain and resubscribe running positions
    const nowSecRefresh = Math.floor(Date.now() / 1000);
    const runningTrades = Array.from(activeTradesRef.current.values());
    for (const openTrade of runningTrades) {
      if (openTrade && openTrade.status === 'open') {
        if (nowSecRefresh >= getTradeTargetSettleSec(openTrade)) {
          settleOpenTrade(openTrade);
        } else {
          if (openTrade.contractId) derivWs.subscribeProposalOpenContract(Number(openTrade.contractId));
        }
      }
    }
    if (runningTrades.length === 0 && activeTradeRef.current && activeTradeRef.current.status === 'open') {
      if (nowSecRefresh >= getTradeTargetSettleSec(activeTradeRef.current)) {
        settleOpenTrade(activeTradeRef.current);
      } else {
        if (activeTradeRef.current.contractId) derivWs.subscribeProposalOpenContract(Number(activeTradeRef.current.contractId));
      }
    }

    // 5. If auto-trading was active, seamlessly ensure trading continues without freezing
    if (isAutoTradingRef.current) {
      setIsAutoTrading(true);
      const step = currentMartingaleStepRef.current;
      const currentStake = calculateCurrentStake();
      setBotStatusMessage(
        `[Backend Reconnected]: Live market feeds & SMC signals resumed. Auto-trading active at Step ${step} ($${currentStake.toFixed(2)}).`
      );
    } else {
      setBotStatusMessage('[Backend Reconnected]: Live market feeds & SMC indicator readings active.');
    }
  }, [appId, currency, calculateCurrentStake, settleOpenTrade, getTradeTargetSettleSec]);

  const handleBackendAutoRefreshRef = useRef(handleBackendAutoRefresh);
  handleBackendAutoRefreshRef.current = handleBackendAutoRefresh;

  const handleManualRefreshBrowser = useCallback(() => {
    if (isLoggedOutRef.current || (!accountRef.current && !sessionAuthRef.current)) return;
    // Reconnect connection in the backend without reloading the browser page
    handleBackendAutoRefresh('Manual connection reconnect requested.');
    fetchCandlesForMarket(paramsRef.current.symbol);
  }, [handleBackendAutoRefresh]);

  const handleManualRetryNetwork = useCallback(() => {
    if (isLoggedOutRef.current || (!accountRef.current && !sessionAuthRef.current)) return;
    setBotStatusMessage('Searching for network connection and reconnecting gateway in background...');
    derivWs.reconnectBackend('Manual connection reconnect triggered.');
    fetchCandlesForMarket(paramsRef.current.symbol);
  }, []);

  const mountTimeRef = useRef<number>(Date.now());
  const isBlinkRefreshingRef = useRef<boolean>(false);

  /**
   * Immediately auto-refreshes quick in the blink of an eye upon network glitch,
   * showing that the network is disconnected and preserving all trading settings.
   */
  const triggerInstantGlitchBlinkRefresh = useCallback((reason?: string) => {
    if (isBlinkRefreshingRef.current) return;
    isBlinkRefreshingRef.current = true;

    // 1. Immediately show that the network is disconnected and that is all
    setNetworkSignal({
      level: 'none',
      bars: 0,
      latencyMs: 0,
      speedMbps: 0,
      speedText: '0.0 Mbps',
      jitterMs: 0,
      isOnline: false,
      statusText: 'DISCONNECTED',
      lastChecked: Date.now(),
      isBeeping: false,
    });
    setConnectionState('disconnected');
    setBotStatusMessage('[Network Disconnected]: Auto-refreshing in the blink of an eye to reconnect...');

    // 2. Silently save every single setting, trading parameter, Martingale progression, trades, balance & session
    const currentMultiMarketMaximized = autoRecoveryStorage.loadMultiMarketMaximized();
    autoRecoveryStorage.saveFullSnapshot({
      params: paramsRef.current,
      strategyId: selectedStrategyRef.current.id,
      isAutoTrading: isAutoTradingRef.current,
      currentMartingaleStep: currentMartingaleStepRef.current,
      cycleLossCount: cycleLossCountRef.current,
      isPausedAwaitingSignal: isPausedAwaitingSignalRef.current,
      recoveryLockedMarket: recoveryLockedMarketRef.current,
      startingBalance: startingBalanceRef.current,
      accumulatedLoss: accumulatedLossRef.current,
      currentPhase: currentPhaseRef.current,
      isInVirtualCount: isInVirtualCountRef.current,
      virtualCountLosses: virtualCountLossesRef.current,
      isInModeShiftVirtual: isInModeShiftVirtualRef.current,
      modeShiftVirtualLosses: modeShiftVirtualLossesRef.current,
      isInVirtualShift: isInVirtualShiftRef.current,
      virtualShiftRealLosses: virtualShiftRealLossesRef.current,
      virtualShiftLossCount: virtualShiftLossCountRef.current,
      autopilotAccumulatedLoss: autopilotAccumulatedLossRef.current,
      autopilotRealLossStreak: autopilotRealLossStreakRef.current,
      autopilotVirtualLossCount: autopilotVirtualLossCountRef.current,
      autopilotVirtualWinCount: autopilotVirtualWinCountRef.current,
      autopilotIsVirtual: autopilotIsVirtualRef.current,
      autopilotSessionPnl: autopilotSessionPnlRef.current,
      trades: tradeRecordsRef.current,
      activeTrade: activeTradeRef.current,
      activeTrades: Array.from(activeTradesRef.current.values()),
      session: autoRecoveryStorage.loadActiveSession() || (accountRef.current ? {
        token: accountRef.current.token,
        appId: accountRef.current.appId || appId,
        accountId: accountRef.current.loginid,
        isVirtual: accountRef.current.isVirtual,
        balance: currentBalanceRef.current,
        currency: currency,
      } : null),
      multiMarketMaximized: currentMultiMarketMaximized,
      reason: reason || 'Network glitch detected: auto-refreshing quick in the blink of an eye.',
    });

    try {
      localStorage.setItem('deriv_multi_market_enabled', String(multiMarketEnabledRef.current));
      localStorage.setItem('deriv_multi_market_symbols', JSON.stringify(selectedMarketsRef.current));
      localStorage.setItem('deriv_multimarket_maximized', String(currentMultiMarketMaximized));
    } catch {}

    // 3. Auto-refresh quick in the blink of an eye (350ms)
    setTimeout(() => {
      window.location.reload();
    }, 350);
  }, [appId, currency]);

  const triggerInstantGlitchBlinkRefreshRef = useRef(triggerInstantGlitchBlinkRefresh);
  triggerInstantGlitchBlinkRefreshRef.current = triggerInstantGlitchBlinkRefresh;

  // Continuous real-time network speed calculation & Disconnect Listener
  useEffect(() => {
    const unsubSignal = networkEngine.subscribe((sig) => {
      setNetworkSignal(sig);
    });

    const unsubDisconnect = networkEngine.onDisconnect((reason) => {
      if (isLoggedOutRef.current || (!accountRef.current && !sessionAuthRef.current)) return;
      // User requested: "If the system is disconnected, it should apply a back-end refresh immediately."
      handleBackendAutoRefreshRef.current(reason || 'NetworkEngine disconnected: applying backend refresh immediately');
    });

    return () => {
      unsubSignal();
      unsubDisconnect();
    };
  }, []);

  // Network Watchdog:
  // User requested: "If the system is disconnected, it should apply a back-end refresh immediately."
  useEffect(() => {
    const watchdogInterval = setInterval(() => {
      if (isLoggedOutRef.current || (!accountRef.current && !sessionAuthRef.current)) return;
      const timeSinceMount = (Date.now() - mountTimeRef.current) / 1000;
      if (timeSinceMount < 4.0) return; // Allow initial mount and socket handshake to complete

      const silentSec = (Date.now() - lastCandleDataTimeRef.current) / 1000;
      const isInternetOffline = typeof navigator !== 'undefined' && !navigator.onLine;
      const isUnresponsive = connectionState === 'disconnected' || connectionState === 'error';
      const isSignalDisconnected = networkSignal.bars === 0 || !networkSignal.isOnline;

      // User requested: "If the system is disconnected, it should apply a back-end refresh immediately."
      if (isUnresponsive || isSignalDisconnected || isInternetOffline || (silentSec >= 20.0 && !derivWs.getIsSimulated())) {
        handleBackendAutoRefreshRef.current(
          isInternetOffline
            ? 'Internet offline: applying backend refresh immediately'
            : isUnresponsive
            ? 'Gateway disconnected: applying backend refresh immediately'
            : isSignalDisconnected
            ? 'Signal lost: applying backend refresh immediately'
            : `Feed silent for ${Math.floor(silentSec)}s: applying backend refresh immediately`
        );
        return;
      }

      // If feed is mildly lagging on a poor network (8-19s), softly re-request candles and ticks in background WITHOUT refreshing
      if (silentSec >= 8.0 && !isInternetOffline) {
        derivWs.subscribeTicks(paramsRef.current.symbol);
        fetchCandlesForMarket(paramsRef.current.symbol);
      }
    }, 1500);

    const handleOffline = () => {
      if (isLoggedOutRef.current || (!accountRef.current && !sessionAuthRef.current)) return;
      handleBackendAutoRefreshRef.current('Internet offline: applying backend refresh immediately');
    };
    window.addEventListener('offline', handleOffline);

    return () => {
      clearInterval(watchdogInterval);
      window.removeEventListener('offline', handleOffline);
    };
  }, [connectionState, networkSignal]);

  // Set up WebSocket event listeners for live market price ticks and account updates
  useEffect(() => {
    derivWs.setHandlers({
      onSignalStrength: (sig) => {
        setNetworkSignal(sig);
      },
      onConnectionChange: (state, error) => {
        setConnectionState(state);
        if (state === 'authorized' || state === 'connected') {
          setIsNetworkGlitch(false);
          isNetworkGlitchRef.current = false;
          if (state === 'authorized') {
            setIsLoginModalOpen(false);
            setConnectionError(undefined);
          }
          // Fetch latest candles so chart is immediately fresh
          fetchCandlesForMarket(paramsRef.current.symbol);
          reconcileRunningTradeAfterReloadRef.current();

          // Resubscribe all running in-flight trades to proposal_open_contract
          for (const t of activeTradesRef.current.values()) {
            if (t && t.contractId && t.status === 'open') {
              derivWs.subscribeProposalOpenContract(Number(t.contractId));
            }
          }

          // If auto-trading was running, seamlessly resume trading in the background
          if (isAutoTradingRef.current) {
            const currentStake = calculateCurrentStake();
            const step = currentMartingaleStepRef.current;
            setBotStatusMessage(
              `[Backend Reconnected]: Live market feeds & SMC signals resumed. Auto-trading active at Step ${step} ($${currentStake.toFixed(2)}).`
            );
            if (selectedStrategyRef.current.id === 'continuous_trade') {
              checkAndExecuteContinuousTradeRef.current();
            } else if (selectedStrategyRef.current.id === 'smc_structure_confluence') {
              checkAndExecuteSmcBreakRef.current();
            }
          } else {
            setBotStatusMessage('[Backend Reconnected]: Live market feeds and SMC indicator readings active.');
          }
        } else if (state === 'connecting') {
          setBotStatusMessage('Connecting to Deriv WebSocket gateway in background...');
        } else if (state === 'disconnected') {
          if (isLoggedOutRef.current || (!accountRef.current && !sessionAuthRef.current)) {
            setBotStatusMessage('Logged out of Deriv. Enter an API token to connect.');
            return;
          }
          setBotStatusMessage('[Disconnected]: Applying back-end refresh immediately...');
          // User request: "If the system is disconnected, it should apply a back-end refresh immediately."
          handleBackendAutoRefreshRef.current('WebSocket disconnected: applying back-end refresh immediately');
        } else if (state === 'error') {
          if (isLoggedOutRef.current || (!accountRef.current && !sessionAuthRef.current)) {
            return;
          }
          // Do not leak background market feed or tick socket reconnections into LoginModal connectionError
          setBotStatusMessage(`[Connection error: ${error || 'Unknown'}]: Applying back-end refresh immediately...`);
          // User request: "If the system is disconnected, it should apply a back-end refresh immediately."
          handleBackendAutoRefreshRef.current(`Connection error: ${error || 'unknown'}`);
        }
      },
      onNetworkGlitch: (isGlitch, message) => {
        if (isLoggedOutRef.current || (!accountRef.current && !sessionAuthRef.current)) return;
        if (isGlitch) {
          setIsNetworkGlitch(true);
          isNetworkGlitchRef.current = true;
          handleBackendAutoRefreshRef.current(message);
        } else {
          setIsNetworkGlitch(false);
          isNetworkGlitchRef.current = false;
        }
      },
      onAccount: (acc) => {
        const prevAcc = accountRef.current;
        // Never allow background fallback authorizations to overwrite the user's currently selected accountId / Demo selection
        if (prevAcc && prevAcc.loginid && acc.loginid && prevAcc.loginid !== acc.loginid) {
          setAccount((prev) => {
            if (!prev) return acc;
            const updated: DerivAccount = {
              ...prev,
              accountList: (prev.accountList && prev.accountList.length > 0) ? prev.accountList : acc.accountList,
            };
            accountRef.current = updated;
            return updated;
          });
          return;
        }
        setAccount((prev) => {
          const merged = { ...(prev || {}), ...acc } as DerivAccount;
          accountRef.current = merged;
          return merged;
        });
        if (acc.currency) setCurrency(acc.currency);
        if (typeof acc.balance === 'number') {
          setCurrentBalance(acc.balance);
          currentBalanceRef.current = acc.balance;
        }
      },
      onAccountStatus: (status) => {
        setAccount((prev) => (prev ? { ...prev, status } : null));
        const statusLabel = status?.status?.includes('authenticated')
          ? 'Verified'
          : status?.riskClassification
          ? `Risk: ${status.riskClassification}`
          : 'Active';
        setBotStatusMessage((prev) => `${prev} [Status: ${statusLabel}]`);
      },
      onBalance: (bal, curr) => {
        setCurrentBalance(bal);
        currentBalanceRef.current = bal;
        if (curr) setCurrency(curr);
        setAccount((prev) => {
          if (!prev) return null;
          const updatedAccountList = (prev.accountList || []).map((a: any) =>
            a.loginid === prev.loginid ? { ...a, balance: bal, currency: curr || a.currency } : a
          );
          const updated: DerivAccount = {
            ...prev,
            balance: bal,
            currency: curr || prev.currency,
            accountList: updatedAccountList,
          };
          accountRef.current = updated;
          return updated;
        });

        // When switching accounts or at start of session before any trades are settled,
        // synchronize startingBalance with the live account balance so starting and current match
        const completedTrades = tradeRecordsRef.current.filter(
          (t) => t.status === 'won' || t.status === 'lost'
        );
        if (completedTrades.length === 0) {
          setStartingBalance(bal);
          startingBalanceRef.current = bal;
          autoRecoveryStorage.saveStartingBalance(bal);
          if (accountRef.current?.loginid) {
            autoRecoveryStorage.saveAccountStartingBalance(accountRef.current.loginid, bal);
          }
        }
      },
      onTick: (tick) => {
        const now = Date.now();
        lastCandleDataTimeRef.current = now;
        if (isNetworkGlitchRef.current) {
          cancelGlitchCountdownRef.current('Live candlestick prices updating.');
        }
        networkEngine.recordTickReceived();
        inBuiltSearcher.stopSearching();
        const tickSym = tick.symbol || paramsRef.current.symbol;
        marketTicksRef.current[tickSym] = tick;
        marketTickReceivedAtRef.current[tickSym] = now;

        // If it matches currently selected main chart symbol, update main ticks & candles
        if (tickSym === paramsRef.current.symbol) {
          setTicks((prev) => {
            const updated = [...prev, tick];
            return updated.length > 50 ? updated.slice(-50) : updated;
          });

          setCandles((prev) => {
            const tickMinute = tick.epoch - (tick.epoch % 60);
            if (prev.length === 0) {
              // Wait for onCandles to deliver the full 120 standard Deriv historical bars
              return prev;
            }
            const lastCandle = prev[prev.length - 1];
            if (lastCandle.epoch === tickMinute) {
              const updated = [...prev];
              updated[updated.length - 1] = {
                ...lastCandle,
                high: Math.max(lastCandle.high, tick.quote),
                low: Math.min(lastCandle.low, tick.quote),
                close: tick.quote,
              };
              candlesRef.current = updated;
              return updated;
            } else if (tickMinute > lastCandle.epoch) {
              const newCandle: CandleData = {
                epoch: tickMinute,
                open: tick.quote,
                high: tick.quote,
                low: tick.quote,
                close: tick.quote,
              };
              const updated = [...prev, newCandle];
              const trimmed = updated.length > 180 ? updated.slice(-180) : updated;
              candlesRef.current = trimmed;
              return trimmed;
            }
            return prev;
          });
        }

        // Also update background market candles for this symbol
        const prevSymCandles = marketCandlesRef.current[tickSym] || [];
        const tickMinute = tick.epoch - (tick.epoch % 60);
        if (prevSymCandles.length === 0) {
          initializeMarketCandlesIfEmpty(tickSym);
        } else {
          const lastC = prevSymCandles[prevSymCandles.length - 1];
          if (lastC.epoch === tickMinute) {
            const updated = [...prevSymCandles];
            updated[updated.length - 1] = {
              ...lastC,
              high: Math.max(lastC.high, tick.quote),
              low: Math.min(lastC.low, tick.quote),
              close: tick.quote,
            };
            marketCandlesRef.current[tickSym] = updated;
          } else if (tickMinute > lastC.epoch) {
            const newC: CandleData = {
              epoch: tickMinute,
              open: tick.quote,
              high: tick.quote,
              low: tick.quote,
              close: tick.quote,
            };
            const updated = [...prevSymCandles, newC];
            marketCandlesRef.current[tickSym] = updated.length > 180 ? updated.slice(-180) : updated;
          }
        }

        // Calculate SMC for this symbol if active using user's selected swing point
        const symCandles = tickSym === paramsRef.current.symbol ? candlesRef.current : marketCandlesRef.current[tickSym];
        if (symCandles && symCandles.length >= 10) {
          marketSmcRef.current[tickSym] = calculateSMC(symCandles, smcConfigRef.current);
        }

        if (isAutoTradingRef.current) {
          if (selectedStrategyRef.current.id === 'continuous_trade') {
            checkAndExecuteContinuousTradeRef.current();
          } else if (selectedStrategyRef.current.id === 'smc_structure_confluence') {
            checkAndExecuteSmcBreakRef.current();
          }
        }
      },
      onCandles: (newCandles, sym) => {
        lastCandleDataTimeRef.current = Date.now();
        if (isNetworkGlitchRef.current) {
          cancelGlitchCountdownRef.current('Live candlestick bars updating.');
        }
        const targetSym = sym || paramsRef.current.symbol;
        marketCandlesRef.current[targetSym] = newCandles;
        if (newCandles.length > 0 && !marketTicksRef.current[targetSym]) {
          const latestBar = newCandles[newCandles.length - 1];
          marketTicksRef.current[targetSym] = {
            epoch: latestBar.epoch,
            quote: latestBar.close,
            symbol: targetSym,
          };
        }
        if (newCandles.length >= 10) {
          marketSmcRef.current[targetSym] = calculateSMC(newCandles, smcConfigRef.current);
        }

        if (targetSym === paramsRef.current.symbol) {
          candlesRef.current = newCandles;
          setCandles(newCandles);
          setIsLoadingCandles(false);
        }

        if (isAutoTradingRef.current) {
          if (selectedStrategyRef.current.id === 'continuous_trade') {
            checkAndExecuteContinuousTradeRef.current();
          } else if (selectedStrategyRef.current.id === 'smc_structure_confluence') {
            checkAndExecuteSmcBreakRef.current();
          }
        }
      },
      onOhlc: (ohlc) => {
        const now = Date.now();
        lastCandleDataTimeRef.current = now;
        if (isNetworkGlitchRef.current) {
          cancelGlitchCountdownRef.current('Live candlestick OHLC updating.');
        }
        const sym = ohlc.symbol || paramsRef.current.symbol;
        const ohlcTime = ohlc.open_time || (ohlc.epoch - (ohlc.epoch % 60));

        // Synthesize live tick from OHLC close whenever pure tick packets lag >1.8s so prices never freeze
        const lastPureTickAt = marketTickReceivedAtRef.current[sym] || 0;
        if (!lastPureTickAt || (now - lastPureTickAt) > 1800) {
          const synthTick: MarketTick = {
            epoch: ohlc.epoch || Math.floor(now / 1000),
            quote: ohlc.close,
            symbol: sym,
          };
          marketTicksRef.current[sym] = synthTick;
          marketTickReceivedAtRef.current[sym] = now;
          if (sym === paramsRef.current.symbol) {
            setTicks((prev) => {
              const updated = [...prev, synthTick];
              return updated.length > 50 ? updated.slice(-50) : updated;
            });
          }
        }

        // Update background market candles
        const prevSymCandles = marketCandlesRef.current[sym] || [];
        if (prevSymCandles.length > 0) {
          const last = prevSymCandles[prevSymCandles.length - 1];
          if (last.epoch === ohlcTime) {
            const updated = [...prevSymCandles];
            updated[updated.length - 1] = {
              epoch: ohlcTime,
              open: ohlc.open,
              high: Math.max(last.high, ohlc.high),
              low: Math.min(last.low, ohlc.low),
              close: ohlc.close,
            };
            marketCandlesRef.current[sym] = updated;
          } else if (ohlcTime > last.epoch) {
            const updated = [
              ...prevSymCandles,
              {
                epoch: ohlcTime,
                open: ohlc.open,
                high: ohlc.high,
                low: ohlc.low,
                close: ohlc.close,
              },
            ];
            marketCandlesRef.current[sym] = updated.length > 180 ? updated.slice(-180) : updated;
          }
          if (marketCandlesRef.current[sym].length >= 10) {
            marketSmcRef.current[sym] = calculateSMC(marketCandlesRef.current[sym], smcConfigRef.current);
          }
        }

        if (sym === paramsRef.current.symbol) {
          setIsLoadingCandles(false);
          setCandles((prev) => {
            if (prev.length === 0) {
              const single = [
                {
                  epoch: ohlcTime,
                  open: ohlc.open,
                  high: ohlc.high,
                  low: ohlc.low,
                  close: ohlc.close,
                },
              ];
              candlesRef.current = single;
              return single;
            }
            const last = prev[prev.length - 1];
            if (last.epoch === ohlcTime) {
              const updated = [...prev];
              updated[updated.length - 1] = {
                epoch: ohlcTime,
                open: ohlc.open,
                high: Math.max(last.high, ohlc.high),
                low: Math.min(last.low, ohlc.low),
                close: ohlc.close,
              };
              candlesRef.current = updated;
              return updated;
            } else if (ohlcTime > last.epoch) {
              const updated = [
                ...prev,
                {
                  epoch: ohlcTime,
                  open: ohlc.open,
                  high: ohlc.high,
                  low: ohlc.low,
                  close: ohlc.close,
                },
              ];
              const trimmed = updated.length > 180 ? updated.slice(-180) : updated;
              candlesRef.current = trimmed;
              return trimmed;
            }
            return prev;
          });
        }

        if (isAutoTradingRef.current) {
          if (selectedStrategyRef.current.id === 'continuous_trade') {
            checkAndExecuteContinuousTradeRef.current();
          } else if (selectedStrategyRef.current.id === 'smc_structure_confluence') {
            checkAndExecuteSmcBreakRef.current();
          }
        }
      },
      onProfitTable: () => {
        // Intentionally no-op: never populate past account history or unrelated trades
      },
      onTradeUpdate: (trade) => {
        const cId = Number(trade.contractId);
        if (!cId || isNaN(cId)) return;

        // ONLY process if this trade is a contract belonging to our active session / trade history
        const isOurTrade =
          Number(activeTradeRef.current?.contractId) === cId ||
          Array.from(activeTradesRef.current.values()).some((t) => Number(t.contractId) === cId) ||
          tradeRecordsRef.current.some((t) => Number(t.contractId) === cId);
        if (!isOurTrade) {
          return;
        }

        if (trade.status !== 'open') {
          handleTradeCompletedRef.current({ ...trade, contractId: cId }, true);
        } else {
          // If contract is already handled/settled, ignore any 'open' packets
          if (handledContractIdsRef.current.has(cId) || settledContractOutcomesRef.current.has(cId)) {
            return;
          }
          if (trade.entrySpot !== undefined || trade.entryBarrier || trade.barrier) {
            if (activeTradeRef.current && Number(activeTradeRef.current.contractId) === cId) {
              activeTradeRef.current = {
                ...activeTradeRef.current,
                entrySpot: trade.entrySpot ?? activeTradeRef.current.entrySpot,
                entryBarrier: trade.entryBarrier ?? activeTradeRef.current.entryBarrier,
                barrier: trade.barrier ?? activeTradeRef.current.barrier,
              };
            }
            for (const [symKey, existingMapTrade] of activeTradesRef.current.entries()) {
              if (Number(existingMapTrade.contractId) === cId) {
                activeTradesRef.current.set(symKey, {
                  ...existingMapTrade,
                  entrySpot: trade.entrySpot ?? existingMapTrade.entrySpot,
                  entryBarrier: trade.entryBarrier ?? existingMapTrade.entryBarrier,
                  barrier: trade.barrier ?? existingMapTrade.barrier,
                });
              }
            }
          }
          setTradeRecords((prev) => {
            const index = prev.findIndex((t) => Number(t.contractId) === cId);
            if (index >= 0) {
              const original = prev[index];
              // Never revert an already settled contract back to 'open'
              if (original.status !== 'open' || handledContractIdsRef.current.has(cId) || settledContractOutcomesRef.current.has(cId)) {
                return prev;
              }
              const resolvedSymbol = original.symbol || trade.symbol;
              const mDef = VOLATILITY_MARKETS.find((m) => m.symbol === resolvedSymbol);
              const resolvedSymbolName = original.symbolName || mDef?.name || trade.symbolName || resolvedSymbol;
              const recordIsVirtual = isTradeRecordVirtual(original) || isTradeRecordVirtual(trade);
              const finalId = original.id && original.id.startsWith('VIRTUAL-')
                ? original.id
                : (recordIsVirtual ? `VIRTUAL-${cId}` : (trade.id || String(cId)));
              const updated = [...prev];
              // Preserve local purchaseTime so client/Deriv server clock differences never trigger immediate settlement
              const preservedPurchaseTime =
                original.purchaseTime && original.purchaseTime > 0
                  ? original.purchaseTime
                  : Date.now();
              updated[index] = {
                ...original,
                ...trade,
                id: finalId,
                status: 'open',
                stake: trade.stake > 0 ? trade.stake : original.stake,
                payout: trade.payout > 0 ? trade.payout : original.payout,
                profit: 0,
                exitSpot: undefined,
                exitBarrier: undefined,
                isVirtualTrade: recordIsVirtual,
                contractId: cId,
                symbol: resolvedSymbol,
                symbolName: resolvedSymbolName,
                purchaseTime: preservedPurchaseTime,
                sellTime: undefined,
                durationMinutes: original.durationMinutes ?? trade.durationMinutes,
              };
              tradeRecordsRef.current = updated;
              return updated;
            }
            if (handledContractIdsRef.current.has(cId) || settledContractOutcomesRef.current.has(cId)) {
              return prev;
            }
            const isVirt = isTradeRecordVirtual(trade);
            const properId = trade.id && trade.id.startsWith('VIRTUAL-')
              ? trade.id
              : (isVirt ? `VIRTUAL-${cId}` : (trade.id || String(cId)));
            const mDef = VOLATILITY_MARKETS.find((m) => m.symbol === trade.symbol);
            const resolvedTrade: TradeRecord = {
              ...trade,
              id: properId,
              contractId: cId,
              status: 'open',
              profit: 0,
              exitSpot: undefined,
              exitBarrier: undefined,
              isVirtualTrade: isVirt,
              symbolName: trade.symbolName || mDef?.name || trade.symbol,
              purchaseTime: Date.now(),
              sellTime: undefined,
            };
            const next = [resolvedTrade, ...prev];
            tradeRecordsRef.current = next;
            return next;
          });
        }
      },
    });

    // Hydrate full up-to-5,000 trade history from IndexedDB on mount without resetting
    const savedSession = autoRecoveryStorage.loadActiveSession();
    (savedSession?.accountId
      ? autoRecoveryStorage.loadAccountTradeRecordsAsync(savedSession.accountId)
      : autoRecoveryStorage.loadTradeRecordsAsync()
    ).then((idbTrades) => {
      if (Array.isArray(idbTrades) && idbTrades.length > tradeRecordsRef.current.length) {
        setTradeRecords(idbTrades);
        tradeRecordsRef.current = idbTrades;
      }
    }).catch(() => {});

    // Check if user has an active persistent session from previous login
    let hasSavedSession = false;
    let restoreWatchdogTimer: NodeJS.Timeout | null = null;
    if (savedSession && savedSession.token) {
      const isPlausible = savedSession.token.startsWith('DEMO') || isPlausibleDerivToken(savedSession.token);
      if (!isPlausible) {
        autoRecoveryStorage.clearActiveSession();
      } else {
        hasSavedSession = true;
        isLoggedOutRef.current = false;
        setConnectionState('connecting');
        setIsRestoringSession(true);
        setBotStatusMessage(`Restoring session for ${savedSession.accountId || 'Deriv account'}...`);
        handleConnectRef.current(
          savedSession.token,
          savedSession.appId || appIdRef.current,
          savedSession.accountId,
          savedSession.isVirtual
        ).catch((err) => {
          console.warn('Session restore failed:', err);
          setIsRestoringSession(false);
          setConnectionState('disconnected');
          setIsLoginModalOpen(true);
        }).finally(() => {
          if (restoreWatchdogTimer) {
            clearTimeout(restoreWatchdogTimer);
            restoreWatchdogTimer = null;
          }
        });

        // Watchdog: If session restoration hangs longer than 15 seconds, cleanly exit loading overlay without wiping Demo selection
        restoreWatchdogTimer = setTimeout(() => {
          setIsRestoringSession((currentRestoring) => {
            if (currentRestoring) {
              console.warn('Session restore timed out after 15s.');
              setConnectionState('disconnected');
              setIsLoginModalOpen(true);
              return false;
            }
            return false;
          });
        }, 15000);
      }
    }

    if (!hasSavedSession) {
      isLoggedOutRef.current = true;
      setIsRestoringSession(false);
      setConnectionState('disconnected');
      setAccount(null);
      accountRef.current = null;
      setIsLoginModalOpen(true);
      derivWs.disconnect(false);
      setBotStatusMessage('Please log in with your Deriv API token or select Demo mode.');
    }

    return () => {
      if (restoreWatchdogTimer) clearTimeout(restoreWatchdogTimer);
      derivWs.disconnect(false);
    };
  }, []);

  // Ensure market candles are loaded directly from Deriv for background scanned markets
  const initializeMarketCandlesIfEmpty = useCallback((symbol: string) => {
    const existing = marketCandlesRef.current[symbol];
    if (!existing || existing.length < 10) {
      derivWs.requestHistoricalCandles(symbol, 60, 120);
    }
  }, []);

  // Fetch standard 1-minute historical candles directly from Deriv WebSocket and REST fallback
  const fetchCandlesForMarket = useCallback((sym: string) => {
    if (candlesRef.current.length === 0) {
      setIsLoadingCandles(true);
    }
    derivWs.subscribeCandles(sym, 60, 120);

    // Fast HTTP fallback so candles appear instantaneously if reachable
    fetch(`/api/candles?symbol=${encodeURIComponent(sym)}&granularity=60&count=120`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data && Array.isArray(data.candles) && data.candles.length > 0 && sym === paramsRef.current.symbol) {
          lastCandleDataTimeRef.current = Date.now();
          if (isNetworkGlitchRef.current) {
            cancelGlitchCountdownRef.current('Market candles loaded & live.');
          }
          candlesRef.current = data.candles;
          setCandles(data.candles);
          setIsLoadingCandles(false);
          // Calculate initial SMC structures immediately
          if (data.candles.length >= 10) {
            marketSmcRef.current[sym] = calculateSMC(data.candles, smcConfigRef.current);
          }
        }
      })
      .catch(() => {
        // WebSocket subscription will deliver candles
      });
  }, []);

  // When symbol changes, re-subscribe to ticks and 1m candles (only when authenticated)
  useEffect(() => {
    if (isLoggedOutRef.current || (!accountRef.current && !sessionAuthRef.current)) return;
    setTicks([]);
    derivWs.subscribeTicks(params.symbol);
    fetchCandlesForMarket(params.symbol);
  }, [params.symbol, fetchCandlesForMarket]);

  // Maintain multi-market subscriptions if multi-market mode is enabled (only when authenticated)
  useEffect(() => {
    if (isLoggedOutRef.current || (!accountRef.current && !sessionAuthRef.current)) return;
    if (multiMarketEnabled) {
      derivWs.subscribeMultiMarkets(selectedMarkets);
      selectedMarkets.forEach((sym) => {
        initializeMarketCandlesIfEmpty(sym);
      });
    }
  }, [multiMarketEnabled, selectedMarkets, initializeMarketCandlesIfEmpty]);

  // Multi-Market Handlers
  const handleToggleMultiMarket = useCallback((enabled: boolean) => {
    setMultiMarketEnabled(enabled);
    multiMarketEnabledRef.current = enabled;
    try {
      localStorage.setItem('deriv_multi_market_enabled', String(enabled));
    } catch {}

    if (enabled) {
      derivWs.subscribeMultiMarkets(selectedMarketsRef.current);
      for (const sym of selectedMarketsRef.current) {
        initializeMarketCandlesIfEmpty(sym);
      }
      setBotStatusMessage(`Multi-Market Scanner ENABLED for ${selectedMarketsRef.current.length} volatilities.`);
    } else {
      derivWs.subscribeMultiMarkets([]);
      derivWs.subscribeTicks(paramsRef.current.symbol);
      derivWs.subscribeCandles(paramsRef.current.symbol, 60, 120);
      setBotStatusMessage(`Multi-Market Scanner DISABLED. Reverted to single market: ${paramsRef.current.symbolName}.`);
    }
  }, [initializeMarketCandlesIfEmpty]);

  const handleToggleSelectMarket = useCallback((symbol: string) => {
    setSelectedMarkets((prev) => {
      const exists = prev.includes(symbol);
      let updated: string[];
      if (exists) {
        if (prev.length <= 1) return prev; // Keep at least one
        updated = prev.filter((s) => s !== symbol);
      } else {
        updated = [...prev, symbol];
      }
      selectedMarketsRef.current = updated;
      try {
        localStorage.setItem('deriv_multi_market_symbols', JSON.stringify(updated));
      } catch {}

      if (multiMarketEnabledRef.current) {
        derivWs.subscribeMultiMarkets(updated);
        if (!exists) {
          initializeMarketCandlesIfEmpty(symbol);
        }
      }
      return updated;
    });
  }, [initializeMarketCandlesIfEmpty]);

  const handleSelectAllMarkets = useCallback((symbols: string[]) => {
    setSelectedMarkets(symbols);
    selectedMarketsRef.current = symbols;
    try {
      localStorage.setItem('deriv_multi_market_symbols', JSON.stringify(symbols));
    } catch {}
    if (multiMarketEnabledRef.current) {
      derivWs.subscribeMultiMarkets(symbols);
      for (const sym of symbols) {
        initializeMarketCandlesIfEmpty(sym);
      }
    }
  }, [initializeMarketCandlesIfEmpty]);

  const handleClearAllMarkets = useCallback(() => {
    const fallback = [paramsRef.current.symbol || 'R_10'];
    setSelectedMarkets(fallback);
    selectedMarketsRef.current = fallback;
    try {
      localStorage.setItem('deriv_multi_market_symbols', JSON.stringify(fallback));
    } catch {}
    if (multiMarketEnabledRef.current) {
      derivWs.subscribeMultiMarkets(fallback);
    }
  }, []);

  // Market Selection Handler
  const handleSelectMarket = useCallback((market: MarketDefinition) => {
    const cachedCandles = marketCandlesRef.current[market.symbol];
    const seededCandles = Array.isArray(cachedCandles) && cachedCandles.length > 0 ? cachedCandles : [];
    candlesRef.current = seededCandles;
    setCandles(seededCandles);
    setIsLoadingCandles(seededCandles.length === 0);
    setTicks([]);
    setParams((prev) => ({
      ...prev,
      symbol: market.symbol,
      symbolName: market.name,
    }));
    const nowSec = Math.floor(Date.now() / 1000);
    const currCandle = nowSec - (nowSec % 60);
    autoTraderStartCandleEpochRef.current = currCandle;
    minNextSignalCandleEpochRef.current = currCandle;
    lastExecutedCandleEpochRef.current = currCandle;
    pendingStructureBreakRef.current = null;
    marketPendingBreaksRef.current = {};
    lastExecutedCandleMinuteRef.current = 0;
    setBotStatusMessage(`Switched market to ${market.name} (${market.symbol}). 1-minute candlestick data loading...`);
  }, []);

  // Toggle Auto-Trading
  const handleToggleAutoTrading = async () => {
    if (!isAutoTrading) {
      if (connectionState !== 'authorized' && !sessionAuthRef.current) {
        await handleConnect('DEMO', appId);
      }

      if (paramsRef.current.autopilotEnabled) {
        const availBal = getSettledAccountBalanceRef();
        const riskCheck = validateAutopilotRisk(paramsRef.current.autopilotRiskAmount, availBal);
        if (!riskCheck.isValid) {
          setBotStatusMessage(`Autopilot Blocked: ${riskCheck.error || 'Please enter a valid risk capital amount.'}`);
          return;
        }
        const riskBudget = Number(paramsRef.current.autopilotRiskAmount || 0);
        const curPlan = getLiveAutopilotPlan(availBal);
        if (curPlan.remainingBudget < 0.35 || autopilotSessionPnlRef.current <= -riskBudget) {
          setAutopilotAccumulatedLoss(0);
          autopilotAccumulatedLossRef.current = 0;
          setAutopilotRealLossStreak(0);
          autopilotRealLossStreakRef.current = 0;
          setAutopilotVirtualLossCount(0);
          autopilotVirtualLossCountRef.current = 0;
          setAutopilotVirtualWinCount(0);
          autopilotVirtualWinCountRef.current = 0;
          setAutopilotIsVirtual(false);
          autopilotIsVirtualRef.current = false;
          setAutopilotSessionPnl(0);
          autopilotSessionPnlRef.current = 0;
          setAccumulatedLoss(0);
          accumulatedLossRef.current = 0;
          setCurrentMartingaleStep(0);
          currentMartingaleStepRef.current = 0;
          autoRecoveryStorage.saveMartingaleState({
            currentMartingaleStep: 0,
            accumulatedLoss: 0,
            autopilotAccumulatedLoss: 0,
            autopilotRealLossStreak: 0,
            autopilotVirtualLossCount: 0,
            autopilotVirtualWinCount: 0,
            autopilotIsVirtual: false,
            autopilotSessionPnl: 0,
          });
        }
      }

      // Immediately start the system timer upon clicking Start
      const clickedStartMs = Date.now();
      setAutoTraderStartedAt(clickedStartMs);
      autoTraderStartedAtRef.current = clickedStartMs;
      setAutoTraderStoppedElapsedMs(null);
      autoRecoveryStorage.saveAutoTraderTimer(clickedStartMs, null);

      // Snapshot current cumulative P&L as the run baseline so Take Profit / Stop Loss
      // accurately enforce user-configured TP/SL even with persistent multi-session trade history
      const baselinePnl = computeRealCumulativePnl(tradeRecordsRef.current);
      autoTraderStartPnlOffsetRef.current = baselinePnl;
      autoRecoveryStorage.saveAutoTraderPnlBaseline(baselinePnl);

      setIsAutoTrading(true);
      isAutoTradingRef.current = true;
      autoRecoveryStorage.saveAutoTradingState(true);
      if (!activeTradeRef.current?.isVirtualTrade && !isInVirtualHookRef.current && !isInVirtualSwitchRef.current && !isInVirtualShiftRef.current) {
        setIsInVirtualHook(false);
        isInVirtualHookRef.current = false;
        setVirtualHookLossCount(0);
        virtualHookLossCountRef.current = 0;
        setIsInVirtualSwitch(false);
        isInVirtualSwitchRef.current = false;
        setVirtualSwitchLossCount(0);
        virtualSwitchLossCountRef.current = 0;
        setRealConsecutiveLosses(0);
        realConsecutiveLossesRef.current = 0;
      }
      if (paramsRef.current.virtualCountEnabled) {
        const hasOpenTrade = Boolean(activeTradeRef.current && activeTradeRef.current.status === 'open');
        if (hasOpenTrade && activeTradeRef.current) {
          const openIsVirtual = isTradeRecordVirtual(activeTradeRef.current);
          setIsInVirtualCount(openIsVirtual);
          isInVirtualCountRef.current = openIsVirtual;
        } else {
          const hasActiveRealRecovery =
            currentMartingaleStepRef.current > 0 ||
            accumulatedLossRef.current > 0 ||
            currentModeRef.current > 0 ||
            modeAccumulatedLossRef.current > 0.01;
          if (!hasActiveRealRecovery) {
            setIsInVirtualCount(true);
            isInVirtualCountRef.current = true;
            setVirtualCountLosses(0);
            virtualCountLossesRef.current = 0;
            autoRecoveryStorage.saveMartingaleState({
              isInVirtualCount: true,
              virtualCountLosses: 0,
            });
          }
        }
      }
      pendingStructureBreakRef.current = null;
      marketPendingBreaksRef.current = {};
      lastExecutedCandleMinuteRef.current = 0;
      lastExecutedCandleEpochRef.current = 0;
      minNextSignalCandleEpochRef.current = 0;
      continuousCandleEpochTradedRef.current = {};
      isExecutingTradeRef.current = false;
      isTradePendingRef.current = false;

      const nowSec = Math.floor(Date.now() / 1000);
      autoTraderStartTimeRef.current = nowSec;
      const candlesList = candlesRef.current;
      const currentCandleEpoch =
        candlesList.length > 0 ? candlesList[candlesList.length - 1].epoch : nowSec - (nowSec % 60);
      autoTraderStartCandleEpochRef.current = currentCandleEpoch;

      // Mark all pre-existing structures as historical so they are never traded
      const existingStructures = latestSmcResultRef.current?.structures || [];
      tradedStructureIdsRef.current = new Set(existingStructures.map((s) => s.id));

      // Also mark background markets' existing structures as historical
      Object.keys(marketSmcRef.current).forEach((sym) => {
        const bgSmc = marketSmcRef.current[sym];
        (bgSmc?.structures || []).forEach((s) => tradedStructureIdsRef.current.add(s.id));
      });

      // Also mark current swing levels as already passed if price is already outside them across all scanned markets
      const marketsToCheck = multiMarketEnabledRef.current
        ? selectedMarketsRef.current
        : [paramsRef.current.symbol];

      marketsToCheck.forEach((sym) => {
        const bgSmc = sym === paramsRef.current.symbol ? latestSmcResultRef.current : marketSmcRef.current[sym];
        const q =
          sym === paramsRef.current.symbol && ticksRef.current.length > 0
            ? ticksRef.current[ticksRef.current.length - 1].quote
            : marketTicksRef.current[sym]?.quote;

        if (bgSmc && q !== undefined && q !== null) {
          if (bgSmc.activeSwingHigh && q >= bgSmc.activeSwingHigh.price) {
            tradedStructureIdsRef.current.add(
              `${sym}-swing-high-${bgSmc.activeSwingHigh.time}-${bgSmc.activeSwingHigh.price.toFixed(4)}`
            );
            tradedStructureIdsRef.current.add(
              `live-break-high-${sym}-${bgSmc.activeSwingHigh.time}-${bgSmc.activeSwingHigh.price.toFixed(4)}`
            );
          }
          if (bgSmc.activeSwingLow && q <= bgSmc.activeSwingLow.price) {
            tradedStructureIdsRef.current.add(
              `${sym}-swing-low-${bgSmc.activeSwingLow.time}-${bgSmc.activeSwingLow.price.toFixed(4)}`
            );
            tradedStructureIdsRef.current.add(
              `live-break-low-${sym}-${bgSmc.activeSwingLow.time}-${bgSmc.activeSwingLow.price.toFixed(4)}`
            );
          }
        }
      });

      setCycleLossCount(0);
      cycleLossCountRef.current = 0;
      setIsPausedAwaitingSignal(false);
      isPausedAwaitingSignalRef.current = false;

      const currentStake = calculateCurrentStake();
      const step = currentMartingaleStepRef.current;

      // If Autopilot is ON, show Autopilot-dedicated telemetry on startup while running the selected strategy
      if (paramsRef.current.autopilotEnabled) {
        const apPlan = getLiveAutopilotPlan();
        if (selectedStrategy.id === 'continuous_trade') {
          const sym = params.symbol;
          const currentChochDir = getLatestChochDirection(sym);
          continuousDirectionRef.current[sym] = currentChochDir;
          if (multiMarketEnabledRef.current) {
            derivWs.subscribeMultiMarkets(selectedMarketsRef.current);
            for (const s of selectedMarketsRef.current) {
              initializeMarketCandlesIfEmpty(s);
              continuousDirectionRef.current[s] = getLatestChochDirection(s);
            }
          }
          setBotStatusMessage(
            `[Autopilot Active | Risk: $${apPlan.effectiveBudget.toFixed(2)} | Smart Lot: $${currentStake.toFixed(2)}]: Continuous Trade running (${apPlan.phaseLabel} | ${apPlan.consecutiveLossBuffer}+ loss buffer)...`
          );
          checkAndExecuteContinuousTradeRef.current();
        } else if (multiMarketEnabledRef.current) {
          derivWs.subscribeMultiMarkets(selectedMarketsRef.current);
          for (const sym of selectedMarketsRef.current) {
            initializeMarketCandlesIfEmpty(sym);
          }
          setBotStatusMessage(
            `[Autopilot Active | Risk: $${apPlan.effectiveBudget.toFixed(2)} | Smart Lot: $${currentStake.toFixed(2)}]: Scanning ${selectedMarketsRef.current.length} Volatilities (${apPlan.phaseLabel})...`
          );
        } else {
          setBotStatusMessage(
            `[Autopilot Active | Risk: $${apPlan.effectiveBudget.toFixed(2)} | Smart Lot: $${currentStake.toFixed(2)}]: Running ${selectedStrategy.name} on ${params.symbolName} (${apPlan.phaseLabel} | ${apPlan.consecutiveLossBuffer}+ consecutive-loss shield).`
          );
          if (selectedStrategy.id !== 'smc_structure_confluence') {
            evaluateAndTriggerAutoStrategy();
          }
        }
      } else if (selectedStrategy.id === 'continuous_trade') {
        const sym = params.symbol;
        const currentChochDir = getLatestChochDirection(sym);
        continuousDirectionRef.current[sym] = currentChochDir;
        const actionLabel = currentChochDir === 'CALL' ? 'BUY (Rise)' : 'SELL (Fall)';
        const chochLabel = currentChochDir === 'CALL' ? 'Bullish CHoCH' : 'Bearish CHoCH';
        const secondInCandle = nowSec % 60;
        const secTo59 = 59 - secondInCandle;

        if (multiMarketEnabledRef.current) {
          derivWs.subscribeMultiMarkets(selectedMarketsRef.current);
          for (const s of selectedMarketsRef.current) {
            initializeMarketCandlesIfEmpty(s);
            continuousDirectionRef.current[s] = getLatestChochDirection(s);
          }
        }

        setBotStatusMessage(
          `[Continuous Trade Started | $${currentStake.toFixed(2)}${
            step > 0 ? ` (Martingale Step ${step})` : ''
          }]: Detected ${chochLabel} on ${params.symbolName} -> Continuous ${actionLabel} at 59s of every candle (settles at 59s). Next entry in ${secTo59}s...`
        );
        checkAndExecuteContinuousTradeRef.current();
      } else if (multiMarketEnabledRef.current) {
        derivWs.subscribeMultiMarkets(selectedMarketsRef.current);
        const count = selectedMarketsRef.current.length;

        for (const sym of selectedMarketsRef.current) {
          initializeMarketCandlesIfEmpty(sym);
        }

        setBotStatusMessage(
          `[Multi-Market Auto-Trader Started | $${currentStake.toFixed(2)}${
            step > 0 ? ` (Martingale Step ${step})` : ''
          }]: Scanning ${count} Volatilities for Break of Structure / CHoCH breakouts...`
        );
      } else if (selectedStrategy.id === 'smc_structure_confluence') {
        const chartSmc = latestSmcResultRef.current;
        const chartTicks = ticksRef.current;
        const chartQuote = chartTicks.length > 0 ? chartTicks[chartTicks.length - 1].quote : null;
        const highStr = chartSmc?.activeSwingHigh ? chartSmc.activeSwingHigh.price.toFixed(2) : 'Scanning';
        const lowStr = chartSmc?.activeSwingLow ? chartSmc.activeSwingLow.price.toFixed(2) : 'Scanning';
        const quoteStr = chartQuote !== null ? chartQuote.toFixed(2) : '...';

        setBotStatusMessage(
          `[Auto-Trader Started | $${currentStake.toFixed(2)}${
            step > 0 ? ` (Martingale Step ${step})` : ''
          }]: Active levels on ${params.symbolName}: Swing High ${highStr} | Swing Low ${lowStr} (Price: ${quoteStr}). Waiting for BOS/CHoCH breakout...`
        );
      } else {
        setBotStatusMessage(`Auto-Trader started with ${selectedStrategy.name}. Stake: $${currentStake.toFixed(2)}.`);
        evaluateAndTriggerAutoStrategy();
      }
    } else {
      const elapsed = autoTraderStartedAtRef.current
        ? Math.max(0, Date.now() - autoTraderStartedAtRef.current)
        : null;
      setAutoTraderStartedAt(null);
      autoTraderStartedAtRef.current = null;
      setAutoTraderStoppedElapsedMs(elapsed);
      autoRecoveryStorage.saveAutoTraderTimer(null, elapsed);

      setIsAutoTrading(false);
      isAutoTradingRef.current = false;
      autoRecoveryStorage.saveAutoTradingState(false);
      pendingStructureBreakRef.current = null;
      marketPendingBreaksRef.current = {};
      pendingBrokerSettlementRef.current.clear();
      pendingContinuousCandleRef.current = {};
      deferredSmcReentryRef.current = {};
      setRecoveryLockedMarket(null);
      recoveryLockedMarketRef.current = null;
      setBotStatusMessage('Auto-Trader paused by user.');
    }
  };

  // Reset Martingale & Auto Martingale (Global & all Individual Multi-Markets)
  const handleResetMartingale = () => {
    setCurrentMartingaleStep(0);
    currentMartingaleStepRef.current = 0;
    setAccumulatedLoss(0);
    accumulatedLossRef.current = 0;
    setCycleLossCount(0);
    cycleLossCountRef.current = 0;
    setCurrentPhase(1);
    currentPhaseRef.current = 1;
    setIsPausedAwaitingSignal(false);
    isPausedAwaitingSignalRef.current = false;
    setRecoveryLockedMarket(null);
    recoveryLockedMarketRef.current = null;
    pausedFromMarketRef.current = null;
    setCurrentMode(0);
    currentModeRef.current = 0;
    setMaxModeReached(0);
    maxModeReachedRef.current = 0;
    setDefaultModeLossCount(0);
    defaultModeLossCountRef.current = 0;
    setInModeLossCount(0);
    inModeLossCountRef.current = 0;
    setModeFirstStake(0);
    modeFirstStakeRef.current = 0;
    setModeAccumulatedLoss(0);
    modeAccumulatedLossRef.current = 0;
    setIsInVirtualHook(false);
    isInVirtualHookRef.current = false;
    setVirtualHookLossCount(0);
    virtualHookLossCountRef.current = 0;
    setIsInVirtualShift(false);
    isInVirtualShiftRef.current = false;
    setVirtualShiftRealLosses(0);
    virtualShiftRealLossesRef.current = 0;
    setVirtualShiftLossCount(0);
    virtualShiftLossCountRef.current = 0;
    setIsInVirtualSwitch(false);
    isInVirtualSwitchRef.current = false;
    setVirtualSwitchLossCount(0);
    virtualSwitchLossCountRef.current = 0;
    setVirtualSwitchStageProfit(0);
    virtualSwitchStageProfitRef.current = 0;
    setRealConsecutiveLosses(0);
    realConsecutiveLossesRef.current = 0;
    const countEnabled = paramsRef.current.virtualCountEnabled ?? false;
    setIsInVirtualCount(countEnabled);
    isInVirtualCountRef.current = countEnabled;
    setVirtualCountLosses(0);
    virtualCountLossesRef.current = 0;
    setIsInModeShiftVirtual(false);
    isInModeShiftVirtualRef.current = false;
    setModeShiftVirtualLosses(0);
    modeShiftVirtualLossesRef.current = 0;
    setAutopilotAccumulatedLoss(0);
    autopilotAccumulatedLossRef.current = 0;
    setAutopilotRealLossStreak(0);
    autopilotRealLossStreakRef.current = 0;
    setAutopilotVirtualLossCount(0);
    autopilotVirtualLossCountRef.current = 0;
    setAutopilotVirtualWinCount(0);
    autopilotVirtualWinCountRef.current = 0;
    setAutopilotIsVirtual(false);
    autopilotIsVirtualRef.current = false;
    setAutopilotSessionPnl(0);
    autopilotSessionPnlRef.current = 0;

    // Reset all Individual Multi-Market independent Martingales as well
    setMarketMartingaleStates({});
    marketMartingaleStatesRef.current = {};
    marketMinNextSignalCandleEpochRef.current = {};
    marketLastExecutedCandleEpochRef.current = {};
    marketPendingBreaksRef.current = {};
    pendingStructureBreakRef.current = null;
    pendingBrokerSettlementRef.current.clear();
    pendingContinuousCandleRef.current = {};
    deferredSmcReentryRef.current = {};
    autoRecoveryStorage.clearMarketMartingaleStates();

    autoRecoveryStorage.saveMartingaleState({
      currentMartingaleStep: 0,
      cycleLossCount: 0,
      isPausedAwaitingSignal: false,
      recoveryLockedMarket: null,
      startingBalance: startingBalanceRef.current,
      accumulatedLoss: 0,
      currentPhase: 1,
      currentMode: 0,
      maxModeReached: 0,
      defaultModeLossCount: 0,
      inModeLossCount: 0,
      modeFirstStake: 0,
      modeAccumulatedLoss: 0,
      isInVirtualHook: false,
      virtualHookLossCount: 0,
      isInVirtualShift: false,
      virtualShiftRealLosses: 0,
      virtualShiftLossCount: 0,
      isInVirtualSwitch: false,
      virtualSwitchLossCount: 0,
      realConsecutiveLosses: 0,
      isInVirtualCount: countEnabled,
      virtualCountLosses: 0,
      isInModeShiftVirtual: false,
      modeShiftVirtualLosses: 0,
      autopilotAccumulatedLoss: 0,
      autopilotRealLossStreak: 0,
      autopilotVirtualLossCount: 0,
      autopilotVirtualWinCount: 0,
      autopilotIsVirtual: false,
      autopilotSessionPnl: 0,
    });

    setBotStatusMessage(
      paramsRef.current.autopilotEnabled
        ? `Autopilot & risk budget counters reset! Next trade starts cleanly from conservative Base Lot ($${calculateCurrentStake().toFixed(2)}).`
        : `All Martingales reset! All markets will trade from the base first stake ($${paramsRef.current.stake.toFixed(2)}) on next confirmed signal.`
    );
  };

  const handleUnlockMarkets = useCallback(() => {
    setRecoveryLockedMarket(null);
    recoveryLockedMarketRef.current = null;
    autoRecoveryStorage.saveMartingaleState({
      currentMartingaleStep: currentMartingaleStepRef.current,
      cycleLossCount: cycleLossCountRef.current,
      isPausedAwaitingSignal: isPausedAwaitingSignalRef.current,
      recoveryLockedMarket: null,
      startingBalance: startingBalanceRef.current,
      accumulatedLoss: accumulatedLossRef.current,
      currentPhase: currentPhaseRef.current,
    });
    setBotStatusMessage('All volatilities freed: scanning and analyzing all selected markets for next signal.');
  }, []);

  const calculatedStake = calculateCurrentStake();

  if (!account) {
    return (
      <LoginModal
        isFullScreen={true}
        isOpen={true}
        onConnect={handleConnect}
        connectionState={connectionState}
        connectionError={connectionError}
        defaultAppId={appId}
        isRestoringSession={isRestoringSession}
        onCancelRestore={() => {
          isLoggedOutRef.current = true;
          setIsRestoringSession(false);
          sessionAuthRef.current = null;
          accountRef.current = null;
          setAccount(null);
          setConnectionState('disconnected');
          autoRecoveryStorage.clearActiveSession();
          derivWs.disconnect(false);
        }}
      />
    );
  }

  return (
    <div className="min-h-screen bg-zinc-950 text-zinc-100 flex flex-col font-sans overflow-x-hidden selection:bg-[#ff444f]/30 selection:text-white">
      {/* Top Header Navigation */}
      <Header
        connectionState={connectionState}
        connectionError={connectionError}
        account={account}
        currentBalance={currentBalance}
        onOpenLogin={() => setIsLoginModalOpen(true)}
        onDisconnect={handleDisconnect}
        onRefreshData={handleSyncBalance}
        onSwitchAccount={handleSwitchAccount}
        signalState={networkSignal}
        countdownSeconds={undefined}
        isGlitch={networkSignal.bars === 0 || !networkSignal.isOnline || connectionState === 'disconnected'}
        onReconnect={() => {
          handleBackendAutoRefresh('User clicked reconnect in header');
        }}
        onSimulateGlitch={() => {
          handleBackendAutoRefresh('Manual Test: Network glitch triggered.');
        }}
      />

      {/* Main Trading Terminal Layout */}
      <main className="flex-1 max-w-7xl w-full mx-auto p-3 sm:p-6 space-y-4 sm:space-y-6">
        {/* Network Glitch Auto-Searching & Recovery Banner */}
        <NetworkGlitchBanner
          isGlitch={isNetworkGlitch}
          glitchMessage={networkGlitchMessage}
          countdownSeconds={networkGlitchCountdown}
          onRefreshNow={handleManualRefreshBrowser}
          onRetryNow={handleManualRetryNetwork}
          restoredMessage={networkRestoredNotification}
          isAutoTrading={isAutoTrading}
          currentMartingaleStep={currentMartingaleStep}
          currentStake={calculatedStake}
          signalState={networkSignal}
        />

        {/* Virtual Switch Escalation Notification Banner */}
        {virtualSwitchEscalationNotice && (
          <div
            id="virtual-switch-escalation-banner"
            role="alert"
            className="rounded-xl border border-emerald-500/60 bg-gradient-to-r from-emerald-950/90 via-zinc-900 to-purple-950/90 p-3 sm:p-4 shadow-lg shadow-emerald-950/40 flex items-center justify-between gap-3 animate-in fade-in slide-in-from-top-2 duration-300"
          >
            <div className="flex items-center gap-2.5 sm:gap-3 min-w-0">
              <div className="p-2 rounded-lg bg-emerald-500/20 text-emerald-400 border border-emerald-500/40 shrink-0">
                <Sparkles className="w-5 h-5 animate-pulse" />
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-xs font-bold uppercase tracking-wider text-emerald-400">
                    Virtual Switch Escalation
                  </span>
                  <span className="text-[10px] font-mono font-bold px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/40">
                    Take Profit Hit
                  </span>
                </div>
                <p className="text-xs sm:text-sm text-zinc-100 font-medium mt-0.5 break-words">
                  {virtualSwitchEscalationNotice}
                </p>
              </div>
            </div>
            <button
              onClick={() => setVirtualSwitchEscalationNotice(null)}
              className="px-2.5 py-1 text-xs font-medium text-zinc-300 hover:text-white bg-zinc-800/80 hover:bg-zinc-700/80 rounded-lg border border-zinc-700 transition-colors shrink-0 cursor-pointer"
            >
              Dismiss
            </button>
          </div>
        )}

        {/* 1. Account Balances (Starting Balance, Current Balance, P&L, Win Rate) */}
        <BalanceCards stats={balanceStats} currency={currency} isVirtual={account?.isVirtual} />

        {/* Deriv Verified Settlement & Corrected Loss Counter Alert Box */}
        <CorrectedLossAlertBox
          items={correctedLossItems}
          currency={currency}
          nextCalculatedStake={calculatedStake}
          currentMartingaleStep={currentMartingaleStep}
          onDismissItem={(id) => {
            setCorrectedLossItems((prev) => {
              const updated = prev.filter((item) => item.id !== id);
              autoRecoveryStorage.saveCorrectedLossItems(updated);
              correctedLossItemsRef.current = updated;
              return updated;
            });
          }}
          onClearAll={() => {
            setCorrectedLossItems([]);
            autoRecoveryStorage.clearCorrectedLossItems();
            correctedLossItemsRef.current = [];
          }}
        />

        {/* Real-time Active Trade Feedback Banner with Entry/Exit Barriers and 59s settlement */}
        {activeTrades.length > 0 && (
          <ActiveTradeBanner
            activeTrades={activeTrades}
            activeTrade={activeTrades[0]}
            currentQuote={
              activeTrades[0].symbol === params.symbol && ticks.length > 0
                ? ticks[ticks.length - 1].quote
                : (marketTicksRef.current[activeTrades[0].symbol]?.quote ?? activeTrades[0].entrySpot)
            }
            marketQuotes={Object.fromEntries(
              Object.entries(marketTicksRef.current).map(([k, v]) => [k, v.quote])
            )}
            secondsRemaining={activeTradeCountdown}
            isVirtualSystemEnabled={Boolean(params.autopilotEnabled || params.virtualHookEnabled || params.virtualShiftEnabled || params.virtualSwitchEnabled || params.virtualCountEnabled || (params.inInterModeEnabled && params.inInterModeVirtualCountEnabled))}
            defaultExpiryMinutes={params.duration}
          />
        )}

        {/* 2. Interactive Lightweight 1-Minute Candlestick Chart with Market Selection */}
        <LightweightCandleChart
          symbol={params.symbol}
          symbolName={params.symbolName}
          onSelectMarket={handleSelectMarket}
          candles={candles}
          latestTick={ticks.length > 0 ? ticks[ticks.length - 1] : null}
          entrySpot={tradeRecords.length > 0 && tradeRecords[0].status === 'open' ? tradeRecords[0].entrySpot : undefined}
          contractType={params.contractType}
          onRefreshCandles={() => fetchCandlesForMarket(params.symbol)}
          isLoadingCandles={isLoadingCandles}
          smcConfig={smcConfig}
          onSmcConfigChange={handleUpdateSmcConfig}
          onSmcUpdate={(res) => {
            latestSmcResultRef.current = res;
            if (isAutoTradingRef.current) {
              if (selectedStrategyRef.current.id === 'continuous_trade') {
                checkAndExecuteContinuousTradeRef.current(res);
              } else if (selectedStrategyRef.current.id === 'smc_structure_confluence') {
                checkAndExecuteSmcBreakRef.current(res);
              }
            }
          }}
        />

        {/* 3. Trading Section: Strategy list, Martingale parameters (stake, multiplier, take profit, stop loss, max multiplier) & Multi-Market Scanner */}
        <TradingSection
          params={params}
          onUpdateParams={(newParams) => {
            const mergedParams: TradeParameters = { ...paramsRef.current, ...newParams };
            paramsRef.current = mergedParams;
            setParams((prev) => {
              const updated = { ...prev, ...newParams };
              autoRecoveryStorage.saveTradingParams(updated);
              return updated;
            });
            if (newParams.autopilotEnabled === false) {
              setAutopilotIsVirtual(false);
              autopilotIsVirtualRef.current = false;
            }
            if (newParams.pauseTradeEnabled === false) {
              setIsPausedAwaitingSignal(false);
              isPausedAwaitingSignalRef.current = false;
              setRecoveryLockedMarket(null);
              recoveryLockedMarketRef.current = null;
              setCycleLossCount(0);
              cycleLossCountRef.current = 0;
              pausedFromMarketRef.current = null;
            }
            if (newParams.virtualHookEnabled === false) {
              setIsInVirtualHook(false);
              isInVirtualHookRef.current = false;
              setVirtualHookLossCount(0);
              virtualHookLossCountRef.current = 0;
              setRealConsecutiveLosses(0);
              realConsecutiveLossesRef.current = 0;
            }
            if (newParams.virtualShiftEnabled === false) {
              setIsInVirtualShift(false);
              isInVirtualShiftRef.current = false;
              setVirtualShiftRealLosses(0);
              virtualShiftRealLossesRef.current = 0;
              setVirtualShiftLossCount(0);
              virtualShiftLossCountRef.current = 0;
            }
            if (newParams.virtualSwitchEnabled === false) {
              setIsInVirtualSwitch(false);
              isInVirtualSwitchRef.current = false;
              setVirtualSwitchLossCount(0);
              virtualSwitchLossCountRef.current = 0;
              setRealConsecutiveLosses(0);
              realConsecutiveLossesRef.current = 0;
            }
            if (newParams.virtualCountEnabled === true) {
              setIsInVirtualCount(true);
              isInVirtualCountRef.current = true;
              setVirtualCountLosses(0);
              virtualCountLossesRef.current = 0;
            } else if (newParams.virtualCountEnabled === false) {
              setIsInVirtualCount(false);
              isInVirtualCountRef.current = false;
              setVirtualCountLosses(0);
              virtualCountLossesRef.current = 0;
            } else if (
              typeof newParams.virtualCountThreshold === 'number' &&
              mergedParams.virtualCountEnabled &&
              isInVirtualCountRef.current &&
              virtualCountLossesRef.current >= Math.max(1, newParams.virtualCountThreshold)
            ) {
              setIsInVirtualCount(false);
              isInVirtualCountRef.current = false;
            }
            if (newParams.inInterModeEnabled === false) {
              setCurrentMode(0);
              currentModeRef.current = 0;
              setDefaultModeLossCount(0);
              defaultModeLossCountRef.current = 0;
              setInModeLossCount(0);
              inModeLossCountRef.current = 0;
              setModeFirstStake(0);
              modeFirstStakeRef.current = 0;
              setModeAccumulatedLoss(0);
              modeAccumulatedLossRef.current = 0;
              setIsInModeShiftVirtual(false);
              isInModeShiftVirtualRef.current = false;
              setModeShiftVirtualLosses(0);
              modeShiftVirtualLossesRef.current = 0;
            } else {
              if (newParams.inInterModeVirtualCountEnabled === false) {
                setIsInModeShiftVirtual(false);
                isInModeShiftVirtualRef.current = false;
                setModeShiftVirtualLosses(0);
                modeShiftVirtualLossesRef.current = 0;
              } else if (
                typeof newParams.inInterModeVirtualCountThreshold === 'number' &&
                mergedParams.inInterModeEnabled &&
                mergedParams.inInterModeVirtualCountEnabled &&
                isInModeShiftVirtualRef.current &&
                modeShiftVirtualLossesRef.current >= Math.max(1, newParams.inInterModeVirtualCountThreshold)
              ) {
                setIsInModeShiftVirtual(false);
                isInModeShiftVirtualRef.current = false;
              }

              // Live-sync In-Mode & Steps calculations when Steps, Payout%, Switch Threshold, or ON toggle changes
              if (mergedParams.inInterModeEnabled) {
                const modes = normalizeModesConfig(mergedParams.modesConfig);
                const payoutPct = mergedParams.autoMartingalePayoutPercent || 83;
                const switchThresh = Math.max(1, mergedParams.consecutivesToSwitchMode || 3);

                // If user turned In-Mode & Steps ON mid-loss-streak, carry existing sequential loss & consecutive losses
                if (newParams.inInterModeEnabled === true && currentModeRef.current === 0) {
                  const carriedLoss = Math.max(modeAccumulatedLossRef.current, accumulatedLossRef.current);
                  const carriedDefaultLosses = Math.max(defaultModeLossCountRef.current, currentMartingaleStepRef.current);
                  if (carriedLoss > 0.01) {
                    setModeAccumulatedLoss(carriedLoss);
                    modeAccumulatedLossRef.current = carriedLoss;
                    setDefaultModeLossCount(carriedDefaultLosses);
                    defaultModeLossCountRef.current = carriedDefaultLosses;
                  }
                }

                const activeLoss = Math.max(modeAccumulatedLossRef.current, accumulatedLossRef.current);

                if (currentModeRef.current >= 1) {
                  if (
                    activeLoss > 0.01 &&
                    (newParams.modesConfig !== undefined ||
                      newParams.autoMartingalePayoutPercent !== undefined ||
                      newParams.inInterModeEnabled === true)
                  ) {
                    const modeIdx = Math.min(9, Math.max(0, currentModeRef.current - 1));
                    const steps = Math.max(1, Math.round(modes[modeIdx]?.steps || 5));
                    const recalcFirst = calculateStepFirstStake(activeLoss, steps, payoutPct);
                    setModeFirstStake(recalcFirst);
                    modeFirstStakeRef.current = recalcFirst;
                  }
                } else if (
                  activeLoss > 0.01 &&
                  defaultModeLossCountRef.current >= switchThresh &&
                  (typeof newParams.consecutivesToSwitchMode === 'number' || newParams.inInterModeEnabled === true)
                ) {
                  const m1Steps = Math.max(1, Math.round(modes[0]?.steps || 5));
                  const m1First = calculateStepFirstStake(activeLoss, m1Steps, payoutPct);
                  setDefaultModeLossCount(0);
                  defaultModeLossCountRef.current = 0;
                  setCurrentMode(1);
                  currentModeRef.current = 1;
                  if (1 > maxModeReachedRef.current) {
                    maxModeReachedRef.current = 1;
                    setMaxModeReached(1);
                  }
                  setInModeLossCount(0);
                  inModeLossCountRef.current = 0;
                  setModeFirstStake(m1First);
                  modeFirstStakeRef.current = m1First;
                  setModeAccumulatedLoss(activeLoss);
                  modeAccumulatedLossRef.current = activeLoss;
                  if (mergedParams.inInterModeVirtualCountEnabled) {
                    setIsInModeShiftVirtual(true);
                    isInModeShiftVirtualRef.current = true;
                    setModeShiftVirtualLosses(0);
                    modeShiftVirtualLossesRef.current = 0;
                  }
                }
              }
            }

            autoRecoveryStorage.saveMartingaleState({
              currentMartingaleStep: currentMartingaleStepRef.current,
              cycleLossCount: newParams.pauseTradeEnabled === false ? 0 : cycleLossCountRef.current,
              isPausedAwaitingSignal: newParams.pauseTradeEnabled === false ? false : isPausedAwaitingSignalRef.current,
              recoveryLockedMarket: newParams.pauseTradeEnabled === false ? null : recoveryLockedMarketRef.current,
              accumulatedLoss: accumulatedLossRef.current,
              startingBalance: startingBalanceRef.current,
              currentPhase: currentPhaseRef.current,
              currentMode: currentModeRef.current,
              defaultModeLossCount: defaultModeLossCountRef.current,
              inModeLossCount: inModeLossCountRef.current,
              modeFirstStake: modeFirstStakeRef.current,
              modeAccumulatedLoss: modeAccumulatedLossRef.current,
              isInVirtualHook: newParams.virtualHookEnabled === false ? false : isInVirtualHookRef.current,
              virtualHookLossCount: newParams.virtualHookEnabled === false ? 0 : virtualHookLossCountRef.current,
              isInVirtualShift: newParams.virtualShiftEnabled === false ? false : isInVirtualShiftRef.current,
              virtualShiftRealLosses: newParams.virtualShiftEnabled === false ? 0 : virtualShiftRealLossesRef.current,
              virtualShiftLossCount: newParams.virtualShiftEnabled === false ? 0 : virtualShiftLossCountRef.current,
              isInVirtualSwitch: newParams.virtualSwitchEnabled === false ? false : isInVirtualSwitchRef.current,
              virtualSwitchLossCount: newParams.virtualSwitchEnabled === false ? 0 : virtualSwitchLossCountRef.current,
              realConsecutiveLosses: (newParams.virtualHookEnabled === false || newParams.virtualSwitchEnabled === false) ? 0 : realConsecutiveLossesRef.current,
              isInVirtualCount: newParams.virtualCountEnabled === false ? false : isInVirtualCountRef.current,
              virtualCountLosses: newParams.virtualCountEnabled === false ? 0 : virtualCountLossesRef.current,
              isInModeShiftVirtual: (newParams.inInterModeEnabled === false || newParams.inInterModeVirtualCountEnabled === false) ? false : isInModeShiftVirtualRef.current,
              modeShiftVirtualLosses: (newParams.inInterModeEnabled === false || newParams.inInterModeVirtualCountEnabled === false) ? 0 : modeShiftVirtualLossesRef.current,
              autopilotAccumulatedLoss: autopilotAccumulatedLossRef.current,
              autopilotRealLossStreak: autopilotRealLossStreakRef.current,
              autopilotVirtualLossCount: autopilotVirtualLossCountRef.current,
              autopilotVirtualWinCount: autopilotVirtualWinCountRef.current,
              autopilotIsVirtual: newParams.autopilotEnabled === false ? false : autopilotIsVirtualRef.current,
              autopilotSessionPnl: autopilotSessionPnlRef.current,
            });
          }}
          selectedStrategy={selectedStrategy}
          onSelectStrategy={(strat) => {
            setSelectedStrategy(strat);
            setParams((prev) => {
              const updated = {
                ...prev,
                contractType: strat.defaultContractType,
                duration: prev.duration >= 1 ? prev.duration : strat.recommendedDuration,
                multiplier: strat.recommendedMultiplier,
              };
              autoRecoveryStorage.saveTradingParams(updated);
              return updated;
            });
          }}
          isAutoTrading={isAutoTrading}
          onToggleAutoTrading={handleToggleAutoTrading}
          onManualTrade={async (type) => {
            if (connectionState !== 'authorized' && !sessionAuthRef.current) {
              await handleConnect('DEMO', appId);
            }
            executeTrade(type);
          }}
          currentMartingaleStep={currentMartingaleStep}
          currentCalculatedStake={calculatedStake}
          onResetMartingale={handleResetMartingale}
          isTradePending={isTradePending}
          currency={currency}
          botStatusMessage={botStatusMessage}
          isAuthorized={connectionState === 'authorized'}
          isPausedAwaitingSignal={isPausedAwaitingSignal}
          cycleLossCount={cycleLossCount}
          currentPhase={currentPhase}
          multiMarketEnabled={multiMarketEnabled}
          onToggleMultiMarket={handleToggleMultiMarket}
          selectedMarkets={selectedMarkets}
          onToggleMarket={handleToggleSelectMarket}
          onSelectAllMarkets={handleSelectAllMarkets}
          onClearAllMarkets={handleClearAllMarkets}
          marketScanStatus={marketScanStatus}
          activeTradeSymbol={tradeRecords.length > 0 && tradeRecords[0].status === 'open' ? tradeRecords[0].symbol : undefined}
          recoveryLockedMarket={recoveryLockedMarket}
          onUnlockMarkets={handleUnlockMarkets}
          accumulatedLoss={accumulatedLoss}
          currentMode={currentMode}
          maxModeReached={maxModeReached}
          defaultModeLossCount={defaultModeLossCount}
          inModeLossCount={inModeLossCount}
          modeFirstStake={modeFirstStake}
          modeAccumulatedLoss={modeAccumulatedLoss}
          isInVirtualHook={isInVirtualHook}
          virtualHookLossCount={virtualHookLossCount}
          realConsecutiveLosses={realConsecutiveLosses}
          isInVirtualShift={isInVirtualShift}
          virtualShiftRealLosses={virtualShiftRealLosses}
          virtualShiftLossCount={virtualShiftLossCount}
          isInVirtualSwitch={isInVirtualSwitch}
          currentVirtualSwitchStage={currentVirtualSwitchStage}
          virtualSwitchStageProfit={virtualSwitchStageProfit}
          isInVirtualCount={isInVirtualCount}
          virtualCountLosses={virtualCountLosses}
          isInModeShiftVirtual={isInModeShiftVirtual}
          modeShiftVirtualLosses={modeShiftVirtualLosses}
          individualMultiMarketEnabled={individualMultiMarketEnabled}
          onToggleIndividualMultiMarket={handleToggleIndividualMultiMarket}
          marketMartingaleStates={marketMartingaleStates}
          onResetAllMarketMartingales={handleResetAllMarketMartingales}
          activeTradeSymbols={activeTrades.map((t) => t.symbol)}
          availableBalance={settledCurrentBalance > 0 ? settledCurrentBalance : currentBalance}
          autopilotPlan={calculateAutopilotPlan({
            riskAmount: Number(params.autopilotRiskAmount ?? 0),
            accountBalance: settledCurrentBalance > 0 ? settledCurrentBalance : currentBalance,
            accumulatedLoss: autopilotAccumulatedLoss,
            realLossStreak: autopilotRealLossStreak,
            virtualLossCount: autopilotVirtualLossCount,
            virtualWinCount: autopilotVirtualWinCount,
            isVirtual: autopilotIsVirtual,
            sessionPnl: autopilotSessionPnl,
            payoutPercent: params.autoMartingalePayoutPercent || 83,
          })}
          autopilotAccumulatedLoss={autopilotAccumulatedLoss}
          autopilotRealLossStreak={autopilotRealLossStreak}
          autopilotVirtualLossCount={autopilotVirtualLossCount}
          autopilotVirtualWinCount={autopilotVirtualWinCount}
          autopilotIsVirtual={autopilotIsVirtual}
          onViewChart={(sym, name) => {
            const m = VOLATILITY_MARKETS.find((x) => x.symbol === sym) || {
              symbol: sym,
              name,
              shortName: sym,
              category: 'standard',
              minStake: 0.35,
              basePrice: 1000,
            };
            handleSelectMarket(m as MarketDefinition);
          }}
        />

        {/* 4. Trade History Table */}
        <TradeHistoryTable
          trades={tradeRecords}
          currency={currency}
          onRefresh={handleSyncBalance}
          onClearHistory={handleClearTradeHistory}
          isVirtualSystemEnabled={Boolean(params.autopilotEnabled || params.virtualHookEnabled || params.virtualShiftEnabled || params.virtualSwitchEnabled || params.virtualCountEnabled || (params.inInterModeEnabled && params.inInterModeVirtualCountEnabled))}
          isAutoTrading={isAutoTrading}
          autoTraderStartedAt={autoTraderStartedAt}
          autoTraderStoppedElapsedMs={autoTraderStoppedElapsedMs}
        />
      </main>

      {/* Footer */}
      <footer className="border-t border-zinc-800/80 bg-zinc-950 py-4 mt-8">
        <div className="max-w-7xl mx-auto px-4 text-center text-xs text-zinc-500 flex flex-col sm:flex-row items-center justify-between gap-2">
          <span>Deriv WebSocket API Terminal &bull; App ID: {appId}</span>
          <span className="text-[11px] text-zinc-600">
            Automated Risk Management &bull; Martingale Multiplier Protection &bull; Live Deriv ws3 feed
          </span>
        </div>
      </footer>

      {/* PAT Token Login Modal */}
      <LoginModal
        isOpen={isLoginModalOpen}
        onClose={() => setIsLoginModalOpen(false)}
        onConnect={handleConnect}
        connectionState={connectionState}
        connectionError={connectionError}
        defaultAppId={appId}
      />
    </div>
  );
}
