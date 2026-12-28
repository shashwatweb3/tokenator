import React from 'react'
import { renderToStaticMarkup as render } from 'react-dom/server'
import { it, expect, vi } from 'vitest'
import { parseLaunchpadConfig } from '@/lib/curve/terms'
import { describeError } from '@/lib/curve/errors'
import { SMALL_AMOUNTS } from '@/lib/curve/disclosures'
import { ConfirmCreate } from '@/components/sections/tokens/create-token/confirm'
import { HomepageFAQ } from '@/components/sections/homepage/faq'

const state = vi.hoisted(() => ({ config: undefined as unknown, mode: 'curve', sponsored: true }))
vi.mock('@/lib/consts', async importOriginal => ({
	...await importOriginal<typeof import('@/lib/consts')>(), CURVE_ENABLED: true, TURNSTILE_SITE_KEY: '',
}))
vi.mock('jotai', () => ({ useAtom: () => [state.mode, () => {}] }))
vi.mock('@/components/sections/tokens/create-token', () => ({ launchModeAtom: {}, createdTokenAtom: {}, stepAtom: {} }))
vi.mock('@/components/sections/tokens/create-token/created', () => ({ Created: () => null }))
vi.mock('@/lib/hooks/use-auth', () => ({ useAuth: () => ({ walletAccount: { decodedAddress: '0x01' } }) }))
vi.mock('@/lib/sails/use-send-message-factory', () => ({ useMessages: () => null, useResolveSpawn: () => null }))
vi.mock('@/lib/sails/use-launchpad', () => ({ useLaunchpad: () => ({ config: state.config, canWrite: true }), vouchersEnabled: () => state.sponsored }))
vi.mock('@gear-js/react-hooks', () => ({ useAlert: () => ({}) }))
vi.mock('@/components/sections/tokens/curve/queued-changes', () => ({ QueuedChangesNotice: () => null }))
vi.mock('next/image', () => ({ default: () => null }))
vi.mock('next/link', () => ({ default: 'a' }))
vi.mock('@/components/ui/input', () => ({ Input: () => null }))
vi.mock('@/components/ui/sprite', () => ({ Sprite: () => null }))
vi.mock('@/components/ui/accordion', () => ({ Accordion: 'div', AccordionTrigger: 'div', AccordionItem: 'div', AccordionContent: 'div' }))

const VARA = BigInt(10) ** BigInt(12)
const rawConfig = {
	raise_target_vara: '1414000000000000000',
	graduation_fee_vara: '235666000000000000',
	pair_creation_fee_vara: VARA.toString(),
	fee_bps: 100,
	creator_fee_bps: 50,
	graduation_creator_share_bps: 5000,
	min_trade_vara: VARA.toString(),
	total_supply: '0x033b2e3c9fd0803ce8000000',
	curve_supply: '0x0295be96e640669720000000',
	token_decimals: 18,
	graduation_timeout_blocks: 1200,
	addrs: { treasury: `0x${'A'.repeat(64)}` },
	launch_fee_vara: '0x000000000000000000000000e8d4a51000',
	snipe_window_blocks: 20,
	snipe_max_buy_bps: 100,
	creator_max_bps: 1000,
	graduation: { listing_deadline_blocks: 201_600, stuck_timeout_blocks: 201_600, pair_settle_blocks: 313 },
}


const draw = () => {
	const url = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:fixture')
	try {
		return render(<ConfirmCreate data={{ name:'Moon',symbol:'MOON',external_links:{},decimals:18 } as never} />)
	} finally { url.mockRestore() }
}
it('renders fee, cap, deadline, sponsor, disabled and Classic variants', () => {
	expect(draw()).toContain('Loading')
	state.config = parseLaunchpadConfig(rawConfig)
	const shown = draw()
	for (const text of ['1 VARA launch fee','20 blocks','Selling does not reset','201,600 blocks','one extra listing interval','Gas sponsored by Tokenator']) expect(shown).toContain(text)
	state.config = parseLaunchpadConfig({...rawConfig,launch_fee_vara:'0',snipe_window_blocks:0})
	state.sponsored = false
	const free = draw()
	expect(free).not.toContain('Selling does not reset')
	expect(free).not.toContain('Gas sponsored by Tokenator')
	expect(free).toContain('0 VARA launch fee')
	state.mode = 'classic'
	expect(draw()).not.toContain('Graduation deadlines')
})
it('renders the FAQ and distinguishes retry, recovery and payout limits', () => {
	const faq = render(<HomepageFAQ />)
	expect(faq).toContain('one original listing interval')
	expect(faq).toContain('each wallet may buy only a capped share')
	expect(faq).not.toContain('and shut the token down')
	const error = (retryable: boolean) => render(<p>{describeError({ failure: {step: 1,reason:'Busy',retryable} })}</p>)
	expect(error(true)).toContain('Anyone can retry')
	expect(error(false)).not.toContain('Anyone can retry')
	expect(describeError({belowExistentialDeposit:null})).toContain('64')
	expect(render(<p>{SMALL_AMOUNTS}</p>)).toMatch(/1,023.*64.*per launch/)
})
