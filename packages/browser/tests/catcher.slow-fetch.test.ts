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
      title: 'Slow Fetch — GET /slow',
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
    helpers.createCatcher(transport, { issues: { slowFetch: { thresholdMs: 500 } }, beforeSend });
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

    const { BrowserBreadcrumbStore } = await import('../src/addons/breadcrumbs');

    BrowserBreadcrumbStore.getInstance().destroy();
    expect(window.fetch).toBe(wrappedFetch);

    resolveFetchAfter(500);
    await fetch('/after-destroy');
    await helpers.wait();

    expect(sendSpy).toHaveBeenCalledTimes(2);
    expect(hawk.breadcrumbs.get()).toEqual([]);
  });

  it('skips requests started by a custom transport and URLs explicitly excluded', async () => {
    const { transport, sendSpy } = helpers.createTransport();

    sendSpy.mockImplementationOnce(async () => {
      await fetch('/hawk-events');
      await fetch(new URL('/deferred-events', location.href));
    });

    const hawk = helpers.createCatcher(transport, {
      issues: { slowFetch: { ignoreUrl: (url: URL) => url.pathname === '/deferred-events' } },
    });

    fetchSpy.mockImplementation(async () => {
      clock += 3001;

      return new Response();
    });

    hawk.send('manual event');
    await helpers.wait();

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(sendSpy).toHaveBeenCalledTimes(1);
  });
});
