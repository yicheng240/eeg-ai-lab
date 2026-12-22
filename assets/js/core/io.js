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
    const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/)
      .filter(function (l) { return l.trim() && !/^\s*[#%]/.test(l); }).slice(0, 12);
    const candidates = [',', '\t', ';', '|'];
    let best = null, bestScore = -Infinity;
    candidates.forEach(function (d) {
      const counts = lines.map(function (line) {
        let quoted = false, count = 0;
        for (let i = 0; i < line.length; i++) {
          if (line[i] === '"') {
            if (quoted && line[i + 1] === '"') i++;
            else quoted = !quoted;
          } else if (line[i] === d && !quoted) count++;
        }
        return count + 1;
      });
      const nonzero = counts.filter(function (v) { return v > 1; });
      if (!nonzero.length) return;
      const mean = nonzero.reduce(function (a, b) { return a + b; }, 0) / nonzero.length;
      const variance = nonzero.reduce(function (a, b) { return a + (b - mean) * (b - mean); }, 0) / nonzero.length;
      const score = mean - Math.sqrt(variance) * 2 + (nonzero.length === counts.length ? 1 : 0);
      if (score > bestScore) { bestScore = score; best = d; }
    });
    if (best) return best;
    const ws = lines.some(function (line) { return /\s+/.test(line.trim()); });
    return ws ? 'ws' : ',';
  }

  function splitLine(line, delim) {
    if (delim === 'ws') return line.trim().split(/\s+/);
    const out = [];
    let cur = '', quoted = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (c === '"') {
        if (quoted && line[i + 1] === '"') { cur += '"'; i++; }
        else quoted = !quoted;
      } else if (c === delim && !quoted) { out.push(cur); cur = ''; }
      else cur += c;
    }
    if (quoted) throw new Error('CSV/TXT 格式错误：存在未闭合的双引号');
    out.push(cur);
    return out;
  }

  function isNumericField(s) {
    if (s == null) return false;
    const t = String(s).trim();
    if (!t || !/^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?$/.test(t)) return false;
    return Number.isFinite(Number(t));
  }

  const TIME_KEYS = /^(?:time|t|times|timestamp|time_s|time_ms|time_us|timestamp_s|timestamp_ms|timestamp_us|sec|secs|seconds|ms|us|时间|时刻)(?:\s*\([^)]*\))?$/i;
  const LABEL_KEYS = /(?:^|[_\s-])(label|class|target|condition|event|marker|category|类别|标签|条件|分组)(?:$|[_\s-])/i;

  function parseTable(text, opts) {
    opts = opts || {};
    if (typeof text !== 'string' || !text.trim()) throw new Error('文件为空');
    text = text.replace(/^\uFEFF/, '');
    const delim = detectDelimiter(text);
    const rawLines = text.split(/\r?\n/);
    const rows = [];
    let physicalLine = 0, seenContent = false, blankPending = false;
    for (let i = 0; i < rawLines.length; i++) {
      const line = rawLines[i]; physicalLine++;
      if (!line.trim()) { if (seenContent) blankPending = true; continue; }
      if (/^\s*[#%]/.test(line)) continue;
      if (blankPending) throw new Error('第 ' + physicalLine + ' 行之前存在空白行；为避免漏掉采样点，请清理数据表中的中间空行');
      seenContent = true;
      if (rows.length >= 1000000) throw new Error('数据行数超过安全上限（1,000,000）');
      const cells = splitLine(line, delim);
      rows.push({ cells: cells, line: physicalLine });
    }
    if (rows.length < 2) throw new Error('文件内容过少，至少需要 2 行数据（含可选表头）');

    const first = rows[0].cells;
    const headerLike = first.some(function (v) { return !isNumericField(v); });
    let header, dataRows;
    if (headerLike) {
      header = first.map(function (v) { return String(v).trim().replace(/^\uFEFF/, ''); });
      dataRows = rows.slice(1);
      if (header.some(function (v) { return !v; })) throw new Error('表头存在空列名');
    } else {
      header = first.map(function (_, i) { return 'CH' + (i + 1); });
      dataRows = rows;
    }
    if (!dataRows.length) throw new Error('表头之后没有数据行');
    const nCol = header.length;
    if (nCol < 1) throw new Error('没有可读取的列');
    const seenNames = Object.create(null);
    header.forEach(function (name) {
      const key = name.toLowerCase();
      if (seenNames[key]) throw new Error('存在重复列名：' + name);
      seenNames[key] = true;
    });

    dataRows.forEach(function (row) {
      if (row.cells.length !== nCol) {
        throw new Error('第 ' + row.line + ' 行列数为 ' + row.cells.length + '，预期 ' + nCol + ' 列；拒绝自动补齐或丢弃');
      }
    });

    const timeIdx = [], labelIdx = [], signalIdx = [];
    header.forEach(function (name, c) {
      const lower = name.toLowerCase();
      if (TIME_KEYS.test(name) || /^(time|timestamp)[_ ]?(s|sec|ms|us)$/i.test(name)) timeIdx.push(c);
      else if (LABEL_KEYS.test(name) || /^(label|class|target|condition)$/i.test(name)) labelIdx.push(c);
      else signalIdx.push(c);
    });
    if (timeIdx.length > 1) throw new Error('检测到多个时间列，请只保留一个时间列');
    if (labelIdx.length > 1) throw new Error('检测到多个标签列，请只保留一个标签列');
    if (!signalIdx.length) throw new Error('未找到 EEG 信号列');
    if (signalIdx.length > 64) throw new Error('信号通道超过 64 个安全上限；请先在外部明确选择需要的 EEG 通道');
    if (dataRows.length * signalIdx.length > 50000000) throw new Error('数据总量超过 5000 万个数值的浏览器安全处理上限');

    const signals = signalIdx.map(function (c) {
      const arr = new Float64Array(dataRows.length);
      for (let r = 0; r < dataRows.length; r++) {
        const raw = String(dataRows[r].cells[c] == null ? '' : dataRows[r].cells[c]).trim();
        if (!isNumericField(raw)) {
          throw new Error('信号列「' + header[c] + '」第 ' + dataRows[r].line + ' 行不是有效有限数值：' + (raw || '[空值]'));
        }
        const v = Number(raw);
        if (!Number.isFinite(v)) throw new Error('信号列「' + header[c] + '」第 ' + dataRows[r].line + ' 行包含非有限数值');
        arr[r] = v;
      }
      return { name: header[c], data: arr, sourceColumn: c };
    });

    let fs = Number(opts.fs);
    if (!Number.isFinite(fs) || fs <= 0) fs = 0;
    const declaredFs = fs;
    let fsFromTime = false;
    if (timeIdx.length) {
      const tc = timeIdx[0], key = header[tc].toLowerCase();
      const times = dataRows.map(function (r) {
        const v = String(r.cells[tc] == null ? '' : r.cells[tc]).trim();
        if (!isNumericField(v)) throw new Error('时间列第 ' + r.line + ' 行不是有效数值');
        return Number(v);
      });
      let scale = 1;
      if (/(?:_ms|\bms\b|毫秒)/i.test(key)) scale = 1e-3;
      else if (/(?:_us|\bus\b|微秒)/i.test(key)) scale = 1e-6;
      else if (/(?:_s|\bsec(?:onds?)?\b|秒)/i.test(key)) scale = 1;
      else {
        const d0 = times[1] - times[0];
        if (d0 >= 1 && d0 < 1000) throw new Error('时间列单位不明确（步长 >= 1），请将列名标为 time_s、time_ms 或 time_us');
      }
      const tol = 1e-5;
      const diffs = [];
      for (let i = 1; i < times.length; i++) {
        const d = (times[i] - times[i - 1]) * scale;
        if (!(d > 0)) throw new Error('时间列必须严格递增且不能重复（第 ' + (dataRows[i].line) + ' 行）');
        diffs.push(d);
      }
      const sorted = diffs.slice().sort(function (a, b) { return a - b; });
      const median = sorted[Math.floor(sorted.length / 2)];
      const maxDeviation = diffs.reduce(function (m, d) { return Math.max(m, Math.abs(d - median) / median); }, 0);
      if (maxDeviation > tol) throw new Error('时间列采样间隔不均匀（最大相对偏差 ' + (maxDeviation * 100).toFixed(3) + '%）；当前流程不支持不规则采样');
      const inferred = 1 / median;
      if (!Number.isFinite(inferred) || inferred < 1 || inferred > 100000) throw new Error('由时间列推算出的采样率无效：' + inferred);
      if (fs && Math.abs(fs - inferred) / inferred > 0.001) {
        // 时间戳是直接测量依据，优先使用它，但明确记录 UI 输入冲突。
      }
      fs = inferred; fsFromTime = true;
    }
    if (!fs) throw new Error('未提供采样率，也没有可用时间列；请填写正确的 fs（Hz），不会擅自默认 256 Hz');
    if (!Number.isFinite(fs) || fs < 1 || fs > 100000) throw new Error('采样率必须在 1–100000 Hz 范围内');

    let labels = null, labelNames = null;
    if (labelIdx.length) {
      const c = labelIdx[0], uniq = [], map = Object.create(null);
      labels = new Int32Array(dataRows.length);
      for (let r = 0; r < dataRows.length; r++) {
        const value = String(dataRows[r].cells[c] == null ? '' : dataRows[r].cells[c]).trim();
        if (!value) throw new Error('标签列「' + header[c] + '」第 ' + dataRows[r].line + ' 行为空；请先明确处理缺失标签');
        if (map[value] === undefined) { map[value] = uniq.length; uniq.push(value); }
        labels[r] = map[value];
      }
      labelNames = uniq;
    }

    const unitMode = opts.unitMode || 'auto';
    const explicitUnit = /(?:\(|\[|_|\s)(uv|µv|μv|mv|v)(?:\)|\]|\b|$)/i;
    const unitDescriptions = [];
    signals.forEach(function (ch) {
      let factor = 1;
      const match = header[ch.sourceColumn].match(explicitUnit);
      const sourceUnit = match ? match[1].toLowerCase().replace('μ', 'µ') : null;
      if (unitMode === 'V') factor = 1e6;
      else if (unitMode === 'mV') factor = 1e3;
      else if (unitMode === 'uV') factor = 1;
      else if (unitMode === 'auto' && sourceUnit === 'v') factor = 1e6;
      else if (unitMode === 'auto' && sourceUnit === 'mv') factor = 1e3;
      else if (unitMode !== 'auto') throw new Error('不支持的幅值单位设置：' + unitMode);
      unitDescriptions.push(ch.name + ': ' + (unitMode === 'auto' ? (sourceUnit || '未标注，按 µV') : unitMode) + '→µV');
      for (let i = 0; i < ch.data.length; i++) {
        ch.data[i] *= factor;
        if (!Number.isFinite(ch.data[i])) throw new Error('单位换算后通道「' + ch.name + '」出现溢出');
      }
      delete ch.sourceColumn;
    });
    const unitDescription = unitDescriptions.join('；');
    const signalWarnings = [];
    signals.forEach(function (ch) {
      let min = Infinity, max = -Infinity, peak = 0;
      for (let i = 0; i < ch.data.length; i++) {
        const v = ch.data[i];
        if (v < min) min = v;
        if (v > max) max = v;
        if (Math.abs(v) > peak) peak = Math.abs(v);
      }
      if (max === min) signalWarnings.push('警告：通道「' + ch.name + '」为常数信号');
      if (peak > 1000) signalWarnings.push('警告：通道「' + ch.name + '」峰值超过 1000 µV，请核对单位/伪迹');
      if (peak === 0) signalWarnings.push('警告：通道「' + ch.name + '」全零');
    });

    const n = dataRows.length;
    return {
      id: 'file', name: opts.name || '上传数据', fs: fs, channels: signals,
      labels: labels, labelNames: labelNames,
      meta: {
        source: (opts.name || '上传文件') + ' · 分隔符「' + (delim === 'ws' ? '空格' : delim === '\t' ? 'TAB' : delim) + '」',
        unit: 'µV', samples: n, duration: n / fs,
        notes: [
          '严格读取 ' + signals.length + ' 个信号列；所有信号值均通过有限数值检查',
          fsFromTime ? '采样率由等间隔时间列推算：' + fs.toPrecision(8) + ' Hz' : '采样率使用用户输入：' + fs + ' Hz',
          fsFromTime && declaredFs && Math.abs(declaredFs - fs) / fs > 0.001 ? '警告：界面输入 fs=' + declaredFs + ' Hz 与时间列推算值不一致，已采用时间列值' : null,
          '幅值单位处理：' + unitDescription
        ].concat(signalWarnings).concat([
          labels ? '标签类别：' + labelNames.join(' / ') : '未检测到标签列'
        ]).filter(Boolean)
      }
    };
  }

  // ---------------- EDF / EDF+ 解析 ----------------
  // 依据 EDF 官方规范：头 256 字节 + 每信号 256 字节
  // 每信号字段长度不等：label 16 / transducer 80 / physdim 8 / physmin 8 /
  // physmax 8 / digmin 8 / digmax 8 / prefilter 80 / nSamp 8 / reserved 32
  function parseEDF(buffer) {
    if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < 512) throw new Error('EDF 文件过短或不是有效二进制文件');
    if (buffer.byteLength > 100 * 1024 * 1024) throw new Error('EDF 文件超过 100 MB 安全上限');
    const bytes = new Uint8Array(buffer);
    const decoder = new TextDecoder('latin1');
    const readStr = function (off, len) {
      if (off < 0 || off + len > bytes.length) throw new Error('EDF 文件头不完整');
      return decoder.decode(bytes.subarray(off, off + len)).replace(/\u0000/g, ' ').trim();
    };
    const strictInt = function (off, len, field) {
      const raw = readStr(off, len);
      if (!/^-?\d+$/.test(raw)) throw new Error('EDF 头字段「' + field + '」不是有效整数：' + raw);
      const v = Number(raw);
      if (!Number.isSafeInteger(v)) throw new Error('EDF 头字段「' + field + '」超出安全范围');
      return v;
    };
    const strictNum = function (off, len, field) {
      const raw = readStr(off, len);
      if (!/^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?$/.test(raw)) throw new Error('EDF 头字段「' + field + '」不是有效数值：' + raw);
      const v = Number(raw);
      if (!Number.isFinite(v)) throw new Error('EDF 头字段「' + field + '」不是有限数值');
      return v;
    };
    const version = readStr(0, 8);
    if (version !== '0') throw new Error('仅支持标准 EDF/EDF+（版本字段应为 0），当前：' + version);
    const headerBytes = strictInt(184, 8, 'header_bytes');
    const nRecordsHeader = strictInt(236, 8, '记录数');
    const recordDuration = strictNum(244, 8, '记录时长');
    const ns = strictInt(252, 4, '信号数');
    if (!(ns > 0 && ns <= 256)) throw new Error('EDF 信号数量异常：' + ns);
    if (!(recordDuration > 0)) throw new Error('EDF 每条记录时长必须大于 0');
    if (nRecordsHeader < -1) throw new Error('EDF 记录数只能为 -1（未知）或非负整数');
    const expectedHeaderBytes = 256 + 256 * ns;
    if (headerBytes !== expectedHeaderBytes || headerBytes > bytes.length) throw new Error('EDF 头长度不合法：声明 ' + headerBytes + '，预期 ' + expectedHeaderBytes);
    const reserved = readStr(192, 44);
    if (/EDF\+D/i.test(reserved)) throw new Error('当前不支持 EDF+D（不连续记录）；为避免忽略记录间时间间隙，已拒绝读取');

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
    const physMin = block(8).map(function (v, i) { if (!/^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?$/.test(v)) throw new Error('EDF 通道 ' + (i + 1) + ' 物理最小值无效'); return Number(v); });
    const physMax = block(8).map(function (v, i) { if (!/^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?$/.test(v)) throw new Error('EDF 通道 ' + (i + 1) + ' 物理最大值无效'); return Number(v); });
    const digMin = block(8).map(function (v, i) { if (!/^-?\d+$/.test(v)) throw new Error('EDF 通道 ' + (i + 1) + ' 数字最小值无效'); return Number(v); });
    const digMax = block(8).map(function (v, i) { if (!/^-?\d+$/.test(v)) throw new Error('EDF 通道 ' + (i + 1) + ' 数字最大值无效'); return Number(v); });
    const prefilter = block(80);
    const nSamp = block(8).map(function (v, i) { const n = Number(v); if (!Number.isSafeInteger(n) || n <= 0 || n > 10000000) throw new Error('EDF 通道 ' + (i + 1) + ' 每记录采样数无效或超出上限'); return n; });
    block(32);
    if (off !== headerBytes) throw new Error('EDF 信号头字段长度与 header_bytes 不一致');

    const annotationPattern = /^(EDF Annotations|BDF Annotations|Status|Marker|Event|Trigger)/i;
    const eegIndices = [];
    for (let c = 0; c < ns; c++) {
      if (annotationPattern.test(labels[c])) continue;
      if (!(physMax[c] > physMin[c]) || !(digMax[c] > digMin[c])) throw new Error('EDF 通道「' + labels[c] + '」量程无效（max 必须大于 min）');
      const dim = physDim[c].trim().toLowerCase().replace(/μ/g, 'µ');
      if (!['uv', 'µv', 'mv', 'v'].includes(dim)) throw new Error('EDF 通道「' + labels[c] + '」物理单位「' + physDim[c] + '」不受支持；仅接受 µV、mV、V');
      eegIndices.push(c);
    }
    if (!eegIndices.length) throw new Error('EDF 中没有可用的 EEG 数值通道');
    const channelNameSet = Object.create(null);
    eegIndices.forEach(function (c) { const key = labels[c].toLowerCase(); if (channelNameSet[key]) throw new Error('EDF 存在重复 EEG 通道名：' + labels[c]); channelNameSet[key] = true; });
    if (eegIndices.length > 64) throw new Error('EDF EEG 通道超过 64 个安全上限；请先明确选择通道');
    const rates = eegIndices.map(function (c) { return nSamp[c] / recordDuration; });
    const fs = rates[0];
    if (rates.some(function (r) { return Math.abs(r - fs) / fs > 1e-9; })) {
      throw new Error('EDF 的 EEG 通道采样率不一致（' + eegIndices.map(function (c) { return labels[c] + ': ' + (nSamp[c] / recordDuration) + 'Hz'; }).join('；') + '）。当前版本不会擅自重采样，请先统一采样率');
    }
    if (!Number.isFinite(fs) || fs < 1 || fs > 100000) throw new Error('EDF 采样率无效：' + fs);

    const bytesPerRecord = nSamp.reduce(function (sum, v) { return sum + v; }, 0) * 2;
    const dataBytes = bytes.length - headerBytes;
    if (dataBytes <= 0 || bytesPerRecord <= 0) throw new Error('EDF 数据段为空');
    if (dataBytes % bytesPerRecord !== 0) throw new Error('EDF 数据段长度不是完整记录的整数倍；文件可能截断或损坏');
    const actualRecords = dataBytes / bytesPerRecord;
    if (nRecordsHeader >= 0 && nRecordsHeader !== actualRecords) {
      throw new Error('EDF 记录数不一致：头部声明 ' + nRecordsHeader + '，实际完整记录 ' + actualRecords + '；拒绝静默截断');
    }
    const nRec = nRecordsHeader === -1 ? actualRecords : nRecordsHeader;
    if (!Number.isSafeInteger(nRec) || nRec <= 0) throw new Error('EDF 没有完整数据记录');
    const totalSamples = nRec * nSamp[eegIndices[0]];
    const totalValues = eegIndices.reduce(function (sum, c) { return sum + nRec * nSamp[c]; }, 0);
    if (!Number.isSafeInteger(totalSamples) || totalSamples <= 0 || totalValues > 50000000) throw new Error('EDF 数据规模超过当前浏览器 5000 万个数值的安全处理上限');

    const dv = new DataView(buffer);
    const channels = [];
    let chanOffsetSamples = 0;
    const offsets = new Array(ns);
    for (let c = 0; c < ns; c++) {
      offsets[c] = chanOffsetSamples * 2;
      chanOffsetSamples += nSamp[c];
    }
    eegIndices.forEach(function (c) {
      const arr = new Float64Array(nRec * nSamp[c]);
      const scale = (physMax[c] - physMin[c]) / (digMax[c] - digMin[c]);
      const dim = physDim[c].trim().toLowerCase().replace(/μ/g, 'µ');
      const factor = (dim === 'mv' ? 1e3 : dim === 'v' ? 1e6 : 1);
      for (let r = 0; r < nRec; r++) {
        let q = headerBytes + r * bytesPerRecord + offsets[c];
        for (let i = 0; i < nSamp[c]; i++, q += 2) {
          const digital = dv.getInt16(q, true);
          if (digital < digMin[c] || digital > digMax[c]) throw new Error('EDF 通道「' + labels[c] + '」第 ' + (r * nSamp[c] + i + 1) + ' 点超出头部声明的数字量程');
          const physical = (digital - digMin[c]) * scale + physMin[c];
          const value = physical * factor;
          if (!Number.isFinite(value)) throw new Error('EDF 通道「' + labels[c] + '」解码后出现非有限数值');
          arr[r * nSamp[c] + i] = value;
        }
      }
      channels.push({ name: labels[c] || ('CH' + (c + 1)), data: arr, fs: fs, unit: 'µV', prefilter: prefilter[c], transducer: transducers[c] });
    });
    return {
      id: 'edf', name: 'EDF 数据', fs: fs, channels: channels, labels: null, labelNames: null,
      meta: {
        source: 'EDF/EDF+ · ' + nRec + ' 条完整记录 · ' + recordDuration + 's/记录',
        unit: 'µV', samples: totalSamples, duration: totalSamples / fs,
        notes: ['已按 EDF 物理/数字量程换算为 µV', '保留 ' + channels.length + ' 个 EEG 数值通道；排除注释/事件通道', '未执行隐式重采样或截断']
      }
    };
  }

  // ---------------- 文件读取 ----------------
  function readFile(file, opts) {
    return new Promise(function (resolve, reject) {
      const name = file.name || 'data';
      if (file.size > 100 * 1024 * 1024) { reject(new Error('文件超过 100 MB 安全上限；请先分段或筛选需要的数据')); return; }
      const ext = (name.split('.').pop() || '').toLowerCase();
      const reader = new FileReader();
      if (ext === 'rec') { reject(new Error('.rec 扩展名可能对应多种格式；当前仅支持明确的 .edf 文件')); return; }
      if (ext === 'edf') {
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
            resolve(datasetFromJSON(obj, name, opts));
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
  function datasetFromJSON(obj, name, opts) {
    opts = opts || {};
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('JSON 顶层必须是对象');
    const fs = Number(obj.fs);
    if (!Number.isFinite(fs) || fs < 1 || fs > 100000) throw new Error('JSON 必须提供有效采样率 fs（1–100000 Hz），不会默认补成 256 Hz');
    let channels = [];
    if (Array.isArray(obj.channels)) {
      channels = obj.channels.map(function (ch, i) {
        if (ch && typeof ch === 'object' && !Array.isArray(ch)) {
          if (!Array.isArray(ch.data)) throw new Error('JSON 通道 ' + (i + 1) + ' 缺少 data 数组');
          return { name: String(ch.name || ('CH' + (i + 1))), data: ch.data };
        }
        if (!Array.isArray(ch)) throw new Error('JSON 通道 ' + (i + 1) + ' 必须是数值数组');
        return { name: 'CH' + (i + 1), data: ch };
      });
    } else if (obj.channels && typeof obj.channels === 'object') {
      channels = Object.keys(obj.channels).map(function (key) {
        if (!Array.isArray(obj.channels[key])) throw new Error('JSON 通道「' + key + '」必须是数组');
        return { name: key, data: obj.channels[key] };
      });
    }
    if (!channels.length) throw new Error('JSON 中缺少 channels 字段');
    if (channels.length > 64) throw new Error('JSON 通道超过 64 个安全上限');
    const n = channels[0].data.length;
    if (n * channels.length > 50000000) throw new Error('JSON 数据总量超过 5000 万个数值的浏览器安全处理上限');
    if (!n) throw new Error('JSON 通道数据为空');
    const names = Object.create(null);
    channels = channels.map(function (ch) {
      if (ch.data.length !== n) throw new Error('JSON 通道「' + ch.name + '」长度为 ' + ch.data.length + '，与其他通道的 ' + n + ' 不一致；拒绝截断');
      const key = ch.name.toLowerCase();
      if (names[key]) throw new Error('JSON 存在重复通道名：' + ch.name);
      names[key] = true;
      const data = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        const v = ch.data[i];
        if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error('JSON 通道「' + ch.name + '」第 ' + (i + 1) + ' 个值不是有限数值');
        data[i] = v;
      }
      return { name: ch.name, data: data };
    });
    let labels = null, labelNames = null;
    if (obj.labels != null) {
      if (!Array.isArray(obj.labels) || obj.labels.length !== n) throw new Error('JSON labels 必须是与通道等长的数组');
      const uniq = [], map = Object.create(null);
      labels = new Int32Array(n);
      for (let i = 0; i < n; i++) {
        if (obj.labels[i] == null || String(obj.labels[i]).trim() === '') throw new Error('JSON labels 第 ' + (i + 1) + ' 个标签为空');
        const v = String(obj.labels[i]);
        if (map[v] === undefined) { map[v] = uniq.length; uniq.push(v); }
        labels[i] = map[v];
      }
      labelNames = uniq;
    }
    const requestedUnit = opts.unitMode && opts.unitMode !== 'auto' ? opts.unitMode : (obj.unit || 'uV');
    const unit = String(requestedUnit).toLowerCase().replace(/μ/g, 'µ');
    const factor = unit === 'v' ? 1e6 : unit === 'mv' ? 1e3 : ['uv', 'µv'].includes(unit) ? 1 : null;
    if (factor == null) throw new Error('JSON unit 仅支持 uV、mV 或 V');
    if (factor !== 1) channels.forEach(function (ch) { for (let i = 0; i < n; i++) { ch.data[i] *= factor; if (!Number.isFinite(ch.data[i])) throw new Error('JSON 单位换算溢出：' + ch.name + ' 第 ' + (i + 1) + ' 点'); } });
    return {
      id: 'json', name: name || 'JSON 数据', fs: fs, channels: channels,
      labels: labels, labelNames: labelNames,
      meta: { source: (name || 'JSON') + ' · channels 字段', unit: 'µV', samples: n, duration: n / fs, notes: ['JSON 通道长度与标签长度已严格校验', '输入单位：' + unit + '；内部统一为 µV'] }
    };
  }

  // ---------------- 导出 ----------------
  function toCSV(ds) {
    const quote = function (v) {
      const text = String(v == null ? '' : v);
      return /[",\r\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
    };
    const cols = ['time_s'].concat(ds.channels.map(function (c) { return c.name; }));
    if (ds.labels) cols.push('label');
    const lines = [cols.map(quote).join(',')];
    const n = ds.meta.samples;
    for (let i = 0; i < n; i++) {
      const row = [(i / ds.fs).toPrecision(12)];
      ds.channels.forEach(function (c) {
        const v = c.data[i];
        if (!Number.isFinite(v)) throw new Error('导出中止：通道「' + c.name + '」第 ' + (i + 1) + ' 点不是有限数值');
        row.push(v.toPrecision(12));
      });
      if (ds.labels) row.push(ds.labelNames ? ds.labelNames[ds.labels[i]] : ds.labels[i]);
      lines.push(row.map(quote).join(','));
    }
    return lines.join('\r\n');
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
