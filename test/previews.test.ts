import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const { cleanup, comment, currentPreview } = createRequire(import.meta.url)('../.github/scripts/previews.cjs');
const repo = { owner: 'Campus', repo: 'naksha' };
const run = { head_sha: 'abcdef123', head_repository: { id: 7 }, head_branch: 'fix' };

function fixture() {
  const open = new Set([31]);
  const entries = ['pr-3', 'pr-30', 'pr-31', 'pr-03', 'pr-3-old', 'assets'].map(path => ({ path, type: 'tree' }));
  entries.push({ path: 'pr-4', type: 'blob' });
  const updates: { comment_id: number; body: string }[] = [];
  const commits: string[][] = [];
  let removed: string[] = [];
  const github = {
    rest: {
      repos: {
        getBranch: () => ({ data: { commit: { sha: 'head', commit: { tree: { sha: 'root' } } } } }),
      },
      pulls: {
        get: ({ pull_number }: { pull_number: number }) => ({
          data: {
            state: open.has(pull_number) ? 'open' : 'closed',
            head: { sha: run.head_sha, repo: run.head_repository, ref: run.head_branch },
          },
        }),
      },
      git: {
        getTree: () => ({ data: { tree: entries } }),
        createTree({ base_tree, tree }: { base_tree: string; tree: { path: string; sha: string | null }[] }) {
          assert.equal(base_tree, 'root');
          removed = tree.map(entry => {
            assert.equal(entry.sha, null);
            return entry.path;
          });
          return { data: { sha: 'new-tree' } };
        },
        createCommit: () => ({ data: { sha: 'new-head' } }),
        updateRef(args: object) {
          assert.deepEqual(args, { ...repo, ref: 'heads/gh-pages', sha: 'new-head', force: false });
          commits.push(removed);
        },
      },
      issues: {
        listComments() {},
        updateComment({ comment_id, body }: { comment_id: number; body: string }) {
          updates.push({ comment_id, body });
        },
      },
    },
    paginate: (_endpoint: unknown, { issue_number }: { issue_number: number }) => [
      { id: 99, user: { login: 'visitor' }, body: '<!-- naksha-preview -->' },
      { id: issue_number, user: { login: 'github-actions[bot]' }, body: '<!-- naksha-preview -->' },
    ],
  };
  return { github, open, commits, updates };
}

test('closing or merging #3 removes only pr-3 and replaces the bot link', async () => {
  const { github, commits, updates } = fixture();
  await cleanup(github, repo, 3);
  assert.deepEqual(commits, [['pr-3']]);
  assert.deepEqual(updates.map(c => c.comment_id), [3]);
  assert.match(updates[0]!.body, /Preview removed/);
  assert.doesNotMatch(updates[0]!.body, /https:/);
});

test('a sweep batches closed previews and leaves open and unrelated entries alone', async () => {
  const { github, commits, updates } = fixture();
  await cleanup(github, repo);
  assert.deepEqual(commits, [['pr-3', 'pr-30']]);
  assert.deepEqual(updates.map(c => c.comment_id), [3, 30]);
});

test('cleanup is safe before the first deployment and reports unexpected API failures', async () => {
  const { github, commits, updates } = fixture();
  github.rest.repos.getBranch = () => { throw Object.assign(new Error('Not found'), { status: 404 }); };
  await cleanup(github, repo, 3);
  github.rest.repos.getBranch = () => { throw new Error('Unavailable'); };
  await assert.rejects(cleanup(github, repo), /Unavailable/);
  assert.deepEqual(commits, []);
  assert.deepEqual(updates, []);
});

test('a rejected branch update leaves the preview comment intact', async () => {
  const { github, updates } = fixture();
  github.rest.git.updateRef = () => { throw new Error('Not a fast-forward'); };
  await assert.rejects(cleanup(github, repo, 3), /Not a fast-forward/);
  assert.deepEqual(updates, []);
});

test('a late build cannot restore a closed preview and a delayed close respects a reopen', async () => {
  const { github, open, commits, updates } = fixture();
  assert.equal(await currentPreview(github, repo, run, '3'), false);
  open.add(3);
  await cleanup(github, repo, 3);
  assert.deepEqual(commits, []);
  assert.equal(await currentPreview(github, repo, run, '3'), true);
  await comment(github, repo, 3, run.head_sha);
  assert.match(updates[0]!.body, /https:\/\/campus.github.io\/naksha\/pr-3\//);
});

test('rejects invalid numbers, superseded builds and other forks or branches', async () => {
  const { github } = fixture();
  for (const number of ['../31', '031', '0', '31\n30']) {
    await assert.rejects(currentPreview(github, repo, run, number), /Invalid preview/);
  }
  for (const mismatch of [{ head_sha: 'old' }, { head_repository: { id: 8 } }, { head_branch: 'other' }]) {
    assert.equal(await currentPreview(github, repo, { ...run, ...mismatch }, '31'), false);
  }
});

test('both preview writes and site publications queue concurrent runs', () => {
  for (const name of ['preview-deploy', 'pages']) {
    const workflow = readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8');
    assert.match(workflow, /^  queue: max$/m);
    assert.doesNotMatch(workflow, /cancel-in-progress: true/);
  }
});
