const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');

const file = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
  'pochta-helper', 'letters.json');
const yesNo = { off: 'нет', on: 'да' };
const questions = {
  payment: ['Способ оплаты', { office: 'в отделении', sbp: 'СБП', 'new-card': 'картой онлайн' }],
  hasNoReturnMark: ['Если письмо не вручено', { off: 'вернуть отправителю (возможна плата)', on: 'возврату не подлежит' }],
  notice: ['Уведомление о вручении', { none: 'нет', electronic: 'электронное', simple: 'бумажное простое', ordered: 'бумажное заказное' }],
  hasStorageTimeExtensionProhibition: ['Запретить продление хранения', yesNo],
  senderSms: ['СМС отправителю', yesNo],
  recipientSms: ['СМС получателю', yesNo],
  hasBlankPrinting: ['Платная печать бланка в отделении', { off: 'нет, сохраню PDF сам', on: 'да' }],
  insurance: ['Объявлять ценность', yesNo],
  hasInventory: ['Опись вложения', yesNo],
  cod: ['Наложенный платёж', yesNo],
  recipient: ['Получатель', { company: 'организация', person: 'физлицо', manual: 'заполнить на сайте' }],
  duplicate: ['Дублировать полный адрес после названия организации', yesNo]
};

function applicable(key, values) {
  if (['hasInventory', 'cod'].includes(key)) return values.insurance !== 'off';
  if (key === 'duplicate') return ['company', 'ask'].includes(values.recipient);
  return true;
}

async function choose(terminal, key, initial, setup) {
  const [title, options] = questions[key];
  const entries = Object.entries(options);
  if (setup) entries.push(['ask', 'спрашивать каждый раз']);
  const previous = entries.find(([id]) => id === initial);
  console.log('\n' + title);
  entries.forEach(([, label], i) => console.log((i + 1) + '. ' + label));
  for (;;) {
    const answer = (await terminal.question(previous ? 'Enter — ' + previous[1] + ', или номер: ' : 'Номер варианта: ')).trim();
    if (!answer && previous) return initial;
    if (/^[1-9]$/.test(answer) && entries[Number(answer) - 1]) return entries[Number(answer) - 1][0];
  }
}

async function preferences(terminal, edit = false, target = file) {
  let saved = {};
  try {
    saved = JSON.parse(await fs.readFile(target, 'utf8')) || {};
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    if (error instanceof SyntaxError) console.log('Не удалось прочитать настройки. Заполни их заново.');
  }
  const values = {};
  let changed = false;
  for (const [key, [, options]] of Object.entries(questions)) {
    if (!applicable(key, values)) continue;
    const valid = typeof saved[key] === 'string' && (saved[key] === 'ask' || Object.hasOwn(options, saved[key]));
    if (edit || !valid) {
      if (!changed) console.log('Настройка писем. Услуги могут изменить тариф. Выбери постоянный вариант или вопрос перед каждым письмом.');
      values[key] = await choose(terminal, key, valid ? saved[key] : undefined, true);
      changed = true;
    } else values[key] = saved[key];
  }
  if (changed) {
    await fs.mkdir(path.dirname(target), { recursive: true });
    const temp = target + '.' + randomUUID() + '.tmp';
    try {
      await fs.writeFile(temp, JSON.stringify(values, null, 2), { flag: 'wx' });
      await fs.rename(temp, target);
    } finally {
      await fs.rm(temp, { force: true });
    }
    console.log('Настройки сохранены. Изменить их можно через «Настроить письма.cmd».');
  }
  if (edit) return;
  for (const key of Object.keys(values)) {
    if (!applicable(key, values)) delete values[key];
    else if (values[key] === 'ask') values[key] = await choose(terminal, key, undefined, false);
  }
  for (const [key, value] of Object.entries(values)) {
    const [label, options] = questions[key];
    console.log(label + ' — ' + options[value]);
  }
  return values;
}

async function applyPreferences(page, values) {
  const checks = new Map();
  async function set(selector, desired, label) {
    const input = page.locator(selector);
    if (!await input.count()) {
      if (desired) throw new Error('В текущей форме отсутствует услуга «' + label + '».');
      return;
    }
    checks.set(selector, { desired, label });
    if (await input.isChecked() === desired) return;
    if (await input.isDisabled()) throw new Error('Недоступно в этой форме: ' + label);
    await input.evaluate(element => element.click());
    await page.waitForFunction(({ selector, desired }) =>
      document.querySelector(selector)?.checked === desired, { selector, desired }, { timeout: 3000 })
      .catch(() => { throw new Error('Проверь параметр «' + label + '» на сайте.'); });
  }
  const toggle = key => set('#' + key, values[key] === 'on', questions[key][0]);
  await toggle('insurance');
  if (values.insurance === 'on') {
    await toggle('hasInventory');
    await toggle('cod');
    console.log('Укажи на сайте сумму ценности и заполни данные выбранных услуг.');
  }
  const paper = ['simple', 'ordered'].includes(values.notice);
  const electronic = values.notice === 'electronic';
  if (!paper) await set('#hasDeliveryNotification', false, 'Бумажное уведомление');
  await set('#hasUzeuv', electronic, 'Электронное уведомление');
  if (paper) {
    await set('#hasDeliveryNotification', true, 'Бумажное уведомление');
    await set('input[name="deliveryNotificationType"][value="' + values.notice + '"]', true, 'Тип уведомления');
  }
  for (const key of ['hasNoReturnMark', 'hasStorageTimeExtensionProhibition', 'senderSms', 'recipientSms', 'hasBlankPrinting']) {
    await toggle(key);
  }
  const payment = page.locator('#payment-' + values.payment + '-title');
  if (!await payment.isVisible()) throw new Error('Выбранный способ оплаты недоступен. Проверь способ оплаты на сайте.');
  await payment.click({ timeout: 4000 });
  for (const [selector, { desired, label }] of checks) {
    const input = page.locator(selector);
    if (!await input.count() && !desired) continue;
    if (!await input.count() || await input.isChecked() !== desired) throw new Error('Почта изменила параметр «' + label + '». Проверь форму.');
  }
}

module.exports = { preferences, applyPreferences };
