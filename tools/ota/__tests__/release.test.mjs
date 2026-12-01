// @vitest-environment node
// Runs release.yml's own step scripts in scratch repos with the tools that need Apple, GitHub or macOS stubbed.
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { storeTags } from '../publish.mjs'

const YML = readFileSync('.github/workflows/release.yml', 'utf8')
const BUILD = '20261201.0310'
const TAG = `refs/tags/store/ios/${BUILD}`

const job = (name) => {
  const body = YML.split(`\n  ${name}:\n`)[1]?.split(/\n {2}\w/)[0] ?? ''
  const [head, ...steps] = body.replace(/^ *#.*\n/gm, '').split(/^ {6}- /m)
  return { head, steps }
}
const store = job('store')
const verify = job('verify')
const title = (step) => /^(?:name|uses|run): (.+)/.exec(step)?.[1]
const step = ({ steps }, name) => steps.find((s) => title(s) === name) ?? ''
const checkout = ({ steps }) => steps.find((s) => s.startsWith('uses: actions/checkout@'))

/** The `run` script of the step named `name`. */
function script(name) {
  const [, block, inline] = /\n {8}run: (?:\|\n((?: {10}.*\n|\n)+)|(.+))/.exec(step(store, name) || step(verify, name)) ?? []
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
    // The steps name GitHub's URL; send that to the scratch origin.
    redirect: (url) => git('config', `url.${origin}.insteadOf`, url),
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
  it('wires the store and verify jobs so only an accepted build dispatches the site', () => {
    const tag = step(store, 'Tag the build')
    const upload = step(store, 'Upload')
    const wait = step(verify, 'Wait for App Store Connect')
    const rebuild = step(verify, 'Rebuild the site')

    expect(title(store.steps[0])).toBe("Require main's tip")
    expect(store.head).toMatch(/^ {4}concurrency: testflight$/m)
    expect(checkout(store)).toMatch(/^ {10}fetch-depth: 0$/m)
    expect(store.steps.indexOf(upload)).toBeGreaterThan(store.steps.indexOf(tag))
    expect(upload).toMatch(/^ {8}continue-on-error: true$/m)
    expect(upload).not.toMatch(/^ {8}if:/m)
    expect(wait).not.toBe('')
    expect(verify.steps.indexOf(rebuild)).toBeGreaterThan(verify.steps.indexOf(wait))
    for (const j of [store, verify]) expect(j.head).not.toMatch(/^ {4}continue-on-error:/m)

    expect(verify.head).toMatch(/^ {4}needs: store$/m)
    expect(verify.head).toContain("\n    if: ${{ always() && needs.store.outputs.tagged == 'true' }}\n")
    expect(step(store, 'Pick the build number')).toMatch(/^ {8}id: number$/m)
    expect(tag).toMatch(/^ {8}id: tag$/m)
    const outputs = /^ {4}outputs:\n((?: {6}.+\n)+)/m.exec(store.head)?.[1] ?? ''
    for (const [output, id] of [['build', 'number'], ['started', 'number'], ['tagged', 'tag']]) {
      expect(outputs.split('\n')).toContain(`      ${output}: \${{ steps.${id}.outputs.${output} }}`)
    }
    const env = /^ {4}env:\n((?: {6}.+\n)+)/m.exec(verify.head)?.[1] ?? ''
    for (const output of ['build', 'started']) {
      expect(env.split('\n')).toContain(`      ${output.toUpperCase()}: \${{ needs.store.outputs.${output} }}`)
    }
  })

  it('runs only when dispatched', () => {
    expect(/^on:\n((?: .*\n)+)/m.exec(YML)?.[1]).toBe('  workflow_dispatch:\n')
  })

  it('lets no step but the upload and the keychain cleanup pass on failure or skip itself', () => {
    const lenient = [...store.steps, ...verify.steps].filter((s) => /^ {8}(if|continue-on-error):/m.test(s)).map(title)
    expect(lenient).toEqual(['Upload', 'Delete the keychain'])
    // The failure checks in the scripts rely on this shell's pipefail.
    expect(YML).toContain('\ndefaults:\n  run:\n    shell: bash\n')
  })

  it('gives each step only the secrets it uses', () => {
    const asc = ['ASC_KEY_ID', 'ASC_ISSUER_ID', 'ASC_PRIVATE_KEY: ASC_KEY_P8']
    const uses = {}
    for (const s of [...store.steps, ...verify.steps]) {
      const names = [...s.matchAll(/^ {10}([A-Z0-9_]+): \$\{\{ secrets\.([A-Z0-9_]+) \}\}$/gm)].map(([, k, v]) => (k === v ? k : `${k}: ${v}`))
      if (names.length > 0) uses[title(s)] = names
    }
    expect(uses).toEqual({
      'Install signing material': ['DIST_P12_BASE64', 'DIST_P12_PASSWORD', ...asc],
      Upload: asc,
      'Wait for App Store Connect': asc,
      'Rebuild the site': ['GH_TOKEN: SITE_DISPATCH_TOKEN'],
    })
    expect(YML.match(/secrets[.[]/g)).toHaveLength(Object.values(uses).flat().length)
  })

  it('may push the tag, with the token kept out of the store checkout', () => {
    for (const j of [store, verify]) expect(j.head).toMatch(/^ {4}permissions:\n {6}contents: write\n/m)
    expect(checkout(store)).toMatch(/^ {10}persist-credentials: false$/m)
    expect(checkout(verify)).not.toContain('persist-credentials')
    expect(step(store, 'Tag the build')).toMatch(/^ {10}GH_TOKEN: \$\{\{ github\.token \}\}$/m)
  })

  it('masks the signing name before any signing tool runs', () => {
    const signing = script('Install signing material')
    expect(signing.indexOf('::add-mask::$name')).toBeGreaterThan(0)
    expect(signing.indexOf('::add-mask::$name')).toBeLessThan(signing.indexOf('asc signing'))
    expect(signing).not.toMatch(/echo "?\$name/)
    expect(signing).toContain("jq -e '.ready == true'")
  })

  it('loads an app.env that GITHUB_ENV accepts', () => {
    for (const j of [store, verify]) expect(j.steps.map(title)).toContain('cat .github/app.env >> "$GITHUB_ENV"')
    const lines = readFileSync('.github/app.env', 'utf8').trimEnd().split('\n')
    expect(lines.map((l) => /^([A-Z0-9_]+)=\S+$/.exec(l)?.[1])).toEqual([
      'BUNDLE_ID',
      'EXTENSION_BUNDLE_IDS',
      'XCODE_PROJECT',
      'XCODE_SCHEME',
      'MARKETING_VERSION',
      'ASC_VERSION',
      'ASC_SHA256_MACOS_ARM64',
      'ASC_SHA256_LINUX_AMD64',
    ])
  })

  it('pins every action to a commit', () => {
    for (const line of YML.split('\n').filter((l) => l.includes('uses:'))) expect(line).toMatch(/@[0-9a-f]{40} # v/)
  })

  it('builds only the tip of main', () => {
    expect(store.head).toMatch(/^ {4}if: github\.ref == 'refs\/heads\/main'$/m)
    const r = fixture()
    r.redirect('https://github.com/o/r')
    const run = { GITHUB_SHA: r.git('rev-parse', 'HEAD'), GITHUB_REPOSITORY: 'o/r' }
    expect(r.run("Require main's tip", run).status).toBe(0)
    r.git('commit', '-q', '--allow-empty', '-m', 'two')
    r.git('push', '-q', 'origin', 'main')
    expect(r.run("Require main's tip", run).status).toBe(1)
    rmSync(r.origin, { recursive: true })
    expect(r.run("Require main's tip", run).status).not.toBe(0)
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
    expect(r.read('calls')).toBe('date -u +%Y-%m-%dT%H:%M:%SZ\ndate -u +%Y%m%d.%H%M\n')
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

describe('Archive', () => {
  it.each([0, 1])('exits as the archive does (%i)', (status) => {
    const r = fixture()
    r.stub('asc', `echo noise >&2; exit ${status}`)
    r.stub('xcbeautify', 'cat > /dev/null')
    const vars = { BUILD, MARKETING_VERSION: '1.1', XCODE_PROJECT: 'p', XCODE_SCHEME: 's' }
    expect(r.run('Archive', vars).status).toBe(status)
    expect(r.read('calls')).toContain(`--xcodebuild-flag=CURRENT_PROJECT_VERSION=${BUILD} --xcodebuild-flag=MARKETING_VERSION=1.1`)
  })
})

describe('Export', () => {
  it.each([
    ['the picked numbers', BUILD, '1.1', BUILD, '1.0.1', 0],
    ['another build number', '1', '1.1', BUILD, '1.0.1', 1],
    ['another version', BUILD, '1.0', BUILD, '1.0.1', 1],
    ['an extension with another build number', BUILD, '1.1', '1', '1.0.1', 1],
    ['another OTA label', BUILD, '1.1', BUILD, '1.0.2', 1],
  ])('checks an IPA with %s', (_, build, version, extension, label, status) => {
    const r = fixture()
    r.stub('asc', 'exit 0')
    r.stub('unzip', `case "$3" in
      *.json) echo '{"plugins":{"CapacitorUpdater":{"version":"${label}"}}}' ;;
      *.appex/*) echo ${extension} ;;
      *) echo ${build} ;;
    esac`)
    r.stub('plutil', `[[ "$2" == CFBundleVersion ]] && cat "$4" || echo ${version}`)
    const vars = { BUILD, MARKETING_VERSION: '1.1', GITHUB_SHA: r.git('rev-parse', 'HEAD') }
    expect(r.run('Export', vars).status).toBe(status)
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
  const url = 'https://x-access-token:t@github.com/o/r'

  it('puts a plain tag on the built commit, after main moved on', () => {
    const r = fixture()
    r.redirect(url)
    const built = vars(r)
    r.git('commit', '-q', '--allow-empty', '-m', 'two')
    r.git('push', '-q', 'origin', 'main')
    expect(r.run(step, built).status).toBe(0)
    expect(r.git('ls-remote', 'origin', TAG)).toBe(`${built.GITHUB_SHA}\t${TAG}`)
    expect(r.read('output')).toBe('tagged=true\n')
  })

  it('fails without claiming a tag when the push is refused', () => {
    const r = fixture()
    r.redirect(url)
    writeFileSync(join(r.origin, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    const { status, stdout } = r.run(step, vars(r))
    expect(status).toBe(1)
    expect(stdout).toMatch(/^::error::.*nothing was uploaded.*dispatch a new run$/m)
    expect(r.read('output')).toBe('')
  })
})

describe('Upload', () => {
  it('uploads the exported IPA to the configured app', () => {
    const r = fixture()
    r.stub('asc', 'exit 0')
    expect(r.run('Upload', { BUNDLE_ID: 'b' }).status).toBe(0)
    expect(r.read('calls')).toBe(`asc builds upload --app b --ipa ${r.dir}/App.ipa\n`)
  })
})

describe('Wait for App Store Connect', () => {
  // `wait` is the exit status of `asc builds wait`, `list` the body of `asc builds list`.
  function verify(wait, list) {
    const r = fixture()
    r.git('push', '-q', 'origin', `HEAD:${TAG}`)
    r.stub('asc', `case "$2" in wait) exit ${wait} ;; list) ${list} ;; esac`)
    const { status } = r.run('Wait for App Store Connect', { BUILD, STARTED: '2026-12-01T03:10:00Z', BUNDLE_ID: 'b' })
    const calls = r.read('calls').trim().split('\n')
    expect(calls).toHaveLength(wait === 0 ? 1 : 2)
    expect(calls[0]).toBe(`asc builds wait --app b --build-number ${BUILD} --platform IOS --since 2026-12-01T03:10:00Z --fail-on-invalid --timeout 30m`)
    if (wait !== 0) {
      expect(calls[1]).toBe(`asc builds list --app b --platform IOS --build-number ${BUILD} --processing-state all --output json`)
    }
    return { status, tagged: r.tagged() }
  }
  const state = (s) => `echo '{"data":[{"attributes":{"processingState":"${s}"}}]}'`

  it('passes and keeps the tag when the build is VALID', () => {
    expect(verify(0, 'exit 1')).toEqual({ status: 0, tagged: true })
  })

  it('passes when the wait fails but the build is VALID', () => {
    expect(verify(1, state('VALID'))).toEqual({ status: 0, tagged: true })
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
