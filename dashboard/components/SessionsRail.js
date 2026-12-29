import { html, useEffect, useRef, useState } from "../vendor/htm-preact.js";
import {
	sessionChip,
	sessionModelChip,
	sessionModChip,
	sessionAgeSeconds,
	formatAge,
	sortSessionEntries,
	serverOffline,
	sessionLabel,
	needsAttention,
	wakePathHint,
	isConvenable,
	isActive,
	canStop,
	canHandOff,
	isHandingOff,
	sessionReplyNote,
} from "../derive.js";
import { renderMarkdown } from "../markdown.js";

// How long "Really stop?" or "Really hand off?" stands before the button is a plain one again.
const CONFIRM_MS = 4000;

// Sessions roster: every Claude Code session the hub knows about, conversation
// or not. Lives in the left rail above the conversation list; independently
// collapsible. Convenable rows (active/idle/awaiting_human/awaiting_agent) get
// a selection checkbox; selecting one or more shows the convene footer bar.
export function SessionsRail({ store, collapsed }) {
	const state = store.getState();
	const showEnded = state.ui.showEndedSessions;
	const allEntries = sortSessionEntries(state.sessions);
	const activeEntries = allEntries.filter(({ record }) => record.state !== 'ended' && record.state !== 'lost');
	const endedEntries = allEntries.filter(({ record }) => record.state === 'ended' || record.state === 'lost');
	const entries = showEnded ? allEntries : activeEntries;
	const offline = serverOffline(state.widget.serverAt, Date.now());
	const selectedIds = state.ui.selectedSessionIds;
	const [conveneTarget, setConveneTarget] = useState("new");
	const [conveneTitle, setConveneTitle] = useState("");
	// The button clicked once, as "stop <id>" or "handoff <id>", waiting for the confirming click.
	const [asked, setAsked] = useState(null);
	const [draft, setDraft] = useState("");
	const wordsBox = useRef(null);
	// A question stands at the end of what was said, so each text opens there.
	useEffect(() => {
		if (wordsBox.current) wordsBox.current.scrollTop = wordsBox.current.scrollHeight;
	}, [state.ui.openSessionId, state.lastWords && state.lastWords.said_at]);

	const activeConversations = Object.entries(state.conversations)
		.filter(([, c]) => isActive(c && c.meta))
		.map(([id, c]) => ({ id, title: (c.meta && c.meta.title) || id }));

	const askTwice = (e, key, act) => {
		e.stopPropagation();
		if (asked === key) {
			setAsked(null);
			act();
			return;
		}
		setAsked(key);
		setTimeout(() => setAsked((now) => (now === key ? null : now)), CONFIRM_MS);
	};

	const onConvene = () => {
		const title = conveneTarget === "new" ? (conveneTitle || null) : null;
		store.conveneSelected({ target: conveneTarget, title });
		setConveneTarget("new");
		setConveneTitle("");
	};

	if (collapsed) {
		return html`
			<div class="rail-icons">
				${entries.map(({ id, record }) => {
					const chip = sessionChip(record);
					const attn = needsAttention(record, state.sessionAcks[id]);
					return html`
						<button
							key=${id}
							class=${"conv-dot" + (selectedIds.includes(id) ? " selected" : "")}
							title=${sessionLabel(record)}
							onClick=${() => {
								record.conversation_id && store.selectConversation(record.conversation_id);
								store.ackSession(id);
								store.toggleSessionSelected(id);
							}}
						>
							<span class=${"lamp session-lamp " + chip.cls}></span>
							${attn ? html`<span class="badge attn-badge">!</span>` : null}
						</button>
					`;
				})}
			</div>
		`;
	}

	const sendReply = (id) => {
		if (!draft.trim()) return;
		store.replyToSession(id, draft.trim());
		setDraft("");
	};

	// The end of what the session last said, with all of it and a reply box once it is clicked.
	const renderLastWords = (id, record) => {
		const isOpen = state.ui.openSessionId === id;
		const words = isOpen ? state.lastWords : null;
		return html`
			<li class=${"session-last" + (isOpen ? " open" : "")} key=${`last ${id}`}>
				<button class="session-last-line" title="Read it all and reply" onClick=${() => { setDraft(""); store.ackSession(id); store.openSessionWords(id); }}>${record.last_line}</button>
				${words ? html`
					${words.cut ? html`<div class="session-last-note">(the start is cut)</div>` : null}
					${words.failed
						? html`<div class="session-last-text failed" ref=${wordsBox}>${words.text}</div>`
						: html`<div class="session-last-text" ref=${wordsBox} dangerouslySetInnerHTML=${{ __html: renderMarkdown(words.text || "") }}></div>`}
					<form class="session-last-reply" onSubmit=${(e) => { e.preventDefault(); sendReply(id); }}>
						<textarea rows="2" placeholder="Reply to this session" value=${draft}
							onInput=${(e) => setDraft(e.target.value)}
							onKeyDown=${(e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendReply(id); } }}></textarea>
						<button type="submit" disabled=${!draft.trim()}>Send</button>
					</form>
					${state.sessionReply ? html`<div class="session-last-note">${sessionReplyNote(state.sessionReply)}</div>` : null}
				` : null}
			</li>
		`;
	};

	const renderSessionRow = ({ id, record }) => {
		const chip = sessionChip(record);
		const age = formatAge(sessionAgeSeconds(record, Date.now()));
		const ring = record.context_pct != null ? `${Math.round(record.context_pct * 100)}%` : "";
		const modelChip = sessionModelChip(record);
		const modChip = sessionModChip(record);
		const convenable = isConvenable(record);
		const attn = needsAttention(record, state.sessionAcks[id]);
		const tooltipParts = [
			record.cwd, record.last_transition_source, wakePathHint(record),
		].filter(Boolean);
		return html`
			<li class="session-row" key=${id}
				onClick=${() => {
					record.conversation_id && store.selectConversation(record.conversation_id);
					store.ackSession(id);
				}}
				title=${tooltipParts.join(" - ")}>
				${convenable ? html`
					<input type="checkbox" class="session-check" checked=${selectedIds.includes(id)}
						onClick=${(e) => { e.stopPropagation(); store.toggleSessionSelected(id); }} />
				` : html`<span class="session-check-spacer"></span>`}
				<span class=${"session-chip " + chip.cls}>${chip.label}</span>
				<span class="session-project">${sessionLabel(record)}</span>
				${attn ? html`<span class="session-attn" title="needs you"></span>` : null}
				<span class="session-meta">
					${record.sender ? html`<span class="session-sender">${record.sender}</span>` : null}
					${modelChip ? html`<span class=${modelChip.cls} ...${modelChip.title ? { title: modelChip.title } : {}}>${modelChip.text}</span>` : null}
					${modChip ? html`<span class=${modChip.cls} title=${modChip.title}>${modChip.text}</span>` : null}
					${ring ? html`<span class="session-ring">${ring}</span>` : null}
					${record.stop_pending ? html`<span class="session-stopping">Stopping...</span>`
						: canStop(record) ? html`
							<button class=${"session-stop" + (asked === `stop ${id}` ? " asked" : "")}
								title="End its turn, the command it is running and its background agents"
								onClick=${(e) => askTwice(e, `stop ${id}`, () => store.stopSession(id))}>${asked === `stop ${id}` ? "Really stop?" : "Stop"}</button>
						` : null}
					${isHandingOff(record) ? html`<span class="session-stopping">Handing off...</span>`
						: canHandOff(record) ? html`
							<button class=${"session-handoff" + (asked === `handoff ${id}` ? " asked" : "")}
								title="It saves its notes, then a fresh session takes over its terminal and conversation"
								onClick=${(e) => askTwice(e, `handoff ${id}`, () => store.handOffSession(id))}>${asked === `handoff ${id}` ? "Really hand off?" : "Hand off"}</button>
						` : null}
					<span class="session-age">${age}</span>
					${record.conversation_id ? html`<span class="session-linked">⇢</span>` : null}
				</span>
			</li>
			${record.last_line ? renderLastWords(id, record) : null}
		`;
	};

	return html`
		<section class="sessions-rail">
			${offline ? html`<div class="sessions-sensor-offline">server offline - sessions may be stale</div>` : null}
				<ul class="sessions-list">
					${activeEntries.map(renderSessionRow)}
					${endedEntries.length > 0 ? html`
						<li class="conv-divider clickable" onClick=${() => store.setShowEndedSessions(!showEnded)}>
							<span class="conv-divider-caret">${showEnded ? "▾" : "▸"}</span>
							${showEnded ? "Hide" : "Show"} ${endedEntries.length} ended
						</li>
					` : null}
					${showEnded ? endedEntries.map(renderSessionRow) : null}
				</ul>
				${selectedIds.length > 0 ? html`
					<div class="sessions-convene-bar">
						<span class="sessions-convene-count">${selectedIds.length} selected</span>
						<select class="sessions-convene-target" value=${conveneTarget}
							onChange=${(e) => setConveneTarget(e.target.value)}>
							<option value="new">New conversation</option>
							${activeConversations.map((c) => html`<option value=${c.id}>${c.title}</option>`)}
						</select>
						${conveneTarget === "new" ? html`
							<input class="sessions-convene-title" type="text" placeholder="Title (optional)"
								value=${conveneTitle} onInput=${(e) => setConveneTitle(e.target.value)} />
						` : null}
						<button class="sessions-convene-btn" onClick=${onConvene}>Convene</button>
					</div>
				` : null}
		</section>
	`;
}
