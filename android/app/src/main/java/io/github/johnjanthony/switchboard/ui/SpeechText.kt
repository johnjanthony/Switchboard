package io.github.johnjanthony.switchboard.ui

import org.commonmark.ext.gfm.strikethrough.StrikethroughExtension
import org.commonmark.ext.gfm.tables.TableCell
import org.commonmark.ext.gfm.tables.TableRow
import org.commonmark.ext.gfm.tables.TablesExtension
import org.commonmark.node.AbstractVisitor
import org.commonmark.node.Code
import org.commonmark.node.CustomNode
import org.commonmark.node.FencedCodeBlock
import org.commonmark.node.HardLineBreak
import org.commonmark.node.Heading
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
 * longer than [maxLength], which a speech engine would refuse whole.
 */
fun speechParts(text: String, format: String, maxLength: Int = 3500): List<String> {
	val lines = if (format == "markdown") markdownLines(text) else text.lines()
	return lines.map { it.trim() }.filter { it.isNotEmpty() }.flatMap { splitAtWords(it, maxLength) }
}

private fun markdownLines(text: String): List<String> {
	val out = StringBuilder()
	parser.parse(text).accept(object : AbstractVisitor() {
		override fun visit(node: Text) { out.append(node.literal) }
		override fun visit(node: Code) { out.append(node.literal) }
		override fun visit(node: SoftLineBreak) { out.append(' ') }
		override fun visit(node: HardLineBreak) { out.append('\n') }
		override fun visit(node: FencedCodeBlock) { out.append(node.literal).append('\n') }
		override fun visit(node: IndentedCodeBlock) { out.append(node.literal).append('\n') }
		override fun visit(node: Heading) { visitChildren(node); out.append('\n') }
		override fun visit(node: Paragraph) { visitChildren(node); out.append('\n') }
		override fun visit(node: CustomNode) {
			visitChildren(node)
			if (node is TableCell && node.next != null) out.append(", ")
			if (node is TableRow) out.append('\n')
		}
	})
	return out.lines()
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
