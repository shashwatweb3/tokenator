/**
 * Unit tests for the pure mainnet deploy checks (no chain needed): `pnpm test`.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { RistrettoPoint, ed25519 } from '@noble/curves/ed25519'
import { createHash } from 'node:crypto'
import {
	blake2AsU8a,
	createKeyMulti,
	cryptoWaitReady,
	ed25519PairFromSeed,
	ed25519Sign,
	encodeAddress,
	sr25519PairFromSeed,
	sr25519Sign,
} from '@polkadot/util-crypto'
import { stringToU8a, u8aToHex, u8aWrapBytes } from '@polkadot/util'
import {
	assertReviewedRuntime,
	checkResumeReview,
	validateLaunchSettings,
	parseWasmHashes,
	DEV_ACCOUNTS,
	configDifferences,
	devKeyProblem,
	launchFeeProblem,
	multisigDepositWarnings,
	multisigProblem,
	pairCodeProblems,
	reserveTopUp,
	seedProblem,
	signatoryKeyProblem,
	signatoryProofMessage,
	signatoryProofProblem,
} from './mainnet-checks.js'
import { EXPECTED_PAIR_CODE_ID } from './mainnet-wasm.js'

test('runtime preflight requires reviewed metadata and a matching client and node spec', () => {
	const bytes = Uint8Array.of(1, 2, 3)
	const digest = createHash('sha256').update(bytes).digest('hex')
	assert.doesNotThrow(() => assertReviewedRuntime('42', digest, '42', '42', bytes))
	for (const spec of ['', '042', '41', '42.0']) {
		assert.throws(() => assertReviewedRuntime(spec, digest, '42', '42', bytes), /spec mismatch/)
	}
	assert.throws(() => assertReviewedRuntime('42', digest, '43', '42', bytes), /spec mismatch/)
	assert.throws(() => assertReviewedRuntime('42', digest, '42', '43', bytes), /spec mismatch/)
	assert.throws(() => assertReviewedRuntime('42', '', '42', '42', bytes), /metadata mismatch/)
	assert.throws(() => assertReviewedRuntime('42', digest, '42', '42', Uint8Array.of(1, 2, 4)), /metadata mismatch/)
	assert.throws(() => assertReviewedRuntime('42', createHash('sha256').digest('hex'), '42', '42', new Uint8Array()), /metadata mismatch/)
})

/** A real public key someone holds the secret of (signatories must be curve points, RCD-10). */
const key = () => u8aToHex(ed25519.getPublicKey(ed25519.utils.randomPrivateKey()))
const srKey = () => u8aToHex(RistrettoPoint.BASE.multiply(1n + (BigInt(u8aToHex(ed25519.utils.randomPrivateKey())) % 2n ** 250n)).toRawBytes())

test('M-22: FINAL_ADMIN must be the 2-of-3 multisig of its three signatories', () => {
	const [a, b, c, deployer, dev] = [key(), key(), key(), key(), key()]
	const multi = u8aToHex(createKeyMulti([a, b, c], 2))
	assert.equal(multisigProblem(multi, [a, b, c], deployer), undefined)
	// SS58 signatories, in any order, give the same multisig.
	assert.equal(multisigProblem(multi, [encodeAddress(c, 137), a, encodeAddress(b)], deployer), undefined)

	assert.match(multisigProblem(u8aToHex(createKeyMulti([a, b, c], 3)), [a, b, c], deployer) ?? '', /not the 2-of-3 multisig/)
	assert.match(multisigProblem(a, [a, b, c], deployer) ?? '', /not the 2-of-3 multisig/, 'a single account is not a multisig')
	assert.match(multisigProblem(multi, [a, b], deployer) ?? '', /exactly 3/)
	assert.match(multisigProblem(multi, [a, b, c, key()], deployer) ?? '', /exactly 3/)
	assert.match(multisigProblem(multi, [a, a, c], deployer) ?? '', /same account twice/)
	assert.match(multisigProblem(u8aToHex(createKeyMulti([a, b, deployer], 2)), [a, b, deployer], deployer) ?? '', /deployer/)
	assert.match(multisigProblem(u8aToHex(createKeyMulti([a, b, dev], 2)), [a, b, dev], deployer, [dev]) ?? '', /dev account/)
	assert.match(multisigProblem(multi, [a, b, 'not-an-address'], deployer) ?? '', /invalid address/)
})

test('R-11: a signatory must be a 32-byte account, not any hex', () => {
	const [a, b, deployer] = [key(), key(), key()]
	for (const odd of ['0x01', a.slice(0, 64), `${a}00`]) {
		const multi = u8aToHex(createKeyMulti([a, b, odd], 2))
		assert.match(multisigProblem(multi, [a, b, odd], deployer) ?? '', /not a 32-byte account/, odd)
	}
})

test('RCD-10: a signatory must be a key someone can hold: not zero, not the identity, not noise', () => {
	const [a, b, deployer] = [key(), key(), key()]
	assert.equal(signatoryKeyProblem(a), undefined, 'ed25519')
	assert.equal(signatoryKeyProblem(srKey()), undefined, 'sr25519 (ristretto255)')
	const zero = `0x${'00'.repeat(32)}`
	const identity = `0x01${'00'.repeat(31)}` // the ed25519 identity point
	// The re-check's case: three "accounts" nobody holds keys for still formed a valid multisig.
	for (const [bad, why] of [
		[zero, /all zeros/],
		[identity, /identity or a small-order/],
		[`0x${'ff'.repeat(32)}`, /not an sr25519 or ed25519 public key/],
	] as const) {
		assert.match(signatoryKeyProblem(bad) ?? '', why)
		const multi = u8aToHex(createKeyMulti([a, b, bad], 2))
		assert.match(multisigProblem(multi, [a, b, bad], deployer) ?? '', why, `was accepted: ${bad}`)
	}
})

test('RCD-10: a dev account written as its hex seed is refused by its derived key', async () => {
	const { GearKeyring } = await import('@gear-js/api')
	const devKeys = await Promise.all(DEV_ACCOUNTS.map(async (d) => u8aToHex((await GearKeyring.fromSuri(d)).publicKey)))
	// //Alice's raw mini-secret: 0x + 64 hex, so seedProblem lets it through.
	const aliceHex = '0xe5be9a5092b81bca64be81d212e7f2f9eba183bb7a90954f7b76361f6edb5c0a'
	assert.equal(seedProblem(aliceHex), undefined)
	const derived = u8aToHex((await GearKeyring.fromSuri(aliceHex)).publicKey)
	assert.match(devKeyProblem(derived, devKeys) ?? '', /public dev account/)
	assert.equal(devKeyProblem(key(), devKeys), undefined)
})

test('M-05 / OD-10: LAUNCH_FEE_VARA=0 is refused, as is anything above the contract cap', () => {
	assert.match(launchFeeProblem(0n) ?? '', /above 0/)
	assert.equal(launchFeeProblem(1n), undefined)
	assert.equal(launchFeeProblem(100n), undefined)
	assert.match(launchFeeProblem(101n) ?? '', /capped at 100/)
})

test('RCD-10: every pair the factory lists must run the reviewed pair code', () => {
	const want = EXPECTED_PAIR_CODE_ID
	const p = (n: number) => `0x${n.toString(16).padStart(64, '0')}`
	assert.deepEqual(pairCodeProblems([[p(1), want], [p(2), want.toUpperCase().replace('0X', '0x')]], want), { failures: [] })
	const rogue = `0x${'66'.repeat(32)}`
	const r = pairCodeProblems([[p(1), want], [p(2), rogue], [p(3), null]], want)
	assert.equal(r.failures.length, 2)
	assert.match(r.failures[0], new RegExp(`${p(2)} runs code ${rogue}, not the reviewed pair`))
	assert.match(r.failures[1], /program missing/)
	assert.match(pairCodeProblems([], want).warning ?? '', /lists no pairs/)
})

test('RCD-10: signatories that cannot pay the first approval deposit are warned about', () => {
	const UNIT = 10n ** 12n
	const base = 20n * UNIT
	const factor = 5n * UNIT
	const ed = 10n * UNIT
	// base + 2 * factor + ED = 40 VARA
	const w = multisigDepositWarnings(
		[
			['a', 40n * UNIT],
			['b', 39n * UNIT],
			['c', 0n],
		],
		base,
		factor,
		ed
	)
	assert.equal(w.length, 2)
	assert.match(w[0], /signatory b holds .* reserves 30000000000000 planck/)
	assert.match(w[1], /signatory c/)
})

test('RCD-10: a resumed run tops the reserve up to RESERVE_VARA, never down', () => {
	assert.equal(reserveTopUp(0n, 5000n), 5000n, 'an interrupted run before TopUpReserve')
	assert.equal(reserveTopUp(1200n, 5000n), 3800n)
	assert.equal(reserveTopUp(5000n, 5000n), 0n)
	assert.equal(reserveTopUp(9000n, 5000n), 0n)
})

/** A signatory that holds its key: its address and a signer of raw or <Bytes>-wrapped text. */
async function holder(type: 'sr25519' | 'ed25519', name: string) {
	await cryptoWaitReady()
	const seed = blake2AsU8a(name)
	const pair = type === 'sr25519' ? sr25519PairFromSeed(seed) : ed25519PairFromSeed(seed)
	const sign = (m: Uint8Array) => (type === 'sr25519' ? sr25519Sign(m, pair) : ed25519Sign(m, pair))
	return {
		address: u8aToHex(pair.publicKey),
		ss58: encodeAddress(pair.publicKey, 137),
		sign: (text: string, wrap = true) => u8aToHex(sign(wrap ? u8aWrapBytes(stringToU8a(text)) : stringToU8a(text))),
	}
}

test('G3-D-07 (RCD-10 a): every signatory must prove it holds its key by signing the proof text', async () => {
	const [a, b, c] = [await holder('sr25519', '//G3a'), await holder('ed25519', '//G3b'), await holder('sr25519', '//G3c')]
	const multi = u8aToHex(createKeyMulti([a.address, b.address, c.address], 2))
	const text = signatoryProofMessage(multi)
	assert.match(text, new RegExp(multi))
	// Wrapped in <Bytes> (polkadot.js extension, apps "Sign and verify") or raw (subkey): both pass.
	assert.equal(signatoryProofProblem(multi, [a.address, b.ss58, c.address], [a.sign(text), b.sign(text, false), c.sign(text)]), undefined)
	// A signature of another text, by another signatory, in another order, or missing: refused.
	const other = signatoryProofMessage(`0x${'99'.repeat(32)}`)
	assert.match(signatoryProofProblem(multi, [a.address, b.address, c.address], [a.sign(text), b.sign(other), c.sign(text)]) ?? '', /entry 2 is not/)
	assert.match(signatoryProofProblem(multi, [a.address, b.address, c.address], [a.sign(text), a.sign(text), c.sign(text)]) ?? '', /entry 2 is not/)
	assert.match(signatoryProofProblem(multi, [a.address, b.address, c.address], [b.sign(text), a.sign(text), c.sign(text)]) ?? '', /entry 1 is not/)
	assert.match(signatoryProofProblem(multi, [a.address, b.address, c.address], [a.sign(text), b.sign(text)]) ?? '', /one signature per/)
	assert.match(signatoryProofProblem(multi, [a.address, b.address, c.address], [a.sign(text), b.sign(text), 'nonsense']) ?? '', /entry 3 is not/)
	assert.match(signatoryProofProblem(multi, [a.address, b.address, c.address], [a.sign(text), b.sign(text), '0x']) ?? '', /entry 3 is not/)
})

test('G3-D-07 (RCD-10 a, inverted): 32 bytes nobody holds pass the curve check but cannot be proved', async () => {
	const [a, b] = [await holder('sr25519', '//G3d'), await holder('ed25519', '//G3e')]
	const h = (s: string) => '0x' + createHash('sha256').update(s).digest('hex')
	// The G3 residual: about half of all random 32-byte values decode as a curve point.
	const decoding = Array.from({ length: 200 }, (_, i) => h('random-' + i)).filter((k) => !signatoryKeyProblem(k))
	assert.ok(decoding.length > 50, `${decoding.length} of 200 random values decode as a key`)
	for (const nobody of [`0x${'ee'.repeat(32)}`, ...decoding.slice(0, 3)]) {
		assert.equal(signatoryKeyProblem(nobody), undefined, 'the curve check alone lets it through')
		const multi = u8aToHex(createKeyMulti([a.address, b.address, nobody], 2))
		const text = signatoryProofMessage(multi)
		// The best anyone can offer for a key nobody holds is someone else's signature.
		assert.match(signatoryProofProblem(multi, [a.address, b.address, nobody], [a.sign(text), b.sign(text), a.sign(text)]) ?? '', /entry 3 is not/)
	}
})

test('config review includes nested gas, VFT identity, fees and exact large amounts even on resume', () => {
	const expected = { vft_code_id: '0xab', fee_bps: 100, gas: { reply_timeout: 10 }, curve_supply: 10n ** 26n }
	const decoded = { ...expected, vft_code_id: '0xAB', curve_supply: expected.curve_supply.toString() }
	assert.deepEqual(configDifferences(expected, decoded), [])
	for (const [field, value] of Object.entries({
		vft_code_id: '0x01', fee_bps: 101, gas: { reply_timeout: 11 }, curve_supply: Number(10n ** 26n),
	})) {
		assert.ok(configDifferences(expected, { ...decoded, [field]: value }).some((msg) => msg.includes(field)))
	}
	assert.match(configDifferences(expected, { ...decoded, gas: {} })[0], /gas.reply_timeout missing/)
	assert.match(configDifferences(expected, { ...decoded, gas: { reply_timeout: 10, extra: 1 } })[0], /gas.extra unreviewed/)
	assert.match(configDifferences(expected, Object.create(decoded))[0], /missing/)
})

test('deployment review rejects duplicate manifest entries and unsafe expected numbers', () => {
	const line = 'a'.repeat(64) + '  launchpad.opt.wasm'
	assert.throws(() => parseWasmHashes(line + '\n' + line), /duplicate/)
	const rounded = Number.MAX_SAFE_INTEGER + 1
	assert.match(configDifferences({ gas: rounded }, { gas: String(rounded) })[0], /unsafe/)
})

test('constructor bounds use the current deposit and reject out-of-range caps before upload', () => {
	const unit = 10n ** 12n
	const cfg = { raise: 100n * unit, gradFee: 25n * unit, reserve: unit, launchFee: unit,
		maxLaunchesPerDay: 10_000, snipeWindow: 1200, snipeMaxBuyBps: 10, creatorMaxBps: 10 }
	validateLaunchSettings(cfg, unit)
	for (const patch of [{maxLaunchesPerDay:0}, {maxLaunchesPerDay:10_001}, {snipeWindow:1201},
		{snipeMaxBuyBps:9}, {creatorMaxBps:9}, {creatorMaxBps:10001}, {raise:99n*unit}, {gradFee:25n*unit+1n},
		{gradFee:unit-1n}, {launchFee:unit+1n}, {reserve:2n**128n}]) {
		assert.throws(() => validateLaunchSettings({...cfg, ...patch}, unit))
	}
})

test('resumption checks the confirmed top-up and configuration again', () => {
	checkResumeReview([], 5n, 15n, 20n)
	assert.throws(() => checkResumeReview(['Config changed'], 5n, 15n, 20n))
	assert.throws(() => checkResumeReview([], 5n, 16n, 20n))
	assert.throws(() => checkResumeReview([], 5n, 14n, 20n))
})
