/* ============================================================
   features.js —— 脑电特征提取
   频域：δ/θ/α/β/γ 绝对与相对功率、谱熵、峰值频率
   时域：均值/标准差/偏度/峰度/Hjorth/过零率/线长
   ============================================================ */
(function (global) {
  'use strict';
  const EEG = (global.EEG = global.EEG || {});
  const DSP = EEG.DSP;

  const BANDS = DSP.BANDS;

  /**
   * 将连续数据切分为 epoch
   * @param {number} nSamples 采样点总数
   * @param {number} fs
   * @param {number} winSec 窗长（秒）
   * @param {number} overlap 重叠比例 0~0.9
   */
  function makeEpochs(nSamples, fs, winSec, overlap) {
    if (!Number.isSafeInteger(nSamples) || nSamples < 16) throw new Error('有效采样点不足（至少 16 点）');
    if (!Number.isFinite(fs) || fs <= 0) throw new Error('采样率无效');
    if (!Number.isFinite(winSec) || winSec <= 0) throw new Error('时间窗长度必须大于 0');
    if (!Number.isFinite(overlap) || overlap < 0 || overlap >= 1) throw new Error('重叠率必须在 [0, 1) 范围内');
    const win = Math.max(16, Math.round(winSec * fs));
    const step = Math.max(1, Math.round(win * (1 - overlap)));
    const list = [];
    for (let start = 0; start + win <= nSamples; start += step) {
      list.push({ start: start, end: start + win });
    }
    return { win: win, step: step, list: list };
  }

  /** 单通道特征（输入：一个 epoch 的原始幅值 µV） */
  function channelFeatures(sig, fs, chanPrefix) {
    const v = sig;
    const n = v.length;
    const m = DSP.mean(v);
    const sd = DSP.std(v, m);
    const psd = DSP.welchPSD(v, fs, { segmentLength: Math.min(256, DSP.nextPow2(n)) });
    const total = DSP.bandPower(psd.freqs, psd.psd, 1, 45) + 1e-12;

    const abs = {};
    const rel = {};
    BANDS.forEach(function (b) {
      const p = DSP.bandPower(psd.freqs, psd.psd, b.lo, b.hi);
      abs[b.key] = p;
      rel[b.key] = p / total;
    });

    const hj = DSP.hjorth(v);
    const feats = [
      ['logTotal', Math.log10(total)],
      ['relDelta', rel.delta],
      ['relTheta', rel.theta],
      ['relAlpha', rel.alpha],
      ['relBeta', rel.beta],
      ['relGamma', rel.gamma],
      ['mean', m],
      ['std', sd],
      ['skew', DSP.skewness(v, m, sd)],
      ['kurt', DSP.kurtosis(v, m, sd)],
      ['hjorthMob', hj.mobility],
      ['hjorthComp', hj.complexity],
      ['zcr', DSP.zeroCrossingRate(v, fs)],
      ['lineLen', DSP.lineLength(v) / fs],
      ['specEnt', DSP.spectralEntropy(psd.freqs, psd.psd, 1, 45)],
      ['peakFreq', DSP.peakFrequency(psd.freqs, psd.psd, 1, 45)]
    ];

    return {
      names: feats.map(function (f) { return chanPrefix + '_' + f[0]; }),
      values: feats.map(function (f) { return f[1]; }),
      abs: abs,
      rel: rel,
      total: total,
      psd: psd
    };
  }

  /**
   * 构建特征矩阵
   * @param {object} ds 数据集
   * @param {number[]} chanIdx 参与计算的通道索引
   * @param {object} opts {winSec, overlap, scope:'mean'|'all'}
   */
  function extract(ds, chanIdx, opts) {
    opts = opts || {};
    if (!ds || !ds.channels || !ds.meta) throw new Error('数据集结构不完整');
    const fs = ds.fs;
    if (!Number.isFinite(fs) || fs / 2 <= 45) throw new Error('当前特征定义需要采样率大于 90 Hz（γ 频带上限为 45 Hz）');
    if (!Array.isArray(chanIdx) || !chanIdx.length) throw new Error('至少选择一个有效 EEG 通道');
    chanIdx.forEach(function (ci) {
      if (!Number.isInteger(ci) || ci < 0 || ci >= ds.channels.length) throw new Error('通道索引无效：' + ci);
      const ch = ds.channels[ci];
      if (!ch.data || ch.data.length !== ds.meta.samples) throw new Error('通道「' + ch.name + '」长度与数据集采样点数不一致');
      for (let i = 0; i < ch.data.length; i++) if (!Number.isFinite(ch.data[i])) throw new Error('通道「' + ch.name + '」第 ' + (i + 1) + ' 点不是有限数值');
    });
    const scope = opts.scope || 'mean';
    if (scope !== 'mean' && scope !== 'all') throw new Error('未知特征组织方式：' + scope);
    const ep = makeEpochs(ds.meta.samples, fs, opts.winSec || 2, opts.overlap || 0);
    const nEpoch = ep.list.length;
    if (!nEpoch) throw new Error('窗长超过数据总时长，请减小窗长');

    const X = [];
    const bandTable = [];     // 每个 epoch 的平均频带功率（µV²），用于可视化
    const relTable = [];
    const epochNames = [];
    let names = null;

    for (let e = 0; e < nEpoch; e++) {
      const seg = ep.list[e];
      const vec = [];
      const absAcc = {}, relAcc = {};
      BANDS.forEach(function (b) { absAcc[b.key] = 0; relAcc[b.key] = 0; });

      chanIdx.forEach(function (ci) {
        const ch = ds.channels[ci];
        const slice = ch.data.subarray(seg.start, seg.end);
        const f = channelFeatures(slice, fs, ch.name);
        BANDS.forEach(function (b) { absAcc[b.key] += f.abs[b.key] / chanIdx.length; relAcc[b.key] += f.rel[b.key] / chanIdx.length; });
        if (scope === 'all') {
          if (!names) names = [];
          vec.push.apply(vec, f.values);
          if (e === 0) names.push.apply(names, f.names);
        } else {
          // 通道平均模式：按特征名聚合
          f.values.forEach(function (val, i) {
            const nm = f.names[i].split('_').slice(1).join('_');
            vec[i] = (vec[i] == null ? 0 : vec[i]) + val / chanIdx.length;
            if (!names) names = [];
            if (names[i] == null) names[i] = nm;
          });
        }
      });

      X.push(vec);
      bandTable.push(absAcc);
      relTable.push(relAcc);
      epochNames.push((seg.start / fs).toFixed(2) + '–' + (seg.end / fs).toFixed(2) + 's');
    }

    // epoch 标签（多数表决）
    let labels = null;
    if (ds.labels) {
      if (ds.labels.length !== ds.meta.samples) throw new Error('标签长度与 EEG 采样点数不一致');
      labels = new Int32Array(nEpoch);
      for (let e = 0; e < nEpoch; e++) {
        const seg = ep.list[e];
        const count = Object.create(null);
        for (let i = seg.start; i < seg.end; i++) {
          const l = ds.labels[i];
          count[l] = (count[l] || 0) + 1;
        }
        let best = -1, bestC = -1;
        Object.keys(count).forEach(function (k) {
          if (count[k] > bestC) { bestC = count[k]; best = Number(k); }
        });
        labels[e] = best;
      }
    }

    return {
      X: X,
      names: names || [],
      labels: labels,
      labelNames: ds.labelNames,
      epochInfo: ep,
      bandPower: bandTable,
      relPower: relTable,
      epochNames: epochNames,
      scope: scope
    };
  }

  // ---------------- 标准化 ----------------
  function fitScaler(X) {
    const d = X[0].length;
    const mean = new Float64Array(d);
    const std = new Float64Array(d);
    for (let i = 0; i < X.length; i++) for (let j = 0; j < d; j++) mean[j] += X[i][j];
    for (let j = 0; j < d; j++) mean[j] /= X.length;
    for (let i = 0; i < X.length; i++) for (let j = 0; j < d; j++) { const t = X[i][j] - mean[j]; std[j] += t * t; }
    for (let j = 0; j < d; j++) { std[j] = Math.sqrt(std[j] / Math.max(1, X.length - 1)); if (std[j] < 1e-9) std[j] = 1; }
    return { mean: mean, std: std };
  }

  function applyScaler(X, sc) {
    return X.map(function (row) {
      const out = new Array(row.length);
      for (let j = 0; j < row.length; j++) out[j] = (row[j] - sc.mean[j]) / sc.std[j];
      return out;
    });
  }

  /** 仅保留部分列 */
  function subsetColumns(X, keepIdx) {
    return X.map(function (row) { return keepIdx.map(function (j) { return row[j]; }); });
  }

  /** 相关性剪枝：剔除与已保留特征高度相关的冗余列 */
  function pruneCorrelated(X, names, threshold) {
    const d = X[0].length, n = X.length;
    if (d < 2) return { keep: X[0].map(function (_, i) { return i; }), removed: [] };
    const mean = new Float64Array(d), sd = new Float64Array(d);
    for (let i = 0; i < n; i++) for (let j = 0; j < d; j++) mean[j] += X[i][j];
    for (let j = 0; j < d; j++) mean[j] /= n;
    for (let i = 0; i < n; i++) for (let j = 0; j < d; j++) { const t = X[i][j] - mean[j]; sd[j] += t * t; }
    for (let j = 0; j < d; j++) sd[j] = Math.sqrt(sd[j] / Math.max(1, n - 1)) || 1;

    const keep = [], removed = [];
    for (let j = 0; j < d; j++) {
      let redundant = false;
      for (let k = 0; k < keep.length; k++) {
        const q = keep[k];
        let cov = 0;
        for (let i = 0; i < n; i++) cov += ((X[i][j] - mean[j]) / sd[j]) * ((X[i][q] - mean[q]) / sd[q]);
        const r = cov / Math.max(1, n - 1);
        if (Math.abs(r) > (threshold || 0.98)) { redundant = true; removed.push({ index: j, with: q, r: r }); break; }
      }
      if (!redundant) keep.push(j);
    }
    return { keep: keep, removed: removed };
  }

  // ---------------- PCA（用于二维可视化） ----------------
  function pca2(X) {
    const n = X.length, d = X[0].length;
    const mean = new Float64Array(d);
    for (let i = 0; i < n; i++) for (let j = 0; j < d; j++) mean[j] += X[i][j] / n;
    const Z = X.map(function (row) {
      const z = new Float64Array(d);
      for (let j = 0; j < d; j++) z[j] = row[j] - mean[j];
      return z;
    });
    // 协方差矩阵（特征数一般不大）
    const C = [];
    for (let a = 0; a < d; a++) C.push(new Float64Array(d));
    for (let a = 0; a < d; a++) {
      for (let b = a; b < d; b++) {
        let s = 0;
        for (let i = 0; i < n; i++) s += Z[i][a] * Z[i][b];
        s /= Math.max(1, n - 1);
        C[a][b] = s; C[b][a] = s;
      }
    }

    function powerIterate(mat, iters) {
      let v = new Float64Array(d);
      for (let j = 0; j < d; j++) v[j] = 1 / Math.sqrt(d) + (j % 2 ? 0.01 : -0.01);
      let lambda = 0;
      for (let it = 0; it < (iters || 200); it++) {
        const w = new Float64Array(d);
        for (let a = 0; a < d; a++) {
          let s = 0;
          for (let b = 0; b < d; b++) s += mat[a][b] * v[b];
          w[a] = s;
        }
        let norm = 0;
        for (let a = 0; a < d; a++) norm += w[a] * w[a];
        norm = Math.sqrt(norm) || 1;
        for (let a = 0; a < d; a++) w[a] /= norm;
        v = w;
        lambda = norm;
      }
      return { vec: v, lambda: lambda };
    }

    const comp1 = powerIterate(C, 300);
    // 收缩第二主成分
    const C2 = C.map(function (row) { return Float64Array.from(row); });
    for (let a = 0; a < d; a++) for (let b = 0; b < d; b++) C2[a][b] -= comp1.lambda * comp1.vec[a] * comp1.vec[b];
    const comp2 = powerIterate(C2, 300);

    let totalVar = 0;
    for (let a = 0; a < d; a++) totalVar += C[a][a];

    const scores = Z.map(function (z) {
      let s1 = 0, s2 = 0;
      for (let j = 0; j < d; j++) { s1 += z[j] * comp1.vec[j]; s2 += z[j] * comp2.vec[j]; }
      return [s1, s2];
    });

    return {
      scores: scores,
      evr: [comp1.lambda / (totalVar || 1), comp2.lambda / (totalVar || 1)],
      loadings: [Array.from(comp1.vec), Array.from(comp2.vec)]
    };
  }

  /** 单因素方差分析 F 值（衡量各特征对类别的区分能力） */
  function anovaF(X, labels, nClasses) {
    const d = X[0].length, n = X.length;
    const F = new Float64Array(d);
    const globalMean = new Float64Array(d);
    for (let i = 0; i < n; i++) for (let j = 0; j < d; j++) globalMean[j] += X[i][j];
    for (let j = 0; j < d; j++) globalMean[j] /= n;

    const classCount = new Float64Array(nClasses);
    const classMean = [];
    for (let c = 0; c < nClasses; c++) { classMean.push(new Float64Array(d)); classCount[c] = 0; }
    for (let i = 0; i < n; i++) {
      const c = labels[i];
      classCount[c]++;
      for (let j = 0; j < d; j++) classMean[c][j] += X[i][j];
    }
    for (let c = 0; c < nClasses; c++) for (let j = 0; j < d; j++) classMean[c][j] /= Math.max(1, classCount[c]);

    for (let j = 0; j < d; j++) {
      let ssb = 0, ssw = 0;
      for (let c = 0; c < nClasses; c++) {
        const dm = classMean[c][j] - globalMean[j];
        ssb += classCount[c] * dm * dm;
      }
      for (let i = 0; i < n; i++) {
        const dm = X[i][j] - classMean[labels[i]][j];
        ssw += dm * dm;
      }
      const dfb = Math.max(1, nClasses - 1);
      const dfw = Math.max(1, n - nClasses);
      F[j] = (ssb / dfb) / ((ssw / dfw) || 1e-12);
    }
    return F;
  }

  EEG.Features = {
    makeEpochs, extract, fitScaler, applyScaler, subsetColumns,
    pruneCorrelated, pca2, anovaF, BANDS
  };
})(typeof window !== 'undefined' ? window : globalThis);
