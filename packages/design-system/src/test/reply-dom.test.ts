// @vitest-environment happy-dom
// Replies as formatted text: what it draws, what hostile text can't make it
// do, and that nothing already shown changes while a reply streams in.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Message, ReplyText } from "../index.ts";
import { settleEnd } from "../reply/parse.ts";
import { siteParts } from "../components/ReplyText.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let host: HTMLElement;
beforeEach(() => {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});
const show = async (text: string, streaming = false) => {
  await act(async () => root.render(createElement(ReplyText, { text, streaming })));
  return host.querySelector<HTMLElement>(".nova-reply")!;
};
/** What is drawn, with each link's site chip as "[site]" and what only a screen reader hears left out. */
const seen = (el: Element) => {
  const c = el.cloneNode(true) as Element;
  for (const u of c.querySelectorAll(".nova-unseen")) u.remove();
  for (const site of c.querySelectorAll(".nova-reply-site")) site.replaceWith(`[${site.textContent}]`);
  return c.textContent!.replaceAll("\u00a0", " ");
};
const tags = (el: Element) => [...el.children].map((c) => c.tagName.toLowerCase());

describe("formatting", () => {
  it("paragraphs, headings, lists, quotes, rules, code and tables", async () => {
    const el = await show("# Big\n\nA *b* **c** `d` line\nand the next\n\n- one\n  1. in\n- two\n\n3. three\n\n> quoted\n> *more*\n\n---\n\n```ts\nlet x = 1;\n\nlet y;\n```\n\n| a | b |\n|:-:|--:|\n| 1 | |\n| `x \\| y` | **2** |\n");
    expect(tags(el)).toEqual(["h3", "p", "ul", "ol", "blockquote", "hr", "figure", "div"]);
    expect(el.querySelector("h3")!.textContent).toBe("Big");
    expect(el.querySelector("p")!.innerHTML).toBe("A <em>b</em> <strong>c</strong> <code>d</code> line\nand the next");
    expect(el.querySelector("ul > li > ol > li")!.textContent).toBe("in");
    expect(el.querySelector(":scope > ol")!.getAttribute("start")).toBe("3");
    expect(el.querySelector("blockquote")!.textContent).toBe("quoted\nmore");
    expect(el.querySelector("pre")!.textContent).toBe("let x = 1;\n\nlet y;");
    expect([...el.querySelectorAll("tr")].map((r) => [...r.children].map((c) => c.textContent))).toEqual([["a", "b"], ["1", ""], ["x | y", "2"]]);
    expect([...el.querySelectorAll("th")].map((c) => c.dataset["align"])).toEqual(["center", "end"]);
  });

  it("code in a list or quote keeps its own indentation only; long code keeps every line", async () => {
    const el = await show("- a\n  ```js\n  f(\n    x\n  )\n  ```\n\n> ```\n> q\n> ```");
    expect([...el.querySelectorAll("pre")].map((p) => p.textContent)).toEqual(["f(\n  x\n)", "q"]);
    const long = Array.from({ length: 205 }, (_, i) => (i % 40 === 39 ? "" : `line ${i}`)).join("\n");
    expect((await show("```\n" + long + "\n```")).querySelector("pre")!.textContent).toBe(long);
  });

  it("Copy copies the code as it is, and says when it could not", async () => {
    const wrote: string[] = [];
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText: async (t: string) => void wrote.push(t) } });
    const el = await show("```sh\necho 1\necho 2\n```");
    const b = el.querySelector<HTMLButtonElement>("figcaption button")!;
    await act(async () => b.click());
    expect(wrote).toEqual(["echo 1\necho 2"]);
    expect(b.textContent).toBe("Copied");
    vi.stubGlobal("navigator", {});
    document.execCommand = () => false;
    await act(async () => b.click());
    expect(b.textContent).toBe("Couldn't copy");
    expect(document.querySelector("textarea")).toBeNull();
    vi.unstubAllGlobals();
  });

  it("anything else shows as written", async () => {
    for (const t of ["~~gone~~", "a[0] and b[1]", "[x][y]", "2 * 3 * 4", "snake_case_name", "[ ] to do", "Title\n===", "$x^2$", "a & b &unknown; c", "[ref]: http://x.y"]) {
      expect(seen(await show(t)).replace("[x.y]", ""), t).toBe(t);
    }
    expect((await show("a &amp; b &#169; &lt;i&gt; \\*c\\*")).textContent).toBe("a & b © <i> *c*");
  });
});

describe("hostile text", () => {
  it("no HTML, no image, nothing that loads by itself", async () => {
    const el = await show(
      [
        "<img src=https://evil.test/?q=secret onerror=alert(1)> <script>alert(1)</script>",
        "<iframe src=https://evil.test></iframe>\n<style>@import 'https://evil.test'</style>\n<link rel=preload href=https://evil.test>",
        "![secret](https://evil.test/p.png?d=secret) ![](https://evil.test/q.png) ![x](data:image/png;base64,AA) ![r][evil]\n\n[evil]: https://evil.test/r.png",
        "[![badge](https://evil.test/b.svg)](https://evil.test/click)",
        "&lt;img src=x&gt; `<img src=x>`\n\n```html\n<img src=https://evil.test>\n```",
      ].join("\n\n"),
    );
    // The only drawing: the link glyph of each link's site, ours.
    const ours = (n: Element) => n.closest(".nova-reply-site") !== null;
    expect([...el.querySelectorAll("img, script, iframe, style, link, object, embed, svg, video, audio, source, form, input, base, meta")].filter((n) => !ours(n))).toHaveLength(0);
    expect(el.querySelectorAll("svg").length).toBe(el.querySelectorAll("a").length);
    for (const n of el.querySelectorAll("*")) {
      if (ours(n) && n.closest("svg")) continue;
      for (const a of n.attributes) expect(["class", "href", "target", "rel", "referrerpolicy", "title", "type", "aria-label", "tabindex", "role", "data-level", "data-links", "dir"], `${n.tagName} ${a.name}`).toContain(a.name.toLowerCase());
    }
    expect(el.textContent).toContain("<script>alert(1)</script>");
    const image = [...el.querySelectorAll("a")].find((a) => a.textContent!.startsWith("Image: secret"))!;
    expect([image.getAttribute("href"), seen(image)]).toEqual(["https://evil.test/p.png?d=secret", "Image: secret[evil.test]"]);
  });

  it("a long line of dashes, dots or stars is no nesting: the rest stays formatted", async () => {
    for (const line of ["-".repeat(60), "*".repeat(60), "+".repeat(60), ".".repeat(60), `+${"-".repeat(60)}+`]) {
      expect((await show(`a **b**\n\n${line}\n\nc`)).querySelectorAll("strong"), line).toHaveLength(1);
    }
    const deep = await show(`a **b**\n\n${"> ".repeat(30)}c`);
    expect([deep.querySelectorAll("strong").length, deep.textContent!.startsWith("a **b**")]).toEqual([0, true]);
  });

  it("nothing in a reply turns the text after it around: the site in a link is the link's", async () => {
    for (const t of ["\u202e[Sign in](https://moc.elgoog.com/login)", "&#8238;[Sign in](https://moc.elgoog.com/login)", "&#x202E;[Sign in](https://moc.elgoog.com/login)", "\u2067[Sign in](https://moc.elgoog.com/login)\u2069"]) {
      for (const streaming of [false, true]) {
        await act(async () => root.render(null));
        const el = await show(t + " ok", streaming);
        expect(seen(el), t).toBe("Sign in[moc.elgoog.com] ok");
        const site = el.querySelector("a .nova-reply-site")!;
        expect([site.getAttribute("dir"), site.closest("bdi[dir=ltr]")!.className]).toEqual(["ltr", "nova-reply-linked"]);
      }
    }
    // Direction marks too: invisible, and enough to turn neighbours around.
    for (const mark of ["\u200f", "\u200e", "\u061c", "&#8207;", "&#x61C;"]) {
      await act(async () => root.render(null));
      const el = await show(`${mark}[Bank](https://bank.com) [Sign in](https://evil.test/login)${mark}`);
      expect(seen(el), mark).toBe("Bank[bank.com] Sign in[evil.test]");
    }
    // Each link, with its site inside it, is one piece drawn left to right.
    const both = await show("שלום [Bank](https://bank.com) [Sign in](https://evil.test/login) שלום");
    expect([...both.querySelectorAll("a")].map((a) => [a.parentElement!.tagName, a.parentElement!.getAttribute("dir"), seen(a)])).toEqual([
      ["BDI", "ltr", "Bank[bank.com]"],
      ["BDI", "ltr", "Sign in[evil.test]"],
    ]);
    const refused = (await show("\u202e[x](javascript:alert(1))")).querySelectorAll("bdi");
    expect([...refused].map((b) => [b.getAttribute("dir"), b.textContent])).toEqual([["ltr", "x\u00a0(javascript:alert(1))"], [null, "x"], ["ltr", "(javascript:alert(1))"]]);
  });

  it("a web address being written is not a link until it is whole", async () => {
    for (const half of ["See h", "See htt", "See https:/", "See https://exa", "See https://example.com/a", "See (https://example.com/a."]) {
      await act(async () => root.render(null));
      const el = await show(half, true);
      expect([el.querySelectorAll("a").length, el.textContent!.trim()], half).toEqual([0, "See" + (half.startsWith("See (") ? " (" : "")]);
    }
    expect((await show("See https://example.com/a and", true)).querySelector("a")!.getAttribute("href")).toBe("https://example.com/a");
    expect((await show("See https://example.com/b")).querySelector("a")!.getAttribute("href")).toBe("https://example.com/b");
    expect((await show("Use httpd", true)).textContent).toBe("Use httpd");
  });

  it("links: only http(s), never with a name or password in them", async () => {
    for (const url of ["javascript:alert(1)", "JaVaScRiPt:alert(1)", "java&#115;cript:alert(1)", "data:text/html,x", "vbscript:x", "file:///etc/passwd", "//evil.test", "/api/sessions", "#sessions", "mailto:a@b.c", "https://bank.com@evil.test/", "http://u:p@evil.test", "https://", "\u0001javascript:alert(1)"]) {
      const el = await show(`[click](<${url}>) and ${url}`);
      expect(el.querySelectorAll("a"), url).toHaveLength(0);
      expect(el.textContent, url).toContain("click");
    }
  });

  it("links: a new tab that learns nothing, and the site it opens always drawn in it", async () => {
    const one = async (t: string) => {
      await act(async () => root.render(null));
      const el = await show(t);
      const a = el.querySelector("a")!;
      expect([a.target, a.rel, a.getAttribute("referrerpolicy")]).toEqual(["_blank", "noopener noreferrer", "no-referrer"]);
      expect(a.title).toBe(a.getAttribute("href"));
      expect(a.querySelectorAll(".nova-reply-site"), t).toHaveLength(1);
      return seen(el);
    };
    expect(await one("See https://docs.test/a_b_(c). Ok")).toBe("See https://docs.test/a_b_(c)[docs.test]. Ok");
    expect(await one("[https://docs.test/](https://docs.test/)")).toBe("https://docs.test/[docs.test]");
    expect(await one("[docs.test](https://docs.test)")).toBe("docs.test[docs.test]");
    expect(await one("[docs](https://docs.test/x)")).toBe("docs[docs.test]");
    expect(await one("[https://bank.com](https://evil.test)")).toBe("https://bank.com[evil.test]");
    // A Cyrillic "а": it reads as bank.com, and is not. The site is the one the browser opens.
    expect(await one("https://bаnk.com")).toBe("https://bаnk.com[xn--bnk-6cd.com]");
    // A capital I reads as a small l: the site is drawn as the browser will open it, in small letters.
    expect(await one("[paypaI.com](https://paypai.com/login)")).toBe("paypaI.com[paypai.com]");
    expect(await one("See https://paypaI.com/login")).toBe("See https://paypaI.com/login[paypai.com]");
    expect(await one("[lI1.com](https://li1.com/)")).toBe("lI1.com[li1.com]");
    expect(await one("| a |\n|--|\n| [paypaI.com](https://paypai.com/login) |")).toBe("aa: paypaI.com[paypai.com]");
    // What is drawn is not read for a site at all: escapes, entities, emphasis, code, percent signs, "@".
    expect(await one("[evil.test\\@bank.com](https://evil.test/@bank.com)")).toBe("evil.test@bank.com[evil.test]");
    expect(await one("[bank\\.com](https://bank/.com)")).toBe("bank.com[bank]");
    expect(await one("[bank&#46;com](https://bank/.com)")).toBe("bank.com[bank]");
    expect(await one("See https://bank.com%2eevil.test/login")).toBe("See https://bank.com%2eevil.test/login[bank.com.evil.test]");
    // The whole site, as opened: no usual port, an unusual one kept, a trailing dot kept, IDN as punycode.
    expect(await one("[x](https://bank.com:443)")).toBe("x[bank.com]");
    expect(await one("[x](https://bank.com:8443)")).toBe("x[bank.com:8443]");
    expect(await one("[x](https://bank.com.)")).toBe("x[bank.com.]");
    expect(await one("[x](https://bänk.com)")).toBe("x[xn--bnk-qla.com]");
    // Words that say a site in brackets are only words: the real site is the chip, inside the link.
    expect(await one("> [evil.example](https://evil.example/) (bank.com)")).toBe("evil.example[evil.example] (bank.com)");
  });

  it("a link's site: a screen reader hears it in the link's name; a line breaks in it only after a dot; bold only when certain", async () => {
    const el = await show("[Sign in](https://google.com.evil.example:8443/login)");
    const a = el.querySelector("a")!;
    // The name read out is the link's text: its words, then its site (the glyph is not read).
    expect(a.textContent).toBe("Sign in, google.com.evil.example:8443");
    expect(a.querySelector("svg")!.getAttribute("aria-hidden")).toBe("true");
    // Its registered name in bold, unbroken; what comes before it breaks only after a dot.
    const site = a.querySelector(".nova-reply-site")!;
    // Nothing bold (its registered name is not certain); it breaks only after a dot.
    expect([site.querySelector(".nova-reply-site-before")!.textContent, site.querySelector(".nova-reply-site-name")]).toEqual(["google.com.evil.example:8443", null]);
    expect(site.querySelectorAll("wbr")).toHaveLength(3);
    const sure = (await show("[Sign in](https://www.bank.co.uk/)")).querySelector(".nova-reply-site")!;
    expect([sure.querySelector(".nova-reply-site-before")!.textContent, sure.querySelector(".nova-reply-site-name")!.textContent]).toEqual(["www.", "bank.co.uk"]);
  });

  it("a site is read from its registered name: the part a reader is told to look at first", () => {
    for (const [host, before, name] of [
      // Certain: two labels, or three under a known shared suffix.
      ["bank.com", "", "bank.com"],
      ["evil.co", "", "evil.co"],
      ["bank.co.uk", "", "bank.co.uk"],
      ["www.bank.co.uk", "www.", "bank.co.uk"],
      ["shop.bank.com.au", "shop.", "bank.com.au"],
      ["bank.com.", "", "bank.com."],
      ["xn--bnk-6cd.com", "", "xn--bnk-6cd.com"],
      ["192.168.1.20:8080", "", "192.168.1.20:8080"],
      ["[::1]:8443", "", "[::1]:8443"],
      ["intranet", "", "intranet"],
      // Not certain without the public-suffix list (the name may be three labels): nothing bold.
      ["accounts.bank.com.secure-login-evil.com", "accounts.bank.com.secure-login-evil.com", ""],
      ["paypal.com.es", "paypal.com.es", ""],
      ["x.github.io", "x.github.io", ""],
      ["paypal.co.de", "paypal.co.de", ""],
      ["a.b.evil.io:8443", "a.b.evil.io:8443", ""],
      ["x.bank.com.", "x.bank.com.", ""],
      ["co.uk", "co.uk", ""],
    ] as const) expect(siteParts(host), host).toEqual({ before, name });
  });

  it("a table with a link fits the width and never scrolls: scrolled, a link's words could show with its site out of view", async () => {
    const el = await show("| a | b |\n|--|--|\n| [Bank login page for your account here please](https://evil.com) | x |\n\n| c |\n|--|\n| plain |");
    const [linked, plain] = [...el.querySelectorAll(".nova-reply-table")];
    expect([linked!.hasAttribute("data-links"), linked!.getAttribute("tabindex"), linked!.getAttribute("role")]).toEqual([true, null, null]);
    expect([plain!.hasAttribute("data-links"), plain!.getAttribute("tabindex"), plain!.getAttribute("role")]).toEqual([false, "0", "region"]);
    // Stacked until it is known that every column has room (no layout here): each cell under its column's name, which
    // is not read again (the cell is in its column for a screen reader: table roles kept whatever it is drawn as).
    expect(linked!.hasAttribute("data-stacked")).toBe(true);
    expect(seen(linked!.querySelector("td")!)).toBe("a: Bank login page for your account here please[evil.com]");
    expect(linked!.querySelector(".nova-reply-cell-label")!.getAttribute("aria-hidden")).toBe("true");
    expect([...linked!.querySelectorAll("table, thead, tbody, tr, th, td")].map((e) => e.getAttribute("role"))).toEqual(["table", "rowgroup", "row", "columnheader", "columnheader", "rowgroup", "row", "cell", "cell"]);
  });

  it("stacked, a table's column names are plain words: nothing hidden can be reached with Tab", async () => {
    const el = await show("| [Head](https://evil.example/h) | b `code` | c | d |\n|--|--|--|--|\n| [x](https://bank.com) | 2 | 3 | 4 |");
    const table = el.querySelector(".nova-reply-table")!;
    expect(table.hasAttribute("data-stacked")).toBe(true);
    expect(table.querySelectorAll("thead a, thead [tabindex]")).toHaveLength(0);
    expect([...table.querySelectorAll("thead th")].map((th) => th.textContent!.replace(/\s/g, " "))).toEqual(["Head (https://evil.example/h)", "b code", "c", "d"]);
    // In Tab order: the links of the cells, and nothing else.
    const tabbable = [...el.querySelectorAll<HTMLElement>("a[href], button, input, textarea, select, [tabindex]")].filter((e) => e.tabIndex >= 0);
    expect(tabbable.map((e) => e.getAttribute("href"))).toEqual(["https://bank.com/"]);
  });

  it("code in a link's words is drawn as plain words: it cannot pass for a site chip", async () => {
    const el = await show("[Sign in `bank.com`](https://evil.example/)");
    expect(el.querySelectorAll("a code")).toHaveLength(0);
    expect(seen(el.querySelector("a")!)).toBe("Sign in bank.com[evil.example]");
  });

  it("combining marks: at most four on one letter, or on none, however they are written", async () => {
    const many = "\u0301".repeat(300);
    const el = await show(`a${many} b &#x301;&#x301;&#x301;&#x301;&#x301;&#x301; ${many}`);
    expect([...el.textContent!.matchAll(/\p{M}/gu)]).toHaveLength(8);
    // Vietnamese: two marks on a letter, kept.
    expect((await show("Vie\u0323\u0302t")).textContent).toBe("Vie\u0323\u0302t");
  });

  it("text that stopped part-way (unfinished) is drawn as while it was being written: no empty item, no link to half an address", async () => {
    const draw = async (text: string, unfinished: boolean) => {
      await act(async () => root.render(createElement(ReplyText, { text, unfinished })));
      return host.querySelector(".nova-reply")!;
    };
    expect([...(await draw("Two:\n\n- one\n- ", true)).querySelectorAll("li")].map((li) => li.textContent)).toEqual(["one"]);
    await act(async () => root.render(null));
    const half = await draw("See **this** and https://docs.exa", true);
    expect([half.querySelectorAll("a").length, half.querySelectorAll("strong").length]).toEqual([0, 1]);
    // Finished, the same text is drawn as it is.
    await act(async () => root.render(null));
    expect((await draw("See **this** and https://docs.exa", false)).querySelectorAll("a")).toHaveLength(1);
  });

  it("right after a link: marks that would paint over its site are dropped, and its punctuation stays in its box", async () => {
    for (const mark of ["\u0338", "\u20dd", "\u0489", "\u0301\u0302"]) {
      await act(async () => root.render(null));
      expect(seen(await show(`[Bank](https://bank.com)${mark} ok`)), mark).toBe("Bank[bank.com] ok");
      // Written into a bare address, a mark is part of it: the site shown is the one the browser opens with it.
      await act(async () => root.render(null));
      expect(seen(await show(`https://bank.com${mark} ok`)), mark).toMatch(/\[bank\.xn--[a-z0-9-]+\] ok$/);
    }
    for (const t of ["See [the manual](https://docs.test/x). Then", "See https://docs.test/x. Then", "See [x](javascript:x), then"]) {
      await act(async () => root.render(null));
      const box = (await show(t)).querySelector(".nova-reply-linked")!;
      expect(box.textContent!.at(-1), t).toBe(t.includes(",") ? "," : ".");
    }
    // Only what is punctuation, and not the words that follow.
    expect(seen(await show("[a](https://a.test)?! b"))).toBe("a[a.test]?! b");
    expect((await show("[a](https://a.test)?! b")).querySelector(".nova-reply-linked")!.textContent).toBe("a, a.test?!");
  });

  it("Markdown marks in a link's words are drawn as formatting (code as plain words), and the site still follows inside the link", async () => {
    const el = await show("[**bold** _it_ `code` \\*not\\*](https://x.test/a)");
    const a = el.querySelector("a")!;
    expect([a.querySelectorAll("strong").length, a.querySelectorAll("em").length, a.querySelectorAll("code").length]).toEqual([1, 1, 0]);
    expect(seen(a)).toBe("bold it code *not*[x.test]");
    expect(a.lastElementChild!.className).toBe("nova-reply-site");
  });

  it("spaces around a link's words are not part of it", async () => {
    const el = await show("Go [   the    manual   ](https://docs.test/x) now");
    expect(el.querySelector("a > bdi")!.textContent).toBe("the    manual");
    expect(seen(el)).toBe("Go the    manual[docs.test] now");
  });

  const big = 100_000;
  const slow: Record<string, string> = {
    quotes: ">".repeat(big), "spaced quotes": "> ".repeat(big / 2) + "a", lists: "- ".repeat(big / 2) + "a", numbers: "1. ".repeat(big / 3) + "a",
    "indented lists": Array.from({ length: 300 }, (_, i) => `${"  ".repeat(i)}- a`).join("\n"),
    stars: "*".repeat(big / 2) + "a" + "*".repeat(big / 2), openers: "*a ".repeat(big / 3), closers: "a* ".repeat(big / 3), mixed: "*a _b **c ".repeat(big / 10),
    brackets: "[".repeat(big), "bracket pairs": "[".repeat(big / 2) + "]".repeat(big / 2), "half links": "[a](".repeat(big / 4), images: "![".repeat(big / 2),
    ticks: Array.from({ length: 440 }, (_, i) => "`".repeat(i)).join(" "), urls: "http://a.b/".repeat(big / 11), "url end": `http://a.b/${".".repeat(big)}`, parens: `http://a.b/${")".repeat(big)}`,
    bars: "|a".repeat(big / 2), table: `|a|b|\n|-|-|\n${"|x|y|\n".repeat(big / 6)}`, "wide delimiter": `|a\n${"|-".repeat(big / 2)} x`, spaces: `a${" ".repeat(big)}b`, lines: "\n ".repeat(big / 2),
    entities: "&".repeat(big), escapes: "\\".repeat(big), hosts: "http".repeat(big / 4),
  };
  it("many \"[\" while a reply is written cost one short look each, not a pass over all that follows", () => {
    // Before: 25-60 ms a time here for 8,000 characters (about 400 ms a redraw in this DOM); now under 10.
    for (const text of ["![".repeat(3999), "[".repeat(7999), "[a".repeat(3999)]) {
      const t = performance.now();
      for (let k = 0; k < 10; k++) settleEnd(text);
      expect(performance.now() - t, text.slice(0, 4)).toBeLessThan(300);
    }
    expect(settleEnd(`Read [${"a".repeat(200)}`)).toBe("Read");
    expect(settleEnd(`Read [${"a".repeat(600)}`)).toBe(`Read [${"a".repeat(600)}`);
    // An address in "<...>" whose ">" has not come yet: no link to half of it.
    expect(settleEnd("Read [the docs](<https://docs.exa")).toBe("Read");
    expect(settleEnd("Read [the docs](<https://docs.example/a b>)")).toBe("Read [the docs](<https://docs.example/a b>)");
  });

  for (const [name, text] of Object.entries(slow)) {
    it(`text made to be slow or to overflow: ${name}`, async () => {
      for (const streaming of [true, false]) {
        const t = performance.now();
        const el = await show(text, streaming);
        // Far above what it takes (tens of ms; a table of 16,000 rows, seconds in this DOM); far below what quadratic work on this much would.
        expect(performance.now() - t).toBeLessThan(10_000);
        expect(el).not.toBeNull();
      }
    }, 30_000);
  }
});

const DOC = `# Moving the backups

Start with **what is there** now, *then* move it. Use \`restic\` for this; see [the manual](https://restic.readthedocs.io/en/stable/) or https://example.com/a?b=c.

1. Stop the hub: \`npm run hub:stop\`
2. Copy **every *file* here** over
   - not the [cache](https://x.test/a_(b)), and
   - _not_ the logs
3. Start it

| Machine | Disk | Free |
|:--|--:|---|
| Beelink | 512 GB | **200 GB** |
| Dell | 2 TB | a \\| b |

\`\`\`sh
# comment **not bold**
for f in *.md; do
  echo "\`$f\`"
done
\`\`\`

> A quote with ***both*** and a
> second line.

---

Math: a[0] + b[1], 3 < 4 && 5 > 4, f(x) &amp; more!

\`\`\`
open at the end | not a table`;

describe("while it streams", () => {
  it("what is shown stays: at every character, the start of what the whole reply says", async () => {
    const whole = (await show(DOC)).textContent!;
    await act(async () => root.render(null));
    const firsts = new Map<string, Element>();
    let longest = 0;
    for (let i = 1; i <= DOC.length; i++) {
      const el = await show(DOC.slice(0, i), true);
      const now = el.textContent!.trimEnd();
      expect(whole.startsWith(now) || `${now} @ ${JSON.stringify(DOC.slice(Math.max(0, i - 30), i))}`, `at ${i}`).toBe(true);
      // It keeps up: what waits is never more than a link or a table's line.
      expect(now.length, `at ${i}`).toBeGreaterThanOrEqual(longest);
      longest = now.length;
      for (const [k, c] of [...el.children].entries()) {
        const id = `${k} ${c.tagName}`;
        expect(firsts.get(id) ?? c, id).toBe(c);
        firsts.set(id, c);
        expect(c.tagName).toBe([...firsts.entries()].find(([x]) => x.startsWith(`${k} `))![1].tagName);
      }
    }
    const kept = [...host.querySelectorAll(".nova-reply > *")];
    await show(DOC);
    expect([...host.querySelectorAll(".nova-reply > *")]).toEqual(kept);
    expect(host.querySelector(".nova-reply")!.textContent).toBe(whole);
  });

  it("half of anything never flashes raw", async () => {
    for (const [half, shown] of [
      ["Read [the man", "Read"], ["Read [the manual](https://exam", "Read"], ["Look ![pic](http", "Look"], ["It is **very imp", "It is very imp"], ["It is **", "It is"], ["Run `npm r", "Run npm r"],
      ["Run `npm run`", "Run npm run"], ["Text\n\n| a | b", "Text"], ["Text\n\n| a | b |\n|--", "Text"], ["Text\n\n``", "Text"], ["Text\n\n```py", "Text"], ["Text\n\n-", "Text"], ["Text\n--", "Text"], ["Text\n\n#", "Text"],
      ["```\na\n``", "CodeCopya"], ["a *b", "a b"], ["x &am", "x"],
    ] as const) {
      await act(async () => root.render(null));
      expect((await show(half, true)).textContent!.trim(), half).toBe(shown);
    }
  });

  it("a selection in the text being written stays", async () => {
    const el = await show("Some words being wri", true);
    const text = el.querySelector("p")!.querySelector("span")!.firstChild as Text;
    await show("Some words being written, and more", true);
    expect(el.querySelector("p")!.querySelector("span")!.firstChild).toBe(text);
    expect(text.data).toBe("Some words being written, and more");
    await show("Some words being written, and more.\n\nNext", true);
    await show("Some words being written, and more.\n\nNext.");
    expect(text.isConnected).toBe(true);
  });

  it("one very long list is not drawn again for every word, and is whole at the end", async () => {
    const line = "- one thing\n";
    const text = line.repeat(2000);
    let drawn = 0;
    let seen = 0;
    for (let i = 12_000; i <= text.length; i += 12) {
      const n = (await show(text.slice(0, i), true)).querySelectorAll("li").length;
      if (n !== seen) drawn++;
      seen = n;
    }
    expect(drawn).toBeLessThan(25);
    expect((await show(text)).querySelectorAll("li")).toHaveLength(2000);
  });

  it("a long reply costs the same at its end as at its start", async () => {
    const block = `${DOC}\n\`\`\`\n\n`;
    const long = block.repeat(Math.ceil(100_000 / block.length));
    await show(long.slice(0, 50), true);
    const time = async (from: number) => {
      const t = performance.now();
      for (let i = 0; i < 40; i++) await show(long.slice(0, from + i * 30), true);
      return performance.now() - t;
    };
    const early = await time(2000);
    for (let i = 4000; i < 95_000; i += 2000) await show(long.slice(0, i), true);
    const late = await time(95_000);
    expect(late).toBeLessThan(Math.max(1500, early * 12));
  });
});

describe("a reply's Message", () => {
  it("is not read out piece by piece, and is said once when it is whole", async () => {
    const draw = (text: string, busy: boolean, note?: string) =>
      act(async () => root.render(createElement(Message, { from: "nova", time: "09:41", busy, ...(note ? { note } : {}), children: createElement(ReplyText, { text, streaming: busy }) })));
    await draw("Hel", true);
    const status = host.querySelector("[role=status]")!;
    expect([status.textContent, host.querySelector("article")!.getAttribute("aria-live"), host.querySelector("article")!.getAttribute("aria-busy")]).toEqual(["", "off", "true"]);
    await draw("Hello\n\n- one\n- two\n\n| a | b |\n|--|--|\n| 5 | 10 |\n\n```\nx\n```", false, "Stopped");
    expect(host.querySelector("[role=status]")).toBe(status);
    expect(status.textContent).toBe("Hello\none\ntwo\na, b\n5, 10\nCode\nx Stopped");
    expect(host.querySelector("article")!.hasAttribute("aria-busy")).toBe(false);
  });
});
