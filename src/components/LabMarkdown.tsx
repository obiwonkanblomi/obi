import { memo, useState, type ReactNode } from 'react';
import { View, Text, TouchableOpacity, ScrollView, Linking } from 'react-native';

// Lightweight markdown renderer tuned for chat / LLM output — NOT a full
// CommonMark parser. Handles what models actually emit: fenced code blocks
// (```) with a copy button, ATX headers, bullet/numbered lists, blockquotes,
// paragraphs, and inline **bold** / *italic* / _italic_ / `code` / [links](url).
// It re-parses the whole string on each render, which is fine at chat length and
// makes it safe to feed partial text mid-stream (incomplete syntax just renders
// literally until it closes).

const TXT = '#F2F2F2', MUTED = '#888888', CODEBG = '#0E0E0E', BORDER = '#2A2A2A';
const LINK = '#7FB4FF', ACCENT = '#4ADE80', HEAD = '#FFFFFF';

function CodeBlock({ code, lang }: { code: string; lang?: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      if (typeof navigator !== 'undefined' && (navigator as any).clipboard) {
        await (navigator as any).clipboard.writeText(code);
        setCopied(true); setTimeout(() => setCopied(false), 1500);
      }
    } catch {}
  };
  return (
    <View style={{ backgroundColor: CODEBG, borderWidth: 1, borderColor: BORDER, borderRadius: 8, marginVertical: 6, overflow: 'hidden' }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 10, paddingVertical: 5, borderBottomWidth: 1, borderBottomColor: BORDER, backgroundColor: '#141414' }}>
        <Text style={{ color: MUTED, fontSize: 10, fontWeight: '700', letterSpacing: 0.5 }}>{(lang || 'code').toUpperCase()}</Text>
        <TouchableOpacity onPress={copy}><Text style={{ color: copied ? ACCENT : MUTED, fontSize: 11, fontWeight: '700' }}>{copied ? 'Copied' : 'Copy'}</Text></TouchableOpacity>
      </View>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ padding: 10 }}>
        <Text selectable style={{ color: '#DDDDEE', fontSize: 12.5, lineHeight: 18, fontFamily: 'monospace' }}>{code}</Text>
      </ScrollView>
    </View>
  );
}

// Inline spans: **bold**, `code`, *italic*, _italic_, [label](url).
function inline(text: string, base: string): ReactNode[] {
  const re = /(\*\*([^*]+)\*\*)|(`([^`]+)`)|(\*([^*]+)\*)|(_([^_]+)_)|(\[([^\]]+)\]\(([^)]+)\))/g;
  const nodes: ReactNode[] = [];
  let last = 0, i = 0, m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index > last) nodes.push(<Text key={base + 't' + i++}>{text.slice(last, m.index)}</Text>);
    if (m[1]) nodes.push(<Text key={base + 'b' + i++} style={{ fontWeight: '800' }}>{m[2]}</Text>);
    else if (m[3]) nodes.push(<Text key={base + 'c' + i++} style={{ fontFamily: 'monospace', backgroundColor: '#1E1E1E', color: '#E6C07B', fontSize: 12.5 }}>{' ' + m[4] + ' '}</Text>);
    else if (m[5]) nodes.push(<Text key={base + 'i' + i++} style={{ fontStyle: 'italic' }}>{m[6]}</Text>);
    else if (m[7]) nodes.push(<Text key={base + 'j' + i++} style={{ fontStyle: 'italic' }}>{m[8]}</Text>);
    else if (m[9]) { const url = m[11]; nodes.push(<Text key={base + 'l' + i++} onPress={() => Linking.openURL(url).catch(() => {})} style={{ color: LINK, textDecorationLine: 'underline' }}>{m[10]}</Text>); }
    last = m.index + m[0].length;
  }
  if (last < text.length) nodes.push(<Text key={base + 't' + i++}>{text.slice(last)}</Text>);
  return nodes.length ? nodes : [text];
}

// Block-level markdown (everything except fenced code) → headers/lists/quotes/paras.
function renderMd(md: string, base: string, color: string): ReactNode {
  const lines = md.split('\n');
  const blocks: ReactNode[] = [];
  let para: string[] = [];
  const flush = () => {
    if (!para.length) return;
    const key = base + 'p' + blocks.length;
    blocks.push(<Text key={key} selectable style={{ color, fontSize: 14, lineHeight: 21, marginBottom: 6 }}>{inline(para.join(' '), key)}</Text>);
    para = [];
  };
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '');
    if (!line.trim()) { flush(); continue; }
    let mm: RegExpMatchArray | null;
    if ((mm = line.match(/^(#{1,4})\s+(.*)$/))) {
      flush(); const sz = [0, 19, 17, 15, 14][mm[1].length] || 14; const key = base + 'h' + blocks.length;
      blocks.push(<Text key={key} selectable style={{ color: HEAD, fontSize: sz, fontWeight: '800', marginTop: 8, marginBottom: 4 }}>{inline(mm[2], key)}</Text>);
    } else if ((mm = line.match(/^\s*[-*+]\s+(.*)$/))) {
      flush(); const key = base + 'u' + blocks.length;
      blocks.push(<View key={key} style={{ flexDirection: 'row', gap: 6, marginBottom: 3, paddingLeft: 4 }}><Text style={{ color, fontSize: 14, lineHeight: 21 }}>•</Text><Text selectable style={{ color, fontSize: 14, lineHeight: 21, flex: 1 }}>{inline(mm[1], key)}</Text></View>);
    } else if ((mm = line.match(/^\s*(\d+)\.\s+(.*)$/))) {
      flush(); const key = base + 'o' + blocks.length;
      blocks.push(<View key={key} style={{ flexDirection: 'row', gap: 6, marginBottom: 3, paddingLeft: 4 }}><Text style={{ color: MUTED, fontSize: 14, lineHeight: 21, fontWeight: '700' }}>{mm[1]}.</Text><Text selectable style={{ color, fontSize: 14, lineHeight: 21, flex: 1 }}>{inline(mm[2], key)}</Text></View>);
    } else if ((mm = line.match(/^>\s?(.*)$/))) {
      flush(); const key = base + 'q' + blocks.length;
      blocks.push(<View key={key} style={{ borderLeftWidth: 3, borderLeftColor: BORDER, paddingLeft: 10, marginVertical: 4 }}><Text selectable style={{ color: MUTED, fontSize: 14, lineHeight: 21, fontStyle: 'italic' }}>{inline(mm[1], key)}</Text></View>);
    } else {
      para.push(line);
    }
  }
  flush();
  return <View key={base}>{blocks}</View>;
}

// memo'd on (text, color) — 2026-09-05: during a stream every delta re-rendered the WHOLE message list,
// and each row re-parsed its markdown from scratch. Rows whose text hasn't changed now skip the parse
// entirely; only the streaming row pays. The "re-parse the whole string" internals are unchanged.
export const Markdown = memo(function Markdown({ text, color = TXT }: { text: string; color?: string }) {
  const parts: { type: 'code' | 'md'; content: string; lang?: string }[] = [];
  const fence = /```(\w*)\n?([\s\S]*?)```/g;
  let last = 0, m: RegExpExecArray | null;
  while ((m = fence.exec(text))) {
    if (m.index > last) parts.push({ type: 'md', content: text.slice(last, m.index) });
    parts.push({ type: 'code', content: m[2].replace(/\n$/, ''), lang: m[1] || undefined });
    last = m.index + m[0].length;
  }
  if (last < text.length) parts.push({ type: 'md', content: text.slice(last) });
  if (!parts.length) parts.push({ type: 'md', content: text });

  return (
    <View>
      {parts.map((p, i) => p.type === 'code'
        ? <CodeBlock key={'cb' + i} code={p.content} lang={p.lang} />
        : renderMd(p.content, 'm' + i, color))}
    </View>
  );
});
