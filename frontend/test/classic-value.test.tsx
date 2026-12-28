import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { useMessages, useResolveSpawn } from '@/lib/sails/use-send-message-factory'

const tx = vi.hoisted(() => ({
	withAccount: vi.fn(), withValue: vi.fn(), calculateGas: vi.fn(),
	signAndSend: vi.fn(async () => ({ response: async () => '0x' + '11'.repeat(32) })),
}))
vi.mock('@/lib/sails/meme-factory', () => ({
	SailsProgram: class {
		memeFactory = {
			createFungibleProgram: () => tx, resolveSpawn: () => tx,
			subscribeToSpawnPendingEvent: async () => () => {},
		}
	},
}))
vi.mock('@/lib/sails/use-launchpad', () => ({ WouldFailError: Error }))
vi.mock('@/lib/hooks/use-auth', () => ({ useAuth: () => ({ walletAccount: { address: 'synthetic' } }) }))
vi.mock('@gear-js/react-hooks', () => ({
	useApi: () => ({ api: {}, isApiReady: true }), useAlert: () => ({ success: vi.fn() }),
}))

it('attaches one VARA once on creation and nothing on resolution', async () => {
	let send!: ReturnType<typeof useMessages>
	let resolve!: ReturnType<typeof useResolveSpawn>
	function Hooks() {
		send = useMessages()
		resolve = useResolveSpawn()
		return null
	}
	renderToStaticMarkup(<Hooks />)
	await send('createFungibleProgram', {
		name: 'Fresh', symbol: 'FRSH', decimals: 0, description: 'Fresh token',
		external_links: { image: 'image', website: null, telegram: null, twitter: null, discord: null, tokenomics: null },
		initial_supply: '2', max_supply: '3', admin_id: `0x${'22'.repeat(32)}`,
	})
	expect(tx.withValue.mock.calls).toEqual([[BigInt(1e12)]])
	await resolve(`0x${'11'.repeat(32)}`)
	expect(tx.withValue).toHaveBeenCalledTimes(1)
	expect(tx.signAndSend).toHaveBeenCalledTimes(2)
})
