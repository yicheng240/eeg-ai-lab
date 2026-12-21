/* ============================================================
   io.js —— 原始 EEG 数据读取
   支持：CSV / TXT / TSV（自动识别分隔符与表头）、EDF / EDF+、内置演示数据
   ============================================================ */
(function (global) {
  'use strict';
  const EEG = (global.EEG = global.EEG || {});

  // ---------------- 随机数（可复现） ----------------
  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function gaussianFrom(rnd) {
    let u = 0, v = 0;
    while (u === 0) u = rnd();
    while (v === 0) v = rnd();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }

  // ---------------- 演示数据合成 ----------------
  /**
   * 合成双条件 EEG（闭眼 α 节律 / 睁眼 β 节律）
   * 数据带 50Hz 工频干扰、基线漂移与随机噪声，用于完整走通流程
   */
  function generateDemo(opts) {
    opts = opts || {};
    const fs = opts.fs || 256;
    const seconds = opts.seconds || 120;
    const seed = opts.seed || 20240601;
    const names = opts.channels || ['Fz', 'Cz', 'Pz', 'Oz'];
    const n = Math.round(fs * seconds);
    const rnd = mulberry32(seed);
    const blockSec = 6;                       // 每 6 秒切换一次条件
    const blockLen = Math.round(blockSec * fs);
    const labels = new Int32Array(n);

    // 通道位置权重（枕区 α 更强、额区 β 更强）
    const alphaW = [0.30, 0.62, 0.95, 1.30];
    const betaW = [1.15, 1.0, 0.72, 0.55];

    const channels = names.map((name, ci) => {
      const data = new Float64Array(n);
      let ar = 0;
      // 随机相位，避免各通道完全相干
      const phaseA = [rnd() * 6.28, rnd() * 6.28, rnd() * 6.28];
      const phaseB = [rnd() * 6.28, rnd() * 6.28, rnd() * 6.28];
      for (let i = 0; i < n; i++) {
        const t = i / fs;
        const block = Math.floor(i / blockLen);
        const cond = block % 2;                   // 0 闭眼 / 1 睁眼
        labels[i] = cond;

        // 1/f 背景活动（AR(1)）
        ar = 0.955 * ar + gaussianFrom(rnd) * 1.6;
        let v = ar;

        // 慢漂移 0.25 Hz
        v += 18 * Math.sin(2 * Math.PI * 0.25 * t + phaseA[0] * 0.2);

        // 条件相关节律（带 0.6Hz 包络调制 + 块边缘淡入淡出）
        const inBlock = i - block * blockLen;
        const edge = Math.min(1, Math.min(inBlock, blockLen - 1 - inBlock) / (0.35 * fs));
        const env = Math.max(0, edge) * (0.72 + 0.28 * Math.sin(2 * Math.PI * 0.6 * t + phaseA[1]));

        if (cond === 0) {
          // α 10Hz（多个邻近频率叠加产生自然拍频）
          const a = 26 * alphaW[ci] * env;
          v += a * (0.55 * Math.sin(2 * Math.PI * 9.6 * t + phaseA[0]) +
                    0.35 * Math.sin(2 * Math.PI * 10.2 * t + phaseA[1]) +
                    0.22 * Math.sin(2 * Math.PI * 10.9 * t + phaseA[2]));
          // 少量 β
          v += 3.2 * betaW[ci] * Math.sin(2 * Math.PI * 20.5 * t + phaseB[0]);
        } else {
          const b = 9.5 * betaW[ci] * (0.8 + 0.2 * Math.sin(2 * Math.PI * 1.7 * t)) * env;
          v += b * (0.6 * Math.sin(2 * Math.PI * 18.5 * t + phaseB[0]) +
                    0.45 * Math.sin(2 * Math.PI * 23.5 * t + phaseB[1]) +
                    0.25 * Math.sin(2 * Math.PI * 27.0 * t + phaseB[2]));
          // 残余 α（睁眼时被抑制）
          v += 4.5 * alphaW[ci] * Math.sin(2 * Math.PI * 10.0 * t + phaseB[1]);
        }

        // 50Hz 工频干扰（每通道相位略不同）
        v += 14 * Math.sin(2 * Math.PI * 50 * t + ci * 0.7);
        // 随机肌电样高频噪声
        v += gaussianFrom(rnd) * 2.4;

        data[i] = v;
      }
      return { name: name, data: data };
    });

    return {
      id: 'demo',
      name: '演示数据 · 闭眼/睁眼双条件',
      fs: fs,
      channels: channels,
      labels: labels,
      labelNames: ['闭眼 α', '睁眼 β'],
      meta: {
        source: '内置合成信号（含 50Hz 工频 + 基线漂移 + 白噪声）',
        unit: 'µV',
        samples: n,
        duration: seconds,
        notes: ['每 6 秒在「闭眼 α 增强」与「睁眼 β 增强」之间切换', '可通过导出的 CSV 作为上传格式参考']
      }
    };
  }

  // ---------------- 通用解析工具 ----------------
  function detectDelimiter(text) {
    const sample = text.slice(0, 4000).split(/\r?\n/).filter(function (l) { return l.trim(); }).slice(0, 5);
    const cands = [',', '\t', ';', '|'];
    let best = ',', bestScore = -1;
    cands.forEach(function (d) {
      const counts = sample.map(function (l) { return l.split(d).length - 1; });
      const max = Math.max.apply(null, counts.concat([0]));
      const min = Math.min.apply(null, counts.concat([0]));
      const score = max > 0 ? max * 2 - (max - min) : -1;   // 字段多且稳定者胜
      if (score > bestScore) { bestScore = score; best = d; }
    });
    if (bestScore <= 0) {
      // 退回空白分隔
      const sp = sample.map(function (l) { return l.trim().split(/\s+/).length; });
      if (Math.max.apply(null, sp.concat([1])) > 1) best = 'ws';
    }
    return best;
  }

  function splitLine(line, delim) {
    if (delim === 'ws') return line.trim().split(/\s+/);
    const out = [];
    let cur = '', quote = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (c === '"') {
        if (quote && line[i + 1] === '"') { cur += '"'; i++; }
        else quote = !quote;
      } else if (c === delim && !quote) { out.push(cur); cur = ''; }
      else cur += c;
    }
    out.push(cur);
    return out;
  }

  function isNumericField(s) {
    if (s == null) return false;
    const t = String(s).trim();
    if (!t) return false;
    return /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(t);
  }

  const TIME_KEYS = /^(time|t|times?|timestamp|sec|secs|seconds|ms|时间|时刻)$/i;
  const LABEL_KEYS = /(label|class|target|condition|event|marker|category|类别|标签|条件|分组)/i;

  /**
   * 解析 CSV / TXT 文本
   * @param {string} text
   * @param {object} opts {fs, unitMode:'auto'|'uV'|'mV'|'V'}
   */
  function parseTable(text, opts) {
    opts = opts || {};
    const delim = detectDelimiter(text);
    const lines = text.split(/\r?\n/);
    const rows = [];
    for (let i = 0; i < lines.length && rows.length < 400000; i++) {
      const l = lines[i];
      if (!l || !l.trim()) continue;
      if (/^[#%]/.test(l.trim())) continue;      // 注释行
      rows.push(splitLine(l, delim));
    }
    if (rows.length < 2) throw new Error('文件内容过少，至少需要表头 + 1 行数据');

    const headerLike = rows[0].some(function (c) { return c && !isNumericField(c) && !TIME_KEYS.test(c.trim()); });

    let header, dataRows;
    if (headerLike) { header = rows[0].map(function (s) { return String(s).trim(); }); dataRows = rows.slice(1); }
    else {
      header = rows[0].map(function (_, i) { return 'CH' + (i + 1); });
      dataRows = rows;
    }
    const nCol = header.length;

    // 逐列判定类型
    const timeIdx = [], labelIdx = [], numIdx = [];
    for (let c = 0; c < nCol; c++) {
      const name = header[c] || ('CH' + (c + 1));
      let numeric = 0, nonEmpty = 0, stringVals = 0;
      for (let r = 0; r < Math.min(dataRows.length, 800); r++) {
        const v = dataRows[r][c];
        if (v == null || String(v).trim() === '') continue;
        nonEmpty++;
        if (isNumericField(v)) numeric++; else stringVals++;
      }
      if (!nonEmpty) continue;
      if (TIME_KEYS.test(name) && numeric === nonEmpty) timeIdx.push(c);
      else if (LABEL_KEYS.test(name) && stringVals > 0) labelIdx.push(c);
      else if (stringVals > 0 && numeric === 0) labelIdx.push(c);
      else if (numeric > nonEmpty * 0.5) numIdx.push(c);
    }

    if (!numIdx.length) throw new Error('未找到数值信号列，请确认文件为「行=采样点、列=通道」的格式');

    // 采样率
    let fs = Number(opts.fs) > 0 ? Number(opts.fs) : 0;
    let fsFromTime = false;
    if (timeIdx.length) {
      const tcol = timeIdx[0];
      const vals = [];
      for (let r = 0; r < dataRows.length && vals.length < 5000; r++) {
        const v = parseFloat(dataRows[r][tcol]);
        if (isFinite(v)) vals.push(v);
      }
      if (vals.length > 2) {
        const d = vals[1] - vals[0];
        if (d > 0) {
          let step = d;                                  // 时间列单位：秒
          if (d >= 1 && d < 100) step = d / 1000;         // 毫秒
          else if (d >= 100) step = d / 1e6;              // 微秒
          const f = Math.round(1 / step);
          if (f >= 1 && f <= 100000) { fs = f; fsFromTime = true; }
        }
      }
    }
    if (!fs) fs = 256;

    const need = dataRows.length;
    const channels = numIdx.map(function (c) {
      const arr = new Float64Array(need);
      for (let r = 0; r < need; r++) {
        const v = parseFloat(dataRows[r][c]);
        arr[r] = isFinite(v) ? v : 0;
      }
      return { name: (header[c] || ('CH' + (c + 1))).replace(/^\uFEFF/, ''), data: arr };
    });

    // 单位换算
    let unit = 'µV';
    const stats = { max: 0 };
    channels.forEach(function (ch) {
      for (let i = 0; i < ch.data.length; i += 7) {
        const a = Math.abs(ch.data[i]);
        if (a > stats.max) stats.max = a;
      }
    });
    const mode = opts.unitMode || 'auto';
    if (mode === 'auto' && stats.max > 0) {
      // 自动识别单位：分别按 V / mV / µV 换算，取换算后幅值最接近典型 EEG 尺度（50 µV）的一种。
      // 比"max<0.005 判为 V、0.005≤max<0.5 判为 mV"这类固定阈值稳健：
      // 固定阈值会把 0.004 mV（=4 µV）的低幅数据误判为 V 并放大 1e6 倍。
      const cands = [{ k: 1e6, label: 'V→µV' }, { k: 1e3, label: 'mV→µV' }, { k: 1, label: 'µV' }];
      let best = null;
      cands.forEach(function (c) {
        const v = stats.max * c.k;
        if (v < 0.05 || v > 5000) return;                 // 换算后不像 EEG 幅值，排除
        const dist = Math.abs(Math.log10(v / 50));        // 与典型幅值 50 µV 的对数距离
        if (!best || dist < best.dist) best = { dist: dist, k: c.k, label: c.label };
      });
      if (!best) best = { k: 1, label: 'µV' };            // 都不像时保持原值，避免误放大
      if (best.k !== 1) {
        channels.forEach(function (ch) {
          for (let i = 0; i < ch.data.length; i++) ch.data[i] *= best.k;
        });
      }
      unit = best.label;
    } else if (mode === 'V') { unit = 'V→µV'; channels.forEach(function (ch) { for (let i = 0; i < ch.data.length; i++) ch.data[i] *= 1e6; }); }
    else if (mode === 'mV') { unit = 'mV→µV'; channels.forEach(function (ch) { for (let i = 0; i < ch.data.length; i++) ch.data[i] *= 1e3; }); }

    // 标签
    let labels = null, labelNames = null;
    if (labelIdx.length) {
      const col = labelIdx[0];
      const uniq = [];
      const map = Object.create(null);
      labels = new Int32Array(need);
      for (let r = 0; r < need; r++) {
        let v = String(dataRows[r][col] == null ? '' : dataRows[r][col]).trim();
        if (v === '') v = '未知';
        if (map[v] === undefined) { map[v] = uniq.length; uniq.push(v); }
        labels[r] = map[v];
      }
      labelNames = uniq;
    }

    const dur = need / fs;
    return {
      id: 'file',
      name: opts.name || '上传数据',
      fs: fs,
      channels: channels,
      labels: labels,
      labelNames: labelNames,
      meta: {
        source: (opts.name || '上传文件') + ' · 分隔符 "' + (delim === 'ws' ? '空格' : delim) + '"',
        unit: unit,
        samples: need,
        duration: dur,
        notes: [
          '识别到 ' + channels.length + ' 个信号列' + (labelIdx.length ? '，标签列：' + header[labelIdx[0]] : '，未发现标签列'),
          fsFromTime ? '采样率由时间列推算：' + fs + ' Hz' : '采样率使用手动设置：' + fs + ' Hz'
        ]
      }
    };
  }

  // ---------------- EDF / EDF+ 解析 ----------------
  // 依据 EDF 官方规范：头 256 字节 + 每信号 256 字节
  // 每信号字段长度不等：label 16 / transducer 80 / physdim 8 / physmin 8 /
  // physmax 8 / digmin 8 / digmax 8 / prefilter 80 / nSamp 8 / reserved 32
  function parseEDF(buffer) {
    const bytes = new Uint8Array(buffer);
    const decoder = new TextDecoder('latin1');
    const readStr = function (off, len) {
      if (off < 0 || off + len > bytes.length) return '';
      return decoder.decode(bytes.subarray(off, off + len)).replace(/\u0000/g, ' ').trim();
    };
    if (!/^\d/.test(readStr(0, 8))) throw new Error('不是有效的 EDF 文件（版本号缺失）');

    const ns = parseInt(readStr(252, 4), 10);
    if (!(ns > 0)) throw new Error('EDF 头解析失败：信号数量异常');
    const recDur = parseFloat(readStr(244, 8)) || 1;
    const nRecordsHdr = parseInt(readStr(236, 8), 10);
    const headerBytes = parseInt(readStr(184, 8), 10) || (256 + 256 * ns);

    let off = 256;
    const block = function (size) {
      const out = [];
      for (let i = 0; i < ns; i++) out.push(readStr(off + i * size, size));
      off += ns * size;
      return out;
    };
    const labels = block(16);
    const transducers = block(80);
    const physDim = block(8);
    const physMin = block(8).map(Number);
    const physMax = block(8).map(Number);
    const digMin = block(8).map(Number);
    const digMax = block(8).map(Number);
    const prefilter = block(80);
    const nSamp = block(8).map(Number);
    block(32);   // reserved

    if (!nSamp.length || nSamp.some(function (v) { return !(v > 0); })) {
      throw new Error('EDF 头解析失败：采样数字段异常');
    }

    const dataOff = Math.max(headerBytes, off);
    const bytesPerRecord = nSamp.reduce(function (a, b) { return a + b; }, 0) * 2;
    if (!bytesPerRecord || bytes.length <= dataOff) throw new Error('EDF 数据为空');
    const nRec = nRecordsHdr > 0
      ? Math.min(nRecordsHdr, Math.floor((bytes.length - dataOff) / bytesPerRecord))
      : Math.floor((bytes.length - dataOff) / bytesPerRecord);
    if (nRec <= 0) throw new Error('EDF 数据为空');
    const fs = nSamp[0] / recDur;

    const dv = new DataView(buffer);
    const channels = [];
    let chanOffset = 0;
    for (let c = 0; c < ns; c++) {
      const arr = new Float64Array(nRec * nSamp[c]);
      const scale = (physMax[c] - physMin[c]) / ((digMax[c] - digMin[c]) || 1);
      // EDF 的 physDim 字段给出物理量单位（uV / mV / V），必须据此换算到 µV，
      // 否则把 mV、V 记录直接当 µV 会把幅值缩小 1e3、1e6 倍
      const dim = (physDim[c] || '').trim().toLowerCase();
      const dimFactor = dim === 'mv' ? 1e3 : (dim === 'v' ? 1e6 : 1);
      for (let r = 0; r < nRec; r++) {
        let q = dataOff + r * bytesPerRecord + chanOffset;
        for (let i = 0; i < nSamp[c]; i++) {
          const d = dv.getInt16(q, true);
          arr[r * nSamp[c] + i] = ((d - digMin[c]) * scale + physMin[c]) * dimFactor;
          q += 2;
        }
      }
      chanOffset += nSamp[c] * 2;
      channels.push({
        name: labels[c] || ('CH' + (c + 1)),
        data: arr,
        fs: nSamp[c] / recDur,
        unit: 'µV',
        prefilter: prefilter[c] || '',
        transducer: transducers[c] || ''
      });
    }

    // 统一采样率（对采样率不同的通道做线性重采样）
    const allSame = channels.every(function (ch) { return Math.abs(ch.fs - fs) < 1e-6; });
    if (!allSame) {
      const target = fs;
      channels.forEach(function (ch) {
        if (Math.abs(ch.fs - target) < 1e-6) return;
        const ratio = target / ch.fs;
        const outLen = Math.floor(ch.data.length * ratio);
        const out = new Float64Array(outLen);
        for (let i = 0; i < outLen; i++) {
          const pos = i / ratio;
          const i0 = Math.floor(pos), frac = pos - i0;
          const a = ch.data[Math.min(i0, ch.data.length - 1)];
          const b = ch.data[Math.min(i0 + 1, ch.data.length - 1)];
          out[i] = a + (b - a) * frac;
        }
        ch.data = out;
        ch.fs = target;
      });
    }

    // 选择 EEG 类通道（排除标记/事件/心电等），若无法判断则保留全部
    let use = channels.filter(function (ch) {
      return !/^(EDF Annotations|BDF Annotations|Status|Marker|Event|Trigger)/i.test(ch.name);
    });
    if (!use.length) use = channels;

    const nSamples = Math.min.apply(null, use.map(function (c) { return c.data.length; }));
    use = use.map(function (ch) { return { name: ch.name, data: ch.data.slice(0, nSamples) }; });

    return {
      id: 'edf',
      name: 'EDF 数据',
      fs: Math.round(fs),
      channels: use,
      labels: null,
      labelNames: null,
      meta: {
        source: 'EDF 文件 · ' + ns + ' 条信号 · ' + (recDur) + 's/记录',
        unit: 'µV',
        samples: nSamples,
        duration: nSamples / fs,
        notes: ['已排除标记/事件通道', '若数据单位为 mV，请在下方切换单位']
      }
    };
  }

  // ---------------- 文件读取 ----------------
  function readFile(file, opts) {
    return new Promise(function (resolve, reject) {
      const name = file.name || 'data';
      const ext = (name.split('.').pop() || '').toLowerCase();
      const reader = new FileReader();
      if (ext === 'edf' || ext === 'rec') {
        reader.onload = function () {
          try {
            const ds = parseEDF(reader.result);
            ds.name = name;
            ds.meta.source = name + ' · EDF';
            resolve(ds);
          } catch (e) { reject(e); }
        };
        reader.onerror = function () { reject(new Error('文件读取失败')); };
        reader.readAsArrayBuffer(file);
      } else if (ext === 'json') {
        reader.onload = function () {
          try {
            const obj = JSON.parse(reader.result);
            resolve(datasetFromJSON(obj, name));
          } catch (e) { reject(new Error('JSON 解析失败：' + e.message)); }
        };
        reader.onerror = function () { reject(new Error('文件读取失败')); };
        reader.readAsText(file, 'utf-8');
      } else {
        reader.onload = function () {
          try {
            const ds = parseTable(String(reader.result), Object.assign({ name: name }, opts));
            ds.name = name;
            resolve(ds);
          } catch (e) { reject(e); }
        };
        reader.onerror = function () { reject(new Error('文件读取失败')); };
        reader.readAsText(file, 'utf-8');
      }
    });
  }

  /** JSON 数据集：{fs:number, channels:{name:[...]}, labels:[...]} */
  function datasetFromJSON(obj, name) {
    const fs = Number(obj.fs) || 256;
    let channels = [];
    if (Array.isArray(obj.channels)) {
      channels = obj.channels.map(function (ch, i) {
        if (typeof ch === 'object' && ch.data) return { name: ch.name || ('CH' + (i + 1)), data: Float64Array.from(ch.data) };
        return { name: 'CH' + (i + 1), data: Float64Array.from(ch) };
      });
    } else if (obj.channels && typeof obj.channels === 'object') {
      channels = Object.keys(obj.channels).map(function (k) { return { name: k, data: Float64Array.from(obj.channels[k]) }; });
    }
    if (!channels.length) throw new Error('JSON 中缺少 channels 字段');
    const n = Math.min.apply(null, channels.map(function (c) { return c.data.length; }));
    channels = channels.map(function (c) { return { name: c.name, data: c.data.slice(0, n) }; });

    let labels = null, labelNames = null;
    if (obj.labels && obj.labels.length) {
      const uniq = [], map = Object.create(null);
      labels = new Int32Array(n);
      for (let i = 0; i < n; i++) {
        const v = String(obj.labels[i]);
        if (map[v] === undefined) { map[v] = uniq.length; uniq.push(v); }
        labels[i] = map[v];
      }
      labelNames = uniq;
    }
    return {
      id: 'json', name: name || 'JSON 数据', fs: fs, channels: channels,
      labels: labels, labelNames: labelNames,
      meta: { source: (name || 'JSON') + ' · channels 字段', unit: 'µV', samples: n, duration: n / fs, notes: ['来自 JSON 数据集'] }
    };
  }

  // ---------------- 导出 ----------------
  function toCSV(ds) {
    const cols = ['time_s'].concat(ds.channels.map(function (c) { return c.name; }));
    if (ds.labels) cols.push('label');
    const lines = [cols.join(',')];
    const n = ds.meta.samples;
    const step = 1;
    for (let i = 0; i < n; i += step) {
      const row = [(i / ds.fs).toFixed(4)];
      ds.channels.forEach(function (c) { row.push(c.data[i].toFixed(3)); });
      if (ds.labels) row.push(ds.labelNames ? ds.labelNames[ds.labels[i]] : ds.labels[i]);
      lines.push(row.join(','));
    }
    return lines.join('\n');
  }

  function download(filename, content, mime) {
    const blob = content instanceof Blob ? content : new Blob([content], { type: mime || 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
  }

  /** 绘图抽取：按桶取 min/max，保留包络且限制点数 */
  function decimate(arr, maxPoints, start, end) {
    start = start == null ? 0 : Math.max(0, start);
    end = end == null ? arr.length : Math.min(arr.length, end);
    const len = end - start;
    if (len <= 0) return { values: new Float64Array(0), dx: 1, stride: 1 };
    if (len <= maxPoints) {
      return { values: arr.subarray(start, end), dx: 1, stride: 1 };
    }
    const buckets = Math.floor(maxPoints / 2);
    const size = len / buckets;
    const out = new Float64Array(buckets * 2);
    let k = 0;
    for (let b = 0; b < buckets; b++) {
      const s = start + Math.floor(b * size);
      const e = Math.min(end, start + Math.floor((b + 1) * size));
      let mn = Infinity, mx = -Infinity;
      for (let i = s; i < e; i++) {
        const v = arr[i];
        if (v < mn) mn = v;
        if (v > mx) mx = v;
      }
      if (mn === Infinity) { mn = 0; mx = 0; }
      out[k++] = mn; out[k++] = mx;
    }
    return { values: out, dx: size / 2, stride: size };
  }

  EEG.IO = {
    mulberry32, generateDemo, parseTable, parseEDF, readFile, datasetFromJSON,
    toCSV, download, decimate, detectDelimiter
  };
})(typeof window !== 'undefined' ? window : globalThis);
