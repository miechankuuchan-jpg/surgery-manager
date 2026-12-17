/* This file runs in the sandboxed OCR frame, never in the patient app itself. */
window.addEventListener('message', async event => {
  if (event.source !== window.parent || event.data?.type !== 'patient-photo-ocr' || !event.ports[0]) return;
  const port = event.ports[0];
  const config = event.data;
  let worker;
  try {
    worker = await Tesseract.createWorker(['jpn', 'eng'], 1, {
      workerPath: config.worker,
      corePath: config.core,
      langPath: config.langPath,
      workerBlobURL: true,
      cacheMethod: 'none',
      logger(message) {
        if (message.status === 'recognizing text') port.postMessage({ type:'progress', value:message.progress });
      },
      errorHandler() { port.postMessage({ type:'error' }); },
    });
    const { data } = await worker.recognize(config.blob, {}, { text:true, blocks:true });
    port.postMessage({ type:'result', fields:PatientOcrCore.parsePatientOcr(data, config.referenceDate) });
  } catch (_) {
    port.postMessage({ type:'error' });
  } finally {
    if (worker) await worker.terminate().catch(() => {});
    port.close();
  }
}, { once:true });
