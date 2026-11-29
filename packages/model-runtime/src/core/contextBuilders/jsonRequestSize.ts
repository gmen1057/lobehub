// The SDK uses compact JSON.stringify. Count the same UTF-8 bytes without
// serializing a second full copy of a potentially media-heavy request.
export const assertJsonRequestSize = (
  payload: unknown,
  limit: number,
  tooLarge: () => Error,
): void => {
  let remaining = limit;
  const use = (bytes: number) => {
    remaining -= bytes;
    if (remaining < 0) throw tooLarge();
  };
  const encoder = new TextEncoder();
  const string = (value: string) => {
    use(2 + value.length); // quotes and at least one wire byte per UTF-16 unit
    if (/^[\x20\x21\x23-\x5B\x5D-\x7E]*$/.test(value)) return; // includes base64
    for (let start = 0; start < value.length;) {
      let end = Math.min(start + 8192, value.length);
      // Never split a valid surrogate pair into two escaped lone surrogates.
      const last = value.charCodeAt(end - 1);
      const next = value.charCodeAt(end);
      if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end++;
      const chunk = value.slice(start, end);
      use(encoder.encode(JSON.stringify(chunk)).length - 2 - chunk.length);
      start = end;
    }
  };
  const visit = (value: unknown): void => {
    if (typeof value === 'string') return string(value);
    if (Array.isArray(value)) {
      use(2 + Math.max(0, value.length - 1));
      for (const item of value) visit(item);
    } else if (value && typeof value === 'object') {
      use(2);
      let comma = 0;
      for (const [key, item] of Object.entries(value)) {
        if (item === undefined || typeof item === 'function' || typeof item === 'symbol') continue;
        use(comma + 1); // comma and colon
        comma = 1;
        string(key);
        visit(item);
      }
    } else {
      use((JSON.stringify(value) ?? 'null').length);
    }
  };
  visit(payload);
};
