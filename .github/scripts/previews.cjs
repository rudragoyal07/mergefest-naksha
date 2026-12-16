const marker = '<!-- naksha-preview -->';

async function currentPreview(github, repo, run, number) {
  if (!/^[1-9]\d*$/.test(number) || !Number.isSafeInteger(Number(number))) {
    throw new Error('Invalid preview PR number');
  }
  const { data: pr } = await github.rest.pulls.get({ ...repo, pull_number: Number(number) });
  return pr.state === 'open' &&
    pr.head.sha === run.head_sha &&
    pr.head.ref === run.head_branch &&
    pr.head.repo !== null && pr.head.repo.id === run.head_repository?.id;
}

async function comment(github, repo, number, sha) {
  const { issues } = github.rest;
  const comments = await github.paginate(issues.listComments, { ...repo, issue_number: number });
  const existing = comments.find(c => c.user?.login === 'github-actions[bot]' && c.body?.includes(marker));
  const url = `https://${repo.owner.toLowerCase()}.github.io/${repo.repo}/pr-${number}/`;
  const body = sha
    ? `${marker}\n**Preview:** ${url}\n\nBuilt from ${sha.slice(0, 7)}. It can take a minute or two to appear.`
    : `${marker}\n**Preview removed.** Reopening this pull request will build a new preview.`;
  if (existing) {
    await issues.updateComment({ ...repo, comment_id: existing.id, body });
  } else if (sha) {
    await issues.createComment({ ...repo, issue_number: number, body });
  }
}

async function cleanup(github, repo, number) {
  const { git, pulls, repos } = github.rest;
  let head;
  try {
    const { data } = await repos.getBranch({ ...repo, branch: 'gh-pages' });
    head = data.commit;
  } catch (error) {
    if (error.status === 404) return;
    throw error;
  }

  const base = head.commit.tree.sha;
  const { data } = await git.getTree({ ...repo, tree_sha: base });
  const closed = [];
  for (const entry of data.tree) {
    if (entry.type !== 'tree' || !/^pr-[1-9]\d*$/.test(entry.path)) continue;
    const id = Number(entry.path.slice(3));
    if (!Number.isSafeInteger(id) || (number !== undefined && number !== id)) continue;
    try {
      const { data: pr } = await pulls.get({ ...repo, pull_number: id });
      if (pr.state === 'closed') closed.push(id);
    } catch (error) {
      if (error.status !== 404) throw error;
    }
  }
  if (!closed.length) return;

  const { data: tree } = await git.createTree({
    ...repo, base_tree: base,
    tree: closed.map(id => ({ path: `pr-${id}`, mode: '040000', type: 'tree', sha: null })),
  });
  const { data: commit } = await git.createCommit({
    ...repo, message: 'Remove closed PR previews', tree: tree.sha, parents: [head.sha],
  });
  await git.updateRef({ ...repo, ref: 'heads/gh-pages', sha: commit.sha, force: false });
  for (const id of closed) await comment(github, repo, id);
}

module.exports = { currentPreview, comment, cleanup };
