/* ============================================================
   charts.js —— 轻量 Canvas 图表引擎
   时序曲线 / 频谱 / 分组柱状 / 散点 / 混淆矩阵热力图 / ROC
   支持高分屏、自适应尺寸、导出 PNG
   ============================================================ */
(function (global) {
  'use strict';
  const EEG = (global.EEG = global.EEG || {});

  const PALETTE = ['#35d0e0', '#4f8cff', '#33d69f', '#f5b942', '#f2637f', '#a78bfa', '#22d3ee', '#fb7185', '#84cc16', '#f472b6'];
  const BG = '#0b1424';

  function setup(canvas) {
    const dpr = global.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    const W = Math.max(160, rect.width || canvas.clientWidth || 400);
    const H = Math.max(100, rect.height || canvas.clientHeight || 220);
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = BG;
    ctx.fillRect(0, 0, W, H);
    return { ctx: ctx, W: W, H: H };
  }

  function render(canvas, drawFn) {
    if (!canvas) return;
    canvas._draw = drawFn;
    if (!canvas._ro && global.ResizeObserver) {
      canvas._ro = new ResizeObserver(function () {
        if (canvas._draw) {
          clearTimeout(canvas._t);
          canvas._t = setTimeout(function () { redraw(canvas); }, 60);
        }
      });
      canvas._ro.observe(canvas);
    }
    redraw(canvas);
  }

  function redraw(canvas) {
    const s = setup(canvas);
    try { canvas._draw(s.ctx, s.W, s.H); } catch (e) { console.error(e); }
  }

  function clear(canvas, msg) {
    if (!canvas) return;
    render(canvas, function (ctx, W, H) {
      ctx.fillStyle = '#1b2b45';
      ctx.font = '12px "Inter", "Microsoft YaHei", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(msg || '暂无数据', W / 2, H / 2);
      ctx.textAlign = 'left';
    });
  }

  function fmt(v) {
    if (v === 0) return '0';
    const a = Math.abs(v);
    if (a >= 100000 || a < 0.001) return v.toExponential(1).replace('e+', 'e');
    if (a >= 1000) return Math.round(v).toString();
    if (a >= 100) return v.toFixed(0);
    if (a >= 10) return v.toFixed(1);
    if (a >= 1) return v.toFixed(2).replace(/\.?0+$/, '');
    return v.toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
  }

  function niceTicks(lo, hi, n) {
    if (!isFinite(lo) || !isFinite(hi)) { lo = 0; hi = 1; }
    if (hi === lo) { hi = lo + 1; }
    const span = hi - lo;
    const raw = span / Math.max(1, n);
    const mag = Math.pow(10, Math.floor(Math.log10(raw)));
    const norm = raw / mag;
    let step = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10;
    step *= mag;
    const start = Math.ceil(lo / step - 1e-9) * step;
    const ticks = [];
    for (let v = start; v <= hi + step * 1e-6; v += step) ticks.push(Math.abs(v) < step * 1e-6 ? 0 : v);
    return { ticks: ticks, step: step };
  }

  function axisFrame(ctx, box, xTicks, yTicks, xFmt, yFmt) {
    ctx.strokeStyle = 'rgba(120,170,230,0.16)';
    ctx.lineWidth = 1;
    ctx.font = '10.5px "JetBrains Mono", "Consolas", monospace';
    ctx.fillStyle = '#5f7391';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    yTicks.ticks.forEach(function (t) {
      const y = box.y(t);
      if (y < box.t - 1 || y > box.b + 1) return;
      ctx.beginPath();
      ctx.moveTo(box.l, Math.round(y) + 0.5);
      ctx.lineTo(box.r, Math.round(y) + 0.5);
      ctx.stroke();
      ctx.fillText(yFmt ? yFmt(t) : fmt(t), box.l - 7, y);
    });
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    xTicks.ticks.forEach(function (t) {
      const x = box.x(t);
      if (x < box.l - 1 || x > box.r + 1) return;
      ctx.strokeStyle = 'rgba(120,170,230,0.09)';
      ctx.beginPath();
      ctx.moveTo(Math.round(x) + 0.5, box.t);
      ctx.lineTo(Math.round(x) + 0.5, box.b);
      ctx.stroke();
      ctx.fillStyle = '#5f7391';
      ctx.fillText(xFmt ? xFmt(t) : fmt(t), x, box.b + 6);
    });
    ctx.strokeStyle = 'rgba(120,170,230,0.24)';
    ctx.beginPath();
    ctx.moveTo(box.l, box.t);
    ctx.lineTo(box.l, box.b);
    ctx.lineTo(box.r, box.b);
    ctx.stroke();
  }

  function makeBox(W, H, pad, xMin, xMax, yMin, yMax) {
    const l = pad.l, r = W - pad.r, t = pad.t, b = H - pad.b;
    const sx = (r - l) / ((xMax - xMin) || 1);
    const sy = (b - t) / ((yMax - yMin) || 1);
    return {
      l: l, r: r, t: t, b: b,
      x: function (v) { return l + (v - xMin) * sx; },
      y: function (v) { return b - (v - yMin) * sy; }
    };
  }

  function axisLabels(ctx, W, H, o, box) {
    ctx.font = '10.5px "Inter", "Microsoft YaHei", sans-serif';
    ctx.fillStyle = '#7a90ad';
    if (o.xLabel) {
      ctx.textAlign = 'right';
      ctx.textBaseline = 'bottom';
      ctx.fillText(o.xLabel + (o.xUnit ? ' / ' + o.xUnit : ''), W - 8, H - 2);
    }
    if (o.yLabel) {
      ctx.save();
      ctx.translate(9, 10);
      ctx.rotate(-Math.PI / 2);
      ctx.textAlign = 'right';
      ctx.textBaseline = 'top';
      ctx.fillText(o.yLabel + (o.yUnit ? ' / ' + o.yUnit : ''), 0, 0);
      ctx.restore();
    }
  }

  /** 折线图（多序列） */
  function line(canvas, o) {
    render(canvas, function (ctx, W, H) {
      const pad = { l: o.padLeft || 52, r: 16, t: 12, b: 26 };
      let xMin = o.xRange ? o.xRange[0] : Infinity;
      let xMax = o.xRange ? o.xRange[1] : -Infinity;
      let yMin = o.yRange ? o.yRange[0] : Infinity;
      let yMax = o.yRange ? o.yRange[1] : -Infinity;

      o.series.forEach(function (s) {
        const n = s.values.length;
        if (!n) return;
        const x0 = s.x0 || 0, dx = s.dx == null ? 1 : s.dx;
        if (!o.xRange) {
          xMin = Math.min(xMin, x0);
          xMax = Math.max(xMax, x0 + dx * (n - 1));
        }
        if (!o.yRange) {
          for (let i = 0; i < n; i++) {
            const v = s.values[i];
            if (v < yMin) yMin = v;
            if (v > yMax) yMax = v;
          }
        }
      });
      if (!isFinite(xMin) || !isFinite(yMin)) { xMin = 0; xMax = 1; yMin = 0; yMax = 1; }
      if (yMax - yMin < 1e-9) { yMax += 1; yMin -= 1; }
      const padY = (yMax - yMin) * 0.08;
      yMin -= padY; yMax += padY;

      const box = makeBox(W, H, pad, xMin, xMax, yMin, yMax);
      const xTicks = niceTicks(xMin, xMax, Math.max(3, Math.floor((W - pad.l) / 90)));
      const yTicks = niceTicks(yMin, yMax, Math.max(3, Math.floor((H - 40) / 42)));

      // 背景频带
      if (o.bands) {
        o.bands.forEach(function (band) {
          const x1 = box.x(Math.max(band.lo, xMin)), x2 = box.x(Math.min(band.hi, xMax));
          if (x2 <= x1) return;
          ctx.fillStyle = band.color || 'rgba(53,208,224,0.07)';
          ctx.fillRect(x1, box.t, x2 - x1, box.b - box.t);
          if (band.label) {
            ctx.fillStyle = 'rgba(140,175,210,0.75)';
            ctx.font = '10px "JetBrains Mono", monospace';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'top';
            if (x2 - x1 > 26) ctx.fillText(band.label, (x1 + x2) / 2, box.t + 3);
          }
        });
      }

      axisFrame(ctx, box, xTicks, yTicks);

      if (o.zeroLine) {
        const zy = box.y(0);
        if (zy > box.t && zy < box.b) {
          ctx.strokeStyle = 'rgba(120,170,230,0.28)';
          ctx.setLineDash([3, 4]);
          ctx.beginPath(); ctx.moveTo(box.l, zy); ctx.lineTo(box.r, zy); ctx.stroke();
          ctx.setLineDash([]);
        }
      }

      // 曲线
      ctx.save();
      ctx.beginPath();
      ctx.rect(box.l, box.t - 1, box.r - box.l, box.b - box.t + 2);
      ctx.clip();
      o.series.forEach(function (s, si) {
        const n = s.values.length;
        if (!n) return;
        const x0 = s.x0 || 0, dx = s.dx == null ? 1 : s.dx;
        ctx.strokeStyle = s.color || PALETTE[si % PALETTE.length];
        ctx.lineWidth = s.width || 1.4;
        ctx.globalAlpha = s.alpha == null ? 1 : s.alpha;
        if (s.dash) ctx.setLineDash(s.dash);
        ctx.beginPath();
        const sx = (box.r - box.l) / ((xMax - xMin) || 1);
        const stride = Math.max(1, Math.floor(n / ((box.r - box.l) * 2)));
        for (let i = 0; i < n; i += stride) {
          const px = box.x(x0 + dx * i);
          const py = box.y(s.values[i]);
          if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
        }
        if (stride > 1) {
          const px = box.x(x0 + dx * (n - 1));
          ctx.lineTo(px, box.y(s.values[n - 1]));
        }
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.globalAlpha = 1;
      });
      ctx.restore();

      axisLabels(ctx, W, H, o, box);
    });
  }

  /** 分组柱状图 */
  function bars(canvas, o) {
    render(canvas, function (ctx, W, H) {
      const groups = o.groups || [];
      const cats = o.categories || [];
      const pad = { l: 52, r: 16, t: 16, b: 40 };
      let yMax = 0;
      groups.forEach(function (g) { g.values.forEach(function (v) { if (v > yMax) yMax = v; }); });
      if (o.yMax) yMax = o.yMax;
      if (yMax <= 0) yMax = 1;
      yMax *= 1.15;
      const box = makeBox(W, H, pad, 0, cats.length, 0, yMax);
      const yTicks = niceTicks(0, yMax, Math.max(3, Math.floor((H - 56) / 40)));
      axisFrame(ctx, box, { ticks: [] }, yTicks);

      const gw = (box.r - box.l) / Math.max(1, cats.length);
      const bw = Math.min(34, (gw * 0.68) / Math.max(1, groups.length));

      cats.forEach(function (cat, ci) {
        const cx = box.l + gw * (ci + 0.5);
        groups.forEach(function (g, gi) {
          const v = g.values[ci] || 0;
          const x = cx - (groups.length * bw) / 2 + gi * bw;
          const y = box.y(v);
          const grad = ctx.createLinearGradient(0, y, 0, box.b);
          const col = g.color || PALETTE[gi % PALETTE.length];
          grad.addColorStop(0, col);
          grad.addColorStop(1, col + '33');
          ctx.fillStyle = grad;
          ctx.fillRect(x + 1, y, bw - 2, Math.max(1, box.b - y));
          if (o.showValues && bw > 18) {
            ctx.fillStyle = '#c8d8ee';
            ctx.font = '9.5px "JetBrains Mono", monospace';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'bottom';
            ctx.fillText(fmt(v), x + bw / 2, y - 2);
          }
        });
        ctx.fillStyle = '#7a90ad';
        ctx.font = '10.5px "JetBrains Mono", monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        const label = cat.length > 10 ? cat.slice(0, 9) + '…' : cat;
        ctx.fillText(label, cx, box.b + 7);
      });

      axisLabels(ctx, W, H, o, box);
    });
  }

  /** 散点图 */
  function scatter(canvas, o) {
    render(canvas, function (ctx, W, H) {
      const pts = o.points || [];
      const pad = { l: 52, r: 16, t: 14, b: 30 };
      let xMin = Infinity, xMax = -Infinity, yMin = Infinity, yMax = -Infinity;
      pts.forEach(function (p) {
        if (p.x < xMin) xMin = p.x;
        if (p.x > xMax) xMax = p.x;
        if (p.y < yMin) yMin = p.y;
        if (p.y > yMax) yMax = p.y;
      });
      if (!isFinite(xMin)) { xMin = -1; xMax = 1; yMin = -1; yMax = 1; }
      if (xMax - xMin < 1e-9) { xMax += 1; xMin -= 1; }
      if (yMax - yMin < 1e-9) { yMax += 1; yMin -= 1; }
      const mx = (xMax - xMin) * 0.1, my = (yMax - yMin) * 0.1;
      xMin -= mx; xMax += mx; yMin -= my; yMax += my;

      const box = makeBox(W, H, pad, xMin, xMax, yMin, yMax);
      axisFrame(ctx, box, niceTicks(xMin, xMax, 5), niceTicks(yMin, yMax, 4));

      pts.forEach(function (p) {
        const x = box.x(p.x), y = box.y(p.y);
        ctx.beginPath();
        ctx.arc(x, y, o.radius || 4, 0, Math.PI * 2);
        ctx.fillStyle = p.color || PALETTE[0];
        ctx.globalAlpha = 0.82;
        ctx.fill();
        ctx.globalAlpha = 1;
        if (o.stroke) {
          ctx.strokeStyle = 'rgba(6,11,20,0.55)';
          ctx.lineWidth = 1;
          ctx.stroke();
        }
      });

      axisLabels(ctx, W, H, o, box);
    });
  }

  /** 混淆矩阵热力图 */
  function heatmap(canvas, o) {
    render(canvas, function (ctx, W, H) {
      const m = o.matrix || [];
      const k = m.length;
      const left = 76, top = 16, right = 14, bottom = 34;
      const cell = Math.min((W - left - right) / k, (H - top - bottom) / k);
      let max = 1;
      m.forEach(function (row) { row.forEach(function (v) { if (v > max) max = v; }); });

      function color(t) {
        // 深蓝 → 青 → 亮青
        const r = Math.round(13 + t * (53 - 13));
        const g = Math.round(35 + t * (208 - 35));
        const b = Math.round(64 + t * (224 - 64));
        return 'rgb(' + r + ',' + g + ',' + b + ')';
      }

      for (let i = 0; i < k; i++) {
        for (let j = 0; j < k; j++) {
          const v = m[i][j];
          const x = left + j * cell, y = top + i * cell;
          ctx.fillStyle = color(v / max);
          ctx.fillRect(x + 2, y + 2, cell - 4, cell - 4);
          ctx.fillStyle = v / max > 0.55 ? '#04121c' : '#cfe3f7';
          ctx.font = '600 ' + Math.min(15, cell * 0.3) + 'px "JetBrains Mono", monospace';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(String(v), x + cell / 2, y + cell / 2);
        }
      }

      ctx.font = '11px "Inter", "Microsoft YaHei", sans-serif';
      ctx.fillStyle = '#7a90ad';
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'right';
      (o.rowLabels || []).forEach(function (lb, i) {
        ctx.fillText(lb, left - 8, top + cell * (i + 0.5));
      });
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      (o.colLabels || []).forEach(function (lb, j) {
        ctx.fillText(lb, left + cell * (j + 0.5), top + k * cell + 8);
      });
      ctx.textAlign = 'left';
      ctx.textBaseline = 'bottom';
      ctx.fillStyle = '#5f7391';
      ctx.font = '10px "Inter", sans-serif';
      ctx.fillText('预测 →', left, top + k * cell + 30);
    });
  }

  /** ROC 曲线（含对角线 + AUC） */
  function roc(canvas, o) {
    render(canvas, function (ctx, W, H) {
      const pts = o.points || [];
      const pad = { l: 46, r: 16, t: 14, b: 30 };
      const box = makeBox(W, H, pad, 0, 1, 0, 1);
      axisFrame(ctx, box, niceTicks(0, 1, 5), niceTicks(0, 1, 4), function (v) { return v.toFixed(1); }, function (v) { return v.toFixed(1); });

      // 对角线
      ctx.strokeStyle = 'rgba(120,170,230,0.25)';
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(box.x(0), box.y(0));
      ctx.lineTo(box.x(1), box.y(1));
      ctx.stroke();
      ctx.setLineDash([]);

      // 曲线 + 填充
      ctx.beginPath();
      ctx.moveTo(box.x(0), box.y(0));
      pts.forEach(function (p) { ctx.lineTo(box.x(p.fpr), box.y(p.tpr)); });
      ctx.lineTo(box.x(1), box.y(1));
      ctx.lineTo(box.x(0), box.y(0));
      const grad = ctx.createLinearGradient(0, box.t, 0, box.b);
      grad.addColorStop(0, 'rgba(53,208,224,0.32)');
      grad.addColorStop(1, 'rgba(53,208,224,0.02)');
      ctx.fillStyle = grad;
      ctx.fill();

      ctx.beginPath();
      pts.forEach(function (p, i) {
        const x = box.x(p.fpr), y = box.y(p.tpr);
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      });
      ctx.strokeStyle = '#35d0e0';
      ctx.lineWidth = 2;
      ctx.stroke();

      if (o.auc != null) {
        ctx.fillStyle = '#35d0e0';
        ctx.font = '600 12px "JetBrains Mono", monospace';
        ctx.textAlign = 'right';
        ctx.textBaseline = 'bottom';
        ctx.fillText('AUC = ' + o.auc.toFixed(3), box.r - 6, box.b - 6);
      }

      ctx.fillStyle = '#7a90ad';
      ctx.font = '10.5px "Inter", sans-serif';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'bottom';
      ctx.fillText('FPR（假阳性率）', W - 8, H - 2);
      ctx.save();
      ctx.translate(12, box.t + 4);
      ctx.rotate(-Math.PI / 2);
      ctx.textAlign = 'right';
      ctx.textBaseline = 'top';
      ctx.fillText('TPR（真阳性率）', 0, 0);
      ctx.restore();
    });
  }

  function toPNG(canvas, filename) {
    if (!canvas) return;
    const url = canvas.toDataURL('image/png');
    const a = document.createElement('a');
    a.href = url;
    a.download = filename || 'chart.png';
    a.click();
  }

  EEG.Charts = {
    line: line, bars: bars, scatter: scatter, heatmap: heatmap, roc: roc,
    clear: clear, render: render, redraw: redraw, toPNG: toPNG, PALETTE: PALETTE, fmt: fmt
  };
})(typeof window !== 'undefined' ? window : globalThis);
