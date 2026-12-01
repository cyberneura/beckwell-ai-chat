// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { COPIED_MS, handleCopyClick } from './copy.ts';
import { renderMarkdown } from './markdown.ts';

describe('handleCopyClick', () => {
  let container: HTMLElement;
  let writeText: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    container = document.createElement('div');
    container.innerHTML = renderMarkdown('before\n\n```sh\necho "a & b"\nls\n```\n\nafter');
    container.addEventListener('click', (event) => handleCopyClick(event));
    document.body.appendChild(container);
  });

  afterEach(() => {
    container.remove();
    vi.useRealTimers();
  });

  function button(): HTMLButtonElement {
    return container.querySelector('button.copy-code') as HTMLButtonElement;
  }

  it('copies the text of the code block next to the button', async () => {
    // Act
    button().click();
    await vi.advanceTimersByTimeAsync(0);

    // Assert
    expect(writeText).toHaveBeenCalledWith('echo "a & b"\nls\n');
  });

  it('shows the check mark for 3 seconds after copying', async () => {
    // Act
    button().click();
    await vi.advanceTimersByTimeAsync(0);
    const afterClick = button().classList.contains('copied');
    await vi.advanceTimersByTimeAsync(COPIED_MS - 1);
    const beforeEnd = button().classList.contains('copied');
    await vi.advanceTimersByTimeAsync(1);

    // Assert
    expect(afterClick).toBe(true);
    expect(beforeEnd).toBe(true);
    expect(button().classList.contains('copied')).toBe(false);
    expect(button().title).toBe('Copy');
  });

  it('restarts the 3 seconds when clicked again', async () => {
    // Arrange
    button().click();
    await vi.advanceTimersByTimeAsync(2000);

    // Act
    button().click();
    await vi.advanceTimersByTimeAsync(2000);

    // Assert
    expect(button().classList.contains('copied')).toBe(true);
  });

  it('ignores clicks elsewhere', () => {
    // Arrange
    const event = new MouseEvent('click', { bubbles: true });
    const paragraph = container.querySelector('p') as HTMLElement;

    // Act
    const handled = handleCopyClick(Object.defineProperty(event, 'target', { value: paragraph }));

    // Assert
    expect(handled).toBe(false);
    expect(writeText).not.toHaveBeenCalled();
  });
});
