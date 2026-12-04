/**
 * The attribution policy has a content half (commit messages, added lines) and
 * an identity half: every commit is stamped with an author and committer
 * address, and a client whose user.email holds a typo (dhunter@inotel.us)
 * would put a stranger's address on every commit it makes. No message or diff
 * rule can see that, so both places that gate a commit are run here with real
 * identities: the local commit-msg hook, and the range rule the attribution
 * guard workflow applies to pushed history. A typo'd address has to be refused
 * by both, and the addresses Darnel actually commits under have to pass.
 */
import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const execFileAsync = promisify(execFile);

const TYPO = 'dhunter@inotel.us';
const ALLOWED = '68697450+innotelinc@users.noreply.github.com';
const NAME = 'Darnel Hunter';

let passed = 0;
const failed = [];

async function check(name, fn) {
  try {
    await fn();
    passed += 1;
  } catch (error) {
    failed.push(`${name}: ${error.message}`);
  }
}

function expect(condition, message) {
  if (!condition) throw new Error(message);
}

/** Run a command and return its exit status with stdout+stderr, never throwing. */
async function attempt(command, args, options) {
  try {
    const { stdout, stderr } = await execFileAsync(command, args, options);
    return { code: 0, output: `${stdout}${stderr}` };
  } catch (error) {
    return { code: error.code ?? 1, output: `${error.stdout ?? ''}${error.stderr ?? ''}` };
  }
}

/** The environment a commit made by this identity carries. */
function identityEnv(author, committer = author) {
  return {
    ...process.env,
    // Names too: a runner has no user.name, and `git var` refuses an identity
    // with an empty name before there is an address to judge.
    GIT_AUTHOR_NAME: NAME,
    GIT_COMMITTER_NAME: NAME,
    GIT_AUTHOR_EMAIL: author,
    GIT_COMMITTER_EMAIL: committer,
  };
}

const work = mkdtempSync(join(tmpdir(), 'guard-identity-'));
const msgFile = join(work, 'COMMIT_EDITMSG');
writeFileSync(msgFile, 'Record the build Apple attached\n\nNo attribution here.\n');

/** Run the real commit-msg hook with the given author/committer addresses. */
function commitMsg(author, committer) {
  return attempt('bash', [join('.githooks', 'commit-msg'), msgFile], {
    cwd: ROOT,
    env: identityEnv(author, committer),
  });
}

try {
  await check("the hook blocks a typo'd author address", async () => {
    const { code, output } = await commitMsg(TYPO);
    expect(code === 1, `the hook accepted ${TYPO} (exit ${code})`);
    expect(/identity not allowlisted: dhunter@inotel\.us/.test(output), `no identity refusal in: ${output}`);
    expect(/commit blocked/.test(output), `no block reason in: ${output}`);
  });

  await check("the hook blocks a typo'd committer address when the author is fine", async () => {
    const { code, output } = await commitMsg(ALLOWED, TYPO);
    expect(code === 1, `the hook accepted a typo'd committer (exit ${code})`);
    expect(/identity not allowlisted: dhunter@inotel\.us/.test(output), `no identity refusal in: ${output}`);
  });

  await check('the hook accepts the addresses Darnel commits under', async () => {
    for (const address of [ALLOWED, 'dhunter@innotel.us', 'darnelhunter@gmail.com']) {
      const { code, output } = await commitMsg(address);
      expect(code === 0, `the hook refused ${address} (exit ${code}): ${output}`);
    }
  });

  // The workflow reads the addresses off the commits themselves, not off a
  // local `user.email` that was set correctly afterwards. Each case gets its
  // own scratch repository with one commit, so a clean range is clean: the
  // workflow's pipeline is run against it with the guard from this checkout.
  async function repoWithCommit(address) {
    const repo = mkdtempSync(join(work, 'repo-'));
    await execFileAsync('git', ['init', '-q', repo]);
    writeFileSync(join(repo, 'README.md'), 'A repository the test made.\n');
    await execFileAsync('git', ['-C', repo, 'add', 'README.md']);
    const { code, output } = await attempt(
      'git',
      ['-C', repo, 'commit', '-q', '-m', 'Record the build Apple attached'],
      { env: identityEnv(address) },
    );
    expect(code === 0, `git could not commit as ${address}: ${output}`);
    return repo;
  }

  /** The identity rule exactly as the attribution guard workflow applies it. */
  function rangeRule(repo) {
    return attempt(
      'bash',
      ['-c', 'source .githooks/guard-lib; git -C "$1" log --format=%ae%n%ce HEAD | guard_check_identities', 'guard', repo],
      { cwd: ROOT },
    );
  }

  await check("the workflow's range rule blocks a typo'd committed address", async () => {
    const repo = await repoWithCommit(TYPO);
    const { code, output } = await rangeRule(repo);
    expect(code === 1, `the range rule accepted a commit stamped ${TYPO} (exit ${code})`);
    expect(/identity not allowlisted: dhunter@inotel\.us/.test(output), `no identity refusal in: ${output}`);
  });

  await check("the workflow's range rule accepts an allowlisted committed address", async () => {
    const repo = await repoWithCommit(ALLOWED);
    const { code, output } = await rangeRule(repo);
    expect(code === 0, `the range rule refused ${ALLOWED} (exit ${code}): ${output}`);
  });

  // The fallback scan (a scheduled run, or a force-push whose before-SHA is
  // not an ancestor) starts at the identity baseline, so the typo'd commit
  // that predates the rule must not be re-judged there.
  await check('the identity baseline keeps pre-policy history out of the fallback scan', async () => {
    const { code, output } = await attempt(
      'bash',
      [
        '-c',
        'source .githooks/guard-lib; baseline=$(head -n 1 .githooks/identity-baseline | tr -d "[:space:]"); test -n "$baseline"; git log --format=%ae%n%ce "${baseline}..HEAD" | guard_check_identities',
      ],
      { cwd: ROOT },
    );
    expect(code === 0, `the fallback scan judged history before the rule (exit ${code}): ${output}`);
  });
} finally {
  rmSync(work, { recursive: true, force: true });
}

console.log(`\n${passed} passed`);
if (failed.length) {
  console.error(`\n${failed.length} failed:\n${failed.join('\n')}`);
  process.exit(1);
}
