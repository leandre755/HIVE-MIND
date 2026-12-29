'use strict';

const GREETING_MARKER = '<!-- hive-mind:greeting:v1 -->';

const ISSUE_MESSAGE = `Thank you for opening your first issue in this project! 👋

To help us investigate or discuss your request efficiently, please make sure you have provided:
- A clear description of the bug or feature request.
- Reproduction steps, environment details, or error logs (if applicable).

Our maintainers will review this as soon as possible. Thank you for taking the time to help improve the project!`;

const PULL_REQUEST_MESSAGE = `Thanks for opening your first Pull Request in this repository! 🎉

We appreciate your contribution. Before a maintainer reviews your code, please ensure you have:
- [ ] Followed the contribution guidelines (\`CONTRIBUTING.md\`).
- [ ] Tested your changes locally and ensured all tests pass.
- [ ] Updated any relevant documentation.

A team member will take a look shortly. Feel free to leave a comment if you have any questions or need guidance during the review process!`;

/** Pull requests checked by the triggering workflow run, even if they were closed meanwhile. */
async function findPullRequests({ github, context }) {
  const {
    head_repository: headRepository,
    head_branch: headBranch,
    head_sha: headSha,
  } = context.payload.workflow_run;
  if (!headRepository || !headBranch) return [];

  const pullRequests = await github.paginate(github.rest.pulls.list, {
    ...context.repo,
    state: 'all',
    head: `${headRepository.owner.login}:${headBranch}`,
    per_page: 100,
  });
  // The commit tells this pull request from older ones that used the same branch name. GitHub also
  // ignores a `head` filter it cannot parse and then returns every pull request.
  return pullRequests.filter(
    ({ head }) => head.sha === headSha && head.repo?.id === headRepository.id,
  );
}

async function isFirstContribution({ github, context, number, author, isPullRequest }) {
  const contributions = await github.paginate(github.rest.issues.listForRepo, {
    ...context.repo,
    creator: author,
    state: 'all',
    per_page: 100,
  });
  return !contributions.some(
    (item) => Boolean(item.pull_request) === isPullRequest && item.number < number,
  );
}

async function isAlreadyGreeted({ github, context, number }) {
  const comments = await github.paginate(github.rest.issues.listComments, {
    ...context.repo,
    issue_number: number,
    per_page: 100,
  });
  return comments.some(
    ({ user, body }) => user?.login === 'github-actions[bot]' && body?.includes(GREETING_MARKER),
  );
}

async function greet({ github, context, item, isPullRequest }) {
  const { number, user } = item;
  if (!user || user.type === 'Bot') return;

  const target = { github, context, number, author: user.login, isPullRequest };
  if (!(await isFirstContribution(target)) || (await isAlreadyGreeted(target))) return;

  const message = isPullRequest ? PULL_REQUEST_MESSAGE : ISSUE_MESSAGE;
  await github.rest.issues.createComment({
    ...context.repo,
    issue_number: number,
    body: `${GREETING_MARKER}\n${message}`,
  });
}

/** Greets the author of a first issue or a first pull request, once. */
async function runGreeting({ github, context }) {
  if (context.eventName === 'issues') {
    await greet({ github, context, item: context.payload.issue, isPullRequest: false });
    return;
  }
  for (const item of await findPullRequests({ github, context })) {
    await greet({ github, context, item, isPullRequest: true });
  }
}

module.exports = { GREETING_MARKER, runGreeting };
