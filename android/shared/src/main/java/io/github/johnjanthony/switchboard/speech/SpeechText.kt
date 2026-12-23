package io.github.johnjanthony.switchboard.speech

import org.commonmark.ext.gfm.strikethrough.StrikethroughExtension
import org.commonmark.ext.gfm.tables.TableBlock
import org.commonmark.ext.gfm.tables.TableBody
import org.commonmark.ext.gfm.tables.TableCell
import org.commonmark.ext.gfm.tables.TableRow
import org.commonmark.ext.gfm.tables.TablesExtension
import org.commonmark.node.AbstractVisitor
import org.commonmark.node.Code
import org.commonmark.node.CustomBlock
import org.commonmark.node.CustomNode
import org.commonmark.node.FencedCodeBlock
import org.commonmark.node.HardLineBreak
import org.commonmark.node.Heading
import org.commonmark.node.HtmlBlock
import org.commonmark.node.HtmlInline
import org.commonmark.node.IndentedCodeBlock
import org.commonmark.node.Paragraph
import org.commonmark.node.SoftLineBreak
import org.commonmark.node.Text
import org.commonmark.parser.Parser

private val parser: Parser by lazy {
	Parser.builder().extensions(listOf(TablesExtension.create(), StrikethroughExtension.create())).build()
}

/**
 * A message as the parts to speak, one per paragraph, list item, table row or code line, so
 * the voice pauses between them. Markdown loses its symbols and link addresses. No part is
 * longer than [maxLength], which a speech engine would refuse whole. With [skipBlocks] a code
 * block or a table is one part that gives its size and says it was not read.
 */
fun speechParts(text: String, format: String, maxLength: Int = 3500, skipBlocks: Boolean = false): List<String> {
	val lines = if (format == "markdown") markdownLines(text, skipBlocks) else text.lines()
	return lines.map { it.trim() }.filter { it.isNotEmpty() }.flatMap { splitAtWords(it, maxLength) }
}

/** What a document is called aloud: its file name in words, without a leading date. */
fun documentTitle(filename: String): String {
	val name = filename.substringBeforeLast('.').replace(Regex("^\\d{4}-\\d{2}-\\d{2}[-_ ]+"), "")
	// A name that is only a date keeps its dashes.
	if (name.none { it.isLetter() }) return name
	return name.split('-', '_', ' ').filter { it.isNotEmpty() }.joinToString(" ").replaceFirstChar { it.uppercase() }
}

private fun markdownLines(text: String, skipBlocks: Boolean): List<String> {
	val out = StringBuilder()
	fun codeBlock(code: String) {
		if (skipBlocks) out.append("Code block, ${counted(code.trimEnd('\n').lines().size, "line")}, not read.") else out.append(code)
		out.append('\n')
	}
	parser.parse(text).accept(object : AbstractVisitor() {
		override fun visit(node: Text) { out.append(node.literal) }
		override fun visit(node: Code) { out.append(node.literal) }
		override fun visit(node: SoftLineBreak) { out.append(' ') }
		override fun visit(node: HardLineBreak) { out.append('\n') }
		override fun visit(node: FencedCodeBlock) { codeBlock(node.literal) }
		override fun visit(node: IndentedCodeBlock) { codeBlock(node.literal) }
		override fun visit(node: HtmlInline) { out.append(withoutTags(node.literal, INLINE_TAG)) }
		override fun visit(node: HtmlBlock) { out.append(withoutTags(node.literal, BLOCK_TAG)).append('\n') }
		override fun visit(node: Heading) { visitChildren(node); out.append('\n') }
		override fun visit(node: Paragraph) { visitChildren(node); out.append('\n') }
		override fun visit(node: CustomBlock) {
			if (node is TableBlock && skipBlocks) {
				out.append("Table, ${counted(bodyRows(node), "row")}, not read.\n")
			} else {
				visitChildren(node)
			}
		}
		override fun visit(node: CustomNode) {
			visitChildren(node)
			if (node is TableCell && node.next != null) out.append(", ")
			if (node is TableRow) out.append('\n')
		}
	})
	return out.lines()
}

// Markdown takes anything in angle brackets for a page's markup, and agents write <repo> and
// List<String>. Only what really is markup goes; within a line, only in lower case.
private const val INLINE_NAMES = "a|b|i|em|strong|u|s|sub|sup|kbd|span|code|small|font|img|br"
private val INLINE_TAG = Regex("</?(?:$INLINE_NAMES)(?:\\s[^<>]*)?/?>")
private val BLOCK_TAG = Regex(
	"</?(?:$INLINE_NAMES|details|summary|p|div|center|table|thead|tbody|tr|td|th|ul|ol|li|dl|dt|dd|hr|pre|blockquote|h[1-6])(?:\\s[^<>]*)?/?>",
	RegexOption.IGNORE_CASE,
)
private val LINE_ENDING_TAG = Regex("<(?:br|hr|/p|/div|/summary|/li|/tr|/h[1-6])\\s*/?>", RegexOption.IGNORE_CASE)
private val COMMENT = Regex("<!--.*?-->", RegexOption.DOT_MATCHES_ALL)

private fun withoutTags(html: String, tag: Regex): String =
	html.replace(COMMENT, "").replace(LINE_ENDING_TAG, "\n").replace(tag, "")

private fun counted(count: Int, noun: String) = if (count == 1) "1 $noun" else "$count ${noun}s"

private fun bodyRows(table: TableBlock): Int {
	val body = generateSequence(table.firstChild) { it.next }.firstOrNull { it is TableBody } ?: return 0
	return generateSequence(body.firstChild) { it.next }.count { it is TableRow }
}

private fun splitAtWords(line: String, maxLength: Int): List<String> {
	val parts = mutableListOf<String>()
	var rest = line
	while (rest.length > maxLength) {
		val cut = rest.lastIndexOf(' ', maxLength).takeIf { it > 0 } ?: maxLength
		parts.add(rest.substring(0, cut))
		rest = rest.substring(cut).trimStart()
	}
	if (rest.isNotEmpty()) parts.add(rest)
	return parts
}
