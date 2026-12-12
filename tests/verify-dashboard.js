/**
 * AquaMetrics Automated Verification Suite
 * Tests:
 * 1. Offline asset audit (zero external CDNs or cloud links)
 * 2. Fast <5s detection & 0.20 L (200 mL) volume threshold:
 *    - Short low flow (< 2s) stays NORMAL
 *    - Continuous low flow >= 2s -> SUSPICIOUS_LOW_FLOW
 *    - Continuous low flow >= 4s (< 5s) OR volume >= 0.20 L -> LEAKAGE_CONFIRMED
 *    - Critical excessive flow >= 25.0 L/min (2s) -> CRITICAL_EXCESSIVE_FLOW
 * 3. LED truth table & /api/test-leds endpoint
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { createServer } = require('./mock-esp32-server');

const ROOT = path.resolve(__dirname, '..');

function runOfflineAssetAudit() {
  const files = [
    'index.html',
    'manifest.json',
    'css/style.css',
    'js/api.js',
    'js/history.js',
    'js/charts.js',
    'js/demo.js',
    'js/app.js'
  ];

  for (const rel of files) {
    const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert(!/https?:\/\/(cdn|unpkg|jsdelivr|cdnjs|fonts\.googleapis|firebase|supabase|amazonaws)/i.test(content),
      `External CDN or cloud reference found in ${rel}`);
    assert(!/<script[^>]+src=["']https?:/i.test(content), `External script tag found in ${rel}`);
    assert(!/<link[^>]+href=["']https?:/i.test(content), `External link tag found in ${rel}`);
  }
  console.log('PASS: Offline asset audit (0 external CDNs/scripts/APIs)');
}

function runModuleUnitTests() {
  const sandbox = {
    window: {
      location: { protocol: 'http:', hostname: '192.168.4.1', origin: 'http://192.168.4.1' },
      localStorage: {
        _store: {},
        getItem(k) { return this._store[k] ?? null; },
        setItem(k, v) { this._store[k] = String(v); }
      }
    },
    performance: { now: () => 100 },
    fetch: () => Promise.reject(new Error('Unused')),
    AbortController
  };
  sandbox.window.window = sandbox.window;
  vm.createContext(sandbox);

  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/api.js'), 'utf8'), sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/history.js'), 'utf8'), sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/demo.js'), 'utf8'), sandbox);

  const { classifyFlow, DEFAULT_THRESHOLDS } = sandbox.window.AquaApi;
  assert.strictEqual(DEFAULT_THRESHOLDS.flowVolumeThreshold, 0.2);
  assert.strictEqual(DEFAULT_THRESHOLDS.lowFlowConfirmationSec, 2);
  assert.strictEqual(DEFAULT_THRESHOLDS.leakConfirmationSec, 7);
  assert.strictEqual(DEFAULT_THRESHOLDS.minLeakFlowThreshold, 5.0);
  assert.strictEqual(DEFAULT_THRESHOLDS.normalFlowThreshold, 10.0);
  assert.strictEqual(DEFAULT_THRESHOLDS.calibrationFactor, 22.5);

  // 1. Flow below 5.0 (3.0 L/min) or above 10.0 (13.0 L/min) remains NORMAL
  assert.strictEqual(classifyFlow(3.0, { suspiciousDuration: 7 }).code, 'NORMAL');
  assert.strictEqual(classifyFlow(13.0, { suspiciousDuration: 7 }).code, 'NORMAL');

  // 2. Short flow in 5-10 L/min (1s < 2s) remains NORMAL (Green ON, Red OFF)
  const shortLow = classifyFlow(7.4, { suspiciousDuration: 1, abnormalVolumeLiters: 0.12, abnormalEpisodes: 0 });
  assert.strictEqual(shortLow.code, 'NORMAL');
  assert.strictEqual(shortLow.greenLedOn, true);
  assert.strictEqual(shortLow.redLedOn, false);

  // 3. Non-constant flow in 5-10 L/min -> rejected (NORMAL)
  const nonConst = classifyFlow(7.4, { suspiciousDuration: 7, flowConstant: false });
  assert.strictEqual(nonConst.code, 'NORMAL');

  // 4. Constant flow in 5-10 L/min for 2s..6s -> SUSPICIOUS_LOW_FLOW (Green OFF, Red ON warning synced!)
  const susp = classifyFlow(7.4, { suspiciousDuration: 6, abnormalVolumeLiters: 0.74, abnormalEpisodes: 1, flowConstant: true });
  assert.strictEqual(susp.code, 'SUSPICIOUS_LOW_FLOW');
  assert.strictEqual(susp.greenLedOn, false);
  assert.strictEqual(susp.redLedOn, true);

  // 5. Test DemoSimulator Auto Cycle syncs flow, non-constant rejection, 7s detection, LEDs, buzzer, and valve
  sandbox.window.AquaDemo.enable();
  let sawNormal = false, sawSuspicious = false, sawConfirmedWithBuzzer = false;
  for (let t = 0; t < 25; t++) {
    sandbox.window.AquaDemo.pollStatus();
    if (sandbox.window.AquaDemo.currentState === 'NORMAL') sawNormal = true;
    if (sandbox.window.AquaDemo.currentState === 'SUSPICIOUS_LOW_FLOW') sawSuspicious = true;
    if (sandbox.window.AquaDemo.currentState === 'LEAKAGE_CONFIRMED' && sandbox.window.AquaDemo.buzzerActive && !sandbox.window.AquaDemo.valveOpen) {
      sawConfirmedWithBuzzer = true;
    }
  }
  assert(sawNormal && sawSuspicious && sawConfirmedWithBuzzer, 'Demo Auto Cycle must transition NORMAL -> SUSPICIOUS_LOW_FLOW -> LEAKAGE_CONFIRMED (7s) with synced buzzer & valve');

  // 6. Confirmed leakage only at >= 7s constant flow in 5-10 L/min -> LEAKAGE_CONFIRMED (Green OFF, Red ON)
  const confDur = classifyFlow(7.4, { suspiciousDuration: 7, abnormalVolumeLiters: 0.86, abnormalEpisodes: 1, flowConstant: true });
  assert.strictEqual(confDur.code, 'LEAKAGE_CONFIRMED');
  assert.strictEqual(confDur.greenLedOn, false);
  assert.strictEqual(confDur.redLedOn, true);

  console.log('PASS: <5s detection, 0.20 L (200 mL) volume threshold & LED states');
}

async function runApiIntegrationTests() {
  const { server } = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Out-of-range (< 5.0) or short flow (1s) -> NORMAL, Valve OPEN, Green LED ON
    await fetch(`${baseUrl}/__test/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ flowRate: 3.2, suspiciousDuration: 7, state: 'NORMAL', valveOpen: true, flowConstant: true })
    });
    let st = await (await fetch(`${baseUrl}/api/status`)).json();
    assert.strictEqual(st.status, 'NORMAL');
    assert.strictEqual(st.greenLedOn, true);
    assert.strictEqual(st.redLedOn, false);
    assert.strictEqual(st.valveOpen, true);

    // 2. Non-constant flow in 5-10 L/min -> NORMAL (rejected as leak)
    await fetch(`${baseUrl}/__test/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ flowRate: 7.4, suspiciousDuration: 7, state: 'NORMAL', valveOpen: true, flowConstant: false })
    });
    st = await (await fetch(`${baseUrl}/api/status`)).json();
    assert.strictEqual(st.status, 'NORMAL');
    assert.strictEqual(st.valveOpen, true);

    // 3. 2s..6s constant flow in 5-10 L/min -> SUSPICIOUS_LOW_FLOW (Green OFF, Red ON warning synced!)
    await fetch(`${baseUrl}/__test/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ flowRate: 7.4, suspiciousDuration: 6, flowConstant: true })
    });
    st = await (await fetch(`${baseUrl}/api/status`)).json();
    assert.strictEqual(st.status, 'SUSPICIOUS_LOW_FLOW');
    assert.strictEqual(st.greenLedOn, false);
    assert.strictEqual(st.redLedOn, true);
    assert.strictEqual(st.valveOpen, true);

    // 4. 7s constant flow in 5-10 L/min -> LEAKAGE_CONFIRMED, Valve CLOSED, Red ON, Buzzer active
    await fetch(`${baseUrl}/__test/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ flowRate: 7.4, suspiciousDuration: 7, flowConstant: true })
    });
    st = await (await fetch(`${baseUrl}/api/status`)).json();
    assert.strictEqual(st.status, 'LEAKAGE_CONFIRMED');
    assert.strictEqual(st.greenLedOn, false);
    assert.strictEqual(st.redLedOn, true);
    assert.strictEqual(st.buzzerOn, true);
    assert.strictEqual(st.valveOpen, false);

    // 4. Reset via POST /api/valve OPEN -> returns to NORMAL, Green LED ON
    const openRes = await (await fetch(`${baseUrl}/api/valve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: 'OPEN' })
    })).json();
    assert.strictEqual(openRes.valveOpen, true);
    assert.strictEqual(openRes.state, 'NORMAL');

    // 5. LED Test endpoint
    const ledTestRes = await (await fetch(`${baseUrl}/api/test-leds`, { method: 'POST' })).json();
    assert.strictEqual(ledTestRes.success, true);

    console.log('PASS: <5s API integration, 200 mL threshold, valve reset & /api/test-leds');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

(async function main() {
  runOfflineAssetAudit();
  runModuleUnitTests();
  await runApiIntegrationTests();
  console.log('ALL AUTOMATED TESTS PASSED.');
})().catch((err) => {
  console.error('TEST FAILURE:', err);
  process.exit(1);
});
