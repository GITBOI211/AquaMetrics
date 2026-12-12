/**
 * AquaMetrics Isolated Demo Mode Simulator
 * Synchronizes Green/Red LEDs, non-blocking buzzer alarm, valve state,
 * and 4-state transitions directly with live simulated flow data.
 */
(function (global) {
  'use strict';

  class DemoSimulator {
    constructor() {
      this.enabled = false;
      this.scenario = 'auto'; // auto | normal_idle | short_low | suspicious | confirmed_leak | normal_flow | critical_burst | disconnect
      this.tickCount = 0;
      this.uptime = 180;
      this.totalLitres = 42.80;
      this.valveOpen = true;
      this.currentState = 'NORMAL';
      this.suspiciousDuration = 0;
      this.abnormalEpisodes = 0;
      this.abnormalVolumeLiters = 0;
      this.buzzerStartAt = 0;
      this.buzzerDurationMs = 5000;
      this.buzzerActive = false;
      this.autoCloseReason = '';
      this.autoCloseTimestamp = null;
      this.config = Object.assign({}, global.AquaApi.DEFAULT_THRESHOLDS);
    }

    setConfig(cfg) {
      this.config = global.AquaApi.sanitizeThresholds(cfg);
    }

    enable(cfg) {
      this.enabled = true;
      if (cfg) this.setConfig(cfg);
      this.resetToNormal();
      this.scenario = 'auto';
      this.tickCount = 0;
    }

    disable() {
      this.enabled = false;
    }

    resetToNormal() {
      this.currentState = 'NORMAL';
      this.valveOpen = true;
      this.suspiciousDuration = 0;
      this.abnormalEpisodes = 0;
      this.abnormalVolumeLiters = 0;
      this.buzzerActive = false;
      this.buzzerStartAt = 0;
      this.buzzerDurationMs = 0;
      this.autoCloseReason = '';
      this.autoCloseTimestamp = null;
    }

    triggerBuzzer(durationMs) {
      this.buzzerActive = true;
      this.buzzerStartAt = Date.now();
      this.buzzerDurationMs = durationMs || (this.config.buzzerDurationSec * 1000);
    }

    setScenario(scenario) {
      this.scenario = scenario || 'auto';
      if (this.scenario === 'critical_burst') {
        this.currentState = 'CRITICAL_EXCESSIVE_FLOW';
        this.valveOpen = false;
        this.autoCloseReason = `Excessive flow >= ${this.config.criticalFlowThreshold.toFixed(1)} L/min confirmed for ${this.config.criticalFlowConfirmationSec}s`;
        this.autoCloseTimestamp = Date.now();
        this.triggerBuzzer(this.config.buzzerDurationSec * 1000);
      } else if (this.scenario === 'confirmed_leak') {
        this.currentState = 'LEAKAGE_CONFIRMED';
        this.valveOpen = false;
        this.suspiciousDuration = this.config.leakConfirmationSec;
        this.abnormalEpisodes = this.config.suspiciousPatternCycles;
        this.autoCloseReason = `Continuous low flow persisted >= ${this.config.leakConfirmationSec}s`;
        this.autoCloseTimestamp = Date.now();
        this.triggerBuzzer(this.config.buzzerDurationSec * 1000);
      } else if (this.scenario === 'suspicious') {
        this.resetToNormal();
        this.currentState = 'SUSPICIOUS_LOW_FLOW';
        this.suspiciousDuration = this.config.lowFlowConfirmationSec;
        this.abnormalEpisodes = 1;
        this.triggerBuzzer(250);
      } else if (this.scenario === 'short_low') {
        this.resetToNormal();
        this.suspiciousDuration = 1;
      } else if (this.scenario === 'normal_idle' || this.scenario === 'normal_flow' || this.scenario === 'auto') {
        this.resetToNormal();
        if (this.scenario === 'auto') this.tickCount = 0;
      }
    }

    pollStatus() {
      this.tickCount += 1;
      this.uptime += 1;

      if (this.scenario === 'disconnect') {
        return Promise.reject(new Error('Simulated ESP32 Wi-Fi connection loss'));
      }

      let buzzerRemainingMs = 0;
      if (this.buzzerActive) {
        const elapsed = Date.now() - this.buzzerStartAt;
        if (elapsed >= this.buzzerDurationMs) {
          this.buzzerActive = false;
        } else {
          buzzerRemainingMs = this.buzzerDurationMs - elapsed;
        }
      }

      let flowRate = 0;
      let patternReason = 'Normal operating limits';

      if (this.scenario !== 'auto' && (this.currentState === 'LEAKAGE_CONFIRMED' || this.currentState === 'CRITICAL_EXCESSIVE_FLOW' || !this.valveOpen)) {
        flowRate = 0;
        patternReason = this.autoCloseReason || 'Valve closed';
      } else if (this.scenario === 'normal_idle') {
        flowRate = 0;
        this.suspiciousDuration = 0;
        patternReason = 'No water flow (idle)';
      } else if (this.scenario === 'short_low') {
        this.suspiciousDuration = 1;
        flowRate = (this.config.minLeakFlowThreshold + this.config.normalFlowThreshold) / 2;
        patternReason = `Short flow in leak band (${this.suspiciousDuration}s < ${this.config.lowFlowConfirmationSec}s confirmation)`;
      } else if (this.scenario === 'suspicious') {
        this.suspiciousDuration = Math.max(this.config.lowFlowConfirmationSec, Math.min(this.config.leakConfirmationSec - 1, this.suspiciousDuration));
        flowRate = (this.config.minLeakFlowThreshold + this.config.normalFlowThreshold) / 2;
        this.currentState = 'SUSPICIOUS_LOW_FLOW';
        patternReason = `Constant flow ${this.suspiciousDuration}s / ${this.config.leakConfirmationSec}s — Red LED pulsing, Valve OPEN`;
      } else if (this.scenario === 'normal_flow') {
        this.suspiciousDuration = 0;
        flowRate = Math.max(this.config.normalFlowThreshold + 4.5, 14.5) + Math.sin(this.tickCount * 0.35) * 1.4;
        patternReason = 'Flow within normal limits';
      } else {
        // Auto Cycle (26s):
        // 0..2: Idle -> 3..6: Non-constant fluctuating flow in 5-10 L/min (rejected, stays NORMAL!) ->
        // 7..10: Normal flow (> 10 L/min) -> 11..17: Constant 7.4 L/min (2s SUSPICIOUS, 7s LEAKAGE_CONFIRMED) ->
        // 18..24: Latched fault countdown -> 25: Auto-reset
        const midBand = (this.config.minLeakFlowThreshold + this.config.normalFlowThreshold) / 2;
        const normalDemoFlow = Math.max(this.config.normalFlowThreshold + 4.5, 14.5);
        const phase = this.tickCount % 26;
        if (phase < 3) {
          if (this.currentState !== 'NORMAL') this.resetToNormal();
          flowRate = 0;
          patternReason = 'No water flow (idle)';
        } else if (phase < 7) {
          // Non-constant fluctuating readings inside 5-10 L/min -> never triggers leak!
          const jitter = [5.4, 9.1, 5.8, 9.4][phase - 3];
          flowRate = jitter;
          this.suspiciousDuration = 0;
          this.currentState = 'NORMAL';
          patternReason = 'Flow not constant in 5.0-10.0 L/min band (leak rejected)';
        } else if (phase < 11) {
          flowRate = normalDemoFlow + Math.sin(this.tickCount * 0.4) * 1.1;
          this.suspiciousDuration = 0;
          this.currentState = 'NORMAL';
          patternReason = 'Flow within normal limits (> 10.0 L/min)';
        } else if (phase < 18) {
          const secInBand = phase - 10; // 1s .. 7s
          flowRate = midBand + ((phase % 2 === 0) ? 0.12 : -0.10); // Constant steady graph!
          this.suspiciousDuration = secInBand;
          if (secInBand >= this.config.leakConfirmationSec && this.currentState !== 'LEAKAGE_CONFIRMED') {
            this.currentState = 'LEAKAGE_CONFIRMED';
            this.valveOpen = false;
            this.autoCloseReason = `Constant flow in ${this.config.minLeakFlowThreshold.toFixed(1)}-${this.config.normalFlowThreshold.toFixed(1)} L/min persisted >= ${this.config.leakConfirmationSec}s`;
            this.autoCloseTimestamp = Date.now();
            this.triggerBuzzer(this.config.buzzerDurationSec * 1000);
            buzzerRemainingMs = this.config.buzzerDurationSec * 1000;
          } else if (secInBand >= this.config.lowFlowConfirmationSec && this.currentState === 'NORMAL') {
            this.currentState = 'SUSPICIOUS_LOW_FLOW';
            this.triggerBuzzer(250);
          }
          patternReason = this.currentState === 'LEAKAGE_CONFIRMED'
            ? this.autoCloseReason
            : (this.currentState === 'SUSPICIOUS_LOW_FLOW'
                ? `Steady flow ${secInBand}s / ${this.config.leakConfirmationSec}s (Red LED warning)`
                : `Constant leak-band flow ${secInBand}s (< ${this.config.lowFlowConfirmationSec}s)`);
        } else {
          flowRate = 0;
          this.currentState = 'LEAKAGE_CONFIRMED';
          this.valveOpen = false;
          patternReason = this.autoCloseReason || `Constant leak flow >= ${this.config.leakConfirmationSec}s`;
        }
      }

      flowRate = Math.max(0, Number(flowRate.toFixed(2)));
      this.totalLitres = Number((this.totalLitres + flowRate / 60).toFixed(3));

      const isFaultOrSuspicious = (
        this.currentState === 'SUSPICIOUS_LOW_FLOW' ||
        this.currentState === 'LEAKAGE_CONFIRMED' ||
        this.currentState === 'CRITICAL_EXCESSIVE_FLOW'
      );
      const isClosedFault = (
        this.currentState === 'LEAKAGE_CONFIRMED' ||
        this.currentState === 'CRITICAL_EXCESSIVE_FLOW'
      );
      const redLedOn = isFaultOrSuspicious;
      const greenLedOn = !isFaultOrSuspicious;

      return Promise.resolve({
        flowRate,
        totalLitres: Number(this.totalLitres.toFixed(2)),
        flowVolumeThreshold: this.config.flowVolumeThreshold,
        status: this.currentState,
        state: this.currentState,
        classificationCode: this.currentState,
        suspiciousFlow: this.currentState === 'SUSPICIOUS_LOW_FLOW',
        leakage: this.currentState === 'LEAKAGE_CONFIRMED',
        criticalAlert: this.currentState === 'CRITICAL_EXCESSIVE_FLOW',
        suspiciousDuration: this.suspiciousDuration,
        abnormalEpisodes: this.abnormalEpisodes,
        abnormalVolumeLiters: Number(this.abnormalVolumeLiters.toFixed(3)),
        patternReason,
        greenLedOn,
        redLedOn,
        ledOn: redLedOn,
        buzzerOn: this.buzzerActive,
        buzzerRemainingMs,
        valveOpen: this.valveOpen,
        wifiConnected: true,
        uptime: this.uptime,
        criticalThreshold: this.config.criticalFlowThreshold,
        autoClosed: isClosedFault,
        autoCloseReason: isClosedFault ? this.autoCloseReason : '',
        autoCloseTimestamp: isClosedFault ? this.autoCloseTimestamp : null,
        ssid: 'AquaMetrics (Simulated)',
        ip: '192.168.4.1',
        latencyMs: 12,
        config: this.config
      });
    }

    sendValveCommand(command) {
      if (this.scenario === 'disconnect') {
        return Promise.reject(new Error('Simulated ESP32 unreachable — valve command not acknowledged'));
      }

      const cmd = String(command || '').toUpperCase();
      if (cmd === 'OPEN') {
        this.resetToNormal();
        if (this.scenario === 'critical_burst' || this.scenario === 'confirmed_leak') {
          this.scenario = 'normal_idle';
        }
      } else if (cmd === 'CLOSE') {
        this.valveOpen = false;
      }

      return Promise.resolve({
        acknowledged: true,
        command: cmd,
        valveOpen: this.valveOpen,
        message: `Demo ESP32 confirmed valve ${this.valveOpen ? 'OPEN' : 'CLOSED'}`,
        autoClosed: false,
        autoCloseReason: ''
      });
    }
  }

  global.AquaDemo = new DemoSimulator();
})(window);
