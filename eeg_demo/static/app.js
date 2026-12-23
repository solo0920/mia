/* MIA EEG Research Demo frontend — vanilla JS, offline, canvas charts only. */
(function () {
  'use strict';

  const STAGE_LABELS = {
    queued: 'Queued',
    validating: 'Validating input',
    loading: 'Loading EDF',
    filtering: 'Filtering, referencing & resampling',
    ica: 'Fitting ICA & reviewing artifacts',
    epoching: 'Extracting T1/T2 epochs',
    features: 'Computing PSD features',
    predicting: 'Running PSD+ML & EEGNet',
    reporting: 'Building report',
    completed: 'Completed',
    failed: 'Failed'
  };

  const COLORS = {
    raw: '#8da4c7',
    filtered: '#7aa7ff',
    ica: '#34d3c4',
    grid: 'rgba(147, 164, 191, 0.16)',
    axis: '#93a4bf',
    text: '#e6edf7'
  };

  const SERIES_LABELS = {
    compare: 'Filtered vs ICA cleaned',
    raw: 'Raw',
    filtered: 'Filtered (1–40 Hz, avg ref)',
    ica: 'ICA cleaned'
  };

  const CHANNEL_TOOLTIPS = {
    Fp1: 'Fp1（左前額極）：前額電極，常用於觀察眼動／眨眼等前額偽跡',
    C3: 'C3（左中央）：左側運動皮質附近，T1 左手運動想像的主要觀察通道',
    Cz: 'Cz（中央中線）：頭頂中央，輔助觀察雙側運動想像',
    C4: 'C4（右中央）：右側運動皮質附近，T2 右手運動想像的主要觀察通道'
  };

  function channelTooltip(channel) {
    return CHANNEL_TOOLTIPS[channel] || `${channel} 通道波形`;
  }

  const state = {
    info: null,
    currentSource: null, // { kind: 'file'|'sample', file?: File }
    lastResult: null,
    polling: false,
    activeJobId: null,
    waveformChannel: 'Fp1',
    waveformSeries: 'compare'
  };

  const $ = (id) => document.getElementById(id);

  function clearChildren(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function makeEl(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function formatNumber(value, digits = 3) {
    const number = Number(value);
    if (!Number.isFinite(number)) return 'n/a';
    return number.toFixed(digits);
  }

  function formatMetric(metric) {
    if (!metric) return 'n/a';
    if (metric.mean === null || metric.mean === undefined) return 'n/a';
    if (metric.std === null || metric.std === undefined) return formatNumber(metric.mean);
    return `${formatNumber(metric.mean, 3)} ± ${formatNumber(metric.std, 3)}`;
  }

  function formatErrorDetail(detail) {
    if (!detail) return 'Unknown error';
    if (typeof detail === 'string') return detail;
    if (detail.code && detail.message) return `${detail.code}: ${detail.message}`;
    if (detail.message) return String(detail.message);
    return JSON.stringify(detail);
  }

  async function readError(response) {
    let payload = null;
    try {
      payload = await response.json();
    } catch (_err) {
      return `HTTP ${response.status}: ${response.statusText}`;
    }
    if (payload && payload.detail !== undefined) return formatErrorDetail(payload.detail);
    if (payload && payload.error) return formatErrorDetail(payload.error);
    return `HTTP ${response.status}: ${JSON.stringify(payload)}`;
  }

  function setButtonsDisabled(disabled) {
    for (const id of ['analyze-btn', 'sample-btn', 'rerun-btn']) {
      const node = $(id);
      if (node) node.disabled = disabled;
    }
    const input = $('file-input');
    if (input) input.disabled = disabled;
  }

  function showError(message) {
    const box = $('error-box');
    box.textContent = message;
    box.hidden = false;
    $('status-panel').hidden = false;
  }

  function clearError() {
    const box = $('error-box');
    box.textContent = '';
    box.hidden = true;
  }

  function updateStatus(job) {
    $('status-panel').hidden = false;
    const stage = job.stage || job.status || 'queued';
    $('status-stage').textContent = STAGE_LABELS[stage] || stage;
    const progress = Number.isFinite(Number(job.progress)) ? Math.max(0, Math.min(100, Number(job.progress))) : 0;
    $('status-percent').textContent = `${Math.round(progress)}%`;
    $('progress-fill').style.width = `${progress}%`;
    $('progress-track').setAttribute('aria-valuenow', String(Math.round(progress)));
    $('status-detail').textContent = job.detail || (job.status === 'completed' ? 'Analysis completed.' : '');
  }

  function setResultSubtitle(report) {
    const input = report.input || {};
    const meta = input.source_metadata || {};
    $('result-subtitle').textContent =
      `${input.filename || 'EEG'} · ${formatNumber(meta.duration_sec, 1)} s · ` +
      `${meta.n_channels || '?'} source channels → ${input.n_selected_channels || '?'} selected · ` +
      `SHA-256 ${String(input.sha256 || '').slice(0, 16)}…`;
  }

  function renderModelSummary(containerId, title, modelLabel, prediction) {
    const container = $(containerId);
    clearChildren(container);

    const head = makeEl('div', 'model-title');
    head.appendChild(makeEl('span', null, title));
    head.appendChild(makeEl('span', null, modelLabel));
    container.appendChild(head);

    const probs = (prediction && prediction.mean_probabilities) || {};
    const predicted = (prediction && prediction.predicted_code) || 'n/a';
    const labelFor = predicted === 'T1' ? 'Left fist imagery' : predicted === 'T2' ? 'Right fist imagery' : '';
    const predLine = makeEl('div', 'model-prediction', predicted);
    if (labelFor) predLine.appendChild(makeEl('span', 'tag', labelFor));
    container.appendChild(predLine);

    const sub = makeEl(
      'div',
      'model-sub',
      `Confidence ${Math.round(Number(prediction && prediction.confidence || 0) * 1000) / 10}% · ` +
        `trial accuracy ${Math.round(Number(prediction && prediction.trial_accuracy || 0) * 1000) / 10}% · ` +
        `${prediction && prediction.n_trials || 0} trials`
    );
    container.appendChild(sub);

    for (const code of ['T1', 'T2']) {
      const value = Number(probs[code] || 0);
      const row = makeEl('div', 'prob-row');
      row.appendChild(makeEl('span', null, `${code} P`));
      const track = makeEl('div', 'prob-track');
      const fill = makeEl('div', `prob-fill${code === 'T2' ? ' t2' : ''}`);
      fill.style.width = `${Math.max(0, Math.min(100, value * 100))}%`;
      track.appendChild(fill);
      row.appendChild(track);
      row.appendChild(makeEl('span', null, `${(value * 100).toFixed(1)}%`));
      container.appendChild(row);
    }
  }

  function appendMeta(dl, label, value) {
    const wrapper = makeEl('div');
    wrapper.appendChild(makeEl('dt', null, label));
    wrapper.appendChild(makeEl('dd', null, value));
    dl.appendChild(wrapper);
  }

  function renderSummary(result) {
    const report = result.report;
    const predictions = result.visuals.predictions;
    renderModelSummary('psd-summary', 'PSD + ML', `v${predictions.psd_ml.model_version}`, predictions.psd_ml);
    renderModelSummary('eegnet-summary', 'EEGNet', `v${predictions.eegnet.model_version}`, predictions.eegnet);

    const grid = $('meta-grid');
    clearChildren(grid);
    const input = report.input;
    const meta = input.source_metadata || {};
    appendMeta(grid, 'Input SHA-256', input.sha256);
    appendMeta(grid, 'Source metadata', `${meta.sfreq_hz} Hz · ${meta.n_channels} ch · ${formatNumber(meta.duration_sec, 1)} s`);
    appendMeta(grid, 'Epochs / trials', `${report.preprocessing.epoch_count} × ${report.preprocessing.epoch_shape.slice(1).join('×')}`);
    appendMeta(grid, 'Event counts', `T1 ${report.preprocessing.trial_counts.T1} · T2 ${report.preprocessing.trial_counts.T2}`);
    appendMeta(grid, 'ICA mode / excluded', `${report.ica.mode} · [${report.ica.excluded_components.join(', ') || 'none'}]`);
    appendMeta(
      grid,
      'ICA components / rank',
      `${report.ica.n_components} / ${report.ica.effective_rank} (${report.ica.component_policy || 'effective_rank'})`
    );
    appendMeta(grid, 'Models manifest', `${String(report.models.manifest_sha256).slice(0, 16)}…`);
    appendMeta(grid, 'Result fingerprint', `${String(report.result_fingerprint).slice(0, 20)}…`);
    appendMeta(grid, 'Duration', `${formatNumber(report.total_duration_ms / 1000, 2)} s`);
    $('result-subtitle').textContent = '';
    setResultSubtitle(report);
  }

  function setupCanvas(canvas) {
    const rect = canvas.getBoundingClientRect();
    const width = Math.max(320, rect.width || canvas.clientWidth || 820);
    const height = Math.max(180, rect.height || canvas.clientHeight || 280);
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    return { ctx, width, height };
  }

  function drawGrid(ctx, area, xTicks, yTicks, yFormatter) {
    ctx.save();
    ctx.strokeStyle = COLORS.grid;
    ctx.lineWidth = 1;
    ctx.fillStyle = COLORS.axis;
    ctx.font = '11px ui-sans-serif, system-ui, sans-serif';
    for (const tick of yTicks) {
      const y = area.y + (1 - tick.fraction) * area.height;
      ctx.beginPath();
      ctx.moveTo(area.x, y);
      ctx.lineTo(area.x + area.width, y);
      ctx.stroke();
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.fillText(yFormatter(tick.value), area.x - 8, y);
    }
    for (const tick of xTicks) {
      const x = area.x + tick.fraction * area.width;
      ctx.beginPath();
      ctx.moveTo(x, area.y);
      ctx.lineTo(x, area.y + area.height);
      ctx.stroke();
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.fillText(tick.label, x, area.y + area.height + 7);
    }
    ctx.restore();
  }

  function drawLine(ctx, xs, ys, xMin, xMax, yMin, yMax, area, color, width) {
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.lineJoin = 'round';
    ctx.beginPath();
    for (let index = 0; index < xs.length; index += 1) {
      const x = area.x + ((xs[index] - xMin) / (xMax - xMin || 1)) * area.width;
      const y = area.y + (1 - (ys[index] - yMin) / (yMax - yMin || 1)) * area.height;
      if (index === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
    ctx.restore();
  }

  function drawLegend(ctx, entries, x, y) {
    ctx.save();
    ctx.font = '12px ui-sans-serif, system-ui, sans-serif';
    ctx.textBaseline = 'middle';
    let cursor = x;
    for (const entry of entries) {
      ctx.fillStyle = entry.color;
      ctx.fillRect(cursor, y - 2, 12, 4);
      ctx.fillStyle = COLORS.text;
      ctx.fillText(entry.label, cursor + 17, y);
      cursor += ctx.measureText(entry.label).width + 36;
    }
    ctx.restore();
  }

  function syncWaveformFilterControls() {
    const channels = (state.lastResult && state.lastResult.visuals.waveforms.channels) || [];
    if (channels.length > 0 && !channels.includes(state.waveformChannel)) {
      state.waveformChannel = channels[0];
    }
    if (!SERIES_LABELS[state.waveformSeries]) state.waveformSeries = 'compare';
    for (const button of document.querySelectorAll('#waveform-channel-chips [data-waveform-channel]')) {
      const active = button.dataset.waveformChannel === state.waveformChannel;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
    for (const button of document.querySelectorAll('#waveform-series-chips [data-waveform-series]')) {
      const active = button.dataset.waveformSeries === state.waveformSeries;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
    const summary = $('waveform-filter-summary');
    if (summary) {
      summary.textContent =
        `Channel ${state.waveformChannel || '—'} · View ${SERIES_LABELS[state.waveformSeries] || state.waveformSeries}`;
    }
  }

  function drawWaveform() {
    const result = state.lastResult;
    if (!result) return;
    const waves = result.visuals.waveforms;
    const canvas = $('waveform-canvas');
    const { ctx, width, height } = setupCanvas(canvas);
    const channels = waves.channels || [];
    const channel = channels.includes(state.waveformChannel) ? state.waveformChannel : channels[0];
    const series = SERIES_LABELS[state.waveformSeries] ? state.waveformSeries : 'compare';
    const times = waves.times_sec || [];
    const seriesEntries = [];
    if (series === 'raw') seriesEntries.push({ label: 'Raw', data: waves.raw_uv[channel], color: COLORS.raw });
    if (series === 'filtered') seriesEntries.push({ label: 'Filtered', data: waves.filtered_uv[channel], color: COLORS.filtered });
    if (series === 'ica') seriesEntries.push({ label: 'ICA cleaned', data: waves.ica_cleaned_uv[channel], color: COLORS.ica });
    if (series === 'compare') {
      seriesEntries.push({ label: 'Filtered', data: waves.filtered_uv[channel], color: COLORS.filtered });
      seriesEntries.push({ label: 'ICA cleaned', data: waves.ica_cleaned_uv[channel], color: COLORS.ica });
    }
    const area = { x: 58, y: 26, width: width - 76, height: height - 62 };
    let yMin = Infinity;
    let yMax = -Infinity;
    for (const entry of seriesEntries) {
      for (const value of entry.data || []) {
        if (value < yMin) yMin = value;
        if (value > yMax) yMax = value;
      }
    }
    if (!Number.isFinite(yMin) || !Number.isFinite(yMax)) {
      yMin = -1;
      yMax = 1;
    }
    const pad = Math.max((yMax - yMin) * 0.08, 1e-6);
    yMin -= pad;
    yMax += pad;
    const xMin = times[0] || 0;
    const xMax = times[times.length - 1] || 1;

    ctx.fillStyle = '#0a1220';
    ctx.fillRect(0, 0, width, height);
    const xTicks = [0, 0.25, 0.5, 0.75, 1].map((frac) => ({
      fraction: frac,
      label: `${formatNumber(xMin + (xMax - xMin) * frac, 1)} s`
    }));
    const yTicks = [0, 0.25, 0.5, 0.75, 1].map((frac) => ({
      fraction: frac,
      value: yMin + (yMax - yMin) * frac
    }));
    drawGrid(ctx, area, xTicks, yTicks, (value) => formatNumber(value, 0));
    for (const entry of seriesEntries) {
      if (!entry.data) continue;
      drawLine(ctx, times, entry.data, xMin, xMax, yMin, yMax, area, entry.color, 1.5);
    }
    drawLegend(ctx, seriesEntries, area.x, 14);
    ctx.save();
    ctx.fillStyle = COLORS.axis;
    ctx.font = '11px ui-sans-serif, system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText('µV', 8, area.y - 8);
    ctx.restore();
    const down = waves.downsampled || {};
    $('waveform-note').textContent =
      `Channel ${channel} · View ${SERIES_LABELS[series]} · ${down.original_samples || '?'} samples decimated to ` +
      `${down.displayed_points || times.length} points (step ${down.decimation_step || 1}). Source file was not modified.`;
  }

  function renderIca(result) {
    const ica = result.visuals.ica || result.report.ica;
    const stats = $('ica-stats');
    clearChildren(stats);
    const chips = [
      ['Method', `${ica.method} · seed ${ica.seed}`],
      ['Components / rank', `${ica.n_components} / ${ica.effective_rank} (${ica.component_policy || 'effective_rank'})`],
      ['Mode', ica.mode],
      ['RMS before', `${formatNumber(ica.before_rms_uv, 2)} µV`],
      ['RMS after', `${formatNumber(ica.after_rms_uv, 2)} µV`],
      ['Flagged', `[${ica.flagged_components.join(', ') || 'none'}]`]
    ];
    for (const [label, value] of chips) {
      const chip = makeEl('span', 'chip');
      chip.appendChild(makeEl('strong', null, `${label}: `));
      chip.appendChild(document.createTextNode(String(value)));
      stats.appendChild(chip);
    }
    const tbody = $('ica-table-body');
    clearChildren(tbody);
    for (const component of ica.components || []) {
      const tr = document.createElement('tr');
      tr.appendChild(makeEl('td', null, component.component));
      tr.appendChild(makeEl('td', null, formatNumber(component.kurtosis, 2)));
      tr.appendChild(makeEl('td', null, formatNumber(component.max_eog_correlation, 2)));
      tr.appendChild(makeEl('td', null, `${(Number(component.mixing_energy_share || 0) * 100).toFixed(1)}%`));
      const candidateCell = document.createElement('td');
      candidateCell.appendChild(
        makeEl(
          'span',
          `badge ${component.flagged ? 'badge-flag' : 'badge-none'}`,
          component.flagged ? (component.reasons || []).join(', ') || 'flagged' : 'no'
        )
      );
      tr.appendChild(candidateCell);
      const statusCell = document.createElement('td');
      statusCell.appendChild(
        makeEl(
          'span',
          `badge ${component.excluded ? 'badge-excl' : 'badge-none'}`,
          component.excluded ? 'excluded' : 'kept'
        )
      );
      tr.appendChild(statusCell);
      tbody.appendChild(tr);
    }
    const proxyNote = ica.eog_proxy_note || 'Fp1/Fp2 frontal proxy is not EOG ground truth.';
    const autoNote =
      ica.auto_exclusion_note ||
      'Rule-flagged candidates are automatically excluded as an un-reviewed research-demo rule and used consistently in training and inference.';
    $('ica-note').textContent =
      `${proxyNote} Thresholds: frontal proxy correlation ≥ ${ica.correlation_threshold}, kurtosis ≥ ${ica.kurtosis_threshold}. ` +
      `Rule-assisted candidates only; not a clinical artifact classifier. ${autoNote} MIA FastICA implementation reused from backend/denoising; shared module not modified.`;
  }

  function renderPsd(result) {
    const psd = result.visuals.psd;
    if (!psd) return;
    const canvas = $('psd-canvas');
    const { ctx, width, height } = setupCanvas(canvas);
    const area = { x: 64, y: 26, width: width - 82, height: height - 62 };
    const freqs = psd.freqs_hz || [];
    const rawPower = psd.power_uv2_per_hz || [];
    const logs = rawPower.map((value) => Math.log10(Math.max(Number(value), 1e-6)));
    let yMin = Math.min(...logs);
    let yMax = Math.max(...logs);
    if (!Number.isFinite(yMin) || !Number.isFinite(yMax) || yMax - yMin < 0.1) {
      yMin = (Number.isFinite(yMin) ? yMin : -2) - 0.5;
      yMax = (Number.isFinite(yMax) ? yMax : 2) + 0.5;
    }
    const pad = (yMax - yMin) * 0.08;
    yMin -= pad;
    yMax += pad;
    const xMin = freqs[0] || 0.5;
    const xMax = freqs[freqs.length - 1] || 45;
    ctx.fillStyle = '#0a1220';
    ctx.fillRect(0, 0, width, height);

    const bands = [
      ['Delta', 0.5, 4, 'rgba(122, 167, 255, 0.08)'],
      ['Theta', 4, 8, 'rgba(52, 211, 196, 0.08)'],
      ['Alpha', 8, 13, 'rgba(110, 231, 168, 0.09)'],
      ['Beta', 13, 30, 'rgba(243, 179, 91, 0.08)'],
      ['Gamma', 30, 45, 'rgba(179, 140, 255, 0.09)']
    ];
    ctx.save();
    for (const [label, low, high, color] of bands) {
      const x1 = area.x + ((Math.max(low, xMin) - xMin) / (xMax - xMin)) * area.width;
      const x2 = area.x + ((Math.min(high, xMax) - xMin) / (xMax - xMin)) * area.width;
      ctx.fillStyle = color;
      ctx.fillRect(x1, area.y, Math.max(0, x2 - x1), area.height);
      ctx.fillStyle = COLORS.axis;
      ctx.font = '10px ui-sans-serif, system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      if (x2 - x1 > 32) ctx.fillText(label, (x1 + x2) / 2, area.y + 4);
    }
    ctx.restore();

    const xTicks = [0.5, 10, 20, 30, 45].filter((v) => v >= xMin && v <= xMax).map((value) => ({
      fraction: (value - xMin) / (xMax - xMin),
      label: `${value} Hz`
    }));
    const yTicks = [0, 0.25, 0.5, 0.75, 1].map((frac) => ({
      fraction: frac,
      value: yMin + (yMax - yMin) * frac
    }));
    drawGrid(ctx, area, xTicks, yTicks, (value) => `10^${formatNumber(value, 1)}`);
    drawLine(ctx, freqs, logs, xMin, xMax, yMin, yMax, area, COLORS.ica, 1.8);
    ctx.save();
    ctx.fillStyle = COLORS.axis;
    ctx.font = '11px ui-sans-serif, system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText('µV²/Hz (log scale)', 8, area.y - 8);
    ctx.restore();

    const bandBars = $('band-bars');
    clearChildren(bandBars);
    const order = ['delta', 'theta', 'alpha', 'beta', 'gamma'];
    const absolute = (psd.band_power_mean && psd.band_power_mean.absolute) || {};
    const relative = (psd.band_power_mean && psd.band_power_mean.relative) || {};
    for (const band of order) {
      const rel = Number(relative[band] || 0);
      const abs = Number(absolute[band] || 0);
      const row = makeEl('div', 'band-row');
      row.appendChild(makeEl('span', 'band-label', band));
      const track = makeEl('div', 'band-track');
      const fill = makeEl('div', 'band-fill');
      fill.style.width = `${Math.max(0, Math.min(100, rel * 100))}%`;
      track.appendChild(fill);
      row.appendChild(track);
      row.appendChild(
        makeEl('span', 'band-value', `${(rel * 100).toFixed(1)}% · ${abs.toFixed(1)} µV²`)
      );
      bandBars.appendChild(row);
    }
    $('psd-note').textContent =
      `Source: ${psd.source}. PSD curve is mean across ${psd.channels ? psd.channels.length : 16} channels; ` +
      'band powers use MIA PyTorch Welch band-power implementation (compute_band_features). Units per channel.';
  }

  function renderPredictions(result) {
    const predictions = result.visuals.predictions;
    if (!predictions) return;
    const tbody = $('trials-table-body');
    clearChildren(tbody);
    const psdTrials = (predictions.psd_ml && predictions.psd_ml.per_trial) || [];
    const eegTrials = (predictions.eegnet && predictions.eegnet.per_trial) || [];
    const count = Math.max(psdTrials.length, eegTrials.length);
    for (let index = 0; index < count; index += 1) {
      const psd = psdTrials[index] || {};
      const eeg = eegTrials[index] || {};
      const tr = document.createElement('tr');
      tr.appendChild(makeEl('td', null, psd.trial || index + 1));
      tr.appendChild(makeEl('td', null, formatNumber(psd.onset_sec, 2)));
      tr.appendChild(makeEl('td', null, psd.label_code || eeg.label_code || '?'));
      const psdProb = psd.probabilities ? psd.probabilities.T2 : null;
      const psdProbCell = makeEl(
        'td',
        psd.correct === false ? 'cell-bad' : psd.correct === true ? 'cell-ok' : '',
        psdProb !== null && psdProb !== undefined ? formatNumber(psdProb, 3) : 'n/a'
      );
      tr.appendChild(psdProbCell);
      tr.appendChild(makeEl('td', psd.correct === false ? 'cell-bad' : 'cell-ok', psd.predicted_code || 'n/a'));
      const eegProb = eeg.probabilities ? eeg.probabilities.T2 : null;
      const eegProbCell = makeEl(
        'td',
        eeg.correct === false ? 'cell-bad' : eeg.correct === true ? 'cell-ok' : '',
        eegProb !== null && eegProb !== undefined ? formatNumber(eegProb, 3) : 'n/a'
      );
      tr.appendChild(eegProbCell);
      tr.appendChild(makeEl('td', eeg.correct === false ? 'cell-bad' : 'cell-ok', eeg.predicted_code || 'n/a'));
      tbody.appendChild(tr);
    }
  }

  function populateWaveControls(result) {
    const waves = result.visuals.waveforms;
    const channels = waves.channels || [];
    if (!channels.includes(state.waveformChannel)) {
      state.waveformChannel = channels[0] || 'Fp1';
    }
    const channelChips = $('waveform-channel-chips');
    clearChildren(channelChips);
    for (const channel of channels) {
      const button = makeEl('button', 'waveform-chip', channel);
      button.type = 'button';
      button.dataset.waveformChannel = channel;
      button.dataset.tooltip = channelTooltip(channel);
      button.setAttribute('aria-label', `${channel}：${channelTooltip(channel)}`);
      button.setAttribute('aria-pressed', channel === state.waveformChannel ? 'true' : 'false');
      if (channel === state.waveformChannel) button.classList.add('is-active');
      channelChips.appendChild(button);
    }
    syncWaveformFilterControls();
  }

  function renderResult(payload) {
    const result = payload.result;
    if (!result) return;
    state.lastResult = result;
    $('results').hidden = false;
    $('rerun-btn').hidden = false;
    clearError();
    const reviewOnly = Boolean(result.report.review_only) || !result.visuals.predictions;
    const reviewBanner = $('review-only-banner');
    if (reviewOnly) {
      $('summary-card').hidden = true;
      $('psd-panel').hidden = true;
      $('prediction-panel').hidden = true;
      reviewBanner.hidden = false;
      reviewBanner.textContent =
        result.report.review_only_reason ||
        'Review-only mode: ICA was not applied; model predictions, PSD scoring and evaluation references are disabled.';
      populateWaveControls(result);
      drawWaveform();
      renderIca(result);
    } else {
      $('summary-card').hidden = false;
      $('psd-panel').hidden = false;
      $('prediction-panel').hidden = false;
      reviewBanner.hidden = true;
      reviewBanner.textContent = '';
      renderSummary(result);
      populateWaveControls(result);
      drawWaveform();
      renderIca(result);
      renderPsd(result);
      renderPredictions(result);
    }
    $('report-json').textContent = JSON.stringify(result.report, null, 2);
    updateStatus({
      stage: 'completed',
      progress: 100,
      detail: `Completed in ${formatNumber(result.report.total_duration_ms / 1000, 2)} s · result fingerprint ${String(
        result.report.result_fingerprint
      ).slice(0, 12)}…`
    });
  }

  async function pollJob(jobId) {
    state.polling = true;
    state.activeJobId = jobId;
    let failures = 0;
    while (state.polling && state.activeJobId === jobId) {
      const response = await fetch(`/api/v1/demo/jobs/${encodeURIComponent(jobId)}`, { cache: 'no-store' });
      if (!response.ok) {
        failures += 1;
        if (failures >= 3) {
          throw new Error(await readError(response));
        }
      } else {
        failures = 0;
        const job = await response.json();
        updateStatus(job);
        if (job.status === 'completed') {
          state.polling = false;
          setButtonsDisabled(false);
          renderResult(job);
          return;
        }
        if (job.status === 'failed') {
          state.polling = false;
          setButtonsDisabled(false);
          showError(formatErrorDetail(job.error || 'Analysis failed'));
          return;
        }
      }
      await new Promise((resolve) => window.setTimeout(resolve, 350));
    }
  }

  async function startJob(source) {
    clearError();
    state.currentSource = source;
    state.lastResult = null;
    $('results').hidden = true;
    $('rerun-btn').hidden = true;
    setButtonsDisabled(true);
    $('status-panel').hidden = false;
    updateStatus({ stage: 'queued', progress: 0, detail: 'Submitting job…' });
    const icaMode = $('ica-mode').value;
    try {
      let response;
      if (source.kind === 'sample') {
        response = await fetch(`/api/v1/demo/jobs/sample?ica_mode=${encodeURIComponent(icaMode)}`, {
          method: 'POST'
        });
      } else {
        const form = new FormData();
        form.append('file', source.file);
        form.append('ica_mode', icaMode);
        response = await fetch('/api/v1/demo/jobs', { method: 'POST', body: form });
      }
      if (!response.ok) {
        throw new Error(await readError(response));
      }
      const job = await response.json();
      updateStatus(job);
      await pollJob(job.job_id);
    } catch (error) {
      state.polling = false;
      setButtonsDisabled(false);
      showError(error && error.message ? error.message : String(error));
    }
  }

  async function loadInfo() {
    try {
      const response = await fetch('/api/v1/demo/info');
      if (!response.ok) throw new Error(await readError(response));
      state.info = await response.json();
      const sampleNote = state.info.sample && state.info.sample.held_out_subject
        ? `Bundled held-out subject ${state.info.sample.held_out_subject} (${state.info.sample.filename})`
        : 'Bundled held-out S030R04 sample';
      $('sample-btn').textContent = `Run held-out sample (${state.info.sample.filename})`;
      $('sample-btn').title = sampleNote;
      const models = state.info.models || {};
      if (models.artifacts && $('upload-hint')) {
        const psdMetrics = ((models.artifacts.psd_ml || {}).metrics || {}).holdout || {};
        const eegMetrics = ((models.artifacts.eegnet || {}).metrics || {}).holdout || {};
        $('upload-hint').textContent =
          `Fixed 16-channel montage · 1–40 Hz FIR · average reference · 128 Hz · 0.5–3.5 s epochs. ` +
          `Flagged-mode ICA candidate exclusion is an un-reviewed research-demo rule used consistently in training/inference; ` +
          `none is review-only (no predictions/PSD). Held-out S030 balanced accuracy (research baseline, not generalisation evidence): ` +
          `PSD+ML ${formatNumber(psdMetrics.balancedAccuracy, 2)}, EEGNet ${formatNumber(eegMetrics.balancedAccuracy, 2)}. ` +
          `Possible ocular/cue confounds are not excluded. Source files are never modified.`;
      }
    } catch (error) {
      showError(`無法載入 Demo 資訊：${error && error.message ? error.message : String(error)}`);
    }
  }

  function bindEvents() {
    $('analyze-btn').addEventListener('click', () => {
      const input = $('file-input');
      const file = input.files && input.files[0];
      if (!file) {
        showError('請先選擇一個 EEGMMIDB .edf 檔案，或按「Run held-out sample」。');
        return;
      }
      void startJob({ kind: 'file', file });
    });

    $('sample-btn').addEventListener('click', () => {
      void startJob({ kind: 'sample' });
    });

    $('rerun-btn').addEventListener('click', () => {
      if (!state.currentSource) return;
      if (state.currentSource.kind === 'file') {
        const input = $('file-input');
        const file = input.files && input.files[0];
        if (!file) {
          showError('Please re-select the EDF file before re-running.');
          return;
        }
        void startJob({ kind: 'file', file });
      } else {
        void startJob({ kind: 'sample' });
      }
    });

    $('waveform-filters').addEventListener('click', (event) => {
      const target = event.target instanceof Element ? event.target.closest('button') : null;
      if (!target) return;
      const channel = target.dataset.waveformChannel;
      const series = target.dataset.waveformSeries;
      if (channel) {
        state.waveformChannel = channel;
      } else if (series) {
        state.waveformSeries = series;
      } else {
        return;
      }
      syncWaveformFilterControls();
      drawWaveform();
    });

    $('download-report').addEventListener('click', () => {
      if (!state.lastResult) return;
      const report = state.lastResult.report || {};
      const blob = new Blob([JSON.stringify(report, null, 2) + '\n'], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `mia-eeg-report-${report.run_id || 'result'}.json`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    });

    window.addEventListener('resize', () => {
      if (!state.lastResult) return;
      drawWaveform();
      if (!state.lastResult.report.review_only) renderPsd(state.lastResult);
    });
  }

  document.addEventListener('DOMContentLoaded', () => {
    bindEvents();
    void loadInfo();
  });
})();
