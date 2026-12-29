// What the session last said, for the phone's board and Operator (POST /sessions/{sid}/last_words).

import { isNothingNew } from './turn-end'

// The server keeps less, and says that it cut: this only spares it a runaway answer.
const MAX_SENT = 20_000

export type LastWords = { text: string; failed: boolean; said_at: number }

// Null when the turn left nothing worth showing: it was stopped, or it said nothing or
// "nothing new", so that what was said before it stays.
export function lastWordsReport(reason: string, said: string, why: string, at: number): LastWords | null {
	if (reason === 'aborted') return null
	if (reason !== 'answer') return { text: why.trim() || 'the engine gave no reason', failed: true, said_at: at }
	return isNothingNew(said) ? null : { text: said.trim().slice(-MAX_SENT), failed: false, said_at: at }
}
