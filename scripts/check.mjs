// 記事の機械チェックと、レビューコメントの読み取り。
// PR の中身は信用できないデータとして扱う。違反の理由に、受け取った文字列をそのまま入れない。

// 文字数の上限（あとで調整する仮の値）
const MAX_LENGTH = { title: 40, headline: 60, summary: 150, heading: 30, body: 300, point: 80 };
const MAX_ITEM_LENGTH = 1000; // 1つの話題の、概要・見出し・本文・箇条書きの合計
// 1つでも含まれていたら不合格にする言葉
const BANNED_WORDS = ['株価', '逮捕', '疑惑', '治る'];

const HEADLINE_ENDINGS = ['と話題', 'と騒がれている', 'と注目'];
const MAX_ITEMS = 3;
const MIN_SECTIONS = 2;
const MAX_SECTIONS = 4;
const MAX_POINTS = 5;
const MAX_SOURCES = 3;
const RECENT_DAYS = 14;

const BOT_LOGIN = 'paravellum-bot';
const REVIEWER_LOGIN = 'tanno-shota';
const REVIEW_APP = { id: 1144995, slug: 'chatgpt-codex-connector' };

const ARTICLE_PATH = /^articles\/(\d{4}-\d{2}-\d{2})\.json$/;
const POST_URL = /^https:\/\/x\.com\/[A-Za-z0-9_]{1,15}\/status\/[1-9]\d*$/;
// 重複の確認用。?s=20 などが付いた URL からも投稿IDを取り出す
const POST_ID = /^https:\/\/x\.com\/\w{1,15}\/status\/0*([1-9]\d*)(?:[?#].*)?$/;
// X 以外の引用元。ユーザー名・ポート・IP アドレス・日本語などが入った、行き先を見まちがえやすい URL は通さない
const SOURCE_URL = /^https:\/\/((?:[a-z0-9-]+\.)+[a-z]{2,})(?:[/?#][\w!#$%&'()*+,./:;=?@[\]~-]*)?$/;
const MAX_SOURCE_URL_LENGTH = 300;
// X の投稿は url に書く。短縮 URL は、本当の行き先がわからないので使わない
const BLOCKED_HOSTS = ['x.com', 'twitter.com', 't.co', 'bit.ly', 'tinyurl.com', 'goo.gl', 'ow.ly', 'buff.ly', 'is.gd', 'lnkd.in'];
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/; // GitHub API の日時の形
const REVIEW_LINE = /^AI-NEWS-REVIEW: (PASS|FAIL) ([0-9a-f]{40})$/;

// 文字列以外は一致なしにする（正規表現による暗黙の文字列化を避ける）
const match = (regex, value) => (typeof value === 'string' ? regex.exec(value) : null);

// 空白や見えない文字を除く。「株 価」のような書き方で禁止語を抜けさせないため
const squash = (text) => text.normalize('NFKC').replace(/[\s\p{C}\p{DI}]/gu, '');

// 日本時間の YYYY-MM-DD（日本に夏時間はないので +9時間で足りる）
const tokyoDate = (ms) => new Date(ms + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);

function parseObject(json) {
  if (typeof json !== 'string') return null;
  try {
    const value = JSON.parse(json);
    return typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

function textErrors(value, key, label) {
  if (typeof value !== 'string' || squash(value) === '') {
    return [`${label}が空か、文字列ではない`];
  }
  const errors = [];
  if ([...value].length > MAX_LENGTH[key]) {
    errors.push(`${label}が${MAX_LENGTH[key]}文字を超えている`);
  }
  if (/[\n\v\f\r\u0085\u2028\u2029]/.test(value)) errors.push(`${label}に改行がある`);
  const visible = value.normalize('NFKC').replace(/[\p{C}\p{DI}]/gu, ''); // 見えない文字だけを除く
  // リンクは url と sources に書く。Claude.ai のような名前は使うことがあるので止めない
  if (/:\/\/|(?:\/\/|www\.)[\p{L}\p{N}]/iu.test(visible)) errors.push(`${label}に URL がある`);
  for (const word of BANNED_WORDS) {
    if (squash(value).includes(word)) errors.push(`${label}に禁止語「${word}」がある`);
  }
  return errors;
}

/** 引用元の URL の違反を返す。なければ null */
function sourceError(value) {
  if (typeof value !== 'string') return '文字列ではない';
  if (value.length > MAX_SOURCE_URL_LENGTH) return `${MAX_SOURCE_URL_LENGTH}文字を超えている`;
  const host = match(SOURCE_URL, value)?.[1];
  // xn-- は、英字に似せた別の文字を使ったドメインのことがある
  if (!host || /(^|\.)xn--/.test(host)) return '使える URL の形ではない';
  if (BLOCKED_HOSTS.some((blocked) => `.${host}`.endsWith(`.${blocked}`))) return 'X か短縮 URL になっている';
  return null;
}

/** 話題1つの、概要・見出しと本文・引用元を調べる */
function detailErrors(item, label) {
  const errors = textErrors(item?.summary, 'summary', `${label}summary `);
  const texts = [item?.summary];

  const sections = Array.isArray(item?.sections) ? item.sections : [];
  if (sections.length < MIN_SECTIONS || sections.length > MAX_SECTIONS) {
    errors.push(`${label}sections が${MIN_SECTIONS}〜${MAX_SECTIONS}個の配列ではない`);
  }
  sections.slice(0, MAX_SECTIONS).forEach((section, index) => {
    const name = `${label}${index + 1}個目の見出しの `;
    const { heading, body, points = [] } = section ?? {};
    texts.push(heading, body);
    errors.push(...textErrors(heading, 'heading', `${name}heading `));
    if (!Array.isArray(points) || points.length > MAX_POINTS) {
      errors.push(`${name}points が${MAX_POINTS}個までの配列ではない`);
      return;
    }
    // 箇条書きだけの見出しは、本文を空にしてよい
    if (body !== '' || !points.length) errors.push(...textErrors(body, 'body', `${name}body `));
    for (const point of points) {
      texts.push(point);
      errors.push(...textErrors(point, 'point', `${name}points `));
    }
  });
  const total = texts.reduce((sum, text) => sum + (typeof text === 'string' ? [...text].length : 0), 0);
  if (total > MAX_ITEM_LENGTH) errors.push(`${label}文章の合計が${MAX_ITEM_LENGTH}文字を超えている`);

  const { sources = [] } = item ?? {};
  if (!Array.isArray(sources) || sources.length > MAX_SOURCES) {
    errors.push(`${label}sources が${MAX_SOURCES}個までの配列ではない`);
  } else {
    sources.forEach((source, index) => {
      const error = sourceError(source);
      if (error) errors.push(`${label}sources の${index + 1}個目が${error}`);
    });
  }
  return errors;
}

/**
 * 記事の PR を調べ、違反の理由の一覧を返す。空の配列なら合格。
 * @param {object} input
 * @param {string} input.author PR の作成者（pr.user.login）
 * @param {{filename: string, status: string}[]} input.files PR の変更ファイル（GitHub API の形）
 * @param {string} input.content 記事ファイルの中身（JSON の文字列のまま）
 * @param {{filename: string, content: string}[]} input.recentArticles main にある記事。
 *   filename は articles/YYYY-MM-DD.json。古い記事が混ざっていてもよい。なければ [] を渡す
 * @param {Date} [input.now] 現在時刻
 * @returns {string[]}
 */
export function checkArticle(input) {
  const { author, files, content, recentArticles, now = new Date() } = input ?? {};
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) return ['現在時刻が正しくない'];

  const errors = [];
  const today = tokyoDate(now.getTime());

  if (author !== BOT_LOGIN) errors.push(`PR の作成者が ${BOT_LOGIN} ではない`);

  const file = Array.isArray(files) && files.length === 1 ? files[0] : null;
  const fileDate = match(ARTICLE_PATH, file?.filename)?.[1];
  if (file?.status !== 'added' || !fileDate) {
    errors.push('変更が articles/YYYY-MM-DD.json の1ファイルの追加だけではない');
  } else if (fileDate !== today) {
    errors.push(`ファイル名の日付が今日（${today}）ではない`);
  }

  // 過去の記事を確かめられないときは、重複なしとはみなさず不合格にする
  const seenIds = new Set();
  if (!Array.isArray(recentArticles)) errors.push('過去の記事を受け取れていない');
  const oldest = tokyoDate(now.getTime() - RECENT_DAYS * 24 * 60 * 60 * 1000);
  for (const past of Array.isArray(recentArticles) ? recentArticles : []) {
    const pastDate = match(ARTICLE_PATH, past?.filename)?.[1];
    if (pastDate && pastDate < oldest) continue;
    // items が空の記事（取り下げなど）は、重複しようがないので通す
    const items = parseObject(past?.content)?.items;
    const ids = Array.isArray(items) ? items.map((item) => match(POST_ID, item?.url)?.[1]) : [undefined];
    if (!pastDate || ids.includes(undefined)) {
      errors.push(`過去の記事（${pastDate ?? '日付不明'}）を読み取れず、重複を確認できない`);
    }
    for (const id of ids) seenIds.add(id);
  }

  const article = parseObject(content);
  if (!article) return [...errors, '記事を JSON のオブジェクトとして読み取れない'];

  if (article.date !== today) errors.push(`date が今日（${today}）ではない`);
  errors.push(...textErrors(article.title, 'title', 'title '));

  const items = Array.isArray(article.items) ? article.items : [];
  if (items.length < 1 || items.length > MAX_ITEMS) {
    errors.push(`items が1〜${MAX_ITEMS}件の配列ではない`);
  }
  items.slice(0, MAX_ITEMS).forEach((item, index) => {
    const label = `${index + 1}番目の話題の `;
    errors.push(...textErrors(item?.headline, 'headline', `${label}headline `), ...detailErrors(item, label));
    const headline = item?.headline;
    if (typeof headline === 'string' && !HEADLINE_ENDINGS.some((end) => headline.endsWith(end))) {
      errors.push(`${label}headline の終わりが「${HEADLINE_ENDINGS.join('」「')}」のどれでもない`);
    }
    if (!match(POST_URL, item?.url)) {
      errors.push(`${label}url が https://x.com/<ユーザー名>/status/<数字> の形ではない`);
    }
    const id = match(POST_ID, item?.url)?.[1];
    if (id && seenIds.has(id)) {
      errors.push(`${label}url が、同じ記事か直近${RECENT_DAYS}日の記事の投稿と重複している`);
    }
    if (id) seenIds.add(id);
  });

  return errors;
}

/**
 * レビューのコメントを読み取る。公開してよいのは result が 'pass' のときだけ。
 * @param {object} comment GitHub API の issue comment
 * @param {string} headSha PR の最新コミットの SHA
 * @returns {{result: 'pass' | 'fail' | 'invalid', reason: string}}
 */
export function readReview(comment, headSha) {
  const invalid = (reason) => ({ result: 'invalid', reason });
  const app = comment?.performed_via_github_app;

  if (comment?.user?.login !== REVIEWER_LOGIN) {
    return invalid('コメントした人がレビュー用アカウントではない');
  }
  if (app?.id !== REVIEW_APP.id || app?.slug !== REVIEW_APP.slug) {
    return invalid('レビュー用アプリを通したコメントではない');
  }
  // 書き込み権限があれば他人のコメントも編集できるので、編集されたものは信用しない
  const { created_at: created, updated_at: updated } = comment;
  if (!match(TIMESTAMP, created) || created !== updated) {
    return invalid('コメントが投稿後に編集されているか、編集の有無を確認できない');
  }
  const body = typeof comment.body === 'string' ? comment.body : '';
  const line = match(REVIEW_LINE, body.split(/\r?\n/, 1)[0]);
  if (!line) return invalid('1行目が決めた形ではない');
  if (line[2] !== headSha) return invalid('レビューした版が PR の最新ではない');

  return line[1] === 'PASS'
    ? { result: 'pass', reason: 'レビューに合格した' }
    : { result: 'fail', reason: 'レビューで不合格になった' };
}
