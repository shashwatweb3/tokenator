import { z } from 'zod'

import { EXPLORER } from '@/lib/consts'

class TransientMarketError extends Error {}

// Only read-only market queries opt in. Wait beyond the indexer's one-second cache.
export const marketReadPolicy = {
	retry: (failures: number, error: unknown) => failures === 0 && error instanceof TransientMarketError,
	retryDelay: 1500,
}
/** POST a query to the indexer and check the answer against `schema` (audit P4C-11). */
export async function gql<S extends z.ZodType>(query: string, variables: Record<string, unknown>, schema: S, signal?: AbortSignal): Promise<z.output<S>> {
	const res = await fetch(EXPLORER.BACK, {
		method: 'POST',
		cache: 'no-store',
		signal,
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ query, variables }),
	})
	const json = (await res.json().catch(() => null)) as {
		data?: unknown
		errors?: { message: string; extensions?: { code?: string } }[]
	} | null
	if (res.status === 504 || ((res.ok || res.status === 500) && Array.isArray(json?.errors) && json.errors.some((e) =>
		e?.extensions?.code === 'QUERY_TIMEOUT' || e?.extensions?.code === 'TIMEOUT'))) {
		const Timeout = res.headers.has('retry-after') ? Error : TransientMarketError
		throw new Timeout('Explorer request timed out. Try again.')
	}
	if ((res.status === 502 || res.status === 503) && !res.headers.has('retry-after')) {
		throw new TransientMarketError(`Explorer responded ${res.status}`)
	}
	if (!res.ok) throw new Error(`Explorer responded ${res.status}`)
	if (!json) throw new Error('The explorer sent data in an unexpected shape')
	if (json.errors?.length || !json.data) throw new Error(json.errors?.[0]?.message ?? 'Explorer error')
	const parsed = schema.safeParse(json.data)
	if (!parsed.success) throw new Error('The explorer sent data in an unexpected shape')
	return parsed.data
}

export function timeAgo(iso: string) {
	const s = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000))
	if (s < 60) return `${s}s ago`
	if (s < 3600) return `${Math.floor(s / 60)}m ago`
	if (s < 86400) return `${Math.floor(s / 3600)}h ago`
	return `${Math.floor(s / 86400)}d ago`
}
