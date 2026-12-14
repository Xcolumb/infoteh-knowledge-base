import test from 'node:test';
import assert from 'node:assert/strict';
import config from '../config.js';
import { setup, PASSWORDS } from './helpers.js';
import { sendMessage } from '../lib/max.js';
import { createNotification } from '../lib/notifications.js';
import { dispatchPending } from '../lib/max-notifications.js';

function fakeResponse(body = {}) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    text: async () => JSON.stringify(body)
  };
}

test('MAX: отправка сообщений, привязка сотрудника и push-уведомления', async (t) => {
  const ctx = await setup();
  t.after(() => ctx.close());
  const { db, client, base } = ctx;

  const savedMax = { ...config.max };
  config.max.enabled = true;
  config.max.token = 'test-token';
  config.max.botUsername = 'pto_bot';
  config.max.webhookSecret = 'test-secret';
  config.max.apiBase = 'https://platform-api2.max.ru';
  config.max.linkCodeTtlMinutes = 15;
  config.publicUrl = 'https://pto.example.ru';
  t.after(() => {
    for (const key of Object.keys(config.max)) delete config.max[key];
    Object.assign(config.max, savedMax);
  });

  await t.test('sendMessage формирует запрос к Bot API MAX', async () => {
    const calls = [];
    const fetchImpl = async (url, options) => {
      calls.push({ url, options });
      return fakeResponse({ message: { body: { mid: 'm1' } } });
    };

    await sendMessage({
      chatId: 555,
      text: 'Тестовое уведомление',
      buttonUrl: 'https://pto.example.ru',
      fetchImpl
    });

    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /^https:\/\/platform-api2\.max\.ru\/messages\?chat_id=555$/);
    assert.equal(calls[0].options.method, 'POST');
    assert.equal(calls[0].options.headers.Authorization, 'test-token');
    const body = JSON.parse(calls[0].options.body);
    assert.equal(body.text, 'Тестовое уведомление');
    assert.equal(body.notify, true);
    assert.equal(body.attachments[0].type, 'inline_keyboard');
    assert.equal(body.attachments[0].payload.buttons[0][0].url, 'https://pto.example.ru');
  });

  await t.test('webhook с неверным секретом отклоняется', async () => {
    const response = await fetch(`${base}/webhooks/max/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-max-bot-api-secret': 'wrong' },
      body: JSON.stringify({ update_type: 'bot_started', chat_id: 1, user: { user_id: 1 } })
    });
    assert.equal(response.status, 403);
  });

  await t.test('код привязки выдаётся авторизованному сотруднику', async () => {
    await client.login('ADM900', PASSWORDS.admin);
    const response = await client.request('POST', '/api/max/link-code');
    assert.equal(response.status, 200);
    assert.match(response.data.data.code, /^[A-Z2-9]{8}$/);
    assert.equal(response.data.data.botUsername, 'pto_bot');
    assert.ok(response.data.data.deepLink.includes('https://max.ru/pto_bot?start='));
  });

  let code = null;

  await t.test('бот привязывает сотрудника по deep link и отвечает', async () => {
    await client.login('ADM900', PASSWORDS.admin);
    const link = await client.request('POST', '/api/max/link-code');
    code = link.data.data.code;

    const calls = [];
    const fetchImpl = async (url, options) => {
      calls.push({ url, options });
      return fakeResponse({ message: { body: { mid: 'm1' } } });
    };

    const { handleUpdate } = await import('../lib/max-notifications.js');
    const result = await handleUpdate(db, {
      update_type: 'bot_started',
      chat_id: 555,
      user: { user_id: 777, username: 'tester' },
      payload: code
    }, { fetchImpl });

    assert.equal(result.action, 'linked');
    assert.equal(calls.length, 1);
    assert.match(JSON.parse(calls[0].options.body).text, /ADM900|АДМ|подключён/i);
  });

  await t.test('статус показывает подключение', async () => {
    const response = await client.request('GET', '/api/max/status');
    assert.equal(response.status, 200);
    assert.equal(response.data.data.linked, true);
    assert.equal(response.data.data.username, 'tester');
  });

  await t.test('уведомление отправляется и помечается отправленным', async () => {
    const notificationId = createNotification(db, {
      userId: ctx.byTab.ADM900,
      objectId: ctx.objectA,
      type: 'task',
      text: 'Проверка push-уведомления',
      link: 'task:1',
      key: 'max-test-1'
    });
    assert.ok(notificationId);

    const calls = [];
    const fetchImpl = async (url, options) => {
      calls.push({ url, options });
      return fakeResponse({ message: { body: { mid: 'm2' } } });
    };

    const result = await dispatchPending(db, { fetchImpl });
    assert.equal(result.sent, 1);
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /chat_id=555/);
    const row = db.prepare('SELECT "MAX_отправлено" AS sent FROM "Уведомление" WHERE "ID_уведомления" = ?').get(notificationId);
    assert.equal(row.sent, 1);
  });

  await t.test('команда /stop отключает уведомления', async () => {
    const { handleUpdate } = await import('../lib/max-notifications.js');
    const result = await handleUpdate(db, {
      update_type: 'message_created',
      message: {
        sender: { user_id: 777, username: 'tester' },
        recipient: { chat_id: 555 },
        body: { text: '/stop' }
      }
    }, { fetchImpl: async () => fakeResponse({}) });

    assert.equal(result.action, 'unlinked');
    const status = await client.request('GET', '/api/max/status');
    assert.equal(status.data.data.linked, false);
  });

  await t.test('истёкший код не привязывает сотрудника', async () => {
    await client.login('ADM900', PASSWORDS.admin);
    const link = await client.request('POST', '/api/max/link-code');
    const expired = link.data.data.code;
    db.prepare('UPDATE "MAX_код" SET "Истекает" = ? WHERE "Код" = ?')
      .run('2000-01-01T00:00:00.000Z', expired);

    const { handleUpdate } = await import('../lib/max-notifications.js');
    const result = await handleUpdate(db, {
      update_type: 'bot_started',
      chat_id: 556,
      user: { user_id: 778, username: 'late' },
      payload: expired
    }, { fetchImpl: async () => fakeResponse({}) });

    assert.equal(result.action, 'link_failed');
    assert.equal(result.reason, 'expired');
  });

  await t.test('при отключённой интеграции API отвечает 503', async () => {
    config.max.enabled = false;
    const response = await client.request('POST', '/api/max/link-code');
    assert.equal(response.status, 503);
  });
});
