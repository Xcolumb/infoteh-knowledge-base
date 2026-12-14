// Управление webhook-подпиской MAX.
// Использование:
//   MAX_WEBHOOK_URL=https://domain.ru/webhooks/max/webhook npm run max:webhook set
//   npm run max:webhook info
//   npm run max:webhook delete
import config from '../config.js';
import { getSubscriptions, subscribeWebhook, unsubscribeWebhook } from '../lib/max.js';

const command = process.argv[2] || 'info';
const url = process.env.MAX_WEBHOOK_URL || '';

if (!config.max.token) {
  console.error('Не задан MAX_BOT_TOKEN (см. MAX_BOT_SETUP.md).');
  process.exit(1);
}

try {
  if (command === 'set') {
    if (!url) {
      console.error('Не задан MAX_WEBHOOK_URL. Пример: https://domain.ru/webhooks/max/webhook');
      process.exit(1);
    }
    if (!config.max.webhookSecret) {
      console.error('Не задан MAX_WEBHOOK_SECRET: без секрета webhook не защищён.');
      process.exit(1);
    }
    const result = await subscribeWebhook({
      url,
      secret: config.max.webhookSecret,
      updateTypes: ['bot_started', 'bot_stopped', 'message_created']
    });
    console.log('Webhook MAX настроен:', url, result?.success === false ? result : 'ok');
  } else if (command === 'delete') {
    if (!url) {
      console.error('Не задан MAX_WEBHOOK_URL.');
      process.exit(1);
    }
    const result = await unsubscribeWebhook(url);
    console.log('Webhook MAX удалён:', result?.success === false ? result : 'ok');
  } else if (command === 'info') {
    const result = await getSubscriptions();
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.error('Команды: set | delete | info');
    process.exit(1);
  }
} catch (error) {
  console.error('Ошибка MAX API:', error.message, error.code || '', error.status || '');
  process.exit(1);
}
