import { describe, it, expect } from 'vitest';
import { shallowMount } from '@vue/test-utils';
import MarkdownNoteTemplate from './templates/MarkdownNoteTemplate.vue';

describe('MarkdownNoteTemplate HTML sanitization', () => {
  it('renders standard markdown formatting cleanly', () => {
    const wrapper = shallowMount(MarkdownNoteTemplate, {
      props: {
        config: {
          title: 'Notes',
          content: '# Heading\n**Bold** and `code`\n- Item one',
        },
      },
    });
    const html = wrapper.find('.mn-content').html();
    expect(html).toContain('<h1>Heading</h1>');
    expect(html).toContain('<strong>Bold</strong>');
    expect(html).toContain('<code>code</code>');
    expect(html).toContain('<li>Item one</li>');
  });

  it('strips script tags and inline event attributes from markdown content', () => {
    const wrapper = shallowMount(MarkdownNoteTemplate, {
      props: {
        config: {
          title: 'Untrusted',
          content: 'Hello <img src="x" onerror="window.__x=1"> <script>window.__y=1</script>',
        },
      },
    });
    const html = wrapper.find('.mn-content').html();
    expect(html).toContain('Hello');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('onerror');
  });
});
