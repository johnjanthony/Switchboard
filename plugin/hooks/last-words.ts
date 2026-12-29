// What the session last said, for the phone's board and Operator (POST /sessions/{sid}/last_words).

import { isNothingNew, offeredReplies } from './turn-end'

// The server keeps less, and says that it cut: this only spares it a runaway answer.
const MAX_SENT = 20_000

export type LastWords = { text: string; failed: boolean; said_at: number }

// Null when the turn left nothing worth showing: it was stopped, or it said nothing or
// "nothing new", so that what was said before it stays. isTold: the turn's prompt carried
// AWAY_NOTE, which asks for a line of replies; in any other turn such a line is prose.
export function lastWordsReport(reason: string, said: string, why: string, at: number, isTold = false): LastWords | null {
	if (reason === 'aborted') return null
	if (reason !== 'answer') return { text: why.trim() || 'the engine gave no reason', failed: true, said_at: at }
	const text = isTold ? offeredReplies(said).text : said
	return isNothingNew(text) ? null : { text: text.trim().slice(-MAX_SENT), failed: false, said_at: at }
}
