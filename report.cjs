const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const readline = require('node:readline/promises');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

function browserTools() {
  try {
    require.resolve('playwright-core');
  } catch {
    throw new Error('В папке проекта открой терминал и выполни npm.cmd ci, затем повтори запуск.');
  }
  return require('playwright-core');
}

async function openPochtaChrome() {
  const localData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const profile = path.join(localData, 'pochta-helper', 'Chrome');
  try {
    return await browserTools().chromium.launchPersistentContext(profile, {
      channel: 'chrome',
      headless: false,
      acceptDownloads: true
    });
  } catch (error) {
    if (/ProcessSingleton|Opening in existing browser session|profile.*in use/i.test(error.message)) {
      throw new Error('Профиль Почты уже открыт. Закончи работу в другом окне помощника и запусти команду снова.');
    }
    throw error;
  }
}

function trackingNumber(value) {
  const number = value.trim().replace(/\s+/g, '').toUpperCase();
  if (!/^(?:\d{14}|[A-Z]{2}\d{9}[A-Z]{2})$/.test(number)) {
    throw new Error('Введи 14 цифр или международный номер вида RA123456789RU.');
  }
  return number;
}

async function savePdf(download, number, directory) {
  const file = await download.path();
  if (!file) throw new Error('Браузер прервал загрузку.');
  return savePdfBytes(await fs.readFile(file), number, directory);
}

async function savePdfBytes(bytes, number, directory) {
  if (bytes.subarray(0, 5).toString() !== '%PDF-' ||
      !bytes.subarray(-2048).includes(Buffer.from('%%EOF'))) {
    throw new Error('Сайт вернул неполный файл или другой формат.');
  }
  await fs.mkdir(directory, { recursive: true });
  const target = path.join(directory, number + '_' + new Date().toISOString().replace(/[:.]/g, '-') + '.pdf');
  await fs.writeFile(target, bytes, { flag: 'wx' });
  return target;
}

async function interceptReportPrint(context) {
  let acceptPrint;
  await context.exposeBinding('__pochtaReportPrint', ({ page }, report) => acceptPrint?.(page, report));
  await context.addInitScript(() => {
    window.print = () => {
      const report = document.documentElement.cloneNode(true);
      report.querySelectorAll('script, iframe, base').forEach(element => element.remove());
      const base = document.createElement('base');
      base.href = document.baseURI;
      report.querySelector('head').prepend(base);
      void window.__pochtaReportPrint({
        title: document.title,
        text: document.body.innerText,
        html: '<!doctype html>' + report.outerHTML
      }).catch(() => {});
    };
  });
  return async (page, number, click) => {
    const stop = new AbortController();
    const printed = new Promise(resolve => {
      acceptPrint = (source, report) => {
        if (source !== page && source.context() !== page.context()) return;
        if (!new RegExp('\\b' + number + '\\b', 'i').test(report.text)) return;
        resolve({ report });
      };
    });
    const downloaded = page.waitForEvent('download', { timeout: 30000 }).then(download => ({ download }));
    try {
      const [result] = await Promise.all([Promise.race([
        downloaded,
        printed,
        delay(30000, undefined, { signal: stop.signal }).then(() => {
          throw new Error('Сайт не передал отчёт для сохранения.');
        })
      ]), click()]);
      if (result.download) return { download: result.download };
      const preview = await context.newPage();
      try {
        const url = new URL('/__pochta_report_' + randomUUID(), page.url()).href;
        await preview.route(url, route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: result.report.html }));
        await preview.goto(url);
        return { bytes: await preview.pdf({ format: 'A4', printBackground: true }) };
      } finally {
        await preview.close();
      }
    } finally {
      acceptPrint = undefined;
      stop.abort();
    }
  };
}

async function downloadReport(page, number, directory, captureReport) {
  const report = page.locator('#tracking-card-footer__print-button:visible');
  await report.waitFor({ timeout: 90000 });
  // В личном кабинете могут быть открыты карточки других писем.
  const matches = await report.evaluate(button => {
    for (let card = button.parentElement; card && card !== document.body; card = card.parentElement) {
      if (card.querySelectorAll('[id="tracking-card-footer__print-button"]').length > 1) return [];
      const numbers = card.innerText.match(/\b(?:\d{14}|[A-Z]{2}\d{9}[A-Z]{2})\b/gi);
      if (numbers) return [...new Set(numbers.map(item => item.toUpperCase()))];
    }
    return [];
  });
  if (matches.length !== 1 || matches[0] !== number) {
    throw new Error('Не удалось однозначно связать отчёт с указанным письмом. Проверь открытую карточку.');
  }
  if (captureReport) {
    const result = await captureReport(page, number, () => report.click());
    if (result.bytes) return savePdfBytes(result.bytes, number, directory);
    return savePdf(result.download, number, directory);
  }
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 30000 }),
    report.click()
  ]);
  return savePdf(download, number, directory);
}

async function manualReport(page, number, directory, terminal) {
  const pending = new Set();
  let saved;
  const onDownload = download => {
    const url = new URL(page.url());
    if (url.origin !== 'https://www.pochta.ru' || url.pathname !== '/tracking' ||
        download.suggestedFilename().toUpperCase() !== 'REPORT_' + number + '.PDF') {
      console.error('У файла другое имя или источник. Проверь трек-номер на странице.');
      return;
    }
    const task = savePdf(download, number, directory)
      .then(target => { saved = target; console.log('Сохранено: ' + target); })
      .catch(error => console.error(error.message))
      .finally(() => pending.delete(task));
    pending.add(task);
  };
  page.on('download', onDownload);
  try {
    await terminal.question('Нажми «Отчёт» на сайте. Дождись сообщения «Сохранено» или сохрани через диалог печати. Enter закрывает окно. ');
  } finally {
    page.off('download', onDownload);
    await Promise.all(pending);
  }
  return saved;
}

async function main() {
  await require('./license.cjs').acceptLicense();
  const terminal = readline.createInterface({ input: process.stdin, output: process.stdout });
  let browser;
  try {
    const number = trackingNumber(process.argv[2] || await terminal.question('Трек-номер письма: '));
    browser = await openPochtaChrome();
    const captureReport = await interceptReportPrint(browser);
    const page = browser.pages().find(tab => tab.url() === 'about:blank') || await browser.newPage();
    const url = 'https://www.pochta.ru/tracking?barcode=' + number;
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    const button = page.locator('#tracking-card-footer__print-button:visible');
    try {
      await button.waitFor({ timeout: 8000 });
    } catch (error) {
      if (error.name !== 'TimeoutError') throw error;
      console.log('Пока кнопки «Отчёт» нет. Проверь номер и при необходимости войди на сайте в открытом окне Chrome.');
      await terminal.question('После входа нажми Enter, чтобы ещё раз открыть карточку письма. ');
      await page.goto(url, { waitUntil: 'domcontentloaded' });
    }
    let target;
    const directory = path.join(__dirname, 'Отчёты');
    try {
      target = await downloadReport(page, number, directory, captureReport);
    } catch (error) {
      console.error(error.name === 'TimeoutError'
        ? 'Не удалось получить PDF автоматически.'
        : error.message);
      if (!await manualReport(page, number, directory, terminal)) process.exitCode = 1;
      return;
    }
    console.log('Сохранено: ' + target);
  } finally {
    try {
      if (browser) await browser.close();
    } finally {
      terminal.close();
    }
  }
}

module.exports = { browserTools, openPochtaChrome, trackingNumber, interceptReportPrint, downloadReport, manualReport, savePdf };
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
