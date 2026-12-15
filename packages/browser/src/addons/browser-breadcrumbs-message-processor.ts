import type { MessageProcessor, ProcessingPayload } from '@hawk.so/core';
import type { BreadcrumbsOptions } from './breadcrumbs';
import { BrowserBreadcrumbStore } from './breadcrumbs';
import type { ErrorsCatcherType } from '@hawk.so/types/src/catchers/catcher-message';

/**
 * Attaches breadcrumbs to payload.
 */
export class BrowserBreadcrumbsMessageProcessor<T extends ErrorsCatcherType> implements MessageProcessor<T> {
  /** Store initialized for this processor. */
  private readonly breadcrumbStore = BrowserBreadcrumbStore.getInstance();

  /**
   * Initialize message processor including {@link BrowserBreadcrumbStore} initialization.
   *
   * @param options {@link BrowserBreadcrumbStore} settings required for initialization.
   */
  constructor(options: BreadcrumbsOptions = {}) {
    this.breadcrumbStore.acquire(options);
  }

  /**
   * Sets `payload.breadcrumbs` from snapshot if non-empty; skips otherwise.
   *
   * @param payload - event message payload to enrich
   * @returns modified payload with breadcrumbs set, or original payload unchanged
   */
  public apply(
    payload: ProcessingPayload<T>
  ): ProcessingPayload<T> | null {
    const breadcrumbs = this.breadcrumbStore.get();

    if (breadcrumbs.length > 0) {
      payload.breadcrumbs = breadcrumbs;
    }

    return payload;
  }
}
