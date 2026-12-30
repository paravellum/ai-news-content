// 記事ページの確認と Slack への投稿。publish.mjs と watch.mjs が使う部品もここに置く。
// 受け取った文字列や Webhook の URL は、ログにもエラーにも出さない。
import { setTimeout as defaultSleep } from 'node:timers/promises';

export const BOT_LOGIN = 'paravellum-bot'; // check.mjs と同じ値
export const POSTED_LABEL = 'slack-posted';
const WAIT_MS = 10 * 60 * 1000;
const INTERVAL_MS = 30 * 1000;

// ログに出してよい文だけを入れるエラー。ほかのエラーの文は表示しない
export class SafeError extends Error {}

// 決めた値以外は、すべて「公開しない」にする
export const publishMode = (value) => (value === 'test' || value === 'prod' ? value : 'off');

// 日本時間の YYYY-MM-DD
export const tokyoDate = (time) => new Date(new Date(time).getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);

// 2027-01-12 → 1/12
export const shortDate = (date) => date.split('-').slice(1).map(Number).join('/');

export const githubApi = ({ token, repo }) => async (method, path, body) => {
  const response = await fetch(`https://api.github.com/repos/${repo}${path}`, {
    method,
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${token}`,
      'x-github-api-version': '2022-11-28',
    },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new SafeError(`GitHub API の ${method} ${path} が ${response.status} を返した`);
  return response.json();
};

export async function listAll(gh, path) {
  const all = [];
  for (let page = 1; ; page++) {
    const items = await gh('GET', `${path}?per_page=100&page=${page}`);
    all.push(...items);
    if (items.length < 100) return all;
  }
}

// 一時的な障害に備えて3回まで試す
export async function retry(action, sleep) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await action();
    } catch (error) {
      if (attempt === 3) throw error;
      await sleep(5000);
    }
  }
}

const oneLine = (text) => text.replace(/[\s\p{Cc}]+/gu, ' ').trim();
const escapeSlack = (text) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const decodeHtml = (html) =>
  html.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(amp|lt|gt|quot|apos|nbsp));/gi, (whole, hex, dec, name) => {
    if (name) return ENTITIES[name.toLowerCase()];
    const code = hex ? parseInt(hex, 16) : Number(dec);
    return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });

// 画面に出る文字だけを残す（コメント、埋め込みデータ、meta などの中の見出しは数えない）
const visibleText = (html) =>
  oneLine(decodeHtml(html.replace(/<!--[\s\S]*?-->|<(script|style|template|head)\b[\s\S]*?<\/\1\s*>|<[^>]*>/gi, '')));

function headlinesOf(article) {
  const items = Array.isArray(article?.items) ? article.items : [];
  const headlines = items.map((item) => (typeof item?.headline === 'string' ? oneLine(item.headline) : ''));
  if (!headlines.length || headlines.includes('')) throw new SafeError('記事の見出しを読み取れない');
  return headlines;
}

const articleUrl = (date) => `https://www.paravellum.jp/ai-news/${date}/`;

export const slackText = (date, article) =>
  [
    `🔥 今日のAIの話題（${shortDate(date)}）`,
    ...headlinesOf(article).map((headline) => `・${escapeSlack(headline)}`),
    `▶ 記事を読む：${articleUrl(date)}`,
  ].join('\n');

async function pageIsReady(url, headlines, fetch) {
  try {
    // 一覧やトップへの転送は、記事が開けたことにしない
    const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(20_000) });
    // JSON などがそのまま返ったときも、読める記事が開けたことにしない
    if (!response.ok || !/^text\/html\s*(;|$)/i.test(response.headers.get('content-type') ?? '')) return false;
    const html = await response.text();
    if (!/<html\b/i.test(html)) return false;
    const page = visibleText(html);
    return headlines.every((headline) => page.includes(headline));
  } catch {
    return false; // つながらないときは、次の回でもう一度確かめる
  }
}

export function checkWebhook(url) {
  if (!url?.startsWith('https://hooks.slack.com/')) throw new SafeError('SLACK_WEBHOOK_URL が正しく設定されていない');
}

export async function sendSlack(webhookUrl, text, fetch = globalThis.fetch) {
  checkWebhook(webhookUrl);
  let ok = false;
  try {
    const response = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(30_000),
    });
    ok = response.ok;
  } catch {
    // エラーの文に URL が入ることがあるので、下の決まった文に置き換える
  }
  if (!ok) throw new SafeError('Slack に送れたことを確認できなかった');
}

/** 記事ページを確かめて Slack に投稿し、PR に印を付ける。印があれば何もしない。content は記事ファイルの中身 */
export async function postArticle({ gh, webhookUrl, date, content, prNumber, fetch = globalThis.fetch, sleep = defaultSleep, clock = Date.now }) {
  const isPosted = async () => (await listAll(gh, `/issues/${prNumber}/labels`)).some((label) => label.name === POSTED_LABEL);
  if (await isPosted()) return console.log('投稿済みなので、何もしない');

  const article = JSON.parse(content);
  const headlines = headlinesOf(article);
  const deadline = clock() + WAIT_MS;
  while (!(await pageIsReady(articleUrl(date), headlines, fetch))) {
    if (clock() + INTERVAL_MS > deadline) throw new SafeError('記事ページが開けないか、見出しが見つからない。投稿しない');
    await sleep(INTERVAL_MS);
  }

  // 待っている間に、人が記事を直した・取り下げた・投稿済みにしたときは投稿しない
  const current = await gh('GET', `/contents/articles/${date}.json?ref=main`);
  if (Buffer.from(current.content, 'base64').toString('utf8') !== content) {
    throw new SafeError('待っている間に main の記事が変わったので、投稿しない');
  }
  if (await isPosted()) return console.log('待っている間に投稿済みになったので、何もしない');

  await sendSlack(webhookUrl, slackText(date, article), fetch);
  console.log('Slack に投稿した');
  // 印がないと、次の実行で二重に投稿される
  try {
    await retry(() => gh('POST', `/issues/${prNumber}/labels`, { labels: [POSTED_LABEL] }), sleep);
  } catch {
    throw new SafeError(`Slack には投稿できたが、PR に ${POSTED_LABEL} を付けられなかった。手で付けること`);
  }
}

/** 入口の共通処理。決めた文以外のエラーは、種類と場所だけを表示する */
export async function run(main) {
  try {
    await main();
  } catch (error) {
    const place = /\/scripts\/([\w-]+\.mjs:\d+)/.exec(error?.stack)?.[1] ?? '場所は不明';
    console.error(error instanceof SafeError ? error.message : `予期しないエラー（${error?.name}、${place}）`);
    process.exitCode = 1;
  }
}
