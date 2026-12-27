import { lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

function regularFile(path: string) {
	const file = lstatSync(path, { bigint: true, throwIfNoEntry: false })
	if (file && (!file.isFile() || file.nlink !== 1n)) {
		throw new Error('Accounting state requires a regular file without aliases')
	}
	return file
}

/** The OS releases the SQLite lock on process death. Never unlink this stable sidecar on exit. */
export function ownJournal(path: string) {
	const file = join(realpathSync(dirname(path)), basename(path))
	const lock = file + '.owner.sqlite'
	regularFile(file)
	regularFile(lock)
	const db = new DatabaseSync(lock)
	try {
		const initial = regularFile(lock)
		if (!initial) throw new Error('Missing journal lock')
		db.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE')
		let lost = false
		function ownsJournal() {
			if (lost) return false
			try {
				const current = regularFile(lock)
				regularFile(file)
				lost = !db.isTransaction || current?.dev !== initial!.dev || current.ino !== initial!.ino
			} catch {
				lost = true
			}
			return !lost
		}
		if (!ownsJournal()) throw new Error('Journal ownership lost during startup')
		process.once('exit', () => db.close())
		return { file, ownsJournal }
	} catch (cause) {
		db.close()
		throw new Error('Cannot acquire exclusive accounting journal ownership. Check the active writer and storage.', { cause })
	}
}
