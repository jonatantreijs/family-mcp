import { Parser } from 'htmlparser2';
import { CookieJar } from 'tough-cookie';
import { z } from 'zod';
import { readBody, ResponseBodyTooLargeError } from '@family-mcp/mcp-runtime';
import {
  InfoMentorError,
  MAX_RATE_LIMIT_MS,
  parentUrl,
  loginRequiredError,
  pupilSchema,
  type HttpFetch,
  throwIfAborted,
  trustedUrl,
} from './session.js';

export type HttpPage = { url: string; text: string };

export type Form = { id: string; action: string; method: string; fields: URLSearchParams };

export function parseForms(html: string): Form[] {
  const forms: Form[] = [];
  let current: Form | undefined;

  const parser = new Parser({
    onopentag(name, attrs) {
      if (name === 'form') {
        current = {
          id: attrs['id'] ?? '',
          action: attrs['action'] ?? '',
          method: (attrs['method'] ?? 'get').toLowerCase(),
          fields: new URLSearchParams(),
        };
        forms.push(current);
      } else if (
        name === 'input' &&
        current &&
        attrs['name'] &&
        attrs['type']?.toLowerCase() === 'hidden' &&
        attrs['disabled'] === undefined
      ) {
        current.fields.append(attrs['name'], attrs['value'] ?? '');
      }
    },
    onclosetag(name) {
      if (name === 'form') current = undefined;
    },
  });

  parser.end(html);

  return forms;
}

/** Manual redirects keep cookie handling and destination validation on every hop. */
export class InfoMentorHttp {
  private cooldownUntil: number;
  parent: z.infer<typeof parentSchema> | undefined;
  constructor(
    readonly jar = new CookieJar(),
    cooldownUntil = 0,
    readonly fetch: HttpFetch = globalThis.fetch,
  ) {
    this.cooldownUntil = cooldownUntil;
  }

  /** Epoch milliseconds until which InfoMentor asked this session to pause; 0 when it did not. */
  get rateLimitedUntil(): number {
    return this.cooldownUntil;
  }

  async request(
    value: string,
    fields?: URLSearchParams,
    signal?: AbortSignal,
    source = parentUrl(),
  ): Promise<HttpPage> {
    if (Date.now() < this.cooldownUntil)
      throw new InfoMentorError(
        'RATE_LIMITED',
        'InfoMentor requested a pause. Wait before retrying.',
        this.cooldownUntil - Date.now(),
      );
    const deadline = AbortSignal.timeout(30_000);
    const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    let url = trustedUrl(value);
    let body = fields?.toString();
    let previous = trustedUrl(source);

    try {
      for (let hop = 0; hop < 10; hop++) {
        throwIfAborted(requestSignal);

        const headers = new Headers({
          Accept: 'application/json, text/html;q=0.9',
          Referer: previous.href,
        });

        const cookies = this.jar.getCookieStringSync(url.href);

        if (cookies) headers.set('Cookie', cookies);

        if (body !== undefined) {
          headers.set('Content-Type', 'application/x-www-form-urlencoded');
          headers.set('Origin', previous.origin);
        }

        const response = await this.fetch(url, {
          method: body === undefined ? 'GET' : 'POST',
          body: body ?? null,
          headers,
          redirect: 'manual',
          signal: requestSignal,
        });

        for (const cookie of response.headers.getSetCookie())
          this.jar.setCookieSync(cookie, url.href, { ignoreError: true });

        if ([301, 302, 303, 307, 308].includes(response.status)) {
          await response.body?.cancel();
          const location = response.headers.get('location');

          if (!location)
            throw new InfoMentorError(
              'UNEXPECTED_PAGE',
              'InfoMentor returned a redirect without a destination.',
            );
          const next = trustedUrl(new URL(location, url).href);

          if ([301, 302, 303].includes(response.status)) body = undefined;

          // Credentials are posted only to the login form's origin, never forwarded by a 307/308.
          if (body !== undefined && next.origin !== url.origin)
            throw new InfoMentorError(
              'UNEXPECTED_PAGE',
              'InfoMentor requested an unsupported cross-origin form redirect.',
            );
          previous = url;
          url = next;
          continue;
        }

        if (response.status === 429) {
          await response.body?.cancel();
          const retry = response.headers.get('retry-after');

          const milliseconds =
            retry && /^\d+$/.test(retry)
              ? Number(retry) * 1000
              : retry
                ? Date.parse(retry) - Date.now()
                : NaN;

          const wait = Number.isFinite(milliseconds) && milliseconds > 0 ? milliseconds : 60_000;
          const now = Date.now();
          const cooldown = Math.min(wait, MAX_RATE_LIMIT_MS);
          this.cooldownUntil = now + cooldown;
          throw new InfoMentorError(
            'RATE_LIMITED',
            'InfoMentor is limiting requests. No automatic retry was made.',
            cooldown,
          );
        }

        let text: string;

        try {
          text = await readBody(response, 8 * 1024 * 1024, requestSignal);
        } catch (error) {
          if (!(error instanceof ResponseBodyTooLargeError)) throw error;
          throw new InfoMentorError(
            'UNEXPECTED_PAGE',
            'InfoMentor returned an unexpectedly large response.',
          );
        }

        if (
          /challenge-running|challenge-stage|challenges\.cloudflare\.com|<title[^>]*>\s*(?:just a moment|security check|verify you are human)/i.test(
            text,
          )
        )
          throw new InfoMentorError(
            'CHALLENGE_REQUIRED',
            'InfoMentor requires an interactive security check. Direct HTTP login cannot complete it; no automatic retry was made.',
          );

        if (response.status === 401) throw loginRequiredError();

        if (response.status === 403)
          throw new InfoMentorError(
            'ACCESS_DENIED',
            'InfoMentor denied access. Check the account before retrying.',
          );

        if (!response.ok)
          throw new InfoMentorError(
            'NETWORK_ERROR',
            'InfoMentor returned an error. Try again later.',
          );

        return { url: url.href, text };
      }

      throw new InfoMentorError('UNEXPECTED_PAGE', 'InfoMentor returned too many redirects.');
    } catch (error) {
      throwIfAborted(signal);

      if (error instanceof InfoMentorError) throw error;

      if (deadline.aborted)
        throw new InfoMentorError('NETWORK_ERROR', 'InfoMentor request timed out.');
      throw new InfoMentorError('NETWORK_ERROR', 'InfoMentor request failed. Check the network.');
    }
  }

  async isAuthenticated(signal?: AbortSignal): Promise<boolean> {
    const page = await this.request(
      new URL('authentication/authentication/isauthenticated/', parentUrl()).href,
      new URLSearchParams(),
      signal,
    );

    if (/^\s*(?:true|false)\s*$/.test(page.text)) return page.text.trim() === 'true';

    if (/\/authentication\/authentication\/login(?:callback)?\b/i.test(new URL(page.url).pathname))
      return false;
    throw new InfoMentorError(
      'UNEXPECTED_PAGE',
      'InfoMentor returned an unsupported authentication response.',
    );
  }

  async requireAuthentication(signal?: AbortSignal): Promise<void> {
    if (!(await this.isAuthenticated(signal))) throw loginRequiredError();
  }

  /**
   * A form POST to a parent-app endpoint, returning the body of a school page. Some endpoints
   * answer an empty body for an item the selected child cannot see.
   */
  async postApp(
    path: string,
    fields: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<string> {
    const page = await this.request(
      new URL(path, parentUrl()).href,
      new URLSearchParams(fields),
      signal,
    );

    requireSchoolPage(page);

    return page.text;
  }

  /** InfoMentor's read endpoints use form POSTs, including paging and search. */
  async readAppData<T>(
    path: string,
    fields: Record<string, string>,
    schema: z.ZodType<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const text = await this.postApp(path, fields, signal);

    try {
      return schema.parse(JSON.parse(text));
    } catch {
      throw new InfoMentorError(
        'UNEXPECTED_PAGE',
        'InfoMentor school data is unavailable or its format has changed.',
      );
    }
  }

  async readParent(signal?: AbortSignal, childId?: string): Promise<z.infer<typeof parentSchema>> {
    const page = await this.request(parentUrl(), undefined, signal);
    requireSchoolPage(page);
    let parent = parseParent(page.text);

    if (childId !== undefined) {
      const child = parent.account.pupils.find((pupil) => pupil.id === childId);

      if (!child)
        throw new InfoMentorError(
          'INVALID_CONFIGURATION',
          'This child is not registered in the account. Use a child ID from infomentor_get_overview.',
        );

      if (!child.selected) {
        if (!child.switchPupilUrl)
          throw new InfoMentorError(
            'UNEXPECTED_PAGE',
            'InfoMentor did not provide a child switch link.',
          );
        const url = trustedUrl(new URL(child.switchPupilUrl, parentUrl()).href);

        if (
          url.origin !== new URL(parentUrl()).origin ||
          !/^\/Account\/PupilSwitcher\/SwitchPupil\/\d+$/i.test(url.pathname) ||
          url.search ||
          url.hash
        )
          throw new InfoMentorError(
            'UNEXPECTED_PAGE',
            'InfoMentor returned an unsupported child switch link.',
          );

        try {
          await this.request(url.href, undefined, signal);
          parent = await this.readParent(signal);
        } catch (cause) {
          const error = cause instanceof InfoMentorError ? cause : undefined;
          throw new InfoMentorError(
            error?.code ?? 'UNEXPECTED_PAGE',
            'InfoMentor could not select the child. Selection may have changed; refresh infomentor_get_overview before continuing.',
            error?.retryAfterMs,
          );
        }
      }

      const selected = parent.account.pupils.filter((pupil) => pupil.selected);

      if (selected.length !== 1 || selected[0]?.id !== childId)
        throw new InfoMentorError(
          'UNEXPECTED_PAGE',
          'InfoMentor did not confirm the requested child. Selection may have changed; refresh infomentor_get_overview before continuing.',
        );
    }

    this.parent = parent;

    return parent;
  }
}

function requireSchoolPage(page: HttpPage): void {
  const url = new URL(page.url);

  if (
    url.origin !== new URL(parentUrl()).origin ||
    /^\/authentication\/authentication\/login(?:callback)?\b/i.test(url.pathname)
  )
    throw loginRequiredError();
}

export const parentSchema = z.object({
  account: z.object({
    currentUser: z.object({ id: z.string().min(1) }),
    pupils: z.array(pupilSchema.extend({ switchPupilUrl: z.string().nullish() })),
  }),
  apps: z.array(z.object({ codeName: z.string() })),
});

/** Read the JSON assignment; never evaluate scripts returned by the school site. */
export function parseParent(html: string): z.infer<typeof parentSchema> {
  let model: z.infer<typeof parentSchema> | undefined;
  let inScript = false;
  let script = '';

  const parser = new Parser({
    onopentag(name) {
      if (name === 'script') {
        inScript = true;
        script = '';
      }
    },
    ontext(text) {
      if (inScript) script += text;
    },
    onclosetag(name) {
      if (name !== 'script') return;
      inScript = false;
      const match = /IMHome\.home\.homeData\s*=\s*([\s\S]*?);\s*IMHome\.home\.init\(/.exec(script);

      if (!match?.[1]) return;

      try {
        model = parentSchema.parse(JSON.parse(match[1]));
      } catch {
        /* Reject incompatible bootstrap below. */
      }
    },
  });

  parser.end(html);

  if (!model)
    throw new InfoMentorError(
      'UNEXPECTED_PAGE',
      'InfoMentor parent data has changed or is unavailable.',
    );

  return model;
}
