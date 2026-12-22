/* ============================================================
   dsp.js —— 数字信号处理内核
   包含：FFT / Welch 功率谱 / Butterworth 高低通 / 陷波 / 零相位滤波
   全部为原生 JS 实现，无任何外部依赖
   ============================================================ */
(function (global) {
  'use strict';
  const EEG = (global.EEG = global.EEG || {});

  const EPS = 1e-12;

  function nextPow2(n) {
    let p = 1;
    while (p < n) p <<= 1;
    return p;
  }

  /** 就地基-2 FFT（re/im 长度必须为 2 的幂） */
  function fft(re, im) {
    const n = re.length;
    if (n <= 1) return;
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const ang = -2 * Math.PI / len;
      const wr = Math.cos(ang), wi = Math.sin(ang);
      const half = len >> 1;
      for (let i = 0; i < n; i += len) {
        let cr = 1, ci = 0;
        for (let k = 0; k < half; k++) {
          const p = i + k, q = p + half;
          const vr = re[q] * cr - im[q] * ci;
          const vi = re[q] * ci + im[q] * cr;
          const ur = re[p], ui = im[p];
          re[p] = ur + vr; im[p] = ui + vi;
          re[q] = ur - vr; im[q] = ui - vi;
          const ncr = cr * wr - ci * wi;
          ci = cr * wi + ci * wr;
          cr = ncr;
        }
      }
    }
  }

  function hann(n) {
    const w = new Float64Array(n);
    if (n === 1) { w[0] = 1; return w; }
    for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
    return w;
  }

  /**
   * Welch 功率谱估计
   * @returns {{freqs: Float64Array, psd: Float64Array}}
   */
  function welchPSD(x, fs, opts) {
    opts = opts || {};
    if (!x || typeof x.length !== 'number' || x.length < 4) throw new Error('Welch PSD 至少需要 4 个采样点');
    if (!Number.isFinite(fs) || fs <= 0) throw new Error('Welch PSD 采样率无效');
    for (let i = 0; i < x.length; i++) if (!Number.isFinite(x[i])) throw new Error('Welch PSD 输入在第 ' + (i + 1) + ' 点包含非有限数值');
    const overlap = opts.overlap == null ? 0.5 : opts.overlap;
    if (!Number.isFinite(overlap) || overlap < 0 || overlap >= 1) throw new Error('Welch PSD 重叠率必须在 [0, 1)');
    let seg = opts.segmentLength || 256;
    if (!(seg > 0)) seg = 256;
    // 段长取不超过信号长度的最大 2 的幂，且不小于 16
    let n = Math.min(seg, x.length);
    let p = 1;
    while (p * 2 <= n) p *= 2;
    let segLen = Math.max(16, Math.min(p, 4096));
    // 段长不得超过信号长度，否则一个完整段都放不下，PSD 会静默返回全 0
    if (segLen > x.length) segLen = Math.max(4, 2 * Math.floor(x.length / 2));
    const win = hann(segLen);
    let wsum = 0;
    for (let i = 0; i < segLen; i++) wsum += win[i] * win[i];

    const half = segLen / 2 + 1;
    const acc = new Float64Array(half);
    let count = 0;
    const step = Math.max(1, Math.round(segLen * (1 - overlap)));

    for (let start = 0; start + segLen <= x.length; start += step) {
      let mean = 0;
      for (let i = 0; i < segLen; i++) mean += x[start + i];
      mean /= segLen;
      const re = new Float64Array(segLen);
      const im = new Float64Array(segLen);
      for (let i = 0; i < segLen; i++) re[i] = (x[start + i] - mean) * win[i];
      fft(re, im);
      for (let k = 0; k < half; k++) {
        let mag = re[k] * re[k] + im[k] * im[k];
        if (k > 0 && k < segLen / 2) mag *= 2; // 单边谱
        acc[k] += mag;
      }
      count++;
    }

    const psd = new Float64Array(half);
    const scale = 1 / (fs * wsum);
    for (let k = 0; k < half; k++) psd[k] = count ? (acc[k] * scale) / count : 0;
    const freqs = new Float64Array(half);
    for (let k = 0; k < half; k++) freqs[k] = (k * fs) / segLen;
    return { freqs: freqs, psd: psd };
  }

  /** 频带功率（曲线下面积，梯形积分），psd 单位 µV²/Hz → 结果 µV² */
  function bandPower(freqs, psd, lo, hi) {
    let sum = 0;
    for (let i = 0; i < freqs.length - 1; i++) {
      const f0 = freqs[i], f1 = freqs[i + 1];
      if (f1 < lo || f0 > hi) continue;
      const a = Math.max(f0, lo), b = Math.min(f1, hi);
      if (b <= a) continue;
      const p0 = psd[i], p1 = psd[i + 1];
      const pa = p0 + (p1 - p0) * (a - f0) / (f1 - f0 || 1);
      const pb = p0 + (p1 - p0) * (b - f0) / (f1 - f0 || 1);
      sum += ((pa + pb) / 2) * (b - a);
    }
    return sum;
  }

  // ---------------- 双二阶（biquad）滤波器 ----------------
  // 采用 RBJ Audio EQ Cookbook 公式，级联实现 Butterworth（每级 Q 值按阶数配置）

  function sectionsForOrder(order) {
    // 返回每一级（二阶节）的 Q 值，使整体呈 Butterworth 响应
    const Q = {
      2: [0.70710678],
      4: [0.54119610, 1.30656296],
      6: [0.51763809, 0.70710678, 1.93185165],
      8: [0.50979558, 0.60134489, 0.89997622, 2.56291545]
    };
    return Q[order] || Q[4];
  }

  function lpSection(fs, fc, Q) {
    const w0 = 2 * Math.PI * (fc / fs);
    const cw = Math.cos(w0), sw = Math.sin(w0);
    const alpha = sw / (2 * Q);
    const a0 = 1 + alpha;
    return {
      b0: (1 - cw) / 2 / a0,
      b1: (1 - cw) / a0,
      b2: (1 - cw) / 2 / a0,
      a1: (-2 * cw) / a0,
      a2: (1 - alpha) / a0
    };
  }

  function hpSection(fs, fc, Q) {
    const w0 = 2 * Math.PI * (fc / fs);
    const cw = Math.cos(w0), sw = Math.sin(w0);
    const alpha = sw / (2 * Q);
    const a0 = 1 + alpha;
    return {
      b0: (1 + cw) / 2 / a0,
      b1: (-(1 + cw)) / a0,
      b2: (1 + cw) / 2 / a0,
      a1: (-2 * cw) / a0,
      a2: (1 - alpha) / a0
    };
  }

  function notchSection(fs, f0, Q) {
    const w0 = 2 * Math.PI * (f0 / fs);
    const cw = Math.cos(w0), sw = Math.sin(w0);
    const alpha = sw / (2 * Q);
    const a0 = 1 + alpha;
    return {
      b0: 1 / a0,
      b1: (-2 * cw) / a0,
      b2: 1 / a0,
      a1: (-2 * cw) / a0,
      a2: (1 - alpha) / a0
    };
  }

  /** 单次前向滤波（Direct Form I） */
  function biquadRun(x, c) {
    const y = new Float64Array(x.length);
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < x.length; i++) {
      const xi = x[i];
      const yi = c.b0 * xi + c.b1 * x1 + c.b2 * x2 - c.a1 * y1 - c.a2 * y2;
      x2 = x1; x1 = xi;
      y2 = y1; y1 = yi;
      y[i] = yi;
    }
    return y;
  }

  function reverse(x) {
    const y = new Float64Array(x.length);
    for (let i = 0, j = x.length - 1; i < x.length; i++, j--) y[i] = x[j];
    return y;
  }

  /**
   * 零相位滤波（前向 + 反向），并做奇对称延拓以抑制边缘瞬态
   */
  function filtfilt(x, sections, fs) {
    const n = x.length;
    if (n === 0) return new Float64Array(0);
    const pad = Math.min(n - 1, Math.max(24, Math.round((fs || 250) * 0.75)));
    const ext = new Float64Array(n + 2 * pad);
    for (let i = 0; i < pad; i++) {
      ext[pad - 1 - i] = 2 * x[0] - x[Math.min(i + 1, n - 1)];
      ext[pad + n + i] = 2 * x[n - 1] - x[Math.max(n - 2 - i, 0)];
    }
    ext.set(x, pad);

    let y = ext;
    for (let s = 0; s < sections.length; s++) y = biquadRun(y, sections[s]);
    y = reverse(y);
    for (let s = sections.length - 1; s >= 0; s--) y = biquadRun(y, sections[s]);
    y = reverse(y);

    return y.slice(pad, pad + n);
  }

  /**
   * 按配置构造滤波器组
   * @param {object} cfg {fs, hp, lp, order, notch, notchFreq, notchQ}
   */
  function buildFilters(cfg) {
    const fs = Number(cfg.fs);
    if (!Number.isFinite(fs) || fs <= 0) throw new Error('滤波采样率无效');
    const order = cfg.order || 4;
    if (![2, 4, 6, 8].includes(order)) throw new Error('滤波器阶数仅支持 2、4、6、8 阶');
    const nyq = fs / 2;
    const out = { stages: [], describe: [] };
    if (cfg.hp != null && cfg.hp !== 0 && (!Number.isFinite(Number(cfg.hp)) || Number(cfg.hp) <= 0 || Number(cfg.hp) >= nyq)) throw new Error('高通截止频率必须大于 0 且小于奈奎斯特频率');
    if (cfg.lp != null && cfg.lp !== 0 && (!Number.isFinite(Number(cfg.lp)) || Number(cfg.lp) <= 0 || Number(cfg.lp) >= nyq)) throw new Error('低通截止频率必须大于 0 且小于奈奎斯特频率');
    if (cfg.hp && cfg.hp > 0 && cfg.hp < nyq) {
      const qs = sectionsForOrder(order);
      out.hp = qs.map((q) => hpSection(fs, cfg.hp, q));
      out.describe.push('高通 ' + cfg.hp + ' Hz（' + order + ' 阶 Butterworth）');
    }
    if (cfg.lp && cfg.lp > 0 && cfg.lp < nyq) {
      const qs = sectionsForOrder(order);
      out.lp = qs.map((q) => lpSection(fs, cfg.lp, q));
      out.describe.push('低通 ' + cfg.lp + ' Hz（' + order + ' 阶 Butterworth）');
    }
    if (cfg.notch && (!Number.isFinite(Number(cfg.notchFreq)) || cfg.notchFreq <= 0 || cfg.notchFreq >= nyq)) throw new Error('陷波频率必须大于 0 且小于奈奎斯特频率');
    if (cfg.notch && (!Number.isFinite(Number(cfg.notchQ || 30)) || Number(cfg.notchQ || 30) <= 0)) throw new Error('陷波 Q 值必须大于 0');
    if (cfg.notch && cfg.notchFreq > 0 && cfg.notchFreq < nyq) {
      out.notch = [notchSection(fs, cfg.notchFreq, cfg.notchQ || 30)];
      // 二次谐波
      if (cfg.notchFreq * 2 < nyq * 0.98) {
        out.notch.push(notchSection(fs, cfg.notchFreq * 2, cfg.notchQ || 30));
      }
      out.describe.push('陷波 ' + cfg.notchFreq + ' Hz（Q=' + (cfg.notchQ || 30) + '，含二次谐波）');
    }
    return out;
  }

  /** 对整段信号执行滤波 */
  function filterSignal(x, fs, cfg) {
    const f = buildFilters(Object.assign({ fs: fs }, cfg));
    let y = Float64Array.from(x);
    if (f.hp) y = filtfilt(y, f.hp, fs);
    if (f.lp) y = filtfilt(y, f.lp, fs);
    if (f.notch) y = filtfilt(y, f.notch, fs);
    return { data: y, plan: f.describe };
  }

  // ---------------- 统计小工具 ----------------
  function mean(x) {
    let s = 0;
    for (let i = 0; i < x.length; i++) s += x[i];
    return x.length ? s / x.length : 0;
  }

  function std(x, m) {
    if (x.length < 2) return 0;
    const mu = m == null ? mean(x) : m;
    let s = 0;
    for (let i = 0; i < x.length; i++) { const d = x[i] - mu; s += d * d; }
    return Math.sqrt(s / (x.length - 1));
  }

  function rms(x) {
    let s = 0;
    for (let i = 0; i < x.length; i++) s += x[i] * x[i];
    return x.length ? Math.sqrt(s / x.length) : 0;
  }

  function skewness(x, m, sd) {
    if (x.length < 3 || sd <= EPS) return 0;
    let s = 0;
    for (let i = 0; i < x.length; i++) { const d = (x[i] - m) / sd; s += d * d * d; }
    return s / x.length;
  }

  function kurtosis(x, m, sd) {
    if (x.length < 4 || sd <= EPS) return 0;
    let s = 0;
    for (let i = 0; i < x.length; i++) { const d = (x[i] - m) / sd; s += d * d * d * d; }
    return s / x.length - 3; // 超额峰度
  }

  /** Hjorth 参数：活动度 / 移动性 / 复杂度 */
  function hjorth(x) {
    const n = x.length;
    if (n < 3) return { activity: 0, mobility: 0, complexity: 0 };
    const act = std(x);
    let d1 = 0, d2 = 0;
    for (let i = 1; i < n; i++) { const d = x[i] - x[i - 1]; d1 += d * d; }
    for (let i = 2; i < n; i++) { const d = x[i] - 2 * x[i - 1] + x[i - 2]; d2 += d * d; }
    const m1 = Math.sqrt(d1 / (n - 1));
    const m2 = Math.sqrt(d2 / (n - 2));
    const mobility = act > EPS ? m1 / act : 0;
    const complexity = m1 > EPS ? m2 / m1 / (mobility || 1) : 0;
    return { activity: act, mobility: mobility, complexity: complexity };
  }

  /** 过零点率（单位：次/秒） */
  function zeroCrossingRate(x, fs) {
    let c = 0;
    for (let i = 1; i < x.length; i++) if ((x[i - 1] >= 0) !== (x[i] >= 0)) c++;
    return (c / (x.length / fs));
  }

  /** 波形线长度（信号复杂度/幅度综合指标） */
  function lineLength(x) {
    let s = 0;
    for (let i = 1; i < x.length; i++) s += Math.abs(x[i] - x[i - 1]);
    return s;
  }

  /** 归一化谱熵 */
  function spectralEntropy(freqs, psd, lo, hi) {
    let total = 0;
    const v = [];
    for (let i = 0; i < freqs.length; i++) {
      if (freqs[i] < lo || freqs[i] > hi) continue;
      const p = psd[i];
      if (p > 0) { v.push(p); total += p; }
    }
    if (total <= EPS || v.length < 2) return 0;
    let h = 0;
    for (let i = 0; i < v.length; i++) { const p = v[i] / total; h -= p * Math.log(p); }
    return h / Math.log(v.length);
  }

  /** 估计主频（在 [lo, hi] 内功率谱峰值频率） */
  function peakFrequency(freqs, psd, lo, hi) {
    let best = -1, bf = 0;
    for (let i = 0; i < freqs.length; i++) {
      if (freqs[i] < lo || freqs[i] > hi) continue;
      if (psd[i] > best) { best = psd[i]; bf = freqs[i]; }
    }
    return bf;
  }

  /** 由标记点计算信噪比估计：主瓣带内功率 / 带外功率(dB) */
  function bandSnrDB(freqs, psd, lo, hi) {
    const inBand = bandPower(freqs, psd, lo, hi);
    const total = bandPower(freqs, psd, 0.5, Math.min(freqs[freqs.length - 1], 100));
    const outBand = Math.max(total - inBand, EPS);
    return 10 * Math.log10((inBand + EPS) / outBand);
  }

  EEG.DSP = {
    fft, hann, welchPSD, bandPower, buildFilters, filterSignal, filtfilt,
    biquadRun, mean, std, rms, skewness, kurtosis, hjorth, zeroCrossingRate,
    lineLength, spectralEntropy, peakFrequency, bandSnrDB, nextPow2,
    BANDS: [
      { key: 'delta', name: 'δ 1-4Hz', lo: 1, hi: 4 },
      { key: 'theta', name: 'θ 4-8Hz', lo: 4, hi: 8 },
      { key: 'alpha', name: 'α 8-13Hz', lo: 8, hi: 13 },
      { key: 'beta', name: 'β 13-30Hz', lo: 13, hi: 30 },
      { key: 'gamma', name: 'γ 30-45Hz', lo: 30, hi: 45 }
    ]
  };
})(typeof window !== 'undefined' ? window : globalThis);
