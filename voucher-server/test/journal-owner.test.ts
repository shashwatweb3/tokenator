import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ownJournal } from '../src/journal-owner.ts'
import { StateFile } from '../src/rate-limit.ts'

const moduleUrl = new URL('../src/journal-owner.ts', import.meta.url).href
const script = `
	import { ownJournal } from '${moduleUrl}'
	const owner = ownJournal(process.argv[1])
	if (process.argv[2] === 'hold') {
		process.send('ready')
		setInterval(() => {}, 1000)
	}
`
const args = (path: string) => ['--import', 'tsx', '--input-type=module', '-e', script, path]

for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
	test('exclusive across aliases and atomic saves, released on ' + signal, { timeout: 15000 }, async () => {
		const dir = mkdtempSync(join(tmpdir(), 'journal-owner-'))
		const file = join(dir, 'state.json')
		const alias = join(dir, 'alias')
		symlinkSync(dir, alias, 'dir')
		const owner = spawn(process.execPath, [...args(file), 'hold'], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
		try {
			assert.deepEqual((await once(owner, 'message'))[0], 'ready')
			writeFileSync(file + '.tmp', '{}')
			renameSync(file + '.tmp', file)
			const denied = spawnSync(process.execPath, args(join(alias, 'state.json')), { encoding: 'utf8', timeout: 5000 })
			assert.equal(denied.status, 1)
			assert.match(denied.stderr, /Cannot acquire exclusive accounting journal ownership/)
			assert.equal(readFileSync(file, 'utf8'), '{}')
		} finally {
			const exited = once(owner, 'exit')
			owner.kill(signal)
			await exited
		}
		assert.equal(spawnSync(process.execPath, args(file), { timeout: 5000 }).status, 0)
	})
}

test('replaced lock permanently disables the owner and preserves accounting bytes', () => {
	const file = join(mkdtempSync(join(tmpdir(), 'owner-lost-')), 'state.json')
	const { ownsJournal } = ownJournal(file)
	const store = new StateFile(file, () => {}, { ownsJournal, receiptMode: true })
	const before = readFileSync(file)
	const lock = file + '.owner.sqlite'
	renameSync(lock, lock + '.old')
	writeFileSync(lock, '')
	assert.throws(() => store.save())
	renameSync(lock + '.old', lock)
	assert.equal(ownsJournal(), false)
	assert.equal(store.ok, false)
	assert.deepEqual(readFileSync(file), before)
})
