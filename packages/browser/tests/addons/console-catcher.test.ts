import { describe, expect, it } from 'vitest';
import { ConsoleCatcher } from '../../src/addons/consoleCatcher';

interface ConsoleCatcherInternals {
  formatConsoleArgs(args: unknown[]): { message: string; styles: string[] };
  addToConsoleOutput(event: { method: string; timestamp: Date; type: string; message: string; stack: string; fileLine: string; styles: string[] }): void;
  getConsoleLogStack(): Array<{ message: string }>;
}

describe('ConsoleCatcher', () => {
  it.each([
    { args: ['Variables {"password":"secret"}'], expected: 'Variables {"password":"[filtered]"}' },
    { args: ['%cVariables {"email":"test@example.invalid"}', 'color: red'], expected: '%cVariables {"email":"[filtered]"}' },
  ])('sanitizes the final console message', ({ args, expected }) => {
    const catcher = ConsoleCatcher.getInstance() as unknown as ConsoleCatcherInternals;
    const formatted = catcher.formatConsoleArgs(args);

    catcher.addToConsoleOutput({
      method: 'log', timestamp: new Date(), type: 'log', message: formatted.message,
      stack: '', fileLine: '', styles: formatted.styles,
    });

    const events = catcher.getConsoleLogStack();

    expect(events[events.length - 1]?.message).toBe(expected);
  });
});
