/* eslint-disable @typescript-eslint/no-explicit-any */
import { isArray, isClassInstance, isClassPrototype, isPlainObject, isString } from '../utils/type-guards';

/** Sensitive field names shared by string redaction and sanitizer tests. */
export const SENSITIVE_DATA_KEYS = [
  'auth', 'authorization', 'access_token', 'accesstoken', 'token', 'jwt', 'session', 'sessionid', 'session_id',
  'api_key', 'apikey', 'x-api-key', 'x-auth-token', 'bearer', 'client_secret', 'secret', 'credentials',
  'password', 'passwd', 'pwd', 'mysql_pwd', 'oldpassword', 'old-password', 'old_password',
  'newpassword', 'new-password', 'new_password', 'private_key', 'ssh_key',
  'card', 'cardnumber', 'card[number]', 'creditcard', 'credit_card', 'pan', 'pin', 'security_code',
  'stripetoken', 'cloudpayments_public_id', 'cloudpayments_secret', 'dsn', 'ssn', 'email',
] as const;

const FILTERED_VALUE_PLACEHOLDER = '[filtered]';

const SENSITIVE_KEY_REGEX = new RegExp(
  `^(?:${SENSITIVE_DATA_KEYS.map(key => key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')}|[a-z0-9]+[_-]?token)$`,
  'i'
);
const KEY_CHARACTER = /[a-z0-9_-]/i;
const WORD_CHARACTER = /[a-z0-9]/i;
const STRUCTURE_DELIMITER = /[,}\]&\r\n]/;

/**
 * Checks whether a character can appear in an unquoted key.
 *
 * @param char - character to check
 * @returns {boolean} Whether the character can appear in an unquoted key.
 */
function isKeyCharacter(char: string | undefined): boolean {
  return char !== undefined && (KEY_CHARACTER.test(char) || char === '[' || char === ']');
}

/**
 * Checks whether a character is part of an identifier.
 *
 * @param char - character to check
 * @returns {boolean} Whether the character is part of an identifier.
 */
function isWordCharacter(char: string | undefined): boolean {
  return char !== undefined && WORD_CHARACTER.test(char);
}

/**
 * Identifies apostrophes inside words rather than string delimiters.
 *
 * @param source - full source string
 * @param index - character index
 * @returns {boolean} Whether the apostrophe is inside a word.
 */
function isApostrophe(source: string, index: number): boolean {
  return source[index] === "'" && isWordCharacter(source[index - 1]) && isWordCharacter(source[index + 1]);
}

/**
 * Counts consecutive backslashes immediately before an index.
 *
 * @param source - full source string
 * @param position - index before which to count
 * @returns {number} Number of consecutive backslashes.
 */
function precedingBackslashes(source: string, position: number): number {
  let count = 0;

  for (let index = position - 1; index >= 0 && source[index] === '\\'; index--) {
    count++;
  }

  return count;
}
/**
 * Finds a closing quote using escape parity, or a separately selected escaped JSON mode.
 *
 * @param source - full source string
 * @param start - opening quote index
 * @param escapedJson - whether the source is escaped JSON
 * @returns {number} Index of the closing quote, or source length if unmatched.
 */
function quotedEnd(source: string, start: number, escapedJson = false): number {
  const quote = source[start];
  const wantedParity = escapedJson ? 1 : 0;

  for (let index = start + 1; index < source.length; index++) {
    if (source[index] === quote && !isApostrophe(source, index)
      && precedingBackslashes(source, index) % 2 === wantedParity) {
      return index;
    }
  }

  return source.length;
}
/**
 * Advances over whitespace before an assignment value.
 *
 * @param source - full source string
 * @param start - first index to inspect
 * @returns {number} Index of the first non-whitespace character.
 */
function skipWhitespace(source: string, start: number): number {
  let index = start;

  while (index < source.length && /\s/.test(source[index])) {
    index++;
  }

  return index;
}

/**
 * Finds a later sensitive field boundary when a malformed quoted value runs into it.
 *
 * @param source - full source string
 * @param start - first index to inspect
 * @param limit - exclusive end index
 * @returns {number} Index of the boundary, or -1 when none exists.
 */
function nextSensitiveFieldBoundary(source: string, start: number, limit: number): number {
  for (let index = start; index < limit; index++) {
    if (source[index] !== ',') {
      continue;
    }

    const keyStart = skipWhitespace(source, index + 1);
    const keyQuote = source[keyStart];

    if (keyQuote !== '"' && keyQuote !== "'") {
      continue;
    }

    const escapedJson = precedingBackslashes(source, keyStart) % 2 === 1;
    const keyEnd = quotedEnd(source, keyStart, escapedJson);

    const key = source.slice(keyStart + 1, keyEnd - (escapedJson ? precedingBackslashes(source, keyEnd) : 0));
    const delimiterIndex = skipWhitespace(source, keyEnd + 1);

    if (SENSITIVE_KEY_REGEX.test(key) && (source[delimiterIndex] === ':' || source[delimiterIndex] === '=')) {
      return index;
    }
  }

  return -1;
}

/**
 * Finds the end of a quoted, structured, or scalar assignment value.
 *
 * @param source - full source string
 * @param start - value start index
 * @param quoteContext - enclosing quote, if present
 * @returns {number} Index immediately after the value.
 */
function valueEnd(source: string, start: number, quoteContext = ''): number {
  let quoteStart = start;

  while (source[quoteStart] === '\\') {
    quoteStart++;
  }

  if (source[quoteStart] === '"' || source[quoteStart] === "'") {
    const escapedJson = precedingBackslashes(source, quoteStart) % 2 === 1;
    const end = quotedEnd(source, quoteStart, escapedJson);
    const boundary = nextSensitiveFieldBoundary(source, quoteStart + 1, end);

    return boundary >= 0 ? boundary : end + 1;
  }

  const first = source[start];

  if (first === '{' || first === '[') {
    const closing: string[] = [];
    let quote = '';
    let escaped = false;

    for (let index = start; index < source.length; index++) {
      const char = source[index];

      if (quote) {
        if (escaped) {
          escaped = false;
        } else if (char === '\\') {
          escaped = true;
        } else if (char === quote && !isApostrophe(source, index)) {
          quote = '';
        }

        continue;
      }

      if ((char === '"' || char === "'") && !isApostrophe(source, index)) {
        quote = char;
      } else if (char === '{') {
        closing.push('}');
      } else if (char === '[') {
        closing.push(']');
      } else if (char === '}' || char === ']') {
        if (closing.pop() === char && closing.length === 0) {
          return index + 1;
        }
      }
    }

    return source.length;
  }

  let index = start;

  while (index < source.length
    && !STRUCTURE_DELIMITER.test(source[index])
    && !/\s/.test(source[index])
    && (!quoteContext || source[index] !== quoteContext)) {
    index++;
  }

  return index;
}

/**
 * Consumes a complete unquoted Authorization header value.
 *
 * @param source - full source string
 * @param start - value start index
 * @param quoteContext - enclosing quote, if present
 * @returns {number} Index immediately after the header value.
 */
function authorizationValueEnd(source: string, start: number, quoteContext: string): number {
  if (source[start] === '"' || source[start] === "'") {
    return quotedEnd(source, start) + 1;
  }

  let index = start;

  while (index < source.length
    && !STRUCTURE_DELIMITER.test(source[index])
    && source[index] !== '&'
    && (!quoteContext || source[index] !== quoteContext)) {
    index++;
  }

  return index;
}

/**
 * Builds a replacement that keeps the value's quote style when possible.
 *
 * @param source - full source string
 * @param start - value start index
 * @param keyQuote - quote used for the sensitive key
 * @param quoteContext - enclosing quote, if present
 * @param delimiter - assignment delimiter
 * @param isAuthorization - whether this is an Authorization header
 * @returns {string} Redacted representation of the value.
 */
function filteredValue(source: string, start: number, keyQuote: string, quoteContext: string, delimiter: string, isAuthorization: boolean): string {
  let quoteStart = start;

  while (source[quoteStart] === '\\') {
    quoteStart++;
  }

  const valueQuote = source[quoteStart];

  if (valueQuote === '"' || valueQuote === "'") {
    const escapedQuote = source.slice(start, quoteStart);

    return `${escapedQuote}${valueQuote}${FILTERED_VALUE_PLACEHOLDER}${escapedQuote}${valueQuote}`;
  }

  if (quoteContext || delimiter === '=' || isAuthorization) {
    return FILTERED_VALUE_PLACEHOLDER;
  }

  const replacementQuote = keyQuote || '"';

  return `${replacementQuote}${FILTERED_VALUE_PLACEHOLDER}${replacementQuote}`;
}
/**
 * Redacts sensitive assignments in one linear scan, even after unmatched quotes.
 *
 * @param source - string that may contain sensitive assignments
 * @returns {string} String with sensitive values replaced.
 */
function sanitizeSensitiveString(source: string): string {
  let result = '';
  let outputCursor = 0;
  let index = 0;
  let quote = '';
  let escaped = false;

  while (index < source.length) {
    const char = source[index];

    // Check quoted key candidates even when an unmatched quote left us inside text.
    if ((char === '"' || char === "'") && !isApostrophe(source, index)) {
      const escapedJson = precedingBackslashes(source, index) % 2 === 1;
      const end = quotedEnd(source, index, escapedJson);
      const closingEscapes = escapedJson ? precedingBackslashes(source, end) : 0;
      const key = source.slice(index + 1, end - closingEscapes);
      const delimiterIndex = skipWhitespace(source, end + 1);
      const delimiter = source[delimiterIndex];

      if ((delimiter === ':' || delimiter === '=') && SENSITIVE_KEY_REGEX.test(key)) {
        const valueStart = skipWhitespace(source, delimiterIndex + 1);
        const isAuthorization = key.toLowerCase() === 'authorization';
        const valueEndIndex = isAuthorization
          ? authorizationValueEnd(source, valueStart, quote)
          : valueEnd(source, valueStart, quote);

        if (valueEndIndex > valueStart) {
          result += source.slice(outputCursor, valueStart)
            + filteredValue(source, valueStart, char, quote, delimiter, isAuthorization);
          outputCursor = valueEndIndex;
          index = valueEndIndex;
          continue;
        }
      }
    }

    if (quote) {
      if (escaped) {
        escaped = false;
        index++;
        continue;
      }

      if (char === '\\') {
        escaped = true;
        index++;
        continue;
      }

      if (char === quote && !isApostrophe(source, index)) {
        quote = '';
        index++;
        continue;
      }

      index++;
      continue;
    } else if ((char === '"' || char === "'") && !isApostrophe(source, index)) {
      const escapedJson = precedingBackslashes(source, index) % 2 === 1;
      const end = quotedEnd(source, index, escapedJson);

      if (end < source.length) {
        const delimiterIndex = skipWhitespace(source, end + 1);
        const delimiter = source[delimiterIndex];

        if (delimiter === ':' || delimiter === '=') {
          index = end + 1;
          continue;
        }

        if (escapedJson) {
          index = end + 1;
          continue;
        }
      }

      quote = char;
      index++;
      continue;
    }

    if (isKeyCharacter(char) && !isKeyCharacter(source[index - 1])) {
      let keyEnd = index + 1;

      while (isKeyCharacter(source[keyEnd])) {
        keyEnd++;
      }

      const key = source.slice(index, keyEnd);
      const delimiterIndex = skipWhitespace(source, keyEnd);
      const delimiter = source[delimiterIndex];

      if ((delimiter === ':' || delimiter === '=') && SENSITIVE_KEY_REGEX.test(key)) {
        const valueStart = skipWhitespace(source, delimiterIndex + 1);
        const isAuthorization = key.toLowerCase() === 'authorization';
        const valueEndIndex = isAuthorization
          ? authorizationValueEnd(source, valueStart, quote)
          : valueEnd(source, valueStart, quote);

        if (valueEndIndex > valueStart) {
          result += source.slice(outputCursor, valueStart)
            + filteredValue(source, valueStart, '', quote, delimiter, isAuthorization);
          outputCursor = valueEndIndex;
          index = valueEndIndex;
          continue;
        }
      }
    }

    index++;
  }

  return result + source.slice(outputCursor);
}

/**
 * Custom type handler for Sanitizer.
 *
 * Allows user to register their own formatters from external packages.
 */
export interface SanitizerTypeHandler {
  /**
   * Checks if this handler should be applied to given value
   *
   * @returns `true`
   */
  check: (target: any) => boolean;

  /**
   * Formats the value into a sanitized representation
   */
  format: (target: any) => any;
}

/**
 * This class provides methods for preparing data to sending to Hawk
 * - trim long strings
 * - represent big objects as "<big object>"
 * - represent class as <class SomeClass> or <instance of SomeClass>
 */
export class Sanitizer {
  /**
   * Maximum string length
   */
  private static readonly maxStringLen: number = 200;

  /**
   * If object in stringified JSON has more keys than this value,
   * it will be represented as "<big object>"
   */
  private static readonly maxObjectKeysCount: number = 20;

  /**
   * Maximum depth of context object
   */
  private static readonly maxDepth: number = 5;

  /**
   * Maximum length of context arrays
   */
  private static readonly maxArrayLength: number = 10;

  /**
   * Custom type handlers registered via {@link registerHandler}.
   *
   * Checked in {@link sanitize} before built-in type checks.
   */
  private static readonly customHandlers: SanitizerTypeHandler[] = [];

  /**
   * Register a custom type handler.
   * Handlers are checked before built-in type checks, in reverse registration order
   * (last registered = highest priority).
   *
   * @param handler - handler to register
   */
  public static registerHandler(handler: SanitizerTypeHandler): void {
    Sanitizer.customHandlers.unshift(handler);
  }

  /**
   * Apply sanitizing for array/object/primitives
   *
   * @param data - any object to sanitize
   * @param depth - current depth of recursion
   * @param seen - Set of already seen objects to prevent circular references
   */
  public static sanitize(data: any, depth = 0, seen = new WeakSet<object>()): any {
    return Sanitizer.sanitizeInternal(data, depth, seen, true);
  }

  /**
   * Sanitizes a value tree and controls whether nested strings are parsed as log text.
   *
   * @param data - value to sanitize
   * @param depth - current recursion depth
   * @param seen - objects already visited
   * @param scanStringValues - whether to scan strings for sensitive assignments
   * @returns {any} Sanitized value.
   */
  private static sanitizeInternal(
    data: any,
    depth: number,
    seen: WeakSet<object>,
    scanStringValues: boolean
  ): any {
    // Check for circular references on objects and arrays
    if (data !== null && typeof data === 'object') {
      if (seen.has(data)) {
        return '<circular>';
      }
      seen.add(data);
    }

    // If value is an Array, apply sanitizing for each element
    if (isArray(data)) {
      return this.sanitizeArray(data, depth + 1, seen, scanStringValues);
    }

    // Check additional handlers provided by env-specific modules or users
    // to sanitize some additional cases (e.g. specific object types)
    for (const handler of Sanitizer.customHandlers) {
      if (handler.check(data)) {
        return handler.format(data);
      }
    }

    // If values is a not-constructed class, it will be formatted as "<class SomeClass>"
    // class Editor {...} -> <class Editor>
    if (isClassPrototype(data)) {
      return Sanitizer.formatClassPrototype(data);
    }

    // If values is a some class instance, it will be formatted as "<instance of SomeClass>"
    // new Editor() -> <instance of Editor>
    if (isClassInstance(data)) {
      return Sanitizer.formatClassInstance(data);
    }

    // If values is an object, do recursive call
    if (isPlainObject(data)) {
      return Sanitizer.sanitizeObject(data, depth + 1, seen, scanStringValues);
    }

    // If values is a string, trim it for max-length
    if (isString(data)) {
      return scanStringValues ? Sanitizer.sanitizeString(data) : Sanitizer.trimString(data);
    }

    // If values is a number, boolean and other primitive, leave as is
    return data;
  }

  /**
   * Apply sanitizing for each element of the array
   *
   * @param arr - array to sanitize
   * @param depth - current depth of recursion
   * @param seen - Set of already seen objects to prevent circular references
   * @param scanStringValues - whether to scan strings for sensitive assignments
   */
  private static sanitizeArray(
    arr: any[],
    depth: number,
    seen: WeakSet<object>,
    scanStringValues: boolean
  ): any[] {
    // If the maximum length is reached, slice array to max length and add a placeholder
    const length = arr.length;

    if (length > Sanitizer.maxArrayLength) {
      arr = arr.slice(0, Sanitizer.maxArrayLength);
      arr.push(`<${length - Sanitizer.maxArrayLength} more items...>`);
    }

    return arr.map((item: any) => {
      return Sanitizer.sanitizeInternal(item, depth, seen, scanStringValues);
    });
  }

  /**
   * Process object values recursive
   *
   * @param data - object to beautify
   * @param depth - current depth of recursion
   * @param seen - Set of already seen objects to prevent circular references
   * @param scanStringValues - whether to scan strings for sensitive assignments
   */
  private static sanitizeObject(
    data: { [key: string]: any },
    depth: number,
    seen: WeakSet<object>,
    scanStringValues: boolean
  ): Record<string, any> | '<deep object>' | '<big object>' {
    // If the maximum depth is reached, return a placeholder
    if (depth > Sanitizer.maxDepth) {
      return '<deep object>';
    }

    // If the object has more keys than the limit, return a placeholder
    if (Object.keys(data).length > Sanitizer.maxObjectKeysCount) {
      return '<big object>';
    }

    const result: any = {};

    for (const key in data) {
      if (Object.prototype.hasOwnProperty.call(data, key)) {
        result[key] = SENSITIVE_KEY_REGEX.test(key)
          ? FILTERED_VALUE_PLACEHOLDER
          : Sanitizer.sanitizeInternal(data[key], depth, seen, scanStringValues);
      }
    }

    return result;
  }

  /**
   * Return name of a passed class
   *
   * @param target - not-constructed class
   */
  private static getClassNameByPrototype(target: any): string {
    return target.name;
  }

  /**
   * Return name of a class by an instance
   *
   * @param target - instance of some class
   */
  private static getClassNameByInstance(target: any): string {
    return Sanitizer.getClassNameByPrototype(target.constructor);
  }

  /**
   * Redact sensitive values embedded in text before trimming it.
   *
   * @param value - string to sanitize
   * @returns {string} Sanitized string trimmed to the configured length.
   */
  private static sanitizeString(value: string): string {
    const trimmedValue = value.trimStart();

    if (trimmedValue.startsWith('{') || trimmedValue.startsWith('[')) {
      try {
        const parsed = JSON.parse(value);

        if (isPlainObject(parsed) || isArray(parsed)) {
          const sanitized = Sanitizer.sanitizeInternal(parsed, 0, new WeakSet<object>(), false);

          return Sanitizer.trimString(
            typeof sanitized === 'string' ? sanitized : JSON.stringify(sanitized) || ''
          );
        }
      } catch {
        // Fall through to the text sanitizer for malformed JSON-like strings.
      }
    }

    return Sanitizer.trimString(sanitizeSensitiveString(value));
  }
  /**
   * Trim string if it reaches max length
   *
   * @param target - string to check
   */
  private static trimString(target: string): string {
    if (target.length > Sanitizer.maxStringLen) {
      return target.substring(0, Sanitizer.maxStringLen) + '…';
    }

    return target;
  }

  /**
   * Represent not-constructed class as "<class SomeClass>"
   *
   * @param target - class to format
   */
  private static formatClassPrototype(target: any): string {
    const className = Sanitizer.getClassNameByPrototype(target);

    return `<class ${className}>`;
  }

  /**
   * Represent a some class instance as a "<instance of SomeClass>"
   *
   * @param target - class instance to format
   */
  private static formatClassInstance(target: any): string {
    const className = Sanitizer.getClassNameByInstance(target);

    return `<instance of ${className}>`;
  }
}
