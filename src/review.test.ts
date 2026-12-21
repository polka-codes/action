import { describe, expect, it } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const node = Bun.which('node')
if (!node) throw new Error('Node.js is required to test the shipped Action.')
const undiciPath = createRequire(import.meta.url).resolve('undici/index.js')

interface FixtureFile {
  filename: string
  status: string
  patch?: string
}

interface ReviewFixture {
  files: FixtureFile[]
  nextPage?: FixtureFile[]
  specificReviews: { file: string; lines: string; review: string }[]
  fullDiff?: string
  headAfterDiff?: string
}

async function runReview(fixture: ReviewFixture) {
  const directory = await mkdtemp(join(tmpdir(), 'polka-review-'))
  const apiFixture = join(directory, 'github.cjs')
  try {
    await writeFile(
      apiFixture,
      `const { MockAgent, setGlobalDispatcher } = require(${JSON.stringify(undiciPath)})
const { writeFileSync } = require('node:fs')
const fixture = ${JSON.stringify(fixture)}
const agent = new MockAgent()
agent.disableNetConnect()
setGlobalDispatcher(agent)
const origin = process.env.GITHUB_API_URL
const api = agent.get(origin)
const pull = '/repos/owner/repo/pulls/1'
const json = { headers: { 'content-type': 'application/json' } }
let head = 'head-sha'
let diffRequests = 0
api.intercept({ path: pull, headers: { accept: 'application/vnd.github.diff' } }).reply(() => {
  diffRequests++
  if (!fixture.fullDiff) {
    return { statusCode: 403, data: { message: 'Diff unavailable' }, responseOptions: json }
  }
  head = fixture.headAfterDiff || head
  return { statusCode: 200, data: fixture.fullDiff, responseOptions: { headers: { 'content-type': 'application/vnd.github.diff' } } }
}).persist()
api.intercept({ path: pull }).reply(() => ({
  statusCode: 200,
  data: { base: { ref: 'main', sha: 'base-sha' }, head: { sha: head } },
  responseOptions: json,
})).persist()
const fileHeaders = { ...json.headers }
if (fixture.nextPage) {
  fileHeaders.link = '<' + origin + pull + '/files?page=2>; rel="next"'
  api.intercept({ path: pull + '/files?page=2' }).reply(200, fixture.nextPage, json)
}
api.intercept({ path: pull + '/files' }).reply(200, fixture.files, { headers: fileHeaders })
api.intercept({ method: 'POST', path: '/graphql' }).reply(200, { data: { viewer: { login: 'bot' } } }, json)
api.intercept({ method: 'POST', path: '/graphql' }).reply(200, {
  data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } },
}, json)
for (const path of [pull + '/reviews', '/repos/owner/repo/issues/1/comments']) {
  api.intercept({ method: 'POST', path }).reply(({ body }) => {
    writeFileSync('review-result.json', JSON.stringify({ request: JSON.parse(body), diffRequests }))
    return { statusCode: 200, data: {}, responseOptions: json }
  })
}`,
    )
    const review = { overview: 'Review overview', specificReviews: fixture.specificReviews }
    for (const command of ['rg', 'git', 'npm', 'polka']) {
      const body = command === 'polka' ? `console.log(${JSON.stringify(JSON.stringify(review))})` : ''
      await writeFile(join(directory, command), `#!${process.execPath}\n${body}\n`, { mode: 0o755 })
    }

    const result = Bun.spawnSync([node, '--require', apiFixture, join(import.meta.dir, '../dist/index.js')], {
      cwd: directory,
      env: {
        PATH: directory,
        GITHUB_API_URL: 'https://github-api.test',
        GITHUB_REPOSITORY: 'owner/repo',
        GITHUB_TOKEN: 'test-token',
        INPUT_PR_NUMBER: '1',
        INPUT_REVIEW: 'true',
      },
    })
    const log = `${result.stdout.toString()}\n${result.stderr.toString()}`
    expect(result.exitCode, log).toBe(0)

    const outcome = JSON.parse(await readFile(join(directory, 'review-result.json'), 'utf8'))
    return { ...outcome, log }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

const exactFile = { filename: 'exact.ts', status: 'modified', patch: '@@ -2,3 +2,3 @@\n a\n-b\n+c\n d' }
const brokerFile = 'packages/shared/src/broker.ts'
const brokerRanges = [
  [3168, 3174],
  [439, 452],
  [683, 698],
  [1292, 1297],
  [3034, 3040],
]
const brokerReviews = brokerRanges.map(([start, end]) => ({
  file: brokerFile,
  lines: `L${start}-L${end}`,
  review: `Broker suggestion for ${start}-${end}`,
}))
const brokerDiff = [
  `diff --git a/${brokerFile} b/${brokerFile}`,
  'new file mode 100644',
  '--- /dev/null',
  `+++ b/${brokerFile}`,
  '@@ -0,0 +1,3371 @@',
  ...Array.from({ length: 3371 }, () => '+content'),
].join('\n')

describe('Action review bundle', () => {
  it('posts numeric and L-prefixed locations inline and puts deletion-only suggestions in the review body', async () => {
    const { request, diffRequests } = await runReview({
      files: [exactFile],
      nextPage: [
        { filename: 'deletion.ts', status: 'modified', patch: '@@ -10,3 +9,0 @@\n-a\n-b\n-c' },
        { filename: 'partial.ts', status: 'modified', patch: '@@ -20,2 +20,3 @@\n a\n+b\n c' },
        { filename: 'single.ts', status: 'modified', patch: '@@ -40,0 +41 @@\n+a' },
        { filename: 'prefixed.ts', status: 'modified', patch: '@@ -878,0 +879,4 @@\n+a\n+b\n+c\n+d' },
        { filename: brokerFile, status: 'added' },
      ],
      specificReviews: [
        { file: 'exact.ts', lines: '2-3', review: 'Exact suggestion' },
        { file: 'deletion.ts', lines: '10', review: 'Deletion suggestion' },
        { file: 'partial.ts', lines: '18-21', review: 'Partial suggestion' },
        { file: 'single.ts', lines: '40', review: 'Single-line suggestion' },
        { file: 'prefixed.ts', lines: 'L879-L882', review: 'Prefixed range suggestion' },
        { file: 'prefixed.ts', lines: 'L879', review: 'Prefixed single-line suggestion' },
      ],
    })

    expect(diffRequests).toBe(0)
    expect(request.body).toContain('Deletion suggestion')
    expect(request.comments).toEqual([
      { path: 'exact.ts', body: 'Exact suggestion', start_line: 2, start_side: 'RIGHT', line: 3, side: 'RIGHT' },
      {
        path: 'partial.ts',
        body: expect.stringContaining('Partial suggestion'),
        start_line: 20,
        start_side: 'RIGHT',
        line: 22,
        side: 'RIGHT',
      },
      { path: 'single.ts', body: expect.stringContaining('Single-line suggestion'), line: 41, side: 'RIGHT' },
      { path: 'prefixed.ts', body: 'Prefixed range suggestion', start_line: 879, start_side: 'RIGHT', line: 882, side: 'RIGHT' },
      { path: 'prefixed.ts', body: 'Prefixed single-line suggestion', line: 879, side: 'RIGHT' },
    ])
  })

  it('uses one full diff request to post findings on files whose patches were omitted', async () => {
    const renamed = 'tests/café name.ts'
    const fullDiff = [
      brokerDiff,
      'diff --git a/old.ts "b/tests/caf\\303\\251 name.ts"',
      '--- a/old.ts',
      '+++ "b/tests/caf\\303\\251 name.ts"',
      '@@ -2 +2 @@',
      '-old',
      '\\ No newline at end of file',
      '+new',
      '\\ No newline at end of file',
      '',
    ].join('\n')
    const { request, diffRequests } = await runReview({
      files: [
        { filename: brokerFile, status: 'added' },
        { filename: renamed, status: 'renamed' },
        { filename: 'missing.ts', status: 'modified' },
      ],
      specificReviews: [
        ...brokerReviews,
        { file: renamed, lines: 'L2', review: 'Renamed file suggestion' },
        { file: 'missing.ts', lines: 'L2', review: 'Unavailable file suggestion' },
      ],
      fullDiff,
    })

    expect(diffRequests).toBe(1)
    expect(request.commit_id).toBe('head-sha')
    expect(request.body).toContain('Unavailable file suggestion')
    expect(request.comments).toEqual([
      ...brokerRanges.map(([start, end]) => ({
        path: brokerFile,
        body: `Broker suggestion for ${start}-${end}`,
        start_line: start,
        start_side: 'RIGHT',
        line: end,
        side: 'RIGHT',
      })),
      { path: renamed, body: 'Renamed file suggestion', line: 2, side: 'RIGHT' },
    ])
  })

  it('attaches findings only to complete hunks when the full diff ends mid-hunk', async () => {
    const filename = 'tests/test cases.ts'
    const { request, diffRequests } = await runReview({
      files: [{ filename, status: 'modified' }],
      specificReviews: [
        { file: filename, lines: 'L194', review: 'Complete hunk suggestion' },
        { file: filename, lines: 'L200', review: 'Incomplete hunk suggestion' },
      ],
      fullDiff: [
        'diff --git a/tests/test cases.ts b/tests/test cases.ts',
        '--- a/tests/test cases.ts\t',
        '+++ b/tests/test cases.ts\t',
        '@@ -194 +194 @@',
        '-old',
        '+new',
        '@@ -198,2 +198,3 @@',
        ' a',
        '+b',
      ].join('\n'),
    })

    expect(diffRequests).toBe(1)
    expect(request.body).toContain('Incomplete hunk suggestion')
    expect(request.comments).toEqual([{ path: filename, body: 'Complete hunk suggestion', line: 194, side: 'RIGHT' }])
  })

  it.each([
    { fixture: {}, warning: 'Could not load the full diff' },
    { fixture: { fullDiff: brokerDiff, headAfterDiff: 'new-head' }, warning: 'changed during the review' },
  ])(
    'preserves inline comments and includes unvalidated findings in the review body when the diff is unusable ($warning)',
    async ({ fixture, warning }) => {
      const { request, diffRequests, log } = await runReview({
        files: [exactFile, { filename: brokerFile, status: 'added' }],
        specificReviews: [{ file: 'exact.ts', lines: '3', review: 'Inline suggestion' }, ...brokerReviews],
        ...fixture,
      })

      expect(diffRequests).toBe(1)
      expect(log).toContain(warning)
      expect(request.comments).toEqual([{ path: 'exact.ts', body: 'Inline suggestion', line: 3, side: 'RIGHT' }])
      for (const { review } of brokerReviews) expect(request.body).toContain(review)
    },
  )

  it('posts a regular PR comment when the diff is unavailable and all locations need it', async () => {
    const { request, diffRequests } = await runReview({
      files: [{ filename: brokerFile, status: 'added' }],
      specificReviews: brokerReviews,
    })

    expect(diffRequests).toBe(1)
    expect(request.comments).toBeUndefined()
    expect(request.body).toContain('### Review Suggestions')
    for (const { review } of brokerReviews) expect(request.body).toContain(review)
  })
})
