import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium, type Page } from 'playwright';
import { createApp } from '../server/app.js';
import { SqliteStore } from '../server/store.js';
import { FixtureCards } from './fixtures.js';

const store = new SqliteStore(':memory:');
const app = await createApp({ store, cards: new FixtureCards() });
await new Promise<void>(resolve => app.server.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + (app.server.address() as { port: number }).port;
const browser = await chromium.launch({ headless: true, executablePath: process.env.BROWSER_PATH });
const errors: string[] = [];
const dir = 'test-results/concept';
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
async function player(name: string, code?: string, mobile = false) {
  const page = await browser.newPage({ viewport: mobile ? { width: 390, height: 844 } : { width: 1366, height: 940 } });
  page.setDefaultTimeout(7000);
  page.on('pageerror', err => errors.push(err.message));
  await page.goto(code ? base + '/?room=' + code : base);
  await page.getByLabel('你的昵称').fill(name);
  if (code) {
    await button(page, '加入牌桌').click();
    await button(page, '我准备好了').click();
  }
  return page;
}
async function checkLayout(page: Page, file: string) {
  await page.screenshot({ path: dir + '/' + file + '.png', fullPage: true });
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
}
try {
  await mkdir(dir, { recursive: true });
  const a = await player('阿星');
  await a.getByRole('radio', { name: '随机分配' }).check();
  await a.getByLabel('自定义模式').waitFor({ state: 'hidden' });
  await a.getByRole('radio', { name: '好友出题' }).check();
  await a.getByLabel('自定义模式').check();
  await a.getByLabel('初始画猜').check();
  await button(a, '创建房间，邀请朋友').click();
  const code = (await a.locator('.code-copy').innerText()).trim();
  assert(await a.getByLabel('开启道具卡').isDisabled());
  assert(!await a.getByLabel('开启道具卡').isChecked());
  const b = await player('小蓝', code, true);
  const c = await player('南风', code);
  await button(a, '开始游戏').click();
  const long = '从卡组把一张魔法陷阱卡加入手牌的怪兽效果';
  assert.equal(long.length, 20);
  await a.locator('#concept').fill(long + '外');
  assert(await button(a, '确认出题').isDisabled());
  for (const [page, text] of [[a, long], [b, '珠泪哀歌族'], [c, '手牌诱发']] as const) {
    await page.locator('#concept').fill(text);
    await button(page, '确认出题').click();
  }
  await b.locator('.concept-target').getByText(/手牌诱发/).waitFor();
  for (const page of [a, b, c]) await button(page, '提交画作').click();
  await a.locator('.concept-sheet').getByText(long).waitFor();
  assert.equal(await a.getByText('手牌诱发', { exact: true }).count(), 0);
  await checkLayout(a, 'desktop');
  await checkLayout(b, 'mobile');
  for (const name of ['送花 x1', '砸蛋 x1']) {
    await a.getByLabel('与 小蓝 互动').first().click();
    await a.getByRole('menuitem', { name, exact: true }).click();
    await a.locator('.player-reaction-menu').waitFor({ state: 'detached' });
  }
  await a.getByText('互动额度 98 / 100').waitFor();
  await a.getByLabel('与 小蓝 互动').first().click();
  await a.getByRole('menuitem', { name: /小纸条提示/ }).click();
  await a.getByLabel('提示内容').fill('和检索有关');
  await button(a, '确认投递').click();
  await c.getByRole('log').getByText(/和检索有关/).waitFor();
  await a.locator('[role=dialog]').waitFor({ state: 'detached' });
  await a.locator('#concept').click();
  await a.locator('#concept').fill('手坑');
  await button(a, '提交猜测').click();
  await b.locator('.vote-toast').getByText(/手牌诱发/).waitFor();
  await a.locator('.concept-vote').waitFor();
  assert.equal(await button(a, '结束投票').count(), 0);
  assert(!await a.locator('.concept-vote').innerText().then(t => t.includes('手牌诱发')));
  await checkLayout(b, 'vote');
  await button(b, '收起到回合操作区').click();
  await b.locator('.vote-toast').waitFor({ state: 'hidden' });
  await button(b, '✅ 正确').click();
  await b.reload();
  await b.locator('.concept-vote').getByText('1 / 2 人已投').waitFor();
  assert.equal(await button(b, '✅ 正确').count(), 0);
  await button(c, '🤏 接近').click();
  await a.locator('.self .concept-sheet').getByText('手牌诱发').waitFor();
  await a.getByText(/正确 1 .*接近 1 .*错误 0/).first().waitFor();
  await b.locator('[data-sonner-toast]').getByText(/正确 1 .*接近 1 .*错误 0/).waitFor();
  await b.locator('#concept').fill('新大师规则');
  await button(b, '提交猜测').click();
  await button(a, '✅ 正确').click();
  await a.locator('.concept-vote').getByText('1 / 2 人已投').waitFor();
  await button(a, '结束投票').click();
  await c.locator('#concept').waitFor();
  assert.equal(app.hub.rooms.get(code)?.entries[1].attempts, 2);
  assert.equal(app.hub.rooms.get(code)?.entries[1].status, 'playing');
  await button(c, '放弃本局').click();
  await button(c, '确认').click();
  await b.locator('#concept').fill('检索效果');
  await button(b, '提交猜测').click();
  await button(a, '✅ 正确').click();
  await button(c, '✅ 正确').click();
  await button(a, '返回准备').click();
  await a.getByLabel('自定义模式').uncheck();
  await a.getByLabel('开启道具卡').check();
  await button(a, '保存设置').click();
  await b.locator('.lobby-settings-summary').getByText('道具卡开启').waitFor();
  assert.deepEqual(errors, []);
  console.log('PASS custom text mode, drawing, desktop/mobile notes, vote recovery, forced close and return to classic');
} catch (err) {
  for (const [i, ctx] of browser.contexts().entries()) await ctx.pages()[0]?.screenshot({ path: dir + '/failure-' + i + '.png', fullPage: true });
  throw err;
} finally {
  await browser.close();
  await app.close();
  await store.close();
}
