/* ============================================================
   metrics.js —— 模型性能评价
   时间顺序分块交叉验证、混淆矩阵、精确率/召回率/F1、ROC-AUC
   ============================================================ */
(function (global) {
  'use strict';
  const EEG = (global.EEG = global.EEG || {});

  function seededShuffle(arr, rnd) {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1));
      const t = arr[i]; arr[i] = arr[j]; arr[j] = t;
    }
    return arr;
  }

  /** 分层 K 折划分 */
  function stratifiedFolds(labels, k, seed) {
    const rnd = EEG.IO.mulberry32(seed || 42);
    const byClass = {};
    labels.forEach(function (l, i) { (byClass[l] = byClass[l] || []).push(i); });
    Object.keys(byClass).forEach(function (c) { seededShuffle(byClass[c], rnd); });

    const folds = [];
    for (let f = 0; f < k; f++) folds.push([]);
    Object.keys(byClass).forEach(function (c) {
      byClass[c].forEach(function (idx, i) { folds[i % k].push(idx); });
    });
    // 保证每折内部样本顺序随机
    folds.forEach(function (f) { seededShuffle(f, rnd); });
    return folds;
  }

  /** 时间顺序分块交叉验证：不随机打散相邻 epoch，降低时序泄漏风险 */
  function blockedFolds(n, k) {
    const folds = [];
    for (let f = 0; f < k; f++) {
      const start = Math.floor(f * n / k);
      const end = Math.floor((f + 1) * n / k);
      const indices = [];
      for (let i = start; i < end; i++) indices.push(i);
      folds.push(indices);
    }
    return folds;
  }

  function confusionMatrix(yTrue, yPred, classes) {
    const idx = Object.create(null);
    classes.forEach(function (c, i) { idx[c] = i; });
    const m = classes.map(function () { return new Array(classes.length).fill(0); });
    for (let i = 0; i < yTrue.length; i++) {
      const a = idx[yTrue[i]], b = idx[yPred[i]];
      if (a == null || b == null) continue;
      m[a][b]++;
    }
    return m;
  }

  function report(yTrue, yPred, classes, names) {
    const cm = confusionMatrix(yTrue, yPred, classes);
    const n = yTrue.length;
    let correct = 0;
    for (let i = 0; i < classes.length; i++) correct += cm[i][i];

    const perClass = classes.map(function (c, i) {
      let tp = cm[i][i], fp = 0, fn = 0, support = 0;
      for (let j = 0; j < classes.length; j++) {
        if (j !== i) { fp += cm[j][i]; fn += cm[i][j]; }
        support += cm[i][j];
      }
      const precision = tp + fp > 0 ? tp / (tp + fp) : 0;
      const recall = tp + fn > 0 ? tp / (tp + fn) : 0;
      const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
      let tn = 0;
      for (let a = 0; a < classes.length; a++) for (let b = 0; b < classes.length; b++) {
        if (a !== i && b !== i) tn += cm[a][b];
      }
      const specificity = tn + fp > 0 ? tn / (tn + fp) : 0;
      return {
        label: c, name: (names && names[c]) || ('类别 ' + c),
        precision: precision, recall: recall, f1: f1, specificity: specificity,
        support: support, tp: tp, fp: fp, fn: fn, tn: tn
      };
    });

    const macroP = perClass.reduce(function (s, r) { return s + r.precision; }, 0) / classes.length;
    const macroR = perClass.reduce(function (s, r) { return s + r.recall; }, 0) / classes.length;
    const macroF = perClass.reduce(function (s, r) { return s + r.f1; }, 0) / classes.length;
    const weightedF = perClass.reduce(function (s, r) { return s + r.f1 * r.support; }, 0) / Math.max(1, n);
    const balanced = perClass.reduce(function (s, r) { return s + r.recall; }, 0) / classes.length;

    return {
      cm: cm, classes: classes, n: n, correct: correct,
      accuracy: n ? correct / n : 0,
      macroPrecision: macroP, macroRecall: macroR, macroF1: macroF,
      weightedF1: weightedF, balancedAccuracy: balanced,
      perClass: perClass
    };
  }

  /** AUC（Mann–Whitney U 秩和法），正类为 posVal */
  function auc(scores, yTrue, posVal) {
    const pos = [], neg = [];
    for (let i = 0; i < scores.length; i++) {
      if (yTrue[i] === posVal) pos.push(scores[i]); else neg.push(scores[i]);
    }
    if (!pos.length || !neg.length) return 0;
    const all = pos.map(function (s) { return { s: s, y: 1 }; })
      .concat(neg.map(function (s) { return { s: s, y: 0 }; }));
    all.sort(function (a, b) { return a.s - b.s; });
    // 处理并列：平均秩
    let rank = 1, i = 0, sumRankPos = 0;
    while (i < all.length) {
      let j = i;
      while (j + 1 < all.length && all[j + 1].s === all[i].s) j++;
      const avg = (rank + (rank + (j - i))) / 2;
      for (let k = i; k <= j; k++) if (all[k].y === 1) sumRankPos += avg;
      rank += (j - i + 1);
      i = j + 1;
    }
    const nPos = pos.length, nNeg = neg.length;
    return (sumRankPos - (nPos * (nPos + 1)) / 2) / (nPos * nNeg);
  }

  /** ROC 曲线点 */
  function rocCurve(scores, yTrue, posVal, steps) {
    const pairs = scores.map(function (s, i) { return { s: s, y: yTrue[i] === posVal ? 1 : 0 }; });
    pairs.sort(function (a, b) { return b.s - a.s; });
    const P = pairs.filter(function (p) { return p.y === 1; }).length;
    const N = pairs.length - P;
    const pts = [{ fpr: 0, tpr: 0 }];
    let tp = 0, fp = 0, last = Infinity;
    for (let i = 0; i < pairs.length; i++) {
      if (pairs[i].s !== last) {
        pts.push({ fpr: N ? fp / N : 0, tpr: P ? tp / P : 0 });
        last = pairs[i].s;
      }
      if (pairs[i].y === 1) tp++; else fp++;
    }
    pts.push({ fpr: 1, tpr: 1 });
    // 欠采样，避免过长
    const limit = steps || 400;
    if (pts.length > limit) {
      const out = [];
      for (let i = 0; i < limit; i++) out.push(pts[Math.round((i * (pts.length - 1)) / (limit - 1))]);
      return out;
    }
    return pts;
  }

  /**
   * 各折 ROC 曲线在公共 FPR 网格上求平均
   * 不同折的决策函数尺度不同，把各折决策值直接合并后画 ROC 是不严谨的，
   * 正确做法是先按折画 ROC，再对 TPR 取平均（对应"各折 AUC 均值"这一指标）
   */
  function meanRoc(curves, steps) {
    const m = steps || 200;
    const grid = [];
    for (let i = 0; i <= m; i++) grid.push(i / m);
    const sumTpr = new Float64Array(grid.length);
    curves.forEach(function (pts) {
      let j = 0;
      for (let i = 0; i < grid.length; i++) {
        const f = grid[i];
        while (j + 1 < pts.length && pts[j + 1].fpr <= f) j++;
        let tpr = pts[j].tpr;
        if (j + 1 < pts.length && pts[j + 1].fpr > pts[j].fpr) {
          const w = (f - pts[j].fpr) / (pts[j + 1].fpr - pts[j].fpr);
          tpr = pts[j].tpr + w * (pts[j + 1].tpr - pts[j].tpr);
        }
        sumTpr[i] += tpr;
      }
    });
    const out = [];
    for (let i = 0; i < grid.length; i++) {
      out.push({ fpr: grid[i], tpr: sumTpr[i] / Math.max(1, curves.length) });
    }
    return out;
  }

  /**
   * 时间顺序分块交叉验证 + 最终模型训练
   * @param {number[][]} X
   * @param {number[]} y
   * @param {object} opts {k, C, kernel, gamma, degree, standardize, seed, classes}
   */
  function crossValidate(X, y, opts) {
    opts = opts || {};
    const F = EEG.Features;
    if (!Array.isArray(X) || !X.length || !Array.isArray(y) || y.length !== X.length) throw new Error('特征矩阵 X 与标签 y 必须是非空且等长的数组');
    const dimension = X[0] && X[0].length;
    if (!dimension) throw new Error('特征矩阵没有特征列');
    X.forEach(function (row, i) {
      if (!row || row.length !== dimension) throw new Error('第 ' + (i + 1) + ' 个样本的特征维数不一致');
      row.forEach(function (v, j) { if (!Number.isFinite(v)) throw new Error('第 ' + (i + 1) + ' 个样本第 ' + (j + 1) + ' 个特征不是有限数值'); });
      if (y[i] == null || !Number.isFinite(Number(y[i]))) throw new Error('第 ' + (i + 1) + ' 个样本标签无效');
    });
    const SVM = EEG.SVM;
    const requestedK = Number(opts.k || 5);
    if (!Number.isInteger(requestedK) || requestedK < 2 || requestedK > 10) throw new Error('交叉验证折数必须是 2–10 的整数');
    const k = requestedK;
    const C = Number(opts.C == null ? 1 : opts.C);
    if (!Number.isFinite(C) || C <= 0) throw new Error('SVM 惩罚系数 C 必须大于 0');
    if (opts.gamma != null && Number(opts.gamma) !== 0 && (!Number.isFinite(Number(opts.gamma)) || Number(opts.gamma) < 0)) throw new Error('SVM γ 必须为 0（scale）或正数');
    const classes = Array.from(new Set(y)).sort(function (a, b) { return a - b; });
    if (opts.classes && (opts.classes.length !== classes.length || opts.classes.some(function (c) { return classes.indexOf(c) < 0; }))) throw new Error('传入的类别列表与标签 y 不一致');
    if (classes.length < 2) throw new Error('数据中只有一个类别，无法训练分类器');

    // 每类样本数不足时自动降折
    const counts = classes.map(function (c) { return y.filter(function (v) { return v === c; }).length; });
    const minCount = Math.min.apply(null, counts);
    if (minCount < 2) throw new Error('每个类别至少需要 2 个样本（当前最少一类只有 ' + minCount + ' 个）');
    const realK = Math.max(2, Math.min(k, minCount));

    const folds = blockedFolds(y.length, realK);
    const purgeGap = Number.isInteger(opts.purgeGap) && opts.purgeGap >= 0 ? opts.purgeGap : 1;
    const foldResults = [];
    const yTrueAll = [], yPredAll = [], scoreAll = [];
    let lastModel = null;

    for (let f = 0; f < realK; f++) {
      const validIdx = folds[f];
      const validStart = validIdx[0], validEnd = validIdx[validIdx.length - 1];
      const trainIdx = [];
      for (let i = 0; i < y.length; i++) {
        if (i < validStart - purgeGap || i > validEnd + purgeGap) trainIdx.push(i);
      }
      if (!validIdx.length || !trainIdx.length) continue;
      const trainClasses = new Set(trainIdx.map(function (i) { return y[i]; }));
      const missingTrainClasses = classes.filter(function (c) { return !trainClasses.has(c); });
      if (missingTrainClasses.length) {
        throw new Error('时间分块交叉验证的第 ' + (f + 1) + ' 折训练集缺少类别 ' + missingTrainClasses.join(', ') + '。这通常表示标签只出现在单一连续时间段；请提供多段独立实验记录，或重新设计验证方案。程序不会退回随机拆分来掩盖时序泄漏。');
      }

      let Xtr = trainIdx.map(function (i) { return X[i]; });
      let Xva = validIdx.map(function (i) { return X[i]; });
      if (opts.pruneThreshold != null) {
        const pr = F.pruneCorrelated(Xtr, opts.featureNames || [], opts.pruneThreshold);
        Xtr = F.subsetColumns(Xtr, pr.keep);
        Xva = F.subsetColumns(Xva, pr.keep);
      }
      if (!Xtr[0] || !Xtr[0].length) throw new Error('特征剪枝后没有剩余特征');
      if (opts.standardize !== false) {
        const sc = F.fitScaler(Xtr);
        Xtr = F.applyScaler(Xtr, sc);
        Xva = F.applyScaler(Xva, sc);
      }
      const ytr = trainIdx.map(function (i) { return y[i]; });
      const yva = validIdx.map(function (i) { return y[i]; });

      const model = SVM.train(Xtr, ytr, {
        C: opts.C, kernel: opts.kernel, gamma: opts.gamma, degree: opts.degree, classes: classes
      });

      const pred = Xva.map(function (x) { return SVM.predict(model, x); });
      let correct = 0;
      for (let i = 0; i < yva.length; i++) if (pred[i] === yva[i]) correct++;

      foldResults.push({ fold: f + 1, n: yva.length, trainN: ytr.length, acc: correct / yva.length, model: model });
      yTrueAll.push.apply(yTrueAll, yva);
      yPredAll.push.apply(yPredAll, pred);

      if (!model.multiclass) {
        Xva.forEach(function (x, i) { scoreAll.push({ score: SVM.scoreBinary(model, x), y: yva[i], fold: f, acc: pred[i] === yva[i] }); });
      }
      lastModel = model;
    }

    const rep = report(yTrueAll, yPredAll, classes, opts.labelNames);
    const foldAcc = foldResults.map(function (r) { return r.acc; });
    const meanAcc = foldAcc.reduce(function (a, b) { return a + b; }, 0) / Math.max(1, foldAcc.length);
    const varAcc = foldAcc.reduce(function (s, a) { return s + (a - meanAcc) * (a - meanAcc); }, 0) / Math.max(1, foldAcc.length - 1);

    // 最终模型：全部数据训练，用于部署/导出
    let Xall = X;
    let scaler = null;
    let featureIndices = X[0].map(function (_, i) { return i; });
    if (opts.pruneThreshold != null) {
      const finalPrune = F.pruneCorrelated(X, opts.featureNames || [], opts.pruneThreshold);
      featureIndices = finalPrune.keep;
      Xall = F.subsetColumns(X, featureIndices);
      if (!featureIndices.length) throw new Error('最终特征剪枝后没有剩余特征');
    }
    if (opts.standardize !== false) {
      scaler = F.fitScaler(X);
      Xall = F.applyScaler(X, scaler);
    }
    const finalModel = SVM.train(Xall, y, {
      C: opts.C, kernel: opts.kernel, gamma: opts.gamma, degree: opts.degree, classes: classes
    });

    let aucMean = null, roc = null, pooledAuc = null, aucFoldCount = 0;
    if (!finalModel.multiclass) {
      const positives = classes[1];
      const foldCurves = [];
      foldResults.filter(function (r) { return !r.model.multiclass; }).forEach(function (r) {
        const scores = scoreAll.filter(function (s) { return s.fold === r.fold - 1; });
        const hasPos = scores.some(function (s) { return s.y === positives; });
        const hasNeg = scores.some(function (s) { return s.y !== positives; });
        if (hasPos && hasNeg) foldCurves.push(rocCurve(scores.map(function (s) { return s.score; }),
          scores.map(function (s) { return s.y; }), positives));
      });
      aucFoldCount = foldCurves.length;
      const aucs = foldCurves.map(function (pts) {
        let area = 0;
        for (let i = 1; i < pts.length; i++) {
          area += (pts[i].fpr - pts[i - 1].fpr) * (pts[i].tpr + pts[i - 1].tpr) / 2;
        }
        return area;
      });
      aucMean = aucs.length ? aucs.reduce(function (a, b) { return a + b; }, 0) / aucs.length : null;
      // 曲线用各折 ROC 的平均；不再用跨折合并的决策值作图
      roc = foldCurves.length ? meanRoc(foldCurves) : null;
      // 不跨折合并不同模型的决策分数：各折分数尺度可能不同，pooled AUC 不具可比性。
      pooledAuc = null;
    }

    return {
      folds: foldResults.map(function (r) { return { fold: r.fold, n: r.n, trainN: r.trainN, acc: r.acc }; }),
      cvStrategy: 'chronological-blocked-purged', purgeGap: purgeGap,
      k: realK,
      autoK: realK !== k,
      meanAcc: meanAcc,
      stdAcc: Math.sqrt(Math.max(0, varAcc)),
      report: rep,
      yTrue: yTrueAll,
      yPred: yPredAll,
      scoreInfo: scoreAll,
      aucMean: aucMean,
      aucFoldCount: aucFoldCount,
      aucPooled: pooledAuc,
      roc: roc,
      finalModel: finalModel,
      scaler: scaler,
      classes: classes,
      trainMs: finalModel.trainMs,
      nSamples: X.length,
      nFeatures: featureIndices.length,
      featureIndices: featureIndices,
      featureNames: featureIndices.map(function (i) { return (opts.featureNames || [])[i] || ('feature_' + i); })
    };
  }

  EEG.Metrics = { stratifiedFolds, blockedFolds, confusionMatrix, report, auc, rocCurve, meanRoc, crossValidate };
})(typeof window !== 'undefined' ? window : globalThis);
