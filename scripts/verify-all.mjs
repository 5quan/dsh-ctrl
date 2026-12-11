import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const isWin = process.platform === 'win32'
const npmCmd = isWin ? 'npm.cmd' : 'npm'

function runStep(label, cmd, args, cwd = ROOT) {
  console.log(`\n==> ${label}`)
  const res = spawnSync(cmd, args, {
    cwd,
    stdio: 'inherit',
    shell: isWin && cmd.endsWith('.cmd'),
  })
  if (res.error) throw res.error
  if ((res.status ?? 1) !== 0) {
    process.exit(res.status ?? 1)
  }
}

runStep('1/9 Client bundle check', process.execPath, ['packages/dsh-ctrl/scripts/build-client.mjs', '--check'])
runStep(
  '2/9 Oxlint ctrl (0 warnings)',
  process.execPath,
  [
    'packages/dsh-ctrl/dev/harness/node_modules/oxlint/bin/oxlint',
    '-c',
    'packages/dsh-ctrl/.oxlintrc.json',
    '--max-warnings=0',
    'packages/dsh-ctrl/src/host/ctrl',
    'packages/dsh-ctrl/src/client/ctrl',
    'packages/dsh-ctrl/test/ctrl',
  ],
)
runStep('3/9 Upstream ds-bot lint', npmCmd, ['--prefix', 'packages/dsh-ctrl', 'run', 'lint'])
runStep('4/9 dsh-memory tests', npmCmd, ['--prefix', 'packages/dsh-memory', 'test'])
runStep('5/9 dsh-ctrl tests', npmCmd, ['--prefix', 'packages/dsh-ctrl', 'run', 'test:ctrl'])
runStep(
  '6/9 Upstream ds-bot core tests',
  process.execPath,
  [
    '--import',
    './test/harness-resolve.mjs',
    '--test',
    'test/install.test.js',
    'test/agents.test.js',
    'test/scoped-tools-creation.test.js',
    'test/schedules.test.js',
  ],
  join(ROOT, 'packages', 'dsh-ctrl'),
)

const crossScript = resolve(ROOT, 'scripts', 'test-cross-package.mjs')
if (existsSync(crossScript)) {
  runStep('7/9 Cross-package E2E', process.execPath, [crossScript])
}

runStep('8/9 dsh-memory offline eval (--dry-run)', npmCmd, ['--prefix', 'packages/dsh-memory', 'run', 'eval:llm', '--', '--dry-run'])

console.log('\n==> 9/9 Zero ds-bot coupling in packages/dsh-memory')
const grepRes = spawnSync('git', ['grep', 'ds-bot', '--', 'packages/dsh-memory/src', 'packages/dsh-memory/index.js'], {
  cwd: ROOT,
  encoding: 'utf8',
})
if (grepRes.status === 0) {
  console.error(grepRes.stdout)
  console.error('FAILED: ds-bot reference found in packages/dsh-memory')
  process.exit(1)
}
if (grepRes.status !== 1) {
  console.error(grepRes.stderr || 'git grep failed unexpectedly')
  process.exit(grepRes.status ?? 1)
}
console.log('PASS: 0 ds-bot references in packages/dsh-memory')
console.log('\nALL MONOREPO CHECKS PASSED')
