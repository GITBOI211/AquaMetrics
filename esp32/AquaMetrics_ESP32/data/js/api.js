/**
 * AquaMetrics ESP32 Local HTTP API Client
 * Aligns directly with the 4-state ESP32 enum machine:
 * NORMAL | SUSPICIOUS_LOW_FLOW | LEAKAGE_CONFIRMED | CRITICAL_EXCESSIVE_FLOW
 */
(function (global) {
  'use strict';

  const DEFAULT_ESP_BASE_URL = 'http://192.168.4.1';
  const REQUEST_TIMEOUT_MS = 2200;

  const DEFAULT_THRESHOLDS = {
    flowVolumeThreshold: 0.2,          // Litres (200 mL)
    lowFlowConfirmationSec: 2,         // Seconds
    buzzerDurationSec: 5,              // Seconds
    criticalFlowThreshold: 25.0,       // L/min
    criticalFlowConfirmationSec: 2,    // Seconds
    sensorSampleIntervalMs: 1000,      // ms
    leakConfirmationSec: 7,            // Seconds (7s constant flow in 5-10 L/min)
    minLeakFlowThreshold: 5.0,         // L/min (lower bound of leak range)
    normalFlowThreshold: 10.0,         // L/min (upper bound of leak range)
    suspiciousPatternCycles: 3,        // Cycles
    patternWindowSec: 180,             // Seconds
    calibrationFactor: 22.5            // Hz per L/min (air-calibrated)
  };

  function resolveDefaultBaseUrl() {
    const loc = global.location;
    if (!loc) return DEFAULT_ESP_BASE_URL;
    if (loc.protocol === 'http:' || loc.protocol === 'https:') {
      if (loc.hostname === '192.168.4.1' || loc.hostname === 'localhost' || loc.hostname === '127.0.0.1') {
        return loc.origin;
      }
    }
    return DEFAULT_ESP_BASE_URL;
  }

  function normalizeBaseUrl(url) {
    if (!url || typeof url !== 'string') return resolveDefaultBaseUrl();
    return url.trim().replace(/\/+$/, '');
  }

  function sanitizeThresholds(input) {
    const t = Object.assign({}, DEFAULT_THRESHOLDS, input || {});
    const lowConfSec = Math.max(1, Math.min(300, Math.round(Number(t.lowFlowConfirmationSec) || 2)));
    const minLeak = Math.max(0.1, Math.min(20, Number(t.minLeakFlowThreshold) || 5.0));
    const maxLeak = Math.max(minLeak + 0.5, Math.min(24, Number(t.normalFlowThreshold) || 10.0));
    return {
      flowVolumeThreshold: Math.max(0.05, Math.min(500, Number(t.flowVolumeThreshold) || 0.2)),
      lowFlowConfirmationSec: lowConfSec,
      buzzerDurationSec: Math.max(1, Math.min(30, Math.round(Number(t.buzzerDurationSec) || 5))),
      criticalFlowThreshold: Math.max(5, Math.min(100, Number(t.criticalFlowThreshold) || 25.0)),
      criticalFlowConfirmationSec: Math.max(1, Math.min(60, Math.round(Number(t.criticalFlowConfirmationSec) || 2))),
      sensorSampleIntervalMs: Math.max(250, Math.min(5000, Math.round(Number(t.sensorSampleIntervalMs) || 1000))),
      leakConfirmationSec: Math.max(lowConfSec + 1, Math.min(3600, Math.round(Number(t.leakConfirmationSec) || 7))),
      minLeakFlowThreshold: minLeak,
      normalFlowThreshold: maxLeak,
      suspiciousPatternCycles: Math.max(2, Math.min(20, Math.round(Number(t.suspiciousPatternCycles) || 3))),
      patternWindowSec: Math.max(20, Math.min(1800, Math.round(Number(t.patternWindowSec) || 180))),
      calibrationFactor: Math.max(1, Math.min(60, Number(t.calibrationFactor) || 22.5))
    };
  }

  async function fetchWithTimeout(url, options, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs || REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(url, Object.assign({}, options, {
        signal: controller.signal,
        cache: 'no-store'
      }));
      return response;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 4-State Classification Helper matching ESP32 SystemState enum:
   * - NORMAL
   * - SUSPICIOUS_LOW_FLOW (Green ON, Red OFF, Buzzer OFF, Valve OPEN)
   * - LEAKAGE_CONFIRMED (Green OFF, Red ON, Buzzer 5s, Valve CLOSED)
   * - CRITICAL_EXCESSIVE_FLOW (Green OFF, Red ON, Buzzer 5s, Valve CLOSED)
   */
  function classifyFlow(flowRate, context) {
    const ctx = context || {};
    const cfg = sanitizeThresholds(ctx.config);
    const flow = Math.max(0, Number(flowRate) || 0);
    const suspSec = Math.max(0, Number(ctx.suspiciousDuration) || 0);
    const episodes = Math.max(0, Number(ctx.abnormalEpisodes) || 0);
    const abnVol = Math.max(0, Number(ctx.abnormalVolumeLiters) || 0);
    const explicitState = typeof ctx.state === 'string' ? ctx.state.toUpperCase() : '';

    if (explicitState === 'CRITICAL_EXCESSIVE_FLOW' || ctx.criticalAlert) {
      return {
        code: 'CRITICAL_EXCESSIVE_FLOW',
        statusText: 'CRITICAL_EXCESSIVE_FLOW',
        suspiciousFlow: false,
        leakage: false,
        criticalAlert: true,
        greenLedOn: false,
        redLedOn: true
      };
    }

    if (explicitState === 'LEAKAGE_CONFIRMED' || ctx.leakage) {
      return {
        code: 'LEAKAGE_CONFIRMED',
        statusText: 'LEAKAGE_CONFIRMED',
        suspiciousFlow: true,
        leakage: true,
        criticalAlert: false,
        greenLedOn: false,
        redLedOn: true
      };
    }

    if (explicitState === 'SUSPICIOUS_LOW_FLOW' || ctx.suspiciousFlow) {
      return {
        code: 'SUSPICIOUS_LOW_FLOW',
        statusText: 'SUSPICIOUS_LOW_FLOW',
        suspiciousFlow: true,
        leakage: false,
        criticalAlert: false,
        greenLedOn: false,
        redLedOn: true
      };
    }

    const isConstant = ctx.flowConstant !== false;
    if (isConstant && flow >= cfg.minLeakFlowThreshold && flow <= cfg.normalFlowThreshold) {
      const confirmedByVol = suspSec >= cfg.leakConfirmationSec && abnVol >= cfg.flowVolumeThreshold;
      const confirmedByTime = suspSec >= cfg.leakConfirmationSec;
      const confirmedByCycles = suspSec >= cfg.lowFlowConfirmationSec && episodes >= cfg.suspiciousPatternCycles;

      if (confirmedByTime || confirmedByVol || confirmedByCycles) {
        return {
          code: 'LEAKAGE_CONFIRMED',
          statusText: 'LEAKAGE_CONFIRMED',
          suspiciousFlow: true,
          leakage: true,
          criticalAlert: false,
          greenLedOn: false,
          redLedOn: true
        };
      }

      if (suspSec >= cfg.lowFlowConfirmationSec) {
        return {
          code: 'SUSPICIOUS_LOW_FLOW',
          statusText: 'SUSPICIOUS_LOW_FLOW',
          suspiciousFlow: true,
          leakage: false,
          criticalAlert: false,
          greenLedOn: false,
          redLedOn: true
        };
      }
    }

    return {
      code: 'NORMAL',
      statusText: 'NORMAL',
      suspiciousFlow: false,
      leakage: false,
      criticalAlert: false,
      greenLedOn: true,
      redLedOn: false
    };
  }

  function normalizeStatusPayload(raw, fallbackConfig) {
    if (!raw || typeof raw !== 'object') {
      throw new Error('Invalid JSON payload from ESP32');
    }

    const cfg = sanitizeThresholds(raw.config || fallbackConfig);
    const flowRate = Math.max(0, Number(raw.flowRate ?? 0));
    const suspiciousDuration = Math.max(0, Math.floor(Number(raw.suspiciousDuration ?? raw.suspicious_duration ?? 0)));
    const abnormalEpisodes = Math.max(0, Math.floor(Number(raw.abnormalEpisodes ?? 0)));
    const abnormalVolumeLiters = Math.max(0, Number(raw.abnormalVolumeLiters ?? 0));

    const classified = classifyFlow(flowRate, {
      config: cfg,
      state: raw.state || raw.status,
      suspiciousFlow: raw.suspiciousFlow,
      leakage: raw.leakage,
      criticalAlert: raw.criticalAlert,
      suspiciousDuration,
      abnormalEpisodes,
      abnormalVolumeLiters
    });

    const redLedOn = raw.redLedOn !== undefined ? Boolean(raw.redLedOn) : classified.redLedOn;
    const greenLedOn = raw.greenLedOn !== undefined ? Boolean(raw.greenLedOn) : classified.greenLedOn;
    const buzzerOn = raw.buzzerOn !== undefined ? Boolean(raw.buzzerOn) : false;
    const buzzerRemainingMs = Math.max(0, Math.floor(Number(raw.buzzerRemainingMs ?? raw.buzzer_remaining_ms ?? 0)));

    return {
      flowRate: Number(flowRate.toFixed(2)),
      totalLitres: Number((Number(raw.totalLitres ?? 0)).toFixed(2)),
      flowVolumeThreshold: Number(raw.flowVolumeThreshold ?? cfg.flowVolumeThreshold),
      status: classified.statusText,
      classificationCode: classified.code,
      suspiciousFlow: classified.suspiciousFlow,
      leakage: classified.leakage,
      criticalAlert: classified.criticalAlert,
      suspiciousDuration,
      abnormalEpisodes,
      abnormalVolumeLiters: Number(abnormalVolumeLiters.toFixed(3)),
      patternReason: raw.patternReason || '',
      greenLedOn,
      redLedOn,
      ledOn: redLedOn,
      buzzerOn,
      buzzerRemainingMs,
      valveOpen: Boolean(raw.valveOpen),
      wifiConnected: raw.wifiConnected !== undefined ? Boolean(raw.wifiConnected) : true,
      uptime: Math.max(0, Math.floor(Number(raw.uptime ?? 0))),
      criticalThreshold: raw.criticalThreshold !== undefined ? Number(raw.criticalThreshold) : cfg.criticalFlowThreshold,
      autoClosed: raw.autoClosed !== undefined ? Boolean(raw.autoClosed) : (classified.code === 'LEAKAGE_CONFIRMED' || classified.code === 'CRITICAL_EXCESSIVE_FLOW'),
      autoCloseReason: raw.autoCloseReason || '',
      autoCloseTimestamp: raw.autoCloseTimestamp || null,
      ssid: raw.ssid || 'AquaMetrics',
      ip: raw.ip || '192.168.4.1',
      config: cfg
    };
  }

  class Esp32ApiClient {
    constructor(baseUrl) {
      this.baseUrl = normalizeBaseUrl(baseUrl);
    }

    setBaseUrl(url) {
      this.baseUrl = normalizeBaseUrl(url);
    }

    getBaseUrl() {
      return this.baseUrl;
    }

    async getStatus(fallbackConfig) {
      const start = performance.now();
      const res = await fetchWithTimeout(`${this.baseUrl}/api/status`, {
        method: 'GET',
        headers: { 'Accept': 'application/json' }
      });

      if (!res.ok) {
        throw new Error(`ESP32 HTTP ${res.status} on /api/status`);
      }

      const data = await res.json();
      const latencyMs = Math.round(performance.now() - start);
      const normalized = normalizeStatusPayload(data, fallbackConfig);
      normalized.latencyMs = latencyMs;
      return normalized;
    }

    async sendValveCommand(command) {
      const normalizedCmd = String(command || '').toUpperCase();
      if (normalizedCmd !== 'OPEN' && normalizedCmd !== 'CLOSE') {
        throw new Error('Invalid valve command. Must be OPEN or CLOSE.');
      }

      const res = await fetchWithTimeout(`${this.baseUrl}/api/valve`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json'
        },
        body: JSON.stringify({ command: normalizedCmd })
      }, 3500);

      if (!res.ok) {
        let errText = `HTTP ${res.status}`;
        try {
          const errJson = await res.json();
          if (errJson && errJson.message) errText = errJson.message;
        } catch (_e) { /* ignore */ }
        throw new Error(`ESP32 rejected valve command: ${errText}`);
      }

      const data = await res.json();
      if (data && data.success === false) {
        throw new Error(data.message || 'ESP32 did not authorize valve command');
      }

      return {
        acknowledged: true,
        command: data.command || normalizedCmd,
        valveOpen: data.valveOpen !== undefined ? Boolean(data.valveOpen) : (normalizedCmd === 'OPEN'),
        message: data.message || `Valve ${normalizedCmd} acknowledged by ESP32`,
        autoClosed: Boolean(data.autoClosed),
        autoCloseReason: data.autoCloseReason || ''
      };
    }

    async getHistory() {
      const res = await fetchWithTimeout(`${this.baseUrl}/api/history`, {
        method: 'GET',
        headers: { 'Accept': 'application/json' }
      }, 3000);

      if (!res.ok) {
        throw new Error(`ESP32 HTTP ${res.status} on /api/history`);
      }

      const data = await res.json();
      if (Array.isArray(data)) return data;
      if (data && Array.isArray(data.readings)) return data.readings;
      return [];
    }

    async getConfig() {
      const res = await fetchWithTimeout(`${this.baseUrl}/api/config`, {
        method: 'GET',
        headers: { 'Accept': 'application/json' }
      }, 2500);
      if (!res.ok) {
        throw new Error(`ESP32 HTTP ${res.status} on /api/config`);
      }
      const data = await res.json();
      return sanitizeThresholds(data);
    }

    async saveConfig(config) {
      const payload = sanitizeThresholds(config);
      const res = await fetchWithTimeout(`${this.baseUrl}/api/config`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json'
        },
        body: JSON.stringify(payload)
      }, 3000);
      if (!res.ok) {
        throw new Error(`ESP32 HTTP ${res.status} on /api/config`);
      }
      const data = await res.json();
      return sanitizeThresholds(data.config || payload);
    }

    async testLeds() {
      const res = await fetchWithTimeout(`${this.baseUrl}/api/test-leds`, {
        method: 'POST',
        headers: { 'Accept': 'application/json' }
      }, 2500);
      if (!res.ok) {
        throw new Error(`ESP32 HTTP ${res.status} on /api/test-leds`);
      }
      return res.json();
    }
  }

  global.AquaApi = {
    Esp32ApiClient,
    classifyFlow,
    normalizeStatusPayload,
    sanitizeThresholds,
    resolveDefaultBaseUrl,
    DEFAULT_ESP_BASE_URL,
    DEFAULT_THRESHOLDS
  };
})(window);
