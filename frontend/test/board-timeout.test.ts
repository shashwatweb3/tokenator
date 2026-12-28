import { afterEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { gql } from '@/components/sections/tokens/curve/curve-tables'

vi.mock('@/lib/consts', () => ({ EXPLORER: { BACK: 'http://127.0.0.1:1/graphql' } }))
afterEach(() => { vi.unstubAllGlobals() })
it.each([200, 500, 504])('returns a safe timeout for status %i and accepts the next response', async (status) => {
	const schema = z.object({ rows: z.array(z.number()) })
	const failed = { errors: [{ message: 'private SQL details', extensions: { code: status === 504 ? 'TIMEOUT' : 'QUERY_TIMEOUT' } }] }
	const ok = { data: { rows: [1] } }
	vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json(failed, { status })).mockResolvedValueOnce(Response.json(ok)))
	await expect(gql('query Board', {}, schema)).rejects.toThrow(/^Explorer request timed out\. Try again\.$/)
	await expect(gql('query Board', {}, schema)).resolves.toEqual(ok.data)
})

it('retries only transient market reads once beyond cache expiry with the identical request', async () => {
	const { QueryClient } = await import('@tanstack/react-query')
	const { marketReadPolicy } = await import('@/components/sections/tokens/curve/curve-tables')
	const schema = z.object({ rows: z.array(z.number()) })
	const failed = { errors: [{ message: 'private', extensions: { code: 'QUERY_TIMEOUT' } }] }
	const fetcher = vi.fn().mockResolvedValueOnce(Response.json(failed)).mockResolvedValueOnce(Response.json({ data: { rows: [1] } }))
	vi.stubGlobal('fetch', fetcher)
	const client = new QueryClient()
	expect(marketReadPolicy.retryDelay).toBeGreaterThan(1000)
	await expect(client.fetchQuery({ ...marketReadPolicy, queryKey: ['market'], queryFn: ({ signal }) =>
		gql('query Board', {}, schema, signal) })).resolves.toEqual({ rows: [1] })
	expect(fetcher).toHaveBeenCalledTimes(2)
	expect(fetcher.mock.calls[0][1].body).toEqual(fetcher.mock.calls[1][1].body)
	expect(fetcher.mock.calls.every(([, options]) => options.cache === 'no-store' && options.signal)).toBe(true)
	client.clear()
})

it('does not retry permanent errors, rate limits, cancellation or a second timeout', async () => {
	const { marketReadPolicy } = await import('@/components/sections/tokens/curve/curve-tables')
	for (const status of [400, 403, 429, 500, 502, 503, 504, 200]) {
		vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ data: {} }, { status })))
		const error = await gql('query Board', {}, z.object({ rows: z.array(z.number()) })).catch(e => e)
		expect(marketReadPolicy.retry(0, error)).toBe([502, 503, 504].includes(status))
		expect(marketReadPolicy.retry(1, error)).toBe(false)
	}
	expect(marketReadPolicy.retry(0, new DOMException('Cancelled', 'AbortError'))).toBe(false)
})

it('respects an explicit server retry delay and never retries a market rate limit', async () => {
	const { marketReadPolicy } = await import('@/components/sections/tokens/curve/curve-tables')
	for (const status of [429, 502, 503, 504]) {
		vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({}, { status, headers: { 'Retry-After': '60' } })))
		const error = await gql('query Board', {}, z.object({})).catch(e => e)
		expect(marketReadPolicy.retry(0, error)).toBe(false)
	}
})
