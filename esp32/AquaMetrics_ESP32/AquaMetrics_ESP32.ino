#include <Arduino.h>
#include <WiFi.h>
#include <WebServer.h>
#include <DNSServer.h>
#include <ArduinoJson.h>
#include <LittleFS.h>
#include <Preferences.h>

// ============================================================================
// 1. EXISTING HARDWARE CONFIGURATION (UNCHANGED GPIO ASSIGNMENTS)
// ============================================================================
#define FLOW_SENSOR_PIN 23   // YF-S201 Signal via 10k/20k 3.3V voltage divider
#define RELAY_PIN       26   // Single-channel 5V Relay IN (12V NC Solenoid Valve)
#define BUZZER_PIN      27   // Active Buzzer (+)
#define GREEN_LED_PIN   18   // Green LED via 220-ohm resistor
#define RED_LED_PIN     19   // Red LED via 220-ohm resistor

// Set true if relay energizes on LOW (Active-LOW), false for Active-HIGH
const bool RELAY_ACTIVE_LOW = true;

// ============================================================================
// 2. CONFIGURABLE THRESHOLDS AND TIMINGS
// ============================================================================
const float         FLOW_VOLUME_THRESHOLD           = 0.20f;   // Litres (200 mL abnormal cumulative volume threshold)
const unsigned long LOW_FLOW_CONFIRMATION_TIME      = 2000UL;  // ms (2s continuous constant 5-10 L/min -> SUSPICIOUS_LOW_FLOW)
const unsigned long BUZZER_DURATION                 = 5000UL;  // ms (5s non-blocking buzzer alarm duration)
const float         CRITICAL_FLOW_THRESHOLD         = 25.0f;   // L/min (excessive flow threshold)
const unsigned long CRITICAL_FLOW_CONFIRMATION_TIME = 2000UL;  // ms (2s confirmation)
const unsigned long SENSOR_SAMPLE_INTERVAL          = 1000UL;  // ms (1000ms sampling interval)
const unsigned long LEAK_CONFIRMATION_TIME          = 7000UL;  // ms (7s constant flow in 5-10 L/min -> LEAKAGE_CONFIRMED)
const float         MIN_LEAK_FLOW_THRESHOLD         = 5.0f;    // L/min (lower bound of leak flow range)
const float         NORMAL_FLOW_THRESHOLD           = 10.0f;   // L/min (upper bound of leak flow range: 5.0 to 10.0 L/min)
const float         FLOW_CONSTANCY_MAX_SPREAD       = 2.0f;    // L/min (max-min spread allowed during constant suspicious flow)
const float         FLOW_CONSTANCY_MAX_STEP         = 1.5f;    // L/min (max 1s step delta allowed during constant suspicious flow)

// Additional pattern & sensor calibration constants (scaled 3x for air-blow testing: ~10-20 L/min peak)
const uint8_t       SUSPICIOUS_PATTERN_CYCLES       = 3;       // Repeated suspicious episodes to confirm leak
const unsigned long PATTERN_WINDOW_TIME             = 180000UL;// ms (3-minute window for repeated suspicious cycles)
const float         CALIBRATION_FACTOR              = 22.5f;   // Air-calibrated Hz per L/min (3x 7.5 water factor)
const float         PULSES_PER_LITER                = 1350.0f; // CalibrationFactor * 60 pulses per Litre

// Runtime-adjustable configuration struct (initialized from defaults above, persisted in NVS)
struct SystemConfig {
  float flowVolumeThreshold;
  unsigned long lowFlowConfirmationTimeMs;
  unsigned long buzzerDurationMs;
  float criticalFlowThreshold;
  unsigned long criticalFlowConfirmationTimeMs;
  unsigned long sensorSampleIntervalMs;
  unsigned long leakConfirmationTimeMs;
  float minLeakFlowThreshold;
  float normalFlowThreshold;
  uint8_t suspiciousPatternCycles;
  unsigned long patternWindowTimeMs;
  float calibrationFactor;
};

SystemConfig cfg = {
  FLOW_VOLUME_THRESHOLD,
  LOW_FLOW_CONFIRMATION_TIME,
  BUZZER_DURATION,
  CRITICAL_FLOW_THRESHOLD,
  CRITICAL_FLOW_CONFIRMATION_TIME,
  SENSOR_SAMPLE_INTERVAL,
  LEAK_CONFIRMATION_TIME,
  MIN_LEAK_FLOW_THRESHOLD,
  NORMAL_FLOW_THRESHOLD,
  SUSPICIOUS_PATTERN_CYCLES,
  PATTERN_WINDOW_TIME,
  CALIBRATION_FACTOR
};

Preferences prefs;

// ============================================================================
// 3. WI-FI ACCESS POINT & WEB SERVER CONFIG
// ============================================================================
const char* AP_SSID = "AquaMetrics";
const char* AP_PASS = "AquaMetrics123";
IPAddress localIP(192, 168, 4, 1);
IPAddress gateway(192, 168, 4, 1);
IPAddress subnet(255, 255, 255, 0);

WebServer server(80);
DNSServer dnsServer;

// ============================================================================
// 4. ENUM-BASED STATE MACHINE & TELEMETRY VARIABLES
// ============================================================================
enum SystemState {
  NORMAL = 0,
  SUSPICIOUS_LOW_FLOW,
  LEAKAGE_CONFIRMED,
  CRITICAL_EXCESSIVE_FLOW
};

SystemState currentState = NORMAL;

// Interrupt-safe pulse counter
portMUX_TYPE pulseMux = portMUX_INITIALIZER_UNLOCKED;
volatile unsigned long pulseCount = 0;
unsigned long totalPulses = 0;
unsigned long lastSampleMs = 0;

float flowRateLPM = 0.0f;
float totalLiters = 0.0f;
bool valveOpen = true;
bool relayInitialized = false;
bool manualValveClosed = false;

bool greenLedOn = true;
bool redLedOn = false;

// Low-flow & abnormal pattern timers (millis-based)
bool lowFlowTimerActive = false;
unsigned long lowFlowStartMs = 0;
unsigned long suspiciousDurationSec = 0;
float continuousVolumeLiters = 0.0f;
bool episodeCountedForCurrentStreak = false;

// Repeated suspicious pattern episode ring buffer
const size_t MAX_EPISODES = 16;
unsigned long episodeTimesMs[MAX_EPISODES];
size_t episodeHead = 0;
size_t episodeCount = 0;

// Critical flow confirmation timer (millis-based)
bool criticalTimerActive = false;
unsigned long criticalStartMs = 0;

// Non-blocking buzzer timer & event latch
bool buzzerActive = false;
unsigned long buzzerStartMs = 0;
unsigned long activeBuzzerDurationMs = BUZZER_DURATION;
String faultReason = "Normal operating limits";

// Non-blocking LED & buzzer self-test state (Green 750ms -> Red + Buzzer chirp 750ms -> Restore)
bool ledTestActive = false;
unsigned long ledTestStartMs = 0;
uint8_t ledTestPhase = 0;
unsigned long lowFlowAccumulatedMs = 0;
float suspiciousMinFlow = 0.0f;
float suspiciousMaxFlow = 0.0f;
float prevSuspiciousFlow = 0.0f;
bool flowConstantValid = true;

// History Ring Buffer for GET /api/history
struct HistorySample {
  uint32_t uptimeSec;
  float flowRate;
  float totalLitres;
  bool leakage;
  bool valveOpen;
  String status;
};

const size_t MAX_HISTORY = 60;
HistorySample historyBuf[MAX_HISTORY];
size_t historyHead = 0;
size_t historyCount = 0;
unsigned long lastHistorySaveMs = 0;

// ============================================================================
// 5. INTERRUPT SERVICE ROUTINE (ISR)
// ============================================================================
void IRAM_ATTR pulseCounter() {
  portENTER_CRITICAL_ISR(&pulseMux);
  pulseCount++;
  portEXIT_CRITICAL_ISR(&pulseMux);
}

// ============================================================================
// 6. PERSISTENT CONFIG HELPERS (NVS)
// ============================================================================
void loadConfig() {
  prefs.begin("aquametrics5", true);
  cfg.flowVolumeThreshold            = prefs.getFloat("volThresh", FLOW_VOLUME_THRESHOLD);
  cfg.lowFlowConfirmationTimeMs      = prefs.getULong("lowConfMs", LOW_FLOW_CONFIRMATION_TIME);
  cfg.buzzerDurationMs               = prefs.getULong("buzzMs", BUZZER_DURATION);
  cfg.criticalFlowThreshold          = prefs.getFloat("critLpm", CRITICAL_FLOW_THRESHOLD);
  cfg.criticalFlowConfirmationTimeMs = prefs.getULong("critConfMs", CRITICAL_FLOW_CONFIRMATION_TIME);
  cfg.sensorSampleIntervalMs         = prefs.getULong("sampleMs", SENSOR_SAMPLE_INTERVAL);
  cfg.leakConfirmationTimeMs         = prefs.getULong("leakConfMs", LEAK_CONFIRMATION_TIME);
  cfg.minLeakFlowThreshold           = prefs.getFloat("minLeakLpm", MIN_LEAK_FLOW_THRESHOLD);
  cfg.normalFlowThreshold            = prefs.getFloat("normLpm", NORMAL_FLOW_THRESHOLD);
  cfg.suspiciousPatternCycles        = prefs.getUChar("patCycles", SUSPICIOUS_PATTERN_CYCLES);
  cfg.patternWindowTimeMs            = prefs.getULong("patWinMs", PATTERN_WINDOW_TIME);
  cfg.calibrationFactor              = prefs.getFloat("calFactor", CALIBRATION_FACTOR);
  prefs.end();
}

void saveConfig() {
  prefs.begin("aquametrics5", false);
  prefs.putFloat("volThresh", cfg.flowVolumeThreshold);
  prefs.putULong("lowConfMs", cfg.lowFlowConfirmationTimeMs);
  prefs.putULong("buzzMs", cfg.buzzerDurationMs);
  prefs.putFloat("critLpm", cfg.criticalFlowThreshold);
  prefs.putULong("critConfMs", cfg.criticalFlowConfirmationTimeMs);
  prefs.putULong("sampleMs", cfg.sensorSampleIntervalMs);
  prefs.putULong("leakConfMs", cfg.leakConfirmationTimeMs);
  prefs.putFloat("minLeakLpm", cfg.minLeakFlowThreshold);
  prefs.putFloat("normLpm", cfg.normalFlowThreshold);
  prefs.putUChar("patCycles", cfg.suspiciousPatternCycles);
  prefs.putULong("patWinMs", cfg.patternWindowTimeMs);
  prefs.putFloat("calFactor", cfg.calibrationFactor);
  prefs.end();
}

// ============================================================================
// 7. HARDWARE OUTPUT HELPERS (VALVE, LEDs, NON-BLOCKING BUZZER)
// ============================================================================
const char* stateToString(SystemState st) {
  switch (st) {
    case NORMAL:                  return "NORMAL";
    case SUSPICIOUS_LOW_FLOW:     return "SUSPICIOUS_LOW_FLOW";
    case LEAKAGE_CONFIRMED:       return "LEAKAGE_CONFIRMED";
    case CRITICAL_EXCESSIVE_FLOW: return "CRITICAL_EXCESSIVE_FLOW";
    default:                      return "NORMAL";
  }
}

void setValveState(bool openValve) {
  // Avoid unnecessary relay switching when state is already applied
  if (relayInitialized && valveOpen == openValve) {
    return;
  }
  relayInitialized = true;
  valveOpen = openValve;
  if (RELAY_ACTIVE_LOW) {
    digitalWrite(RELAY_PIN, openValve ? LOW : HIGH);
  } else {
    digitalWrite(RELAY_PIN, openValve ? HIGH : LOW);
  }
}

void applyOutputsForState() {
  if (ledTestActive) {
    return;
  }
  switch (currentState) {
    case NORMAL:
      greenLedOn = true;
      redLedOn = false;
      digitalWrite(GREEN_LED_PIN, HIGH);
      digitalWrite(RED_LED_PIN, LOW);
      setValveState(!manualValveClosed);
      break;

    case SUSPICIOUS_LOW_FLOW:
      // Low flow detected -> immediately sync hardware: Green OFF, Red ON (pulsed in loop), Valve stays OPEN
      greenLedOn = false;
      redLedOn = true;
      digitalWrite(GREEN_LED_PIN, LOW);
      digitalWrite(RED_LED_PIN, HIGH);
      setValveState(!manualValveClosed);
      break;

    case LEAKAGE_CONFIRMED:
    case CRITICAL_EXCESSIVE_FLOW:
      greenLedOn = false;
      redLedOn = true;
      digitalWrite(GREEN_LED_PIN, LOW);
      digitalWrite(RED_LED_PIN, HIGH);
      setValveState(false); // Always close solenoid valve on confirmed leak or critical flow
      break;
  }
}

void triggerBuzzerAlarm(unsigned long nowMs, unsigned long durationMs) {
  buzzerActive = true;
  buzzerStartMs = nowMs;
  activeBuzzerDurationMs = durationMs;
  digitalWrite(BUZZER_PIN, HIGH);
}

void stopBuzzerAlarm() {
  if (buzzerActive) {
    buzzerActive = false;
  }
  activeBuzzerDurationMs = 0;
  digitalWrite(BUZZER_PIN, LOW);
}

void updateBuzzerTimer(unsigned long nowMs) {
  if (buzzerActive) {
    unsigned long elapsed = nowMs - buzzerStartMs;
    if (elapsed >= activeBuzzerDurationMs) {
      stopBuzzerAlarm();
    }
  }
}

void updateSuspiciousLedBlink(unsigned long nowMs) {
  if (ledTestActive) return;
  if (currentState == SUSPICIOUS_LOW_FLOW) {
    bool phaseOn = ((nowMs / 400UL) % 2UL) == 0UL;
    digitalWrite(RED_LED_PIN, phaseOn ? HIGH : LOW);
  }
}

unsigned long getBuzzerRemainingMs(unsigned long nowMs) {
  if (!buzzerActive) return 0;
  unsigned long elapsed = nowMs - buzzerStartMs;
  if (elapsed >= activeBuzzerDurationMs) return 0;
  return activeBuzzerDurationMs - elapsed;
}

void startLedSelfTest(unsigned long nowMs) {
  ledTestActive = true;
  ledTestStartMs = nowMs;
  ledTestPhase = 1;
  greenLedOn = true;
  redLedOn = false;
  digitalWrite(GREEN_LED_PIN, HIGH);
  digitalWrite(RED_LED_PIN, LOW);
  digitalWrite(BUZZER_PIN, LOW);
}

void updateLedSelfTest(unsigned long nowMs) {
  if (!ledTestActive) return;
  unsigned long elapsed = nowMs - ledTestStartMs;
  if (elapsed < 750UL) {
    if (ledTestPhase != 1) {
      ledTestPhase = 1;
      greenLedOn = true;
      redLedOn = false;
      digitalWrite(GREEN_LED_PIN, HIGH);
      digitalWrite(RED_LED_PIN, LOW);
      digitalWrite(BUZZER_PIN, LOW);
    }
  } else if (elapsed < 1500UL) {
    if (ledTestPhase != 2) {
      ledTestPhase = 2;
      greenLedOn = false;
      redLedOn = true;
      digitalWrite(GREEN_LED_PIN, LOW);
      digitalWrite(RED_LED_PIN, HIGH);
      digitalWrite(BUZZER_PIN, HIGH);
    } else if (elapsed >= 950UL && !buzzerActive) {
      digitalWrite(BUZZER_PIN, LOW);
    }
  } else {
    ledTestActive = false;
    ledTestPhase = 0;
    if (!buzzerActive) {
      digitalWrite(BUZZER_PIN, LOW);
    }
    applyOutputsForState();
    JsonDocument ledDoc;
    ledDoc["event"] = "LED_SELF_TEST_COMPLETE";
    ledDoc["green_led_pin"] = GREEN_LED_PIN;
    ledDoc["red_led_pin"] = RED_LED_PIN;
    ledDoc["buzzer_pin"] = BUZZER_PIN;
    ledDoc["green_led"] = greenLedOn;
    ledDoc["red_led"] = redLedOn;
    ledDoc["passed"] = true;
    serializeJson(ledDoc, Serial);
    Serial.println();
  }
}

// ============================================================================
// 8. PATTERN TRACKING & STATE TRANSITIONS
// ============================================================================
void recordSuspiciousEpisode(unsigned long nowMs) {
  episodeTimesMs[episodeHead] = nowMs;
  episodeHead = (episodeHead + 1) % MAX_EPISODES;
  if (episodeCount < MAX_EPISODES) episodeCount++;
}

uint8_t countRecentSuspiciousEpisodes(unsigned long nowMs) {
  uint8_t count = 0;
  for (size_t i = 0; i < episodeCount; i++) {
    unsigned long ts = episodeTimesMs[i];
    if (nowMs >= ts && (nowMs - ts) <= cfg.patternWindowTimeMs) {
      count++;
    }
  }
  return count;
}

void resetAbnormalTimers() {
  lowFlowTimerActive = false;
  lowFlowStartMs = 0;
  lowFlowAccumulatedMs = 0;
  suspiciousMinFlow = 0.0f;
  suspiciousMaxFlow = 0.0f;
  prevSuspiciousFlow = 0.0f;
  flowConstantValid = true;
  suspiciousDurationSec = 0;
  episodeCountedForCurrentStreak = false;
  criticalTimerActive = false;
  criticalStartMs = 0;
}

void transitionToState(SystemState nextState, unsigned long nowMs, const String& reason) {
  if (currentState == nextState) {
    faultReason = reason;
    return;
  }
  SystemState prevState = currentState;
  currentState = nextState;
  faultReason = reason;
  applyOutputsForState();

  if (nextState == SUSPICIOUS_LOW_FLOW && prevState == NORMAL) {
    // Short 250ms warning chirp synced with suspicious low-flow transition
    triggerBuzzerAlarm(nowMs, 250UL);
  } else if (nextState == LEAKAGE_CONFIRMED || nextState == CRITICAL_EXCESSIVE_FLOW) {
    // Non-blocking 5-second buzzer ONLY on entry into confirmed fault states
    triggerBuzzerAlarm(nowMs, cfg.buzzerDurationMs);
  } else if (nextState == NORMAL) {
    stopBuzzerAlarm();
  }
}

void evaluateStateMachine(unsigned long currentPulses, unsigned long elapsedMs, unsigned long nowMs) {
  // If already latched in a confirmed fault, hold valve CLOSED & Red LED ON until manual reset/OPEN
  if (currentState == LEAKAGE_CONFIRMED || currentState == CRITICAL_EXCESSIVE_FLOW) {
    // Allow escalation from LEAKAGE_CONFIRMED to CRITICAL_EXCESSIVE_FLOW if a new critical burst occurs
    if (currentState == LEAKAGE_CONFIRMED && flowRateLPM >= cfg.criticalFlowThreshold) {
      if (!criticalTimerActive) {
        criticalTimerActive = true;
        criticalStartMs = nowMs;
      } else if ((nowMs - criticalStartMs) >= cfg.criticalFlowConfirmationTimeMs) {
        transitionToState(
          CRITICAL_EXCESSIVE_FLOW,
          nowMs,
          "Critical excessive flow >= " + String(cfg.criticalFlowThreshold, 1) + " L/min confirmed"
        );
      }
    } else {
      criticalTimerActive = false;
    }
    applyOutputsForState();
    return;
  }

  // 1. Track continuous non-zero draw volume (resets only when flow stops completely)
  float activePulsesPerLiter = max(60.0f, cfg.calibrationFactor * 60.0f);
  if (currentPulses == 0 || flowRateLPM <= 0.0f) {
    continuousVolumeLiters = 0.0f;
  } else {
    continuousVolumeLiters += (float)currentPulses / activePulsesPerLiter;
  }

  // 2. Evaluate CRITICAL EXCESSIVE FLOW separately from low-flow suspicious conditions
  if (flowRateLPM >= cfg.criticalFlowThreshold) {
    lowFlowTimerActive = false;
    lowFlowStartMs = 0;
    suspiciousDurationSec = 0;
    episodeCountedForCurrentStreak = false;

    if (!criticalTimerActive) {
      criticalTimerActive = true;
      criticalStartMs = nowMs;
    }

    if ((nowMs - criticalStartMs) >= cfg.criticalFlowConfirmationTimeMs) {
      transitionToState(
        CRITICAL_EXCESSIVE_FLOW,
        nowMs,
        "Excessive flow >= " + String(cfg.criticalFlowThreshold, 1) + " L/min confirmed for " +
          String(cfg.criticalFlowConfirmationTimeMs / 1000.0f, 1) + "s"
      );
      return;
    }
  } else {
    criticalTimerActive = false;
    criticalStartMs = 0;
  }

  // 3. Evaluate Leak Range (5.0 - 10.0 L/min) + Constancy Check + 7s Confirmation
  bool inLeakRange = (currentPulses > 0 && flowRateLPM >= cfg.minLeakFlowThreshold && flowRateLPM <= cfg.normalFlowThreshold);

  if (inLeakRange) {
    if (!lowFlowTimerActive) {
      lowFlowTimerActive = true;
      lowFlowStartMs = nowMs;
      lowFlowAccumulatedMs = elapsedMs;
      suspiciousMinFlow = flowRateLPM;
      suspiciousMaxFlow = flowRateLPM;
      prevSuspiciousFlow = flowRateLPM;
      flowConstantValid = true;
      episodeCountedForCurrentStreak = false;
    } else {
      float stepDelta = fabsf(flowRateLPM - prevSuspiciousFlow);
      float candMin = min(suspiciousMinFlow, flowRateLPM);
      float candMax = max(suspiciousMaxFlow, flowRateLPM);

      if (stepDelta > FLOW_CONSTANCY_MAX_STEP || (candMax - candMin) > FLOW_CONSTANCY_MAX_SPREAD) {
        // Graph is NOT constant during suspicious flow -> do NOT consider as leak; re-anchor fresh window
        flowConstantValid = false;
        lowFlowStartMs = nowMs;
        lowFlowAccumulatedMs = elapsedMs;
        suspiciousMinFlow = flowRateLPM;
        suspiciousMaxFlow = flowRateLPM;
        prevSuspiciousFlow = flowRateLPM;
        continuousVolumeLiters = (float)currentPulses / activePulsesPerLiter;
        suspiciousDurationSec = 0;
        episodeCountedForCurrentStreak = false;
        transitionToState(
          NORMAL,
          nowMs,
          "Flow not constant in " + String(cfg.minLeakFlowThreshold, 1) + "-" + String(cfg.normalFlowThreshold, 1) + " L/min band (leak rejected)"
        );
        return;
      }

      flowConstantValid = true;
      suspiciousMinFlow = candMin;
      suspiciousMaxFlow = candMax;
      prevSuspiciousFlow = flowRateLPM;
      lowFlowAccumulatedMs += elapsedMs;
    }

    unsigned long lowElapsedMs = lowFlowAccumulatedMs;
    suspiciousDurationSec = lowElapsedMs / 1000UL;

    if (lowElapsedMs >= cfg.lowFlowConfirmationTimeMs && !episodeCountedForCurrentStreak) {
      episodeCountedForCurrentStreak = true;
      recordSuspiciousEpisode(nowMs);
    }

    uint8_t recentSuspiciousCount = countRecentSuspiciousEpisodes(nowMs);

    // Confirm leakage ONLY after full LEAK_CONFIRMATION_TIME (7s) of constant flow in 5-10 L/min (or repeated constant cycles)
    bool confirmedByDuration = (lowElapsedMs >= cfg.leakConfirmationTimeMs);
    bool confirmedByVolume   = (lowElapsedMs >= cfg.leakConfirmationTimeMs && continuousVolumeLiters >= cfg.flowVolumeThreshold);
    bool confirmedByPattern  = (recentSuspiciousCount >= cfg.suspiciousPatternCycles && lowElapsedMs >= cfg.lowFlowConfirmationTimeMs);

    if (confirmedByDuration || confirmedByVolume || confirmedByPattern) {
      String reason = confirmedByPattern
        ? (String(recentSuspiciousCount) + " repeated constant suspicious patterns in leak band")
        : ("Constant flow in " + String(cfg.minLeakFlowThreshold, 1) + "-" + String(cfg.normalFlowThreshold, 1) +
           " L/min persisted >= " + String(cfg.leakConfirmationTimeMs / 1000UL) + "s");
      transitionToState(LEAKAGE_CONFIRMED, nowMs, reason);
    } else if (lowElapsedMs >= cfg.lowFlowConfirmationTimeMs) {
      transitionToState(
        SUSPICIOUS_LOW_FLOW,
        nowMs,
        "Steady flow in " + String(cfg.minLeakFlowThreshold, 1) + "-" + String(cfg.normalFlowThreshold, 1) +
          " L/min for " + String(suspiciousDurationSec) + "s / " + String(cfg.leakConfirmationTimeMs / 1000UL) + "s"
      );
    } else {
      transitionToState(NORMAL, nowMs, "Short draw in leak band (" + String(suspiciousDurationSec) + "s < " + String(cfg.lowFlowConfirmationTimeMs / 1000UL) + "s)");
    }
  } else {
    // Flow is outside 5.0-10.0 L/min (either < 5.0 idle/residual or > 10.0 normal draw)
    resetAbnormalTimers();
    transitionToState(
      NORMAL,
      nowMs,
      flowRateLPM == 0.0f
        ? "No water flow (idle)"
        : (flowRateLPM < cfg.minLeakFlowThreshold
            ? "Flow below " + String(cfg.minLeakFlowThreshold, 1) + " L/min leak range"
            : "Flow within normal limits (> " + String(cfg.normalFlowThreshold, 1) + " L/min)")
    );
  }
}

// ============================================================================
// 9. SERIAL JSON TELEMETRY (STRICTLY VALID JSON ONLY)
// ============================================================================
void emitSerialTelemetry(unsigned long currentPulses, unsigned long nowMs) {
  JsonDocument doc;
  doc["pulses"] = currentPulses;
  doc["flow_lpm"] = round(flowRateLPM * 100.0f) / 100.0f;
  doc["total_liters"] = round(totalLiters * 1000.0f) / 1000.0f;
  doc["flow_volume_threshold"] = cfg.flowVolumeThreshold;
  doc["condition"] = stateToString(currentState);
  doc["valve"] = valveOpen ? "OPEN" : "CLOSED";
  doc["buzzer"] = buzzerActive;
  doc["green_led"] = greenLedOn;
  doc["red_led"] = redLedOn;
  doc["suspicious_duration"] = suspiciousDurationSec;
  doc["buzzer_remaining_ms"] = getBuzzerRemainingMs(nowMs);

  serializeJson(doc, Serial);
  Serial.println();
}

// ============================================================================
// 10. HTTP API HANDLERS & LITTLEFS STATIC SERVER
// ============================================================================
void setCorsHeaders() {
  server.sendHeader("Access-Control-Allow-Origin", "*");
  server.sendHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  server.sendHeader("Access-Control-Allow-Headers", "Content-Type, Accept");
}

void recordHistorySnapshot(uint32_t uptimeSec) {
  historyBuf[historyHead] = {
    uptimeSec,
    flowRateLPM,
    totalLiters,
    (currentState == LEAKAGE_CONFIRMED),
    valveOpen,
    String(stateToString(currentState))
  };
  historyHead = (historyHead + 1) % MAX_HISTORY;
  if (historyCount < MAX_HISTORY) historyCount++;
}

void writeConfigToJson(JsonObject obj) {
  obj["flowVolumeThreshold"] = cfg.flowVolumeThreshold;
  obj["lowFlowConfirmationSec"] = cfg.lowFlowConfirmationTimeMs / 1000UL;
  obj["buzzerDurationSec"] = cfg.buzzerDurationMs / 1000UL;
  obj["criticalFlowThreshold"] = cfg.criticalFlowThreshold;
  obj["criticalFlowConfirmationSec"] = cfg.criticalFlowConfirmationTimeMs / 1000UL;
  obj["sensorSampleIntervalMs"] = cfg.sensorSampleIntervalMs;
  obj["leakConfirmationSec"] = cfg.leakConfirmationTimeMs / 1000UL;
  obj["minLeakFlowThreshold"] = cfg.minLeakFlowThreshold;
  obj["normalFlowThreshold"] = cfg.normalFlowThreshold;
  obj["suspiciousPatternCycles"] = cfg.suspiciousPatternCycles;
  obj["patternWindowSec"] = cfg.patternWindowTimeMs / 1000UL;
  obj["calibrationFactor"] = cfg.calibrationFactor;
}

void handleApiStatus() {
  setCorsHeaders();
  unsigned long nowMs = millis();
  uint32_t nowSec = nowMs / 1000UL;

  JsonDocument doc;
  doc["flowRate"] = round(flowRateLPM * 100.0f) / 100.0f;
  doc["totalLitres"] = round(totalLiters * 1000.0f) / 1000.0f;
  doc["flowVolumeThreshold"] = cfg.flowVolumeThreshold;
  doc["status"] = stateToString(currentState);
  doc["state"] = stateToString(currentState);
  doc["suspiciousFlow"] = (currentState == SUSPICIOUS_LOW_FLOW);
  doc["leakage"] = (currentState == LEAKAGE_CONFIRMED);
  doc["criticalAlert"] = (currentState == CRITICAL_EXCESSIVE_FLOW);
  doc["suspiciousDuration"] = suspiciousDurationSec;
  doc["abnormalEpisodes"] = countRecentSuspiciousEpisodes(nowMs);
  doc["abnormalVolumeLiters"] = round(continuousVolumeLiters * 1000.0f) / 1000.0f;
  doc["flowConstant"] = flowConstantValid;
  doc["patternReason"] = faultReason;
  doc["greenLedOn"] = greenLedOn;
  doc["redLedOn"] = redLedOn;
  doc["ledOn"] = redLedOn;
  doc["buzzerOn"] = buzzerActive;
  doc["buzzerRemainingMs"] = getBuzzerRemainingMs(nowMs);
  doc["valveOpen"] = valveOpen;
  doc["autoClosed"] = (currentState == LEAKAGE_CONFIRMED || currentState == CRITICAL_EXCESSIVE_FLOW);
  doc["autoCloseReason"] = (currentState == LEAKAGE_CONFIRMED || currentState == CRITICAL_EXCESSIVE_FLOW) ? faultReason : "";
  doc["criticalThreshold"] = cfg.criticalFlowThreshold;
  doc["wifiConnected"] = true;
  doc["uptime"] = nowSec;
  doc["ssid"] = AP_SSID;
  doc["ip"] = WiFi.softAPIP().toString();
  writeConfigToJson(doc["config"].to<JsonObject>());

  String out;
  serializeJson(doc, out);
  server.send(200, "application/json", out);
}

void handleApiConfigGet() {
  setCorsHeaders();
  JsonDocument doc;
  writeConfigToJson(doc.to<JsonObject>());
  String out;
  serializeJson(doc, out);
  server.send(200, "application/json", out);
}

void handleApiConfigPost() {
  setCorsHeaders();
  if (!server.hasArg("plain")) {
    server.send(400, "application/json", "{\"success\":false,\"message\":\"Missing JSON body\"}");
    return;
  }

  JsonDocument req;
  if (deserializeJson(req, server.arg("plain"))) {
    server.send(400, "application/json", "{\"success\":false,\"message\":\"Invalid JSON payload\"}");
    return;
  }

  if (req["flowVolumeThreshold"].is<float>() || req["flowVolumeThreshold"].is<int>()) {
    cfg.flowVolumeThreshold = constrain(req["flowVolumeThreshold"].as<float>(), 0.05f, 500.0f);
  }
  if (req["lowFlowConfirmationSec"].is<int>()) {
    cfg.lowFlowConfirmationTimeMs = (unsigned long)constrain(req["lowFlowConfirmationSec"].as<int>(), 1, 300) * 1000UL;
  }
  if (req["buzzerDurationSec"].is<int>()) {
    cfg.buzzerDurationMs = (unsigned long)constrain(req["buzzerDurationSec"].as<int>(), 1, 30) * 1000UL;
  }
  if (req["criticalFlowThreshold"].is<float>() || req["criticalFlowThreshold"].is<int>()) {
    cfg.criticalFlowThreshold = constrain(req["criticalFlowThreshold"].as<float>(), 5.0f, 100.0f);
  }
  if (req["criticalFlowConfirmationSec"].is<int>()) {
    cfg.criticalFlowConfirmationTimeMs = (unsigned long)constrain(req["criticalFlowConfirmationSec"].as<int>(), 1, 60) * 1000UL;
  }
  if (req["sensorSampleIntervalMs"].is<int>()) {
    cfg.sensorSampleIntervalMs = (unsigned long)constrain(req["sensorSampleIntervalMs"].as<int>(), 250, 5000);
  }
  if (req["leakConfirmationSec"].is<int>()) {
    cfg.leakConfirmationTimeMs = (unsigned long)constrain(req["leakConfirmationSec"].as<int>(), 2, 3600) * 1000UL;
  }
  if (req["minLeakFlowThreshold"].is<float>() || req["minLeakFlowThreshold"].is<int>()) {
    cfg.minLeakFlowThreshold = constrain(req["minLeakFlowThreshold"].as<float>(), 0.1f, 20.0f);
  }
  if (req["normalFlowThreshold"].is<float>() || req["normalFlowThreshold"].is<int>()) {
    cfg.normalFlowThreshold = constrain(req["normalFlowThreshold"].as<float>(), cfg.minLeakFlowThreshold + 0.5f, 24.0f);
  }
  if (req["suspiciousPatternCycles"].is<int>()) {
    cfg.suspiciousPatternCycles = (uint8_t)constrain(req["suspiciousPatternCycles"].as<int>(), 2, 20);
  }
  if (req["patternWindowSec"].is<int>()) {
    cfg.patternWindowTimeMs = (unsigned long)constrain(req["patternWindowSec"].as<int>(), 20, 1800) * 1000UL;
  }
  if (req["calibrationFactor"].is<float>() || req["calibrationFactor"].is<int>()) {
    cfg.calibrationFactor = constrain(req["calibrationFactor"].as<float>(), 1.0f, 60.0f);
  }

  saveConfig();

  JsonDocument res;
  res["success"] = true;
  res["message"] = "ESP32 thresholds and timings updated";
  writeConfigToJson(res["config"].to<JsonObject>());
  String out;
  serializeJson(res, out);
  server.send(200, "application/json", out);
}

void handleApiValve() {
  setCorsHeaders();
  if (!server.hasArg("plain")) {
    server.send(400, "application/json", "{\"success\":false,\"message\":\"Missing JSON body\"}");
    return;
  }

  JsonDocument req;
  if (deserializeJson(req, server.arg("plain"))) {
    server.send(400, "application/json", "{\"success\":false,\"message\":\"Invalid JSON payload\"}");
    return;
  }

  String cmd = req["command"] | "";
  cmd.toUpperCase();

  if (cmd == "OPEN") {
    // Manual reset & open valve: clear latched fault and timers cleanly
    manualValveClosed = false;
    continuousVolumeLiters = 0.0f;
    resetAbnormalTimers();
    episodeCount = 0;
    episodeHead = 0;
    stopBuzzerAlarm();
    currentState = NORMAL;
    faultReason = "Manual valve OPEN / fault reset";
    applyOutputsForState();
  } else if (cmd == "CLOSE") {
    manualValveClosed = true;
    setValveState(false);
  } else {
    server.send(400, "application/json", "{\"success\":false,\"message\":\"Command must be OPEN or CLOSE\"}");
    return;
  }

  JsonDocument res;
  res["success"] = true;
  res["command"] = cmd;
  res["valveOpen"] = valveOpen;
  res["state"] = stateToString(currentState);
  res["message"] = String("Solenoid valve ") + (valveOpen ? "OPEN" : "CLOSED") + " confirmed by ESP32";

  String out;
  serializeJson(res, out);
  server.send(200, "application/json", out);
}

void handleApiHistory() {
  setCorsHeaders();
  JsonDocument doc;
  JsonArray arr = doc["readings"].to<JsonArray>();

  size_t startIdx = (historyCount < MAX_HISTORY) ? 0 : historyHead;
  uint32_t nowSec = millis() / 1000UL;

  for (size_t i = 0; i < historyCount; i++) {
    size_t idx = (startIdx + i) % MAX_HISTORY;
    JsonObject obj = arr.add<JsonObject>();
    obj["timestamp"] = (nowSec >= historyBuf[idx].uptimeSec) ? (nowSec - historyBuf[idx].uptimeSec) : 0;
    obj["flowRate"] = round(historyBuf[idx].flowRate * 100.0f) / 100.0f;
    obj["totalLitres"] = round(historyBuf[idx].totalLitres * 1000.0f) / 1000.0f;
    obj["leakage"] = historyBuf[idx].leakage;
    obj["valveOpen"] = historyBuf[idx].valveOpen;
    obj["status"] = historyBuf[idx].status;
  }

  String out;
  serializeJson(doc, out);
  server.send(200, "application/json", out);
}

void handleApiTestLeds() {
  setCorsHeaders();
  startLedSelfTest(millis());
  server.send(200, "application/json", "{\"success\":true,\"message\":\"LED verification sweep started (Green -> Red -> Normal)\"}");
}

String getContentType(const String& path) {
  if (path.endsWith(".html")) return "text/html";
  if (path.endsWith(".css")) return "text/css";
  if (path.endsWith(".js")) return "application/javascript";
  if (path.endsWith(".svg")) return "image/svg+xml";
  if (path.endsWith(".json")) return "application/json";
  return "text/plain";
}

void handleStaticFile() {
  String path = server.uri();
  if (path == "/") path = "/index.html";
  if (LittleFS.exists(path)) {
    File f = LittleFS.open(path, "r");
    server.streamFile(f, getContentType(path));
    f.close();
  } else if (!path.startsWith("/api/") && !path.endsWith(".css") && !path.endsWith(".js") && !path.endsWith(".svg") && !path.endsWith(".json")) {
    // Captive portal redirect for phone/OS connectivity probes
    server.sendHeader("Location", "http://192.168.4.1/", true);
    server.send(302, "text/plain", "");
  } else {
    setCorsHeaders();
    server.send(404, "text/plain", "Not Found on ESP32 LittleFS");
  }
}

// ============================================================================
// 11. SETUP
// ============================================================================
void setup() {
  Serial.begin(115200);

  loadConfig();

  pinMode(FLOW_SENSOR_PIN, INPUT);
  pinMode(RELAY_PIN, OUTPUT);
  pinMode(BUZZER_PIN, OUTPUT);
  pinMode(GREEN_LED_PIN, OUTPUT);
  pinMode(RED_LED_PIN, OUTPUT);

  stopBuzzerAlarm();
  currentState = NORMAL;
  applyOutputsForState();

  attachInterrupt(digitalPinToInterrupt(FLOW_SENSOR_PIN), pulseCounter, RISING);

  bool fsMounted = LittleFS.begin(true);

  WiFi.mode(WIFI_AP);
  WiFi.softAP(AP_SSID, AP_PASS);
  WiFi.softAPConfig(localIP, gateway, subnet);
  dnsServer.start(53, "*", localIP);

  server.on("/", HTTP_GET, handleStaticFile);
  server.on("/index.html", HTTP_GET, handleStaticFile);
  server.on("/api/status", HTTP_GET, handleApiStatus);
  server.on("/api/valve", HTTP_POST, handleApiValve);
  server.on("/api/history", HTTP_GET, handleApiHistory);
  server.on("/api/config", HTTP_GET, handleApiConfigGet);
  server.on("/api/config", HTTP_POST, handleApiConfigPost);
  server.on("/api/test-leds", HTTP_POST, handleApiTestLeds);
  server.on("/api/status", HTTP_OPTIONS, []() { setCorsHeaders(); server.send(204); });
  server.on("/api/valve", HTTP_OPTIONS, []() { setCorsHeaders(); server.send(204); });
  server.on("/api/history", HTTP_OPTIONS, []() { setCorsHeaders(); server.send(204); });
  server.on("/api/config", HTTP_OPTIONS, []() { setCorsHeaders(); server.send(204); });
  server.on("/api/test-leds", HTTP_OPTIONS, []() { setCorsHeaders(); server.send(204); });
  server.onNotFound(handleStaticFile);
  server.begin();

  lastSampleMs = millis();
  lastHistorySaveMs = lastSampleMs;
  startLedSelfTest(lastSampleMs);

  JsonDocument initDoc;
  initDoc["event"] = "AQUAMETRICS_INITIALIZED";
  initDoc["baud"] = 115200;
  initDoc["ssid"] = AP_SSID;
  initDoc["ip"] = WiFi.softAPIP().toString();
  initDoc["littlefs"] = fsMounted;
  initDoc["flow_volume_threshold"] = cfg.flowVolumeThreshold;
  serializeJson(initDoc, Serial);
  Serial.println();
}

// ============================================================================
// 12. MAIN LOOP (NON-BLOCKING)
// ============================================================================
void loop() {
  unsigned long nowMs = millis();

  // Always update non-blocking LED self-test, suspicious blink, buzzer timer, captive portal DNS & HTTP server
  updateLedSelfTest(nowMs);
  updateSuspiciousLedBlink(nowMs);
  updateBuzzerTimer(nowMs);
  dnsServer.processNextRequest();
  server.handleClient();

  unsigned long elapsedMs = nowMs - lastSampleMs;
  if (elapsedMs >= cfg.sensorSampleIntervalMs) {
    // Critical section to safely copy & reset volatile ISR counter
    unsigned long currentPulses = 0;
    portENTER_CRITICAL(&pulseMux);
    currentPulses = pulseCount;
    pulseCount = 0;
    portEXIT_CRITICAL(&pulseMux);

    lastSampleMs = nowMs;
    totalPulses += currentPulses;

    // Flow rate (L/min) & total consumption (Litres)
    // Scale pulses/sec by cfg.calibrationFactor (22.5 Hz/L/min air-calibrated default; 7.5 Hz/L/min for water)
    float activePulsesPerLiter = max(60.0f, cfg.calibrationFactor * 60.0f);
    flowRateLPM = (currentPulses * 1000.0f) / (cfg.calibrationFactor * (float)elapsedMs);
    totalLiters += (float)currentPulses / activePulsesPerLiter;

    evaluateStateMachine(currentPulses, elapsedMs, nowMs);

    if (nowMs - lastHistorySaveMs >= 10000UL) {
      lastHistorySaveMs = nowMs;
      recordHistorySnapshot(nowMs / 1000UL);
    }

    emitSerialTelemetry(currentPulses, nowMs);
  }
}
