(function () {
  'use strict';
  const base = new URL('./', document.currentScript.src);
  const byId = id => document.getElementById(id);
  const fieldIds = { chartNo:'f_chartNo', name:'f_name', gender:'f_gender', age:'f_age' };
  let serial = 0;
  let cancelRecognition = null;
  let previewUrl = '';
  let reviewed = false;
  let hasCandidates = false;

  const status = text => { byId('patientOcrStatus').textContent = text; };
  function closePreview() {
    const img = byId('patientOcrPreview');
    img.removeAttribute('src');
    img.hidden = true;
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = '';
  }
  function reset({ keepReview = false } = {}) {
    serial++;
    cancelRecognition?.();
    cancelRecognition = null;
    closePreview();
    hasCandidates = false;
    if (!keepReview) reviewed = false;
    byId('patientOcrReview').hidden = true;
    byId('patientOcrUse').disabled = true;
    byId('patientOcrConfirm').checked = false;
    byId('patientOcrClear').hidden = true;
    for (const key of Object.keys(fieldIds)) {
      byId('patientOcr_' + key).value = '';
      byId('patientOcrHint_' + key).textContent = '';
    }
    for (const id of ['patientOcrCamera', 'patientOcrFile']) byId(id).value = '';
    byId('patientOcrDuplicate').textContent = '';
    status('');
  }

  function localDate() {
    const date = new Date();
    return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
  }
  function episode() {
    const isOutpatient = byId('f_outInpatient').value === '外来';
    return {
      date: isOutpatient ? (byId('f_certExperienceDate').value || byId('f_admDate').value) : byId('f_admDate').value,
      facility: byId('f_facility').value,
    };
  }
  function matchesFor(id) { return PatientOcrCore.findPatientIdMatches(cases, id, episode(), editingId); }

  function refreshReview() {
    if (!hasCandidates) return;
    const id = byId('patientOcr_chartNo').value.trim();
    const { matches, sameEpisode } = matchesFor(id);
    byId('patientOcrDuplicate').textContent = sameEpisode.length
      ? '同じ患者ID・同じ受診／入院日で登録済みです。既存の症例を確認してください。'
      : matches.length
        ? '同じ患者IDの既存症例が' + matches.length + '件あります。別の受診・入院か確認してください。'
        : '';
    byId('patientOcrUse').disabled = !byId('patientOcrConfirm').checked || !!sameEpisode.length ||
      !byId('patientOcr_name').value.trim() || !id;
  }

  function canvasImage(source) {
    const width = source.naturalWidth || source.width;
    const height = source.naturalHeight || source.height;
    if (!width || !height || width * height > 50_000_000) throw new Error('image size');
    const ratio = Math.min(1, 2500 / Math.max(width, height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * ratio));
    canvas.height = Math.max(1, Math.round(height * ratio));
    const context = canvas.getContext('2d', { alpha:false });
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(source, 0, 0, canvas.width, canvas.height);
    return canvas;
  }

  // The engine has an opaque origin, no application storage, and access only to its bundled assets.
  function recognizeInSandbox(blob, referenceDate, progress) {
    const asset = path => new URL(path, base).href;
    const library = asset('vendor/js/dist/tesseract.min.js');
    const worker = asset('vendor/js/dist/worker.min.js');
    const core = asset('vendor/core/tesseract-core-lstm.wasm.js');
    const parser = asset('core.js');
    const runner = asset('runner.js');
    const langPath = asset('vendor/models');
    const policy = [
      "default-src 'none'",
      "script-src 'wasm-unsafe-eval' " + [library, worker, core, parser, runner].join(' '),
      'worker-src blob:',
      'connect-src ' + langPath + '/jpn.traineddata.gz ' + langPath + '/eng.traineddata.gz',
      "base-uri 'none'", "form-action 'none'", "object-src 'none'",
    ].join('; ');
    const attr = text => text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
    const frame = document.createElement('iframe');
    const channel = new MessageChannel();
    let cancel;
    frame.hidden = true;
    frame.title = '端末内の患者情報OCR';
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.referrerPolicy = 'no-referrer';
    frame.srcdoc = '<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer">' +
      '<meta http-equiv="Content-Security-Policy" content="' + attr(policy) + '">' +
      [library, parser, runner].map(url => '<script src="' + attr(url) + '"><' + '/script>').join('');
    const result = new Promise((resolve, reject) => {
      const cleanup = () => {
        channel.port1.close();
        channel.port2.close();
        frame.remove();
      };
      cancel = () => { cleanup(); reject(new Error('cancelled')); };
      channel.port1.onmessage = event => {
        const msg = event.data;
        if (msg?.type === 'progress') { progress(msg.value); return; }
        cleanup();
        if (msg?.type === 'result' && msg.fields) resolve(msg.fields);
        else reject(new Error('OCR failed'));
      };
      frame.addEventListener('load', () => {
        // The sandbox has an opaque origin; the one-use port is the return channel.
        frame.contentWindow?.postMessage({ type:'patient-photo-ocr', blob, referenceDate, worker, core, langPath }, '*', [channel.port2]);
      }, { once:true });
      document.body.append(frame);
    });
    return { result, cancel };
  }

  async function recognize(source) {
    reset({ keepReview:true });
    const job = serial;
    const referenceDate = episode().date || byId('f_opDate').value || localDate();
    const current = () => job === serial && byId('addModal').classList.contains('open') && !editingId;
    let activeJob;
    const timeout = setTimeout(() => {
      if (!current()) return;
      reset({ keepReview:true });
      status('読み取りがタイムアウトしました。患者基本情報欄だけの小さな画像で再試行してください。');
    }, 60000);
    try {
      byId('patientOcrClear').hidden = false;
      status('読み取りを準備しています…');
      const canvas = canvasImage(source);
      const preview = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
      if (!current()) return;
      if (!preview) throw new Error('image encoding');
      previewUrl = URL.createObjectURL(preview);
      byId('patientOcrPreview').src = previewUrl;
      byId('patientOcrPreview').hidden = false;
      activeJob = recognizeInSandbox(preview, referenceDate, value => {
        if (current()) status('画像を読み取り中… ' + Math.round(value * 100) + '%');
      });
      cancelRecognition = activeJob.cancel;
      const parsed = await activeJob.result;
      if (!current()) return;
      for (const [field, candidate] of Object.entries(parsed)) {
        byId('patientOcr_' + field).value = candidate.value;
        byId('patientOcrHint_' + field).textContent = candidate.message || '候補を画像と照合してください。';
      }
      hasCandidates = true;
      byId('patientOcrReview').hidden = false;
      status('読み取り結果を確認してください。まだ登録されていません。');
      refreshReview();
    } catch (_) {
      if (current()) {
        reset({ keepReview:true });
        status('読み取れませんでした。PNGまたはJPEGの鮮明な画像で試すか、手入力してください。');
      }
    } finally {
      clearTimeout(timeout);
      if (activeJob && cancelRecognition === activeJob.cancel) cancelRecognition = null;
    }
  }

  async function loadFile(event) {
    const file = event.target.files?.[0];
    if (!file) return;
    reset({ keepReview:true });
    if (file.size > 15 * 1024 * 1024 || (file.type && !file.type.startsWith('image/'))) {
      status('15 MB以下の画像を選んでください。');
      return;
    }
    const job = serial;
    byId('patientOcrClear').hidden = false;
    const localUrl = URL.createObjectURL(file);
    try {
      const image = new Image();
      image.src = localUrl;
      await image.decode();
      URL.revokeObjectURL(localUrl);
      if (job === serial && byId('addModal').classList.contains('open')) await recognize(image);
    } catch (_) {
      if (job === serial) status('画像を開けません。PNGまたはJPEGで試してください。');
    } finally {
      URL.revokeObjectURL(localUrl);
    }
  }

  function demo() {
    const canvas = document.createElement('canvas');
    canvas.width = 1360; canvas.height = 650;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#111'; ctx.font = '56px "Hiragino Sans", "Arial", sans-serif';
    ['患者ID: 00002841', '氏名: 山田 はなこ', '性別: 女性', '生年月日: 1987/05/21']
      .forEach((line, i) => ctx.fillText(line, 72, 120 + i * 140));
    void recognize(canvas);
  }

  function applyReview() {
    if (!hasCandidates || !byId('patientOcrConfirm').checked) return;
    refreshReview();
    const fields = Object.fromEntries(Object.keys(fieldIds).map(key => [key, byId('patientOcr_' + key).value.trim()]));
    if (!fields.chartNo || !fields.name || matchesFor(fields.chartNo).sameEpisode.length) return;
    if (!/^(?=.*\p{L})[\p{L}\p{M}々〆ヶー・ .’'-]{2,50}$/u.test(fields.name)) {
      status('氏名の表記を画像と照合してください。'); return;
    }
    if (!/^(?=.*\d)[A-Z0-9][A-Z0-9-]{1,31}$/.test(PatientOcrCore.normalizeId(fields.chartNo))) {
      status('患者IDの形式を画像と照合してください。'); return;
    }
    if (fields.age && (!/^\d{1,3}$/.test(fields.age) || Number(fields.age) > 130)) {
      status('年齢は0〜130の整数で入力してください。'); return;
    }
    const edits = Object.entries(fieldIds).filter(([key, id]) => fields[key] && byId(id).value && byId(id).value !== fields[key]);
    if (edits.length && !confirm('入力済みの項目を、確認した内容で置き換えますか？')) return;
    for (const [key, id] of Object.entries(fieldIds)) if (fields[key]) byId(id).value = fields[key];
    reviewed = true;
    reset({ keepReview:true });
    status('フォームに反映しました。画像は破棄されました。症例の登録は通常の「保存」で行います。');
  }

  function canSave() {
    if (hasCandidates || !byId('patientOcrClear').hidden) {
      alert('画像の読み取り結果を確認して反映するか、「写真・候補を破棄」を押してから保存してください。');
      switchFormTab('info');
      return false;
    }
    if (!reviewed) return true;
    const id = byId('f_chartNo').value;
    if (!/^(?=.*\d)[A-Z0-9][A-Z0-9-]{1,31}$/.test(PatientOcrCore.normalizeId(id))) {
      alert('写真から反映した症例は、保存前に患者IDを確認してください。');
      return false;
    }
    const { matches, sameEpisode } = matchesFor(id);
    if (sameEpisode.length) {
      alert('同じ患者ID・同じ受診／入院日の症例が登録済みです。既存の症例を確認してください。');
      return false;
    }
    return !matches.length || confirm('同じ患者IDの症例が既にあります。別の受診・入院として新規保存しますか？');
  }

  window.PatientPhotoOcr = {
    reset, canSave,
    initialize() {
      for (const id of ['patientOcrCamera', 'patientOcrFile']) byId(id).addEventListener('change', loadFile);
      byId('patientOcrDemo').addEventListener('click', demo);
      byId('patientOcrClear').addEventListener('click', () => reset({ keepReview:true }));
      byId('patientOcrUse').addEventListener('click', applyReview);
      byId('patientOcrConfirm').addEventListener('change', refreshReview);
      byId('patientOcrReview').addEventListener('input', event => {
        if (event.target === byId('patientOcrConfirm')) return;
        byId('patientOcrConfirm').checked = false;
        refreshReview();
      });
    },
  };
})();
