// The Hub apps beyond the overview, messages and notifications: calendar events, school news and
// the learning log, plus reads across every registered child. Calendar, learning log and messages
// depend on the selected child, so a read for all children selects each in turn and then selects
// the original child again, also after a failure. School text is untrusted content.
import { Parser } from 'htmlparser2';
import { z } from 'zod';
import type { InfoMentorHttp } from './http.js';
import {
  InfoMentorError,
  messageDetailSchema,
  parentUrl,
  timetableEntrySchema,
  trustedUrl,
  type CalendarEvent,
  type LearnlogEntry,
  type NewsItem,
} from './session.js';

type Pupil = { id: string; name: string };

/**
 * Run `read` once per registered child, each time with that child selected, then select the
 * originally selected child again. A failed read still restores; a failed restore is reported
 * when the reads themselves succeeded.
 */
export async function eachChild<T>(
  http: InfoMentorHttp,
  signal: AbortSignal | undefined,
  read: (pupil: Pupil) => Promise<T>,
): Promise<Array<[Pupil, T]>> {
  const parent = await http.readParent(signal);
  const pupils = parent.account.pupils;
  const original = pupils.find((pupil) => pupil.selected)?.id;
  const results: Array<[Pupil, T]> = [];
  let failure: unknown;
  let failed = false;

  for (const pupil of pupils) {
    try {
      await http.readParent(signal, pupil.id);
      results.push([{ id: pupil.id, name: pupil.name }, await read(pupil)]);
    } catch (error) {
      failure = error;
      failed = true;
      break;
    }
  }

  let restoreFailure: unknown;
  let restoreFailed = false;

  if (original !== undefined && pupils.length > 1) {
    try {
      await http.readParent(signal, original);
    } catch (error) {
      restoreFailure = error;
      restoreFailed = true;
    }
  }

  if (failed) throw failure;

  if (restoreFailed) {
    const error = restoreFailure instanceof InfoMentorError ? restoreFailure : undefined;

    throw new InfoMentorError(
      error?.code ?? 'UNEXPECTED_PAGE',
      'InfoMentor could not select the original child again. Check infomentor_get_overview before continuing.',
      error?.retryAfterMs,
    );
  }

  return results;
}

/** A school link made absolute on the parent app; null for anything else. */
function absolute(link: string | undefined): string | null {
  if (link === undefined) return null;

  try {
    return trustedUrl(new URL(link, parentUrl()).href).href;
  } catch {
    return null;
  }
}

/** A string field, or '' when InfoMentor sends anything else. */
const text = z.string().catch('');

const optionalText = z.string().optional().catch(undefined);

/** One attachment as `{title, url}`, whatever InfoMentor names the fields; none without either. */
const attachmentSchema = z
  .object({
    title: optionalText,
    fileName: optionalText,
    name: optionalText,
    displayName: optionalText,
    url: optionalText,
    downloadUrl: optionalText,
    href: optionalText,
    link: optionalText,
  })
  .transform((item) => ({
    title: item.title ?? item.fileName ?? item.name ?? item.displayName ?? '',
    url: absolute(item.url ?? item.downloadUrl ?? item.href ?? item.link),
  }));

/** Attachments with a title or an InfoMentor link; anything else in the list is dropped. */
const attachmentArraySchema = z.array(z.unknown()).transform((items) =>
  items.flatMap((item) => {
    const parsed = attachmentSchema.safeParse(item);

    return parsed.success && (parsed.data.title || parsed.data.url !== null) ? [parsed.data] : [];
  }),
);

const attachmentsSchema = attachmentArraySchema.catch([]);

/** `getattachments` answers a list, or an object holding it under `attachments` or `items`. */
const attachmentListSchema = z
  .union([
    attachmentArraySchema,
    z
      .object({ attachments: z.unknown().optional(), items: z.unknown().optional() })
      .transform(({ attachments, items }) => attachmentsSchema.parse(attachments ?? items)),
  ])
  .catch([]);

/** One calendar entry from `getentries`; it fails without an id or a start date. */
export const calendarEntrySchema = z
  .object({
    id: z.number().int(),
    title: text,
    text,
    description: text,
    isAllDayEvent: z.boolean().catch(false),
    startDate: z.string(),
    endDate: optionalText,
    startTime: text,
    endTime: text,
    calendarEntryTypeId: z.number().int().nullable().catch(null),
    hasAttachments: z.boolean().catch(false),
  })
  .transform((item): CalendarEvent => ({
    id: item.id,
    title: item.title,
    text: plainText(item.text.trim() ? item.text : item.description),
    allDay: item.isAllDayEvent,
    startDate: item.startDate,
    endDate: item.endDate ?? item.startDate,
    startTime: item.startTime,
    endTime: item.endTime,
    entryTypeId: item.calendarEntryTypeId,
    hasAttachments: item.hasAttachments,
  }));

/** Each item that `schema` accepts, and how many it did not. */
function parseEach<T>(items: unknown[], schema: z.ZodType<T>) {
  const parsed: T[] = [];

  for (const item of items) {
    const result = schema.safeParse(item);

    if (result.success) parsed.push(result.data);
  }

  return { items: parsed, skipped: items.length - parsed.length };
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The selected child's calendar entries between two dates (inclusive), with attachment links for
 * entries that have them.
 */
export async function calendar(
  http: InfoMentorHttp,
  signal: AbortSignal | undefined,
  startDate: string,
  endDate: string,
): Promise<{ events: CalendarEvent[]; skipped: number }> {
  const entries = await http.readAppData(
    'calendarv2/calendarv2/getentries',
    { startDate, endDate },
    z.array(z.unknown()),
    signal,
  );

  const { items: events, skipped } = parseEach(entries, calendarEntrySchema);

  for (const entry of events) {
    if (!entry.hasAttachments) continue;

    // Attachment links are a convenience: the event is still reported without them.
    entry.attachments = await http
      .readAppData(
        'calendarv2/calendarv2/getattachments',
        { id: String(entry.id) },
        attachmentListSchema,
        signal,
      )
      .catch(() => []);
  }

  events.sort((a, b) => compare(a.startDate, b.startDate) || compare(a.startTime, b.startTime));

  return { events, skipped };
}

/**
 * The selected child's timetable lessons between two dates (inclusive). The Hub's week view asks
 * `gettimetablelist` with an exclusive `end`.
 */
export async function lessons(
  http: InfoMentorHttp,
  signal: AbortSignal | undefined,
  startDate: string,
  endDate: string,
): Promise<Array<z.infer<typeof timetableEntrySchema>>> {
  const after = new Date(Date.parse(`${endDate}T00:00:00Z`) + 86_400_000)
    .toISOString()
    .slice(0, 10);

  const items = await http.readAppData(
    'timetable/timetable/gettimetablelist',
    { start: startDate, end: after },
    z.array(z.unknown()),
    signal,
  );

  return parseEach(items, timetableEntrySchema).items;
}

/** One news item from `GetNewsList`; it fails without an id. */
export const newsItemSchema = z
  .object({
    id: z.number().int(),
    title: text,
    content: text,
    publishedDate: text,
    publishedBy: text,
    attachments: attachmentsSchema,
  })
  .transform((item): NewsItem => ({
    id: item.id,
    title: item.title,
    text: plainText(item.content),
    publishedDate: item.publishedDate,
    publishedBy: item.publishedBy,
    attachments: item.attachments,
  }));

/** The news items visible to the selected child, newest first. */
export async function news(
  http: InfoMentorHttp,
  signal: AbortSignal | undefined,
): Promise<{ items: NewsItem[]; skipped: number }> {
  const { items } = await http.readAppData(
    'Communication/News/GetNewsList',
    { pageSize: '-1', sortBy: 'lastPublishDate___SORT_DESC' },
    z.object({ items: z.array(z.unknown()) }),
    signal,
  );

  return parseEach(items, newsItemSchema);
}

/** One learning-log post; it fails without an id. */
export const learnlogEntrySchema = z
  .object({
    id: z.number().int(),
    title: text,
    text,
    subjectsCoursesDisplayString: text,
    groupName: text,
    lastModifiedOn: text,
    attachments: attachmentsSchema,
    media: z.array(z.unknown()).catch([]),
  })
  .transform((item): LearnlogEntry => ({
    id: item.id,
    title: item.title,
    text: plainText(item.text),
    subjects: item.subjectsCoursesDisplayString,
    group: item.groupName,
    lastModified: item.lastModifiedOn,
    attachments: item.attachments,
    mediaCount: item.media.length,
  }));

/** The selected child's learning-log posts. */
export async function learnlog(
  http: InfoMentorHttp,
  signal: AbortSignal | undefined,
): Promise<{ entries: LearnlogEntry[]; skipped: number }> {
  const items = await http.readAppData(
    'learnlog/learnlog/getlearnlogs',
    {},
    z.array(z.unknown()),
    signal,
  );

  const { items: entries, skipped } = parseEach(items, learnlogEntrySchema);

  return { entries, skipped };
}

/**
 * Merge items seen in several children's contexts by `id`, keeping first-seen order and listing
 * the children each was visible to.
 */
export function mergeById<T extends { id: number }>(
  perChild: Array<[Pupil, T[]]>,
): Array<T & { childIds: string[] }> {
  const merged = new Map<number, T & { childIds: string[] }>();

  for (const [pupil, items] of perChild)
    for (const item of items) {
      const known = merged.get(item.id);

      if (known) known.childIds.push(pupil.id);
      else merged.set(item.id, { ...item, childIds: [pupil.id] });
    }

  return [...merged.values()];
}

type MessageText = {
  messageSubject: string;
  sentUser: { displayName: string | null };
  messageBodyPlainText?: string;
  toUsers?: Array<{ displayName: string | null }>;
};

/** Decode the HTML entities InfoMentor leaves in a message's subject, sender names and body. */
export function decodeMessage<T extends MessageText>(message: T): T {
  const user = <U extends { displayName: string | null }>(value: U): U =>
    value.displayName === null ? value : { ...value, displayName: decodeText(value.displayName) };

  const decoded: T = {
    ...message,
    messageSubject: decodeText(message.messageSubject),
    sentUser: user(message.sentUser),
  };

  if (message.messageBodyPlainText !== undefined)
    decoded.messageBodyPlainText = decodeText(message.messageBodyPlainText);

  if (message.toUsers !== undefined) decoded.toUsers = message.toUsers.map(user);

  return decoded;
}

type Listed = {
  id: number;
  sentUser: { id: number };
  messageSubject: string;
  timeSent: string;
  childIds?: string[] | undefined;
  duplicateIds?: number[] | undefined;
};

/**
 * InfoMentor delivers some messages as several copies with their own ids (same sender, subject
 * and day). Keep the first of each and list the others' ids in `duplicateIds`, so an agent
 * reports it once; any copy's id still opens it.
 */
export function foldDuplicates<T extends Listed>(items: T[]): T[] {
  const folded = new Map<string, T>();

  for (const item of items) {
    const key = JSON.stringify([item.sentUser.id, item.messageSubject, item.timeSent]);
    const known = folded.get(key);

    if (!known) {
      folded.set(key, { ...item });
      continue;
    }

    known.duplicateIds = [...(known.duplicateIds ?? []), item.id];

    if (known.childIds)
      for (const id of item.childIds ?? [])
        if (!known.childIds.includes(id)) known.childIds.push(id);
  }

  return [...folded.values()];
}

/**
 * A message's details, or undefined when InfoMentor answers an empty body: the message is not
 * visible to the selected child.
 */
export async function messageIfVisible(
  http: InfoMentorHttp,
  signal: AbortSignal | undefined,
  id: number,
): Promise<z.infer<typeof messageDetailSchema> | undefined> {
  const body = await http.postApp('Message/message/GetMessage', { id: String(id) }, signal);

  if (!body.trim()) return undefined;

  try {
    return messageDetailSchema.parse(JSON.parse(body));
  } catch {
    throw new InfoMentorError(
      'UNEXPECTED_PAGE',
      'InfoMentor school data is unavailable or its format has changed.',
    );
  }
}

/**
 * Text that InfoMentor sends HTML-escaped although it is meant as plain text (message subjects
 * and plain-text bodies): entities are decoded, any markup is dropped, line breaks are kept.
 */
export function decodeText(value: string): string {
  if (!/[&<]/.test(value)) return value;
  let decoded = '';

  const parser = new Parser({
    onopentag(name) {
      if (name === 'br') decoded += '\n';
    },
    ontext(chunk) {
      decoded += chunk;
    },
  });

  // As the HTML tokenizer does, CR LF and lone CR become LF.
  parser.end(value.replaceAll(/\r\n?/g, '\n'));

  return decoded;
}

const BLOCKS = new Set([
  'p',
  'div',
  'br',
  'li',
  'ul',
  'ol',
  'tr',
  'table',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'blockquote',
  'section',
  'article',
  'header',
  'footer',
]);

const HIDDEN = new Set(['script', 'style', 'head', 'title']);

/**
 * The readable text of school-authored HTML (calendar events, news): block elements and `<br>`
 * become line breaks, `<li>` a bullet, scripts and styles are dropped, runs of blank lines and
 * spaces collapse. Entities are decoded by the parser; nothing is evaluated.
 */
export function plainText(html: string): string {
  let out = '';
  let hidden = 0;

  const parser = new Parser({
    onopentag(name) {
      if (HIDDEN.has(name)) hidden++;
      else if (name === 'li') out += '\n• ';
      else if (BLOCKS.has(name)) out += '\n';
    },
    onclosetag(name) {
      if (HIDDEN.has(name)) hidden = Math.max(0, hidden - 1);
      else if (name !== 'br' && name !== 'li' && BLOCKS.has(name)) out += '\n';
    },
    ontext(chunk) {
      if (hidden === 0) out += chunk;
    },
  });

  parser.end(html);
  const lines: string[] = [];

  for (const raw of out.replaceAll(' ', ' ').split(/\r?\n/)) {
    const line = raw.trim().split(/\s+/).filter(Boolean).join(' ');

    if (!line && (lines.length === 0 || lines.at(-1) === '')) continue;
    lines.push(line);
  }

  while (lines.at(-1) === '') lines.pop();

  return lines.join('\n');
}
