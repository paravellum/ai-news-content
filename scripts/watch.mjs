// 今日の記事がまだ Slack に投稿されていなければ、理由を1つ選んで知らせる。watch.yml から動かす。
import { fileURLToPath } from 'node:url';
import { BOT_LOGIN, POSTED_LABEL, githubApi, publishMode, run, sendSlack, shortDate, tokyoDate } from './post-slack.mjs';
import { findArticlePr, latestReview, readArticles } from './publish.mjs';

export const LAST_CRON = '47 3 * * *'; // 日本時間 12:47。watch.yml と同じ値

async function findReason(gh, today, onMain, prs, issues) {
  if (onMain) return '公開後の投稿に失敗（Slack に出ていないことを確かめてから、publish.yml を日付指定で手動実行してください）';

  // 話題なしのあとに PR を出し直していれば、PR のほうを見る
  const latest = prs[0]; // 新しい順に届く
  const noNews = issues.some(
    (issue) => issue.title === `no-news ${today}` && (issue.state === 'open' || !latest || issue.created_at > latest.created_at),
  );
  if (noNews) return '話題なし（使える話題が見つかりませんでした）';
  if (!latest) return 'Bot が動いていない（今日の PR も、話題なしの報告もありません）';

  const { head } = await gh('GET', `/pulls/${latest.number}`);
  const review = await latestReview(gh, latest.number, head.sha);
  if (!review) return 'レビューが来ていない';
  if (review === 'fail') return 'レビュー不合格';

  const statuses = await gh('GET', `/commits/${head.sha}/statuses?per_page=100`); // 新しい順に届く
  const check = statuses.find((status) => status.context === 'article-check' && status.creator?.login === 'github-actions[bot]');
  if (check?.state === 'failure') return '機械チェック不合格';
  return 'レビューは合格したが、公開の処理が終わっていない（publish.yml の実行結果を確認してください）';
}

/** 知らせる文を返す。知らせなくてよければ null */
export async function watchMessage({ gh, repo, mode, cron, articles, now = new Date() }) {
  if (publishMode(mode) === 'off') return null;
  const today = tokyoDate(now);
  // PR も Issue として届く。Bot が作ったものだけを新しい順に受け取る
  const recent = await gh('GET', `/issues?creator=${BOT_LOGIN}&state=all&sort=created&direction=desc&per_page=100`);
  const mine = recent.filter((issue) => issue.user?.login === BOT_LOGIN && tokyoDate(issue.created_at) === today);
  const prs = mine.filter((issue) => issue.pull_request);
  const onMain = articles.some((article) => article.filename === `articles/${today}.json`);

  // 印を見るのは、実際にマージされた PR だけ。main に記事がなくても、投稿後に取り下げた日は知らせない
  const published = onMain ? [await findArticlePr(gh, today)] : prs.filter((pr) => pr.pull_request.merged_at);
  if (published.some((pr) => pr?.labels.some((label) => label.name === POSTED_LABEL))) return null;

  const reason = await findReason(gh, today, onMain, prs, mine.filter((issue) => !issue.pull_request));
  return [
    `⚠️ 今日のAIの話題（${shortDate(today)}）は、まだ投稿されていません`,
    `理由：${reason}`,
    ...(prs[0] ? [`PR：https://github.com/${repo}/pull/${prs[0].number}`] : []),
    ...(cron === LAST_CRON ? ['今日の投稿はお休みになります'] : []),
  ].join('\n');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await run(async () => {
    const { env } = process;
    const repo = env.GITHUB_REPOSITORY;
    const gh = githubApi({ token: env.GITHUB_TOKEN, repo });
    const text = await watchMessage({ gh, repo, mode: env.PUBLISH_MODE, cron: env.CRON, articles: readArticles() });
    if (!text) return console.log('知らせることはない');
    await sendSlack(env.SLACK_WEBHOOK_URL, text);
    console.log('まだ投稿されていないことを知らせた');
  });
}
