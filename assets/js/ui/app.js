/* ============================================================
   app.js —— 实验流程编排与界面交互
   步骤：读取 → 滤波 → 特征 → SVM → 评价 → 可视化
   ============================================================ */
(function () {
  'use strict';

  const DSP = EEG.DSP;
  const IO = EEG.IO;
  const Features = EEG.Features;
  const Metrics = EEG.Metrics;
  const Charts = EEG.Charts;
  const PALETTE = Charts.PALETTE;

  // ---------------- 全局状态 ----------------
  const S = {
    dataset: null,
    active: [],
    filtered: null,
    features: null,
    model: null,
    done: { 1: false, 2: false, 3: false, 4: false, 5: false, 6: false }
  };

  const STEPS = [
    { id: 1, label: '数据读取', en: 'Read' },
    { id: 2, label: '滤波去噪', en: 'Denoise' },
    { id: 3, label: '特征提取', en: 'Features' },
    { id: 4, label: 'SVM 分类', en: 'SVM' },
    { id: 5, label: '性能评价', en: 'Report' },
    { id: 6, label: '结果可视化', en: 'Visual' }
  ];

  const $ = function (s) { return document.querySelector(s); };
  const $$ = function (s) { return Array.prototype.slice.call(document.querySelectorAll(s)); };
  function num(sel) { const raw = $(sel).value; if (raw == null || String(raw).trim() === '') return 0; const v = Number(raw); return Number.isFinite(v) ? v : 0; }
  function el(id) { return typeof id === 'string' ? document.getElementById(id) : id; }
  function esc(value) { return String(value == null ? '' : value).replace(/[&<>\"']/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '\"': '&quot;', "'": '&#39;' })[c]; }); }
  function csvCell(value) { const v = String(value == null ? '' : value); return /[\",\r\n]/.test(v) ? '\"' + v.replace(/\"/g, '\"\"') + '\"' : v; }

  function toast(msg, type) {
    const t = document.createElement('div');
    t.className = 'toast ' + (type || '');
    t.textContent = msg;
    $('#toasts').appendChild(t);
    setTimeout(function () {
      t.style.transition = 'opacity .3s, transform .3s';
      t.style.opacity = '0';
      t.style.transform = 'translateY(6px)';
      setTimeout(function () { t.remove(); }, 320);
    }, type === 'err' ? 5200 : 3000);
  }

  function logMsg(msg, cls) {
    const box = $('#pipelineLog');
    if (!box) return;
    const stamp = new Date().toTimeString().slice(0, 8);
    const div = document.createElement('div');
    const time = document.createElement('b');
    time.textContent = '[' + stamp + '] ';
    div.appendChild(time);
    const message = document.createElement(cls ? 'span' : 'span');
    if (cls) message.className = cls;
    message.textContent = String(msg);
    div.appendChild(message);
    box.appendChild(div);
    box.scrollTop = box.scrollHeight;
  }

  function tick(ms) { return new Promise(function (r) { setTimeout(r, ms || 16); }); }

  function labelName(i) {
    const names = (S.features && S.features.labelNames) || (S.dataset && S.dataset.labelNames) || null;
    if (names && names[i] != null) return names[i];
    return '类别 ' + i;
  }

  // ---------------- 导航 ----------------
  function buildNav() {
    const nav = $('#stepNav');
    nav.innerHTML = STEPS.map(function (s) {
      return '<button class="nav-item" data-step="' + s.id + '">' +
        '<span class="idx">0' + s.id + '</span>' +
        '<span class="lbl">' + s.label + '<em>' + s.en + '</em></span>' +
        '<span class="dot"></span></button>';
    }).join('');
    nav.addEventListener('click', function (e) {
      const btn = e.target.closest('.nav-item');
      if (btn) goStep(Number(btn.dataset.step));
    });
  }

  function goStep(n) {
    $$('.panel').forEach(function (p) { p.classList.remove('active'); });
    const panel = document.getElementById('panel-' + n);
    if (panel) panel.classList.add('active');
    $$('.nav-item').forEach(function (b) { b.classList.toggle('active', Number(b.dataset.step) === n); });
    $('.panels').scrollTop = 0;
    if (n === 6) renderGallery();
  }

  function updateProgress() {
    const done = Object.keys(S.done).filter(function (k) { return S.done[k]; }).length;
    $('#progressBar').style.width = (done / 6 * 100) + '%';
    $('#progressText').textContent = done + ' / 6 完成';
    STEPS.forEach(function (s) {
      const b = $('.nav-item[data-step="' + s.id + '"]');
      if (b) b.classList.toggle('done', !!S.done[s.id]);
    });
  }

  function setDone(n, ok) {
    S.done[n] = ok;
    const tag = document.getElementById('tagStep' + n);
    if (tag) {
      tag.className = 'tag ' + (ok ? 'ok' : 'mute');
      tag.textContent = ok ? '已完成' : '待运行';
    }
    updateProgress();
  }

  // ---------------- 数据加载 ----------------
  function updateChips() {
    const box = $('#datasetChips');
    const ds = S.dataset;
    if (!ds) { box.innerHTML = '<span class="chip">未加载数据</span>'; return; }
    const nm = ds.name.length > 18 ? ds.name.slice(0, 17) + '…' : ds.name;
    const items = [
      '<span class="chip">文件 <b>' + esc(nm) + '</b></span>',
      '<span class="chip">fs <b>' + ds.fs + '</b> Hz</span>',
      '<span class="chip">通道 <b>' + ds.channels.length + '</b></span>',
      '<span class="chip">时长 <b>' + ds.meta.duration.toFixed(1) + '</b> s</span>'
    ];
    if (ds.labels) items.push('<span class="chip">标签 <b>' + (ds.labelNames || []).length + '</b> 类</span>');
    box.innerHTML = items.join('');
  }

  function renderChannelList() {
    const ds = S.dataset;
    const box = $('#chanList');
    if (!ds) { box.innerHTML = '<span class="empty" style="width:100%">请先加载数据</span>'; return; }
    box.innerHTML = ds.channels.map(function (ch, i) {
      const on = S.active.indexOf(i) >= 0;
      return '<label class="chan ' + (on ? 'on' : '') + '" data-ci="' + i + '">' +
        '<input type="checkbox" ' + (on ? 'checked' : '') + '/>' + esc(ch.name) + '</label>';
    }).join('');
    box.onchange = function (e) {
      const wrap = e.target.closest('.chan');
      if (!wrap || e.target.tagName !== 'INPUT') return;
      const ci = Number(wrap.dataset.ci);
      const on = e.target.checked;
      wrap.classList.toggle('on', on);
      if (on && S.active.indexOf(ci) < 0) S.active.push(ci);
      if (!on) S.active = S.active.filter(function (v) { return v !== ci; });
      S.active.sort(function (a, b) { return a - b; });
      if (!S.active.length) {
        S.active = [ci]; e.target.checked = true; wrap.classList.add('on');
        toast('至少保留一个通道', 'err');
      }
      drawRaw();
    };
  }

  function renderDataset() {
    const ds = S.dataset;
    $('#dsStats').innerHTML =
      '<div class="stat accent"><i>采样点</i><b>' + ds.meta.samples.toLocaleString() + '</b></div>' +
      '<div class="stat"><i>通道数</i><b>' + ds.channels.length + '</b></div>' +
      '<div class="stat"><i>时长</i><b>' + ds.meta.duration.toFixed(1) + '<s>s</s></b></div>' +
      '<div class="stat"><i>采样率</i><b>' + ds.fs + '<s>Hz</s></b></div>';

    const note = $('#dsNote');
    const parts = ['<b>来源：</b>' + esc(ds.meta.source)];
    if (ds.meta.notes && ds.meta.notes.length) parts.push(ds.meta.notes.map(function (n) { return '· ' + esc(n); }).join('<br>'));
    if (ds.labels) {
      const counts = {};
      for (let i = 0; i < ds.labels.length; i++) counts[ds.labels[i]] = (counts[ds.labels[i]] || 0) + 1;
      parts.push('<b>标签分布：</b>' + (ds.labelNames || []).map(function (n, i) {
        return esc(n) + ' ' + (counts[i] || 0);
      }).join(' · '));
    } else {
      parts.push('<b>标签：</b>未检测到标签列（仍可完成读取 / 滤波 / 特征提取）');
    }
    note.innerHTML = parts.join('<br>');
    note.style.display = 'block';

    renderChannelList();
    updateChips();
    $('#btnExportData').disabled = false;
  }

  async function loadDataset(ds, quiet) {
    S.dataset = ds;
    S.active = ds.channels.map(function (_, i) { return i; }).slice(0, 12);
    S.filtered = null;
    S.features = null;
    S.model = null;
    S.done = { 1: false, 2: false, 3: false, 4: false, 5: false, 6: false };
    $('#filterTable tbody').innerHTML = '<tr><td colspan="5" style="color:#5f7391">执行滤波后显示</td></tr>';
    $('#cvTable tbody').innerHTML = '<tr><td colspan="4" style="color:#5f7391">训练后显示</td></tr>';
    $('#reportTable tbody').innerHTML = '<tr><td colspan="6" style="color:#5f7391">训练后自动生成</td></tr>';
    $('#btnResetFilter').disabled = true;
    $('#btnExportFeat').disabled = true;
    $('#btnExportModel').disabled = true;
    $('#filterPlan').textContent = '尚未执行';
    $('#featPlan').textContent = '尚未执行';
    $('#modelPlan').textContent = '尚未训练';
    $('#featNote').style.display = 'none';
    $('#filterStats').innerHTML =
      '<div class="stat"><i>原始 RMS</i><b>—</b></div><div class="stat"><i>滤波后 RMS</i><b>—</b></div>' +
      '<div class="stat"><i>50Hz 抑制</i><b>—</b></div><div class="stat"><i>基线漂移抑制</i><b>—</b></div>';
    $('#modelStats').innerHTML =
      '<div class="stat"><i>训练样本</i><b>—</b></div><div class="stat"><i>特征维数</i><b>—</b></div>' +
      '<div class="stat"><i>支持向量</i><b>—</b></div><div class="stat"><i>交叉验证准确率</i><b>—</b></div>' +
      '<div class="stat"><i>耗时</i><b>—</b></div>';
    $('#metricGrid').innerHTML =
      '<div class="stat"><i>准确率 Accuracy</i><b>—</b></div><div class="stat"><i>宏平均 F1</i><b>—</b></div>' +
      '<div class="stat"><i>精确率 Precision</i><b>—</b></div><div class="stat"><i>召回率 Recall</i><b>—</b></div>' +
      '<div class="stat"><i>特异性 Specificity</i><b>—</b></div><div class="stat"><i>AUC</i><b>—</b></div>';
    $('#featStats').innerHTML =
      '<div class="stat"><i>样本（epoch）</i><b>—</b></div><div class="stat"><i>特征维数</i><b>—</b></div>' +
      '<div class="stat"><i>类别数</i><b>—</b></div><div class="stat"><i>每类样本</i><b>—</b></div>';
    renderDataset();
    drawRaw();
    drawPSD();
    setDone(1, true);
    logMsg('已读取数据：' + ds.name + '（' + ds.meta.samples + ' 采样点 / ' + ds.channels.length + ' 通道 / ' + ds.fs + ' Hz）', 'ok');
    if (!quiet) toast('数据读取完成：' + ds.channels.length + ' 通道 / ' + ds.meta.duration.toFixed(1) + ' 秒');
  }

  async function handleFiles(files) {
    if (!files || !files.length) return;
    const file = files[0];
    try {
      toast('正在解析 ' + file.name + ' …');
      const ds = await IO.readFile(file, { fs: num('#fsInput'), unitMode: $('#unitSelect').value });
      await loadDataset(ds);
      goStep(2);
    } catch (e) {
      console.error(e);
      toast('读取失败：' + e.message, 'err');
      logMsg('读取失败：' + e.message, 'err');
    }
  }

  // ---------------- 通用绘图 ----------------
  function activeChannels() {
    if (!S.dataset) return [];
    return S.active.length ? S.active : S.dataset.channels.map(function (_, i) { return i; });
  }

  function setLegend(id, items) {
    const box = document.getElementById(id);
    if (!box) return;
    box.innerHTML = items.map(function (it) {
      return '<span><i style="background:' + it.color + '"></i>' + esc(it.name) + '</span>';
    }).join('');
  }

  function drawRaw(target) {
    const canvas = el(target || 'chartRaw');
    if (!canvas) return;
    const ds = S.dataset;
    if (!ds) return Charts.clear(canvas, '请先加载数据');
    const idx = activeChannels().slice(0, 6);
    const series = idx.map(function (ci, k) {
      const dec = IO.decimate(ds.channels[ci].data, 3200);
      return {
        name: ds.channels[ci].name, values: dec.values, x0: 0,
        dx: dec.dx / ds.fs, color: PALETTE[k % PALETTE.length], width: 1.05, alpha: 0.92
      };
    });
    Charts.line(canvas, {
      series: series, zeroLine: true,
      xLabel: '时间', xUnit: 's', yLabel: '幅值', yUnit: 'µV'
    });
    setLegend(target === 'gRaw' ? 'gRawLegend' : 'rawLegend', idx.map(function (ci, k) {
      return { name: ds.channels[ci].name, color: PALETTE[k % PALETTE.length] };
    }));
  }

  function drawFilterCompare(target) {
    const canvas = el(target || 'chartFilter');
    if (!canvas) return;
    if (!S.filtered) return Charts.clear(canvas, '执行滤波后显示前后对比');
    const ds = S.dataset, fs = ds.fs;
    const ci = activeChannels()[0];
    const win = Math.min(ds.meta.samples, Math.round(fs * 6));
    const raw = IO.decimate(ds.channels[ci].data, 2400, 0, win);
    const flt = IO.decimate(S.filtered.channels[ci].data, 2400, 0, win);
    Charts.line(canvas, {
      series: [
        { name: '原始信号', values: raw.values, x0: 0, dx: raw.dx / fs, color: '#f2637f', width: 1, alpha: 0.7 },
        { name: '滤波后', values: flt.values, x0: 0, dx: flt.dx / fs, color: '#35d0e0', width: 1.3 }
      ],
      zeroLine: true, xLabel: '时间', xUnit: 's', yLabel: '幅值', yUnit: 'µV'
    });
    setLegend(target === 'gFilter' ? 'gFilterLegend' : 'filterLegend', [
      { name: ds.channels[ci].name + ' 原始', color: '#f2637f' },
      { name: ds.channels[ci].name + ' 滤波后', color: '#35d0e0' }
    ]);
  }

  function avgPSD(useFiltered, idx) {
    const fs = S.dataset.fs;
    let acc = null, freqs = null;
    idx.forEach(function (ci) {
      const src = useFiltered ? S.filtered.channels[ci].data : S.dataset.channels[ci].data;
      const p = DSP.welchPSD(src, fs, { segmentLength: 512 });
      freqs = p.freqs;
      if (!acc) acc = new Float64Array(p.psd.length);
      for (let i = 0; i < p.psd.length; i++) acc[i] += p.psd[i] / idx.length;
    });
    return { freqs: freqs, psd: acc, dx: freqs && freqs.length > 1 ? freqs[1] - freqs[0] : 1 };
  }

  function toDB(psd) {
    const out = new Float64Array(psd.length);
    for (let i = 0; i < psd.length; i++) out[i] = 10 * Math.log10(psd[i] + 1e-12);
    return out;
  }

  function drawPSD(target) {
    const canvas = el(target || 'chartPsd');
    if (!canvas) return;
    const ds = S.dataset;
    if (!ds) return Charts.clear(canvas, '请先加载数据');
    const idx = activeChannels();
    const raw = avgPSD(false, idx);
    const series = [{
      name: '原始信号', values: toDB(raw.psd), x0: 0, dx: raw.dx, color: '#f2637f', width: 1.2, alpha: 0.85
    }];
    if (S.filtered) {
      const flt = avgPSD(true, idx);
      series.push({ name: '滤波后', values: toDB(flt.psd), x0: 0, dx: flt.dx, color: '#35d0e0', width: 1.5 });
    }
    Charts.line(canvas, {
      series: series,
      xRange: [0, Math.min(60, ds.fs / 2)],
      bands: [
        { lo: 1, hi: 4, label: 'δ' }, { lo: 4, hi: 8, label: 'θ' }, { lo: 8, hi: 13, label: 'α' },
        { lo: 13, hi: 30, label: 'β' }, { lo: 30, hi: 45, label: 'γ' }
      ],
      xLabel: '频率', xUnit: 'Hz', yLabel: '功率谱密度', yUnit: 'dB'
    });
    setLegend(target === 'gPsd' ? 'gPsdLegend' : 'psdLegend', S.filtered
      ? [{ name: '原始信号', color: '#f2637f' }, { name: '滤波后', color: '#35d0e0' }]
      : [{ name: '原始信号', color: '#f2637f' }]);
  }

  function bandValuesTable() {
    const f = S.features;
    return Features.BANDS.map(function (b) { return b.key; });
  }

  function drawBand(target) {
    const canvas = el(target || 'chartBand');
    if (!canvas) return;
    const f = S.features;
    if (!f) return Charts.clear(canvas, '提取特征后显示');
    const keys = bandValuesTable();
    const cats = Features.BANDS.map(function (b) { return b.name; });

    function meanBand(filterFn) {
      const vals = new Array(cats.length).fill(0);
      let n = 0;
      f.bandPower.forEach(function (bp, e) {
        if (filterFn && !filterFn(e)) return;
        keys.forEach(function (k, i) { vals[i] += bp[k]; });
        n++;
      });
      return vals.map(function (v) { return n ? v / n : 0; });
    }

    const groups = [];
    if (f.labels && f.classes && f.classes.length) {
      f.classes.forEach(function (c, ci) {
        groups.push({
          name: labelName(c),
          values: meanBand(function (e) { return f.labels[e] === c; }),
          color: PALETTE[ci % PALETTE.length]
        });
      });
    } else {
      groups.push({ name: '全部 epoch', values: meanBand(null), color: PALETTE[0] });
    }

    Charts.bars(canvas, { categories: cats, groups: groups, showValues: true, yLabel: '平均功率', yUnit: 'µV²' });
    setLegend(target === 'gBand' ? 'gBandLegend' : 'bandLegend', groups.map(function (g) {
      return { name: g.name, color: g.color };
    }));
  }

  function drawScatter(target) {
    const canvas = el(target || 'chartScatter');
    if (!canvas) return;
    const f = S.features;
    if (!f || !f.pca) return Charts.clear(canvas, '提取特征后显示');
    const pts = f.pca.scores.map(function (s, i) {
      const c = f.labels ? f.labels[i] : 0;
      const ci = f.classes ? Math.max(0, f.classes.indexOf(c)) : 0;
      return { x: s[0], y: s[1], color: PALETTE[ci % PALETTE.length] };
    });
    Charts.scatter(canvas, {
      points: pts, radius: 4.2,
      xLabel: 'PC1 (' + (f.pca.evr[0] * 100).toFixed(1) + '%)',
      yLabel: 'PC2 (' + (f.pca.evr[1] * 100).toFixed(1) + '%)'
    });
    setLegend(target === 'gScatter' ? 'gScatterLegend' : 'scatterLegend', f.labels && f.classes
      ? f.classes.map(function (c, i) { return { name: labelName(c), color: PALETTE[i % PALETTE.length] }; })
      : [{ name: '全部 epoch', color: PALETTE[0] }]);
  }

  function drawFeatTop(target) {
    const canvas = el(target || 'chartFeatTop');
    if (!canvas) return;
    const f = S.features;
    if (!f || !f.anova) return Charts.clear(canvas, '提取特征后显示');
    const order = f.anova.map(function (v, i) { return { v: v, n: f.names[i] }; })
      .sort(function (a, b) { return b.v - a.v; }).slice(0, 10);
    Charts.bars(canvas, {
      categories: order.map(function (o) { return o.n; }),
      groups: [{ name: 'ANOVA F', values: order.map(function (o) { return o.v; }), color: '#a78bfa' }],
      showValues: true, yLabel: 'F 值'
    });
  }

  function drawCV(target) {
    const canvas = el(target || 'chartCV');
    if (!canvas) return;
    const m = S.model;
    if (!m) return Charts.clear(canvas, '训练后显示');
    Charts.bars(canvas, {
      categories: m.folds.map(function (f) { return '第' + f.fold + '折'; }),
      groups: [{ name: '验证准确率', values: m.folds.map(function (f) { return f.acc * 100; }), color: '#4f8cff' }],
      showValues: true, yLabel: '准确率', yUnit: '%'
    });
  }

  function drawConfusion(target) {
    const canvas = el(target || 'chartConfusion');
    if (!canvas) return;
    const m = S.model;
    if (!m) return Charts.clear(canvas, '训练后显示');
    const names = m.classes.map(labelName);
    Charts.heatmap(canvas, { matrix: m.report.cm, rowLabels: names, colLabels: names });
  }

  function drawROC(target) {
    const canvas = el(target || 'chartRoc');
    if (!canvas) return;
    const m = S.model;
    if (!m) return Charts.clear(canvas, '训练后显示');
    if (!m.roc) return Charts.clear(canvas, m.classes.length > 2 ? '多分类任务不绘制 ROC' : '验证折缺少正负类，无法计算可靠 ROC');
    Charts.roc(canvas, { points: m.roc, auc: m.aucMean });
  }

  function renderGallery() {
    drawRaw('gRaw');
    drawFilterCompare('gFilter');
    drawPSD('gPsd');
    drawBand('gBand');
    drawScatter('gScatter');
    drawConfusion('gConfusion');
    drawROC('gRoc');
    drawCV('gCV');
    if (S.done[1] && S.done[3] && S.done[4] && S.done[5]) setDone(6, true);
  }

  // ---------------- 步骤 1 ----------------
  function bindStep1() {
    $('#btnDemo').addEventListener('click', async function () {
      await loadDataset(IO.generateDemo({ fs: 256, seconds: 120 }));
      goStep(2);
    });
    $('#btnExportData').addEventListener('click', function () {
      if (!S.dataset) return;
      IO.download('eeg-dataset.csv', IO.toCSV(S.dataset), 'text/csv;charset=utf-8');
      toast('已导出当前数据 CSV');
    });
    const input = $('#fileInput');
    $('#dropZone').addEventListener('click', function () { input.click(); });
    input.addEventListener('change', function () { handleFiles(input.files); input.value = ''; });
    ['dragenter', 'dragover'].forEach(function (ev) {
      $('#dropZone').addEventListener(ev, function (e) { e.preventDefault(); $('#dropZone').classList.add('over'); });
    });
    ['dragleave', 'drop'].forEach(function (ev) {
      $('#dropZone').addEventListener(ev, function (e) { e.preventDefault(); $('#dropZone').classList.remove('over'); });
    });
    $('#dropZone').addEventListener('drop', function (e) {
      if (e.dataTransfer && e.dataTransfer.files) handleFiles(e.dataTransfer.files);
    });
  }

  // ---------------- 步骤 2 ----------------
  function bindStep2() {
    $('#notchToggle').addEventListener('change', function () {
      $('#notchInput').disabled = !this.checked;
      $('#notchQInput').disabled = !this.checked;
    });
    $('#btnFilter').addEventListener('click', runFilter);
    $('#btnResetFilter').addEventListener('click', function () {
      S.filtered = null;
      S.features = null;
      S.model = null;
      setDone(2, false);
      setDone(3, false);
      setDone(4, false);
      setDone(5, false);
      setDone(6, false);
      $('#filterPlan').textContent = '已恢复原始信号';
      $('#btnResetFilter').disabled = true;
      $('#filterTable tbody').innerHTML = '<tr><td colspan="5" style="color:#5f7391">执行滤波后显示</td></tr>';
      drawFilterCompare();
      drawPSD();
      logMsg('已恢复原始信号，后续步骤需重新运行', 'warn');
    });
  }

  function runFilter() {
    if (!S.dataset) { toast('请先读取数据', 'err'); return; }
    const ds = S.dataset;
    const cfg = {
      fs: ds.fs,
      hp: num('#hpInput'),
      lp: num('#lpInput'),
      order: Number($('#orderSelect').value),
      notch: $('#notchToggle').checked,
      notchFreq: num('#notchInput'),
      notchQ: num('#notchQInput')
    };
    if (cfg.hp > 0 && cfg.lp > 0 && cfg.hp >= cfg.lp) { toast('高通截止必须小于低通截止', 'err'); return; }
    if (cfg.lp >= ds.fs / 2) { toast('低通截止需小于奈奎斯特频率 ' + (ds.fs / 2) + ' Hz', 'err'); return; }

    try {
      const t0 = performance.now();
      const out = { channels: [], cfg: cfg, stats: [] };
      let plan = [];
      ds.channels.forEach(function (ch) {
        const r = DSP.filterSignal(ch.data, ds.fs, cfg);
        plan = r.plan;
        out.channels.push({ name: ch.name, data: r.data });
      });

      const idx = activeChannels();
      let sumRaw = 0, sumFlt = 0, sumLine = 0, sumDrift = 0, cnt = 0;
      idx.forEach(function (ci) {
        const raw = ds.channels[ci].data, flt = out.channels[ci].data;
        const p0 = DSP.welchPSD(raw, ds.fs, { segmentLength: 512 });
        const p1 = DSP.welchPSD(flt, ds.fs, { segmentLength: 512 });
        const line0 = DSP.bandPower(p0.freqs, p0.psd, 48, 52);
        const line1 = DSP.bandPower(p1.freqs, p1.psd, 48, 52);
        const drift0 = DSP.bandPower(p0.freqs, p0.psd, 0.05, 0.5);
        const drift1 = DSP.bandPower(p1.freqs, p1.psd, 0.05, 0.5);
        const rms0 = DSP.rms(raw), rms1 = DSP.rms(flt);
        const lineDb = 10 * Math.log10((line0 + 1e-12) / (line1 + 1e-12));
        const driftDb = 10 * Math.log10((drift0 + 1e-12) / (drift1 + 1e-12));
        out.stats.push({ name: ds.channels[ci].name, rms0: rms0, rms1: rms1, lineDb: lineDb, driftDb: driftDb });
        sumRaw += rms0; sumFlt += rms1; sumLine += lineDb; sumDrift += driftDb; cnt++;
      });

      out.ms = performance.now() - t0;
      out.plan = plan;
      S.filtered = out;
      S.features = null;
      S.model = null;
      setDone(3, false);
      setDone(4, false);
      setDone(5, false);
      setDone(6, false);
      setDone(2, true);

      $('#filterPlan').textContent = plan.length ? plan.join(' + ') : '未启用任何滤波';
      $('#filterStats').innerHTML =
        '<div class="stat"><i>原始 RMS</i><b>' + (sumRaw / cnt).toFixed(2) + '<s>µV</s></b></div>' +
        '<div class="stat accent"><i>滤波后 RMS</i><b>' + (sumFlt / cnt).toFixed(2) + '<s>µV</s></b></div>' +
        '<div class="stat ok"><i>50Hz 抑制</i><b>' + (sumLine / cnt).toFixed(1) + '<s>dB</s></b></div>' +
        '<div class="stat ok"><i>基线漂移抑制</i><b>' + (sumDrift / cnt).toFixed(1) + '<s>dB</s></b></div>';

      $('#filterTable tbody').innerHTML = out.stats.map(function (s) {
        return '<tr><td>' + esc(s.name) + '</td><td>' + s.rms0.toFixed(2) + '</td><td>' + s.rms1.toFixed(2) +
          '</td><td>' + s.lineDb.toFixed(1) + ' dB</td><td>' + s.driftDb.toFixed(1) + ' dB</td></tr>';
      }).join('');
      $('#btnResetFilter').disabled = false;

      drawFilterCompare();
      drawPSD();
      logMsg('滤波完成：' + ($('#filterPlan').textContent) + '，耗时 ' + out.ms.toFixed(0) +
        ' ms，50Hz 平均抑制 ' + (sumLine / cnt).toFixed(1) + ' dB', 'ok');
      toast('滤波完成，工频抑制 ' + (sumLine / cnt).toFixed(1) + ' dB');
    } catch (e) {
      console.error(e);
      toast('滤波失败：' + e.message, 'err');
      logMsg('滤波失败：' + e.message, 'err');
    }
  }

  // ---------------- 步骤 3 ----------------
  function bindStep3() {
    $('#btnFeatures').addEventListener('click', runFeatures);
    $('#btnExportFeat').addEventListener('click', function () {
      const f = S.features;
      if (!f) return;
      const lines = [['epoch', 'window', 'label'].concat(f.names).map(csvCell).join(',')];
      f.X.forEach(function (row, i) {
        const lb = f.labels ? labelName(f.labels[i]) : '';
        lines.push([i + 1, f.epochNames[i], lb].concat(row.map(function (v) { return v.toFixed(8); })).map(csvCell).join(','));
      });
      IO.download('eeg-features.csv', lines.join('\n'), 'text/csv;charset=utf-8');
      toast('已导出特征矩阵 CSV');
    });
    $('#featNote').addEventListener('click', function (e) {
      if (e.target && e.target.id === 'btnSeqLabel') applySequentialLabels();
    });
  }

  function applySequentialLabels() {
    const ds = S.dataset;
    if (!ds) return;
    const mid = Math.floor(ds.meta.samples / 2);
    const arr = new Int32Array(ds.meta.samples);
    for (let i = 0; i < arr.length; i++) arr[i] = i < mid ? 0 : 1;
    ds.labels = arr;
    ds.labelNames = ['前半段', '后半段'];
    updateChips();
    logMsg('已按时间顺序将数据前后等分为两类（前半段 / 后半段）', 'warn');
    toast('已生成顺序标签，重新提取特征');
    runFeatures();
  }

  function runFeatures() {
    if (!S.dataset) { toast('请先读取数据', 'err'); return; }
    const ds = Object.assign({}, S.dataset, {
      channels: S.filtered ? S.filtered.channels : S.dataset.channels
    });
    const opts = {
      winSec: num('#winInput'),
      overlap: parseFloat($('#overlapSelect').value) || 0,
      scope: $('#scopeSelect').value
    };
    if (opts.winSec * ds.fs > ds.meta.samples) { toast('窗长超过数据总时长，请减小窗长', 'err'); return; }

    try {
      const t0 = performance.now();
      const res = Features.extract(ds, activeChannels(), opts);
      res.extractMs = performance.now() - t0;
      res.classes = res.labels
        ? Array.from(new Set(Array.from(res.labels))).sort(function (a, b) { return a - b; })
        : [];

      res.pruneRequested = $('#pruneToggle').checked;
      const pruneMsg = res.pruneRequested
        ? '冗余特征剪枝将在每一折训练集内部独立拟合，避免验证集信息泄漏'
        : '';

      const scaler = Features.fitScaler(res.X);
      const Xs = Features.applyScaler(res.X, scaler);
      res.pca = Features.pca2(Xs);
      res.anova = (res.labels && res.classes.length > 1)
        ? Features.anovaF(Xs, Array.from(res.labels), res.classes.length)
        : new Float64Array(res.names.length);

      S.features = res;
      S.model = null;
      setDone(4, false);
      setDone(5, false);
      setDone(6, false);
      setDone(3, true);

      const counts = res.classes.map(function (c) {
        let n = 0;
        for (let i = 0; i < res.labels.length; i++) if (res.labels[i] === c) n++;
        return n;
      });
      $('#featStats').innerHTML =
        '<div class="stat accent"><i>样本（epoch）</i><b>' + res.X.length + '</b></div>' +
        '<div class="stat"><i>特征维数</i><b>' + res.names.length + '</b></div>' +
        '<div class="stat"><i>类别数</i><b>' + (res.classes.length || 0) + '</b></div>' +
        '<div class="stat"><i>每类样本</i><b style="font-size:15px">' + (counts.length ? counts.join(' / ') : '—') + '</b></div>';
      $('#featPlan').textContent = '窗长 ' + opts.winSec + 's · 重叠 ' + (opts.overlap * 100) + '% · ' +
        (opts.scope === 'mean' ? '通道平均' : '全通道拼接') + ' · ' + res.extractMs.toFixed(0) + 'ms';

      const note = $('#featNote');
      note.style.display = 'block';
      if (!res.labels) {
        note.className = 'note warn';
        note.innerHTML = '<b>未检测到标签：</b>特征已提取，但有监督分类需要标签列。' +
          '可上传含 <code>label</code> 列的数据，或 <button class="btn sm soft" id="btnSeqLabel">按前后两半自动标注</button>';
      } else {
        note.className = 'note';
        note.innerHTML = '<b>特征集：</b>每个 epoch 提取 ' + (opts.scope === 'mean' ? 16 : '16 × 通道数') +
          ' 项特征（δ/θ/α/β/γ 相对功率、谱熵、Hjorth 移动性/复杂度、过零率、线长、偏度/峰度等）。' +
          (pruneMsg ? ' ' + pruneMsg + '。' : '') +
          ' 标签由每个时间窗内的多数表决得到。';
      }

      renderFeatTable();
      drawScatter();
      drawBand();
      drawFeatTop();
      logMsg('特征提取完成：' + res.X.length + ' 个 epoch × ' + res.names.length + ' 维特征，耗时 ' + res.extractMs.toFixed(0) + ' ms', 'ok');
      toast('特征提取完成：' + res.X.length + ' × ' + res.names.length);
      goStep(4);
    } catch (e) {
      console.error(e);
      toast('特征提取失败：' + e.message, 'err');
      logMsg('特征提取失败：' + e.message, 'err');
    }
  }

  function renderFeatTable() {
    const f = S.features;
    if (!f) return;
    const showF = f.names.slice(0, 10);
    document.querySelector('#featTable thead').innerHTML = '<tr><th>#</th><th>时间窗</th><th>标签</th>' +
      showF.map(function (n) { return '<th>' + esc(n) + '</th>'; }).join('') + '</tr>';
    const rows = [];
    for (let i = 0; i < Math.min(12, f.X.length); i++) {
      rows.push('<tr><td>' + (i + 1) + '</td><td class="txt">' + f.epochNames[i] + '</td><td class="txt">' +
        (f.labels ? esc(labelName(f.labels[i])) : '—') + '</td>' +
        showF.map(function (_, j) { return '<td>' + f.X[i][j].toFixed(3) + '</td>'; }).join('') + '</tr>');
    }
    $('#featTable tbody').innerHTML = rows.join('');
    $('#btnExportFeat').disabled = false;
  }

  // ---------------- 步骤 4 ----------------
  function bindStep4() {
    $('#btnTrain').addEventListener('click', runTrain);
    $('#btnExportModel').addEventListener('click', function () {
      const m = S.model;
      if (!m) return;
      const fm = m.finalModel;
      const obj = {
        task: 'EEG-SVM',
        createdAt: new Date().toISOString(),
        kernel: fm.kernel,
        C: fm.C,
        gamma: fm.gamma,
        classes: m.classes,
        labelNames: m.classes.map(labelName),
        featureNames: m.featureNames || S.features.names,
        scaler: m.scaler ? { mean: Array.from(m.scaler.mean), std: Array.from(m.scaler.std) } : null,
        bias: fm.b,
        supportVectors: fm.multiclass
          ? fm.models.map(function (mm) {
            return {
              pair: mm.pair, bias: mm.b,
              sv: mm.svX.map(function (x, i) { return { alpha: mm.svA[i], y: mm.svY[i], x: x }; })
            };
          })
          : fm.svX.map(function (x, i) { return { alpha: fm.svA[i], y: fm.svY[i], x: x }; }),
        cv: { k: m.k, meanAcc: m.meanAcc, stdAcc: m.stdAcc, folds: m.folds }
      };
      IO.download('eeg-svm-model.json', JSON.stringify(obj, null, 2), 'application/json');
      toast('已导出模型参数 JSON');
    });
  }

  function runTrain() {
    if (!S.features) { toast('请先执行特征提取', 'err'); return; }
    const f = S.features;
    if (!f.labels) { toast('当前数据没有标签，无法训练有监督模型', 'err'); return; }
    if (f.classes.length < 2) { toast('至少需要两个类别才能训练分类器', 'err'); return; }

    const kernel = $('#kernelSelect').value;
    const C = num('#cInput');
    const gRaw = $('#gammaInput').value.trim();
    const gamma = (!gRaw || gRaw.toLowerCase() === 'scale') ? 0 : Number(gRaw);
    if (!Number.isFinite(C) || C <= 0) { toast('SVM 惩罚系数 C 必须是大于 0 的有限数值', 'err'); return; }
    if (gRaw && gRaw.toLowerCase() !== 'scale' && (!Number.isFinite(gamma) || gamma <= 0)) { toast('核宽度 γ 必须输入 scale 或大于 0 的有限数值', 'err'); return; }
    const k = Number($('#kInput').value);
    const standardize = $('#stdToggle').checked;

    const X = f.X, y = Array.from(f.labels);
    if (X.length > 1500) {
      toast('当前浏览器版 SVM 为控制内存，单次最多处理 1500 个 epoch；请增大时间窗、降低重叠率或减少数据量。程序不会随机抽样后继续报告可能偏倚的指标。', 'err');
      return;
    }

    try {
      $('#modelPlan').textContent = '训练中…';
      const t0 = performance.now();
      const cv = Metrics.crossValidate(X, y, {
        k: k, C: C, kernel: kernel, gamma: gamma, standardize: standardize,
        labelNames: S.dataset.labelNames, classes: f.classes,
        purgeGap: Math.max(1, Math.ceil(f.epochInfo.win / f.epochInfo.step) - 1),
        pruneThreshold: f.pruneRequested ? 0.98 : null, featureNames: f.names
      });
      cv.wallMs = performance.now() - t0;
      cv.kernelName = kernel;
      cv.C = C;
      S.model = cv;
      setDone(4, true);

      $('#modelStats').innerHTML =
        '<div class="stat"><i>训练样本</i><b>' + cv.nSamples + '</b></div>' +
        '<div class="stat"><i>特征维数</i><b>' + cv.nFeatures + '</b></div>' +
        '<div class="stat"><i>支持向量</i><b>' + cv.finalModel.nSV + '</b></div>' +
        '<div class="stat accent"><i>交叉验证准确率</i><b>' + (cv.meanAcc * 100).toFixed(1) + '<s>%</s></b></div>' +
        '<div class="stat"><i>耗时</i><b>' + cv.wallMs.toFixed(0) + '<s>ms</s></b></div>';
      $('#modelPlan').textContent = (kernel === 'linear' ? '线性核' : kernel === 'rbf' ? 'RBF 核' : 'Poly 核') +
        ' · C=' + C + ' · γ=' + (cv.finalModel.gamma ? cv.finalModel.gamma.toFixed(4) : '—') + ' · ' + cv.k + ' 折 · 时间分块验证';

      $('#cvTable tbody').innerHTML = cv.folds.map(function (r) {
        const color = r.acc >= 0.8 ? '#33d69f' : r.acc >= 0.6 ? '#f5b942' : '#f2637f';
        return '<tr><td>' + r.fold + '</td><td>' + r.trainN + '</td><td>' + r.n +
          '</td><td><b style="color:' + color + '">' + (r.acc * 100).toFixed(1) + '%</b></td></tr>';
      }).join('');

      drawCV();
      $('#btnExportModel').disabled = false;

      logMsg('SVM 训练完成：' + cv.k + ' 折时间分块交叉验证准确率 ' + (cv.meanAcc * 100).toFixed(1) + '% ± ' +
        (cv.stdAcc * 100).toFixed(1) + '%，支持向量 ' + cv.finalModel.nSV + ' 个，耗时 ' + cv.wallMs.toFixed(0) + ' ms', 'ok');
      toast('交叉验证准确率 ' + (cv.meanAcc * 100).toFixed(1) + '%');
      buildReport();
      goStep(5);
    } catch (e) {
      console.error(e);
      toast('训练失败：' + e.message, 'err');
      logMsg('训练失败：' + e.message, 'err');
      $('#modelPlan').textContent = '训练失败';
    }
  }


  // ---------------- 步骤 5 ----------------
  function buildReport() {
    const m = S.model;
    if (!m) return;
    const rep = m.report;

    $('#metricGrid').innerHTML =
      '<div class="stat accent"><i>准确率 Accuracy</i><b>' + (rep.accuracy * 100).toFixed(1) + '<s>%</s></b></div>' +
      '<div class="stat ok"><i>宏平均 F1</i><b>' + rep.macroF1.toFixed(3) + '</b></div>' +
      '<div class="stat"><i>精确率 Precision</i><b>' + rep.macroPrecision.toFixed(3) + '</b></div>' +
      '<div class="stat"><i>召回率 Recall</i><b>' + rep.macroRecall.toFixed(3) + '</b></div>' +
      '<div class="stat"><i>宏平均特异性</i><b>' + (rep.perClass.reduce(function (sum, r) { return sum + r.specificity; }, 0) / rep.perClass.length).toFixed(3) + '</b></div>' +
      '<div class="stat ' + (m.aucMean == null ? '' : 'ok') + '"><i>AUC</i><b>' +
      (m.aucMean == null ? '不可计算' : m.aucMean.toFixed(3)) + '</b></div>';

    $('#reportTable tbody').innerHTML = rep.perClass.map(function (r) {
      return '<tr><td class="txt">' + esc(r.name) + '</td><td>' + r.precision.toFixed(3) + '</td><td>' + r.recall.toFixed(3) +
        '</td><td>' + r.f1.toFixed(3) + '</td><td>' + r.specificity.toFixed(3) + '</td><td>' + r.support + '</td></tr>';
    }).join('') +
      '<tr><td class="txt"><b>宏平均</b></td><td>' + rep.macroPrecision.toFixed(3) + '</td><td>' + rep.macroRecall.toFixed(3) +
      '</td><td>' + rep.macroF1.toFixed(3) + '</td><td>' +
      (rep.perClass.reduce(function (s, r) { return s + r.specificity; }, 0) / rep.perClass.length).toFixed(3) +
      '</td><td>' + rep.n + '</td></tr>';

    const rocNote = $('#rocNote');
    rocNote.style.display = 'block';
    if (!m.roc) {
      rocNote.textContent = m.classes.length > 2
        ? '当前为 ' + m.classes.length + ' 分类任务，当前报告未计算多分类 ROC/AUC。'
        : '二分类任务，但没有同时包含正负类别的有效验证折，无法可靠计算 ROC/AUC。';
    } else {
      rocNote.textContent = m.aucMean == null
        ? '二分类任务，但验证折未同时包含正负类别，无法可靠计算 AUC。'
        : 'AUC = ' + m.aucMean.toFixed(3) + '（' + m.aucFoldCount + ' 个同时包含正负类别的验证折均值；不合并不同折的决策分数）';
    }

    drawConfusion();
    drawROC();
    $('#conclusions').innerHTML = makeConclusions();
    setDone(5, true);
  }

  function makeConclusions() {
    const m = S.model, rep = m.report;
    const base = 1 / m.classes.length;
    const kernelText = m.kernelName === 'linear' ? '线性核' : m.kernelName === 'rbf' ? 'RBF 高斯核' : '3 阶多项式核';
    const aucText = m.aucMean == null ? '（当前数据未获得可用的 AUC）'
      : m.aucMean >= 0.95 ? '接近完美区分' : m.aucMean >= 0.9 ? '区分能力优秀'
        : m.aucMean >= 0.8 ? '区分能力良好' : m.aucMean >= 0.7 ? '区分能力中等' : '区分能力较弱';
    const items = [];

    items.push('实验数据共 <b>' + m.nSamples + '</b> 个 epoch、<b>' + m.nFeatures + '</b> 维特征（' +
      (S.features.scope === 'mean' ? '通道平均' : '全通道拼接') + '），共 <b>' + m.classes.length + '</b> 类：' +
      m.classes.map(function (c) { return esc(labelName(c)); }).join(' / ') + '，采用 <b>' + m.k + '</b> 折时间顺序分块交叉验证，并在折边界剔除相邻窗口。');
    items.push('SVM 模型（' + kernelText + '，C = ' + m.C + '）平均准确率 <b>' + (m.meanAcc * 100).toFixed(1) + '% ± ' +
      (m.stdAcc * 100).toFixed(1) + '%</b>，合并混淆矩阵准确率 <b>' + (rep.accuracy * 100).toFixed(1) +
      '%</b>，较随机猜测（' + (base * 100).toFixed(1) + '%）提升 <b>' +
      ((rep.accuracy - base) * 100).toFixed(1) + '</b> 个百分点。');
    items.push('ROC-AUC = <b>' + (m.aucMean == null ? 'N/A' : m.aucMean.toFixed(3)) + '</b>，' + aucText +
      '；宏平均 F1 = <b>' + rep.macroF1.toFixed(3) + '</b>，平衡准确率 = <b>' +
      (rep.balancedAccuracy * 100).toFixed(1) + '%</b>。');

    const sorted = rep.perClass.slice().sort(function (a, b) { return b.f1 - a.f1; });
    if (sorted.length > 1) {
      items.push('类别表现：<b>' + esc(sorted[0].name) + '</b> 识别最好（F1 = ' + sorted[0].f1.toFixed(3) +
        '），<b>' + esc(sorted[sorted.length - 1].name) + '</b> 相对较弱（F1 = ' +
        sorted[sorted.length - 1].f1.toFixed(3) + '）。');
    }

    const f = S.features;
    if (f && f.anova && f.anova.length) {
      const top = f.anova.map(function (v, i) { return { v: v, n: f.names[i] }; })
        .sort(function (a, b) { return b.v - a.v; }).slice(0, 3);
      if (top[0] && top[0].v > 0) {
        items.push('区分能力最强的特征为 <b>' + top.map(function (o) {
          return esc(o.n) + '（F=' + o.v.toFixed(1) + '）';
        }).join('、') + '</b>，说明这些频段/统计量在两类之间的差异最显著。');
      }
    }

    if (S.filtered && S.filtered.stats.length) {
      const avg = S.filtered.stats.reduce(function (s, r) { return s + r.lineDb; }, 0) / S.filtered.stats.length;
      items.push('预处理阶段 50Hz 工频干扰平均抑制 <b>' + avg.toFixed(1) + ' dB</b>；滤波链：' +
        (S.filtered.plan.length ? S.filtered.plan.join(' + ') : '未启用') + '。');
    }

    const sug = [];
    if (m.meanAcc < 0.75) sug.push('准确率偏低，可调整窗长/重叠率、增加样本量或对 C、γ 调参');
    if (m.stdAcc > 0.1) sug.push('各折波动较大，建议增加数据量或改用更稳定的分段方式');
    if (m.nSamples < 100) sug.push('样本量偏少（' + m.nSamples + '），交叉验证结果存在较大不确定性');
    items.push('建议：' + (sug.length ? sug.join('；') + '。' : '当前参数下模型表现稳定，可固定该配置用于后续实验。'));
    return items.map(function (t) { return '<li>' + t + '</li>'; }).join('');
  }

  // ---------------- 报告导出 ----------------
  async function exportReport() {
    if (!S.model) { toast('请先完成 SVM 训练', 'err'); return; }
    try {
      const stage = document.createElement('div');
      stage.style.cssText = 'position:fixed;left:-99999px;top:0;width:900px;z-index:-1';
      document.body.appendChild(stage);

      const defs = [
        ['① 原始脑电波形', drawRaw],
        ['② 滤波去噪效果', drawFilterCompare],
        ['③ 功率谱密度', drawPSD],
        ['④ 频带能量分布', drawBand],
        ['⑤ 特征空间分布（PCA）', drawScatter],
        ['⑥ 混淆矩阵', drawConfusion],
        ['⑦ ROC 曲线', drawROC],
        ['⑧ 交叉验证准确率', drawCV]
      ];
      const canvases = defs.map(function () {
        const wrap = document.createElement('div');
        wrap.style.cssText = 'width:880px;height:340px;margin-bottom:10px';
        const c = document.createElement('canvas');
        c.style.cssText = 'width:880px;height:340px;display:block';
        wrap.appendChild(c);
        stage.appendChild(wrap);
        return c;
      });
      await new Promise(function (r) { requestAnimationFrame(function () { r(); }); });
      const images = defs.map(function (d, i) {
        d[1](canvases[i]);
        return canvases[i].toDataURL('image/png');
      });
      document.body.removeChild(stage);

      const m = S.model, rep = m.report, ds = S.dataset;
      const now = new Date();
      const foldRows = m.folds.map(function (f) {
        return '<tr><td>第 ' + f.fold + ' 折</td><td>' + f.trainN + '</td><td>' + f.n + '</td><td>' +
          (f.acc * 100).toFixed(2) + '%</td></tr>';
      }).join('');
      const classRows = rep.perClass.map(function (r) {
        return '<tr><td>' + esc(r.name) + '</td><td>' + r.precision.toFixed(3) + '</td><td>' + r.recall.toFixed(3) +
          '</td><td>' + r.f1.toFixed(3) + '</td><td>' + r.support + '</td></tr>';
      }).join('');
      const filterRows = (S.filtered ? S.filtered.stats : []).map(function (s) {
        return '<tr><td>' + esc(s.name) + '</td><td>' + s.rms0.toFixed(2) + '</td><td>' + s.rms1.toFixed(2) + '</td><td>' +
          s.lineDb.toFixed(1) + '</td><td>' + s.driftDb.toFixed(1) + '</td></tr>';
      }).join('');
      const concl = makeConclusions();
      const secOffset = filterRows ? 1 : 0;

      const html = '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>EEG-SVM 实验报告</title><style>' +
        'body{margin:0;background:#f6f8fb;color:#1a2436;font-family:"Inter","Microsoft YaHei",sans-serif;line-height:1.65}' +
        '.page{max-width:960px;margin:0 auto;padding:44px 40px 70px;background:#fff}' +
        'h1{font-size:26px;margin:0 0 6px}h2{font-size:16px;margin:34px 0 12px;padding-left:10px;border-left:3px solid #0ea5b7;color:#0f172a}' +
        '.meta{color:#64748b;font-size:12.5px;border-bottom:1px solid #e2e8f0;padding-bottom:14px}' +
        'table{width:100%;border-collapse:collapse;font-size:12.5px;margin:8px 0 4px}' +
        'th,td{border:1px solid #e2e8f0;padding:7px 10px;text-align:left}th{background:#f1f5f9;font-weight:600}' +
        'td{font-family:"Consolas",monospace}td:first-child{font-family:inherit}' +
        '.cards{display:flex;flex-wrap:wrap;gap:12px;margin:14px 0}' +
        '.c{flex:1 1 150px;border:1px solid #e2e8f0;border-radius:10px;padding:12px 14px;background:#fbfdff}' +
        '.c i{display:block;font-style:normal;font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:#64748b}' +
        '.c b{font-family:"Consolas",monospace;font-size:21px;color:#0e7490}' +
        'img{width:100%;border:1px solid #e2e8f0;border-radius:10px;margin:8px 0 6px}' +
        '.fig{font-size:12px;color:#64748b;margin:0 0 18px}' +
        'ul{padding-left:20px}li{margin-bottom:6px}' +
        'footer{margin-top:36px;border-top:1px solid #e2e8f0;padding-top:12px;font-size:11.5px;color:#94a3b8}' +
        '</style></head><body><div class="page">' +
        '<h1>EEG + AI 实验报告</h1>' +
        '<div class="meta">数据：' + esc(ds.name) + ' ｜ 通道：' + ds.channels.length + ' ｜ 采样率：' + ds.fs +
        ' Hz ｜ 时长：' + ds.meta.duration.toFixed(1) + ' s ｜ 生成时间：' + now.toLocaleString('zh-CN') + '</div>' +

        '<h2>1. 实验概要</h2><div class="cards">' +
        '<div class="c"><i>交叉验证准确率</i><b>' + (rep.accuracy * 100).toFixed(1) + '%</b></div>' +
        '<div class="c"><i>宏平均 F1</i><b>' + rep.macroF1.toFixed(3) + '</b></div>' +
        '<div class="c"><i>AUC</i><b>' + (m.aucMean == null ? 'N/A' : m.aucMean.toFixed(3)) + '</b></div>' +
        '<div class="c"><i>特征维数</i><b>' + m.nFeatures + '</b></div>' +
        '<div class="c"><i>样本数</i><b>' + m.nSamples + '</b></div></div>' +
        '<p style="font-size:13px;color:#475569">流程：原始读取 → Butterworth 零相位带通 + 陷波 → 分窗特征提取 → SVM（' +
        (m.kernelName === 'linear' ? '线性核' : m.kernelName === 'rbf' ? 'RBF 核' : 'Poly 核') +
        '）分类 → ' + m.k + ' 折时间顺序分块验证（边界 purge）评价。</p>' +

        '<h2>2. 数据与预处理</h2><table><tr><th>项目</th><th>值</th></tr>' +
        '<tr><td>数据来源</td><td>' + esc(ds.meta.source) + '</td></tr>' +
        '<tr><td>采样率 / 时长</td><td>' + ds.fs + ' Hz / ' + ds.meta.duration.toFixed(1) + ' s</td></tr>' +
        '<tr><td>参与通道</td><td>' + activeChannels().map(function (i) { return esc(ds.channels[i].name); }).join(', ') + '</td></tr>' +
        '<tr><td>滤波链</td><td>' + (S.filtered ? (S.filtered.plan.join(' + ') || '未启用') : '未执行滤波') + '</td></tr>' +
        '<tr><td>分段设置</td><td>窗长 ' + (S.features.epochInfo.win / ds.fs).toFixed(2) + ' s，步长 ' +
        (S.features.epochInfo.step / ds.fs).toFixed(2) + ' s</td></tr></table>' +

        (filterRows ? '<h2>3. 去噪效果</h2><table><tr><th>通道</th><th>原始 RMS (µV)</th><th>滤波后 RMS (µV)</th><th>50Hz 抑制 (dB)</th><th>漂移抑制 (dB)</th></tr>' + filterRows + '</table>' : '') +

        '<h2>' + (3 + secOffset) + '. 模型性能</h2>' +
        '<table><tr><th>折</th><th>训练样本</th><th>验证样本</th><th>验证准确率</th></tr>' + foldRows + '</table>' +
        '<p style="font-size:12.5px;color:#475569">平均准确率 ' + (m.meanAcc * 100).toFixed(2) + '% ± ' +
        (m.stdAcc * 100).toFixed(2) + '%，支持向量 ' + m.finalModel.nSV + ' 个，训练耗时 ' + m.wallMs.toFixed(0) + ' ms。</p>' +
        '<table><tr><th>类别</th><th>精确率</th><th>召回率</th><th>F1</th><th>支持数</th></tr>' + classRows + '</table>' +

        '<h2>' + (4 + secOffset) + '. 结果图表</h2>' +
        defs.map(function (d, i) {
          return '<img src="' + images[i] + '" alt="' + d[0] + '"><div class="fig">' + d[0] + '</div>';
        }).join('') +

        '<h2>' + (5 + secOffset) + '. 结论</h2><ul>' + concl + '</ul>' +
        '<footer>本报告由 EEG·AI 实验平台自动生成；指标基于 ' + m.k + ' 折时间顺序分块交叉验证；折边界使用 purge，避免相邻窗口跨集合。</footer>' +
        '</div></body></html>';

      IO.download('EEG-SVM-实验报告.html', html, 'text/html;charset=utf-8');
      logMsg('已导出完整 HTML 评价报告', 'ok');
      toast('报告已导出');
    } catch (e) {
      console.error(e);
      toast('报告导出失败：' + e.message, 'err');
    }
  }

  function bindReportButtons() {
    $('#btnDownloadHTML').addEventListener('click', exportReport);
    $('#btnDownloadJSON').addEventListener('click', function () {
      const m = S.model;
      if (!m) { toast('请先完成训练', 'err'); return; }
      const payload = {
        dataset: { name: S.dataset.name, fs: S.dataset.fs, channels: S.dataset.channels.length, duration: S.dataset.meta.duration },
        filter: S.filtered ? { plan: S.filtered.plan, cfg: S.filtered.cfg } : null,
        features: { count: m.nFeatures, names: S.features.names, epochs: m.nSamples },
        model: { kernel: m.kernelName, C: m.C, gamma: m.finalModel.gamma, k: m.k, supportVectors: m.finalModel.nSV },
        metrics: {
          accuracy: m.report.accuracy, macroF1: m.report.macroF1, macroPrecision: m.report.macroPrecision,
          macroRecall: m.report.macroRecall, balancedAccuracy: m.report.balancedAccuracy,
          aucMean: m.aucMean, aucFoldCount: m.aucFoldCount, aucPooled: null,
          confusionMatrix: m.report.cm, classes: m.classes.map(labelName), perClass: m.report.perClass
        },
        folds: m.folds,
        generatedAt: new Date().toISOString()
      };
      IO.download('eeg-metrics.json', JSON.stringify(payload, null, 2), 'application/json');
      toast('指标 JSON 已导出');
    });
    $('#btnDownloadPred').addEventListener('click', function () {
      const m = S.model;
      if (!m) { toast('请先完成训练', 'err'); return; }
      const lines = ['epoch,window,true_label,predicted,correct,decision_score'];
      m.yTrue.forEach(function (t, i) {
        const p = m.yPred[i];
        const s = m.scoreInfo[i] ? m.scoreInfo[i].score.toFixed(4) : '';
        lines.push([i + 1, S.features.epochNames[i], labelName(t), labelName(p), t === p ? 1 : 0, s].map(csvCell).join(','));
      });
      IO.download('eeg-predictions.csv', lines.join('\n'), 'text/csv;charset=utf-8');
      toast('逐样本预测已导出');
    });
  }

  // ---------------- 一键运行 ----------------
  async function runAll() {
    const btn = $('#btnRunAll');
    if (btn.disabled) return;
    btn.disabled = true;
    btn.textContent = '运行中…';
    try {
      if (!S.dataset) {
        logMsg('未检测到数据，自动载入演示数据');
        await loadDataset(IO.generateDemo({ fs: 256, seconds: 120 }), true);
      }
      goStep(2); await tick(120);
      runFilter(); await tick(160);
      goStep(3); await tick(120);
      runFeatures(); await tick(160);
      goStep(4); await tick(120);
      runTrain(); await tick(160);
      goStep(6); await tick(200);
      renderGallery();
      logMsg('全流程执行完毕', 'ok');
      toast('全流程执行完毕');
    } catch (e) {
      console.error(e);
      toast('流程中断：' + e.message, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = '一键运行全流程';
    }
  }

  // ---------------- 初始化 ----------------
  function bindPNG() {
    document.addEventListener('click', function (e) {
      const btn = e.target.closest('[data-png]');
      if (!btn) return;
      const c = document.getElementById(btn.dataset.png);
      if (c) Charts.toPNG(c, (btn.dataset.name || 'chart') + '.png');
    });
  }

  function drawBrandWave() {
    const c = document.getElementById('brandWave');
    if (!c) return;
    const ctx = c.getContext('2d');
    const w = c.width, h = c.height;
    ctx.clearRect(0, 0, w, h);
    ctx.strokeStyle = '#35d0e0';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    for (let x = 0; x < w; x++) {
      const t = x / w;
      const y = h / 2 + Math.sin(t * Math.PI * 6.2) * 5 * Math.sin(t * Math.PI) + Math.sin(t * 23) * 2.2 * (1 - t);
      if (x === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }

  function init() {
    buildNav();
    bindStep1();
    bindStep2();
    bindStep3();
    bindStep4();
    bindReportButtons();
    bindPNG();
    $('#btnRunAll').addEventListener('click', runAll);
    $('#btnExportReport').addEventListener('click', exportReport);
    drawBrandWave();
    updateProgress();
    ['chartFilter', 'chartPsd', 'chartBand', 'chartScatter', 'chartFeatTop', 'chartCV', 'chartConfusion', 'chartRoc']
      .forEach(function (id) {
        const c = document.getElementById(id);
        if (c) Charts.clear(c, '暂无数据');
      });
    Charts.clear(document.getElementById('chartRaw'), '请先加载数据，或点击「载入演示数据」');
    logMsg('平台就绪，等待数据输入');
    goStep(1);
  }

  window.EEGApp = { exportReport: exportReport, state: S, renderGallery: renderGallery };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
