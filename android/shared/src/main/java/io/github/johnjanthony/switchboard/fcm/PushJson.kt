package io.github.johnjanthony.switchboard.fcm

import io.github.johnjanthony.switchboard.stringOrNull
import org.json.JSONArray
import org.json.JSONObject

/** A push as the phone keeps it on disk. */
fun pushToJson(push: PushMessage): JSONObject = with(push) {
	JSONObject()
		.put("convId", convId).put("messageId", messageId).put("type", type).put("sender", sender)
		.putOpt("conversationTitle", conversationTitle).putOpt("title", title).put("body", body).put("format", format).put("cut", cut)
		.putOpt("spoken", spoken).put("suggestions", JSONArray(suggestions)).putOpt("requestId", requestId)
		.putOpt("sessionId", sessionId).putOpt("filename", filename)
}

fun pushFromJson(json: JSONObject) = PushMessage(
	convId = json.getString("convId"),
	messageId = json.getString("messageId"),
	type = json.getString("type"),
	sender = json.getString("sender"),
	conversationTitle = json.stringOrNull("conversationTitle"),
	title = json.stringOrNull("title"),
	body = json.getString("body"),
	format = json.getString("format"),
	cut = json.getBoolean("cut"),
	spoken = json.stringOrNull("spoken"),
	suggestions = json.getJSONArray("suggestions").let { array -> List(array.length()) { array.getString(it) } },
	requestId = json.stringOrNull("requestId"),
	sessionId = json.stringOrNull("sessionId"),
	filename = json.stringOrNull("filename"),
)
