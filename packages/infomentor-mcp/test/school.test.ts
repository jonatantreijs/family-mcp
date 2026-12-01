import assert from 'node:assert/strict';
import { test } from 'bun:test';
import {
  calendarEntrySchema,
  decodeMessage,
  decodeText,
  foldDuplicates,
  mergeById,
  newsItemSchema,
  plainText,
} from '../src/school.js';
import { calendarRange, calendarRequestSchema, parentUrl, trustedUrl } from '../src/session.js';

test('school HTML becomes plain text with its lines kept', () => {
  assert.equal(
    plainText(
      '<p>Hej!&nbsp;Ta med <b>skridskor</b> &amp; hj&auml;lm.</p><p><br></p><ul><li>Vatten</li><li>Matsäck</li></ul><script>x()</script><div>Mvh</div>',
    ),
    'Hej! Ta med skridskor & hjälm.\n\n• Vatten\n• Matsäck\n\nMvh',
  );
  assert.equal(plainText('plain'), 'plain');
  assert.equal(plainText(''), '');
  assert.equal(
    decodeText('Skridskor åk 1 &amp; 2\r\n4/12:  12:50'),
    'Skridskor åk 1 & 2\n4/12:  12:50',
  );
  assert.equal(decodeText('a < b'), 'a < b');
});

test('calendar entries and news keep only known fields and InfoMentor links', () => {
  const entry = calendarEntrySchema.parse({
    id: 5,
    title: 'Skridskor',
    text: '<p>Ta med <b>hjälm</b></p>',
    isAllDayEvent: true,
    startDate: '2026-12-03',
    calendarEntryTypeId: 2,
    extra: 1,
  });

  assert.deepEqual(entry, {
    id: 5,
    title: 'Skridskor',
    text: 'Ta med hjälm',
    allDay: true,
    startDate: '2026-12-03',
    endDate: '2026-12-03',
    startTime: '',
    endTime: '',
    entryTypeId: 2,
    hasAttachments: false,
  });
  assert.equal(calendarEntrySchema.safeParse({ title: 'no id' }).success, false);

  const item = newsItemSchema.parse({
    id: 1,
    content: '<div>Välkomna</div>',
    attachments: [
      { title: 'Program', url: '/Resources/Resource/Download/1?api=IM2' },
      { title: 'Elsewhere', url: 'https://example.com/x' },
    ],
  });

  assert.equal(item.text, 'Välkomna');
  assert.deepEqual(item.attachments, [
    { title: 'Program', url: `${parentUrl()}Resources/Resource/Download/1?api=IM2` },
    { title: 'Elsewhere', url: null },
  ]);
});

type Listed = {
  id: number;
  sentUser: { id: number; displayName: string };
  messageSubject: string;
  timeSent: string;
  childIds?: string[];
  duplicateIds?: number[];
};

const message = (id: number, messageSubject: string): Listed => ({
  id,
  sentUser: { id: 7, displayName: 'A' },
  messageSubject,
  timeSent: '2026-11-19',
});

const pupil = (id: string) => ({ id, name: id });

test('message copies fold into one and entities are decoded', () => {
  const folded = foldDuplicates([
    message(11, 'Skridskor'),
    message(10, 'Skridskor'),
    message(9, 'Simning'),
  ]);

  assert.deepEqual(
    folded.map((item) => [item.id, item.duplicateIds, item.childIds]),
    [
      [11, [10], undefined],
      [9, undefined, undefined],
    ],
  );

  const decoded = decodeMessage({
    messageSubject: 'Åk 1 &amp; 2',
    sentUser: { id: 1, displayName: 'L&amp;A' },
    toUsers: [{ id: 2, displayName: 'J&amp;J' }],
    messageBodyPlainText: 'a &amp; b',
  });

  assert.deepEqual(decoded, {
    messageSubject: 'Åk 1 & 2',
    sentUser: { id: 1, displayName: 'L&A' },
    toUsers: [{ id: 2, displayName: 'J&J' }],
    messageBodyPlainText: 'a & b',
  });
  assert.ok(!('toUsers' in decodeMessage(message(1, 's'))));
});

test('items seen by several children list each of them once', () => {
  assert.deepEqual(
    mergeById([
      [pupil('a'), [{ id: 1 }, { id: 2 }]],
      [pupil('b'), [{ id: 2 }, { id: 3 }]],
    ]),
    [
      { id: 1, childIds: ['a'] },
      { id: 2, childIds: ['a', 'b'] },
      { id: 3, childIds: ['b'] },
    ],
  );
});

test('calendar ranges default to a week and stay within 31 days', () => {
  assert.deepEqual(calendarRange(calendarRequestSchema.parse({ startDate: '2026-12-28' })), {
    startDate: '2026-12-28',
    endDate: '2027-01-03',
  });

  for (const request of [
    { startDate: '2026-02-30' },
    { startDate: '2026-12-01', endDate: '2026-11-30' },
    { startDate: '2026-12-01', endDate: '2027-01-01' },
    {},
  ])
    assert.equal(calendarRequestSchema.safeParse(request).success, false);
});

test('INFOMENTOR_REGION picks the Swedish parent app and trusts infomentor.se', () => {
  const previous = process.env['INFOMENTOR_REGION'];

  try {
    process.env['INFOMENTOR_REGION'] = 'SE';
    assert.equal(parentUrl(), 'https://hub.infomentor.se/');
    assert.equal(trustedUrl('https://sso.infomentor.se/x').hostname, 'sso.infomentor.se');
    assert.throws(() => trustedUrl('https://infomentor.se.example.com/'), {
      message: 'Only HTTPS hosts under infomentor.se are supported.',
    });
    process.env['INFOMENTOR_REGION'] = 'no';
    assert.throws(() => parentUrl(), { code: 'INVALID_CONFIGURATION' });
  } finally {
    if (previous === undefined) delete process.env['INFOMENTOR_REGION'];
    else process.env['INFOMENTOR_REGION'] = previous;
  }
});
