// 実行: node --test scripts/check.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkArticle, readReview } from './check.mjs';

const NOW = new Date('2027-01-12T00:00:00Z'); // 日本時間 1/12 9:00
const SHA = 'a1b2c3d4e5'.repeat(4);

const item = (id, over = {}) => ({
  headline: '新しいAIモデルが出たと話題',
  why: '前のモデルより速いため',
  reaction: '期待する声と、値段を気にする声がある',
  url: `https://x.com/example/status/${id}`,
  ...over,
});
const article = (over = {}) =>
  JSON.stringify({ date: '2027-01-12', title: '今日のAIの話題', items: [item(101), item(102), item(103)], ...over });
const past = (date, id) => ({ filename: `articles/${date}.json`, content: JSON.stringify({ items: [item(id)] }) });
const pr = (over = {}) => ({
  author: 'paravellum-bot',
  files: [{ filename: 'articles/2027-01-12.json', status: 'added' }],
  content: article(),
  recentArticles: [past('2027-01-11', 999)],
  now: NOW,
  ...over,
});
const withItem = (over) => pr({ content: article({ items: [item(101, over)] }) });

// ねらった理由の1つだけで不合格になることを確かめる
const rejects = (input, reason) => {
  const errors = checkArticle(input);
  assert.equal(errors.length, 1, JSON.stringify(errors));
  assert.match(errors[0], reason);
};

test('正しい記事は合格', () => {
  assert.deepEqual(checkArticle(pr()), []);
});

test('Bot 以外の PR、1ファイルの追加以外、日付違いは不合格', () => {
  const [file] = pr().files;
  rejects(pr({ author: 'someone' }), /作成者/);
  rejects(pr({ files: [{ ...file, status: 'modified' }] }), /追加だけ/);
  rejects(pr({ files: [file, { filename: 'scripts/check.mjs', status: 'added' }] }), /追加だけ/);
  rejects(pr({ files: [{ ...file, filename: 'scripts/check.mjs' }] }), /追加だけ/);
  rejects(pr({ files: [{ ...file, filename: 'articles/2027-01-11.json' }] }), /ファイル名の日付/);
  rejects(pr({ content: article({ date: '2027-01-11' }) }), /date/);
  assert.notDeepEqual(checkArticle(pr({ now: new Date('2027-01-12T15:00:00Z') })), []); // 日本時間では 1/13
});

test('項目の不足、件数、文字数の違反は不合格', () => {
  rejects(pr({ content: '{' }), /読み取れない/);
  rejects(pr({ content: [article()] }), /読み取れない/);
  rejects(pr({ content: article({ title: '' }) }), /title が空/);
  rejects(withItem({ why: null }), /why が空/);
  rejects(withItem({ reaction: '　' }), /reaction が空/);
  rejects(pr({ content: article({ items: [] }) }), /1〜5件/);
  rejects(pr({ content: article({ items: [1, 2, 3, 4, 5, 6].map((id) => item(id)) }) }), /1〜5件/);
  rejects(pr({ content: article({ title: 'あ'.repeat(41) }) }), /40文字/);
  rejects(withItem({ headline: `${'あ'.repeat(58)}と話題` }), /60文字/);
  rejects(withItem({ why: 'あ'.repeat(201) }), /200文字/);
  rejects(withItem({ reaction: 'あ'.repeat(201) }), /200文字/);
});

test('見出しの終わりと禁止語の違反は不合格', () => {
  rejects(withItem({ headline: '新しいAIモデルが出た' }), /終わり/);
  for (const word of ['株価', '逮捕', '疑惑', '治る']) rejects(withItem({ why: `${word}の話` }), /禁止語/);
  rejects(pr({ content: article({ title: '株価の話題' }) }), /禁止語/);
  rejects(withItem({ headline: '逮捕と話題' }), /禁止語/);
  rejects(withItem({ reaction: '株\u200b 価の話' }), /禁止語/);
});

test('X の投稿 URL 以外は不合格', () => {
  for (const url of [
    'http://x.com/a/status/1',
    'https://x.com.example.com/a/status/1',
    'https://user@x.com/a/status/1',
    'https://x.com:443/a/status/1',
    'https://x.com/a/status/1?s=20',
    'https://x.com/a',
  ]) rejects(withItem({ url }), /の形ではない/);
});

test('直近14日か同じ記事の中に同じ投稿があれば不合格', () => {
  const url = 'https://x.com/other/status/101'; // ユーザー名が違っても同じ投稿
  rejects(pr({ recentArticles: [past('2027-01-11', 101)] }), /重複/);
  rejects(pr({ recentArticles: [past('2026-12-29', 101)] }), /重複/); // 14日前
  assert.deepEqual(checkArticle(pr({ recentArticles: [past('2026-12-28', 101)] })), []); // 15日前
  rejects(pr({ content: article({ items: [item(101), item(102, { url })] }) }), /重複/);
  rejects(pr({ recentArticles: undefined }), /受け取れて/);
  rejects(pr({ recentArticles: [past('2027-01-11', '101?s=20')] }), /重複/);
  rejects(pr({ recentArticles: [past('2027-01-11', '102/../101')] }), /読み取れず/);
  rejects(pr({ recentArticles: [{ ...past('2027-01-11', 1), content: '{' }] }), /読み取れず/);
  const started = Date.now();
  rejects(withItem({ url: `https://x.com/a/status/${'0'.repeat(100_000)}x` }), /の形ではない/);
  assert.ok(Date.now() - started < 1000); // 長い URL で固まらない
  const empty = { filename: 'articles/2027-01-11.json', content: '{"items":[]}' };
  assert.deepEqual(checkArticle(pr({ recentArticles: [empty] })), []); // 取り下げた日で止まらない
});

test('レビューは決めた形・人・アプリ・SHA で、編集されていないときだけ有効', () => {
  const comment = (over = {}) => ({
    body: `AI-NEWS-REVIEW: PASS ${SHA}\n補足`,
    user: { login: 'tanno-shota' },
    performed_via_github_app: { id: 1144995, slug: 'chatgpt-codex-connector' },
    created_at: '2027-01-12T00:00:00Z',
    updated_at: '2027-01-12T00:00:00Z',
    ...over,
  });
  const result = (over, sha = SHA) => readReview(comment(over), sha).result;

  assert.equal(result(), 'pass');
  assert.equal(result({ body: `AI-NEWS-REVIEW: FAIL ${SHA}\n1番目が断定` }), 'fail');

  assert.equal(result({ body: `補足\nAI-NEWS-REVIEW: PASS ${SHA}` }), 'invalid');
  assert.equal(result({ user: { login: 'paravellum-bot' } }), 'invalid');
  assert.equal(result({ performed_via_github_app: null }), 'invalid');
  assert.equal(result({ performed_via_github_app: { id: 1, slug: 'chatgpt-codex-connector' } }), 'invalid');
  assert.equal(result({ performed_via_github_app: { id: 1144995, slug: 'other' } }), 'invalid');
  assert.equal(result({ updated_at: '2027-01-12T00:01:00Z' }), 'invalid');
  for (const time of ['', '0', '2027-01-12', undefined]) {
    assert.equal(result({ created_at: time, updated_at: time }), 'invalid');
  }
  assert.equal(result({}, 'f'.repeat(40)), 'invalid');
  assert.equal(readReview(null, SHA).result, 'invalid');
});
