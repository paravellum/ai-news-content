// 記事の PR を確かめ、合格ならマージして Slack に投稿する。publish.yml から動かす。
// PR の中身は実行せず、データとして読むだけにする。
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { setTimeout as defaultSleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { checkArticle, readReview } from './check.mjs';
import { BOT_LOGIN, POSTED_LABEL, SafeError, checkWebhook, githubApi, listAll, postArticle, publishMode, retry, run, tokyoDate } from './post-slack.mjs';

const REVIEWER_LOGIN = 'tanno-shota'; // check.mjs と同じ値
const STATUS = 'article-check';
const articlePath = (date) => `articles/${date}.json`;

/** main にある記事。ワークフローが直前にチェックアウトした最新の main から読む */
export function readArticles(root = new URL('../', import.meta.url)) {
  let names;
  try {
    names = readdirSync(new URL('articles/', root));
  } catch (error) {
    if (error.code === 'ENOENT') return []; // まだ1つも記事がない
    throw error;
  }
  return names
    .filter((name) => name.endsWith('.json'))
    .map((name) => ({ filename: `articles/${name}`, content: readFileSync(new URL(`articles/${name}`, root), 'utf8') }));
}

/** 正式なレビューのうち、いちばん新しいもの。なければ undefined */
export async function latestReview(gh, prNumber, headSha) {
  const comments = await listAll(gh, `/issues/${prNumber}/comments`); // 古い順に届く
  const reviews = comments
    .map((comment) => ({
      id: comment.id,
      body: comment.body,
      result: readReview(comment, headSha).result,
      edited: comment.user?.login === REVIEWER_LOGIN && comment.created_at !== comment.updated_at,
    }))
    .filter((review) => review.edited || review.result !== 'invalid');
  // 新しい FAIL が書き換えられて無効になったときに、古い PASS を生き返らせない
  return reviews.at(-1)?.edited ? undefined : reviews.at(-1);
}

const isTarget = (pr) =>
  pr.state === 'open' &&
  pr.user?.login === BOT_LOGIN &&
  pr.base.ref === 'main' &&
  pr.head.repo?.full_name === pr.base.repo.full_name;

/** レビューのコメントで起動したとき。trigger はそのコメント、articles は main の mainSha の時点の記事 */
export async function publish({ gh, prNumber, trigger, mode, articles, mainSha, webhookUrl, runUrl, now = new Date(), sleep = defaultSleep, ...rest }) {
  const pr = await gh('GET', `/pulls/${prNumber}`);
  if (!isTarget(pr)) return console.log('対象の PR ではないので、何もしない');
  const { sha } = pr.head;

  // 起動したコメント自身が最新の PASS のときだけ進む。FAIL で起動したあとに FAIL が消されても、古い PASS では公開しない
  const isApproved = async () => {
    const review = await latestReview(gh, prNumber, sha);
    return review?.result === 'pass' && review.id === trigger.id && review.body === trigger.body;
  };
  if (!(await isApproved())) return console.log('起動したコメントが、最新の版への正式な合格ではないので、公開しない');

  const date = tokyoDate(now);
  if (articles.some((article) => article.filename === articlePath(date))) {
    return console.log('今日の記事はもう main にあるので、公開しない');
  }

  // 途中で PR が更新されてもずれないように、ファイルの一覧も中身も SHA を指定して読む
  const { files = [] } = await gh('GET', `/compare/${mainSha}...${sha}`);
  const blob = files.length === 1 && files[0].status === 'added' ? await gh('GET', `/git/blobs/${files[0].sha}`) : null;
  const content = blob && Buffer.from(blob.content, 'base64').toString('utf8');
  const errors = checkArticle({ author: pr.user.login, files, content, recentArticles: articles, now });
  // シンボリックリンクなどは、チェックした中身と main で読める中身が変わる
  const { tree } = await gh('GET', `/git/trees/${sha}?recursive=1`);
  if (blob && !tree.some((entry) => entry.path === files[0].filename && entry.mode === '100644' && entry.sha === files[0].sha)) {
    errors.push('記事が通常のファイルではない');
  }

  const setStatus = (state, description) =>
    gh('POST', `/statuses/${sha}`, {
      state,
      context: STATUS,
      description: [...description].slice(0, 140).join(''), // GitHub の上限
      target_url: runUrl,
    });

  if (errors.length) {
    console.log(`機械チェックで不合格：\n${errors.join('\n')}`);
    return setStatus('failure', errors.join('／'));
  }
  // success を付けると Bot が自分でマージできるので、公開すると決まるまで付けない
  if (publishMode(mode) === 'off') return console.log('合格したが、PUBLISH_MODE が off なので公開しない');
  checkWebhook(webhookUrl);

  // 確認している間に FAIL が届く、PR や main が変わる、のどれかがあれば公開しない
  const confirm = async () => {
    const latest = await gh('GET', `/pulls/${prNumber}`);
    const main = await gh('GET', '/git/ref/heads/main');
    const same = isTarget(latest) && latest.head.sha === sha && main.object.sha === mainSha;
    if (!same || !(await isApproved())) throw new SafeError('確認している間に状況が変わったので、公開しない');
    // 先に印が付いていると、投稿も見張りも止まってしまう
    if (latest.labels.some((label) => label.name === POSTED_LABEL)) throw new SafeError(`公開の前から ${POSTED_LABEL} が付いている`);
  };
  for (let attempt = 1; ; attempt++) {
    await confirm();
    try {
      await setStatus('success', '機械チェックとレビューに合格');
      await gh('PUT', `/pulls/${prNumber}/merge`, { sha });
      break;
    } catch (error) {
      // 返事が届かなかっただけで、マージは済んでいることがある
      const latest = await gh('GET', `/pulls/${prNumber}`).catch(() => null);
      if (latest?.merged && latest.head.sha === sha) break;
      // 待つ間も success を残さない。記事の違反（failure）と区別するため error にする
      await retry(() => setStatus('error', '合格したが、マージできなかった'), sleep);
      if (attempt === 3) throw error;
      await sleep(5000);
    }
  }
  console.log('マージした');
  await postArticle({ gh, webhookUrl, date, content, prNumber, sleep, ...rest });
}

/** その日の記事を出した Bot の PR。記事をあとから人が直していても、もとの PR までさかのぼる */
export async function findArticlePr(gh, date) {
  for (const commit of await gh('GET', `/commits?sha=main&path=${articlePath(date)}&per_page=100`)) {
    const prs = await gh('GET', `/commits/${commit.sha}/pulls`);
    const pr = prs.find(({ merged_at, base, user }) => merged_at && base.ref === 'main' && user?.login === BOT_LOGIN);
    if (pr) return pr;
  }
}

/** 日付を指定して手動で動かしたとき。main にある記事の確認と投稿だけをやり直す */
export async function repost({ gh, date, mode, articles, ...rest }) {
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(`${date}T00:00:00Z`) : new Date(NaN);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new SafeError('日付が YYYY-MM-DD の形ではない');
  }
  if (publishMode(mode) === 'off') return console.log('PUBLISH_MODE が off なので投稿しない');

  const file = articles.find((article) => article.filename === articlePath(date));
  if (!file) throw new SafeError('その日の記事が main にない');
  const pr = await findArticlePr(gh, date);
  if (!pr) throw new SafeError('その日の記事を出した Bot の PR が見つからない');
  await postArticle({ gh, date, content: file.content, prNumber: pr.number, ...rest });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await run(() => {
    const { env } = process;
    // 環境変数で渡すと実行ログに表示されるので、番号と日付はイベントのファイルから読む
    const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
    const shared = {
      gh: githubApi({ token: env.GITHUB_TOKEN, repo: env.GITHUB_REPOSITORY }),
      mode: env.PUBLISH_MODE,
      articles: readArticles(),
      webhookUrl: env.SLACK_WEBHOOK_URL,
    };
    if (env.GITHUB_EVENT_NAME === 'workflow_dispatch') return repost({ ...shared, date: event.inputs.date });
    const runUrl = `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
    const mainSha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    return publish({ ...shared, prNumber: event.issue.number, trigger: event.comment, mainSha, runUrl });
  });
}
