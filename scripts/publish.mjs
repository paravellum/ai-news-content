// 記事の PR を確かめ、合格ならマージして Slack に投稿する。publish.yml から動かす。
// PR の中身は実行せず、データとして読むだけにする。
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { setTimeout as defaultSleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { checkArticle, readReview } from './check.mjs';
import { BOT_LOGIN, POSTED_LABEL, SafeError, checkWebhook, githubApi, listAll, postArticle, publishMode, retry, run, sendSlack, tokyoDate } from './post-slack.mjs';

// check.mjs と同じ値
const REVIEWER_LOGIN = 'tanno-shota';
const REVIEW_APP_ID = 1144995;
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

// 読んでいる途中でコメントが消えるとページがずれ、読み飛ばすことがある。2ページ以上なら2回読んで比べる
async function listComments(gh, prNumber) {
  const read = () => listAll(gh, `/issues/${prNumber}/comments`); // 古い順に届く
  const comments = await read();
  const ids = (list) => list.map((comment) => comment.id).join();
  if (comments.length >= 100 && ids(await read()) !== ids(comments)) {
    throw new SafeError('コメントを読んでいる間に、一覧が変わった');
  }
  return comments;
}

/** 正式なレビューのうち、いちばん新しいもの。なければ undefined */
export async function latestReview(gh, prNumber, headSha) {
  const reviews = (await listComments(gh, prNumber))
    .map((comment) => ({
      id: comment.id,
      body: comment.body,
      result: readReview(comment, headSha).result,
      // 日時は秒までなので、投稿と同じ秒の書き換えは日時ではわからない。レビュー用アプリのコメントはすべて残して比べる。
      // ほかのアプリのコメントは除く。アプリの情報がなくて編集されたものは、書き換えで消えたのかもしれないので残す
      byReviewer:
        comment.user?.login === REVIEWER_LOGIN &&
        (comment.performed_via_github_app
          ? comment.performed_via_github_app.id === REVIEW_APP_ID
          : comment.created_at !== comment.updated_at),
    }))
    .filter((review) => review.byReviewer);
  // いちばん新しいものが無効なら、書き換えられた FAIL かもしれないので、古い PASS を生き返らせない
  const latest = reviews.at(-1);
  return latest?.result === 'invalid' ? undefined : latest;
}

const isTarget = (pr) =>
  pr.state === 'open' &&
  pr.user?.login === BOT_LOGIN &&
  pr.base.ref === 'main' &&
  pr.head.repo?.full_name === pr.base.repo.full_name;

/** レビューのコメントで起動したとき。trigger はそのコメント、articles は main の mainSha の時点の記事 */
export async function publish({ gh, prNumber, trigger, mode, articles, mainSha, webhookUrl, runUrl, now = new Date(), sleep = defaultSleep, ...rest }) {
  const pr = await gh('GET', `/pulls/${prNumber}`);
  const { sha } = pr.head;
  const setStatus = (state, description, target = sha) =>
    gh('POST', `/statuses/${target}`, {
      state,
      context: STATUS,
      description: [...description].slice(0, 140).join(''), // GitHub の上限
      target_url: runUrl,
    });

  // main に入っていない版に success があるのは、前の実行が取り消しに失敗したときだけ。残すと Bot が自分でマージできる。
  // 版はコメントに書かれた SHA で決める。PR が閉じたり更新されたりしたあとでも、失敗した実行を Re-run すれば取り消せる
  const reviewed = /^AI-NEWS-REVIEW: (?:PASS|FAIL) ([0-9a-f]{40})/.exec(trigger.body)?.[1];
  if (reviewed && pr.user?.login === BOT_LOGIN && !(pr.merged && pr.base.ref === 'main')) {
    const statuses = await gh('GET', `/commits/${reviewed}/statuses?per_page=100`); // 新しい順に届く
    if (statuses.find((status) => status.context === STATUS)?.state === 'success') {
      await retry(() => setStatus('error', '前の実行で残った success を取り消した', reviewed), sleep);
    }
  }
  if (!isTarget(pr)) return console.log('対象の PR ではないので、何もしない');

  // 起動したコメント自身が、書き換えられずに最新の PASS のままのときだけ進む。
  // FAIL が消されても古い PASS では公開しない（番号で見分ける）。FAIL が PASS に書き換えられても公開しない（文で見分ける）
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
  let content = null;
  if (files.length === 1 && files[0].status === 'added') {
    const [{ filename, sha: blobSha }] = files;
    // シンボリックリンクなどは、チェックした中身と main で読める中身が変わるので、通常のファイルだけを読む
    const { tree } = await gh('GET', `/git/trees/${sha}?recursive=1`);
    if (tree.some((entry) => entry.path === filename && entry.mode === '100644' && entry.sha === blobSha)) {
      content = Buffer.from((await gh('GET', `/git/blobs/${blobSha}`)).content, 'base64').toString('utf8');
    }
  }
  const errors = checkArticle({ author: pr.user.login, files, content, recentArticles: articles, now });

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
  // success は PR ではなくコミットに付く。main 以外にマージされたときも取り消せるように、マージ先まで確かめる
  const isMerged = async () => {
    const latest = await gh('GET', `/pulls/${prNumber}`);
    return latest.merged && latest.head.sha === sha && latest.base.ref === 'main';
  };
  for (let attempt = 1; ; attempt++) {
    await confirm();
    try {
      await setStatus('success', '機械チェックとレビューに合格');
      await gh('PUT', `/pulls/${prNumber}/merge`, { sha });
      if (await isMerged()) break;
      throw new SafeError('main へのマージを確認できない');
    } catch (error) {
      // 返事が届かなかっただけで、マージは済んでいることがある
      if (await isMerged().catch(() => false)) break;
      // 待つ間も success を残さない。記事の違反（failure）と区別するため error にする
      try {
        await retry(() => setStatus('error', '合格したが、マージできなかった'), sleep);
      } catch {
        const text =
          `🚨 PR ${prNumber} の合格の印（${STATUS} の success）を、取り消せたか確認できません。` +
          `PR を閉じて、GitHub の障害が直ったら、この実行を Re-run してください\n${runUrl}`;
        await sendSlack(webhookUrl, text, rest.fetch).catch(() => {}); // 送れなくても、下のエラーで失敗として終わる
        throw new SafeError(`${STATUS} の success を取り消せたか確認できない。PR を閉じ、あとでこの実行を Re-run すること`);
      }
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
