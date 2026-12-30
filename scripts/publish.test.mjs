// 実行: リポジトリの一番上で node --test
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { readReview } from './check.mjs';
import { SafeError, githubApi, postArticle, publishMode, slackText } from './post-slack.mjs';
import { publish, readArticles, repost } from './publish.mjs';
import { LAST_CRON, watchMessage } from './watch.mjs';

console.log = () => {};

const NOW = new Date('2027-01-12T00:00:00Z'); // 日本時間 1/12 9:00
const SHA = 'a1b2c3d4e5'.repeat(4);
const MAIN_SHA = 'c'.repeat(40);
const NEW_SHA = 'f'.repeat(40);
const REPO = 'paravellum/ai-news-content';
const WEBHOOK = 'https://hooks.slack.com/services/dummy';
const PAGE = 'https://www.paravellum.jp/ai-news/2027-01-12/';

const DETAIL = {
  summary: '新しいAIが公開されたという',
  sections: [{ heading: '何ができるのか', body: '前より速いという' }, { heading: '使った人の声', body: '期待する声がある' }],
};
const ARTICLE = {
  date: '2027-01-12',
  title: '今日のAIの話題',
  items: [
    { headline: 'A&Bの"新しいAI"が出たと話題', ...DETAIL, url: 'https://x.com/a/status/101' },
    { headline: '動画を作れるAIが出たと注目', ...DETAIL, url: 'https://x.com/b/status/102' },
  ],
};
const HTML = '<h2>A&amp;B&#x27;s</h2><h2>A&amp;Bの&quot;新しいAI&quot;が出たと話題</h2>\n<h2>動画を作れるAIが出たと注目</h2>';
// 見出しが画面に出ていないページ
const HIDDEN = [`<script>${HTML}</script>`, `<!--${HTML}-->`, `<template>${HTML}</template>`, `<head><title>${HTML}</title></head>`, `<meta content="${HTML.replace(/<[^>]*>/g, '')}">`];
const onMain = (article = ARTICLE) => [{ filename: 'articles/2027-01-12.json', content: JSON.stringify(article) }];

const comment = (verdict = 'PASS', over = {}) => ({
  id: 1,
  body: `AI-NEWS-REVIEW: ${verdict} ${SHA}`,
  user: { login: 'tanno-shota' },
  performed_via_github_app: { id: 1144995, slug: 'chatgpt-codex-connector' },
  created_at: '2027-01-12T00:00:00Z',
  updated_at: '2027-01-12T00:00:00Z',
  ...over,
});

const pull = (over = {}) => ({
  number: 7,
  labels: [],
  state: 'open',
  merged: false,
  user: { login: 'paravellum-bot' },
  base: { ref: 'main', repo: { full_name: REPO } },
  head: { sha: SHA, repo: { full_name: REPO } },
  ...over,
});

// ネットワークの代わり。書き込みはすべて writes に残る
function world(over = {}) {
  const w = { pr: pull(), comments: [comment()], labels: [], article: ARTICLE, status: 200, type: 'text/html; charset=utf-8', html: HTML, writes: [], slack: [], time: 0, ...over };
  w.gh = async (method, path, body) => {
    w.onCall?.(method, path, body);
    if (method !== 'GET') {
      w.writes.push([method, path, body]);
      if (w.lostReply?.(path, body)) throw new SafeError('書き込みは届いたが、返事が来ない');
      if (path.endsWith('/merge')) {
        if (w.mergeFails) throw new SafeError('405');
        w.pr = { ...w.pr, merged: true, state: 'closed' };
      }
      return {};
    }
    const [route, query = ''] = path.split('?');
    const page = Number(new URLSearchParams(query).get('page') ?? 1);
    if (route === '/pulls/7') return w.pr;
    if (route === '/issues/7/comments') return w.comments.slice((page - 1) * 100, page * 100);
    if (route === '/issues/7/labels') return w.labels.map((name) => ({ name }));
    if (route === `/compare/${MAIN_SHA}...${SHA}`) return { files: w.files ?? [{ filename: 'articles/2027-01-12.json', status: 'added', sha: 'blob' }] };
    if (route === '/git/blobs/blob') return { content: Buffer.from(JSON.stringify(w.article)).toString('base64') };
    if (route === `/git/trees/${SHA}`) return { tree: [{ path: 'articles/2027-01-12.json', mode: w.fileMode ?? '100644', sha: 'blob' }] };
    if (route === '/git/ref/heads/main') return { object: { sha: w.mainSha ?? MAIN_SHA } };
    if (route === '/contents/articles/2027-01-12.json') return { content: Buffer.from(w.mainContent ?? JSON.stringify(w.article)).toString('base64') };
    if (route === '/commits') return w.commits ?? [{ sha: 'fix' }, { sha: 'add' }];
    if (route === '/commits/fix/pulls') return [{ number: 8, merged_at: 'x', base: { ref: 'main' }, user: { login: 'someone' }, labels: [] }];
    if (route === '/commits/add/pulls') return [{ number: 7, merged_at: 'x', base: { ref: 'main' }, user: { login: 'paravellum-bot' }, labels: w.labels.map((name) => ({ name })) }];
    if (route === '/issues') return w.issues;
    if (/^\/commits\/\w{40}\/statuses$/.test(route)) return route.includes(SHA) ? (w.statuses ?? []) : [];
    throw new Error(`想定していない読み取り：${path}`);
  };
  w.fetch = async (url, options) => {
    if (url === PAGE && w.redirect) return options.redirect === 'manual' ? new Response(null, { status: 307 }) : new Response(`<html>${w.html}</html>`, { headers: { 'content-type': w.type } });
    if (url === PAGE) return new Response(w.raw ?? `<html>${w.html}</html>`, { status: w.status, headers: { 'content-type': w.type } });
    assert.equal(url, WEBHOOK);
    w.slack.push(JSON.parse(options.body).text);
    return new Response('ok', { status: w.slackStatus ?? 200 });
  };
  w.deps = { gh: w.gh, fetch: w.fetch, webhookUrl: WEBHOOK, sleep: async (ms) => { w.time += ms; }, clock: () => w.time };
  w.publish = (options = {}) =>
    publish({ ...w.deps, prNumber: 7, trigger: w.comments.at(-1) ?? comment(), mode: 'test', articles: [], mainSha: MAIN_SHA, runUrl: 'https://github.com/run', now: NOW, ...options });
  w.repost = (options = {}) => repost({ ...w.deps, date: '2027-01-12', mode: 'test', articles: onMain(), ...options });
  w.states = () => w.writes.filter(([, path]) => path === `/statuses/${SHA}`).map(([, , body]) => body.state);
  w.merges = () => w.writes.filter(([, path]) => path.endsWith('/merge'));
  return w;
}

const nothingHappens = async (over, options) => {
  const w = world(over);
  await w.publish(options);
  assert.deepEqual([w.writes, w.slack], [[], []]);
};

test('両方合格なら、success → 確認した SHA でマージ → 投稿 → ラベルの順に進む', async () => {
  for (const mode of ['test', 'prod']) {
    const w = world();
    await w.publish({ mode });
    assert.deepEqual(w.writes.map(([method, path]) => `${method} ${path}`), [
      `POST /statuses/${SHA}`,
      'PUT /pulls/7/merge',
      'POST /issues/7/labels',
    ]);
    assert.equal(w.writes[0][2].state, 'success');
    assert.equal(w.writes[0][2].context, 'article-check');
    assert.deepEqual(w.writes[1][2], { sha: SHA });
    assert.deepEqual(w.writes[2][2], { labels: ['slack-posted'] });
    assert.equal(w.slack.length, 1);
  }
});

test('off・未設定・知らない値では、success もマージも投稿も起きない', async () => {
  for (const mode of ['off', undefined, '', 'TEST', 'prod ', 'true']) {
    assert.equal(publishMode(mode), 'off');
    await nothingHappens({}, { mode });
    const w = world();
    await w.repost({ mode });
    assert.deepEqual([w.writes, w.slack], [[], []]);
  }
});

test('正式な PASS がなければ公開されない', async () => {
  const old = 'b'.repeat(40);
  for (const comments of [
    [],
    [comment('FAIL')],
    [comment('PASS', { body: `AI-NEWS-REVIEW: PASS ${old}` })],
    [comment('PASS', { updated_at: '2027-01-12T00:01:00Z' })],
    [comment('PASS', { user: { login: 'someone' } })],
    [comment('PASS', { performed_via_github_app: null })],
    [comment('PASS'), comment('FAIL')], // いちばん新しいものを使う
    [comment('PASS'), ...Array(120).fill(comment('PASS', { user: { login: 'someone' } })), comment('FAIL')], // 2ページ目の FAIL
  ]) await nothingHappens({ comments });

  const w = world({ comments: [comment('FAIL'), comment('PASS'), comment('FAIL', { user: { login: 'someone' } })] });
  await w.publish({ trigger: comment('PASS') });
  assert.equal(w.merges().length, 1); // 正式でない FAIL では止まらない
});

test('新しい FAIL が書き換え・削除されても、古い PASS では公開されない', async () => {
  const later = '2027-01-12T00:05:00Z';
  const fail = comment('FAIL', { id: 2 });
  await nothingHappens({ comments: [comment(), { ...fail, updated_at: later }] }, { trigger: comment() });
  await nothingHappens({ comments: [comment(), { ...fail, body: '', updated_at: later }] }, { trigger: comment() });
  await nothingHappens({ comments: [comment()] }, { trigger: fail }); // FAIL で起動したあとに消された
  // 投稿と同じ秒に書き換えられ、日時では編集とわからない
  await nothingHappens({ comments: [comment(), { ...fail, body: '取り消し' }] }, { trigger: comment() });
  for (const trigger of [comment(), fail]) {
    await nothingHappens({ comments: [comment(), comment('PASS', { id: 2 })] }, { trigger }); // FAIL が PASS と同じ文に書き換えられた
  }

  // レビュー役の人が、手やほかのアプリで書いたコメントでは止まらない
  const other = { id: 2, body: '確認しました', performed_via_github_app: { id: 1, slug: 'other' } };
  for (const over of [{ ...other, performed_via_github_app: null }, other, { ...other, updated_at: later }]) {
    const w = world({ comments: [comment(), comment('', over)] });
    await w.publish({ trigger: comment() });
    assert.equal(w.merges().length, 1);
  }
  // アプリの情報がなくて編集されたものは、FAIL が書き換えられたのかもしれないので止まる
  await nothingHappens({ comments: [comment(), comment('', { ...other, performed_via_github_app: null, updated_at: later })] }, { trigger: comment() });
});

test('コメントを読んでいる間に一覧がずれたら公開されない', async () => {
  const others = Array.from({ length: 99 }, (_, i) => comment('PASS', { id: 100 + i, user: { login: 'someone' } }));
  const w = world({ comments: [...others, comment('PASS', { id: 1 }), comment('FAIL', { id: 2 })] });
  let done = false;
  w.onCall = (method, path) => {
    if (!done && path.includes('/comments?') && path.endsWith('&page=2')) { done = true; w.comments.shift(); } // FAIL が1ページ目に移る
  };
  await assert.rejects(w.publish({ trigger: comment() }), /一覧が変わった/);
  assert.deepEqual([w.writes, w.slack], [[], []]);
});

test('main 以外にマージされたら、success を取り消して投稿しない', async () => {
  for (const lost of [false, true]) {
    const w = world({ lostReply: (path) => lost && path.endsWith('/merge') });
    const base = { ref: 'dev', repo: { full_name: REPO } };
    w.onCall = (method, path) => { if (path.endsWith('/merge')) w.pr = pull({ base, merged: lost, state: lost ? 'closed' : 'open' }); };
    await assert.rejects(w.publish(), SafeError);
    assert.deepEqual(w.states(), ['success', 'error']);
    assert.equal(w.merges().length, 1);
    assert.equal(w.slack.length, 0);
  }
});

test('PASS のあとに PR が更新されたら公開されない', async () => {
  await nothingHappens({ pr: pull({ head: { sha: NEW_SHA, repo: { full_name: REPO } } }) });

  // 確認の途中で更新され、GitHub がマージを断ったとき
  const w = world({ mergeFails: true });
  await assert.rejects(w.publish(), SafeError);
  assert.deepEqual(w.states(), Array(3).fill(['success', 'error']).flat()); // success を残さない
  assert.ok(w.merges().every(([, , body]) => body.sha === SHA));
  assert.equal(w.slack.length, 0);
});

test('確認の途中で FAIL が届く、PR や main が変わる、のどれかがあれば success も付けない', async () => {
  for (const change of [
    (w) => w.comments.push(comment('FAIL')),
    (w) => { w.pr = pull({ head: { sha: NEW_SHA, repo: { full_name: REPO } } }); },
    (w) => { w.mainSha = NEW_SHA; },
  ]) {
    const w = world();
    w.onCall = (method, path) => { if (path.startsWith('/git/trees/')) change(w); };
    await assert.rejects(w.publish(), /状況が変わった/);
    assert.deepEqual([w.writes, w.slack], [[], []]);
  }
  // マージをやり直す間に FAIL が届いたとき。待っている間も success は残っていない
  const w = world({ mergeFails: true });
  const sleep = async () => { assert.equal(w.states().at(-1), 'error'); w.comments.push(comment('FAIL')); };
  await assert.rejects(w.publish({ sleep }), /状況が変わった/);
  assert.equal(w.merges().length, 1);
  assert.deepEqual(w.states(), ['success', 'error']);
});

test('書き込みの返事だけが届かなくても、success を残さず、マージ済みなら続ける', async () => {
  const status = world({ lostReply: (path, body) => body.state === 'success' });
  await assert.rejects(status.publish(), SafeError);
  assert.equal(status.states().at(-1), 'error');
  assert.equal(status.merges().length, 0);

  const merged = world({ lostReply: (path) => path.endsWith('/merge') });
  merged.onCall = (method, path) => { if (path.endsWith('/merge')) merged.pr = pull({ merged: true, state: 'closed' }); };
  await merged.publish();
  assert.deepEqual(merged.states(), ['success']);
  assert.equal(merged.slack.length, 1);
});

test('success を取り消せなかったら Slack に知らせ、次の実行で取り消す', async () => {
  const stuck = world({ mergeFails: true, lostReply: (path, body) => body.state === 'error' });
  await assert.rejects(stuck.publish(), /取り消せたか確認できない/);
  assert.equal(stuck.slack.length, 1);
  assert.match(stuck.slack[0], /PR 7 の合格の印.*Re-run してください\nhttps:\/\/github\.com\/run/);
  assert.equal(stuck.merges().length, 1);

  const success = { context: 'article-check', state: 'success' };
  for (const [over, mode] of [[{ comments: [comment('FAIL')] }, 'test'], [{}, 'off']]) {
    const w = world({ ...over, statuses: [success] });
    await w.publish({ mode });
    assert.deepEqual([w.states(), w.merges(), w.slack], [['error'], [], []]);
  }
  await nothingHappens({ comments: [comment('FAIL')], statuses: [{ ...success, state: 'error' }, success] }); // 取り消し済み

  // 閉じた、版が変わった、main 以外にマージされた、のどれでも、Re-run すればコメントに書かれた版の印を取り消す
  const repo = { full_name: REPO };
  for (const over of [{ state: 'closed' }, { head: { sha: NEW_SHA, repo } }, { state: 'closed', merged: true, base: { ref: 'dev', repo } }]) {
    const w = world({ pr: pull(over), statuses: [success] });
    await w.publish();
    assert.deepEqual([w.states(), w.writes.length, w.slack], [['error'], 1, []]);
  }
  await nothingHappens({ pr: pull({ state: 'closed', merged: true }), statuses: [success] }); // 公開済みの印はそのまま
});

test('対象ではない PR では何もしない', async () => {
  for (const over of [
    { state: 'closed' },
    { user: { login: 'someone' } },
    { base: { ref: 'dev', repo: { full_name: REPO } } },
    { head: { sha: SHA, repo: { full_name: 'someone/fork' } } },
    { head: { sha: SHA, repo: null } },
  ]) await nothingHappens({ pr: pull(over) });
});

test('機械チェックが不合格なら failure と理由が付き、マージされない', async () => {
  const bad = { ...ARTICLE, items: ARTICLE.items.map((item) => ({ ...item, headline: '株価が動いた', summary: '', sections: [] })) };
  for (const mode of ['test', 'off']) {
    const w = world({ article: bad });
    await w.publish({ mode });
    assert.deepEqual(w.states(), ['failure']);
    const { description } = w.writes[0][2];
    assert.ok(description.length > 0 && description.length <= 140);
    assert.deepEqual([w.merges(), w.slack], [[], []]);
  }
  const two = world({ files: [{ filename: 'articles/2027-01-12.json', status: 'added', sha: 'blob' }, { filename: 'scripts/check.mjs', status: 'modified', sha: 'x' }] });
  await two.publish();
  assert.deepEqual(two.states(), ['failure']);
  const link = world({ fileMode: '120000' }); // シンボリックリンク
  await link.publish();
  assert.deepEqual([link.states(), link.merges()], [['failure'], []]);
  const repeated = world();
  await repeated.publish({ articles: [{ filename: 'articles/2027-01-11.json', content: JSON.stringify(ARTICLE) }] });
  assert.deepEqual(repeated.states(), ['failure']);
});

test('今日の記事が main にあれば止まる', () => nothingHappens({}, { articles: onMain() }));

test('公開の前から slack-posted が付いていれば止まる', async () => {
  const w = world({ pr: pull({ labels: [{ name: 'slack-posted' }] }) });
  await assert.rejects(w.publish(), /slack-posted/);
  assert.deepEqual([w.writes, w.slack], [[], []]);
});

test('Webhook がなければ、マージする前に止まる', async () => {
  const w = world();
  await assert.rejects(w.publish({ webhookUrl: '' }), SafeError);
  assert.deepEqual(w.writes, []);
});

test('URL が開けない、見出しがそろわないときは、10分待って投稿せずに失敗する', async () => {
  for (const over of [{ status: 404 }, { html: '<h1>準備中</h1>' }, { html: HTML.replace('動画', '画像') }, { redirect: true }, { type: 'application/json' }, { type: 'text/html+json' }, { raw: JSON.stringify(ARTICLE.items.map((item) => item.headline.replaceAll('"', '&quot;'))) }, ...HIDDEN.map((html) => ({ html }))]) {
    const w = world(over);
    await assert.rejects(w.repost(), SafeError);
    assert.equal(w.time, 10 * 60 * 1000);
    assert.deepEqual([w.writes, w.slack], [[], []]);
  }
});

test('ページがあとから開けたら投稿する', async () => {
  const w = world({ status: 404 });
  await postArticle({
    ...w.deps, date: '2027-01-12', content: JSON.stringify(ARTICLE), prNumber: 7,
    sleep: async (ms) => { w.time += ms; if (w.time === 60_000) w.status = 200; },
  });
  assert.equal(w.time, 60_000);
  assert.equal(w.slack.length, 1);
});

test('待っている間に、記事が変わる・取り下げられる・印が付くと、投稿しない', async () => {
  const waiting = async (change) => {
    const w = world({ status: 404 });
    const result = w.repost({ sleep: async () => { w.status = 200; change(w); } });
    return [w, result];
  };
  const [edited, editedResult] = await waiting((w) => { w.mainContent = '{}'; });
  await assert.rejects(editedResult, /記事が変わった/);
  const [removed, removedResult] = await waiting((w) => {
    w.onCall = (method, path) => { if (path.startsWith('/contents/')) throw new SafeError('404'); };
  });
  await assert.rejects(removedResult, SafeError);
  const [marked, markedResult] = await waiting((w) => { w.labels = ['slack-posted']; });
  await markedResult;
  for (const w of [edited, removed, marked]) assert.deepEqual([w.writes, w.slack], [[], []]);
});

test('slack-posted があれば投稿しない。Slack が断ったら印を付けない', async () => {
  const posted = world({ labels: ['slack-posted'] });
  await posted.repost();
  assert.deepEqual([posted.writes, posted.slack], [[], []]);

  const refused = world({ slackStatus: 500 });
  await assert.rejects(refused.repost(), (error) => error instanceof SafeError && !error.message.includes('hooks.slack.com'));
  assert.deepEqual(refused.writes, []);

  const unlabeled = world({ lostReply: (path) => path.endsWith('/labels') });
  await assert.rejects(unlabeled.repost(), /手で付ける/);
  assert.equal(unlabeled.slack.length, 1);
});

test('手動のやり直しは投稿とラベルだけを行う。人が記事を直していても Bot の PR に印を付ける', async () => {
  const w = world();
  await w.repost();
  assert.equal(w.slack.length, 1);
  assert.deepEqual(w.writes, [['POST', '/issues/7/labels', { labels: ['slack-posted'] }]]);
});

test('手動のやり直しで、日付の形・記事・PR のどれかがおかしければ失敗する', async () => {
  for (const date of [undefined, '', '2027-1-12', '2027-02-30', '2027-13-01', '../../x', '2027-01-12\n']) {
    await assert.rejects(world().repost({ date }), /日付/);
  }
  await assert.rejects(world().repost({ articles: [] }), /main にない/);
  await assert.rejects(world({ commits: [{ sha: 'fix' }] }).repost(), /PR が見つからない/);
  await assert.rejects(world().repost({ articles: onMain({ items: [] }) }), /見出しを読み取れない/);
});

test('投稿の形。見出しの記号と改行は、ただの文字になる', async () => {
  const article = { items: [{ headline: '<!channel>\n<script>alert(1)</script>\r\nA&Bと話題' }, { headline: '見出し2' }] };
  assert.equal(
    slackText('2027-01-12', article),
    [
      '🔥 今日のAIの話題（1/12）',
      '・&lt;!channel&gt; &lt;script&gt;alert(1)&lt;/script&gt; A&amp;Bと話題',
      '・見出し2',
      '▶ 記事を読む：https://www.paravellum.jp/ai-news/2027-01-12/',
    ].join('\n'),
  );
  // HTML の中で文字として表示されていれば、同じ見出しとみなす
  const html = '&lt;!channel&gt;\n&lt;script&gt;alert(1)&lt;/script&gt; A&#38;Bと話題 見出し2';
  const w = world({ html, article });
  await w.repost({ articles: onMain(article) });
  assert.equal(w.slack.length, 1);
});

test('見張りは、状況に合う理由を1つ選ぶ', async () => {
  const at = (time) => `2027-01-12T${time}:00Z`;
  const prItem = (over = {}) => ({ number: 7, title: 'AI news 2027-01-12', state: 'open', user: { login: 'paravellum-bot' }, labels: [], created_at: at('00:00'), pull_request: {}, ...over });
  const noNews = (over = {}) => ({ number: 9, title: 'no-news 2027-01-12', state: 'open', user: { login: 'paravellum-bot' }, labels: [], created_at: at('00:10'), ...over });
  const failure = { context: 'article-check', state: 'failure', creator: { login: 'github-actions[bot]' } };
  const watch = (over, options = {}) =>
    watchMessage({ gh: world({ commits: [], ...over }).gh, repo: REPO, mode: 'test', cron: '47 0 * * *', articles: [], now: new Date(at('01:00')), ...options });

  assert.match(await watch({ issues: [] }), /理由：Bot が動いていない/);
  assert.match(await watch({ issues: [noNews()] }), /理由：話題なし/);
  assert.match(await watch({ issues: [noNews(), prItem({ state: 'closed' })] }), /理由：話題なし/);
  assert.match(await watch({ issues: [noNews({ user: { login: 'someone' } })] }), /理由：Bot が動いていない/);
  assert.match(await watch({ issues: [noNews({ title: 'no-news 2027-01-11' })] }), /理由：Bot が動いていない/);
  assert.match(await watch({ issues: [prItem({ created_at: '2027-01-11T14:59:00Z' })] }), /理由：Bot が動いていない/); // 前日
  // 話題なしのあとに出し直した PR があれば、そちらの状況を知らせる
  assert.match(await watch({ comments: [comment('FAIL')], issues: [prItem({ created_at: at('00:20') }), noNews()] }), /理由：レビュー不合格/);
  assert.match(await watch({ comments: [], issues: [prItem()] }), /理由：レビューが来ていない/);
  assert.match(await watch({ issues: [prItem()], statuses: [failure] }), /理由：機械チェック不合格/);
  assert.match(await watch({ issues: [prItem()], statuses: [{ ...failure, creator: { login: 'someone' } }] }), /理由：レビューは合格したが/);
  assert.match(await watch({ issues: [prItem({ state: 'closed' })] }, { articles: onMain() }), /理由：公開後の投稿に失敗/);

  assert.match(await watch({ issues: [prItem()], statuses: [{ ...failure, state: 'error' }] }), /理由：レビューは合格したが/); // マージできなかった

  // 投稿済み、または off なら知らせない。今日の記事を main に入れた PR 以外の印は信用しない
  const labels = [{ name: 'slack-posted' }];
  assert.equal(await watch({ commits: undefined, labels: ['slack-posted'], issues: [prItem()] }, { articles: onMain() }), null);
  assert.equal(await watch({ commits: undefined, labels: ['slack-posted'], issues: [prItem()] }), null); // 投稿後に取り下げた
  assert.match(await watch({ issues: [prItem({ labels })] }, { articles: onMain() }), /理由：公開後の投稿に失敗/);
  assert.match(await watch({ comments: [], issues: [prItem({ labels, pull_request: { merged_at: at('00:30') } })] }), /理由：レビューが来ていない/);
  assert.equal(await watch({ issues: [] }, { mode: 'off' }), null);

  assert.doesNotMatch(await watch({ issues: [] }), /お休み/);
  assert.match(await watch({ issues: [] }, { cron: LAST_CRON }), /お休み/);
  assert.doesNotMatch(await watch({ issues: [prItem()] }, { cron: LAST_CRON, articles: onMain() }), /お休み/); // 手動で投稿できる
  const yaml = readFileSync(new URL('../.github/workflows/watch.yml', import.meta.url), 'utf8');
  assert.ok(yaml.includes(`- cron: '${LAST_CRON}'`));
});

test('レビューの指示書の1行目の形は、readReview が読める', () => {
  const lines = readFileSync(new URL('../prompts/review.md', import.meta.url), 'utf8').match(/^AI-NEWS-REVIEW: .*$/gm);
  assert.equal(lines.length, 3);
  const results = lines.map((line) => readReview(comment('', { body: line.replace(/<SHA>|[0-9a-f]{40}/, SHA) }), SHA).result);
  assert.deepEqual(results, ['pass', 'fail', 'fail']);
});

test('GitHub API のエラーに、返ってきた文や鍵を出さない', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response('secret-body', { status: 403 }));
  await assert.rejects(githubApi({ token: 'secret-token', repo: REPO })('GET', '/pulls/7'), (error) => error instanceof SafeError && !/secret/.test(error.message));
});

test('記事がまだ1つもなくても読める', () => {
  assert.deepEqual(readArticles(new URL('./none/', import.meta.url)), []);
});
