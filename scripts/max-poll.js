// Локальный приём событий MAX через Long Polling (только для разработки).
// Production: webhook по HTTPS (см. MAX_BOT_SETUP.md и npm run max:webhook set).
import config from '../config.js';
import { getUpdates } from '../lib/max.js';
import { handleUpdate } from '../lib/max-notifications.js';
import { openDatabase } from '../lib/db.js';
import { logger } from '../lib/logger.js';

if (!config.max.enabled || !config.max.token) {
  console.error('MAX отключён или не задан MAX_BOT_TOKEN.');
  process.exit(1);
}

const db = openDatabase();
let marker = null;
let stopped = false;

process.on('SIGINT', () => { stopped = true; });
process.on('SIGTERM', () => { stopped = true; });

console.log('Long Polling MAX запущен. Для выхода — Ctrl+C.');

while (!stopped) {
  try {
    const result = await getUpdates({ marker, timeout: 30 });
    const updates = result?.updates || [];
    for (const update of updates) {
      const handled = await handleUpdate(db, update);
      if (handled.handled) console.log('Событие MAX:', update.update_type, handled.action || '');
    }
    if (result?.marker) marker = result.marker;
  } catch (error) {
    logger.warn('Ошибка Long Polling MAX', { error: error.message });
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
}

db.close();
console.log('Long Polling MAX остановлен.');
