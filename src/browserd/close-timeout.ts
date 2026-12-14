/** The final tab or the CDP transport may disappear before acknowledging close.
 * Bound each individual command. Never schedule a later close against a new connection. */
export async function closeWithin<T>(operation: Promise<T>, ms = 3000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([operation, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Chrome close acknowledgement timed out.")), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}
