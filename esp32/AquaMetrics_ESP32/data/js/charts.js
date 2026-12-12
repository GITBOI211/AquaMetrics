/**
 * AquaMetrics Zero-Dependency HTML5 Canvas Chart Engine
 * Provides crisp Retina/HiDPI real-time line charts and historical bar charts
 * completely offline without external chart libraries.
 */
(function (global) {
  'use strict';

  function formatTimeShort(ts) {
    const d = new Date(ts);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    return `${hh}:${mm}:${ss}`;
  }

  class LiveFlowChart {
    constructor(canvas) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.points = []; // { timestamp, value }
      this.maxPoints = 60;
      this.minThresholdLpm = 5.0;
      this.thresholdLpm = 10.0;
      this.paused = false;
      this.hoverIndex = -1;
      this.animProgress = 1;
      this._rafId = null;

      this._bindEvents();
      this._resizeObserver = new ResizeObserver(() => this.render());
      this._resizeObserver.observe(this.canvas);
      this.render();
    }

    _bindEvents() {
      this.canvas.addEventListener('mousemove', (e) => {
        if (this.points.length === 0) return;
        const rect = this.canvas.getBoundingClientRect();
        const x = e.clientX - rect.left;
        const padLeft = 50;
        const padRight = 18;
        const plotW = Math.max(10, rect.width - padLeft - padRight);
        const rel = (x - padLeft) / plotW;
        if (rel < 0 || rel > 1) {
          this.hoverIndex = -1;
        } else if (this.points.length === 1) {
          this.hoverIndex = 0;
        } else {
          this.hoverIndex = Math.round(rel * (this.points.length - 1));
        }
        this.render();
      });

      this.canvas.addEventListener('mouseleave', () => {
        this.hoverIndex = -1;
        this.render();
      });
    }

    setPaused(paused) {
      this.paused = Boolean(paused);
    }

    setThreshold(lpm) {
      const next = Math.max(0.1, Number(lpm) || 10.0);
      if (this.thresholdLpm !== next) {
        this.thresholdLpm = next;
        this.render();
      }
    }

    setThresholdRange(minLpm, maxLpm) {
      const nextMin = Math.max(0.1, Number(minLpm) || 5.0);
      const nextMax = Math.max(nextMin + 0.5, Number(maxLpm) || 10.0);
      if (this.minThresholdLpm !== nextMin || this.thresholdLpm !== nextMax) {
        this.minThresholdLpm = nextMin;
        this.thresholdLpm = nextMax;
        this.render();
      }
    }

    addPoint(timestamp, flowRate) {
      if (this.paused) return;
      this.points.push({
        timestamp: timestamp || Date.now(),
        value: Math.max(0, Number(flowRate) || 0)
      });
      if (this.points.length > this.maxPoints) {
        this.points.shift();
      }
      this.render();
    }

    clear() {
      this.points = [];
      this.hoverIndex = -1;
      this.render();
    }

    render() {
      const rect = this.canvas.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return;

      const dpr = global.devicePixelRatio || 1;
      this.canvas.width = Math.round(rect.width * dpr);
      this.canvas.height = Math.round(rect.height * dpr);

      const ctx = this.ctx;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const w = rect.width;
      const h = rect.height;

      ctx.clearRect(0, 0, w, h);

      const pad = { top: 18, right: 18, bottom: 32, left: 50 };
      const plotW = Math.max(20, w - pad.left - pad.right);
      const plotH = Math.max(20, h - pad.top - pad.bottom);

      // Compute Y scale dynamically while keeping leak band clearly visible
      const maxVal = this.points.reduce((m, p) => Math.max(m, p.value), 0);
      const yMax = Math.max((this.thresholdLpm || 10.0) * 1.25, Math.ceil((maxVal * 1.2) * 2) / 2);

      const toX = (idx) => {
        if (this.points.length <= 1) return pad.left + plotW;
        return pad.left + (idx / (this.points.length - 1)) * plotW;
      };
      const toY = (val) => pad.top + plotH - (Math.min(val, yMax) / yMax) * plotH;

      // Horizontal grid lines
      const ticks = 4;
      ctx.font = '11px "SF Mono", Consolas, monospace';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';

      for (let i = 0; i <= ticks; i++) {
        const val = (yMax / ticks) * i;
        const y = toY(val);
        ctx.strokeStyle = 'rgba(24, 24, 27, 0.10)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(pad.left, y);
        ctx.lineTo(w - pad.right, y);
        ctx.stroke();

        ctx.fillStyle = '#52525b';
        ctx.fillText(val.toFixed(1), pad.left - 8, y);
      }

      // Dynamic Leak Range Band (minThresholdLpm .. thresholdLpm)
      const bandMin = this.minThresholdLpm || 5.0;
      const bandMax = this.thresholdLpm || 10.0;
      const minY = toY(bandMin);
      const maxY = toY(bandMax);
      ctx.save();
      ctx.fillStyle = 'rgba(143, 98, 36, 0.09)';
      ctx.fillRect(pad.left, maxY, w - pad.left - pad.right, Math.max(2, minY - maxY));
      ctx.setLineDash([5, 5]);
      ctx.strokeStyle = '#8f6224';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(pad.left, maxY);
      ctx.lineTo(w - pad.right, maxY);
      ctx.moveTo(pad.left, minY);
      ctx.lineTo(w - pad.right, minY);
      ctx.stroke();
      ctx.restore();

      ctx.fillStyle = '#8f6224';
      ctx.textAlign = 'left';
      ctx.font = 'bold 10px -apple-system, BlinkMacSystemFont, sans-serif';
      ctx.fillText(`${bandMin.toFixed(1)}-${bandMax.toFixed(1)} L/min leak range`, pad.left + 6, maxY - 8);

      if (this.points.length === 0) {
        ctx.fillStyle = '#71717a';
        ctx.textAlign = 'center';
        ctx.font = '13px -apple-system, BlinkMacSystemFont, sans-serif';
        ctx.fillText('Waiting for live ESP32 flow telemetry...', w / 2, h / 2);
        return;
      }

      // X-axis time labels (first, middle, last)
      ctx.fillStyle = '#52525b';
      ctx.font = '10px "SF Mono", Consolas, monospace';
      ctx.textBaseline = 'top';
      const labelIndices = this.points.length >= 3
        ? [0, Math.floor((this.points.length - 1) / 2), this.points.length - 1]
        : [0];

      labelIndices.forEach((idx, pos) => {
        const x = toX(idx);
        ctx.textAlign = pos === 0 ? 'left' : (pos === labelIndices.length - 1 ? 'right' : 'center');
        ctx.fillText(formatTimeShort(this.points[idx].timestamp), x, pad.top + plotH + 10);
      });

      // Flat muted area fill under line
      if (this.points.length >= 2) {
        ctx.beginPath();
        ctx.moveTo(toX(0), pad.top + plotH);
        for (let i = 0; i < this.points.length; i++) {
          ctx.lineTo(toX(i), toY(this.points[i].value));
        }
        ctx.lineTo(toX(this.points.length - 1), pad.top + plotH);
        ctx.closePath();
        ctx.fillStyle = 'rgba(63, 94, 115, 0.14)';
        ctx.fill();

        // Crisp architectural stroke
        ctx.beginPath();
        for (let i = 0; i < this.points.length; i++) {
          const x = toX(i);
          const y = toY(this.points[i].value);
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.strokeStyle = '#2d4657';
        ctx.lineWidth = 2.5;
        ctx.lineJoin = 'miter';
        ctx.lineCap = 'square';
        ctx.stroke();
      }

      // Latest data point indicator
      const lastIdx = this.points.length - 1;
      const lx = toX(lastIdx);
      const ly = toY(this.points[lastIdx].value);
      const lv = this.points[lastIdx].value;
      const inBand = lv >= (this.minThresholdLpm || 5.0) && lv <= (this.thresholdLpm || 10.0);
      const pointColor = lv === 0 ? '#71717a' : (inBand ? '#8f6224' : '#386149');

      ctx.beginPath();
      ctx.arc(lx, ly, 4.5, 0, Math.PI * 2);
      ctx.fillStyle = pointColor;
      ctx.fill();
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = '#18181b';
      ctx.stroke();

      // Hover crosshair + neobrutalist tooltip
      if (this.hoverIndex >= 0 && this.hoverIndex < this.points.length) {
        const hp = this.points[this.hoverIndex];
        const hx = toX(this.hoverIndex);
        const hy = toY(hp.value);

        ctx.strokeStyle = 'rgba(24, 24, 27, 0.35)';
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.moveTo(hx, pad.top);
        ctx.lineTo(hx, pad.top + plotH);
        ctx.stroke();

        ctx.beginPath();
        ctx.arc(hx, hy, 4.5, 0, Math.PI * 2);
        ctx.fillStyle = '#fcfbf7';
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = '#18181b';
        ctx.stroke();

        const tipText = `${formatTimeShort(hp.timestamp)} • ${hp.value.toFixed(2)} L/min`;
        ctx.font = 'bold 11px "SF Mono", Consolas, monospace';
        const tipW = ctx.measureText(tipText).width + 16;
        const tipH = 24;
        const tipX = Math.min(Math.max(pad.left, hx - tipW / 2), w - pad.right - tipW);
        const tipY = Math.max(4, hy - tipH - 10);

        ctx.fillStyle = '#18181b';
        ctx.fillRect(tipX + 2, tipY + 2, tipW, tipH);

        ctx.fillStyle = '#fcfbf7';
        ctx.strokeStyle = '#18181b';
        ctx.lineWidth = 1.5;
        ctx.fillRect(tipX, tipY, tipW, tipH);
        ctx.strokeRect(tipX, tipY, tipW, tipH);

        ctx.fillStyle = '#18181b';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(tipText, tipX + tipW / 2, tipY + tipH / 2);
      }
    }
  }

  class ConsumptionHistoryChart {
    constructor(canvas) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.items = []; // { label, value }
      this.unit = 'L';
      this.hoverIndex = -1;

      this._bindEvents();
      this._resizeObserver = new ResizeObserver(() => this.render());
      this._resizeObserver.observe(this.canvas);
      this.render();
    }

    _bindEvents() {
      this.canvas.addEventListener('mousemove', (e) => {
        if (this.items.length === 0) return;
        const rect = this.canvas.getBoundingClientRect();
        const x = e.clientX - rect.left;
        const padLeft = 50;
        const padRight = 16;
        const plotW = Math.max(10, rect.width - padLeft - padRight);
        const rel = (x - padLeft) / plotW;
        if (rel < 0 || rel > 1) {
          this.hoverIndex = -1;
        } else {
          this.hoverIndex = Math.min(this.items.length - 1, Math.floor(rel * this.items.length));
        }
        this.render();
      });

      this.canvas.addEventListener('mouseleave', () => {
        this.hoverIndex = -1;
        this.render();
      });
    }

    setData(items, unit) {
      this.items = Array.isArray(items) ? items : [];
      this.unit = unit || 'L';
      this.hoverIndex = -1;
      this.render();
    }

    render() {
      const rect = this.canvas.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return;

      const dpr = global.devicePixelRatio || 1;
      this.canvas.width = Math.round(rect.width * dpr);
      this.canvas.height = Math.round(rect.height * dpr);

      const ctx = this.ctx;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const w = rect.width;
      const h = rect.height;

      ctx.clearRect(0, 0, w, h);

      const pad = { top: 18, right: 16, bottom: 32, left: 50 };
      const plotW = Math.max(20, w - pad.left - pad.right);
      const plotH = Math.max(20, h - pad.top - pad.bottom);

      if (this.items.length === 0) {
        ctx.fillStyle = '#71717a';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.font = '13px -apple-system, BlinkMacSystemFont, sans-serif';
        ctx.fillText('No local consumption history recorded for this interval yet.', w / 2, h / 2);
        return;
      }

      const maxVal = Math.max(1.0, this.items.reduce((m, d) => Math.max(m, d.value), 0) * 1.15);
      const ticks = 4;

      ctx.font = '11px "SF Mono", Consolas, monospace';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';

      for (let i = 0; i <= ticks; i++) {
        const val = (maxVal / ticks) * i;
        const y = pad.top + plotH - (val / maxVal) * plotH;
        ctx.strokeStyle = 'rgba(24, 24, 27, 0.10)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(pad.left, y);
        ctx.lineTo(w - pad.right, y);
        ctx.stroke();

        ctx.fillStyle = '#52525b';
        ctx.fillText(val.toFixed(1), pad.left - 8, y);
      }

      const slotW = plotW / this.items.length;
      const barW = Math.min(38, Math.max(6, slotW * 0.58));

      this.items.forEach((item, idx) => {
        const barH = Math.max(2, (item.value / maxVal) * plotH);
        const x = pad.left + idx * slotW + (slotW - barW) / 2;
        const y = pad.top + plotH - barH;
        const isHovered = idx === this.hoverIndex;

        ctx.fillStyle = isHovered ? '#3f5e73' : '#9eb3c2';
        ctx.fillRect(x, y, barW, barH);
        ctx.strokeStyle = '#18181b';
        ctx.lineWidth = 1.5;
        ctx.strokeRect(x, y, barW, barH);

        // Draw labels selectively if dense
        const step = this.items.length > 12 ? Math.ceil(this.items.length / 8) : 1;
        if (idx % step === 0 || idx === this.items.length - 1) {
          ctx.fillStyle = '#4a4a52';
          ctx.font = '10px "SF Mono", Consolas, monospace';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'top';
          ctx.fillText(item.label, pad.left + idx * slotW + slotW / 2, pad.top + plotH + 8);
        }
      });

      if (this.hoverIndex >= 0 && this.hoverIndex < this.items.length) {
        const item = this.items[this.hoverIndex];
        const centerX = pad.left + this.hoverIndex * slotW + slotW / 2;
        const tipText = `${item.label}: ${item.value.toFixed(2)} ${this.unit}`;
        ctx.font = 'bold 11px "SF Mono", Consolas, monospace';
        const tipW = ctx.measureText(tipText).width + 16;
        const tipX = Math.min(Math.max(pad.left, centerX - tipW / 2), w - pad.right - tipW);

        ctx.fillStyle = '#18181b';
        ctx.fillRect(tipX + 2, 8, tipW, 24);

        ctx.fillStyle = '#fcfbf7';
        ctx.strokeStyle = '#18181b';
        ctx.lineWidth = 1.5;
        ctx.fillRect(tipX, 6, tipW, 24);
        ctx.strokeRect(tipX, 6, tipW, 24);

        ctx.fillStyle = '#18181b';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(tipText, tipX + tipW / 2, 18);
      }
    }
  }

  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  function roundRectTop(ctx, x, y, w, h, r) {
    const rad = Math.min(r, w / 2, h);
    ctx.beginPath();
    ctx.moveTo(x, y + h);
    ctx.lineTo(x, y + rad);
    ctx.arcTo(x, y, x + rad, y, rad);
    ctx.arcTo(x + w, y, x + w, y + rad, rad);
    ctx.lineTo(x + w, y + h);
    ctx.closePath();
  }

  global.AquaCharts = {
    LiveFlowChart,
    ConsumptionHistoryChart
  };
})(window);
