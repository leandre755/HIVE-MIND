import { describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';

const cjsRequire = createRequire(import.meta.url);
const { GREETING_MARKER, runGreeting } = cjsRequire(
  '../../../../.github/scripts/greet_newcomer.cjs',
);

const REPO = { owner: 'owner', repo: 'repo' };
const FORK = { id: 7, owner: { login: 'newcomer' } };
const NEWCOMER = { login: 'newcomer', type: 'User' };

interface GitHubState {
  pullRequests?: unknown[];
  contributions?: unknown[];
  comments?: unknown[];
}

function createGithub({ pullRequests = [], contributions = [], comments = [] }: GitHubState) {
  const pages = new Map([
    ['list', pullRequests],
    ['listForRepo', contributions],
    ['listComments', comments],
  ]);
  const createComment = jest.fn<(params: { issue_number: number; body: string }) => void>();
  const paginate = jest.fn(async (method: string, _params: unknown) => pages.get(method) ?? []);
  const rest = {
    pulls: { list: 'list' },
    issues: { listForRepo: 'listForRepo', listComments: 'listComments', createComment },
  };
  return { github: { paginate, rest }, createComment, paginate };
}

const issueContext = (user: unknown = NEWCOMER) => ({
  eventName: 'issues',
  repo: REPO,
  payload: { issue: { number: 10, user } },
});

const runContext = (headRepository: unknown = FORK) => ({
  eventName: 'workflow_run',
  repo: REPO,
  payload: {
    workflow_run: { head_repository: headRepository, head_branch: 'fix', head_sha: 'a1' },
  },
});

const pullRequest = (number: number, repoId = FORK.id, sha = 'a1') => ({
  number,
  user: NEWCOMER,
  head: { sha, repo: { id: repoId } },
});

describe('runGreeting', () => {
  it('greets a first issue, even when its author already opened a pull request', async () => {
    const { github, createComment } = createGithub({
      contributions: [{ number: 10 }, { number: 4, pull_request: {} }],
    });
    await runGreeting({ github, context: issueContext() });
    expect(createComment).toHaveBeenCalledTimes(1);
    const [{ issue_number: number, body }] = createComment.mock.calls[0];
    expect(number).toBe(10);
    expect(body).toContain(GREETING_MARKER);
    expect(body).toContain('your first issue');
  });

  it('greets a first pull request from a fork, whatever its state', async () => {
    const { github, createComment, paginate } = createGithub({
      pullRequests: [pullRequest(12)],
      contributions: [{ number: 12, pull_request: {} }, { number: 3 }],
    });
    await runGreeting({ github, context: runContext() });
    expect(paginate).toHaveBeenCalledWith(
      'list',
      expect.objectContaining({ head: 'newcomer:fix', state: 'all' }),
    );
    expect(createComment).toHaveBeenCalledTimes(1);
    expect(createComment.mock.calls[0][0].body).toContain('your first Pull Request');
  });

  it('ignores pull requests of another repository and older ones of the same branch', async () => {
    const { github, createComment } = createGithub({
      pullRequests: [pullRequest(12, 99), pullRequest(13, FORK.id, 'b2')],
    });
    await runGreeting({ github, context: runContext() });
    expect(createComment).not.toHaveBeenCalled();
  });

  it('does not greet the same pull request twice', async () => {
    const greeting = { user: { login: 'github-actions[bot]' }, body: `${GREETING_MARKER}\nHi` };
    const { github, createComment } = createGithub({
      pullRequests: [pullRequest(12)],
      comments: [greeting],
    });
    await runGreeting({ github, context: runContext() });
    expect(createComment).not.toHaveBeenCalled();
  });

  it('is not silenced by a marker copied by someone else', async () => {
    const { github, createComment } = createGithub({
      comments: [{ user: NEWCOMER, body: GREETING_MARKER }, { user: null }],
    });
    await runGreeting({ github, context: issueContext() });
    expect(createComment).toHaveBeenCalledTimes(1);
  });

  it('stays quiet for a returning contributor', async () => {
    const { github, createComment } = createGithub({ contributions: [{ number: 2 }] });
    await runGreeting({ github, context: issueContext() });
    expect(createComment).not.toHaveBeenCalled();
  });

  it.each([
    ['a bot', issueContext({ login: 'dependabot[bot]', type: 'Bot' })],
    ['a deleted account', issueContext(null)],
    ['a deleted fork', runContext(null)],
  ])('stays quiet for %s', async (_case, context) => {
    const { github, createComment, paginate } = createGithub({});
    await runGreeting({ github, context });
    expect(paginate).not.toHaveBeenCalled();
    expect(createComment).not.toHaveBeenCalled();
  });
});
