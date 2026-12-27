import test from 'node:test';
import assert from 'node:assert/strict';
import {richTextBlocks} from '../slack-rich-text.mjs';

const elements = markdown => richTextBlocks(markdown)[0].elements;

test('plain text keeps the existing rich_text_section shape', () => {
  assert.deepEqual(elements('First line\nSecond line'), [
    {type: 'rich_text_section', elements: [{type: 'text', text: 'First line\nSecond line'}]},
  ]);
});

test('headings and nested inline styles match Slack rich text', () => {
  assert.deepEqual(elements('## Heading\n\n**bold** *italic* ~~strike~~ `code` ***both***'), [
    {type: 'rich_text_header', level: 2, elements: [{type: 'text', text: 'Heading'}]},
    {type: 'rich_text_section', elements: [
      {type: 'text', text: 'bold', style: {bold: true}},
      {type: 'text', text: ' '},
      {type: 'text', text: 'italic', style: {italic: true}},
      {type: 'text', text: ' '},
      {type: 'text', text: 'strike', style: {strike: true}},
      {type: 'text', text: ' '},
      {type: 'text', text: 'code', style: {code: true}},
      {type: 'text', text: ' '},
      {type: 'text', text: 'both', style: {bold: true, italic: true}},
    ]},
  ]);
});

test('bullet and ordered lists contain rich_text_section items', () => {
  assert.deepEqual(elements('- one\n- two\n\n1. first\n2. second'), [
    {type: 'rich_text_list', style: 'bullet', indent: 0, border: 0, elements: [
      {type: 'rich_text_section', elements: [{type: 'text', text: 'one'}]},
      {type: 'rich_text_section', elements: [{type: 'text', text: 'two'}]},
    ]},
    {type: 'rich_text_list', style: 'ordered', indent: 0, border: 0, elements: [
      {type: 'rich_text_section', elements: [{type: 'text', text: 'first'}]},
      {type: 'rich_text_section', elements: [{type: 'text', text: 'second'}]},
    ]},
  ]);
});

test('quotes, Markdown links, Slack links and mentions are supported', () => {
  assert.deepEqual(elements('> [Example](https://example.com) and <https://example.org|Slack> and <@U123>'), [
    {type: 'rich_text_quote', elements: [
      {type: 'link', url: 'https://example.com', text: 'Example'},
      {type: 'text', text: ' and '},
      {type: 'link', url: 'https://example.org', text: 'Slack'},
      {type: 'text', text: ' and '},
      {type: 'user', user_id: 'U123'},
    ]},
  ]);
});

test('code fences preserve their contents without inline formatting', () => {
  assert.deepEqual(elements('```\n**not bold**\n```'), [
    {type: 'rich_text_preformatted', border: 0, elements: [{type: 'text', text: '**not bold**'}]},
  ]);
});

test('escapes and intraword underscores stay literal', () => {
  assert.deepEqual(elements('\\*literal\\* and plain_under_score'), [
    {type: 'rich_text_section', elements: [{type: 'text', text: '*literal* and plain_under_score'}]},
  ]);
});

test('bare URLs become links without consuming trailing punctuation', () => {
  assert.deepEqual(elements('See https://example.com/docs.'), [
    {type: 'rich_text_section', elements: [
      {type: 'text', text: 'See '}, {type: 'link', url: 'https://example.com/docs'}, {type: 'text', text: '.'},
    ]},
  ]);
});
