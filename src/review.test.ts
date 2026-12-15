import { describe, expect, it } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const node = Bun.which('node')
if (!node) throw new Error('Node.js is required to test the shipped Action.')
const undiciPath = createRequire(import.meta.url).resolve('undici/index.js')

describe('Action review bundle', () => {
  it('posts numeric and L-prefixed locations inline and puts deletion-only suggestions in the review body', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'polka-review-'))
    const apiFixture = join(directory, 'github.cjs')
    try {
      await writeFile(
        apiFixture,
        `const { MockAgent, setGlobalDispatcher } = require(${JSON.stringify(undiciPath)})
const { writeFileSync } = require('node:fs')
const agent = new MockAgent()
agent.disableNetConnect()
setGlobalDispatcher(agent)
const origin = process.env.GITHUB_API_URL
const api = agent.get(origin)
const pull = '/repos/owner/repo/pulls/1'
const json = { headers: { 'content-type': 'application/json' } }
api.intercept({ path: pull }).reply(200, { base: { ref: 'main' }, head: { sha: 'head-sha' } }, json)
api.intercept({ path: pull + '/files' }).reply(200, [
  { filename: 'exact.ts', status: 'modified', patch: '@@ -2,3 +2,3 @@\\n a\\n-b\\n+c\\n d' },
], { headers: { ...json.headers, link: '<' + origin + pull + '/files?page=2>; rel="next"' } })
api.intercept({ path: pull + '/files?page=2' }).reply(200, [
  { filename: 'deletion.ts', status: 'modified', patch: '@@ -10,3 +9,0 @@\\n-a\\n-b\\n-c' },
  { filename: 'partial.ts', status: 'modified', patch: '@@ -20,2 +20,3 @@\\n a\\n+b\\n c' },
  { filename: 'single.ts', status: 'modified', patch: '@@ -40,0 +41 @@\\n+a' },
  { filename: 'prefixed.ts', status: 'modified', patch: '@@ -878,0 +879,4 @@\\n+a\\n+b\\n+c\\n+d' },
], json)
api.intercept({ method: 'POST', path: '/graphql' }).reply(200, { data: { viewer: { login: 'bot' } } }, json)
api.intercept({ method: 'POST', path: '/graphql' }).reply(200, {
  data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } },
}, json)
api.intercept({ method: 'POST', path: pull + '/reviews' }).reply(({ body }) => {
  writeFileSync('review-request.json', body)
  return { statusCode: 200, data: {}, responseOptions: json }
})`,
      )
      const review = {
        overview: 'Review overview',
        specificReviews: [
          { file: 'exact.ts', lines: '2-3', review: 'Exact suggestion' },
          { file: 'deletion.ts', lines: '10', review: 'Deletion suggestion' },
          { file: 'partial.ts', lines: '18-21', review: 'Partial suggestion' },
          { file: 'single.ts', lines: '40', review: 'Single-line suggestion' },
          { file: 'prefixed.ts', lines: 'L879-L882', review: 'Prefixed range suggestion' },
          { file: 'prefixed.ts', lines: 'L879', review: 'Prefixed single-line suggestion' },
        ],
      }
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
      expect(result.exitCode, `${result.stdout.toString()}\n${result.stderr.toString()}`).toBe(0)

      const request = JSON.parse(await readFile(join(directory, 'review-request.json'), 'utf8'))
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
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})
