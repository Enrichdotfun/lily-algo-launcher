export type Charity = {
  id: string
  name: string
  slug: string
  logo?: string
  website?: string
  city?: string
  state?: string
  country?: string
}

export type CharityBeneficiary = {
  charityId: string
  weight: number
}

const API = 'https://fun-block.pump.fun/donate'

async function donateJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Referer: 'https://pump.fun/create',
      ...init?.headers,
    },
  })
  if (!response.ok) throw new Error(`Donate ${response.status}`)
  return await response.json()
}

export async function searchCharities(_apiKey: string, term: string): Promise<Charity[]> {
  const cleanTerm = term.trim()
  if (cleanTerm.length < 2) return []
  const path = `/charities/search?term=${encodeURIComponent(cleanTerm)}&limit=12`
  const json = await donateJson<{ response: Charity[] }>(path)
  return json.response.filter((item) => item.id && item.name)
}

export async function createDonationConfig(_apiKey: string, beneficiaries: CharityBeneficiary[]): Promise<string> {
  const apiKey = _apiKey.trim()
  if (!apiKey) throw new Error('Add charity config ID or donate API key')
  const clean = beneficiaries.filter((item) => item.charityId && item.weight > 0).slice(0, 5)
  if (clean.length === 0) throw new Error('Pick charity')
  const body = {
    charityBeneficiaries: clean.map((item) => ({
      charityId: item.charityId,
      weight: Math.max(1, Math.round(item.weight)),
    })),
  }
  const json = await donateJson<{ id: { base58: string } }>('/configs', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
  })
  return json.id.base58
}
