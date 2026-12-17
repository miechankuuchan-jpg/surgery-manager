/* Generic label-based parser for the local OCR trial. No persistence or network access. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.PatientOcrCore = api;
})(globalThis, function () {
  'use strict';
  const labels = [
    ['chartNo', '患\\s*者\\s*(?:I\\s*D|番\\s*号)|カ\\s*ル\\s*テ\\s*(?:I\\s*D|番\\s*号|No\\.?)|Patient\\s*ID'],
    ['name', '(?:患\\s*者\\s*)?氏\\s*名|患\\s*者\\s*名|お\\s*名\\s*前'],
    ['gender', '性\\s*別|Sex|Gender'],
    ['age', '年\\s*齢|Age'],
    ['dob', '生\\s*年\\s*月\\s*日|誕\\s*生\\s*日|DOB'],
  ];
  const token = new RegExp(labels.map(([, pattern]) => '(' + pattern + ')').join('|'), 'gi');
  const normalizeId = value => String(value ?? '').normalize('NFKC').trim().replace(/\s+/g, '').toUpperCase();
  const normalizeEpisodeDate = value => String(value ?? '').trim();

  function parseDate(value) {
    const text = String(value ?? '').normalize('NFKC').replace(/\s+/g, '');
    const match = text.match(/^(?:(昭和|平成|令和)(元|\d{1,2})|(\d{4}))[\/年.\-](\d{1,2})[\/月.\-](\d{1,2})日?$/);
    if (!match) return null;
    const [, era, eraYear, western, month, day] = match;
    const eras = {
      昭和: [1925, '1926-12-25', '1989-01-07'],
      平成: [1988, '1989-01-08', '2019-04-30'],
      令和: [2018, '2019-05-01', '9999-12-31'],
    };
    if (era && eraYear === '0') return null;
    const y = era ? eras[era][0] + (eraYear === '元' ? 1 : Number(eraYear)) : Number(western);
    const iso = [y, String(month).padStart(2, '0'), String(day).padStart(2, '0')].join('-');
    const d = new Date(iso + 'T00:00:00Z');
    if (!Number.isFinite(d.getTime()) || d.toISOString().slice(0, 10) !== iso) return null;
    if (era && (iso < eras[era][1] || iso > eras[era][2])) return null;
    return iso;
  }

  function ageOnDate(dob, reference) {
    const birth = parseDate(dob);
    const asOf = parseDate(reference);
    if (!birth || !asOf || birth > asOf) return null;
    const age = Number(asOf.slice(0, 4)) - Number(birth.slice(0, 4)) -
      (asOf.slice(5) < birth.slice(5) ? 1 : 0);
    return age >= 0 && age <= 130 ? age : null;
  }

  function cleanValue(field, raw) {
    const value = raw.trim().replace(/^[:=：]+\s*/, '').trim();
    if (field === 'chartNo') {
      const id = normalizeId(value);
      return /^(?=.*\d)[A-Z0-9][A-Z0-9-]{1,31}$/.test(id) ? id : '';
    }
    if (field === 'name') {
      const name = value.replace(/\s+/g, ' ').replace(/\s*様$/, '').trim();
      return /^(?=.*\p{L})[\p{L}\p{M}々〆ヶー・ .’'-]{2,50}$/u.test(name) ? name : '';
    }
    if (field === 'gender') {
      if (/^(?:男\s*性?|male|m)$/i.test(value)) return '男';
      if (/^(?:女\s*性?|female|f)$/i.test(value)) return '女';
      return '';
    }
    if (field === 'age') {
      const match = value.match(/^(\d{1,3})\s*(?:歳|才|years?)?(?:\s+\d{1,2}\s*(?:か月|ヶ月))?$/i);
      return match && Number(match[1]) <= 130 ? String(Number(match[1])) : '';
    }
    return parseDate(value) || '';
  }

  function parsePatientOcr({ text = '', blocks = [] }, referenceDate) {
    const lines = (Array.isArray(blocks) ? blocks : []).flatMap(block =>
      (block.paragraphs || []).flatMap(paragraph => paragraph.lines || []));
    const source = lines.length ? lines : String(text).split(/\r?\n/).map(line => ({ text: line }));
    const found = Object.fromEntries(labels.map(([field]) => [field, []]));
    for (const line of source) {
      const input = String(line.text || '').normalize('NFKC');
      const hits = [...input.matchAll(token)];
      for (const [index, hit] of hits.entries()) {
        const field = labels[hit.slice(1).findIndex(Boolean)][0];
        const raw = input.slice(hit.index + hit[0].length, hits[index + 1]?.index).trim();
        found[field].push({
          value: cleanValue(field, raw),
          confidence: typeof line.confidence === 'number' && Number.isFinite(line.confidence) ? line.confidence : null,
        });
      }
    }
    function resolve(field) {
      const candidates = found[field].filter(item => item.value);
      if (!candidates.length) {
        return { value: '', message: found[field].length ? '形式を判定できません。手入力してください。' : '見つかりません。手入力できます。' };
      }
      if (new Set(candidates.map(item => item.value)).size > 1) {
        return { value: '', message: '異なる候補が複数あります。画像と照合して手入力してください。' };
      }
      const sample = candidates.sort((a, b) => (b.confidence ?? -1) - (a.confidence ?? -1))[0];
      const message = sample.confidence === null ? '認識精度は判定できません。画像と照合してください。' :
        sample.confidence < 85 ? '認識精度が低めです。画像と照合してください。' : '';
      return { ...sample, message };
    }
    const fields = Object.fromEntries(['chartNo', 'name', 'gender', 'age'].map(field => [field, resolve(field)]));
    if (!found.age.length) {
      const dob = resolve('dob');
      const age = ageOnDate(dob.value, referenceDate);
      if (age !== null) fields.age = {
        value: String(age),
        confidence: dob.confidence,
        message: '生年月日から計算（基準日 ' + referenceDate + '）。' + (dob.message || '') + '元の画像を確認してください。',
      };
    }
    return fields;
  }

  function findPatientIdMatches(cases, id, episode = {}, editingId = null) {
    const wanted = normalizeId(id);
    const date = normalizeEpisodeDate(episode.date);
    const facility = String(episode.facility ?? '').normalize('NFKC').replace(/\s+/g, '');
    const matches = wanted ? cases.filter(c => c.id !== editingId && normalizeId(c.chartNo) === wanted) : [];
    const sameEpisode = matches.filter(c => {
      const candidateDate = normalizeEpisodeDate(c.outInpatient === '外来' ? (c.certExperienceDate || c.admDate) : (c.admDate || c.certExperienceDate));
      const candidateFacility = String(c.facility ?? '').normalize('NFKC').replace(/\s+/g, '');
      return date && date === candidateDate && (!facility || !candidateFacility || facility === candidateFacility);
    });
    return { matches, sameEpisode };
  }

  return { parsePatientOcr, ageOnDate, parseDate, normalizeId, findPatientIdMatches };
});
