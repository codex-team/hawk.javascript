import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HawkInitialSettings } from '../src';

describe('Slow fetch tracking', () => {
  const fetchSpy = vi.fn<typeof fetch>();
  let clock: number;
  let helpers: typeof import('./catcher.helpers');

  beforeEach(async () => {
    vi.resetModules();
    fetchSpy.mockReset();
    vi.stubGlobal('fetch', fetchSpy);
    clock = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => clock);
    helpers = await import('./catcher.helpers');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function resolveFetchAfter(durationMs: number, response = new Response()): void {
    fetchSpy.mockImplementationOnce(async () => {
      clock += durationMs;

      return response;
    });
  }

  it.each<HawkInitialSettings['issues']>([undefined, false, { slowFetch: false }])('leaves fetch untouched with issues set to %j', (issues) => {
    const { transport } = helpers.createTransport();

    helpers.createCatcher(transport, { issues });

    expect(window.fetch).toBe(fetchSpy);
  });

  it('uses the 3-second threshold independently of breadcrumbs', async () => {
    const { transport, sendSpy } = helpers.createTransport();

    helpers.createCatcher(transport, { issues: { slowFetch: true } });

    resolveFetchAfter(2999);
    await fetch('/fast');
    await helpers.wait();
    expect(sendSpy).not.toHaveBeenCalled();

    const response = new Response('body', { status: 503 });

    resolveFetchAfter(3000, response);
    await expect(fetch('/slow?token=secret#fragment')).resolves.toBe(response);
    await expect(response.text()).resolves.toBe('body');
    await helpers.wait();

    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(helpers.getLastPayload(sendSpy)).toMatchObject({
      title: 'Slow Fetch',
      addons: {
        'Slow Fetch': { url: `${location.origin}/slow`, method: 'GET', durationMs: 3000, statusCode: 503 },
      },
    });
  });

  it('shares one wrapper with breadcrumbs and preserves a rejected request', async () => {
    const { transport, sendSpy } = helpers.createTransport();
    const hawk = helpers.createCatcher(transport, { breadcrumbs: { trackClicks: false, trackNavigation: false } });
    const wrappedFetch = window.fetch;
    const beforeSend = vi.fn((event) => event);

    expect(wrappedFetch).not.toBe(fetchSpy);
    const monitor = helpers.createCatcher(transport, { issues: { slowFetch: { thresholdMs: 500 } }, beforeSend });
    expect(window.fetch).toBe(wrappedFetch);

    const request = new Request(`${location.origin}/api`, { method: 'POST' });
    const init = { method: 'PUT' };
    const error = new TypeError('Network error');

    fetchSpy.mockImplementationOnce(async () => {
      clock += 501;
      throw error;
    });

    await expect(fetch(request, init)).rejects.toBe(error);
    await helpers.wait();

    expect(fetchSpy).toHaveBeenCalledExactlyOnceWith(request, init);
    expect(beforeSend).toHaveBeenCalledTimes(1);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(helpers.getLastPayload(sendSpy).addons['Slow Fetch']).toEqual({
      url: `${location.origin}/api`,
      method: 'PUT',
      durationMs: 501,
    });
    expect(hawk.breadcrumbs.get()).toEqual([expect.objectContaining({
      category: 'fetch',
      data: expect.objectContaining({ method: 'PUT', statusCode: 0, durationMs: 501 }),
    })]);

    hawk.dispose();
    expect(window.fetch).toBe(wrappedFetch);

    resolveFetchAfter(500);
    await fetch('/after-destroy');
    await helpers.wait();

    expect(sendSpy).toHaveBeenCalledTimes(2);
    expect(hawk.breadcrumbs.get()).toEqual([]);

    monitor.dispose();
    expect(window.fetch).toBe(fetchSpy);
  });

  it('groups different resource URLs together and redacts the full outgoing payload', async () => {
    const { transport, sendSpy } = helpers.createTransport();
    const hawk = helpers.createCatcher(transport, {
      breadcrumbs: { trackClicks: false, trackNavigation: false },
      issues: { slowFetch: true },
    });

    const firstUrl = '/items/42?token=first-secret#first-fragment';

    resolveFetchAfter(3000);
    await fetch(firstUrl);
    await helpers.wait();

    const secondUrl = '/items/43?token=second-secret#second-fragment';
    const error = new TypeError(`Fetch failed for ${encodeURIComponent(new URL(secondUrl, location.href).href)}`);

    fetchSpy.mockImplementationOnce(async () => {
      clock += 3000;
      throw error;
    });
    await expect(fetch(secondUrl)).rejects.toBe(error);
    await helpers.wait();

    expect(sendSpy).toHaveBeenCalledTimes(2);
    const payloads = sendSpy.mock.calls.map(([message]) => message.payload);

    for (const [index, path] of ['/items/42', '/items/43'].entries()) {
      expect(payloads[index]).toMatchObject({
        title: 'Slow Fetch',
        addons: { 'Slow Fetch': { url: `${location.origin}${path}` } },
        breadcrumbs: expect.arrayContaining([expect.objectContaining({
          category: 'fetch',
          message: expect.stringContaining(path),
          data: expect.objectContaining({ url: path }),
        })]),
      });
    }
    expect(JSON.stringify(payloads)).not.toMatch(/first-secret|second-secret|first-fragment|second-fragment/);
    hawk.dispose();
  });

  it('ignores fetches started by a custom transport after an await without an ignore rule', async () => {
    const { transport, sendSpy } = helpers.createTransport();

    sendSpy.mockImplementationOnce(async () => {
      await Promise.resolve();
      await fetch(new URL('/deferred-events', location.href));
    });

    const hawk = helpers.createCatcher(transport, { issues: { slowFetch: true } });

    fetchSpy.mockImplementation(async () => {
      clock += 3001;

      return new Response();
    });

    await fetch('/trigger');
    await helpers.wait();

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(sendSpy).toHaveBeenCalledTimes(1);

    await fetch('/after-send');
    await helpers.wait();

    expect(sendSpy).toHaveBeenCalledTimes(2);
    hawk.dispose();
  });

  it('tracks application requests while a custom HTTP transport is sending', async () => {
    const { transport, sendSpy } = helpers.createTransport();
    const hawk = helpers.createCatcher(transport, {
      collectorEndpoint: '/events',
      issues: { slowFetch: true },
    });

    let finishSend!: () => void;
    const pending = new Promise<void>((resolve) => {
      finishSend = resolve;
    });

    sendSpy.mockImplementationOnce(async () => {
      await Promise.resolve();
      await fetch('/events?batch=1');
      await pending;
    });

    fetchSpy.mockImplementation(async () => {
      clock += 3001;

      return new Response();
    });
    await fetch('/trigger');
    await helpers.wait();

    await fetch('/items');
    finishSend();
    await helpers.wait();

    expect(sendSpy).toHaveBeenCalledTimes(2);
    expect(helpers.getLastPayload(sendSpy).addons['Slow Fetch'].url).toBe(`${location.origin}/items`);
    hawk.dispose();
  });

  it('keeps breadcrumb hooks until the last owner disposes', async () => {
    const { transport } = helpers.createTransport();
    const first = helpers.createCatcher(transport, { breadcrumbs: {} });
    const second = helpers.createCatcher(transport, { breadcrumbs: {} });

    helpers.createCatcher(transport).dispose();
    first.dispose();
    first.dispose();
    resolveFetchAfter(100);
    await fetch('/shared?secret=1');
    expect(second.breadcrumbs.get()).toMatchObject([{ data: { url: '/shared' } }]);
    second.dispose();
    expect(window.fetch).toBe(fetchSpy);
  });

  it('continues to honor the URL filter for application requests', async () => {
    const { transport, sendSpy } = helpers.createTransport();
    const ignoreUrl = vi.fn((url: URL) => url.searchParams.has('skip'));
    const hawk = helpers.createCatcher(transport, { issues: { slowFetch: { ignoreUrl } } });

    resolveFetchAfter(3000);
    await fetch('/ignored?skip=1');
    await helpers.wait();

    expect(ignoreUrl).toHaveBeenCalledExactlyOnceWith(new URL('/ignored?skip=1', document.baseURI));
    expect(sendSpy).not.toHaveBeenCalled();
    hawk.dispose();
  });

  it('unsubscribes an old catcher while a fetch is in progress and can recreate it', async () => {
    const old = helpers.createTransport();
    const current = helpers.createTransport();
    const settings = { issues: { slowFetch: true }, breadcrumbs: { trackClicks: false, trackNavigation: false } };
    const previous = helpers.createCatcher(old.transport, settings);
    let finishFetch!: (response: Response) => void;

    fetchSpy.mockImplementationOnce(() => new Promise((resolve) => {
      finishFetch = resolve;
    }));
    const pending = fetch('/in-progress');

    previous.dispose();
    expect(window.fetch).toBe(fetchSpy);
    const next = helpers.createCatcher(current.transport, settings);

    clock += 3000;
    finishFetch(new Response());
    await pending;
    await helpers.wait();
    expect(current.sendSpy).not.toHaveBeenCalled();

    resolveFetchAfter(3000);
    await fetch('/after-recreate');
    await helpers.wait();

    expect(old.sendSpy).not.toHaveBeenCalled();
    expect(current.sendSpy).toHaveBeenCalledTimes(1);
    expect(next.breadcrumbs.get()).toHaveLength(1);
    next.dispose();
    expect(window.fetch).toBe(fetchSpy);
  });
});
