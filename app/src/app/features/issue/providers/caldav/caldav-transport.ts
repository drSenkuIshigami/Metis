export const CALDAV_NS = 'urn:ietf:params:xml:ns:caldav';
const DAV = 'DAV:';

interface RequestOptions {
  url: string;
  method: string;
  headers: Record<string, string>;
  data?: string;
}
type Request = (options: RequestOptions) => Promise<{
  status: number;
  headers: Record<string, string>;
  data: string;
}>;
interface QueryNode {
  name: string[];
  attributes?: string[][];
  children?: QueryNode[];
  value?: string;
}
interface TransportTask {
  data: string;
  url: string;
  etag: string;
  update: () => Promise<string>;
  delete: (headers?: Record<string, string>) => Promise<string>;
}

interface TransportCalendar {
  url: string;
  displayname?: string;
  readOnly: boolean;
  createObject: (
    name: string,
    headers: Record<string, string>,
    data: string,
  ) => Promise<string>;
  calendarQuery: (query: unknown[]) => Promise<TransportTask[]>;
}

const escapeXml = (value: string): string =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
const queryXml = (node: QueryNode): string => {
  const tag = 'c:' + node.name[1];
  const attributes = (node.attributes ?? [])
    .map(([key, value]) => ' ' + key + '="' + escapeXml(value) + '"')
    .join('');
  return (
    '<' +
    tag +
    attributes +
    '>' +
    (node.children ?? []).map(queryXml).join('') +
    escapeXml(node.value ?? '') +
    '</' +
    tag +
    '>'
  );
};
const elements = (
  parent: Element | Document,
  namespace: string,
  name: string,
): Element[] => Array.from(parent.getElementsByTagNameNS(namespace, name));
const value = (parent: Element, namespace: string, name: string): string =>
  elements(parent, namespace, name)[0]?.textContent ?? '';
const properties = (response: Element): Element[] =>
  elements(response, DAV, 'propstat')
    .filter((item) => /\s2\d\d(?:\s|$)/.test(value(item, DAV, 'status')))
    .flatMap((item) => elements(item, DAV, 'prop'));

export class CalDavTransport {
  calendarHomes: {
    url: string;
    findAllCalendars: () => Promise<TransportCalendar[]>;
  }[] = [];
  private readonly root: URL;

  constructor(
    url: string,
    private readonly authorization: string,
    private readonly request: Request,
  ) {
    this.root = new URL(url);
  }

  private resolve(href: string, base: string): string {
    if (!href.trim()) throw new Error('CalDAV response is missing a resource URL');
    const url = new URL(href, base);
    if (url.origin !== this.root.origin || url.username || url.password) {
      throw new Error('CalDAV returned a URL outside the configured server');
    }
    return url.href;
  }

  private async send(
    url: string,
    method: string,
    headers: Record<string, string>,
    data?: string,
  ): Promise<string> {
    const response = await this.request({
      url: this.resolve(url, this.root.href),
      method,
      headers: { Authorization: this.authorization, ...headers },
      data,
    });
    if (response.status < 200 || response.status >= 300) {
      throw new Error('CalDAV request failed with status ' + response.status);
    }
    return response.data;
  }

  private async xml(
    url: string,
    method: string,
    depth: string,
    body: string,
  ): Promise<Element[]> {
    const data = await this.send(
      url,
      method,
      {
        Depth: depth,
        ['Content-Type']: 'application/xml; charset=utf-8',
      },
      body,
    );
    const doc = new DOMParser().parseFromString(data, 'application/xml');
    if (
      doc.documentElement.localName !== 'multistatus' ||
      doc.documentElement.namespaceURI !== DAV
    ) {
      throw new Error('Invalid CalDAV multistatus response');
    }
    return elements(doc, DAV, 'response');
  }

  private propfind(url: string, depth: string, props: string): Promise<Element[]> {
    return this.xml(
      url,
      'PROPFIND',
      depth,
      '<d:propfind xmlns:d="DAV:" xmlns:c="' +
        CALDAV_NS +
        '"><d:prop>' +
        props +
        '</d:prop></d:propfind>',
    );
  }

  async connect(): Promise<void> {
    const rootProps = (
      await this.propfind(
        this.root.href,
        '0',
        '<d:current-user-principal/><c:calendar-home-set/>',
      )
    ).flatMap(properties);
    const homes = (props: Element[]): string[] =>
      props.flatMap((prop) =>
        elements(prop, CALDAV_NS, 'calendar-home-set').flatMap((home) =>
          elements(home, DAV, 'href').map((href) => href.textContent ?? ''),
        ),
      );
    let homeUrls = homes(rootProps);
    let base = this.root.href;
    if (!homeUrls.length) {
      const principal = rootProps
        .flatMap((prop) => elements(prop, DAV, 'current-user-principal'))
        .map((prop) => value(prop, DAV, 'href'))
        .find(Boolean);
      if (!principal) throw new Error('CalDAV principal not found');
      base = this.resolve(principal, base);
      homeUrls = homes(
        (await this.propfind(base, '0', '<c:calendar-home-set/>')).flatMap(properties),
      );
    }
    if (!homeUrls.length) throw new Error('CalDAV calendar home not found');
    this.calendarHomes = homeUrls.map((href) => {
      const url = this.resolve(href, base);
      return {
        url,
        findAllCalendars: async () =>
          (
            await this.propfind(
              url,
              '1',
              '<d:resourcetype/><d:displayname/><d:current-user-privilege-set/>',
            )
          ).flatMap((response) => {
            const props = properties(response);
            if (!props.some((prop) => elements(prop, CALDAV_NS, 'calendar').length))
              return [];
            const resource = this.resolve(value(response, DAV, 'href'), url);
            const name = props
              .map((prop) => value(prop, DAV, 'displayname'))
              .find(Boolean);
            const privileges = props.flatMap((prop) =>
              elements(prop, DAV, 'current-user-privilege-set'),
            );
            const readOnly =
              privileges.length > 0 &&
              !privileges.some((prop) =>
                ['write', 'write-content', 'all'].some(
                  (privilege) => elements(prop, DAV, privilege).length,
                ),
              );
            return [this._calendar(resource, name, readOnly)];
          }),
      };
    });
  }

  private _calendar(
    url: string,
    displayname: string | undefined,
    readOnly: boolean,
  ): TransportCalendar {
    const base = url.endsWith('/') ? url : url + '/';
    return {
      url,
      displayname,
      readOnly,
      createObject: (name: string, headers: Record<string, string>, data: string) =>
        this.send(
          this.resolve(name, base),
          'PUT',
          { ['Content-Type']: 'text/calendar; charset=utf-8', ...headers },
          data,
        ),
      calendarQuery: async (query: unknown[]) => {
        const responses = await this.xml(
          url,
          'REPORT',
          '1',
          '<c:calendar-query xmlns:d="DAV:" xmlns:c="' +
            CALDAV_NS +
            '"><d:prop><d:getetag/><c:calendar-data/></d:prop><c:filter>' +
            (query as QueryNode[]).map(queryXml).join('') +
            '</c:filter></c:calendar-query>',
        );
        return responses.flatMap((response) => {
          const props = properties(response);
          const data = props
            .map((prop) => value(prop, CALDAV_NS, 'calendar-data'))
            .find(Boolean);
          if (!data) return [];
          const resource = this.resolve(value(response, DAV, 'href'), base);
          if (resource.replace(/\/+$/, '') === url.replace(/\/+$/, '')) {
            throw new Error('CalDAV task URL identifies the calendar collection');
          }
          const etag =
            props.map((prop) => value(prop, DAV, 'getetag')).find(Boolean) ?? '';
          const task = {
            data,
            url: resource,
            etag,
            update: () =>
              this.send(
                resource,
                'PUT',
                {
                  ['Content-Type']: 'text/calendar; charset=utf-8',
                  ['If-Match']: etag || '*',
                },
                task.data,
              ),
            delete: (headers: Record<string, string> = {}) =>
              this.send(resource, 'DELETE', { ['If-Match']: etag || '*', ...headers }),
          };
          return [task];
        });
      },
    };
  }
}
