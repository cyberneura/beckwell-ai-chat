// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { configureMarkdown, isExternalLink, LINK_ATTRIBUTE, renderMarkdown } from './markdown.ts';

function parse(html: string): HTMLElement {
  const container = document.createElement('div');
  container.innerHTML = html;
  return container;
}

describe('renderMarkdown', () => {
  it('wraps a code block with a copy button that has no text of its own', () => {
    // Act
    const dom = parse(renderMarkdown('```js\nconst a = 1;\n```'));

    // Assert
    const block = dom.querySelector(':scope > div.code-block');
    expect(block?.querySelector(':scope > pre > code')?.textContent).toBe('const a = 1;\n');
    const button = block?.querySelector(':scope > button.copy-code');
    expect(button?.getAttribute('type')).toBe('button');
    expect(button?.getAttribute('aria-label')).toBe('Copy');
    expect(button?.textContent).toBe('');
  });

  it('keeps a <button> written in the text as text', () => {
    // Act
    const dom = parse(renderMarkdown('<button class="copy-code" onclick="x()">b</button>'));

    // Assert
    expect(dom.querySelector('button')).toBeNull();
    expect(dom.textContent).toContain('<button');
  });

  it('renders <details> / <summary> as divs and parses the body as Markdown', () => {
    // Arrange
    const text = 'Done.\n<details><summary>English **tip**</summary>\n\n"まった" → *Wait*.\nnext line\n</details>\n\nafter';

    // Act
    const dom = parse(renderMarkdown(text));

    // Assert
    const details = dom.querySelector('div.details');
    expect(details?.querySelector(':scope > div.summary strong')?.textContent).toBe('tip');
    expect(details?.querySelector('p em')?.textContent).toBe('Wait');
    expect(details?.textContent).not.toContain('<');
    expect(dom.querySelector(':scope > p:first-child')?.textContent).toBe('Done.');
    expect(dom.querySelector(':scope > p:last-child')?.textContent).toBe('after');
  });

  it('nests <details> and keeps an unclosed one open until the end (text that is still streaming)', () => {
    // Arrange
    const text = '<details>\n<summary>outer</summary>\n<details><summary>inner</summary>x</details>\nstill outer';

    // Act
    const dom = parse(renderMarkdown(text));

    // Assert
    const outer = dom.querySelector(':scope > div.details');
    expect(outer?.querySelector(':scope > div.details > div.summary')?.textContent).toBe('inner');
    expect(outer?.querySelector(':scope > p')?.textContent).toBe('still outer');
  });

  it('keeps <details> in code and in the middle of a line as text', () => {
    // Arrange
    const text = '```\n<details>\n```\n\n`<details>` and <details>';

    // Act
    const dom = parse(renderMarkdown(text));

    // Assert
    expect(dom.querySelector('div.details')).toBeNull();
    expect(dom.querySelector('pre code')?.textContent).toBe('<details>\n');
    expect(dom.querySelector('p')?.textContent).toBe('<details> and <details>');
  });

  it('ignores <details> tags inside code in the body when finding the end of the block', () => {
    // Arrange
    const text = '<details>\n<summary>x</summary>\n\nUse `<details>` and `</details>` like this.\n\n```html\n</details>\n```\nmore\n</details>\n\nafter';

    // Act
    const dom = parse(renderMarkdown(text));

    // Assert
    const details = dom.querySelector(':scope > div.details');
    expect(details?.querySelector('p')?.textContent).toBe('Use <details> and </details> like this.');
    expect(details?.querySelector('pre code')?.textContent).toBe('</details>\n');
    expect(details?.querySelector(':scope > p:last-child')?.textContent).toBe('more');
    expect(dom.querySelector(':scope > p:last-child')?.textContent).toBe('after');
  });

  it('counts a <details> nested in a blockquote so that its close does not end the outer block', () => {
    // Arrange
    const text = '<details>\n\n> <details>\n> quoted\n> </details>\n\nstill outer\n</details>\n\nafter';

    // Act
    const dom = parse(renderMarkdown(text));

    // Assert
    const outer = dom.querySelector(':scope > div.details');
    expect(outer?.querySelector(':scope > blockquote > div.details')?.textContent?.trim()).toBe('quoted');
    expect(outer?.querySelector(':scope > p')?.textContent).toBe('still outer');
    expect(dom.querySelector(':scope > p:last-child')?.textContent).toBe('after');
  });

  it('counts a <details> nested in a list item so that its close does not end the outer block', () => {
    // Arrange
    const text = '<details>\n\n- <details>\n  inner\n  </details>\n\nstill outer\n</details>\n\nafter';

    // Act
    const dom = parse(renderMarkdown(text));

    // Assert
    const outer = dom.querySelector(':scope > div.details');
    expect(outer?.querySelector('li > div.details')?.textContent?.trim()).toBe('inner');
    expect(outer?.querySelector(':scope > p')?.textContent).toBe('still outer');
    expect(dom.querySelector(':scope > p:last-child')?.textContent).toBe('after');
  });

  it('ignores <details> tags inside a code fence in a blockquote', () => {
    // Arrange
    const text = '<details>\n\n> ```html\n> </details>\n> ```\n\nstill outer\n</details>\n\nafter';

    // Act
    const dom = parse(renderMarkdown(text));

    // Assert
    const outer = dom.querySelector(':scope > div.details');
    expect(outer?.querySelector('blockquote pre code')?.textContent).toBe('</details>\n');
    expect(outer?.querySelector(':scope > p')?.textContent).toBe('still outer');
    expect(dom.querySelector(':scope > p:last-child')?.textContent).toBe('after');
  });

  it('does not take a <details> tag that spans lines as a block', () => {
    // Arrange
    const text = '<details\nopen>\n<details>inner</details>\nrest';

    // Act
    const dom = parse(renderMarkdown(text));

    // Assert
    expect(dom.querySelector('div.details')).toBeNull();
    expect(dom.textContent).toContain('<details\nopen>');
  });

  it('closes a code span only with a backtick run of the same length', () => {
    // Arrange
    const text = '<details>\n\nUse `a ``` </details>` here.\n\nstill outer\n</details>\n\nafter';

    // Act
    const dom = parse(renderMarkdown(text));

    // Assert
    const outer = dom.querySelector(':scope > div.details');
    expect(outer?.querySelector('p code')?.textContent).toBe('a ``` </details>');
    expect(outer?.querySelector(':scope > p:last-child')?.textContent).toBe('still outer');
    expect(dom.querySelector(':scope > p:last-child')?.textContent).toBe('after');
  });

  it('does not open a code span with an escaped backtick', () => {
    // Arrange
    const text = '<details>\n\nUse \\` literally, and `</details>` as code.\n\nstill outer\n</details>\n\nafter';

    // Act
    const dom = parse(renderMarkdown(text));

    // Assert
    const outer = dom.querySelector(':scope > div.details');
    expect(outer?.querySelector('p code')?.textContent).toBe('</details>');
    expect(outer?.querySelector(':scope > p:last-child')?.textContent).toBe('still outer');
    expect(dom.querySelector(':scope > p:last-child')?.textContent).toBe('after');
  });

  it('keeps the indentation of the first line of the body', () => {
    // Arrange
    const text = '<details>\n<summary>x</summary>\n\n    const answer = 42;\n</details>';

    // Act
    const dom = parse(renderMarkdown(text));

    // Assert
    expect(dom.querySelector('div.details pre code')?.textContent).toBe('const answer = 42;\n');
  });

  it('stops nesting <details> at the depth limit and shows the deeper tags as text', () => {
    // Arrange
    const text = '<details>\n'.repeat(10) + 'x';

    // Act
    const dom = parse(renderMarkdown(text));

    // Assert
    expect(dom.querySelectorAll('div.details')).toHaveLength(8);
    expect(dom.textContent).toContain('<details>');
  });

  it('renders headings, emphasis, lists and inline code', () => {
    // Arrange
    const text = '# Title\n\nSome **bold** and `code`.\n\n- one\n- two';

    // Act
    const dom = parse(renderMarkdown(text));

    // Assert
    expect(dom.querySelector('h1')?.textContent).toBe('Title');
    expect(dom.querySelector('strong')?.textContent).toBe('bold');
    expect(dom.querySelector('p code')?.textContent).toBe('code');
    expect([...dom.querySelectorAll('li')].map((li) => li.textContent?.trim())).toEqual(['one', 'two']);
  });

  it('renders a fenced code block with its language and keeps the code as text', () => {
    // Arrange
    const text = '```html\n<script>alert(1)</script>\n```';

    // Act
    const dom = parse(renderMarkdown(text));

    // Assert
    const code = dom.querySelector('pre code');
    expect(code?.className).toBe('language-html');
    expect(code?.textContent).toBe('<script>alert(1)</script>\n');
    expect(dom.querySelector('script')).toBeNull();
  });

  it('renders an unclosed code fence as a code block (text that is still streaming)', () => {
    // Arrange
    const text = 'Run this:\n\n```sh\nls -la';

    // Act
    const dom = parse(renderMarkdown(text));

    // Assert
    expect(dom.querySelector('pre code')?.textContent).toBe('ls -la\n');
  });

  it('renders a table', () => {
    // Arrange
    const text = '| a | b |\n|---|---|\n| 1 | 2 |';

    // Act
    const dom = parse(renderMarkdown(text));

    // Assert
    expect([...dom.querySelectorAll('th')].map((th) => th.textContent)).toEqual(['a', 'b']);
    expect([...dom.querySelectorAll('td')].map((td) => td.textContent)).toEqual(['1', '2']);
  });

  it('keeps a single newline as a line break', () => {
    // Arrange
    const text = 'first\nsecond';

    // Act
    const dom = parse(renderMarkdown(text));

    // Assert
    expect(dom.querySelectorAll('br')).toHaveLength(1);
  });

  it('shows raw HTML as text instead of creating elements', () => {
    // Arrange
    const text = 'Use <details> here.\n\n<img src=x onerror="alert(1)">\n\n<script>alert(1)</script>';

    // Act
    const dom = parse(renderMarkdown(text));

    // Assert
    expect(dom.querySelector('details, img, script')).toBeNull();
    expect(dom.textContent).toContain('<details>');
    expect(dom.textContent).toContain('<img src=x onerror="alert(1)">');
    expect(dom.textContent).toContain('<script>alert(1)</script>');
  });

  it('drops a link target that would run a script', () => {
    // Arrange
    const text = '[click](javascript:alert(1)) and [ok](https://example.com/)';

    // Act
    const dom = parse(renderMarkdown(text));

    // Assert
    const links = [...dom.querySelectorAll('a')];
    expect(links.map((a) => a.textContent)).toEqual(['click', 'ok']);
    expect(links[0].getAttributeNames()).toEqual([]);
    expect(links[1].getAttribute(LINK_ATTRIBUTE)).toBe('https://example.com/');
  });

  it('keeps the link target out of href so that the WebView cannot follow it', () => {
    // Arrange
    const text = '[docs](https://example.com/docs) <https://example.com/auto> https://example.com/bare ![i](https://example.com/i.png)';

    // Act
    const dom = parse(renderMarkdown(text));

    // Assert
    const links = [...dom.querySelectorAll('a')];
    expect(links).toHaveLength(4);
    expect(dom.querySelector('[href]')).toBeNull();
    expect(links.map((a) => a.getAttribute(LINK_ATTRIBUTE))).toEqual([
      'https://example.com/docs',
      'https://example.com/auto',
      'https://example.com/bare',
      'https://example.com/i.png',
    ]);
  });

  it('shows the link target as the tooltip unless the link has its own title', () => {
    // Arrange
    const text = '[a](https://example.com/a) [b](https://example.com/b "Named")';

    // Act
    const dom = parse(renderMarkdown(text));

    // Assert
    expect([...dom.querySelectorAll('a')].map((a) => a.getAttribute('title'))).toEqual(['https://example.com/a', 'Named']);
  });

  it('keeps text after an inline <pre> / <script> / <style> tag as text', () => {
    // Arrange
    const texts = [
      'Inside <pre> you can write x<y freely.\nSecond line.',
      'x <pre> <input/type=text> <h1/class=x>BIG</h1>',
      'a <script> <iframe/src=x></iframe> tail',
      'a <style> <a/href=x>link</a> tail',
    ];

    for (const text of texts) {
      // Act
      const dom = parse(renderMarkdown(text));

      // Assert
      expect(dom.querySelectorAll('*')).toHaveLength(text.includes('\n') ? 2 : 1); // <p> (と <br>) だけ
      expect(dom.textContent?.replace(/\s+/g, '')).toBe(text.replace(/\s+/g, ''));
    }
  });

  it('turns an image into a link so that nothing is fetched', () => {
    // Arrange
    const text = '![logo](https://example.com/logo.png)';

    // Act
    const dom = parse(renderMarkdown(text));

    // Assert
    expect(dom.querySelector('img')).toBeNull();
    const link = dom.querySelector('a');
    expect(link?.getAttribute(LINK_ATTRIBUTE)).toBe('https://example.com/logo.png');
    expect(link?.textContent).toBe('logo');
  });

  it('shows the image text the way marked would (no markup, entities decoded)', () => {
    // Arrange
    const text = '![**bold** `c` a &amp; b <i>](https://example.com/a.png)';

    // Act
    const dom = parse(renderMarkdown(text));

    // Assert
    expect(dom.querySelector('a')?.textContent).toBe('bold c a & b <i>');
    expect(dom.querySelectorAll('a *')).toHaveLength(0);
  });

  it('does not let a link title or image text break out of the attribute', () => {
    // Arrange
    const text = '![x" onmouseover="alert(1)](https://example.com/a.png "t\\" onclick=\\"alert(1)")';

    // Act
    const dom = parse(renderMarkdown(text));

    // Assert
    const link = dom.querySelector('a');
    expect(link?.getAttributeNames().sort()).toEqual([LINK_ATTRIBUTE, 'title']);
    expect(link?.getAttribute(LINK_ATTRIBUTE)).toBe('https://example.com/a.png');
  });
});

describe('isExternalLink', () => {
  it.each(['https://example.com/', 'http://localhost:3000/', 'HTTPS://EXAMPLE.COM', 'mailto:a@example.com'])('accepts %s', (href) => {
    expect(isExternalLink(href)).toBe(true);
  });

  it.each(['/etc/passwd', 'src/lib/a.ts', '#top', 'file:///etc/passwd', 'javascript:alert(1)', 'tauri://localhost/'])('rejects %s', (href) => {
    expect(isExternalLink(href)).toBe(false);
  });
});

describe('configureMarkdown', () => {
  afterEach(() => configureMarkdown({}));

  it('コードブロックに、アプリが渡したボタンを足す', () => {
    configureMarkdown({ codeBlockExtraHtml: '<button type="button" class="insert-code" title="Insert" aria-label="Insert"></button>' });
    const html = renderMarkdown('```\nx\n```');
    expect(html).toContain('<button type="button" class="insert-code" title="Insert" aria-label="Insert"></button></div>');
  });

  it('足す HTML もサニタイズを通る', () => {
    configureMarkdown({ codeBlockExtraHtml: '<button onclick="alert(1)">x</button><img src=x onerror="alert(1)">' });
    const html = renderMarkdown('```\nx\n```');
    expect(html).not.toContain('onclick');
    expect(html).not.toContain('<img');
  });
});
