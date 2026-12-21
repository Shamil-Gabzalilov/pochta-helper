const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { trackingNumber, interceptReportPrint, downloadReport, manualReport, savePdf } = require('../report.cjs');
const { keepDownload } = require('../letter.cjs');

test('Проверяет российские и международные трек-номера', () => {
  assert.equal(trackingNumber(' 000000 00000000 '), '00000000000000');
  assert.equal(trackingNumber(' ra000000000ru '), 'RA000000000RU');
  assert.throws(() => trackingNumber('../invalid'));
});

test('Сохраняет PDF нужной карточки и бланк в отдельные папки', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pochta-helper-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage({ acceptDownloads: true });
  const number = 'RA000000000RU';
  await page.setContent('<section><p>' + number + '</p><button id="tracking-card-footer__print-button">Отчёт</button></section>');
  const pdf = await page.pdf();
  await page.evaluate(base64 => {
    document.querySelector('button').onclick = () => {
      const link = document.createElement('a');
      link.href = 'data:application/pdf;base64,' + base64;
      link.download = 'report.pdf';
      link.click();
    };
  }, pdf.toString('base64'));
  const reports = path.join(dir, 'Отчёты');
  await assert.rejects(downloadReport(page, 'RA000000001RU', reports), /карточку/);
  const report = await downloadReport(page, number, reports);
  assert.deepEqual(await fs.readFile(report), pdf);
  const form = await keepDownload({ path: async () => report, suggestedFilename: () => 'form.pdf' }, path.join(dir, 'Бланки'));
  assert.deepEqual(await fs.readFile(form), pdf);
});

test('Отклоняет HTML вместо PDF', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pochta-helper-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'response');
  await fs.writeFile(file, '<html>Ошибка</html>');
  await assert.rejects(savePdf({ path: async () => file }, '00000000000000', dir), /формат/);
  assert.deepEqual(await fs.readdir(dir), ['response']);
});

test('Сохраняет отчёт из печати Chrome автоматически', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pochta-print-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const browser = await chromium.launch({ channel: 'chrome', headless: false });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const captureReport = await interceptReportPrint(context);
  const page = await context.newPage();
  const number = '00000000000000';
  await page.route('https://report.test/', route => route.fulfill({
    contentType: 'text/html',
    body: '<title>' + number + '</title><section><p>' + number +
      '</p><button id="tracking-card-footer__print-button" onclick="window.print()">Отчёт</button></section>'
  }));
  await page.goto('https://report.test/');
  const output = await downloadReport(page, number, dir, captureReport);
  assert.equal((await fs.readFile(output)).subarray(0, 5).toString(), '%PDF-');
});

test('Ручная загрузка сохраняется после закрытия Chrome только для нужного номера', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pochta-manual-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage({ acceptDownloads: true });
  const number = 'RA000000000RU';
  const pdf = await page.pdf();
  await page.route('https://www.pochta.ru/**', route => route.fulfill({
    contentType: 'text/html',
    body: ['RA000000001RU', number].map(id =>
      '<a download="report_' + id + '.pdf" href="data:application/pdf;base64,' +
      pdf.toString('base64') + '">' + id + '</a>').join(' ')
  }));
  await page.goto('https://www.pochta.ru/tracking?barcode=' + number);
  const terminal = { question: async () => {
    for (const link of await page.getByRole('link').all()) {
      await Promise.all([page.waitForEvent('download'), link.click()]);
    }
  } };
  const saved = await manualReport(page, number, dir, terminal);
  await browser.close();
  assert.deepEqual(await fs.readFile(saved), pdf);
  assert.deepEqual(await fs.readdir(dir), [path.basename(saved)]);
});
