const fs = require('node:fs/promises');
const path = require('node:path');
const readline = require('node:readline/promises');
const { randomUUID } = require('node:crypto');
const { openPochtaChrome, browserTools } = require('./report.cjs');
const { preferences, applyPreferences } = require('./preferences.cjs');

function companyRecipient(company, address) {
  const cityAddress = address.trim().replace(/^\d{6}[,\s]+/, '');
  if (!company.trim() || !cityAddress) throw new Error('Нужны название и полный адрес организации.');
  return company.trim() + ', ' + cityAddress;
}

async function previewEnvelope({ sender, from, company, to, weight }) {
  const browser = await browserTools().chromium.launch({ channel: 'chrome' });
  try {
    const page = await browser.newPage();
    await page.setContent(`<!doctype html><html lang="ru"><meta charset="utf-8">
      <style>
        @page { size: 220mm 110mm; margin: 0 }
        * { box-sizing: border-box }
        body { margin: 0; font: 11pt/1.3 Arial; color: #17243b }
        main { width: 220mm; height: 110mm; padding: 8mm 11mm; overflow: hidden }
        header { display: flex; justify-content: space-between; border-bottom: 1px solid #8798ae;
          padding-bottom: 3mm; font-size: 10pt; font-weight: bold; color: #214777 }
        section { margin-top: 5mm; overflow-wrap: anywhere }
        article { width: 135mm; margin: 7mm 0 0 auto; overflow-wrap: anywhere }
        p { margin: 0 0 3mm }
        b { color: #345579; padding-right: 2mm }
      </style><main><header><span id="kind"></span><span>ТЕСТОВЫЙ МАКЕТ · БЕЗ ОПЛАТЫ</span></header>
      <section><p><b>От кого</b><span id="sender"></span></p><p><b>Откуда</b><span id="from"></span></p></section>
      <article><p><b>Получатель</b><span id="recipient"></span></p><p><b>Куда</b><span id="to"></span></p></article></main></html>`);
    const fields = { sender, from, to, recipient: companyRecipient(company, to),
      kind: 'ЗАКАЗНОЕ ПИСЬМО · ' + weight + ' г' };
    const fits = await page.evaluate(values => {
      for (const [id, value] of Object.entries(values)) document.getElementById(id).textContent = value;
      const main = document.querySelector('main');
      return main.scrollHeight <= main.clientHeight && main.scrollWidth <= main.clientWidth;
    }, fields);
    if (!fits) throw new Error('Реквизиты не помещаются на конверте. Проверь длину адреса.');
    const bytes = await page.pdf({ preferCSSPageSize: true, printBackground: true });
    const folder = path.join(__dirname, 'Бланки');
    await fs.mkdir(folder, { recursive: true });
    const file = path.join(folder, 'Тестовый конверт юрлицу ' + randomUUID().slice(0, 8) + '.pdf');
    await fs.writeFile(file, bytes, { flag: 'wx' });
    return file;
  } finally {
    await browser.close();
  }
}

const formUrl = 'https://www.pochta.ru/shipment?type=LETTER';

async function selectAddress(page, terminal, field, key, title) {
  const input = page.getByTestId(field);
  const options = page.getByTestId('letters.options-' + key + '-dropdown')
    .locator('[class*="__DropdownItemWrapper"]:visible');
  for (;;) {
    const address = (await terminal.question(title + ' (город, улица, дом): ')).trim();
    if (!address) continue;
    await input.fill('');
    await options.first().waitFor({ state: 'hidden' });
    // Почта может сначала показать адрес из профиля, а затем результаты поиска.
    await input.fill(address);
    const street = address.split(',').map(part => part.trim()).find(part =>
      /[а-яё]{4}/i.test(part) && !/^(?:г\.?\s+|город\s+)/i.test(part));
    try {
      await options.first().waitFor({ timeout: 8000 });
      if (street) {
        await options.filter({ hasText: street }).first().waitFor({ timeout: 2500 }).catch(error => {
          if (error.name !== 'TimeoutError') throw error;
        });
      }
    } catch (error) {
      if (error.name !== 'TimeoutError') throw error;
      console.log('Подсказки не появились. Уточни адрес или введи его вручную на сайте.');
      if (await terminal.question('Для ручного ввода нажми 0 и Enter, для повтора просто Enter: ') === '0') return false;
      continue;
    }
    const labels = await options.allInnerTexts();
    labels.forEach((value, index) => console.log((index + 1) + '. ' + value.replace(/\s+/g, ' ')));
    const answer = await terminal.question('Номер нужного адреса (0 для нового поиска): ');
    const index = Number(answer) - 1;
    if (!Number.isInteger(index) || index < 0 || index >= labels.length) continue;
    // Учитываем, что список подсказок может обновиться после выбора.
    const chosen = options.filter({ hasText: new RegExp('^' + labels[index].trim()
      .split(/\s+/).map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s*') + '$') });
    if (await chosen.count() !== 1) {
      console.log('Список обновился. Выбери адрес ещё раз.');
      continue;
    }
    await chosen.click();
    return true;
  }
}

async function prepareLetter(page, terminal) {
  await page.goto(formUrl, { waitUntil: 'domcontentloaded' });
  await page.getByTestId('senderAddress').waitFor();
  if (await page.getByText('Войти', { exact: true }).first().isVisible()) {
    await terminal.question('Войдите на сайте Почты в открытом Chrome. Если вход уже выполнен, нажмите Enter. ');
    await page.goto(formUrl, { waitUntil: 'domcontentloaded' });
  }
  const from = await selectAddress(page, terminal, 'senderAddress', 'addressFrom', 'Адрес отправителя');
  if (!from) return false;
  const to = await selectAddress(page, terminal, 'recipientAddress', 'addressTo', 'Адрес получателя');
  if (!to) return false;
  const ordered = page.locator('#isOrdered');
  if (!await ordered.isChecked()) await page.locator('label[for="isOrdered"]').click();
  if (!await ordered.isChecked()) throw new Error('Проверь отметку «Заказное» в открытой форме.');
  let weight;
  do {
    weight = (await terminal.question('Вес конверта с вложением в граммах (целое число): ')).trim();
  } while (!/^[1-9]\d{0,3}$/.test(weight));
  await page.getByTestId('input-weight').fill(weight);
  await page.getByTestId('input-weight').press('Tab');
  return true;
}

async function configureEnvelope(page, terminal, settings) {
  settings ??= await preferences(terminal);
  await page.getByRole('button', { name: 'Продолжить', exact: true }).click();
  const recipient = page.locator('#recipientName');
  await recipient.waitFor();
  await applyPreferences(page, settings);
  if (settings.recipient === 'manual') return;
  const prompt = settings.recipient === 'person' ? 'ФИО получателя' : 'Название юрлица';
  const name = (await terminal.question(prompt + ' (Enter — заполнить на сайте): ')).trim();
  if (name) {
    let value = name;
    if (settings.duplicate === 'on') {
      const address = await terminal.question('Полный адрес начиная с города, включая помещение и офис: ');
      value = companyRecipient(name, address);
    }
    const limit = await recipient.evaluate(input => input.maxLength);
    while (limit > 0 && value.length > limit) {
      console.log('Получатель: ' + value.length + ' символов при лимите ' + limit + '. ' + value);
      value = (await terminal.question('Введи сокращённую строку целиком или Enter для ручной проверки: ')).trim();
      if (!value) return;
    }
    await recipient.fill(value);
    await recipient.blur();
    if (await recipient.inputValue() !== value) throw new Error('Проверь строку получателя на сайте.');
    return value;
  }
}

async function downloadBlank(page, directory) {
  const blank = page.getByRole('button', { name: 'Бланк', exact: true });
  await blank.waitFor({ timeout: 45000 });
  const text = await page.locator('body').innerText();
  const numbers = [...text.matchAll(/\b(\d{14})\s+Письмо оформлено/g)];
  if (numbers.length !== 1) throw new Error('Не удалось определить трек-номер оформленного письма.');
  const number = numbers[0][1];
  console.log('Присвоен трек-номер ' + number);
  await blank.click();
  await page.getByText('DL (110x220 мм)', { exact: true }).click();
  // Эта кнопка Почты выдаёт PDF-файл. Системная печать отключена в контексте.
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 30000 }),
    page.getByText('Распечатать бланк', { exact: true }).click()
  ]);
  const bytes = await fs.readFile(await download.path());
  if (bytes.subarray(0, 5).toString() !== '%PDF-' || !bytes.subarray(-2048).includes(Buffer.from('%%EOF'))) {
    throw new Error('Сайт не выдал целый PDF.');
  }
  await fs.mkdir(directory, { recursive: true });
  const target = path.join(directory, number + '.pdf');
  await fs.writeFile(target, bytes, { flag: 'wx' });
  return target;
}

async function finishEnvelope(page, terminal, settings, recipient) {
  if (!recipient || settings.payment !== 'office' || settings.hasBlankPrinting !== 'off') return;
  const sender = page.locator('#senderName');
  const name = (await terminal.question('ФИО отправителя (Enter — оставить данные на сайте): ')).trim();
  if (name) {
    await sender.fill(name);
    await sender.blur();
    if (await sender.inputValue() !== name) throw new Error('Проверь ФИО отправителя.');
    if (settings.senderSms === 'off') {
      const phone = page.locator('#senderPhone');
      await phone.press('Control+a');
      await phone.press('Backspace');
      await phone.blur();
      if ((await phone.inputValue()).replace(/\D/g, '').length > 1) throw new Error('Проверь телефон отправителя.');
    }
  }
  if (settings.insurance === 'on' || settings.recipientSms === 'on' || settings.senderSms === 'on') {
    await terminal.question('Заполни суммы и телефоны на сайте, затем нажми Enter здесь. Оформление выполнит помощник. ');
  }
  await applyPreferences(page, settings);
  const from = await sender.inputValue();
  if (!from.trim() || await page.locator('#recipientName').inputValue() !== recipient) {
    throw new Error('Проверь отправителя и получателя.');
  }
  console.log('От кого: ' + from + ', ' + await page.locator('#senderAddress').inputValue());
  console.log('Кому: ' + recipient + ', ' + await page.locator('#recipientAddress').inputValue());
  const answer = await terminal.question('Enter — оформить с оплатой в отделении и сохранить PDF DL. 0 — оставить форму для ручной проверки: ');
  if (answer.trim()) return;
  if (!await page.locator('#isOffer').isChecked() || await page.locator('#hasBlankPrinting').isChecked()) {
    throw new Error('Проверь условия оформления и печать бланка на сайте.');
  }
  await page.locator('#payment-office-title').click();
  // Повторное нажатие может создать ещё одну запись.
  await page.getByRole('button', { name: 'Продолжить', exact: true }).click();
  try {
    return await downloadBlank(page, path.join(__dirname, 'Бланки'));
  } catch (error) {
    throw new Error('Проверь карточку в личном кабинете перед повторным оформлением. ' + error.message);
  }
}

async function keepDownload(download, directory) {
  const temp = await download.path();
  if (!temp) throw new Error('Скачивание прервано.');
  const name = path.basename(download.suggestedFilename()).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
  const target = path.join(directory, randomUUID().slice(0, 8) + '_' + name);
  await fs.mkdir(directory, { recursive: true });
  await fs.copyFile(temp, target, fs.constants.COPYFILE_EXCL);
  return target;
}

async function main() {
  await require('./license.cjs').acceptLicense();
  const terminal = readline.createInterface({ input: process.stdin, output: process.stdout });
  const downloads = new Set();
  let browser;
  try {
    if (process.argv.includes('--preview-company')) {
      const data = {
        sender: await terminal.question('ФИО отправителя: '),
        from: await terminal.question('Обратный адрес с индексом: '),
        company: await terminal.question('Название организации: '),
        to: await terminal.question('Индекс, город и полный адрес организации: '),
        weight: await terminal.question('Вес в граммах: ')
      };
      console.log('Сохранено: ' + await previewEnvelope(data));
      return;
    }
    if (process.argv.includes('--setup')) {
      await preferences(terminal, true);
      return;
    }
    const settings = await preferences(terminal);
    console.log('Заказное бумажное письмо по России. Введённые адреса используются для поиска на сайте Почты России.');
    browser = await openPochtaChrome();
    await browser.addInitScript(() => { window.print = () => {}; });
    let manual = false;
    const watchDownloads = tab => tab.on('download', download => {
      if (!manual) return;
      const task = keepDownload(download, path.join(__dirname, 'Бланки'))
        .then(target => console.log('Сохранено: ' + target))
        .catch(error => console.error('Ошибка сохранения: ' + error.message))
        .finally(() => downloads.delete(task));
      downloads.add(task);
    });
    for (const tab of browser.pages()) watchDownloads(tab);
    browser.on('page', watchDownloads);
    const page = browser.pages().find(tab => tab.url() === 'about:blank') || await browser.newPage();
    try {
      if (await prepareLetter(page, terminal)) {
        const recipient = await configureEnvelope(page, terminal, settings);
        const saved = await finishEnvelope(page, terminal, settings, recipient);
        if (saved) {
          console.log('Сохранено: ' + saved);
          return;
        }
      }
    } catch (error) {
      console.error('Автозаполнение остановилось. Можно продолжить в открытой форме. ' + error.message);
    }
    manual = true;
    console.log('Проверь реквизиты, тариф и способ оплаты. Для сохранения файла выбери скачивание бланка.');
    await terminal.question('Когда закончишь работу на сайте, нажми Enter, чтобы закрыть окно. ');
  } finally {
    await Promise.all(downloads);
    if (browser) await browser.close();
    terminal.close();
  }
}

module.exports = { prepareLetter, configureEnvelope, finishEnvelope, downloadBlank, keepDownload, companyRecipient, previewEnvelope };
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
