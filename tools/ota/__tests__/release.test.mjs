// @vitest-environment node
// Runs release.yml's own step scripts in scratch repos with asc and gh stubbed.
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { storeTags } from '../publish.mjs'

const YML = readFileSync('.github/workflows/release.yml', 'utf8')
const BUILD = '20261201.0310'
const TAG = `refs/tags/store/ios/${BUILD}`

/** The `run` script of the step named `name`. */
function script(name) {
  const step = YML.split(`- name: ${name}\n`)[1]?.split(/\n {6}- /)[0]
  const [, block, inline] = /\n {8}run: (?:\|\n((?: {10}.*\n|\n)+)|(.+))/.exec(`\n${step}\n`) ?? []
  if (!block && !inline) throw new Error(`no run script in step "${name}"`)
  return inline ?? block.replace(/^ {10}/gm, '')
}

const dirs = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A clone of a bare origin holding one commit; `run` executes a step in the clone. */
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'unsettled-release-'))
  dirs.push(dir)
  const [origin, repo, bin] = ['origin.git', 'repo', 'bin'].map((d) => join(dir, d))
  mkdirSync(bin)
  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: dir,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GITHUB_OUTPUT: join(dir, 'output'),
    GITHUB_ENV: join(dir, 'env'),
    RUNNER_TEMP: dir,
  }
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8', stdio: 'pipe' }).trim()
  execFileSync('git', ['init', '-q', '--bare', origin], { env })
  execFileSync('git', ['init', '-q', '-b', 'main', repo], { env })
  for (const [k, v] of [['user.name', 't'], ['user.email', 't@t'], ['commit.gpgsign', 'false']]) git('config', k, v)
  writeFileSync(join(repo, 'file'), 'one\n')
  git('add', '.')
  git('commit', '-qm', 'one')
  git('remote', 'add', 'origin', origin)
  git('push', '-q', 'origin', 'main')
  for (const name of ['output', 'env', 'calls']) writeFileSync(join(dir, name), '')
  const read = (name) => readFileSync(join(dir, name), 'utf8')
  return {
    dir,
    origin,
    repo,
    git,
    read,
    stub: (name, body) =>
      writeFileSync(join(bin, name), `#!/bin/bash\necho "${name} $*" >> "${dir}/calls"\n${body}\n`, { mode: 0o755 }),
    tagged: () => git('ls-remote', 'origin', TAG) !== '',
    run: (step, vars = {}) =>
      // The flags GitHub uses for `shell: bash`.
      spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script(step)], {
        cwd: repo,
        env: { ...env, ...vars },
        encoding: 'utf8',
      }),
  }
}

describe('release.yml', () => {
  it('runs only when dispatched', () => {
    expect(/^on:\n((?: .*\n)+)/m.exec(YML)?.[1]).toBe('  workflow_dispatch:\n')
  })

  it('reads each secret only as a step variable', () => {
    for (const line of YML.split('\n').filter((l) => l.includes('secrets.'))) {
      expect(line).toMatch(/^ {10}[A-Z0-9_]+: \$\{\{ secrets\.[A-Z0-9_]+ \}\}$/)
    }
    expect(YML.match(/secrets\.SITE_DISPATCH_TOKEN/g)).toHaveLength(1)
  })

  it('pins every action to a commit', () => {
    for (const line of YML.split('\n').filter((l) => l.includes('uses:'))) expect(line).toMatch(/@[0-9a-f]{40} # v/)
  })

  it.each([
    ['refs/heads/main', 0],
    ['refs/heads/feature', 1],
  ])('on %s the branch check exits %i', (ref, status) => {
    expect(fixture().run('Require main', { GITHUB_REF: ref }).status).toBe(status)
  })

  it('refuses a build that changed a tracked file', () => {
    const r = fixture()
    expect(r.run('Check the tracked files').status).toBe(0)
    writeFileSync(join(r.repo, 'untracked'), '')
    expect(r.run('Check the tracked files').status).toBe(0)
    writeFileSync(join(r.repo, 'file'), 'two\n')
    expect(r.run('Check the tracked files').status).toBe(1)
  })
})

describe('Pick the build number', () => {
  const step = 'Pick the build number'

  it('picks a number the OTA publish reads back from its tag', () => {
    const r = fixture()
    expect(r.run(step).status).toBe(0)
    const [, build] = /^build=(.+)$/m.exec(r.read('output'))
    expect(r.read('env')).toBe(`BUILD=${build}\n`)
    expect(r.read('output')).toMatch(/^started=\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/m)
    r.git('tag', `store/ios/${build}`)
    expect(storeTags(r.repo).map((t) => t.tag)).toEqual([`store/ios/${build}`])
  })

  it('keeps a leading zero in the hour, and refuses a tag that exists', () => {
    const r = fixture()
    r.stub('date', `[[ "$*" == *%Y%m%d.%H%M* ]] && echo ${BUILD} || echo 2026-12-01T03:10:00Z`)
    expect(r.run(step).status).toBe(0)
    expect(r.read('output')).toContain(`build=${BUILD}\n`)
    r.git('push', '-q', 'origin', `HEAD:${TAG}`)
    expect(r.run(step).status).toBe(1)
  })

  it('refuses when origin cannot be reached', () => {
    const r = fixture()
    r.git('remote', 'set-url', 'origin', join(r.dir, 'missing.git'))
    expect(r.run(step).status).toBe(1)
    expect(r.read('output')).not.toContain('build=')
  })
})

describe('Tag the build', () => {
  const step = 'Tag the build'
  const vars = (r) => ({
    BUILD,
    GITHUB_SHA: r.git('rev-parse', 'HEAD'),
    GH_TOKEN: 't',
    GITHUB_REPOSITORY: 'o/r',
  })
  // The step pushes to GitHub's URL; send that to the scratch origin.
  const redirect = (r) => r.git('config', `url.${r.origin}.insteadOf`, 'https://x-access-token:t@github.com/o/r')

  it('puts a plain tag on the built commit, after main moved on', () => {
    const r = fixture()
    redirect(r)
    const built = vars(r)
    r.git('commit', '-q', '--allow-empty', '-m', 'two')
    r.git('push', '-q', 'origin', 'main')
    expect(r.run(step, built).status).toBe(0)
    expect(r.git('ls-remote', 'origin', TAG)).toBe(`${built.GITHUB_SHA}\t${TAG}`)
    expect(r.read('output')).toBe('tagged=true\n')
  })

  it('fails without claiming a tag when the push is refused', () => {
    const r = fixture()
    redirect(r)
    writeFileSync(join(r.origin, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    expect(r.run(step, vars(r)).status).not.toBe(0)
    expect(r.read('output')).toBe('')
  })
})

describe('Wait for App Store Connect', () => {
  // `wait` is the exit status of `asc builds wait`, `list` the body of `asc builds list`.
  function verify(wait, list) {
    const r = fixture()
    r.git('push', '-q', 'origin', `HEAD:${TAG}`)
    r.stub('asc', `case "$2" in wait) exit ${wait} ;; list) ${list} ;; esac`)
    const { status } = r.run('Wait for App Store Connect', { BUILD, STARTED: '2026-12-01T03:10:00Z', BUNDLE_ID: 'b' })
    return { status, tagged: r.tagged() }
  }
  const state = (s) => `echo '{"data":[{"attributes":{"processingState":"${s}"}}]}'`

  it('passes and keeps the tag when the build is VALID', () => {
    expect(verify(0, 'exit 1')).toEqual({ status: 0, tagged: true })
  })

  it.each(['INVALID', 'FAILED'])('deletes the tag of an %s build', (s) => {
    expect(verify(1, state(s))).toEqual({ status: 1, tagged: false })
  })

  it.each([
    ['is still processing', state('PROCESSING')],
    ['never appeared', `echo '{"data":[]}'`],
    ['cannot be read', 'exit 1'],
    // A state printed by a read that then failed proves nothing.
    ['is read only in part', `${state('INVALID')}; exit 1`],
  ])('keeps the tag when the build %s', (_, list) => {
    expect(verify(1, list)).toEqual({ status: 1, tagged: true })
  })
})

describe('Rebuild the site', () => {
  it.each([0, 1])('exits as the dispatch does (%i)', (status) => {
    const r = fixture()
    r.stub('gh', `exit ${status}`)
    expect(r.run('Rebuild the site').status).toBe(status)
    expect(r.read('calls')).toBe('gh api repos/heyitaki/heyitaki.github.io/dispatches -f event_type=unsettled-update\n')
  })
})
