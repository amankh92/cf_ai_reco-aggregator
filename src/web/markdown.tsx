import { Fragment, type ReactNode } from "react";

/**
 * A small, safe Markdown subset for chat answers: paragraphs, "- " and "1. "
 * lists, **bold**, *italic*, `code` and [text](https://…) links. React escapes
 * all text; only http(s) links become anchors.
 */
export function Markdown({ text }: { text: string }) {
  const blocks: ReactNode[] = [];
  const lines = text.replace(/\r/g, "").split("\n");
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i++;
      continue;
    }
    const bullet = /^\s*[-*]\s+/;
    const numbered = /^\s*\d+[.)]\s+/;
    if (bullet.test(line) || numbered.test(line)) {
      const ordered = numbered.test(line);
      const marker = ordered ? numbered : bullet;
      const items: string[] = [];
      while (i < lines.length && (marker.test(lines[i]!) || (items.length && /^\s{2,}\S/.test(lines[i]!)))) {
        const l = lines[i]!;
        if (marker.test(l)) items.push(l.replace(marker, ""));
        else items[items.length - 1] += `\n${l.trim()}`;
        i++;
      }
      const List = ordered ? "ol" : "ul";
      blocks.push(
        <List key={blocks.length}>
          {items.map((it, k) => (
            <li key={k}>{inline(it)}</li>
          ))}
        </List>,
      );
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i]!.trim() && !bullet.test(lines[i]!) && !numbered.test(lines[i]!)) {
      para.push(lines[i]!.replace(/^#+\s*/, ""));
      i++;
    }
    blocks.push(<p key={blocks.length}>{inline(para.join("\n"))}</p>);
  }
  return <>{blocks}</>;
}

const TOKEN = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|\*\*([^*]+)\*\*|\*([^*\n]+)\*|`([^`]+)`|\n/g;

function inline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(TOKEN)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const key = out.length;
    if (m[1] && m[2]) {
      out.push(
        <a key={key} href={m[2]} target="_blank" rel="noreferrer">
          {m[1]}
        </a>,
      );
    } else if (m[3]) out.push(<strong key={key}>{inline(m[3])}</strong>);
    else if (m[4]) out.push(<em key={key}>{m[4]}</em>);
    else if (m[5]) out.push(<code key={key}>{m[5]}</code>);
    else out.push(<br key={key} />);
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out.map((n, k) => (typeof n === "string" ? <Fragment key={`t${k}`}>{n}</Fragment> : n));
}
