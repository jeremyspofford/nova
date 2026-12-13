import {
  cloneElement,
  isValidElement,
  memo,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Link2 } from "lucide-react";
import type { ReactNode } from "react";
import {
  BIDI_CONTROLS,
  MARKS_OVER,
  children,
  destination,
  entity,
  findUrls,
  parse,
  settleEnd,
} from "../reply/parse.ts";
import type { Node } from "../reply/parse.ts";

export interface ReplyTextProps {
  /** The reply, as the model wrote it. */
  text: string;
  /** More of it is coming. */
  streaming?: boolean;
  /**
   * It stopped part-way and nothing more is coming (stopped, cut off): its unfinished end is drawn as
   * while it was being written (a half-typed address is no link, an empty item no bullet).
   */
  unfinished?: boolean;
}

/**
 * A reply as formatted text: paragraphs, headings, lists, quotes, bold,
 * italic, code (with Copy), tables and links. Anything else shows as written.
 * For Nova's replies only; the owner's messages stay as typed.
 *
 * The text is a model's, and a model can be tricked by what it reads: no HTML,
 * no image, nothing that loads by itself. An image is a link to it. A link is
 * http(s), opens a new tab that learns nothing of this one, and says the site
 * it goes to whenever its own words do not.
 *
 * While it streams, only its last block is read again (the ones before can't
 * change any more), what is not known yet waits (reply/parse.ts, settleEnd),
 * and text is added to what is there, so a selection in it stays.
 */
export const ReplyText = memo(function ReplyText({
  text,
  streaming = false,
  unfinished = false,
}: ReplyTextProps) {
  const blocks = useRef<Blocks>(null);
  blocks.current ??= new Blocks();
  return (
    <div className="nova-reply">
      {blocks.current.read(text, streaming, unfinished)}
    </div>
  );
});

/** Quotes and lists inside each other, at most; deeper ones are plain text. */
const MAX_DEPTH = 8;

/** Characters in a block still being written that make it a very long one. */
const LONG_BLOCK = 10_000;

/** A reply's blocks, kept from one piece of it to the next. */
class Blocks {
  #text = "";
  /** The blocks before `#from`, which nothing that follows can change. */
  #settled: ReactNode[] = [];
  #from = 0;
  /** It streamed here, so its text is kept in nodes that grow. */
  #grows = false;
  #drawn: ReactNode[] = [];
  #next = 0;

  read(written: string, streaming: boolean, unfinished = false): ReactNode[] {
    const text = written.replace(BIDI_CONTROLS, "").replace(MARKS_OVER, "");
    if (!text.startsWith(this.#text)) {
      this.#settled = [];
      this.#from = 0;
    } else if (streaming && text.length < this.#next) return this.#drawn;
    this.#drawn = this.#read(text, streaming, unfinished);
    // One very long list or table is drawn again only once it is a good bit longer, so that all of them together cost no more than a few.
    const last = text.length - this.#from;
    this.#next = last > LONG_BLOCK ? text.length + last / 20 : 0;
    return this.#drawn;
  }

  #read(text: string, streaming: boolean, unfinished: boolean): ReactNode[] {
    this.#text = text;
    this.#grows ||= streaming;
    const rest = text.slice(this.#from);
    const shown = streaming || unfinished ? settleEnd(rest) : rest;
    const tree = parse(shown);
    if (!tree)
      return [
        ...this.#settled,
        <Plain key={this.#settled.length} text={shown} />,
      ];
    const top = children(tree.topNode);
    const out = [...this.#settled];
    const draw = new Draw(shown, this.#grows);
    for (const n of top) out.push(draw.block(n, out.length, 0));
    if (streaming && top.length > 1) {
      this.#settled = out.slice(0, -1);
      this.#from += shown.lastIndexOf("\n", top.at(-1)!.from - 1) + 1;
    }
    return out;
  }
}

function Plain({ text }: { text: string }) {
  return (
    <p>
      <Grow text={text} />
    </p>
  );
}

/** Text that grows at its end. Added to in place: replacing it would drop the reader's selection. */
function Grow({ text, block = false }: { text: string; block?: boolean }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [first] = useState(text);
  useLayoutEffect(() => {
    const el = ref.current!;
    const node = el.firstChild as Text | null;
    if (!node || el.childNodes.length > 1) el.textContent = text;
    else if (node.data !== text) {
      if (text.startsWith(node.data))
        node.appendData(text.slice(node.data.length));
      else if (node.data.startsWith(text))
        node.deleteData(text.length, node.data.length - text.length);
      else node.data = text;
    }
  }, [text]);
  return (
    <span ref={ref} className={block ? "nova-code-lines" : undefined}>
      {first}
    </span>
  );
}

const MARKS = new Set([
  "EmphasisMark",
  "HeaderMark",
  "QuoteMark",
  "ListMark",
  "CodeMark",
]);

/** Draws one piece of text's parsed nodes. */
class Draw {
  readonly #src: string;
  readonly #grows: boolean;
  /** Links drawn so far: a table with any never scrolls sideways (that could cut a link's site off while its words show). */
  #links = 0;
  constructor(src: string, grows: boolean) {
    this.#src = src;
    this.#grows = grows;
  }

  #of(n: Node): string {
    return this.#src.slice(n.from, n.to);
  }

  block(n: Node, key: number, depth: number): ReactNode {
    if (depth > MAX_DEPTH) return <p key={key}>{this.#of(n)}</p>;
    const inner = () =>
      children(n)
        .filter((c) => !MARKS.has(c.name))
        .map((c, i) => this.block(c, i, depth + 1));
    switch (n.name) {
      case "Paragraph":
        return <p key={key}>{this.inline(n)}</p>;
      case "BulletList":
        return <ul key={key}>{inner()}</ul>;
      case "OrderedList": {
        const first = parseInt(this.#src.slice(n.from, n.from + 10), 10);
        return (
          <ol key={key} start={Number.isNaN(first) ? 1 : first}>
            {inner()}
          </ol>
        );
      }
      case "ListItem":
        return <li key={key}>{inner()}</li>;
      case "Blockquote":
        return <blockquote key={key}>{inner()}</blockquote>;
      case "HorizontalRule":
        return <hr key={key} />;
      case "FencedCode":
      case "CodeBlock": {
        const info = n.getChild("CodeInfo");
        const code = n
          .getChildren("CodeText")
          .map((c) => this.#of(c))
          .join("");
        return (
          <Code
            key={key}
            lang={info ? this.#of(info) : ""}
            code={code.endsWith("\n") ? code.slice(0, -1) : code}
            grows={this.#grows}
          />
        );
      }
      case "Table":
        return this.#table(n, key);
    }
    if (n.name.startsWith("ATXHeading")) {
      const level = Number(n.name.slice(-1));
      // Under the page's own headings.
      const H = (["h3", "h3", "h4", "h5", "h6", "h6"] as const)[level - 1]!;
      return (
        <H key={key} data-level={level <= 2 ? "high" : undefined}>
          {this.inline(n)}
        </H>
      );
    }
    return <p key={key}>{this.#of(n)}</p>;
  }

  #table(n: Node, key: number): ReactNode {
    const cells = (row: Node) => {
      // An empty cell has no node of its own: counted by the bars between them.
      const out: (Node | null)[] = [];
      let cell: Node | null = null;
      children(row).forEach((c, i) => {
        if (c.name === "TableCell") cell = c;
        else {
          if (i > 0) out.push(cell);
          cell = null;
        }
      });
      if (cell) out.push(cell);
      return out;
    };
    const head = n.getChild("TableHeader");
    const line = n.getChild("TableDelimiter");
    const align = (line ? this.#of(line) : "")
      .split("|")
      .map((c) => c.trim())
      .filter((c) => c !== "")
      .map((c) =>
        c.endsWith(":") ? (c.startsWith(":") ? "center" : "end") : undefined,
      );
    const links = this.#links;
    const heads = head ? cells(head) : [];
    const top = heads.map((c, i) => (
      <th key={i} scope="col" data-align={align[i]}>
        {c ? this.inline(c) : null}
      </th>
    ));
    const body = n
      .getChildren("TableRow")
      .map((r) => cells(r).map((c) => (c ? this.inline(c) : null)));
    if (this.#links === links) {
      return (
        <div
          key={key}
          className="nova-reply-table"
          role="region"
          aria-label="Table"
          tabIndex={0}
        >
          <table>
            <thead>
              <tr>{top}</tr>
            </thead>
            <tbody>
              {body.map((row, j) => (
                <tr key={j}>
                  {row.map((d, i) => (
                    <td key={i} data-align={align[i]}>
                      {d}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    }
    // A table with a link never scrolls (scrolled, it could show a link's words with its site out of view). Its rows
    // are drawn stacked, each cell under its column's name, unless every column has room (LinkTable).
    const label = heads.map((c) =>
      c ? this.inline(c, c.from, c.to, false) : null,
    );
    const cols = Math.max(heads.length, ...body.map((row) => row.length));
    return (
      <LinkTable
        key={key}
        cols={cols}
        head={top.map((th) => cloneElement(th, { role: "columnheader" }))}
        // Stacked, the column names are kept for screen readers only, in a box too small to see: as plain words, so
        // nothing in it can be reached with Tab (a link's name is drawn with each of its cells).
        plainHead={label.map((l, i) => (
          <th key={i} scope="col" role="columnheader" data-align={align[i]}>
            {l}
          </th>
        ))}
      >
        <tbody role="rowgroup">
          {body.map((row, j) => {
            return (
              <tr key={j} role="row">
                {row.map((d, i) => (
                  <td
                    key={i}
                    role="cell"
                    data-align={align[i]}
                    data-empty={d === null || d.length === 0 ? "" : undefined}
                  >
                    {label[i]?.length ? (
                      <span
                        className="nova-reply-cell-label"
                        aria-hidden="true"
                      >
                        {label[i]}
                        {": "}
                      </span>
                    ) : null}
                    {d}
                  </td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </LinkTable>
    );
  }

  /** The formatted text of a node, or of the part `from`-`to` of it. */
  inline(
    n: Node,
    from = n.from,
    to = n.to,
    links = true,
    depth = 0,
  ): ReactNode[] {
    const out: ReactNode[] = [];
    // Neighbouring pieces of text are one, so that it can grow.
    let said = "";
    // The text right after a link: marks that would paint over its site are dropped, and its punctuation goes into the link's box.
    let afterLink = false;
    const follow = (text: string): string => {
      if (!afterLink) return text;
      afterLink = false;
      const rest = text.replace(/^\p{M}+/u, "");
      const punct = /^[.,;:!?)\]}"'\u2019\u201d\u00bb\u2026]{1,8}/.exec(
        rest,
      )?.[0];
      const last = out.at(-1);
      if (!punct || !isValidElement<{ after?: string }>(last)) return rest;
      out[out.length - 1] = cloneElement(last, { after: punct });
      return rest.slice(punct.length);
    };
    const flush = () => {
      if (said === "") return;
      for (const piece of links ? linked(said) : [said]) {
        if (typeof piece === "string") {
          const text = follow(piece);
          if (text !== "")
            out.push(
              this.#grows ? <Grow key={out.length} text={text} /> : text,
            );
        } else {
          afterLink = false;
          this.#links++;
          out.push(
            <Link key={out.length} to={piece.url}>
              {piece.url}
            </Link>,
          );
          afterLink = true;
        }
      }
      said = "";
    };
    let pos = from;
    const until = (end: number) => {
      // A line's indent and quote marks are not part of what it says.
      if (end > pos)
        said += this.#src.slice(pos, end).replace(/\n[ \t]+/g, "\n");
    };
    for (const c of children(n)) {
      if (c.from < from || c.to > to) continue;
      until(c.from);
      pos = c.to;
      const add = (node: ReactNode, link = false) => {
        flush();
        afterLink = false;
        out.push(node);
        afterLink = link;
      };
      const key = `n${out.length + 1}`;
      if (c.name === "QuoteMark") {
        while (pos < to && this.#src[pos] === " ") pos++;
      } else if (c.name === "HeaderMark") {
        if (c.from === from)
          while (
            pos < to &&
            (this.#src[pos] === " " || this.#src[pos] === "\t")
          )
            pos++;
        else said = said.trimEnd();
      } else if (MARKS.has(c.name)) continue;
      else if (c.name === "Escape") said += this.#src[c.from + 1] ?? "";
      else if (c.name === "Entity") said += entity(this.#of(c));
      else if (c.name === "HardBreak") {
        said += "\n";
        while (pos < to && (this.#src[pos] === " " || this.#src[pos] === "\t"))
          pos++;
      } else if (depth < 20 && c.name === "Emphasis")
        add(
          <em key={key}>{this.inline(c, c.from, c.to, links, depth + 1)}</em>,
        );
      else if (depth < 20 && c.name === "StrongEmphasis")
        add(
          <strong key={key}>
            {this.inline(c, c.from, c.to, links, depth + 1)}
          </strong>,
        );
      else if (c.name === "InlineCode") {
        let code = this.#src
          .slice(c.firstChild!.to, c.lastChild!.from)
          .replace(/\n[ \t]*/g, " ");
        if (code.startsWith(" ") && code.endsWith(" ") && code.trim() !== "")
          code = code.slice(1, -1);
        if (n.name === "TableCell") code = code.replaceAll("\\|", "|");
        // In a link's words (links off): plain words. Drawn as code there it could pass for a second site chip.
        if (!links) add(code);
        else add(<code key={key}>{this.#grows ? <Grow text={code} /> : code}</code>);
      } else if (
        (c.name === "Link" || c.name === "Image") &&
        c.getChild("URL")
      ) {
        const marks = c.getChildren("LinkMark");
        let [a, b] = [marks[0]!.to, marks[1]!.from];
        // Spaces around a link's words are not part of it.
        while (a < b && /\s/.test(this.#src[a]!)) a++;
        while (b > a && /\s/.test(this.#src[b - 1]!)) b--;
        let url = this.#of(c.getChild("URL")!);
        if (url.startsWith("<")) url = url.slice(1, -1);
        url = url.replace(/\\([!-/:-@[-`{-~])/g, "$1").replaceAll("&amp;", "&");
        const words = this.#src.slice(a, b);
        const label =
          words.trim() === ""
            ? [c.name === "Image" ? "Image" : url]
            : c.name === "Image"
              ? [`Image: ${words}`]
              : this.inline(c, a, b, false, depth + 1);
        const where = links ? destination(url) : null;
        if (!where) {
          // Not a web address: what it says, and where it would have gone, as text.
          add(
            <Refused key={key} url={url}>
              {label}
            </Refused>,
            true,
          );
        } else {
          this.#links++;
          add(
            <Link key={key} to={url}>
              {label}
            </Link>,
            true,
          );
        }
      } else if (c.name === "Link" || c.name === "Image") {
        // Brackets that are no link.
        if (depth < 20 && c.name === "Link" && c.firstChild && c.lastChild) {
          const marks = c.getChildren("LinkMark");
          said += "[";
          add(
            <span key={key}>
              {this.inline(c, marks[0]!.to, marks[1]!.from, links, depth + 1)}
            </span>,
          );
          said += this.#src.slice(marks[1]!.from, c.to);
        } else said += this.#of(c);
      } else said += this.#of(c);
    }
    until(to);
    flush();
    return out;
  }
}

/** Plain text with its web addresses taken out. */
function linked(text: string): (string | { url: string })[] {
  const out: (string | { url: string })[] = [];
  let pos = 0;
  for (const u of findUrls(text)) {
    const url = text.slice(u.from, u.to);
    if (!destination(url)) continue;
    if (u.from > pos) out.push(text.slice(pos, u.from));
    out.push({ url });
    pos = u.to;
  }
  if (pos < text.length) out.push(text.slice(pos));
  return out;
}

/**
 * A link out, always with the site it opens drawn inside it: a chip with a link glyph that nothing a
 * reply can write looks like (a reply makes no icons and no accent fills). The link, its words, its
 * site and the punctuation right after it are one left-to-right box, so no text around it can move
 * the site next to another link; a screen reader hears the site as part of the link's name.
 */
function Link({
  to,
  after,
  children,
}: {
  to: string;
  after?: string;
  children: ReactNode;
}) {
  const where = destination(to);
  if (!where) return children;
  return (
    <bdi dir="ltr" className="nova-reply-linked">
      <a
        className="nova-reply-link"
        href={where.href}
        target="_blank"
        rel="noopener noreferrer"
        referrerPolicy="no-referrer"
        title={where.href}
      >
        <bdi>{children}</bdi>
        <span className="nova-unseen">, </span>
        <Site host={where.host} />
      </a>
      {after}
    </bdi>
  );
}

/** A link that is no web address: what it says, and where it would have gone, as text. */
function Refused({
  url,
  after,
  children,
}: {
  url: string;
  after?: string;
  children: ReactNode;
}) {
  return (
    <bdi dir="ltr" className="nova-reply-linked">
      <bdi>{children}</bdi>
      {"\u00a0"}
      <bdi dir="ltr">({url})</bdi>
      {after}
    </bdi>
  );
}

/** Room a table column needs for a link: a site chip and a few words beside it, in rem. */
const COLUMN_REM = 9;

/**
 * A table with a link in it. It never scrolls sideways: its columns share the width, when each has `COLUMN_REM`;
 * otherwise each row is drawn as lines of "column: value" (`data-stacked`), so no column is ever too narrow for a site.
 */
function LinkTable({
  cols,
  head,
  plainHead,
  children,
}: {
  cols: number;
  head: ReactNode;
  plainHead: ReactNode;
  children: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [stacked, setStacked] = useState(true);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const fit = () => {
      const rem =
        parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
      setStacked(el.clientWidth < cols * COLUMN_REM * rem);
    };
    fit();
    const watch = new ResizeObserver(fit);
    watch.observe(el);
    return () => watch.disconnect();
  }, [cols]);
  return (
    <div
      ref={box}
      className="nova-reply-table"
      data-links=""
      data-cols={cols}
      data-stacked={stacked ? "" : undefined}
    >
      <table role="table">
        <thead role="rowgroup">
          <tr role="row">{stacked ? plainHead : head}</tr>
        </thead>
        {children}
      </table>
    </div>
  );
}

/** Known suffixes under which anyone registers ("bank.co.uk"): the registered name is then three labels. Anything else: two. */
const SHARED = new Set(
  "co.uk org.uk me.uk ltd.uk plc.uk ac.uk gov.uk net.uk sch.uk com.au net.au org.au edu.au gov.au co.nz org.nz net.nz govt.nz ac.nz co.jp ne.jp or.jp ac.jp go.jp co.kr or.kr ac.kr go.kr co.in net.in org.in gov.in ac.in co.za org.za gov.za ac.za co.il org.il ac.il gov.il com.br net.br org.br gov.br com.mx org.mx gob.mx com.ar gob.ar com.cn net.cn org.cn gov.cn edu.cn com.hk org.hk gov.hk edu.hk com.tw org.tw gov.tw edu.tw com.sg org.sg gov.sg edu.sg com.my gov.my com.tr gov.tr org.tr edu.tr com.ua gov.ua co.id go.id ac.id com.ph gov.ph com.vn gov.vn co.th go.th ac.th com.pk gov.pk com.ng gov.ng co.ke com.eg gov.eg com.sa gov.sa".split(
    " ",
  ),
);

/**
 * A site split where a reader should look first: its registered name ("evil.com", "bank.co.uk", with its
 * port), drawn in bold, and what comes before it. Only when that is certain: a name of two labels, or three
 * under a known shared suffix. Without the whole public-suffix list nothing else is ("x.github.io",
 * "paypal.com.es": the name may be three labels), so then nothing is bold (`name` is "").
 */
export function siteParts(host: string): { before: string; name: string } {
  const port = /(:\d+)$/.exec(host)?.[1] ?? "";
  const bare = host.slice(0, host.length - port.length);
  if (bare.startsWith("[") || /^[\d.]+$/.test(bare))
    return { before: "", name: host };
  const dot = bare.endsWith(".") ? "." : "";
  const labels = (dot ? bare.slice(0, -1) : bare).split(".");
  const shared =
    labels.length >= 2 && SHARED.has(labels.slice(-2).join(".").toLowerCase());
  if (labels.length <= 2 && !shared) return { before: "", name: host };
  if (labels.length === 3 && shared) return { before: "", name: host };
  if (labels.length > 3 && shared)
    return {
      before: `${labels.slice(0, -3).join(".")}.`,
      name: `${labels.slice(-3).join(".")}${dot}${port}`,
    };
  return { before: host, name: "" };
}

/**
 * The site a link opens, as the browser will (punycode, a port that is not the usual one), with its
 * registered name in bold and never broken. When it must take two lines, the registered name comes
 * first (the top line) and what comes before it, broken only after dots, below.
 */
function Site({ host }: { host: string }) {
  const { before, name } = siteParts(host);
  return (
    <span className="nova-reply-site" dir="ltr">
      <Link2 aria-hidden="true" focusable="false" />
      {before ? (
        <span className="nova-reply-site-before">
          {before
            .split(/(?<=\.)/)
            .flatMap((part, i) =>
              i > 0 ? [<wbr key={`w${i}`} />, part] : [part],
            )}
        </span>
      ) : null}
      {name ? <span className="nova-reply-site-name">{name}</span> : null}
    </span>
  );
}

/** Lines of code kept together: as more arrive, only the last of these is drawn again. */
const LINES = 40;

function Code({
  lang,
  code,
  grows,
}: {
  lang: string;
  code: string;
  grows: boolean;
}) {
  const name = /^[\w+#.-]{1,24}/.exec(lang)?.[0] ?? "";
  const lines = code.split("\n");
  const parts: string[] = [];
  for (let i = 0; i < lines.length; i += LINES)
    parts.push(
      lines.slice(i, i + LINES).join("\n") +
        (i + LINES < lines.length ? "\n" : ""),
    );
  return (
    <figure className="nova-reply-code">
      <figcaption>
        <span>{name || "Code"}</span>
        <Copy text={code} />
      </figcaption>
      <pre tabIndex={0} aria-label={name ? `Code, ${name}` : "Code"}>
        <code>
          {parts.map((p, i) =>
            grows ? (
              <Grow key={i} text={p} block />
            ) : (
              <span key={i} className="nova-code-lines">
                {p}
              </span>
            ),
          )}
        </code>
      </pre>
    </figure>
  );
}

function Copy({ text }: { text: string }) {
  const [said, setSaid] = useState<"Copy" | "Copied" | "Couldn't copy">("Copy");
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (said === "Copy") return;
    const t = setTimeout(() => setSaid("Copy"), 2000);
    return () => clearTimeout(t);
  }, [said]);
  return (
    <button
      ref={button}
      type="button"
      className="nova-message-action"
      aria-label={said === "Copy" ? "Copy code" : said}
      onClick={async () => {
        const ok = await copy(text, button.current!);
        setSaid(ok ? "Copied" : "Couldn't copy");
      }}
    >
      {said}
    </button>
  );
}

async function copy(text: string, from: HTMLElement): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Not on a page served over plain http: the older way.
  }
  const field = document.createElement("textarea");
  field.className = "nova-unseen";
  field.value = text;
  from.parentElement!.append(field);
  try {
    field.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    field.remove();
    from.focus({ preventScroll: true });
  }
}
