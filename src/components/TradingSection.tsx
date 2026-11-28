import React from 'react';
import { TradeParameters, TradingStrategy, MultiMarketScanItem, MarketMartingaleState } from '../types';
import { TRADING_STRATEGIES } from '../data/strategies';
import { MultiMarketSection } from './MultiMarketSection';
import { InInterModeMartingaleSection } from './InInterModeMartingaleSection';
import { VirtualHookSection } from './VirtualHookSection';
import { VirtualSwitchSection } from './VirtualSwitchSection';
import { VirtualCountSection } from './VirtualCountSection';
import {
  Sliders,
  Play,
  Square,
  TrendingUp,
  TrendingDown,
  ShieldAlert,
  Target,
  Layers,
  RotateCcw,
  Info,
  Pause,
  Calculator,
  Cpu,
  ShieldCheck,
  AlertTriangle,
} from 'lucide-react';
import { AutopilotPlan, MIN_DERIV_STAKE } from '../utils/autopilotEngine';

interface TradingSectionProps {
  params: TradeParameters;
  onUpdateParams: (newParams: Partial<TradeParameters>) => void;
  selectedStrategy?: TradingStrategy;
  onSelectStrategy?: (strategy: TradingStrategy) => void;
  isAutoTrading: boolean;
  onToggleAutoTrading: () => void;
  onManualTrade: (contractType: 'CALL' | 'PUT' | 'DIGITEVEN' | 'DIGITODD') => void;
  currentMartingaleStep: number;
  currentCalculatedStake: number;
  onResetMartingale: () => void;
  isTradePending: boolean;
  currency: string;
  botStatusMessage: string;
  isAuthorized: boolean;
  isPausedAwaitingSignal?: boolean;
  cycleLossCount?: number;
  multiMarketEnabled?: boolean;
  onToggleMultiMarket?: (enabled: boolean) => void;
  selectedMarkets?: string[];
  onToggleMarket?: (symbol: string) => void;
  onSelectAllMarkets?: (symbols: string[]) => void;
  onClearAllMarkets?: () => void;
  marketScanStatus?: Record<string, MultiMarketScanItem>;
  activeTradeSymbol?: string;
  onViewChart?: (symbol: string, name: string) => void;
  recoveryLockedMarket?: { symbol: string; symbolName: string } | null;
  onUnlockMarkets?: () => void;
  accumulatedLoss?: number;
  currentPhase?: number;
  currentMode?: number;
  maxModeReached?: number;
  defaultModeLossCount?: number;
  inModeLossCount?: number;
  modeFirstStake?: number;
  modeAccumulatedLoss?: number;
  isInVirtualHook?: boolean;
  virtualHookLossCount?: number;
  realConsecutiveLosses?: number;
  isInVirtualShift?: boolean;
  virtualShiftRealLosses?: number;
  virtualShiftLossCount?: number;
  isInVirtualSwitch?: boolean;
  currentVirtualSwitchStage?: number;
  virtualSwitchStageProfit?: number;
  isInVirtualCount?: boolean;
  virtualCountLosses?: number;
  isInModeShiftVirtual?: boolean;
  modeShiftVirtualLosses?: number;
  individualMultiMarketEnabled?: boolean;
  onToggleIndividualMultiMarket?: (enabled: boolean) => void;
  marketMartingaleStates?: Record<string, MarketMartingaleState>;
  onResetAllMarketMartingales?: () => void;
  activeTradeSymbols?: string[];
  availableBalance?: number;
  autopilotPlan?: AutopilotPlan;
  autopilotAccumulatedLoss?: number;
  autopilotRealLossStreak?: number;
  autopilotVirtualLossCount?: number;
  autopilotVirtualWinCount?: number;
  autopilotIsVirtual?: boolean;
}

export const TradingSection: React.FC<TradingSectionProps> = ({
  params,
  onUpdateParams,
  selectedStrategy,
  onSelectStrategy,
  isAutoTrading,
  onToggleAutoTrading,
  onManualTrade,
  currentMartingaleStep,
  currentCalculatedStake,
  onResetMartingale,
  isTradePending,
  currency,
  botStatusMessage,
  isPausedAwaitingSignal = false,
  cycleLossCount = 0,
  currentPhase = 1,
  multiMarketEnabled = false,
  onToggleMultiMarket = () => {},
  selectedMarkets = [],
  onToggleMarket = () => {},
  onSelectAllMarkets = () => {},
  onClearAllMarkets = () => {},
  marketScanStatus = {},
  activeTradeSymbol,
  onViewChart = () => {},
  recoveryLockedMarket,
  onUnlockMarkets,
  accumulatedLoss = 0,
  currentMode = 0,
  maxModeReached = 0,
  defaultModeLossCount = 0,
  inModeLossCount = 0,
  modeFirstStake = 0,
  modeAccumulatedLoss = 0,
  isInVirtualHook = false,
  virtualHookLossCount = 0,
  realConsecutiveLosses = 0,
  isInVirtualShift = false,
  virtualShiftRealLosses = 0,
  virtualShiftLossCount = 0,
  isInVirtualSwitch = false,
  currentVirtualSwitchStage = 1,
  virtualSwitchStageProfit = 0,
  isInVirtualCount = false,
  virtualCountLosses = 0,
  isInModeShiftVirtual = false,
  modeShiftVirtualLosses = 0,
  individualMultiMarketEnabled = false,
  onToggleIndividualMultiMarket = () => {},
  marketMartingaleStates = {},
  onResetAllMarketMartingales,
  activeTradeSymbols = [],
  availableBalance = 0,
  autopilotPlan,
  autopilotAccumulatedLoss = 0,
  autopilotRealLossStreak = 0,
  autopilotVirtualLossCount = 0,
  autopilotVirtualWinCount = 0,
  autopilotIsVirtual = false,
}) => {
  const [tpInput, setTpInput] = React.useState<string>(() => String(params.takeProfit ?? 10));
  const [slInput, setSlInput] = React.useState<string>(() => String(params.stopLoss ?? 10));
  const [expiryInput, setExpiryInput] = React.useState<string>(() => String(Math.max(1, Math.round(params.duration || 1))));
  const [riskInput, setRiskInput] = React.useState<string>(() => String(params.autopilotRiskAmount ?? 50));
  const [tpFocused, setTpFocused] = React.useState(false);
  const [slFocused, setSlFocused] = React.useState(false);
  const [expiryFocused, setExpiryFocused] = React.useState(false);
  const [riskFocused, setRiskFocused] = React.useState(false);

  const isAutopilot = Boolean(params.autopilotEnabled);
  const effectiveBalance = Number.isFinite(availableBalance) ? Math.max(0, Number(availableBalance)) : 0;

  React.useEffect(() => {
    if (!tpFocused && params.takeProfit > 0) {
      setTpInput(String(params.takeProfit));
    }
  }, [params.takeProfit, tpFocused]);

  React.useEffect(() => {
    if (!slFocused && params.stopLoss > 0) {
      setSlInput(String(params.stopLoss));
    }
  }, [params.stopLoss, slFocused]);

  React.useEffect(() => {
    if (!expiryFocused) {
      setExpiryInput(String(Math.max(1, Math.round(params.duration || 1))));
    }
  }, [params.duration, expiryFocused]);

  React.useEffect(() => {
    if (!riskFocused) {
      setRiskInput(String(params.autopilotRiskAmount ?? 50));
    }
  }, [params.autopilotRiskAmount, riskFocused]);

  return (
    <div className="rounded-2xl bg-zinc-900/70 border border-zinc-800/80 overflow-hidden backdrop-blur-sm">
      {/* Top Header & Strategy Selector */}
      <div className="px-4 py-3 border-b border-zinc-800/80 flex flex-wrap items-center justify-between gap-3 bg-zinc-950/40">
        <div className="flex items-center gap-2">
          <div className="p-1.5 rounded-lg bg-[#ff444f]/10 text-[#ff444f] border border-[#ff444f]/20">
            <Sliders className="w-4 h-4" />
          </div>
          <div>
            <h2 className="text-sm font-bold text-white tracking-wide">Trading Parameters</h2>
            <p className="text-[11px] text-zinc-400">Configure bot execution logic & risk</p>
          </div>
        </div>

        {/* Strategy Selector Dropdown */}
        {onSelectStrategy && (
          <div className="flex items-center gap-2">
            <span className="text-[11px] font-semibold text-zinc-400 hidden sm:inline">Strategy:</span>
            <div className="relative">
              <select
                id="strategy-selector"
                value={selectedStrategy?.id || 'smc_structure_confluence'}
                onChange={(e) => {
                  const found = TRADING_STRATEGIES.find((s) => s.id === e.target.value);
                  if (found) onSelectStrategy(found);
                }}
                className="bg-zinc-900 border border-zinc-700/80 hover:border-emerald-500/60 rounded-xl px-3 py-1.5 text-xs font-semibold text-white focus:outline-none focus:ring-1 focus:ring-emerald-500 cursor-pointer shadow-sm"
              >
                {TRADING_STRATEGIES.map((strat) => (
                  <option key={strat.id} value={strat.id} className="bg-zinc-900 text-white">
                    {strat.name}
                  </option>
                ))}
              </select>
            </div>
          </div>
        )}
      </div>

      <div className="p-2.5 sm:p-4 md:p-5 space-y-3 sm:space-y-4">
        {/* Autopilot Smart Money Management Card */}
        <div
          id="autopilot-card"
          className={`p-3 sm:p-3.5 rounded-xl border transition-all ${
            isAutopilot
              ? autopilotPlan && !autopilotPlan.isValidRiskBudget
                ? 'bg-rose-950/30 border-rose-500/50 shadow-md shadow-rose-950/20'
                : 'bg-gradient-to-br from-emerald-950/40 via-zinc-900/95 to-cyan-950/30 border-emerald-500/50 shadow-md shadow-emerald-950/20'
              : 'bg-zinc-950/70 border-zinc-800/80 hover:border-zinc-700'
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <div
                className={`p-1.5 rounded-lg border ${
                  isAutopilot
                    ? 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30'
                    : 'bg-zinc-900 text-zinc-400 border-zinc-800'
                }`}
              >
                <Cpu className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-xs sm:text-sm font-bold text-white tracking-wide">
                    Autopilot
                  </span>
                  <span
                    className={`text-[10px] font-mono font-bold px-1.5 py-0.5 rounded border ${
                      isAutopilot
                        ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
                        : 'bg-zinc-900 text-zinc-500 border-zinc-800'
                    }`}
                  >
                    {isAutopilot ? 'ON' : 'OFF'}
                  </span>
                  {isAutopilot && autopilotPlan && (
                    <span
                      className={`text-[10px] font-mono font-bold px-2 py-0.5 rounded border ${
                        !autopilotPlan.isValidRiskBudget || autopilotPlan.phase === 'budget_exhausted'
                          ? 'bg-rose-500/20 text-rose-300 border-rose-500/40'
                          : autopilotPlan.phase === 'virtual_probe'
                          ? 'bg-purple-500/20 text-purple-300 border-purple-500/40 animate-pulse'
                          : autopilotPlan.phase === 'recovery'
                          ? 'bg-amber-500/20 text-amber-300 border-amber-500/40'
                          : 'bg-cyan-500/15 text-cyan-300 border-cyan-500/30'
                      }`}
                    >
                      {autopilotPlan.phaseLabel}
                    </span>
                  )}
                </div>
                <p className="text-[11px] text-zinc-400 truncate">
                  Smart adaptive lot sizing, streak protection & recovery within your chosen risk budget
                </p>
              </div>
            </div>

            <button
              id="toggle-autopilot-btn"
              type="button"
              role="switch"
              aria-checked={isAutopilot}
              onClick={() => onUpdateParams({ autopilotEnabled: !isAutopilot })}
              className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none ${
                isAutopilot ? 'bg-emerald-500' : 'bg-zinc-700 hover:bg-zinc-600'
              }`}
            >
              <span
                className={`pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${
                  isAutopilot ? 'translate-x-4' : 'translate-x-0'
                }`}
              />
            </button>
          </div>

          {isAutopilot && (
            <div className="mt-3 pt-3 border-t border-zinc-800/80 space-y-2.5">
              <div className="flex flex-wrap items-end justify-between gap-2.5">
                <div className="flex-1 min-w-[180px]">
                  <div className="flex items-center justify-between gap-2 mb-1">
                    <label htmlFor="autopilot-risk-input" className="text-[11px] font-semibold text-emerald-300">
                      Risk Capital ({currency || 'USD'})
                    </label>
                    <span className="text-[10px] font-mono text-zinc-400">
                      Account Balance: <strong className="text-white">${effectiveBalance.toFixed(2)}</strong>
                    </span>
                  </div>
                  <div className="relative">
                    <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-zinc-400 font-mono text-xs">$</span>
                    <input
                      id="autopilot-risk-input"
                      type="number"
                      min={MIN_DERIV_STAKE}
                      step="any"
                      value={riskInput}
                      onFocus={() => setRiskFocused(true)}
                      onChange={(e) => {
                        const raw = e.target.value;
                        setRiskInput(raw);
                        const parsed = parseFloat(raw);
                        if (!isNaN(parsed) && parsed >= 0) {
                          onUpdateParams({ autopilotRiskAmount: parsed });
                        }
                      }}
                      onBlur={() => {
                        setRiskFocused(false);
                        const parsed = parseFloat(riskInput);
                        const valid = !isNaN(parsed) && parsed >= MIN_DERIV_STAKE
                          ? Number(parsed.toFixed(2))
                          : Math.max(MIN_DERIV_STAKE, Number((params.autopilotRiskAmount ?? 50).toFixed(2)));
                        onUpdateParams({ autopilotRiskAmount: valid });
                        setRiskInput(String(valid));
                      }}
                      className={`w-full bg-zinc-900 border rounded-lg pl-6 pr-2.5 py-1.5 text-xs font-mono font-bold text-white focus:outline-none focus:ring-1 ${
                        autopilotPlan && !autopilotPlan.isValidRiskBudget
                          ? 'border-rose-500/80 focus:ring-rose-500'
                          : 'border-emerald-500/50 focus:ring-emerald-500'
                      }`}
                      placeholder="50.00"
                    />
                  </div>
                </div>

                {/* Quick Risk Presets */}
                <div className="flex flex-wrap items-center gap-1">
                  {[
                    { label: '$25', value: 25 },
                    { label: '$50', value: 50 },
                    { label: '25%', value: Number((effectiveBalance * 0.25).toFixed(2)) },
                    { label: '50%', value: Number((effectiveBalance * 0.5).toFixed(2)) },
                    { label: 'Max', value: Number(effectiveBalance.toFixed(2)) },
                  ].map((preset) => {
                    const disabledPreset =
                      effectiveBalance < MIN_DERIV_STAKE ||
                      preset.value < MIN_DERIV_STAKE ||
                      preset.value > effectiveBalance + 1e-6;
                    const isActive = Math.abs((params.autopilotRiskAmount ?? 0) - preset.value) < 0.01 && !disabledPreset;
                    return (
                      <button
                        key={preset.label}
                        type="button"
                        disabled={disabledPreset}
                        onClick={() => {
                          setRiskInput(String(preset.value));
                          onUpdateParams({ autopilotRiskAmount: preset.value });
                        }}
                        className={`px-2 py-1.5 rounded-lg text-[10px] font-mono font-bold border transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                          isActive
                            ? 'bg-emerald-500/20 border-emerald-500/60 text-emerald-300'
                            : 'bg-zinc-900 border-zinc-700/80 text-zinc-300 hover:text-white hover:border-zinc-500'
                        }`}
                      >
                        {preset.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {autopilotPlan && !autopilotPlan.isValidRiskBudget && autopilotPlan.validationError && (
                <div className="p-2 rounded-lg bg-rose-500/15 border border-rose-500/40 flex items-center gap-2 text-[11px] text-rose-200">
                  <AlertTriangle className="w-3.5 h-3.5 text-rose-400 shrink-0" />
                  <span>{autopilotPlan.validationError}</span>
                </div>
              )}

              {autopilotPlan && (
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  <div className="p-2 rounded-lg bg-zinc-950/80 border border-zinc-800/80">
                    <div className="text-[10px] text-zinc-400">Remaining Risk</div>
                    <div className="text-xs font-mono font-bold text-emerald-400 mt-0.5">
                      ${autopilotPlan.remainingBudget.toFixed(2)}{' '}
                      <span className="text-[10px] text-zinc-500 font-normal">
                        / ${autopilotPlan.effectiveBudget.toFixed(2)}
                      </span>
                    </div>
                  </div>
                  <div className="p-2 rounded-lg bg-zinc-950/80 border border-zinc-800/80">
                    <div className="text-[10px] text-zinc-400">Smart Lot</div>
                    <div className="text-xs font-mono font-bold text-white mt-0.5">
                      {autopilotIsVirtual ? (
                        <span className="text-purple-300">Virtual Probe</span>
                      ) : (
                        `$${autopilotPlan.nextStake.toFixed(2)}`
                      )}
                    </div>
                  </div>
                  <div className="p-2 rounded-lg bg-zinc-950/80 border border-zinc-800/80">
                    <div className="text-[10px] text-zinc-400">Recovery Loss</div>
                    <div className={`text-xs font-mono font-bold mt-0.5 ${autopilotAccumulatedLoss > 0 ? 'text-rose-400' : 'text-zinc-300'}`}>
                      ${autopilotAccumulatedLoss.toFixed(2)}
                    </div>
                  </div>
                  <div className="p-2 rounded-lg bg-zinc-950/80 border border-zinc-800/80">
                    <div className="text-[10px] text-zinc-400">Loss Buffer</div>
                    <div className="text-xs font-mono font-bold text-cyan-300 mt-0.5">
                      ~{autopilotPlan.consecutiveLossBuffer} Losses
                    </div>
                  </div>
                </div>
              )}

              <div className="flex items-center gap-1.5 text-[10px] text-zinc-400">
                <ShieldCheck className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                <span>
                  Manual Stake, Martingale, Stop Loss, In-Mode & Virtual modules are locked while Autopilot controls all lot sizing. Post-Martingale remains active.
                </span>
              </div>
            </div>
          )}
        </div>

        {/* Continuous Trade Strategy Banner */}
        {selectedStrategy?.id === 'continuous_trade' && (() => {
          const expiryMin = Math.max(1, Math.round(params.duration || 1));
          const settleLabel = expiryMin > 1 ? `${expiryMin - 1}m 59s` : '59s';
          return (
            <div className="p-3 rounded-xl bg-gradient-to-r from-emerald-950/40 via-zinc-900/90 to-cyan-950/40 border border-emerald-500/40 text-xs shadow-md">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-2">
                  <span className="flex h-2 w-2 rounded-full bg-emerald-400 animate-ping" />
                  <span className="font-bold text-emerald-300">Continuous Trade Strategy Active</span>
                  <span className="px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">
                    {expiryMin}-Min Expiry (@ 59s / {settleLabel} Settle)
                  </span>
                </div>
              </div>
              <p className="text-zinc-300 text-[11px] mt-1.5">
                Continuously executes <strong>{expiryMin}-minute</strong> trades at <strong>59s</strong> based on the latest <strong>Change of Character (CHoCH)</strong>. If bullish CHoCH, the bot continuously buys (Rise/CALL) until a bearish CHoCH occurs, immediately flipping to selling (Fall/PUT). Settles at <strong>{settleLabel}</strong> — continuing with default stake on a win and applying Martingale on a loss.
              </p>
            </div>
          );
        })()}

        {/* Trading Parameters 2-Column Grid (Active across mobile, tablet & desktop) */}
        <div className="grid grid-cols-2 gap-2 sm:gap-3">
          {/* 1. Base Stake (Row 1, Left) */}
          <div className={`p-2 sm:p-2.5 rounded-xl bg-zinc-950/60 border border-zinc-800/80 focus-within:border-[#ff444f]/60 transition-colors min-w-0 ${isAutopilot ? 'opacity-55' : ''}`}>
            <div className="flex items-center justify-between gap-1 mb-1">
              <label htmlFor="stake-input" className="block text-[11px] sm:text-xs font-semibold text-zinc-300 truncate">
                Base Stake
              </label>
              {isAutopilot && (
                <span className="text-[9px] font-mono font-bold px-1 py-0.2 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                  AUTO
                </span>
              )}
            </div>
            <div className="relative">
              <span className="absolute left-2 top-1/2 -translate-y-1/2 text-zinc-500 font-mono text-xs">$</span>
              <input
                id="stake-input"
                type="number"
                min="0.35"
                step="0.5"
                disabled={isAutopilot}
                value={params.stake}
                onChange={(e) => onUpdateParams({ stake: Math.max(0.35, parseFloat(e.target.value) || 0.35) })}
                className="w-full bg-zinc-900 border border-zinc-700/80 rounded-lg pl-5 pr-2 py-1 text-xs font-mono text-white focus:outline-none focus:ring-1 focus:ring-[#ff444f] disabled:cursor-not-allowed disabled:text-zinc-500"
                placeholder="1.00"
              />
            </div>
          </div>

          {/* 2. Multiplier (Row 1, Right - opposite to Base Stake) */}
          <div className={`p-2 sm:p-2.5 rounded-xl bg-zinc-950/60 border border-zinc-800/80 focus-within:border-[#ff444f]/60 transition-colors min-w-0 ${isAutopilot ? 'opacity-55' : ''}`}>
            <div className="flex items-center justify-between gap-1 mb-1">
              <label htmlFor="multiplier-input" className="block text-[11px] sm:text-xs font-semibold text-zinc-300 truncate">
                Multiplier
              </label>
              {isAutopilot && (
                <span className="text-[9px] font-mono font-bold px-1 py-0.2 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                  AUTO
                </span>
              )}
            </div>
            <div className="relative">
              <input
                id="multiplier-input"
                type="number"
                min="1.0"
                max="10.0"
                step="0.1"
                disabled={isAutopilot || params.autoMartingaleEnabled}
                value={params.multiplier}
                onChange={(e) => onUpdateParams({ multiplier: Math.max(1.0, parseFloat(e.target.value) || 1.0) })}
                className="w-full bg-zinc-900 border border-zinc-700/80 rounded-lg px-2 py-1 text-xs font-mono text-white focus:outline-none focus:ring-1 focus:ring-[#ff444f] disabled:cursor-not-allowed disabled:text-zinc-500"
                placeholder="2.0"
              />
              <span className="absolute right-2 top-1/2 -translate-y-1/2 text-zinc-500 font-mono text-xs">x</span>
            </div>
          </div>

          {/* 3. Take Profit (Row 2, Left - under Base Stake) */}
          <div className="p-2 sm:p-2.5 rounded-xl bg-zinc-950/60 border border-zinc-800/80 focus-within:border-emerald-500/60 transition-colors min-w-0">
            <label htmlFor="take-profit-input" className="block text-[11px] sm:text-xs font-semibold text-emerald-400 mb-1 truncate">
              Take Profit
            </label>
            <div className="relative">
              <span className="absolute left-2 top-1/2 -translate-y-1/2 text-zinc-500 font-mono text-xs">$</span>
              <input
                id="take-profit-input"
                type="number"
                min="0.01"
                step="any"
                value={tpInput}
                onFocus={() => setTpFocused(true)}
                onChange={(e) => {
                  const raw = e.target.value;
                  setTpInput(raw);
                  const parsed = parseFloat(raw);
                  if (!isNaN(parsed) && parsed > 0) {
                    onUpdateParams({ takeProfit: parsed });
                  }
                }}
                onBlur={() => {
                  setTpFocused(false);
                  const parsed = parseFloat(tpInput);
                  const valid = !isNaN(parsed) && parsed > 0 ? parsed : (params.takeProfit > 0 ? params.takeProfit : 0.01);
                  onUpdateParams({ takeProfit: valid });
                  setTpInput(String(valid));
                }}
                className="w-full bg-zinc-900 border border-zinc-700/80 rounded-lg pl-5 pr-2 py-1 text-xs font-mono text-white focus:outline-none focus:ring-1 focus:ring-emerald-500"
                placeholder="10.00"
              />
            </div>
          </div>

          {/* 4. Stop Loss (Row 2, Right - under Multiplier) */}
          <div className={`p-2 sm:p-2.5 rounded-xl bg-zinc-950/60 border border-zinc-800/80 focus-within:border-rose-500/60 transition-colors min-w-0 ${isAutopilot ? 'opacity-55' : ''}`}>
            <div className="flex items-center justify-between gap-1 mb-1">
              <label htmlFor="stop-loss-input" className="block text-[11px] sm:text-xs font-semibold text-rose-400 truncate">
                Stop Loss
              </label>
              {isAutopilot && (
                <span className="text-[9px] font-mono font-bold px-1 py-0.2 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                  AUTO
                </span>
              )}
            </div>
            <div className="relative">
              <span className="absolute left-2 top-1/2 -translate-y-1/2 text-zinc-500 font-mono text-xs">$</span>
              <input
                id="stop-loss-input"
                type="number"
                min="0.01"
                step="any"
                disabled={isAutopilot}
                value={slInput}
                onFocus={() => setSlFocused(true)}
                onChange={(e) => {
                  const raw = e.target.value;
                  setSlInput(raw);
                  const parsed = parseFloat(raw);
                  if (!isNaN(parsed) && parsed > 0) {
                    onUpdateParams({ stopLoss: parsed });
                  }
                }}
                onBlur={() => {
                  setSlFocused(false);
                  const parsed = parseFloat(slInput);
                  const valid = !isNaN(parsed) && parsed > 0 ? parsed : (params.stopLoss > 0 ? params.stopLoss : 0.01);
                  onUpdateParams({ stopLoss: valid });
                  setSlInput(String(valid));
                }}
                className="w-full bg-zinc-900 border border-zinc-700/80 rounded-lg pl-5 pr-2 py-1 text-xs font-mono text-white focus:outline-none focus:ring-1 focus:ring-rose-500 disabled:cursor-not-allowed disabled:text-zinc-500"
                placeholder="10.00"
              />
            </div>
          </div>

          {/* 5. Maximum Martingale (Row 3, Left - under Take Profit) */}
          <div className={`p-2 sm:p-2.5 rounded-xl bg-zinc-950/60 border border-zinc-800/80 focus-within:border-amber-500/60 transition-colors min-w-0 ${isAutopilot ? 'opacity-55' : ''}`}>
            <div className="flex items-center justify-between gap-1 mb-1">
              <label htmlFor="max-multiplier-input" className="block text-[11px] sm:text-xs font-semibold text-amber-400 truncate">
                Maximum Martingale
              </label>
              {isAutopilot && (
                <span className="text-[9px] font-mono font-bold px-1 py-0.2 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                  AUTO
                </span>
              )}
            </div>
            <div className="relative">
              <input
                id="max-multiplier-input"
                type="number"
                min="1"
                max="50"
                step="1"
                disabled={isAutopilot}
                value={params.maxMultiplier}
                onChange={(e) => onUpdateParams({ maxMultiplier: Math.max(1, parseInt(e.target.value, 10) || 1) })}
                className="w-full bg-zinc-900 border border-zinc-700/80 rounded-lg px-2 py-1 text-xs font-mono text-white focus:outline-none focus:ring-1 focus:ring-amber-500 disabled:cursor-not-allowed disabled:text-zinc-500"
                placeholder="5"
              />
            </div>
          </div>

          {/* 6. Auto Martingale (Row 3, Right - opposite Maximum Martingale) */}
          <div className={`p-2 sm:p-2.5 rounded-xl bg-zinc-950/60 border border-zinc-800/80 flex flex-col justify-between transition-colors min-w-0 ${isAutopilot ? 'opacity-55' : ''}`}>
            <div className="flex items-center justify-between gap-1 mb-1">
              <span className="text-[11px] sm:text-xs font-semibold text-zinc-300 truncate">
                Auto Martingale
              </span>
              {isAutopilot ? (
                <span className="text-[9px] font-mono font-bold px-1 py-0.2 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                  AUTO
                </span>
              ) : (
                <span className={`text-[10px] font-mono font-bold ${params.autoMartingaleEnabled ? 'text-emerald-400' : 'text-zinc-500'}`}>
                  {params.autoMartingaleEnabled ? 'ON' : 'OFF'}
                </span>
              )}
            </div>
            <div className="flex items-center justify-between pt-0.5">
              <span className="text-[10px] text-zinc-500 truncate">
                {isAutopilot ? 'Managed' : params.autoMartingaleEnabled ? 'Auto ON' : 'Auto OFF'}
              </span>
              <button
                id="toggle-auto-martingale-btn"
                type="button"
                role="switch"
                disabled={isAutopilot}
                aria-checked={Boolean(params.autoMartingaleEnabled)}
                onClick={() => onUpdateParams({ autoMartingaleEnabled: !params.autoMartingaleEnabled })}
                className={`relative inline-flex h-5 w-9 shrink-0 rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none disabled:cursor-not-allowed ${
                  isAutopilot ? 'bg-zinc-700' : params.autoMartingaleEnabled ? 'bg-emerald-500 cursor-pointer' : 'bg-zinc-700 hover:bg-zinc-600 cursor-pointer'
                }`}
              >
                <span
                  className={`pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${
                    params.autoMartingaleEnabled ? 'translate-x-4' : 'translate-x-0'
                  }`}
                />
              </button>
            </div>
          </div>

          {/* 7. Post Martingale (Pause) — Remains Active Even When Autopilot Is ON */}
          <div className="p-2 sm:p-2.5 rounded-xl bg-zinc-950/60 border border-zinc-800/80 flex flex-col justify-between transition-colors min-w-0">
            <div className="flex items-center justify-between gap-1 mb-1">
              <span className="text-[11px] sm:text-xs font-semibold text-zinc-300 truncate" title="Post-Martingale: Pause after chosen consecutive losses">
                Post Martingale
              </span>
              <span className={`text-[10px] font-mono font-bold ${params.pauseTradeEnabled !== false ? 'text-purple-400' : 'text-zinc-500'}`}>
                {params.pauseTradeEnabled !== false ? 'ON' : 'OFF'}
              </span>
            </div>
            <div className="flex items-center justify-between pt-0.5">
              <button
                id="toggle-post-trade-btn"
                type="button"
                role="switch"
                aria-checked={params.pauseTradeEnabled !== false}
                onClick={() => onUpdateParams({ pauseTradeEnabled: params.pauseTradeEnabled === false ? true : false })}
                className={`relative inline-flex h-5 w-9 shrink-0 rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none cursor-pointer ${
                  params.pauseTradeEnabled !== false ? 'bg-purple-600' : 'bg-zinc-700 hover:bg-zinc-600'
                }`}
              >
                <span
                  className={`pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${
                    params.pauseTradeEnabled !== false ? 'translate-x-4' : 'translate-x-0'
                  }`}
                />
              </button>
            </div>

            {/* Dropdown for Pause Losses when Post Martingale is enabled */}
            {params.pauseTradeEnabled !== false && (
              <div className="mt-1.5 pt-1.5 border-t border-zinc-800/80 flex items-center justify-between gap-1">
                <label htmlFor="post-martingale-dropdown" className="text-[10px] text-zinc-400 truncate">
                  Pause After:
                </label>
                <select
                  id="post-martingale-dropdown"
                  value={params.pauseLossThreshold ?? 2}
                  onChange={(e) => onUpdateParams({ pauseLossThreshold: parseInt(e.target.value, 10) || 2 })}
                  className="bg-zinc-900 border border-zinc-700 rounded px-1.5 py-0.5 text-[10px] font-mono font-bold text-white focus:outline-none focus:ring-1 focus:ring-purple-500 cursor-pointer"
                >
                  {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20].map((num) => (
                    <option key={num} value={num}>
                      {num} {num === 1 ? 'Loss' : 'Losses'}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>

          {/* 8. Virtual Hook (Row 4, Right - alongside Post Martingale) */}
          <VirtualHookSection
            params={params}
            onUpdateParams={onUpdateParams}
            isInVirtualHook={isInVirtualHook}
            virtualHookLossCount={virtualHookLossCount}
            realConsecutiveLosses={realConsecutiveLosses}
            currency={currency}
            disabled={isAutopilot}
          />

          {/* 9. Virtual Shift (Row 5, Full Width inside Trade Parameters) */}
          {(() => {
            const shiftEnabled = Boolean(params.virtualShiftEnabled);
            const shiftThreshold = Math.max(1, params.virtualShiftThreshold ?? 3);
            return (
              <div
                id="virtual-shift-card"
                className={`col-span-2 p-2.5 sm:p-3 rounded-xl border transition-colors min-w-0 ${
                  isAutopilot
                    ? 'bg-zinc-950/40 border-zinc-800/60 opacity-55'
                    : shiftEnabled && isInVirtualShift
                    ? 'bg-purple-950/30 border-purple-500/50'
                    : 'bg-zinc-950/60 border-zinc-800/80 focus-within:border-purple-500/60'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="text-[11px] sm:text-xs font-semibold text-zinc-200">
                      Virtual Shift
                    </span>
                    {isAutopilot ? (
                      <span className="text-[9px] font-mono font-bold px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                        AUTO
                      </span>
                    ) : (
                      <span className={`text-[10px] font-mono font-bold ${shiftEnabled ? 'text-purple-400' : 'text-zinc-500'}`}>
                        {shiftEnabled ? 'ON' : 'OFF'}
                      </span>
                    )}
                    {!isAutopilot && shiftEnabled && (
                      isInVirtualShift ? (
                        <span className="text-[10px] font-mono font-bold px-1.5 py-0.5 rounded bg-purple-500/20 text-purple-300 border border-purple-500/40 animate-pulse">
                          Virtual Active ({virtualShiftLossCount} V-Loss{virtualShiftLossCount === 1 ? '' : 'es'} → Wait 1 Win)
                        </span>
                      ) : (
                        <span className="text-[10px] font-mono font-semibold px-1.5 py-0.5 rounded bg-zinc-900 text-zinc-400 border border-zinc-800">
                          Real Losses: {virtualShiftRealLosses}/{shiftThreshold}
                        </span>
                      )
                    )}
                  </div>

                  <button
                    id="toggle-virtual-shift-btn"
                    type="button"
                    role="switch"
                    disabled={isAutopilot}
                    aria-checked={shiftEnabled}
                    onClick={() => onUpdateParams({ virtualShiftEnabled: !shiftEnabled })}
                    className={`relative inline-flex h-5 w-9 shrink-0 rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none disabled:cursor-not-allowed ${
                      isAutopilot ? 'bg-zinc-700' : shiftEnabled ? 'bg-purple-600 cursor-pointer' : 'bg-zinc-700 hover:bg-zinc-600 cursor-pointer'
                    }`}
                  >
                    <span
                      className={`pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${
                        shiftEnabled ? 'translate-x-4' : 'translate-x-0'
                      }`}
                    />
                  </button>
                </div>

                {!isAutopilot && shiftEnabled && (
                  <div className="mt-2 pt-2 border-t border-zinc-800/80 flex flex-wrap items-center justify-between gap-2">
                    <label htmlFor="virtual-shift-threshold-input" className="text-[10px] sm:text-[11px] text-zinc-400">
                      Consecutive Real Losses to Shift to Virtual (resumes Real on 1 Virtual Win):
                    </label>
                    <input
                      id="virtual-shift-threshold-input"
                      type="number"
                      min="1"
                      max="50"
                      step="1"
                      disabled={isAutopilot}
                      value={shiftThreshold}
                      onChange={(e) => {
                        const safeVal = Math.max(1, Math.min(50, Math.floor(Number(e.target.value)) || 1));
                        onUpdateParams({ virtualShiftThreshold: safeVal });
                      }}
                      className="w-16 sm:w-20 bg-zinc-900 border border-zinc-700 rounded-lg px-2 py-1 text-xs font-mono font-bold text-center text-white focus:outline-none focus:ring-1 focus:ring-purple-500 disabled:cursor-not-allowed"
                      placeholder="3"
                    />
                  </div>
                )}
              </div>
            );
          })()}

          {/* 10. Trade Expiry (Row 6, Full Width) */}
          {(() => {
            const expiryMin = Math.max(1, Math.round(params.duration || 1));
            const settleLabel = expiryMin > 1 ? `${expiryMin - 1}m 59s` : '59s';
            return (
              <div className="col-span-2 p-2.5 sm:p-3 rounded-xl bg-zinc-950/60 border border-zinc-800/80 focus-within:border-cyan-500/60 transition-colors min-w-0">
                <div className="flex flex-wrap items-center justify-between gap-2 mb-1.5">
                  <label htmlFor="trade-expiry-input" className="text-[11px] sm:text-xs font-semibold text-cyan-400">
                    Trade Expiry (Minutes)
                  </label>
                  <span className="text-[10px] font-mono font-semibold text-zinc-400 bg-zinc-900/90 border border-zinc-800 px-2 py-0.5 rounded">
                    Settles at <span className="text-amber-400 font-bold">{settleLabel}</span>
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <div className="relative flex-1 min-w-[110px]">
                    <input
                      id="trade-expiry-input"
                      type="number"
                      min="1"
                      max="1440"
                      step="1"
                      value={expiryInput}
                      onFocus={() => setExpiryFocused(true)}
                      onChange={(e) => {
                        const raw = e.target.value;
                        setExpiryInput(raw);
                        const parsed = parseInt(raw, 10);
                        if (!isNaN(parsed) && parsed >= 1) {
                          onUpdateParams({ duration: Math.min(1440, parsed), durationUnit: 'm' });
                        }
                      }}
                      onBlur={() => {
                        setExpiryFocused(false);
                        const parsed = parseInt(expiryInput, 10);
                        const valid = !isNaN(parsed) && parsed >= 1 ? Math.min(1440, parsed) : Math.max(1, Math.round(params.duration || 1));
                        onUpdateParams({ duration: valid, durationUnit: 'm' });
                        setExpiryInput(String(valid));
                      }}
                      className="w-full bg-zinc-900 border border-zinc-700/80 rounded-lg px-2.5 py-1 text-xs font-mono font-bold text-white focus:outline-none focus:ring-1 focus:ring-cyan-500"
                      placeholder="1"
                    />
                    <span className="absolute right-2.5 top-1/2 -translate-y-1/2 text-zinc-500 font-mono text-[10px]">min</span>
                  </div>
                  <div className="flex items-center gap-1">
                    {[1, 2, 3, 5, 10].map((m) => (
                      <button
                        key={m}
                        type="button"
                        onClick={() => {
                          setExpiryInput(String(m));
                          onUpdateParams({ duration: m, durationUnit: 'm' });
                        }}
                        className={`px-2 py-1 rounded-lg text-[10px] font-mono font-bold border transition-colors cursor-pointer ${
                          expiryMin === m
                            ? 'bg-cyan-500/20 border-cyan-500/60 text-cyan-300'
                            : 'bg-zinc-900 border-zinc-700/70 text-zinc-400 hover:text-white hover:border-zinc-600'
                        }`}
                      >
                        {m}m
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            );
          })()}
        </div>

        {/* In-Mode and Inter-Mode Martingale Section (10 Modes) */}
        <InInterModeMartingaleSection
          params={params}
          onUpdateParams={onUpdateParams}
          currentMode={currentMode}
          maxModeReached={maxModeReached}
          inModeLossCount={inModeLossCount}
          modeFirstStake={modeFirstStake}
          modeAccumulatedLoss={modeAccumulatedLoss}
          currentCalculatedStake={currentCalculatedStake}
          currency={currency}
          isInModeShiftVirtual={isInModeShiftVirtual}
          modeShiftVirtualLosses={modeShiftVirtualLosses}
          disabled={isAutopilot}
        />

        {/* Virtual Switch and Virtual Count (Side-by-side: Virtual Switch left, Virtual Count opposite) */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 sm:gap-3">
          <VirtualSwitchSection
            params={params}
            onUpdateParams={onUpdateParams}
            currentStage={currentVirtualSwitchStage}
            stageProfit={virtualSwitchStageProfit}
            isInVirtualSwitch={isInVirtualSwitch}
            realConsecutiveLosses={realConsecutiveLosses}
            disabled={isAutopilot}
          />
          <VirtualCountSection
            params={params}
            onUpdateParams={onUpdateParams}
            isInVirtualCount={isInVirtualCount}
            virtualCountLosses={virtualCountLosses}
            disabled={isAutopilot}
          />
        </div>

        {/* Multi-Market Trading & Scanner Section */}
        <MultiMarketSection
          multiMarketEnabled={multiMarketEnabled}
          onToggleMultiMarket={onToggleMultiMarket}
          selectedMarkets={selectedMarkets}
          onToggleMarket={onToggleMarket}
          onSelectAllMarkets={onSelectAllMarkets}
          onClearAllMarkets={onClearAllMarkets}
          marketScanStatus={marketScanStatus}
          currentSymbol={params.symbol}
          currentSymbolName={params.symbolName}
          activeTradeSymbol={activeTradeSymbol}
          activeTradeSymbols={activeTradeSymbols}
          onViewChart={onViewChart}
          isAutoTrading={isAutoTrading}
          recoveryLockedMarket={recoveryLockedMarket}
          onUnlockMarkets={onUnlockMarkets}
          individualMultiMarketEnabled={individualMultiMarketEnabled}
          onToggleIndividualMultiMarket={onToggleIndividualMultiMarket}
          maxConcurrentTrades={params.maxConcurrentTrades ?? 1}
          onUpdateMaxConcurrentTrades={(val: number) => onUpdateParams({ maxConcurrentTrades: val })}
          marketMartingaleStates={marketMartingaleStates}
          onResetAllMarketMartingales={onResetAllMarketMartingales}
          baseStake={params.stake}
          autopilotEnabled={isAutopilot}
        />

        {/* Martingale / Autopilot Status & Actions */}
        <div className="p-3 rounded-xl bg-zinc-950 border border-zinc-800/90 flex flex-wrap items-center justify-between gap-3">
          {isAutopilot ? (
            <div className="flex items-center gap-2 text-xs flex-wrap">
              <span className="text-zinc-400">Mode:</span>
              <span
                className={`font-mono font-bold px-2 py-0.5 rounded border ${
                  autopilotPlan && !autopilotPlan.isValidRiskBudget
                    ? 'bg-rose-500/20 text-rose-300 border-rose-500/40'
                    : autopilotIsVirtual
                    ? 'bg-purple-500/20 text-purple-300 border-purple-500/50 animate-pulse'
                    : 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40'
                }`}
              >
                Autopilot ({autopilotPlan?.phaseLabel || 'Ready'})
              </span>

              {autopilotIsVirtual ? (
                <span className="text-[10px] font-mono font-bold px-1.5 py-0.5 rounded bg-purple-500/20 text-purple-300 border border-purple-500/40">
                  Virtual Probe: {autopilotVirtualWinCount}/{autopilotPlan?.requiredVirtualWins ?? 1}W · {autopilotVirtualLossCount}L
                </span>
              ) : (
                <span className="text-[10px] font-mono font-semibold px-1.5 py-0.5 rounded bg-zinc-900 text-zinc-300 border border-zinc-800">
                  Streak: {autopilotRealLossStreak}/{autopilotPlan?.streakBreakThreshold ?? 2}L
                </span>
              )}

              {params.pauseTradeEnabled !== false && (isPausedAwaitingSignal || cycleLossCount > 0 || (currentPhase || 1) > 1 || autopilotRealLossStreak > 0 || autopilotAccumulatedLoss > 0 || autopilotIsVirtual) && (
                <span
                  className={`text-[10px] font-mono font-semibold px-1.5 py-0.5 rounded border ${
                    isPausedAwaitingSignal
                      ? 'bg-amber-500/15 text-amber-300 border-amber-500/40 animate-pulse'
                      : 'bg-purple-500/10 text-purple-300 border-purple-500/30'
                  }`}
                >
                  {isPausedAwaitingSignal
                    ? `Phase ${Math.max(1, (currentPhase || 1) - 1)} Paused (${params.pauseLossThreshold ?? 2}/${params.pauseLossThreshold ?? 2}) — Awaiting Signal`
                    : `Phase ${currentPhase || 1} (${cycleLossCount}/${params.pauseLossThreshold ?? 2})`}
                </span>
              )}

              {autopilotAccumulatedLoss > 0 && (
                <>
                  <span className="text-zinc-400 ml-1">Recovery Loss:</span>
                  <span className="font-mono font-bold text-rose-400 bg-rose-500/10 px-1.5 py-0.5 rounded border border-rose-500/20">
                    ${autopilotAccumulatedLoss.toFixed(2)}
                  </span>
                </>
              )}

              {autopilotPlan && (
                <>
                  <span className="text-zinc-400 ml-1">Budget Left:</span>
                  <span className="font-mono font-bold text-emerald-300 bg-emerald-500/10 px-1.5 py-0.5 rounded border border-emerald-500/20">
                    ${autopilotPlan.remainingBudget.toFixed(2)}
                  </span>
                </>
              )}

              <span className="text-zinc-400 ml-1">Next Smart Stake:</span>
              <span className="font-mono font-bold text-white text-xs bg-zinc-900 px-2 py-0.5 rounded border border-zinc-700">
                {autopilotIsVirtual ? '$0.00 (Virtual)' : `$${currentCalculatedStake.toFixed(2)}`}
              </span>
            </div>
          ) : (
          <div className="flex items-center gap-2 text-xs flex-wrap">
            <span className="text-zinc-400">Mode:</span>
            {isInVirtualCount ? (
              <span className="font-mono font-bold px-2 py-0.5 rounded bg-purple-500/20 text-purple-300 border border-purple-500/50 animate-pulse">
                Virtual Count ({virtualCountLosses}/{params.virtualCountThreshold ?? 3} Losses)
              </span>
            ) : params.inInterModeEnabled && params.inInterModeVirtualCountEnabled && isInModeShiftVirtual && currentMode > 0 ? (
              <span className="font-mono font-bold px-2 py-0.5 rounded bg-purple-500/20 text-purple-300 border border-purple-500/50 animate-pulse">
                Mode {currentMode} Virtual ({modeShiftVirtualLosses}/{params.inInterModeVirtualCountThreshold ?? 2} Losses)
              </span>
            ) : params.virtualCountEnabled ? (
              <span className="font-mono font-bold px-2 py-0.5 rounded bg-emerald-500/10 text-emerald-400 border border-emerald-500/30">
                Virtual Count (Trading Real)
              </span>
            ) : isInVirtualSwitch ? (
              <span className="font-mono font-bold px-2 py-0.5 rounded bg-purple-500/20 text-purple-300 border border-purple-500/50 animate-pulse">
                Virtual Switch (Box {currentVirtualSwitchStage})
              </span>
            ) : isInVirtualHook ? (
              <span className="font-mono font-bold px-2 py-0.5 rounded bg-purple-500/20 text-purple-300 border border-purple-500/50 animate-pulse">
                Virtual Hook ({virtualHookLossCount} Virtual Losses)
              </span>
            ) : params.virtualSwitchEnabled ? (
              <span className="font-mono font-bold px-2 py-0.5 rounded bg-emerald-500/10 text-emerald-400 border border-emerald-500/30">
                Virtual Switch (Box {currentVirtualSwitchStage})
              </span>
            ) : params.inInterModeEnabled ? (
              <span className="font-mono font-bold px-2 py-0.5 rounded bg-cyan-500/10 text-cyan-300 border border-cyan-500/30">
                In-Mode / Steps ({currentMode > 0 ? `Mode ${currentMode}` : 'Default'})
              </span>
            ) : params.autoMartingaleEnabled ? (
              <span className="font-mono font-bold px-2 py-0.5 rounded bg-emerald-500/10 text-emerald-400 border border-emerald-500/30">
                Auto Martingale ({params.autoMartingalePayoutPercent ?? 83}% Recovery)
              </span>
            ) : (
              <span className="font-mono font-bold px-2 py-0.5 rounded bg-amber-500/10 text-amber-400 border border-amber-500/30">
                Multiplier ({params.multiplier}x Factor)
              </span>
            )}

            {params.virtualShiftEnabled && (
              <span
                className={`text-[10px] font-mono font-bold px-1.5 py-0.5 rounded border ${
                  isInVirtualShift
                    ? 'bg-purple-500/20 text-purple-300 border-purple-500/50 animate-pulse'
                    : 'bg-purple-500/10 text-purple-300 border-purple-500/30'
                }`}
              >
                {isInVirtualShift
                  ? `Virtual Shift (${virtualShiftLossCount} V-Loss${virtualShiftLossCount === 1 ? '' : 'es'} → Wait 1 Win)`
                  : `Virtual Shift (${virtualShiftRealLosses}/${params.virtualShiftThreshold ?? 3} Real)`}
              </span>
            )}

            <span className="text-zinc-400 ml-1 sm:ml-2">Step:</span>
            <span className="font-mono font-bold text-zinc-300">
              {params.individualMultiMarketEnabled
                ? Math.max(currentMartingaleStep, ...Object.values(marketMartingaleStates).map((s) => s?.currentMartingaleStep || 0))
                : currentMartingaleStep}
            </span>

            {params.inInterModeEnabled && currentMode > 0 ? (
              <>
                <span className="text-[10px] font-mono font-semibold px-1.5 py-0.5 rounded bg-cyan-500/10 text-cyan-300 border border-cyan-500/30">
                  In-Mode Loss: {inModeLossCount}/{params.consecutivesToSwitchMode ?? 3}
                </span>
                {modeFirstStake > 0 && (
                  <span className="text-[10px] font-mono font-semibold px-1.5 py-0.5 rounded bg-cyan-500/10 text-cyan-200 border border-cyan-500/20">
                    1st Stake: ${modeFirstStake.toFixed(2)}
                  </span>
                )}
              </>
            ) : params.inInterModeEnabled && defaultModeLossCount > 0 ? (
              <span className="text-[10px] font-mono font-semibold px-1.5 py-0.5 rounded bg-cyan-500/10 text-cyan-300 border border-cyan-500/30">
                Default Loss: {defaultModeLossCount}/{params.consecutivesToSwitchMode ?? 3}
              </span>
            ) : null}

            {params.pauseTradeEnabled !== false && (isPausedAwaitingSignal || cycleLossCount > 0 || currentMartingaleStep > 0 || (accumulatedLoss || 0) > 0 || (params.inInterModeEnabled && (currentMode > 0 || defaultModeLossCount > 0)) || isInVirtualCount || isInModeShiftVirtual || isInVirtualShift) && (
              <span
                className={`text-[10px] font-mono font-semibold px-1.5 py-0.5 rounded border ${
                  isPausedAwaitingSignal
                    ? 'bg-amber-500/15 text-amber-300 border-amber-500/40 animate-pulse'
                    : 'bg-purple-500/10 text-purple-300 border-purple-500/30'
                }`}
              >
                {isPausedAwaitingSignal
                  ? `Phase ${Math.max(1, (currentPhase || 1) - 1)} Paused (${params.pauseLossThreshold ?? 2}/${params.pauseLossThreshold ?? 2}) — Awaiting Signal`
                  : `Phase ${currentPhase || 1} (${cycleLossCount}/${params.pauseLossThreshold ?? 2})`}
              </span>
            )}

            {params.inInterModeEnabled && (modeAccumulatedLoss > 0 || (accumulatedLoss || 0) > 0) ? (
              <>
                <span className="text-zinc-400 ml-1 sm:ml-2">Sequence Loss:</span>
                <span className="font-mono font-bold text-rose-400 bg-rose-500/10 px-1.5 py-0.5 rounded border border-rose-500/20">
                  ${Math.max(modeAccumulatedLoss, accumulatedLoss || 0).toFixed(2)}
                </span>
              </>
            ) : params.autoMartingaleEnabled && (accumulatedLoss || 0) > 0 && (
              <>
                <span className="text-zinc-400 ml-1 sm:ml-2">Loss to Recover:</span>
                <span className="font-mono font-bold text-rose-400 bg-rose-500/10 px-1.5 py-0.5 rounded border border-rose-500/20">
                  ${(accumulatedLoss || 0).toFixed(2)}
                </span>
              </>
            )}

            <span className="text-zinc-400 ml-1 sm:ml-2">Next Martingale:</span>
            <span className="font-mono font-bold text-white text-xs bg-zinc-900 px-2 py-0.5 rounded border border-zinc-700">
              ${currentCalculatedStake.toFixed(2)}
            </span>
          </div>
          )}

          <button
            id="reset-martingale-btn"
            type="button"
            onClick={onResetMartingale}
            className="flex items-center gap-1.5 px-3 py-1 rounded-lg bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/30 hover:border-rose-500/50 text-rose-300 hover:text-white text-xs font-semibold transition-all cursor-pointer shadow-sm active:scale-95"
            title="Reset all Martingale steps and accumulated losses across all markets to start trading from the first stake"
          >
            <RotateCcw className="w-3.5 h-3.5 text-rose-400" />
            <span>Reset</span>
          </button>
        </div>

        {/* Bot Status & Trigger Feedback Message */}
        {botStatusMessage && (
          <div className="p-2.5 rounded-xl bg-zinc-900/90 border border-zinc-700/60 flex items-center gap-2 text-xs text-zinc-300">
            <Info className="w-4 h-4 text-cyan-400 flex-shrink-0" />
            <span className="truncate">{botStatusMessage}</span>
          </div>
        )}

        {/* Execution Buttons: Auto Trading and Manual Buy */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          {/* Auto Trading Master Button */}
          <button
            id="toggle-autotrade-btn"
            disabled={isTradePending}
            onClick={onToggleAutoTrading}
            className={`w-full py-3 px-4 rounded-xl font-bold text-sm flex items-center justify-center gap-2 transition-all shadow-lg cursor-pointer ${
              isAutoTrading
                ? 'bg-rose-600 hover:bg-rose-500 text-white shadow-rose-900/30 ring-2 ring-rose-500'
                : 'bg-emerald-600 hover:bg-emerald-500 text-white shadow-emerald-900/30'
            } disabled:opacity-50 disabled:cursor-not-allowed`}
          >
            {isAutoTrading ? (
              <>
                <Square className="w-4 h-4 fill-white" />
                <span>STOP AUTO TRADER</span>
              </>
            ) : (
              <>
                <Play className="w-4 h-4 fill-white" />
                <span>START AUTO TRADER</span>
              </>
            )}
          </button>

          {/* Manual BUY RISE */}
          <button
            id="manual-buy-rise-btn"
            disabled={isTradePending || isAutoTrading}
            onClick={() => onManualTrade('CALL')}
            className="w-full py-3 px-4 rounded-xl font-bold text-sm flex items-center justify-center gap-2 bg-[#00a79e] hover:bg-[#00bdae] text-white shadow-md shadow-[#00a79e]/20 transition-all hover:scale-[1.01] active:scale-[0.99] disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
          >
            <TrendingUp className="w-4 h-4 stroke-[2.5]" />
            <span>BUY RISE (CALL) - ${currentCalculatedStake.toFixed(2)}</span>
          </button>

          {/* Manual BUY FALL */}
          <button
            id="manual-buy-fall-btn"
            disabled={isTradePending || isAutoTrading}
            onClick={() => onManualTrade('PUT')}
            className="w-full py-3 px-4 rounded-xl font-bold text-sm flex items-center justify-center gap-2 bg-[#ff444f] hover:bg-[#ff555f] text-white shadow-md shadow-[#ff444f]/20 transition-all hover:scale-[1.01] active:scale-[0.99] disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
          >
            <TrendingDown className="w-4 h-4 stroke-[2.5]" />
            <span>BUY FALL (PUT) - ${currentCalculatedStake.toFixed(2)}</span>
          </button>
        </div>
      </div>
    </div>
  );
};
