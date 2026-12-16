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

  async function recognize(file, signal, progress, defaultYear) {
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
      const read = () => Promise.race([worker.recognize(image, {}, {text:true,tsv:true}), aborted]);
      const first=(await read()).data;
      const primary=bankOperations(first,defaultYear);
      if (!primary.isBank && suggest(first.text).total) return {...first, bank:primary};
      await worker.setParameters({tessedit_pageseg_mode:tesseract.PSM.SPARSE_TEXT});
      const second=(await read()).data;
      const alternate=bankOperations(second,defaultYear);
      if (alternate.isBank && (!primary.isBank || bankScore(alternate)>bankScore(primary)))
        return {...second, bank:alternate};
      if (!primary.isBank && suggest(second.text).total) return {...second, bank:alternate};
      return {...first, bank:primary};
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


  const russianMonths = 'января февраля марта апреля мая июня июля августа сентября октября ноября декабря'.split(' ');
  const dayHeader = new RegExp('^(?:(?:сегодня|вчера)\\s*,?\\s+)?(\\d{1,2})\\s+('+russianMonths.join('|')+')(?:\\s+(20\\d{2}))?(?=\\s|$)', 'iu');
  const signedAmount = /([+-])\s*((?:\d{1,3}(?:[ \u00a0\u202f]\d{3})+)|\d+)(?:[,.](\d{2}))?\s*(?:₽|руб\.?|RUB|[РP])?\s*$/iu;

  const salaryLabel = /^(?:зарплата|заработная\s+плата)(?=\s|[.:]|$)/iu;
  const unsignedBankAmount = /(?:^|\s)((?:\d{1,3}(?:[ \u00a0\u202f]\d{3})+)|\d+)(?:[,.](\d{2}))?\s*(?:₽|руб\.?|RUB|[РP])\s*$/iu;

  function cleanBankLine(raw) {
    return raw.trim().replace(/[−–—‒]/gu,'-').replace(/^[|•©®]+\s*/u,'')
      .replace(/(\d)\s*([,.])\s*(?=\d)/gu,'$1$2');
  }

  function visualRows(tsv, text) {
    const words = tsv.split(/\r?\n/).flatMap(line => {
      const cells = line.split('\t');
      if (cells[0] !== '5' || !cells[11]?.trim()) return [];
      const [left, top, , height] = cells.slice(6, 10).map(Number);
      return [{left, center:top+height/2, height, value:cells[11].trim()}];
    }).sort((left,right)=>left.center-right.center);
    if (!words.length) return text.split(/\r?\n/);
    const rows = [];
    for (const word of words) {
      const row=rows.at(-1);
      if (row && Math.abs(word.center-row.center) <= Math.max(4, Math.min(word.height,row.height)*0.55)) {
        row.words.push(word);
      } else rows.push({center:word.center,height:word.height,words:[word]});
    }
    return rows.map(row=>row.words.sort((left,right)=>left.left-right.left).map(word=>word.value).join(' '));
  }

  function bankScore(result) {
    const certain=result.purchases.length+result.incoming.length;
    return 2*certain+result.uncertain.length;
  }

  function bankOperations(result, defaultYear) {
    const rows=visualRows(result.tsv || '',result.text || '').map(cleanBankLine).filter(Boolean);
    const purchases=[],incoming=[],uncertain=[];
    let date='',foundHeader=false,pending='',foundBankLabel=false;
    const purchaseLabel=/^(супермаркеты|продукты|кафе и рестораны|транспорт|аптеки|покупки)$/iu;
    const incomeLabel=/^входящ(?:ий|ие)\s+перевод/iu;
    const otherLabel=/^(исходящие переводы|переводы|прочее)$/iu;
    for (const [index,line] of rows.entries()) {
      const header=line.match(dayHeader);
      if (header) {
        date=(header[3]||defaultYear)+'-'+String(russianMonths.indexOf(header[2].toLowerCase())+1).padStart(2,'0')+'-'+header[1].padStart(2,'0');
        foundHeader=true;
        pending='';
        continue;
      }
      const signed=line.match(signedAmount);
      const unsigned=signed?null:line.match(unsignedBankAmount);
      const match=signed||unsigned;
      if (!match) {
        if (salaryLabel.test(line)||incomeLabel.test(line)||purchaseLabel.test(line)||otherLabel.test(line)) {
          pending='';
          continue;
        }
        pending=/[a-zа-яё]{2}/iu.test(line)&&!/\d+[,.]\d+|\b(?:RUB|TOTAL)\b|итого|остаток|баланс/iu.test(line)?line:'';
        continue;
      }

      const subtitle=rows[index+1]||'';
      const salary=salaryLabel.test(line)||salaryLabel.test(subtitle);
      const labeledIncome=salary||incomeLabel.test(subtitle);
      const labeledPurchase=purchaseLabel.test(subtitle);
      if (/^(исходящие переводы|переводы)$/iu.test(subtitle)) {pending='';continue;}
      const [,sign,whole,fraction]=signed||[null,'',unsigned[1],unsigned[2]];
      let merchant=(line.slice(0,match.index).trim()||pending).slice(0,100);
      pending='';
      if (salary&&!/[a-zа-яё]{2}/iu.test(merchant)) merchant='Зарплата';
      const amount=Number(whole.replace(/\s/g,''))*100+Number(fraction||0);
      if (!/[a-zа-яё]{2}/iu.test(merchant)||!Number.isSafeInteger(amount)||amount<=0||/итого|баланс|остаток/iu.test(merchant)) continue;
      if (sign==='-'&&!labeledIncome&&/перевод|снятие|пополнение/iu.test(merchant)) continue;
      if(labeledIncome||labeledPurchase)foundBankLabel=true;
      const entry={merchant,date,amount,categoryId:/^(супермаркеты|продукты)$/iu.test(subtitle)?'smart-food':''};
      if ((sign==='-'&&labeledIncome)||(sign==='+'&&labeledPurchase)||(!sign&&!labeledIncome)) uncertain.push(entry);
      else if (sign==='+'||labeledIncome) incoming.push(entry);
      else purchases.push(entry);
    }
    const isBank=foundHeader||foundBankLabel;
    return {isBank,purchases,incoming,uncertain};
  }

  window.financeReceipt = {recognize, suggest, bankOperations};
})();
