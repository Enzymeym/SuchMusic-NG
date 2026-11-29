export interface LyricWord {
  text: string;
  startTime: number; // Absolute time in seconds
  duration: number; // Duration in seconds
  /**
   * Background vocal (`ttm:role="x-bg"`). Rendered on its own row of smaller
   * type below the lead text, shown only while the harmony is actually sung; it
   * keeps its own timing, so the karaoke fill advances on it independently of
   * the lead words. Any brackets the passage was wrapped in are removed here.
   */
  background?: boolean;
}

export interface LyricLine {
  time: number; // Start time in seconds
  text: string;
  translation?: string; // Translation text
  words?: LyricWord[];
  /** TTML `ttm:agent` of the line (`v1`, `v2`, …). */
  agent?: string;
  /**
   * The line belongs to a non-lead agent, i.e. it is sung by the duet partner.
   * Renderers align these to the opposite side of the container.
   */
  duet?: boolean;
}

export interface ParsedLyrics {
  lines: LyricLine[];
}

/**
 * Parses LRC content.
 * Supports standard LRC: [mm:ss.xx] Text
 * Supports enhanced LRC with word timestamps: [mm:ss.xx] <mm:ss.xx>Word <mm:ss.xx>Word
 * or simple word grouping if available.
 */
export function parseLyrics(content: string): ParsedLyrics {
  const lines: LyricLine[] = [];
  const rawLines = content.split(/\r?\n/);
  const timeExp = /\[(\d{2}):(\d{2})(\.(\d{2,3}))?\]/;

  // Regex for word tags like <00:01.50> or (00:01.50)
  // Simplified: we assume enhanced lrc uses <timestamp> format for words
  const wordTimeExp = /<(\d{2}):(\d{2})(\.(\d{2,3}))?>/g;

  for (const line of rawLines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    // Check for standard timestamp
    const match = timeExp.exec(trimmed);
    if (match) {
      const minutes = parseInt(match[1]!, 10);
      const seconds = parseInt(match[2]!, 10);
      const milliseconds = match[4] ? parseInt(match[4].padEnd(3, '0'), 10) : 0;
      const startTime = minutes * 60 + seconds + milliseconds / 1000;

      const textPart = trimmed.replace(timeExp, '').trim();

      // Try to parse words if they exist in format <time>text
      // This is a simplified parser for enhanced LRC.
      // A more robust one would need specific format specs (ESLyric, KRC decoded, etc.)
      // Here we check if the text contains <> tags with timestamps.

      const words: LyricWord[] = [];
      let hasWordTags = false;

      // We need to reset lastIndex for global regex
      wordTimeExp.lastIndex = 0;
      let wordMatch;

      // If text looks like: <00:01.00>Hello <00:01.50>World
      while ((wordMatch = wordTimeExp.exec(textPart)) !== null) {
        hasWordTags = true;
        const wMin = parseInt(wordMatch[1] ?? '0', 10);
        const wSec = parseInt(wordMatch[2] ?? '0', 10);
        const wMs = wordMatch[4] ? parseInt(wordMatch[4].padEnd(3, '0'), 10) : 0;
        const wTime = wMin * 60 + wSec + wMs / 1000;

        // The text for this word is until the next tag or end of string
        // Actually, often format is Word<time> or <time>Word.
        // Let's assume <time>Word pattern for now or parse generic Karaoke.
        // Standard enhanced lrc: [mm:ss.xx] <mm:ss.xx>Word1 <mm:ss.xx>Word2

        const nextTagIndex = textPart.indexOf('<', wordMatch.index + 1);
        const contentEndIndex = nextTagIndex === -1 ? textPart.length : nextTagIndex;
        const wordText = textPart.substring(wordMatch.index + wordMatch[0].length, contentEndIndex).trim();

        if (wordText) {
          words.push({
            text: wordText,
            startTime: wTime,
            duration: 0, // We'll calculate duration based on next word
          });
        }
      }

      if (hasWordTags) {
        // Calculate durations
        for (let i = 0; i < words.length; i++) {
          if (i < words.length - 1) {
            words[i]!.duration = words[i + 1]!.startTime - words[i]!.startTime;
          } else {
            // Last word, hard to guess duration, assume arbitrary or until next line
            words[i]!.duration = 0.5; // Default 0.5s
          }
        }
      }

      lines.push({
        time: startTime,
        text: textPart.replace(/<[^>]+>/g, ''), // Clean text for fallback
        words: words.length > 0 ? words : undefined,
      });
    }
  }

  // Sort by time just in case
  lines.sort((a, b) => a.time - b.time);

  return { lines };
}

/* -------------------------------------------------------------------- TTML */

const TTM_NS = 'http://www.w3.org/ns/ttml#metadata';

/**
 * `ttm:role` / `ttm:agent` are namespaced attributes, but the prefix is not
 * guaranteed: files in the wild use `ttm:role`, `ttml:role`, a plain `role`, or
 * bind the metadata namespace to their own prefix. Try all of them.
 */
function ttmlAttr(el: Element, name: string): string | null {
  return (
    el.getAttribute(`ttm:${name}`) ??
    el.getAttribute(`ttml:${name}`) ??
    el.getAttribute(name) ??
    el.getAttributeNS(TTM_NS, name)
  );
}

/** `hh:mm:ss.fff`, `mm:ss.fff`, `ss.fff`, or a bare offset with a unit. */
function ttmlTime(value: string | null): number | null {
  if (!value) return null;
  const s = value.trim();
  if (!s) return null;
  const parts = s.split(':');
  let seconds: number;
  if (parts.length === 3) {
    seconds = Number(parts[0]) * 3600 + Number(parts[1]) * 60 + parseFloat(parts[2]!);
  } else if (parts.length === 2) {
    seconds = Number(parts[0]) * 60 + parseFloat(parts[1]!);
  } else {
    const m = /^(-?\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(s);
    if (!m) return null;
    const n = parseFloat(m[1]!);
    const unit = m[2] ?? 's';
    seconds = unit === 'ms' ? n / 1000 : unit === 'm' ? n * 60 : unit === 'h' ? n * 3600 : n;
  }
  return Number.isFinite(seconds) ? seconds : null;
}

/** Nearest agent on the element or any ancestor (agents are often on `<div>`). */
function ttmlAgent(el: Element): string | null {
  let cur: Element | null = el;
  while (cur) {
    const a = ttmlAttr(cur, 'agent');
    if (a) return a;
    cur = cur.parentElement;
  }
  return null;
}

function ttmlText(el: Element): string {
  return (el.textContent ?? '').replace(/\s+/g, ' ').trim();
}

interface TtmlDraft {
  words: LyricWord[];
  text: string;
  translation: string[];
}

/** Bracket pairs a harmony passage is commonly wrapped in. */
const BG_OPENERS = '（(【[《〈「';
const BG_CLOSERS = '）)】]》〉」';

/**
 * Drop the brackets around a background-vocal passage.
 *
 * Apple Music writes a harmony as `<span ttm:role="x-bg">（oh oh）</span>`, so
 * the parentheses are punctuation rather than lyrics. The renderer already sets
 * the passage apart by position, size and opacity — printing the brackets on top
 * of that makes the line read like an aside instead of a second voice.
 *
 * A passage can be split across many `<span>`s (one per syllable), so the
 * opener lives in the first word and the closer in the last. Both ends are
 * trimmed independently, and a word left with no text at all is dropped.
 * Only the *ends* of a run are touched: a bracket in the middle of a harmony is
 * part of the words.
 *
 * Returns whether anything changed, so the caller knows `line.text` — which was
 * accumulated during the walk — has to be rebuilt.
 */
function stripBackgroundParens(words: LyricWord[]): boolean {
  let changed = false;
  let i = 0;
  while (i < words.length) {
    if (!words[i]!.background) {
      i++;
      continue;
    }
    let j = i;
    while (j + 1 < words.length && words[j + 1]!.background) j++;

    const first = words[i]!;
    const last = words[j]!;
    // Trim first: the parser keeps the space that separated the harmony from
    // the lead text, and it would otherwise shield the bracket from matching.
    const head = first.text.replace(/^\s+/, '');
    if (head && BG_OPENERS.includes(head[0]!)) {
      first.text = head.slice(1);
      changed = true;
    }
    const tail = last.text.replace(/\s+$/, '');
    if (tail && BG_CLOSERS.includes(tail[tail.length - 1]!)) {
      last.text = tail.slice(0, -1);
      changed = true;
    }
    i = j + 1;
  }
  if (changed) {
    for (let k = words.length - 1; k >= 0; k--) {
      const w = words[k]!;
      if (w.background && !w.text.trim()) words.splice(k, 1);
    }
  }
  return changed;
}

/**
 * Depth-first walk of one `<p>`.
 *
 * A TTML line is a tree: `<span>` may carry its own `begin`/`end` (a syllable),
 * wrap further spans, or introduce a role. Timing is inherited downwards, so a
 * `<span ttm:role="x-bg">` wrapper without timestamps still hands its children
 * the enclosing syllable's window, and a bare text node inherits whatever its
 * parent span had.
 */
function ttmlWalk(el: Element, draft: TtmlDraft, start: number, end: number | null, bg: boolean): void {
  for (const node of Array.from(el.childNodes)) {
    // 3 = TEXT_NODE, 1 = ELEMENT_NODE (plain numbers keep this usable even when
    // the global `Node` is not defined).
    if (node.nodeType === 3) {
      const raw = node.nodeValue ?? '';
      if (!raw.trim()) continue;
      // Collapse the indentation/newlines that pretty-printed TTML puts inside
      // spans: `white-space: pre-wrap` would otherwise render them verbatim.
      const text = raw.replace(/\s+/g, ' ');
      const word: LyricWord = {
        text,
        startTime: start,
        duration: end != null ? Math.max(0, end - start) : 0,
      };
      if (bg) word.background = true;
      draft.words.push(word);
      draft.text += text;
      continue;
    }
    if (node.nodeType !== 1) continue;

    const child = node as Element;
    if (child.localName.toLowerCase() === 'br') {
      draft.text += '\n';
      continue;
    }

    const role = ttmlAttr(child, 'role');
    if (role === 'x-translation' || role === 'x-roman') {
      const t = ttmlText(child);
      if (t) draft.translation.push(t);
      continue;
    }

    ttmlWalk(
      child,
      draft,
      ttmlTime(ttmlAttr(child, 'begin')) ?? start,
      ttmlTime(ttmlAttr(child, 'end')) ?? end,
      bg || role === 'x-bg',
    );
  }
}

function ttmlDocument(content: string): Document | null {
  if (typeof DOMParser === 'undefined') return null;
  let doc: Document;
  try {
    doc = new DOMParser().parseFromString(content, 'application/xml');
  } catch {
    return null;
  }
  // A malformed document still parses, into a <parsererror> tree.
  if (doc.getElementsByTagName('parsererror').length > 0) return null;
  return doc;
}

/**
 * Parses TTML (Apple Music / AMLL lyric format).
 *
 * Handles, beyond plain word timing:
 * - **background vocals** — `ttm:role="x-bg"`, on a `<p>` or on a `<span>`
 *   nested inside one. Their words keep their own timing and are flagged
 *   `background` so the renderer can shrink and dim them.
 * - **duet** — `ttm:agent="v1" / "v2"`. The agent with the most lines is the
 *   lead; every line sung by another agent is flagged `duet`.
 * - **translations** — `ttm:role="x-translation"`, either as a sibling `<p>` or
 *   as a `<span>` inside the line (the span form is what Apple Music ships).
 */
export function parseTtml(ttmlContent: string): ParsedLyrics {
  const doc = ttmlDocument(ttmlContent);
  if (!doc) return parseTtmlFallback(ttmlContent);

  const pEls = Array.from(doc.getElementsByTagNameNS('*', 'p'));
  if (pEls.length === 0) return parseTtmlFallback(ttmlContent);

  // Pass 1: roles + agents, so the lead agent is known before lines are built.
  const roles: (string | null)[] = [];
  const agents: (string | null)[] = [];
  const counts = new Map<string, number>();
  const order: string[] = [];
  for (const p of pEls) {
    const role = ttmlAttr(p, 'role');
    const isTranslation = role === 'x-translation' || role === 'x-roman' || role === 'translation';
    const agent = isTranslation ? null : ttmlAgent(p);
    roles.push(role);
    agents.push(agent);
    if (!agent) continue;
    counts.set(agent, (counts.get(agent) ?? 0) + 1);
    if (!order.includes(agent)) order.push(agent);
  }
  let lead: string | null = null;
  let best = 0;
  for (const a of order) {
    const c = counts.get(a) ?? 0;
    if (c > best) {
      best = c;
      lead = a;
    }
  }

  // Pass 2: build the lines.
  const lines: LyricLine[] = [];
  const looseTranslations: { time: number; text: string }[] = [];

  for (let i = 0; i < pEls.length; i++) {
    const p = pEls[i]!;
    const role = roles[i]!;
    const begin = ttmlTime(ttmlAttr(p, 'begin'));
    if (begin == null) continue;
    const end = ttmlTime(ttmlAttr(p, 'end'));

    if (role === 'x-translation' || role === 'x-roman' || role === 'translation') {
      const text = ttmlText(p);
      if (text) looseTranslations.push({ time: begin, text });
      continue;
    }

    const draft: TtmlDraft = { words: [], text: '', translation: [] };
    ttmlWalk(p, draft, begin, end, role === 'x-bg');

    const words = draft.words;
    // Before the duration pass: a word that was nothing but a bracket is
    // dropped here, so it can no longer stand in as "the next word" for the
    // syllable that precedes it.
    const stripped = stripBackgroundParens(words);

    // A word without its own `end` borrows the next word's start (or line end).
    for (let w = 0; w < words.length; w++) {
      const word = words[w]!;
      if (word.duration > 0) continue;
      const next = words[w + 1];
      const limit =
        next && next.startTime > word.startTime ? next.startTime : (end ?? word.startTime + 0.5);
      word.duration = Math.max(0.001, limit - word.startTime);
    }

    let text = draft.text.replace(/[ \t]+/g, ' ').trim();
    if (stripped) text = words.map((w) => w.text).join('').replace(/[ \t]+/g, ' ').trim();
    if (!text && words.length === 0) continue;

    const agent = agents[i] ?? null;
    const line: LyricLine = { time: begin, text };
    if (draft.translation.length) line.translation = draft.translation.join(' ');
    if (words.length) line.words = words;
    if (agent) line.agent = agent;
    if (agent && lead && agent !== lead) line.duet = true;
    lines.push(line);
  }

  lines.sort((a, b) => a.time - b.time);

  for (const tr of looseTranslations) {
    for (const line of lines) {
      if (Math.abs(line.time - tr.time) < 0.2) {
        if (!line.translation) line.translation = tr.text;
        break;
      }
      if (line.time > tr.time + 0.2) break;
    }
  }

  return { lines };
}

/**
 * Regex fallback for content that is not well-formed XML (unescaped `&`, stray
 * tags). It cannot see nesting, so background spans are not detected here —
 * only whole-line roles and agents are honoured.
 */
function parseTtmlFallback(ttmlContent: string): ParsedLyrics {
  const lines: LyricLine[] = [];
  const looseTranslations: { time: number; text: string }[] = [];

  const pTagRegex = /<p(\s+[^>]*?)>([\s\S]*?)<\/p>/g;
  const spanTagRegex = /<span(\s+[^>]*?)>([\s\S]*?)<\/span>/g;

  const parseTime = (timeStr: string): number => {
    if (!timeStr) return 0;
    const clean = timeStr.replace(/\s/g, '');
    const parts = clean.split(':');
    if (parts.length === 3) {
      return parseInt(parts[0]!) * 3600 + parseInt(parts[1]!) * 60 + parseFloat(parts[2]!);
    }
    if (parts.length === 2) return parseInt(parts[0]!) * 60 + parseFloat(parts[1]!);
    return parseFloat(parts[0]!);
  };

  const getAttr = (attrs: string, name: string): string | null => {
    const safeName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(`${safeName}\\s*=\\s*(["'])([\\s\\S]*?)\\1`);
    const match = regex.exec(attrs);
    return match ? match[2]! : null;
  };

  const decode = (s: string): string =>
    s
      .replace(/<br\s*\/?>/g, '')
      .replace(/&apos;/g, "'")
      .replace(/&quot;/g, '"')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>');

  let pMatch;
  while ((pMatch = pTagRegex.exec(ttmlContent)) !== null) {
    const attrs = pMatch[1]!;
    const innerContent = pMatch[2]!;

    const beginStr = getAttr(attrs, 'begin');
    if (!beginStr) continue;
    const beginTime = parseTime(beginStr);
    const endStr = getAttr(attrs, 'end');
    const endTime = endStr ? parseTime(endStr) : null;

    const role = getAttr(attrs, 'ttml:role') ?? getAttr(attrs, 'ttm:role') ?? getAttr(attrs, 'role');
    const agent = getAttr(attrs, 'ttm:agent') ?? getAttr(attrs, 'agent');

    const words: LyricWord[] = [];
    let lineText = '';
    let hasSpans = false;

    spanTagRegex.lastIndex = 0;
    let spanMatch;
    while ((spanMatch = spanTagRegex.exec(innerContent)) !== null) {
      hasSpans = true;
      const spanAttrs = spanMatch[1]!;
      const wText = decode(spanMatch[2] ?? '');
      const wBegin = getAttr(spanAttrs, 'begin');
      const wEnd = getAttr(spanAttrs, 'end');
      if (wBegin && wEnd) {
        const startTime = parseTime(wBegin);
        const end = parseTime(wEnd);
        words.push({ text: wText, startTime, duration: Math.max(0.001, end - startTime) });
        lineText += wText;
      }
    }

    if (!hasSpans) lineText = decode(innerContent);

    if (role === 'x-translation' || role === 'x-roman' || role === 'translation') {
      if (lineText.trim()) looseTranslations.push({ time: beginTime, text: lineText });
      continue;
    }

    if (role === 'x-bg') {
      if (words.length > 0) {
        for (const w of words) w.background = true;
      } else if (lineText.trim()) {
        words.push({
          text: lineText,
          startTime: beginTime,
          duration: Math.max(0.001, (endTime ?? beginTime + 0.5) - beginTime),
          background: true,
        });
      }
    }

    // Same bracket removal as the DOM path; a `lineText` built from the words
    // has to be rebuilt so the two never disagree.
    if (stripBackgroundParens(words)) lineText = words.map((w) => w.text).join('');

    if (!lineText.trim() && words.length === 0) continue;

    const line: LyricLine = { time: beginTime, text: lineText };
    if (words.length) line.words = words;
    if (agent) line.agent = agent;
    lines.push(line);
  }

  lines.sort((a, b) => a.time - b.time);

  // Nesting is invisible here, so the lead is the first agent seen — Apple
  // Music always declares it first.
  const firstAgent = lines.find((l) => l.agent)?.agent ?? null;
  if (firstAgent) {
    for (const line of lines) if (line.agent && line.agent !== firstAgent) line.duet = true;
  }

  for (const tr of looseTranslations) {
    for (const line of lines) {
      if (Math.abs(line.time - tr.time) < 0.2) {
        if (!line.translation) line.translation = tr.text;
        break;
      }
      if (line.time > tr.time + 0.2) break;
    }
  }

  return { lines };
}
