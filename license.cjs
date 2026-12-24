const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const readline = require('node:readline');
const { createHash } = require('node:crypto');

async function acceptLicense({ installing = false } = {}) {
  const text = (await fs.readFile(path.join(__dirname, 'LICENSE'), 'utf8'))
    .replace(/\r\n/g, '\n').trim();
  if (!text.startsWith('Условия использования pochta-helper') ||
      !text.includes('10%') || !text.endsWith('Подача обращения не считается получением разрешения.')) {
    throw new Error('Файл LICENSE повреждён. Распакуйте полный архив программы.');
  }
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const folder = path.join(local, 'pochta-helper');
  const version = createHash('sha256').update(text).digest('hex');
  const receipt = path.join(folder, 'license-' + version + '.accepted');
  if (!installing) {
    try {
      if (await fs.readFile(receipt, 'utf8') === version) return;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  console.log('\n' + text + '\n');
  console.log('Чтобы принять условия лицензии, введите ДА и нажмите Enter.');
  console.log('Для отказа нажмите Enter без текста. Любой другой ответ отменяет продолжение.');
  const input = readline.createInterface({ input: process.stdin, output: process.stdout });
  let accepted = false;
  try {
    for await (const answer of input) {
      accepted = answer.trim().toUpperCase() === 'ДА';
      break;
    }
  } finally {
    input.close();
  }
  if (!accepted) throw new Error('Условия лицензии не приняты. Работа остановлена.');
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(receipt, version);
  console.log('Условия лицензии приняты.');
}

module.exports = { acceptLicense };
if (require.main === module) {
  acceptLicense({ installing: true }).catch(error => {
    console.error(error.code === 'ENOENT' ? 'Не найден файл LICENSE. Распакуйте полный архив программы.' : error.message);
    process.exitCode = 1;
  });
}
