/**
 * AquaMetrics Local Mock ESP32 HTTP Server
 * Implements the 4-state enum state machine:
 * NORMAL | SUSPICIOUS_LOW_FLOW | LEAKAGE_CONFIRMED | CRITICAL_EXCESSIVE_FLOW
 * plus non-blocking 5-second buzzer alarm and adjustable /api/config.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');
const PORT = Number(process.env.PORT || 4173);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8'
};

const espState = {
  flowRate: 14.50,
  totalLitres: 125.40,
  valveOpen: true,
  uptime: 3600,
  state: 'NORMAL',
  suspiciousDuration: 0,
  abnormalEpisodes: 0,
  abnormalVolumeLiters: 0,
  criticalStreakSec: 0,
  flowConstant: true,
  buzzerActive: false,
  buzzerStartAt: 0,
  autoCloseReason: '',
  simulateOffline: false,
  config: {
    flowVolumeThreshold: 0.2,
    lowFlowConfirmationSec: 2,
    buzzerDurationSec: 5,
    criticalFlowThreshold: 25.0,
    criticalFlowConfirmationSec: 2,
    sensorSampleIntervalMs: 1000,
    leakConfirmationSec: 7,
    minLeakFlowThreshold: 5.0,
    normalFlowThreshold: 10.0,
    suspiciousPatternCycles: 3,
    patternWindowSec: 180,
    calibrationFactor: 22.5
  },
  history: [
    { timestamp: 60, flowRate: 4.2, totalLitres: 124.8, leakage: false, valveOpen: true, status: 'NORMAL' },
    { timestamp: 30, flowRate: 0.44, totalLitres: 125.1, leakage: false, valveOpen: true, status: 'SUSPICIOUS_LOW_FLOW' }
  ]
};

function evaluateStatus() {
  const cfg = espState.config;
  const effectiveFlow = espState.valveOpen ? Math.max(0, Number(espState.flowRate) || 0) : 0;

  let buzzerRemainingMs = 0;
  if (espState.buzzerActive) {
    const elapsed = Date.now() - espState.buzzerStartAt;
    const limitMs = cfg.buzzerDurationSec * 1000;
    if (elapsed >= limitMs) {
      espState.buzzerActive = false;
    } else {
      buzzerRemainingMs = limitMs - elapsed;
    }
  }

  if (espState.state !== 'LEAKAGE_CONFIRMED' && espState.state !== 'CRITICAL_EXCESSIVE_FLOW') {
    if (effectiveFlow >= cfg.criticalFlowThreshold) {
      if (espState.criticalStreakSec >= cfg.criticalFlowConfirmationSec) {
        espState.state = 'CRITICAL_EXCESSIVE_FLOW';
        espState.valveOpen = false;
        espState.autoCloseReason = `Excessive flow >= ${cfg.criticalFlowThreshold.toFixed(1)} L/min confirmed`;
        espState.buzzerActive = true;
        espState.buzzerStartAt = Date.now();
        buzzerRemainingMs = cfg.buzzerDurationSec * 1000;
      }
    } else if (espState.flowConstant !== false && effectiveFlow >= cfg.minLeakFlowThreshold && effectiveFlow <= cfg.normalFlowThreshold) {
      const confByTime = espState.suspiciousDuration >= cfg.leakConfirmationSec;
      const confByVol = espState.suspiciousDuration >= cfg.leakConfirmationSec && espState.abnormalVolumeLiters >= cfg.flowVolumeThreshold;
      const confByPat = espState.suspiciousDuration >= cfg.lowFlowConfirmationSec && espState.abnormalEpisodes >= cfg.suspiciousPatternCycles;

      if (confByTime || confByVol || confByPat) {
        espState.state = 'LEAKAGE_CONFIRMED';
        espState.valveOpen = false;
        espState.autoCloseReason = confByPat
          ? `${espState.abnormalEpisodes} repeated constant suspicious patterns`
          : `Constant flow in ${cfg.minLeakFlowThreshold.toFixed(1)}-${cfg.normalFlowThreshold.toFixed(1)} L/min >= ${cfg.leakConfirmationSec}s`;
        espState.buzzerActive = true;
        espState.buzzerStartAt = Date.now();
        buzzerRemainingMs = cfg.buzzerDurationSec * 1000;
      } else if (espState.suspiciousDuration >= cfg.lowFlowConfirmationSec) {
        espState.state = 'SUSPICIOUS_LOW_FLOW';
      } else {
        espState.state = 'NORMAL';
      }
    } else {
      espState.state = 'NORMAL';
    }
  }

  const isWarningOrFault = (
    espState.state === 'SUSPICIOUS_LOW_FLOW' ||
    espState.state === 'LEAKAGE_CONFIRMED' ||
    espState.state === 'CRITICAL_EXCESSIVE_FLOW'
  );
  const isFault = espState.state === 'LEAKAGE_CONFIRMED' || espState.state === 'CRITICAL_EXCESSIVE_FLOW';
  const finalFlow = espState.valveOpen ? effectiveFlow : 0;

  return {
    flowRate: finalFlow,
    status: espState.state,
    state: espState.state,
    suspiciousFlow: espState.state === 'SUSPICIOUS_LOW_FLOW',
    leakage: espState.state === 'LEAKAGE_CONFIRMED',
    criticalAlert: espState.state === 'CRITICAL_EXCESSIVE_FLOW',
    greenLedOn: !isWarningOrFault,
    redLedOn: isWarningOrFault,
    ledOn: isWarningOrFault,
    buzzerOn: espState.buzzerActive,
    buzzerRemainingMs,
    autoClosed: isFault,
    autoCloseReason: isFault ? espState.autoCloseReason : ''
  };
}

function createServer() {
  const ticker = setInterval(() => {
    espState.uptime += 1;
    if (espState.valveOpen && espState.flowRate > 0) {
      espState.totalLitres = Number((espState.totalLitres + espState.flowRate / 60).toFixed(2));
      if (espState.flowRate >= espState.config.minLeakFlowThreshold && espState.flowRate <= espState.config.normalFlowThreshold) {
        espState.suspiciousDuration += 1;
      } else if (espState.flowRate >= espState.config.criticalFlowThreshold) {
        espState.criticalStreakSec += 1;
      } else {
        espState.suspiciousDuration = 0;
        espState.criticalStreakSec = 0;
      }
    }
  }, 1000);

  const server = http.createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const reqPath = (req.url || '/').split('?')[0];

    if (espState.simulateOffline && reqPath.startsWith('/api/')) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Simulated ESP32 offline' }));
      return;
    }

    if (req.method === 'GET' && reqPath === '/api/status') {
      const cls = evaluateStatus();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        flowRate: Number(cls.flowRate.toFixed(2)),
        totalLitres: espState.totalLitres,
        flowVolumeThreshold: espState.config.flowVolumeThreshold,
        status: cls.status,
        state: cls.state,
        suspiciousFlow: cls.suspiciousFlow,
        leakage: cls.leakage,
        criticalAlert: cls.criticalAlert,
        suspiciousDuration: espState.suspiciousDuration,
        abnormalEpisodes: espState.abnormalEpisodes,
        abnormalVolumeLiters: espState.abnormalVolumeLiters,
        flowConstant: espState.flowConstant !== false,
        greenLedOn: cls.greenLedOn,
        redLedOn: cls.redLedOn,
        ledOn: cls.ledOn,
        buzzerOn: cls.buzzerOn,
        buzzerRemainingMs: cls.buzzerRemainingMs,
        valveOpen: espState.valveOpen,
        wifiConnected: true,
        uptime: espState.uptime,
        criticalThreshold: espState.config.criticalFlowThreshold,
        autoClosed: cls.autoClosed,
        autoCloseReason: cls.autoCloseReason,
        ssid: 'AquaMetrics',
        ip: '192.168.4.1',
        config: espState.config
      }));
      return;
    }

    if (req.method === 'GET' && reqPath === '/api/config') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(espState.config));
      return;
    }

    if (req.method === 'GET' && reqPath === '/api/history') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ readings: espState.history }));
      return;
    }

    if (req.method === 'POST' && reqPath === '/api/test-leds') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, message: 'LED verification sweep started (Green -> Red -> Normal)' }));
      return;
    }

    if (req.method === 'POST' && (reqPath === '/api/valve' || reqPath === '/api/config' || reqPath === '/__test/state')) {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        try {
          const parsed = JSON.parse(body || '{}');
          if (reqPath === '/__test/state') {
            Object.assign(espState, parsed);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, espState }));
            return;
          }

          if (reqPath === '/api/config') {
            Object.assign(espState.config, parsed);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, config: espState.config }));
            return;
          }

          const cmd = String(parsed.command || '').toUpperCase();
          if (cmd !== 'OPEN' && cmd !== 'CLOSE') {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, message: 'Command must be OPEN or CLOSE' }));
            return;
          }

          if (cmd === 'OPEN') {
            espState.valveOpen = true;
            espState.state = 'NORMAL';
            espState.suspiciousDuration = 0;
            espState.abnormalEpisodes = 0;
            espState.abnormalVolumeLiters = 0;
            espState.criticalStreakSec = 0;
            espState.buzzerActive = false;
            espState.autoCloseReason = '';
          } else {
            espState.valveOpen = false;
          }

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            success: true,
            command: cmd,
            valveOpen: espState.valveOpen,
            state: espState.state,
            message: `Solenoid valve ${espState.valveOpen ? 'OPEN' : 'CLOSED'} confirmed by ESP32`
          }));
        } catch (_err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, message: 'Invalid JSON body' }));
        }
      });
      return;
    }

    const relPath = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '');
    const safePath = path.normalize(path.join(ROOT_DIR, relPath));
    if (!safePath.startsWith(ROOT_DIR) || !fs.existsSync(safePath) || fs.statSync(safePath).isDirectory()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found');
      return;
    }

    const ext = path.extname(safePath);
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    fs.createReadStream(safePath).pipe(res);
  });

  server.on('close', () => clearInterval(ticker));
  return { server, espState };
}

if (require.main === module) {
  const { server } = createServer();
  server.listen(PORT, '127.0.0.1', () => {
    console.log(`AquaMetrics Mock ESP32 Server running at http://127.0.0.1:${PORT}`);
  });
}

module.exports = { createServer };
