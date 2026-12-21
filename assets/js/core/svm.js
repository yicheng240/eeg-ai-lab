/* ============================================================
   svm.js —— 支持向量机（序列最小最优化 SMO 实现）
   支持核：linear / rbf / poly(3)
   多分类：一对一（one-vs-one）投票
   ============================================================ */
(function (global) {
  'use strict';
  const EEG = (global.EEG = global.EEG || {});

  function sqDist(a, b) {
    let s = 0;
    for (let i = 0; i < a.length; i++) { const d = a[i] - b[i]; s += d * d; }
    return s;
  }

  function dot(a, b) {
    let s = 0;
    for (let i = 0; i < a.length; i++) s += a[i] * b[i];
    return s;
  }

  function internalGamma(X) {
    const n = X.length, d = X[0].length;
    // 与 sklearn gamma='scale' 完全一致：1 / (n_features * X.var())，
    // 其中 var 为兼顾所有样本、所有通道的总体方差（ddof=0），而非各特征方差的平均
    let sum = 0, sumSq = 0;
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < d; j++) { const v = X[i][j]; sum += v; sumSq += v * v; }
    }
    const total = n * d;
    const mu = sum / total;
    const varr = sumSq / total - mu * mu;
    return 1 / (d * (varr > 0 ? varr : 1));
  }

  function makeKernel(kind, gamma, degree) {
    if (kind === 'linear') return function (a, b) { return dot(a, b); };
    if (kind === 'poly') return function (a, b) { return Math.pow(gamma * dot(a, b) + 1, degree || 3); };
    return function (a, b) { return Math.exp(-gamma * sqDist(a, b)); };
  }

  /**
   * 二分类 SMO 训练
   * @param {number[][]} X
   * @param {number[]} y 取值 +1 / -1
   * @param {object} opts {C, kernel, gamma, degree, tol}
   */
  function trainBinary(X, y, opts) {
    const n = X.length;
    const C = opts.C || 1;
    const tol = opts.tol || 1e-3;
    const gamma = opts.gamma > 0 ? opts.gamma : internalGamma(X);
    const K = makeKernel(opts.kernel || 'rbf', gamma, opts.degree);
    const maxIter = opts.maxIter || Math.min(60000, n * 200 + 2000);

    // 预计算核矩阵
    const KM = new Float64Array(n * n);
    for (let i = 0; i < n; i++) {
      for (let j = i; j < n; j++) {
        const v = K(X[i], X[j]);
        KM[i * n + j] = v;
        KM[j * n + i] = v;
      }
    }

    const alpha = new Float64Array(n);
    const E = new Float64Array(n);
    for (let i = 0; i < n; i++) E[i] = -y[i];   // 初始 f=0

    let b = 0, iter = 0, updates = 0, stall = 0;
    const tau = 1e-12;
    const inUp = new Uint8Array(n), inLow = new Uint8Array(n);

    // 工作集选择：libsvm WSS3（最大违反对 + 对偶目标下降最多），保证每步都有进展
    while (iter < maxIter) {
      iter++;

      let iStar = -1, maxUp = -Infinity, minLow = Infinity;
      for (let k = 0; k < n; k++) {
        const up = (y[k] > 0 && alpha[k] < C) || (y[k] < 0 && alpha[k] > 0);
        const low = (y[k] > 0 && alpha[k] > 0) || (y[k] < 0 && alpha[k] < C);
        inUp[k] = up ? 1 : 0;
        inLow[k] = low ? 1 : 0;
        const h = -E[k];
        if (up && h > maxUp) { maxUp = h; iStar = k; }
        if (low && h < minLow) minLow = h;
      }
      // 所有点满足 KKT（最大违反量 < tol）即收敛
      if (iStar < 0 || maxUp - minLow < tol) break;

      const Ei = E[iStar];
      const rowo = iStar * n;
      const Kii = KM[rowo + iStar];

      // 第二变量：使目标函数下降最多
      let jStar = -1, bestObj = Infinity;
      for (let k = 0; k < n; k++) {
        if (!inLow[k] || k === iStar) continue;
        const gap = E[k] - Ei;
        let aq = Kii + KM[k * n + k] - 2 * KM[rowo + k];
        if (aq <= 0) aq = tau;                     // 数值退化保护
        const obj = -(gap * gap) / aq;
        if (obj < bestObj) { bestObj = obj; jStar = k; }
      }
      if (jStar < 0) break;

      const yi = y[iStar], yj = y[jStar];
      const ai = alpha[iStar], aj = alpha[jStar];
      let L, H;
      if (yi !== yj) { L = Math.max(0, aj - ai); H = Math.min(C, C + aj - ai); }
      else { L = Math.max(0, ai + aj - C); H = Math.min(C, ai + aj); }
      if (H <= L) { if (++stall > n) break; continue; }

      const Kjj = KM[jStar * n + jStar], Kij = KM[rowo + jStar];
      const eta = 2 * Kij - Kii - Kjj;
      let ajNew;
      if (eta < 0) {
        ajNew = aj - (yj * (Ei - E[jStar])) / eta;
      } else {
        // 核退化时目标函数在该方向近似线性：直接推到边界
        ajNew = yj * (Ei - E[jStar]) > 0 ? H : L;
      }
      if (ajNew > H) ajNew = H;
      if (ajNew < L) ajNew = L;
      if (Math.abs(ajNew - aj) < 1e-12) { if (++stall > n) break; continue; }

      const aiNew = ai + yi * yj * (aj - ajNew);   // 约束保证落在 [0, C] 内
      const dAi = aiNew - ai, dAj = ajNew - aj;
      alpha[iStar] = aiNew;
      alpha[jStar] = ajNew;

      const bOld = b;
      const b1 = bOld - Ei - yi * dAi * Kii - yj * dAj * Kij;
      const b2 = bOld - E[jStar] - yi * dAi * Kij - yj * dAj * Kjj;
      if (aiNew > 1e-10 && aiNew < C - 1e-10) b = b1;
      else if (ajNew > 1e-10 && ajNew < C - 1e-10) b = b2;
      else b = (b1 + b2) / 2;

      const db = b - bOld;
      const rowo2 = jStar * n;
      for (let k = 0; k < n; k++) {
        E[k] += db + yi * dAi * KM[rowo + k] + yj * dAj * KM[rowo2 + k];
      }
      updates++;
      stall = 0;
    }

    // 收集支持向量
    const svX = [], svY = [], svA = [];
    for (let i = 0; i < n; i++) {
      if (alpha[i] > 1e-8) { svX.push(X[i]); svY.push(y[i]); svA.push(alpha[i]); }
    }

    return {
      kernel: opts.kernel || 'rbf',
      gamma: gamma,
      degree: opts.degree || 3,
      C: C,
      b: b,
      alpha: alpha,
      svX: svX,
      svY: svY,
      svA: svA,
      nSV: svX.length,
      updates: updates,
      iters: iter
    };
  }

  function decisionBinary(model, x) {
    const K = makeKernel(model.kernel, model.gamma, model.degree);
    let s = model.b;
    for (let i = 0; i < model.svX.length; i++) s += model.svA[i] * model.svY[i] * K(model.svX[i], x);
    return s;
  }

  /**
   * 通用训练入口
   * @param {number[][]} X 特征
   * @param {number[]} y 整数类别
   * @param {object} opts {C, kernel, gamma, degree, classes}
   */
  function train(X, y, opts) {
    opts = opts || {};
    const classes = opts.classes || Array.from(new Set(y)).sort(function (a, b) { return a - b; });
    if (classes.length < 2) throw new Error('至少需要 2 个类别才能训练分类器');

    const t0 = (global.performance && performance.now) ? performance.now() : Date.now();

    if (classes.length === 2) {
      const yb = y.map(function (v) { return v === classes[1] ? 1 : -1; });
      const m = trainBinary(X, yb, Object.assign({}, opts, { classes: classes }));
      m.classes = classes;
      m.multiclass = false;
      m.trainMs = ((global.performance && performance.now) ? performance.now() : Date.now()) - t0;
      m.gamma = m.gamma;
      m.opts = { C: opts.C, kernel: opts.kernel, gamma: opts.gamma, degree: opts.degree };
      return m;
    }

    // 一对一多分类
    const models = [];
    for (let a = 0; a < classes.length; a++) {
      for (let b = a + 1; b < classes.length; b++) {
        const idx = [];
        for (let i = 0; i < y.length; i++) if (y[i] === classes[a] || y[i] === classes[b]) idx.push(i);
        if (idx.length < 4) continue;
        const Xs = idx.map(function (i) { return X[i]; });
        const ys = idx.map(function (i) { return y[i] === classes[b] ? 1 : -1; });
        const m = trainBinary(Xs, ys, opts);
        m.pair = [classes[a], classes[b]];
        models.push(m);
      }
    }
    const trainMs = ((global.performance && performance.now) ? performance.now() : Date.now()) - t0;
    return {
      multiclass: true, classes: classes, models: models, trainMs: trainMs,
      nSV: models.reduce(function (s, m) { return s + m.nSV; }, 0),
      gamma: models.length ? models[0].gamma : 0,
      kernel: opts.kernel || 'rbf'
    };
  }

  /** 决策函数（多分类返回投票得分向量） */
  function decision(model, x) {
    if (!model.multiclass) return [decisionBinary(model, x)];
    const votes = new Array(model.classes.length).fill(0);
    const scores = new Array(model.classes.length).fill(0);
    model.models.forEach(function (m) {
      const d = decisionBinary(m, x);
      const ci = model.classes.indexOf(m.pair[0]);
      const cj = model.classes.indexOf(m.pair[1]);
      if (d > 0) { votes[cj]++; scores[cj] += d; scores[ci] -= d; }
      else { votes[ci]++; scores[ci] += -d; scores[cj] += d; }
    });
    return { votes: votes, scores: scores, binary: false };
  }

  /** 预测类别索引（models.classes 中的下标对应值） */
  function predict(model, x) {
    if (!model.multiclass) {
      const d = decisionBinary(model, x);
      return d >= 0 ? model.classes[1] : model.classes[0];
    }
    const r = decision(model, x);
    let best = 0;
    for (let i = 1; i < r.votes.length; i++) {
      if (r.votes[i] > r.votes[best] || (r.votes[i] === r.votes[best] && r.scores[i] > r.scores[best])) best = i;
    }
    return model.classes[best];
  }

  /** 二分类连续得分（用于 AUC / ROC） */
  function scoreBinary(model, x) {
    return decisionBinary(model, x);
  }

  /** 线性核权重向量（特征重要性） */
  function linearWeights(model) {
    if (model.multiclass || model.kernel !== 'linear') return null;
    const d = model.svX[0].length;
    const w = new Float64Array(d);
    for (let i = 0; i < model.svX.length; i++) {
      const a = model.svA[i] * model.svY[i];
      for (let j = 0; j < d; j++) w[j] += a * model.svX[i][j];
    }
    return Array.from(w);
  }

  EEG.SVM = { train, predict, decision, scoreBinary, linearWeights, makeKernel, sqDist, dot };
})(typeof window !== 'undefined' ? window : globalThis);
