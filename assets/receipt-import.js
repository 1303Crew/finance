/* Receipt OCR runs in a local worker. Only the engine and language data are fetched. */
(() => {
  const assets = new URL('./ocr/', document.currentScript.src);
  const maxBytes = 20 * 1024 * 1024;
  let engine;
  function loadEngine() {
    if (!engine) engine = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = new URL('tesseract.min.js', assets);
      script.integrity = 'sha384-r1ru3tcf6FhnCFR4B7pIFG+BhFF9LlFtz/P1y4pblWn3AGs9y3lBx5SKLNf4+rED';
      script.onload = () => resolve(window.Tesseract);
      script.onerror = () => {
        script.remove();
        engine = null;
        reject(new Error('Не удалось загрузить распознавание. Повторите попытку или введите данные вручную.'));
      };
      document.head.append(script);
    });
    return engine;
  }

  function checkAbort(signal) {
    if (signal.aborted) throw new DOMException('Распознавание отменено', 'AbortError');
  }

  async function prepareImage(file) {
    if (!file || !file.size || file.size > maxBytes)
      throw new Error('Выберите фото размером до 20 МБ.');
    if (file.type && !file.type.startsWith('image/'))
      throw new Error('Выберите изображение чека.');
    const encoded = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error('Не удалось прочитать файл чека.'));
      reader.readAsDataURL(file);
    });
    const image = await new Promise((resolve, reject) => {
      const picture = new Image();
      picture.onload = () => resolve(picture);
      picture.onerror = () => reject(new Error('Не удалось открыть фото. Попробуйте JPEG, PNG или снимок экрана.'));
      picture.src = encoded;
    });
    const scale = Math.min(1, 2600 / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const ctx = canvas.getContext('2d', {alpha:false});
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    return await new Promise((resolve, reject) => canvas.toBlob(
      blob => blob ? resolve(blob) : reject(new Error('Не удалось подготовить фото.')),
      'image/png'
    ));
  }

  async function recognize(file, signal, progress) {
    const image = await prepareImage(file);
    checkAbort(signal);
    const tesseract = await loadEngine();
    checkAbort(signal);
    let worker;
    let rejectAbort;
    const aborted = new Promise((_, reject) => { rejectAbort = reject; });
    const abort = () => rejectAbort(new DOMException('Распознавание отменено', 'AbortError'));
    signal.addEventListener('abort', abort, {once:true});
    const options = {
      workerPath: new URL('worker.min.js', assets).href,
      corePath: assets.href.replace(/\/$/, ''),
      langPath: assets.href.replace(/\/$/, ''),
      workerBlobURL: false,
      logger: message => { if (!signal.aborted && message.status === 'recognizing text') progress(message.progress); },
      errorHandler: rejectAbort
    };
    const loaded = tesseract.createWorker(['rus', 'eng'], 1, options);
    try {
      worker = await Promise.race([loaded, aborted]);
      checkAbort(signal);
      const result = await Promise.race([worker.recognize(image), aborted]);
      return result.data.text;
    } finally {
      signal.removeEventListener('abort', abort);
      if (worker) await worker.terminate();
      else loaded.then(instance => instance.terminate(), () => {});
    }
  }

  function suggest(text) {
    const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const amountPattern = /(?:^|[^\d.,])(\d{1,3}(?:[ \u00a0\u202f]\d{3})+|\d+)[,.](\d{2})(?:\s*(?:₽|руб\.?|RUB))?\s*$/iu;
    const totalPattern = /^(?:[=*: ]*)(?:к\s+оплате|итого|итог|всего\s+к\s+оплате|grand\s+total|total)(?=[\s:=₽\d]|$)/iu;
    let total = null;
    for (let i = 0; i < lines.length; i++) {
      const label = lines[i].match(totalPattern);
      if (!label || /налог|скидк|бонус|наличн|безналичн|сдач|subtotal|tax/i.test(lines[i])) continue;
      const tail = lines[i].slice(label[0].length).trim();
      const match = tail.match(amountPattern) || (/^[\s:=₽]*$/.test(tail) && lines[i + 1]?.match(amountPattern));
      if (!match) continue;
      const amount = Number(match[1].replace(/\s/g, '')) * 100 + Number(match[2]);
      if (Number.isSafeInteger(amount) && amount > 0) total = amount;
    }
    const match = text.match(/\b(\d{2})[./-](\d{2})[./-](20\d{2})\b/);
    const date = match ? [match[3], match[2], match[1]].join('-') : '';
    const merchant = lines.slice(0, 8).find(line =>
      /[a-zа-яё]{3}/i.test(line) &&
      !/кассов|чек|приход|покупк|инн|(^|\s)ккт|сайт|операци|https?:|@|[.,]\d{2}\b/i.test(line)
    ) || '';
    if (lines.some(line => /^(?:кассовый чек\s*[:–-]?\s*)?(?:возврат|refund)(?=\s|[:–-]|$)/iu.test(line))) total = null;
    return {merchant:merchant.slice(0, 100), total, date};
  }

  window.financeReceipt = {recognize, suggest};
})();
