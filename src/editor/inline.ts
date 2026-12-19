/**
 * A small inline-markdown renderer, for places where CodeMirror's own
 * decorations can't reach: text that lives inside a widget.
 *
 * Table cells are the reason this exists. A cell's content is rendered by us
 * into widget DOM, so the live-preview decorations — which only apply to text
 * still in the document flow — never touch it, and `**bold**` would show up
 * literally. This walks the cell text and builds the same set of elements the
 * editor uses elsewhere, including `data-wikilink` and `data-tag` hooks so the
 * existing click handlers keep working unchanged.
 *
 * Everything is built with createElement/createTextNode. No innerHTML is used
 * with note content anywhere in here.
 */

import { attachmentUrl, resolveEmbed, resolveLinkFrom } from '../core/vault'
import { resolveVars, varText, type FrontmatterValue } from '../core/markdown'
import { decodeLinkPath, mediaClass } from '../core/util'
import { WIKI_INNER, splitWikiInner, unescapeWiki } from '../core/wikilink'
import { requestLightbox } from './context'
import { MD_URL } from './links'

interface Ctx {
  /** Path of the note the text came from, for resolving relative embeds. */
  notePath: string
  /**
   * The note's properties, so `$(client)` in a table cell reads as the value
   * it does everywhere else. A cell is text in a widget, which the editor's
   * own decorations cannot reach — the same reason `**bold**` is handled here.
   */
  vars?: Record<string, FrontmatterValue>
  /** Rich text: a value is a way in to the form that owns it. */
  varsClickable?: boolean
}

/** Ordered by precedence: earlier patterns win at the same position. */
const RULES: Array<{
  re: RegExp
  build: (m: RegExpExecArray, ctx: Ctx) => Node
}> = [
  // Inline code first — its contents are literal, so nothing inside is parsed.
  {
    re: /^(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/,
    build: (m) => {
      // An inline secret in a cell reads as one, never as its base64. The
      // cell's own source (caret inside the table) is where it is edited.
      if (/^slate-enc:\d+:inline:[0-9a-f]{8}:[A-Za-z0-9+/]+={0,2}$/.test(m[2])) {
        const el = document.createElement('span')
        el.className = 'cm-secret'
        el.dataset.state = 'locked'
        el.textContent = '🔒 Encrypted'
        return el
      }
      const el = document.createElement('code')
      el.textContent = m[2]
      return el
    },
  },
  // Embeds before links, so "![[x]]" isn't read as "!" + "[[x]]".
  {
    re: new RegExp(String.raw`^!\[\[(${WIKI_INNER})\]\]`),
    build: (m, ctx) => {
      // A file, not split at `#` — `![[C\# notes.pdf]]` — as in live preview.
      const { head, alias } = splitWikiInner(m[1])
      const target = unescapeWiki(head.trim())
      if (!target) {
        const el = document.createElement('span')
        el.textContent = m[0]
        return el
      }
      return embedNode(target, alias, ctx)
    },
  },
  {
    re: /^!\[([^\]\n]*)\]\(\s*([^)\s]*)\s*\)/,
    build: (m, ctx) => embedNode(m[2], undefined, ctx, m[1]),
  },
  {
    // The target may be empty — `[[#Costs]]` is a heading in this note — but
    // not both halves at once, which the guard below rejects.
    re: new RegExp(String.raw`^\[\[(${WIKI_INNER})\]\]`),
    build: (m, ctx) => {
      // The `#Heading` half, kept for the same reason live preview keeps it:
      // a link in a table cell is still a link, and still lands somewhere.
      // Read by the splitter everything shares, escapes and all.
      const { target, anchor, alias } = splitWikiInner(m[1])
      const el = document.createElement('span')
      if (!target && !anchor) {
        el.textContent = m[0]
        return el
      }
      const resolved = target ? resolveLinkFrom(target, ctx.notePath) : ctx.notePath
      el.className = resolved ? 'cm-wikilink' : 'cm-wikilink cm-wikilink-broken'
      el.dataset.wikilink = target
      if (anchor) el.dataset.anchor = anchor
      el.dataset.exists = resolved ? '1' : '0'
      el.title = !resolved
        ? `Create "${target}"`
        : !anchor
          ? resolved
          : target
            ? `${resolved} — ${anchor}`
            : `${anchor} — in this note`
      el.textContent = alias ?? (target ? target : `#${anchor}`)
      return el
    },
  },
  {
    // Balanced parentheses are part of the address — see `MD_URL`.
    re: new RegExp(String.raw`^\[([^\]\n]*)\]\(\s*(${MD_URL})\s*\)`),
    build: (m, ctx) => {
      // `(#the-section)` is a heading in this note, followed the way
      // `[[#The section]]` is rather than handed to the browser.
      if (m[2].startsWith('#') && m[2].length > 1) {
        const anchor = decodeLinkPath(m[2].slice(1))
        const el = document.createElement('span')
        el.className = 'cm-uri'
        el.dataset.wikilink = ''
        el.dataset.anchor = anchor
        el.dataset.exists = '1'
        el.title = `${anchor} — in this note`
        appendInline(el, m[1], { notePath: '' })
        return el
      }
      const el = document.createElement('a')
      // A `$(case)` in the address resolves like one in a sentence: a link is
      // followed rather than read, so a token left in it goes nowhere.
      el.href = ctx.vars ? resolveVars(m[2], ctx.vars) : m[2]
      el.target = '_blank'
      el.rel = 'noopener noreferrer'
      appendInline(el, m[1], { notePath: '' })
      return el
    },
  },
  {
    re: /^\*\*([\s\S]+?)\*\*(?!\*)/,
    build: (m, ctx) => wrap('strong', m[1], ctx),
  },
  {
    re: /^__([\s\S]+?)__(?!_)/,
    build: (m, ctx) => wrap('strong', m[1], ctx),
  },
  {
    re: /^~~([\s\S]+?)~~/,
    build: (m, ctx) => wrap('del', m[1], ctx),
  },
  // Underline has no markdown syntax; the editor writes the HTML for it.
  {
    re: /^<u>([\s\S]+?)<\/u>/,
    build: (m, ctx) => wrap('u', m[1], ctx),
  },
  {
    re: /^==([^\s][\s\S]*?)==/,
    build: (m, ctx) => {
      const el = document.createElement('span')
      el.className = 'cm-highlight'
      appendInline(el, m[1], ctx)
      return el
    },
  },
  {
    re: /^\*([^*\s][\s\S]*?)\*(?!\*)/,
    build: (m, ctx) => wrap('em', m[1], ctx),
  },
  // "_" only italicises at a word boundary, so snake_case_names survive.
  {
    re: /^_([^_\s][\s\S]*?)_(?![\w_])/,
    build: (m, ctx) => wrap('em', m[1], ctx),
  },
  // `$(key)` — a property of the note, read into the cell.
  {
    re: /^\$\(([A-Za-z0-9_.-]+)\)/,
    build: (m, ctx) => {
      const key = m[1]
      const known = ctx.vars && key in ctx.vars
      if (!known) return document.createTextNode(m[0])
      const value = varText(ctx.vars![key])
      const el = document.createElement('span')
      el.className = value === undefined ? 'cm-var cm-var-blank' : 'cm-var'
      el.textContent = value ?? key
      el.title =
        value === undefined ? `${key} has no value yet` : `${key} — from this note's properties`
      if (ctx.varsClickable) el.dataset.var = key
      return el
    },
  },
  {
    // Not a bare number — `#1`, `#21234234` — see `isTagName`.
    re: /^#(?=[A-Za-z0-9/_-]*[A-Za-z])([A-Za-z0-9_][A-Za-z0-9/_-]*)/,
    build: (m) => {
      const el = document.createElement('span')
      el.className = 'cm-tag'
      el.dataset.tag = m[1]
      el.textContent = `#${m[1]}`
      return el
    },
  },
  // A bare URL becomes a link, matching the editor's autolink behaviour.
  {
    re: /^(https?:\/\/[^\s<>()]+)/,
    build: (m) => {
      const el = document.createElement('a')
      el.href = m[1]
      el.target = '_blank'
      el.rel = 'noopener noreferrer'
      el.textContent = m[1]
      return el
    },
  },
]

function wrap(tag: string, inner: string, ctx: Ctx): Node {
  const el = document.createElement(tag)
  appendInline(el, inner, ctx)
  return el
}

function embedNode(ref: string, size: string | undefined, ctx: Ctx, alt = ''): Node {
  const external = /^(https?|data):/i.test(ref)
  const path = external ? undefined : resolveEmbed(decodeLinkPath(ref), ctx.notePath)
  const src = external ? ref : path ? attachmentUrl(path) : undefined

  if (!src || (path && mediaClass(path) !== 'image')) {
    const el = document.createElement('span')
    el.className = 'cm-embed-missing'
    el.textContent = alt || ref
    return el
  }

  const img = document.createElement('img')
  img.src = src
  img.alt = alt || ref
  img.className = 'cm-inline-img'
  img.loading = 'lazy'
  const width = size && /^\d+$/.test(size.trim()) ? Number(size) : undefined
  if (width) img.style.width = `${width}px`
  if (path) {
    img.addEventListener('click', (e) => {
      e.preventDefault()
      e.stopPropagation()
      requestLightbox(path)
    })
  }
  return img
}

/** Append the rendering of `text` to `parent`. */
export function appendInline(parent: Node, text: string, ctx: Ctx): void {
  let buf = ''
  let i = 0

  const flush = () => {
    if (buf) {
      parent.appendChild(document.createTextNode(buf))
      buf = ''
    }
  }

  while (i < text.length) {
    // A backslash escape passes the next character through literally, which is
    // how "\|" survives inside a pipe table cell.
    if (text[i] === '\\' && i + 1 < text.length) {
      buf += text[i + 1]
      i += 2
      continue
    }

    let matched = false
    // Only try rules at characters that could start one; scanning every rule at
    // every position would be needlessly quadratic on long cells.
    if (/[`!\[*_~#h$]/.test(text[i])) {
      const rest = text.slice(i)
      for (const rule of RULES) {
        const m = rule.re.exec(rest)
        if (!m || !m[0]) continue
        flush()
        parent.appendChild(rule.build(m, ctx))
        i += m[0].length
        matched = true
        break
      }
    }
    if (!matched) {
      buf += text[i]
      i++
    }
  }
  flush()
}

/** Convenience: render into a fresh fragment. */
export function renderInline(
  text: string,
  notePath: string,
  vars?: Record<string, FrontmatterValue>,
  varsClickable = false,
): DocumentFragment {
  const frag = document.createDocumentFragment()
  appendInline(frag, text, { notePath, vars, varsClickable })
  return frag
}
