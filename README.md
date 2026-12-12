# AquaMetrics – Offline Smart Water Monitoring Dashboard

**Edge-Intelligent Water Flow Analytics and Autonomous Leak Detection and Containment System**

AquaMetrics is a 100% offline, standalone IoT web dashboard engineered for direct local Wi-Fi communication with an **ESP32 DevKit V1**. It requires **zero internet access, zero cloud services, and zero external CDNs or libraries**.

---

## 1. System Architecture

```text
YF-S201 Flow Sensor (GPIO 23) ──▶ ESP32 DevKit V1 (Edge Classification & Safety)
                                        │
                                        ├──▶ 5V Relay + 12V NC Solenoid Valve (GPIO 26)
                                        ├──▶ Leakage Warning LED (GPIO 27)
                                        ├──▶ Active Buzzer (GPIO 25)
                                        │
                                        ▼
                            Local Wi-Fi Access Point
                         SSID: AquaMetrics | IP: 192.168.4.1
                                        │
                                HTTP JSON REST API
                                        │
                                        ▼
                        AquaMetrics Offline Web Dashboard
                     (Browser IndexedDB / localStorage Persistence)
```

- **All sensor math, leakage classification, and critical burst shutoff run locally on the ESP32.**
- The dashboard polls the ESP32 every **1 second**, displays real-time analytics, records historical consumption locally in the browser, raises visual leakage alerts, and sends authorized manual valve commands (`OPEN` / `CLOSE`).

---

## 2. Project Structure

```text
AquaMetrics/
├── index.html                   # Main responsive SCADA-inspired dashboard
├── manifest.json                # Local PWA manifest
├── css/
│   └── style.css                # Dark charcoal/graphite frosted glass theme
├── js/
│   ├── app.js                   # Main controller, polling, alerts, valve control
│   ├── api.js                   # ESP32 HTTP API client & flow classification helper
│   ├── charts.js                # Custom zero-dependency HTML5 Canvas chart engine
│   ├── history.js               # IndexedDB + localStorage persistence & CSV export
│   └── demo.js                  # Isolated Demo Mode telemetry simulator
├── assets/
│   └── logo.svg                 # AquaMetrics vector logo & favicon
├── esp32/
│   └── AquaMetrics_ESP32/
│       ├── AquaMetrics_ESP32.ino # Compatible ESP32 Arduino firmware (LittleFS + HTTP API)
│       └── data/                 # Staged dashboard static files for LittleFS upload
├── tests/
│   └── mock-esp32-server.js     # Local Node.js mock ESP32 server for offline testing
└── README.md
```

---

## 3. Hardware Wiring (ESP32 DevKit V1)

| Component | ESP32 Pin | Notes |
| :--- | :--- | :--- |
| **YF-S201 Signal (Yellow)** | `GPIO 23` | Hardware interrupt (`RISING`) via 10k/20k 3.3V divider |
| **YF-S201 VCC / GND** | `5V (VIN)` / `GND` | Standard Hall-effect supply |
| **5V Relay IN (Solenoid)** | `GPIO 26` | Active-LOW relay controlling 12V Normally-Closed Solenoid Valve |
| **Active Buzzer (+)** | `GPIO 27` | Audible alert on low-flow / critical burst |
| **Green LED (220Ω)** | `GPIO 18` | Normal / No Flow indicator |
| **Red LED (220Ω)** | `GPIO 19` | Leakage warning / Critical burst indicator |

---

## 4. Flow Classifications & Safety Logic

The ESP32 and dashboard enforce the exact three operating classifications:

1. **Condition 1 — `flowRate == 0 L/min`**
   - Status: `NO WATER FLOW`
   - LED: `OFF` | Buzzer: `OFF`
   - Dashboard: Neutral status indicator, no leakage warning.
2. **Condition 2 — `0 < flowRate < 1 L/min`**
   - Status: `LOW FLOW - CHECK FOR LEAKAGE`
   - LED: `ON` | Buzzer: `ON`
   - Dashboard: Prominent amber `"POSSIBLE LEAKAGE DETECTED"` warning, logs timestamped warning locally. **Does NOT automatically close the valve.**
3. **Condition 3 — `flowRate >= 1 L/min`**
   - Status: `NORMAL FLOW`
   - LED: `OFF` | Buzzer: `OFF`
   - Dashboard: Green healthy status indicator, no leakage warning.

### Autonomous Critical Burst Protection
Separate from the 3 basic flow classifications, the ESP32 monitors for catastrophic pipe bursts (e.g. `>= 25.0 L/min` sustained). When triggered, the ESP32 autonomously closes the solenoid valve and reports `criticalAlert: true`, `autoClosed: true`, `criticalThreshold`, and `autoCloseReason` to the dashboard.

---

## 5. ESP32 HTTP API Documentation

Default Base URL: `http://192.168.4.1`

### `GET /api/status`
Returns current sensor telemetry and hardware state in JSON format.

```json
{
  "flowRate": 0.65,
  "totalLitres": 125.40,
  "status": "LOW FLOW - CHECK FOR LEAKAGE",
  "leakage": true,
  "ledOn": true,
  "buzzerOn": true,
  "valveOpen": true,
  "wifiConnected": true,
  "uptime": 3600,
  "criticalAlert": false,
  "criticalThreshold": 25.0,
  "autoClosed": false,
  "autoCloseReason": ""
}
```

### `POST /api/valve`
Sends an authorized manual valve control command.

Request Body:
```json
{
  "command": "CLOSE"
}
```
*(Allowed values: `"OPEN"` or `"CLOSE"`)*

Response Body:
```json
{
  "success": true,
  "command": "CLOSE",
  "valveOpen": false,
  "message": "Solenoid valve CLOSED confirmed by ESP32"
}
```
> The dashboard waits for explicit ESP32 confirmation before updating the valve UI and requires a confirmation dialog before closing.

### `GET /api/history`
Returns locally buffered ESP32 consumption snapshots.

```json
{
  "readings": [
    {
      "timestamp": 30,
      "flowRate": 4.85,
      "totalLitres": 124.90,
      "leakage": false,
      "valveOpen": true,
      "status": "NORMAL FLOW"
    }
  ]
}
```

---

## 6. Installation & ESP32 Setup

1. Install **Arduino IDE** with the **ESP32 Board Package** and **ArduinoJson** library.
2. Open `esp32/AquaMetrics_ESP32/AquaMetrics_ESP32.ino` and flash it to your **ESP32 DevKit V1**.
3. Upload the dashboard static files already staged in `esp32/AquaMetrics_ESP32/data/` (`index.html`, `manifest.json`, `css/`, `js/`, `assets/`) to the ESP32 **LittleFS** filesystem.
4. Power on the ESP32. It starts the `AquaMetrics` Wi-Fi Access Point automatically.

---

## 7. Connecting from a Laptop or Phone (Offline)

1. Open Wi-Fi settings on your laptop or smartphone.
2. Connect to the local network:
   - **SSID:** `AquaMetrics`
   - **Password:** `AquaMetrics123`
3. *(If your device warns "No internet connection", choose **Stay connected / Keep Wi-Fi**.)*
4. Open any web browser and navigate to:
   ```text
   http://192.168.4.1
   ```
5. The AquaMetrics dashboard loads directly from the ESP32 and begins polling live telemetry every 1 second.
6. *(Optional)* You can also open `index.html` directly from your computer while connected to the `AquaMetrics` Wi-Fi; the dashboard targets `http://192.168.4.1` automatically (configurable via the **Settings** gear icon).

---

## 8. Testing Without Hardware (Demo Mode & Mock Server)

- **Built-in Demo Mode:** Click **Demo Mode: OFF** in the top navigation bar to activate simulated telemetry (`No Flow`, `Low Flow Leak`, `Normal Flow`, `Critical Burst Closure`, and `Connection Loss`). Demo data is strictly isolated and never mixed with real ESP32 data.
- **Local Mock ESP32 Server (Node.js):** Run `node tests/mock-esp32-server.js` to start a real HTTP server serving the dashboard and live `/api/status`, `/api/valve`, `/api/history` endpoints at `http://127.0.0.1:4173`.
