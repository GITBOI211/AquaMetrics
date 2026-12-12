/**
 * AquaMetrics Main Application Controller
 * Coordinates live ESP32 HTTP polling, UI updates, leakage classification alerts,
 * manual valve commands, local IndexedDB/localStorage history, and isolated Demo Mode.
 */
(function (global) {
  'use strict';

  const DEFAULT_SETTINGS = {
    espBaseUrl: global.AquaApi.resolveDefaultBaseUrl(),
    pollIntervalMs: 1000,
    demoMode: false,
    thresholds: Object.assign({}, global.AquaApi.DEFAULT_THRESHOLDS)
  };

  const state = {
    settings: null,
    api: null,
    isConnected: false,
    hasEverConnected: false,
    pollTimer: null,
    lastStatus: null,
    previousFlowCode: null,
    previousValveOpen: null,
    previousCriticalAlert: false,
    previousTotalLitres: null,
    sessionBaselineLitres: null,
    lastReadingSavedAt: 0,
    liveLastWarningTimestamp: null,
    lastWarningTimestamp: null,
    liveLastValveCmdTimestamp: null,
    lastValveCmdTimestamp: null,
    valveBusy: false,
    historyView: 'hourly', // hourly | daily | readings
    eventFilter: 'all',    // all | warning | valve | connection
    liveReadings: [],
    liveEvents: [],
    demoReadings: [],
    demoEvents: []
  };

  let liveFlowChart = null;
  let historyChart = null;

  // DOM Cache
  const el = {};

  function cacheElements() {
    const ids = [
      'systemStatusPill', 'systemStatusText', 'espConnectionText', 'localNetworkText',
      'currentDateTime', 'demoModeToggleBtn', 'demoModeBtnLabel', 'openSettingsBtn',
      'connectionBanner', 'connectionBannerTitle', 'connectionBannerMsg', 'bannerEndpointText',
      'retryConnectionBtn', 'bannerEnableDemoBtn',
      'demoBanner', 'disableDemoBtn',
      'liveTelemetryTag', 'espUptimeText', 'lastUpdatedText',
      'cardFlow', 'liveFlowValue', 'flowStreamBar', 'flowVelocityLabel', 'flowConditionBadge',
      'cardConsumption', 'totalLitresValue', 'consumptionTrendText', 'previousComparisonText', 'sessionDeltaText',
      'cardLeakage', 'leakCardIcon', 'leakHeadlineText', 'leakWarningSubtext', 'cardSuspiciousDuration', 'cardVolumeThreshold', 'severityFill', 'severityLabel', 'lastWarningTimeText',
      'cardValve', 'valveCardIcon', 'valveStateBadge', 'valveControlStateText', 'quickValveToggleBtn', 'relayStatusText',
      'liveFlowCanvas', 'chartCurrentReading', 'chartThresholdLegend', 'toggleGraphBtn', 'clearGraphBtn',
      'greenLedIndicatorPill', 'redLedIndicatorPill', 'buzzerIndicatorPill', 'testLedsBtn', 'leakAlertBanner', 'leakCalloutTitle',
      'leakDetectionTimestamp', 'leakCalloutDesc', 'suspiciousDurationText', 'volumeThresholdText', 'buzzerTimerText',
      'ruleNormal', 'ruleSuspicious', 'ruleConfirmed', 'ruleCritical',
      'ruleNormalLabel', 'ruleSuspiciousLabel', 'ruleConfirmedLabel', 'ruleCriticalLabel',
      'valvePanelStatePill', 'schematicValveBody', 'schematicValveLabel', 'valveReportedStateText',
      'lastValveCmdTime', 'openValveBtn', 'closeValveBtn', 'valveCommandFeedback',
      'criticalBurstPanel', 'criticalStatusBadge', 'criticalAlertStateText', 'criticalThresholdText',
      'autoClosureEventText', 'autoClosureTimeText', 'autoClosureReasonBox', 'autoClosureReasonText',
      'histTotalLitres', 'histHourlyLitres', 'histDailyLitres', 'histRecordCount',
      'historyChartCanvas', 'historyTableBody', 'syncHistoryBtn', 'exportCsvBtn',
      'eventLogList', 'clearEventsBtn',
      'confirmCloseModal', 'cancelCloseModalX', 'cancelCloseValveBtn', 'confirmCloseValveBtn',
      'settingsModal', 'closeSettingsModalX', 'settingsForm', 'espBaseUrlInput',
      'pollIntervalInput', 'settingsDemoModeCheckbox',
      'cfgVolumeThresholdInput', 'cfgMinLeakFlowInput', 'cfgNormalFlowInput', 'cfgLowFlowConfSecInput',
      'cfgLeakConfSecInput', 'cfgBuzzerSecInput', 'cfgCriticalFlowInput',
      'cfgCriticalConfSecInput', 'cfgPatternCyclesInput', 'cfgPatternWindowSecInput', 'cfgCalibrationInput',
      'clearHistoryStorageBtn', 'clearEventsStorageBtn', 'resetSettingsBtn'
    ];
    ids.forEach((id) => {
      el[id] = document.getElementById(id);
    });
  }

  function formatTimestamp(ts) {
    if (!ts) return '--';
    const d = new Date(ts);
    return d.toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }

  function formatDateTimeFull(ts) {
    if (!ts) return '--';
    const d = new Date(ts);
    return `${d.toLocaleDateString()} ${formatTimestamp(ts)}`;
  }

  function formatUptime(seconds) {
    const s = Math.max(0, Math.floor(Number(seconds) || 0));
    const hrs = Math.floor(s / 3600);
    const mins = Math.floor((s % 3600) / 60);
    const secs = s % 60;
    if (hrs > 0) return `${hrs}h ${mins}m ${secs}s`;
    if (mins > 0) return `${mins}m ${secs}s`;
    return `${secs}s`;
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function updateClock() {
    if (el.currentDateTime) {
      const now = new Date();
      el.currentDateTime.textContent = now.toLocaleString([], {
        year: 'numeric',
        month: 'short',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false
      });
    }
  }

  async function recordEvent(category, severity, title, description) {
    const evt = {
      timestamp: Date.now(),
      category,
      severity,
      title,
      description
    };

    if (state.settings.demoMode) {
      state.demoEvents.unshift(evt);
      if (state.demoEvents.length > 200) state.demoEvents.pop();
    } else {
      await global.AquaHistory.addEvent(evt);
      state.liveEvents.unshift(evt);
      if (state.liveEvents.length > 500) state.liveEvents.pop();
    }
    renderEventLog();
  }

  function renderEventLog() {
    const sourceEvents = state.settings.demoMode ? state.demoEvents : state.liveEvents;
    const filter = state.eventFilter;
    const filtered = sourceEvents.filter((evt) => {
      if (filter === 'all') return true;
      if (filter === 'warning') return evt.category === 'warning' || evt.category === 'critical';
      return evt.category === filter;
    });

    if (filtered.length === 0) {
      el.eventLogList.innerHTML = '<li class="event-empty">No matching system events recorded yet.</li>';
      return;
    }

    const html = filtered.slice(0, 120).map((evt) => {
      const sevClass = `sev-${evt.severity || 'info'}`;
      return `
        <li class="event-item ${sevClass}">
          <div class="event-main">
            <span class="event-title">${escapeHtml(evt.title)}</span>
            <span class="event-desc">${escapeHtml(evt.description)}</span>
          </div>
          <span class="event-time">${formatDateTimeFull(evt.timestamp)}</span>
        </li>
      `;
    }).join('');

    el.eventLogList.innerHTML = html;
  }

  function renderHistorySection() {
    const readings = state.settings.demoMode ? state.demoReadings : state.liveReadings;
    const summary = global.AquaHistory.aggregateConsumption(readings);

    const displayedTotal = state.lastStatus
      ? state.lastStatus.totalLitres
      : summary.totalLitres;

    el.histTotalLitres.textContent = `${Number(displayedTotal).toFixed(2)} L`;
    el.histHourlyLitres.textContent = `${summary.hourlyLitres.toFixed(2)} L`;
    el.histDailyLitres.textContent = `${summary.dailyLitres.toFixed(2)} L`;
    el.histRecordCount.textContent = String(readings.length);

    if (state.historyView === 'hourly') {
      historyChart.setData(summary.hourlySeries, 'L');
    } else if (state.historyView === 'daily') {
      historyChart.setData(summary.dailySeries, 'L');
    } else {
      const recent = readings.slice(-24).map((r) => ({
        label: formatTimestamp(r.timestamp).slice(0, 5),
        value: Number(r.flowRate) || 0
      }));
      historyChart.setData(recent, 'L/min');
    }

    if (readings.length === 0) {
      el.historyTableBody.innerHTML = '<tr><td colspan="6" class="empty-cell">No historical readings recorded yet.</td></tr>';
      return;
    }

    const rows = readings.slice(-30).reverse().map((r) => {
      const condClass = r.flowRate === 0
        ? 'chip-neutral'
        : (r.flowRate < 1 ? 'chip-amber' : 'chip-green');
      const valveTag = r.valveOpen
        ? '<span class="status-chip chip-green">OPEN</span>'
        : '<span class="status-chip chip-red">CLOSED</span>';
      const sourceTag = state.settings.demoMode ? 'Demo Simulation' : (r.source || 'ESP32');

      return `
        <tr>
          <td class="tabular-nums">${formatDateTimeFull(r.timestamp)}</td>
          <td class="tabular-nums">${Number(r.flowRate).toFixed(2)}</td>
          <td class="tabular-nums">${Number(r.totalLitres).toFixed(2)}</td>
          <td><span class="status-chip ${condClass}">${escapeHtml(r.status)}</span></td>
          <td>${valveTag}</td>
          <td>${escapeHtml(sourceTag)}</td>
        </tr>
      `;
    }).join('');

    el.historyTableBody.innerHTML = rows;
  }

  function updateConnectionUI(connected, errorMsg) {
    const isDemo = state.settings.demoMode;
    el.bannerEndpointText.textContent = `${state.api.getBaseUrl()}/api/status`;

    if (isDemo) {
      el.liveTelemetryTag.textContent = 'DEMO SIMULATION ACTIVE';
      el.liveTelemetryTag.className = 'source-tag source-demo';
    } else {
      el.liveTelemetryTag.textContent = 'LIVE ESP32 TELEMETRY';
      el.liveTelemetryTag.className = 'source-tag source-live';
    }

    if (connected) {
      el.systemStatusPill.className = isDemo ? 'status-pill status-demo' : 'status-pill status-online';
      el.systemStatusText.textContent = isDemo ? 'DEMO ONLINE' : 'ONLINE';
      el.connectionBanner.classList.add('hidden');
      const latency = state.lastStatus && state.lastStatus.latencyMs !== undefined
        ? ` (${state.lastStatus.latencyMs} ms)`
        : '';
      el.espConnectionText.textContent = (isDemo ? 'Simulated' : 'Connected') + latency;
    } else {
      el.systemStatusPill.className = 'status-pill status-offline';
      el.systemStatusText.textContent = isDemo ? 'DEMO OFFLINE' : 'OFFLINE';
      el.espConnectionText.textContent = 'Disconnected';
      el.connectionBanner.classList.remove('hidden');

      if (isDemo) {
        el.connectionBannerTitle.textContent = 'Simulated ESP32 Connection Loss';
        el.connectionBannerMsg.textContent = errorMsg || 'Demo scenario is simulating Wi-Fi link drop. Switch scenario to recover.';
      } else {
        el.connectionBannerTitle.textContent = 'ESP32 Disconnected — Awaiting Local Wi-Fi Telemetry';
        el.connectionBannerMsg.innerHTML = `Unable to reach <code>${escapeHtml(state.api.getBaseUrl() + '/api/status')}</code>. Connect to Wi-Fi SSID <strong>AquaMetrics</strong> and verify ESP32 power. Retrying automatically...`;
      }
    }

    // Disable manual valve controls when offline or busy
    const controlsDisabled = !connected || state.valveBusy;
    el.openValveBtn.disabled = controlsDisabled;
    el.closeValveBtn.disabled = controlsDisabled;
    el.quickValveToggleBtn.disabled = controlsDisabled;
  }

  function applyTelemetryToUI(data) {
    const now = Date.now();
    const cfg = global.AquaApi.sanitizeThresholds(data.config || state.settings.thresholds);
    if (data.config && !state.settings.demoMode) {
      state.settings.thresholds = cfg;
    }

    const classified = global.AquaApi.classifyFlow(data.flowRate, {
      config: cfg,
      state: data.status,
      suspiciousFlow: data.suspiciousFlow,
      leakage: data.leakage,
      criticalAlert: data.criticalAlert,
      suspiciousDuration: data.suspiciousDuration,
      abnormalEpisodes: data.abnormalEpisodes,
      abnormalVolumeLiters: data.abnormalVolumeLiters
    });
    const flowCode = classified.code; // NORMAL | SUSPICIOUS_LOW_FLOW | LEAKAGE_CONFIRMED | CRITICAL_EXCESSIVE_FLOW

    liveFlowChart.setThresholdRange(cfg.minLeakFlowThreshold, cfg.normalFlowThreshold);
    if (el.chartThresholdLegend) {
      el.chartThresholdLegend.textContent = `${cfg.minLeakFlowThreshold.toFixed(1)}–${cfg.normalFlowThreshold.toFixed(1)} L/min Constant Leak Range`;
    }
    el.ruleNormalLabel.textContent = `State 1: Normal / Short / Non-Constant (< ${cfg.lowFlowConfirmationSec}s)`;
    el.ruleSuspiciousLabel.textContent = `State 2: Constant ${cfg.minLeakFlowThreshold.toFixed(1)}-${cfg.normalFlowThreshold.toFixed(1)} L/min >= ${cfg.lowFlowConfirmationSec}s`;
    el.ruleConfirmedLabel.textContent = `State 3: Constant >= ${cfg.leakConfirmationSec}s / ${cfg.suspiciousPatternCycles} Cycles`;
    el.ruleCriticalLabel.textContent = `State 4: Flow >= ${cfg.criticalFlowThreshold.toFixed(1)} L/min (${cfg.criticalFlowConfirmationSec}s)`;

    // 1. Top Nav network/uptime
    el.localNetworkText.textContent = `AP: ${data.ssid} (${data.ip})`;
    el.espUptimeText.textContent = formatUptime(data.uptime);
    el.lastUpdatedText.textContent = formatTimestamp(now);

    // 2. CARD 1: Live Water Flow
    el.liveFlowValue.textContent = data.flowRate.toFixed(2);
    el.chartCurrentReading.textContent = `${data.flowRate.toFixed(2)} L/min`;

    const pct = Math.min(100, Math.round((data.flowRate / Math.max(5, cfg.criticalFlowThreshold * 0.6)) * 100));
    const isLowBand = data.flowRate >= cfg.minLeakFlowThreshold && data.flowRate <= cfg.normalFlowThreshold;
    el.flowStreamBar.style.width = `${data.flowRate > 0 ? Math.max(8, pct) : 0}%`;
    el.flowStreamBar.classList.toggle('flowing', data.flowRate > 0);
    el.flowStreamBar.classList.toggle('low-flow', isLowBand || flowCode === 'SUSPICIOUS_LOW_FLOW');
    el.flowVelocityLabel.textContent = data.flowRate === 0
      ? 'Idle'
      : (isLowBand ? 'Low Band' : 'Active');

    el.flowConditionBadge.textContent = data.status;
    if (flowCode === 'NORMAL') {
      el.flowConditionBadge.className = data.flowRate === 0 ? 'status-chip chip-neutral' : 'status-chip chip-green';
    } else if (flowCode === 'SUSPICIOUS_LOW_FLOW') {
      el.flowConditionBadge.className = 'status-chip chip-amber';
    } else {
      el.flowConditionBadge.className = 'status-chip chip-red';
    }

    // 3. CARD 2: Total Water Consumption
    el.totalLitresValue.textContent = data.totalLitres.toFixed(2);
    if (state.sessionBaselineLitres === null) {
      state.sessionBaselineLitres = data.totalLitres;
    }
    const deltaSincePrev = state.previousTotalLitres !== null
      ? Math.max(0, data.totalLitres - state.previousTotalLitres)
      : 0;
    const sessionDelta = Math.max(0, data.totalLitres - state.sessionBaselineLitres);

    el.consumptionTrendText.textContent = `+${data.flowRate.toFixed(2)} L/min`;
    el.previousComparisonText.textContent = `+${deltaSincePrev.toFixed(3)} L`;
    el.sessionDeltaText.textContent = `+${sessionDelta.toFixed(2)} L`;

    // 4. CARD 3 & 4-STATE LEAKAGE PANEL
    const suspSec = Number(data.suspiciousDuration || 0);
    const buzzerRemMs = Number(data.buzzerRemainingMs || 0);
    el.cardSuspiciousDuration.textContent = `${suspSec}s`;
    el.cardVolumeThreshold.textContent = `${cfg.flowVolumeThreshold.toFixed(2)} L`;
    el.suspiciousDurationText.textContent = `${suspSec}s / ${cfg.lowFlowConfirmationSec}s`;
    el.volumeThresholdText.textContent = `${cfg.flowVolumeThreshold.toFixed(2)} L`;
    el.buzzerTimerText.textContent = data.buzzerOn ? `${buzzerRemMs} ms` : '0 ms';

    el.ruleNormal.className = 'class-row' + (flowCode === 'NORMAL' ? ' active-green' : '');
    el.ruleSuspicious.className = 'class-row' + (flowCode === 'SUSPICIOUS_LOW_FLOW' ? ' active-amber' : '');
    el.ruleConfirmed.className = 'class-row' + (flowCode === 'LEAKAGE_CONFIRMED' ? ' active-red' : '');
    el.ruleCritical.className = 'class-row' + (flowCode === 'CRITICAL_EXCESSIVE_FLOW' ? ' active-red' : '');

    el.greenLedIndicatorPill.textContent = `GREEN LED: ${data.greenLedOn ? 'ON' : 'OFF'}`;
    el.greenLedIndicatorPill.className = `hw-pill ${data.greenLedOn ? 'hw-on-green' : 'hw-off'}`;
    el.redLedIndicatorPill.textContent = `RED LED: ${data.redLedOn ? 'ON' : 'OFF'}`;
    el.redLedIndicatorPill.className = `hw-pill ${data.redLedOn ? 'hw-on-red' : 'hw-off'}`;
    el.buzzerIndicatorPill.textContent = data.buzzerOn
      ? `BUZZER: ON (${(buzzerRemMs / 1000).toFixed(1)}s)`
      : 'BUZZER: OFF';
    el.buzzerIndicatorPill.className = `hw-pill ${data.buzzerOn ? 'hw-on-red' : 'hw-off'}`;

    el.cardLeakage.classList.remove('card-alert-amber', 'card-alert-red');

    if (flowCode === 'NORMAL') {
      if (state.previousFlowCode === 'SUSPICIOUS_LOW_FLOW' || state.previousFlowCode === 'LEAKAGE_CONFIRMED' || state.previousFlowCode === 'CRITICAL_EXCESSIVE_FLOW') {
        recordEvent(
          'warning',
          'success',
          'Normal State Restored',
          `System returned to NORMAL state (${data.flowRate.toFixed(2)} L/min). Green LED ON, Valve OPEN.`
        );
      }

      el.leakHeadlineText.textContent = 'NORMAL';
      el.leakWarningSubtext.textContent = data.flowRate === 0
        ? 'Idle (0.00 L/min) • Green LED ON'
        : (isLowBand ? `Short low flow (${suspSec}s < ${cfg.lowFlowConfirmationSec}s)` : 'Green LED ON • Healthy operation');
      el.severityFill.style.width = '18%';
      el.severityFill.className = 'severity-fill sev-green';
      el.severityLabel.textContent = 'NORMAL';

      el.leakAlertBanner.className = 'leak-callout callout-green';
      el.leakCalloutTitle.textContent = 'NORMAL';
      el.leakCalloutDesc.textContent = data.patternReason || 'Flow within normal operating limits. Green LED ON, Red LED OFF, Buzzer OFF.';
      el.leakDetectionTimestamp.textContent = formatTimestamp(now);
    } else if (flowCode === 'SUSPICIOUS_LOW_FLOW') {
      if (state.previousFlowCode !== 'SUSPICIOUS_LOW_FLOW') {
        state.lastWarningTimestamp = now;
        if (!state.settings.demoMode) state.liveLastWarningTimestamp = now;
        recordEvent(
          'warning',
          'warning',
          'Suspicious Low Flow Warning',
          `Low flow (${data.flowRate.toFixed(2)} L/min) continued >= ${cfg.lowFlowConfirmationSec}s. Monitoring pattern; Green LED ON, Valve stays OPEN.`
        );
      }

      el.cardLeakage.classList.add('card-alert-amber');
      el.leakHeadlineText.textContent = 'SUSPICIOUS_LOW_FLOW';
      el.leakWarningSubtext.textContent = `Continuous ${suspSec}s — Red LED Warning`;
      el.severityFill.style.width = '64%';
      el.severityFill.className = 'severity-fill sev-amber';
      el.severityLabel.textContent = 'SUSPICIOUS';

      el.leakAlertBanner.className = 'leak-callout callout-amber';
      el.leakCalloutTitle.textContent = 'SUSPICIOUS_LOW_FLOW';
      el.leakCalloutDesc.textContent = data.patternReason || `Low flow >= ${cfg.lowFlowConfirmationSec}s. Red LED warning active; valve remains OPEN while verifying.`;
      el.leakDetectionTimestamp.textContent = formatTimestamp(state.lastWarningTimestamp || now);
    } else if (flowCode === 'LEAKAGE_CONFIRMED') {
      if (state.previousFlowCode !== 'LEAKAGE_CONFIRMED') {
        state.lastWarningTimestamp = now;
        if (!state.settings.demoMode) state.liveLastWarningTimestamp = now;
        recordEvent(
          'warning',
          'critical',
          'Leakage Confirmed — Valve Closed',
          data.patternReason || `Confirmed leakage triggered solenoid closure, Red LED latched ON, and ${cfg.buzzerDurationSec}s buzzer.`
        );
      }

      el.cardLeakage.classList.add('card-alert-red');
      el.leakHeadlineText.textContent = 'LEAKAGE_CONFIRMED';
      el.leakWarningSubtext.textContent = 'Red LED ON • Solenoid CLOSED';
      el.severityFill.style.width = '95%';
      el.severityFill.className = 'severity-fill sev-red';
      el.severityLabel.textContent = 'CONFIRMED';

      el.leakAlertBanner.className = 'leak-callout callout-red';
      el.leakCalloutTitle.textContent = 'LEAKAGE_CONFIRMED';
      el.leakCalloutDesc.textContent = data.patternReason || `Confirmed leakage. Valve CLOSED, Red LED latched ON, buzzer runs ${cfg.buzzerDurationSec}s.`;
      el.leakDetectionTimestamp.textContent = formatTimestamp(state.lastWarningTimestamp || now);
    } else {
      el.cardLeakage.classList.add('card-alert-red');
      el.leakHeadlineText.textContent = 'CRITICAL_EXCESSIVE_FLOW';
      el.leakWarningSubtext.textContent = 'Critical burst shutoff active';
      el.severityFill.style.width = '100%';
      el.severityFill.className = 'severity-fill sev-red';
      el.severityLabel.textContent = 'CRITICAL';

      el.leakAlertBanner.className = 'leak-callout callout-red';
      el.leakCalloutTitle.textContent = 'CRITICAL_EXCESSIVE_FLOW';
      el.leakCalloutDesc.textContent = data.autoCloseReason || data.patternReason || 'Excessive flow shutoff triggered.';
      el.leakDetectionTimestamp.textContent = formatTimestamp(state.lastWarningTimestamp || now);
    }

    el.lastWarningTimeText.textContent = state.lastWarningTimestamp
      ? formatDateTimeFull(state.lastWarningTimestamp)
      : 'None recorded';

    // 5. CARD 4 & MANUAL VALVE CONTROL PANEL
    const valveOpen = data.valveOpen;
    el.valveStateBadge.textContent = valveOpen ? 'OPEN' : 'CLOSED';
    el.valveStateBadge.className = `valve-pill ${valveOpen ? 'valve-open' : 'valve-closed'}`;
    el.valveControlStateText.textContent = data.autoClosed
      ? 'Auto-Closed (ESP32 Safety)'
      : (valveOpen ? 'Supply Active' : 'Manually Closed');
    el.quickValveToggleBtn.textContent = valveOpen
      ? 'Close Valve'
      : (data.autoClosed ? 'Reset & Open Valve' : 'Open Valve');
    el.quickValveToggleBtn.className = `btn btn-sm full-width ${valveOpen ? 'btn-danger' : 'btn-success'}`;

    el.valvePanelStatePill.textContent = valveOpen ? 'VALVE OPEN' : 'VALVE CLOSED';
    el.valvePanelStatePill.className = `status-chip ${valveOpen ? 'chip-green' : 'chip-red'}`;
    el.schematicValveBody.className = `valve-actuator ${valveOpen ? 'state-open' : 'state-closed'}`;
    el.schematicValveLabel.textContent = valveOpen ? 'OPEN' : 'CLOSED';
    el.valveReportedStateText.textContent = valveOpen
      ? 'ESP32 Relay Energized (Water Flowing)'
      : 'ESP32 Relay De-energized (Supply Halted)';

    if (state.previousValveOpen !== null && state.previousValveOpen !== valveOpen) {
      recordEvent(
        'valve',
        valveOpen ? 'success' : 'warning',
        `Solenoid Valve ${valveOpen ? 'Opened' : 'Closed'}`,
        data.autoClosed
          ? `ESP32 executed automatic safety closure: ${data.autoCloseReason || 'Critical burst threshold exceeded'}`
          : `ESP32 confirmed solenoid valve state changed to ${valveOpen ? 'OPEN' : 'CLOSED'}.`
      );
    }

    // 6. CRITICAL BURST / SUDDEN EXCESSIVE FLOW PANEL
    el.criticalThresholdText.textContent = `${Number(data.criticalThreshold || cfg.criticalFlowThreshold).toFixed(1)} L/min (${cfg.criticalFlowConfirmationSec}s)`;
    if (data.criticalAlert) {
      el.criticalStatusBadge.textContent = 'CRITICAL ALERT';
      el.criticalStatusBadge.className = 'status-chip chip-red';
      el.criticalAlertStateText.textContent = 'CRITICAL BURST DETECTED';
      el.criticalAlertStateText.className = 'text-red';
      el.autoClosureEventText.textContent = data.autoClosed ? 'VALVE AUTO-CLOSED' : 'ALERT ACTIVE';
      el.autoClosureTimeText.textContent = data.autoCloseTimestamp
        ? formatDateTimeFull(data.autoCloseTimestamp)
        : formatDateTimeFull(now);
      el.autoClosureReasonBox.classList.add('active-closure');
      el.autoClosureReasonText.textContent = data.autoCloseReason || 'Critical burst flow exceeded ESP32 hardware safety threshold.';

      if (!state.previousCriticalAlert) {
        recordEvent(
          'critical',
          'critical',
          'Critical Burst / Automatic Closure',
          data.autoCloseReason || 'ESP32 triggered autonomous solenoid shutoff due to critical flow.'
        );
      }
    } else {
      el.criticalStatusBadge.textContent = 'SAFE';
      el.criticalStatusBadge.className = 'status-chip chip-green';
      el.criticalAlertStateText.textContent = 'No Burst Detected';
      el.criticalAlertStateText.className = 'text-green';
      el.autoClosureEventText.textContent = 'Inactive';
      el.autoClosureTimeText.textContent = '--';
      el.autoClosureReasonBox.classList.remove('active-closure');
      el.autoClosureReasonText.textContent = 'No autonomous emergency containment triggered.';
    }

    // 7. Live Chart
    liveFlowChart.addPoint(now, data.flowRate);

    // 8. History Storage
    const shouldPersist =
      state.previousFlowCode !== flowCode ||
      state.previousValveOpen !== valveOpen ||
      data.flowRate > 0 ||
      (now - state.lastReadingSavedAt >= 30000);

    if (shouldPersist) {
      state.lastReadingSavedAt = now;
      const readingEntry = {
        timestamp: now,
        flowRate: data.flowRate,
        totalLitres: data.totalLitres,
        deltaLitres: deltaSincePrev,
        status: data.status,
        leakage: data.leakage,
        valveOpen: data.valveOpen,
        source: state.settings.demoMode ? 'Demo Simulation' : 'ESP32 Live'
      };

      if (state.settings.demoMode) {
        state.demoReadings.push(readingEntry);
        if (state.demoReadings.length > 500) state.demoReadings.shift();
      } else {
        global.AquaHistory.addReading(readingEntry).then(() => {
          state.liveReadings.push(readingEntry);
          if (state.liveReadings.length > 2000) state.liveReadings.shift();
          renderHistorySection();
        });
      }
      if (state.settings.demoMode) {
        renderHistorySection();
      }
    }

    state.lastStatus = data;
    state.previousFlowCode = flowCode;
    state.previousValveOpen = valveOpen;
    state.previousCriticalAlert = Boolean(data.criticalAlert || data.autoClosed);
    state.previousTotalLitres = data.totalLitres;
  }

  async function pollOnce() {
    if (state.pollTimer) {
      clearTimeout(state.pollTimer);
      state.pollTimer = null;
    }

    try {
      const data = state.settings.demoMode
        ? await global.AquaDemo.pollStatus()
        : await state.api.getStatus(state.settings.thresholds);

      const wasDisconnected = !state.isConnected;
      state.isConnected = true;

      if (wasDisconnected) {
        const label = state.settings.demoMode ? 'Demo Simulator Connected' : 'ESP32 Connected';
        await recordEvent(
          'connection',
          'success',
          label,
          state.settings.demoMode
            ? 'Simulated ESP32 telemetry stream active.'
            : `Established HTTP telemetry link with ${state.api.getBaseUrl()}`
        );

        if (!state.settings.demoMode && !state.hasEverConnected) {
          state.hasEverConnected = true;
          syncEspHistory(true);
        }
      }

      applyTelemetryToUI(data);
      updateConnectionUI(true);
    } catch (err) {
      const wasConnected = state.isConnected;
      state.isConnected = false;

      if (wasConnected || !state.hasEverConnected && state.lastStatus === null) {
        if (wasConnected) {
          await recordEvent(
            'connection',
            'critical',
            state.settings.demoMode ? 'Simulated Connection Lost' : 'ESP32 Disconnected',
            err.message || 'Unable to reach ESP32 HTTP server.'
          );
        }
      }

      updateConnectionUI(false, err.message);
    } finally {
      const delay = Math.max(500, Number(state.settings.pollIntervalMs) || 1000);
      state.pollTimer = setTimeout(pollOnce, delay);
    }
  }

  async function syncEspHistory(silent) {
    if (state.settings.demoMode) return;
    try {
      const records = await state.api.getHistory();
      const added = await global.AquaHistory.mergeEspHistory(records);
      state.liveReadings = await global.AquaHistory.getReadings();
      renderHistorySection();
      if (!silent) {
        await recordEvent('system', 'info', 'ESP32 History Synced', `Merged ${added} new historical records from ESP32.`);
      }
    } catch (err) {
      if (!silent) {
        await recordEvent('system', 'warning', 'History Sync Skipped', err.message || 'ESP32 /api/history unavailable.');
      }
    }
  }

  async function executeValveCommand(command) {
    const cmd = String(command).toUpperCase();
    state.valveBusy = true;
    updateConnectionUI(state.isConnected);

    el.valveCommandFeedback.className = 'command-feedback feedback-pending';
    el.valveCommandFeedback.textContent = `Sending ${cmd} command to ESP32 and awaiting confirmation...`;

    await recordEvent(
      'valve',
      'info',
      `Manual Valve Command: ${cmd}`,
      `Operator requested solenoid valve ${cmd}. Awaiting ESP32 acknowledgment.`
    );

    try {
      const res = state.settings.demoMode
        ? await global.AquaDemo.sendValveCommand(cmd)
        : await state.api.sendValveCommand(cmd);

      state.lastValveCmdTimestamp = Date.now();
      if (!state.settings.demoMode) {
        state.liveLastValveCmdTimestamp = state.lastValveCmdTimestamp;
      }
      el.lastValveCmdTime.textContent = formatDateTimeFull(state.lastValveCmdTimestamp);
      el.valveCommandFeedback.className = 'command-feedback feedback-success';
      el.valveCommandFeedback.textContent = `${res.message} (${formatTimestamp(state.lastValveCmdTimestamp)})`;

      // Immediately refresh telemetry to reflect actual ESP32 reported state
      state.valveBusy = false;
      await pollOnce();
    } catch (err) {
      el.valveCommandFeedback.className = 'command-feedback feedback-error';
      el.valveCommandFeedback.textContent = `Command failed: ${err.message}. Valve state unchanged.`;

      await recordEvent(
        'valve',
        'critical',
        `Valve ${cmd} Command Failed`,
        err.message || 'ESP32 did not acknowledge command.'
      );
      state.valveBusy = false;
      updateConnectionUI(state.isConnected);
    }
  }

  function requestValveClose() {
    el.confirmCloseModal.classList.remove('hidden');
  }

  function closeConfirmModal() {
    el.confirmCloseModal.classList.add('hidden');
  }

  function toggleDemoMode(enable) {
    const targetState = Boolean(enable);
    if (state.settings.demoMode === targetState) return;

    state.settings.demoMode = targetState;
    global.AquaHistory.saveSettings(state.settings);

    // Reset transient session baselines & live graph so real & simulated data never mix
    state.isConnected = false;
    state.lastStatus = null;
    state.previousFlowCode = null;
    state.previousValveOpen = null;
    state.previousCriticalAlert = false;
    state.previousTotalLitres = null;
    state.sessionBaselineLitres = null;
    liveFlowChart.clear();

    if (targetState) {
      global.AquaDemo.enable(state.settings.thresholds);
      state.demoReadings = [];
      state.demoEvents = [];
      state.lastWarningTimestamp = null;
      state.lastValveCmdTimestamp = null;
      el.lastWarningTimeText.textContent = 'None recorded';
      el.lastValveCmdTime.textContent = 'None';
      el.demoBanner.classList.remove('hidden');
      el.demoModeToggleBtn.classList.add('active');
      el.demoModeToggleBtn.setAttribute('aria-pressed', 'true');
      el.demoModeBtnLabel.textContent = 'Demo Mode: ON';
      updateScenarioButtons('auto');
      recordEvent('system', 'info', 'Demo Mode Enabled', 'Switched to isolated simulated ESP32 telemetry.');
    } else {
      global.AquaDemo.disable();
      state.lastWarningTimestamp = state.liveLastWarningTimestamp;
      state.lastValveCmdTimestamp = state.liveLastValveCmdTimestamp;
      el.lastWarningTimeText.textContent = state.lastWarningTimestamp
        ? formatDateTimeFull(state.lastWarningTimestamp)
        : 'None recorded';
      el.lastValveCmdTime.textContent = state.lastValveCmdTimestamp
        ? formatDateTimeFull(state.lastValveCmdTimestamp)
        : 'None';
      el.demoBanner.classList.add('hidden');
      el.demoModeToggleBtn.classList.remove('active');
      el.demoModeToggleBtn.setAttribute('aria-pressed', 'false');
      el.demoModeBtnLabel.textContent = 'Demo Mode: OFF';
      recordEvent('system', 'info', 'Demo Mode Disabled', 'Returned to live ESP32 HTTP polling.');
    }

    renderHistorySection();
    renderEventLog();
    pollOnce();
  }

  function updateScenarioButtons(activeScenario) {
    document.querySelectorAll('[data-demo-scenario]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.demoScenario === activeScenario);
    });
  }

  function populateThresholdInputs(cfg) {
    const t = global.AquaApi.sanitizeThresholds(cfg);
    el.cfgVolumeThresholdInput.value = t.flowVolumeThreshold;
    if (el.cfgMinLeakFlowInput) el.cfgMinLeakFlowInput.value = t.minLeakFlowThreshold;
    el.cfgNormalFlowInput.value = t.normalFlowThreshold;
    el.cfgLowFlowConfSecInput.value = t.lowFlowConfirmationSec;
    el.cfgLeakConfSecInput.value = t.leakConfirmationSec;
    el.cfgBuzzerSecInput.value = t.buzzerDurationSec;
    el.cfgCriticalFlowInput.value = t.criticalFlowThreshold;
    el.cfgCriticalConfSecInput.value = t.criticalFlowConfirmationSec;
    el.cfgPatternCyclesInput.value = t.suspiciousPatternCycles;
    el.cfgPatternWindowSecInput.value = t.patternWindowSec;
    el.cfgCalibrationInput.value = t.calibrationFactor;
  }

  function openSettingsModal() {
    el.espBaseUrlInput.value = state.settings.espBaseUrl;
    el.pollIntervalInput.value = state.settings.pollIntervalMs;
    el.settingsDemoModeCheckbox.checked = state.settings.demoMode;
    populateThresholdInputs(state.settings.thresholds);
    el.settingsModal.classList.remove('hidden');
  }

  function closeSettingsModal() {
    el.settingsModal.classList.add('hidden');
  }

  function bindUIEvents() {
    el.retryConnectionBtn.addEventListener('click', () => pollOnce());
    el.bannerEnableDemoBtn.addEventListener('click', () => toggleDemoMode(true));
    el.disableDemoBtn.addEventListener('click', () => toggleDemoMode(false));
    el.demoModeToggleBtn.addEventListener('click', () => toggleDemoMode(!state.settings.demoMode));

    document.querySelectorAll('[data-demo-scenario]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const scenario = btn.dataset.demoScenario;
        global.AquaDemo.setScenario(scenario);
        updateScenarioButtons(scenario);
        pollOnce();
      });
    });

    // Graph controls
    el.toggleGraphBtn.addEventListener('click', () => {
      const nextPaused = !liveFlowChart.paused;
      liveFlowChart.setPaused(nextPaused);
      el.toggleGraphBtn.textContent = nextPaused ? 'Resume' : 'Pause';
    });

    el.clearGraphBtn.addEventListener('click', () => {
      liveFlowChart.clear();
    });

    el.testLedsBtn.addEventListener('click', async () => {
      if (state.settings.demoMode) {
        await recordEvent('system', 'info', 'LED Verification Sweep (Demo)', 'Simulated Green LED -> Red LED -> Normal check.');
        return;
      }
      try {
        await state.api.testLeds();
        await recordEvent('system', 'success', 'Hardware Output Test Triggered', 'ESP32 testing Green LED (GPIO 18), Red LED (GPIO 19), and Buzzer chirp (GPIO 27).');
      } catch (err) {
        await recordEvent('system', 'warning', 'LED Test Failed', err.message || 'ESP32 offline.');
      }
    });

    // Valve controls
    el.openValveBtn.addEventListener('click', () => executeValveCommand('OPEN'));
    el.closeValveBtn.addEventListener('click', () => requestValveClose());
    el.quickValveToggleBtn.addEventListener('click', () => {
      if (state.lastStatus && state.lastStatus.valveOpen) {
        requestValveClose();
      } else {
        executeValveCommand('OPEN');
      }
    });

    el.cancelCloseModalX.addEventListener('click', closeConfirmModal);
    el.cancelCloseValveBtn.addEventListener('click', closeConfirmModal);
    el.confirmCloseValveBtn.addEventListener('click', () => {
      closeConfirmModal();
      executeValveCommand('CLOSE');
    });

    // History tabs & actions
    document.querySelectorAll('[data-history-view]').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('[data-history-view]').forEach((b) => {
          b.classList.remove('active');
          b.setAttribute('aria-selected', 'false');
        });
        btn.classList.add('active');
        btn.setAttribute('aria-selected', 'true');
        state.historyView = btn.dataset.historyView;
        renderHistorySection();
      });
    });

    el.syncHistoryBtn.addEventListener('click', () => syncEspHistory(false));

    el.exportCsvBtn.addEventListener('click', () => {
      const readings = state.settings.demoMode ? state.demoReadings : state.liveReadings;
      const csv = global.AquaHistory.exportReadingsToCsv(readings);
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `aquametrics-history-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    });

    // Event log filters & clear
    document.querySelectorAll('[data-event-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('[data-event-filter]').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        state.eventFilter = btn.dataset.eventFilter;
        renderEventLog();
      });
    });

    el.clearEventsBtn.addEventListener('click', async () => {
      if (state.settings.demoMode) {
        state.demoEvents = [];
      } else {
        await global.AquaHistory.clearEvents();
        state.liveEvents = [];
      }
      renderEventLog();
    });

    // Settings Modal
    el.openSettingsBtn.addEventListener('click', openSettingsModal);
    el.closeSettingsModalX.addEventListener('click', closeSettingsModal);

    el.settingsForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const newUrl = el.espBaseUrlInput.value.trim() || DEFAULT_SETTINGS.espBaseUrl;
      const newInterval = Math.max(500, Math.min(10000, Number(el.pollIntervalInput.value) || 1000));
      const newDemo = el.settingsDemoModeCheckbox.checked;
      const newThresholds = global.AquaApi.sanitizeThresholds({
        flowVolumeThreshold: el.cfgVolumeThresholdInput.value,
        minLeakFlowThreshold: el.cfgMinLeakFlowInput ? el.cfgMinLeakFlowInput.value : 5.0,
        normalFlowThreshold: el.cfgNormalFlowInput.value,
        lowFlowConfirmationSec: el.cfgLowFlowConfSecInput.value,
        leakConfirmationSec: el.cfgLeakConfSecInput.value,
        buzzerDurationSec: el.cfgBuzzerSecInput.value,
        criticalFlowThreshold: el.cfgCriticalFlowInput.value,
        criticalFlowConfirmationSec: el.cfgCriticalConfSecInput.value,
        suspiciousPatternCycles: el.cfgPatternCyclesInput.value,
        patternWindowSec: el.cfgPatternWindowSecInput.value,
        calibrationFactor: el.cfgCalibrationInput.value
      });

      state.settings.espBaseUrl = newUrl;
      state.settings.pollIntervalMs = newInterval;
      state.settings.thresholds = newThresholds;
      state.api.setBaseUrl(newUrl);
      global.AquaHistory.saveSettings(state.settings);
      global.AquaDemo.setConfig(newThresholds);
      liveFlowChart.setThresholdRange(newThresholds.minLeakFlowThreshold, newThresholds.normalFlowThreshold);

      if (!newDemo) {
        try {
          await state.api.saveConfig(newThresholds);
          await recordEvent('system', 'success', 'Thresholds Updated on ESP32', `Synced thresholds (Vol ${newThresholds.flowVolumeThreshold}L, Suspicious ${newThresholds.lowFlowConfirmationSec}s, Leak ${newThresholds.leakConfirmationSec}s, Buzzer ${newThresholds.buzzerDurationSec}s).`);
        } catch (_err) {
          await recordEvent('system', 'warning', 'Thresholds Saved Locally', 'ESP32 offline — thresholds saved in browser and will apply when synced.');
        }
      }

      closeSettingsModal();
      if (newDemo !== state.settings.demoMode) {
        toggleDemoMode(newDemo);
      } else {
        pollOnce();
      }
    });

    el.resetSettingsBtn.addEventListener('click', () => {
      el.espBaseUrlInput.value = DEFAULT_SETTINGS.espBaseUrl;
      el.pollIntervalInput.value = DEFAULT_SETTINGS.pollIntervalMs;
      el.settingsDemoModeCheckbox.checked = false;
      populateThresholdInputs(global.AquaApi.DEFAULT_THRESHOLDS);
    });

    el.clearHistoryStorageBtn.addEventListener('click', async () => {
      await global.AquaHistory.clearReadings();
      state.liveReadings = [];
      renderHistorySection();
    });

    el.clearEventsStorageBtn.addEventListener('click', async () => {
      await global.AquaHistory.clearEvents();
      state.liveEvents = [];
      renderEventLog();
    });
  }

  async function init() {
    cacheElements();
    state.settings = global.AquaHistory.loadSettings(DEFAULT_SETTINGS);
    if (global.location && global.location.hostname === '192.168.4.1') {
      state.settings.demoMode = false;
    }
    state.api = new global.AquaApi.Esp32ApiClient(state.settings.espBaseUrl);

    liveFlowChart = new global.AquaCharts.LiveFlowChart(el.liveFlowCanvas);
    historyChart = new global.AquaCharts.ConsumptionHistoryChart(el.historyChartCanvas);

    // Load persisted local readings and events immediately so UI is populated offline
    state.liveReadings = await global.AquaHistory.getReadings();
    state.liveEvents = await global.AquaHistory.getEvents();

    if (state.settings.demoMode) {
      global.AquaDemo.enable(state.settings.thresholds);
      el.demoBanner.classList.remove('hidden');
      el.demoModeToggleBtn.classList.add('active');
      el.demoModeToggleBtn.setAttribute('aria-pressed', 'true');
      el.demoModeBtnLabel.textContent = 'Demo Mode: ON';
    }

    updateClock();
    setInterval(updateClock, 1000);

    bindUIEvents();
    renderHistorySection();
    renderEventLog();
    updateConnectionUI(false);

    pollOnce();
  }

  document.addEventListener('DOMContentLoaded', init);
})(window);
